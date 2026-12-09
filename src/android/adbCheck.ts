import type { NetworkInterfaceInfo } from 'node:os';
import { ENV_DIR_NAME, envPaths, hasEnvironment, type EnvPaths } from '../envPaths';
import { ADB_SSH_PORT } from '../hostNetwork/adbFirewallRule';
import { createHostNetworkHint } from '../hostNetwork/hostNetworkNames';
import { resolveIsolationNetwork } from '../runHosting/isolationNetwork';
import type { FoundAdbContainer } from './adbContainers';
import type { AdbDeviceState } from './adbDeviceTracker';
import { AdbRefusedError, SHELL_ECHO_TEXT } from './adbDeviceProbe';
import type { AdbServiceState } from './adbEndpoint';
import {
  AndroidAssignmentError,
  describeAssignedDevice,
  readAndroidAssignment,
  type AndroidAssignment,
} from './assignment';
import { ADB_DEVICE_GROUP_ID, type UsbLinuxSide } from './usbLinux';
import {
  printable,
  sameSerial,
  UsbipdDeviceAmbiguousError,
  UsbipdDeviceMissingError,
  type Usbipd,
  type UsbipdDevice,
} from './usbipd';

/** `FAIL` is an observed mismatch, `INCONCLUSIVE` is something that could not be observed. */
export type CheckResult = 'PASS' | 'FAIL' | 'INCONCLUSIVE';

export interface CheckOutcome {
  name: string;
  result: CheckResult;
  /** The observed state, with the fix when there is one. Safe to print. */
  detail: string;
}

export interface AndroidCheckReport {
  /** What was checked, for the first line. */
  subject: string;
  /** What has to be in place before the checks: stops at the first one that is not met. */
  preconditions: CheckOutcome[];
  /** The six checks, in order, always all present. */
  checks: CheckOutcome[];
  result: CheckResult;
}

/** What the check observes with; the real ones are read-only, and tests supply fakes. */
export interface AndroidCheckDeps {
  cwd: string;
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
  /** Connects as a guest would, to tell whose run is serving. */
  probeService: (options: {
    address: string;
    assignment: AndroidAssignment;
  }) => Promise<AdbServiceState>;
  /** How long one check may take before it is INCONCLUSIVE. Defaults to a minute. */
  stepTimeoutMs?: number;
  usb: Pick<Usbipd, 'locate'>;
  linux: Pick<UsbLinuxSide, 'listDevices'>;
  /** The ADB containers of this environment and isolation name, and no others. */
  findContainers: (
    paths: EnvPaths,
    isolationName: string | undefined,
  ) => Promise<FoundAdbContainer[]>;
  /** The first state the container's ADB server reports. Rejects if it cannot be read in time. */
  readDeviceState: (container: string) => Promise<AdbDeviceState>;
  /** What the fixed shell echo printed on the device with this serial. Bounded in time. */
  shellEcho: (container: string, serial: string) => Promise<string>;
}

/** Any FAIL makes the result FAIL; otherwise any INCONCLUSIVE does; only all PASS passes. */
export function combineResults(results: CheckResult[]): CheckResult {
  if (results.includes('FAIL')) return 'FAIL';
  if (results.length === 0 || results.includes('INCONCLUSIVE')) return 'INCONCLUSIVE';
  return 'PASS';
}

type Observation = Pick<CheckOutcome, 'result' | 'detail'>;
const pass = (detail: string): Observation => ({ result: 'PASS', detail });
const fail = (detail: string): Observation => ({ result: 'FAIL', detail });
const inconclusive = (detail: string): Observation => ({ result: 'INCONCLUSIVE', detail });
/** An error is something the check could not observe, never a mismatch. */
const unobserved = (error: unknown): Observation =>
  inconclusive(`could not be observed: ${printable(errorMessage(error), 300)}`);
const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const STEP_TIMEOUT_MS = 60_000;

/** Rejects if the observation takes longer than this; the observation itself is left to finish. */
function withinTime<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

const CHECK_NAMES = [
  'Windows USB visibility',
  'Attachment to WSL',
  'Current node',
  'Container grant',
  'ADB authorization',
  'Shell echo',
] as const;

/**
 * Observes an enabled run and reports each link of the USB chain. It changes nothing and
 * needs no elevation: it reads the saved assignment, asks usbipd for its state, lists the
 * Linux side from a short-lived container that has no device, no network and no mount,
 * inspects the run's container, and asks the run's ADB server about its device.
 * Each check runs only if every earlier one passed.
 */
export async function runAndroidCheck(
  isolationName: string | undefined,
  deps: AndroidCheckDeps,
): Promise<AndroidCheckReport> {
  const flag = isolationName === undefined ? '' : ` --isolation-name ${isolationName}`;
  const scope =
    isolationName === undefined ? 'the default host network' : `host network '${isolationName}'`;
  let subject = scope;
  const preconditions: CheckOutcome[] = [];
  const blocked = (name: string, observation: Observation): AndroidCheckReport => {
    preconditions.push({ name, ...observation });
    const cause = `not checked: ${name} was ${observation.result}`;
    return finish(
      subject,
      preconditions,
      CHECK_NAMES.map((checkName) => ({ name: checkName, ...inconclusive(cause) })),
    );
  };

  const paths = envPaths(deps.cwd);
  if (!hasEnvironment(deps.cwd)) {
    return blocked(
      'Environment',
      inconclusive(
        `no ${ENV_DIR_NAME} in ${deps.cwd}. Run this from the environment directory, or 'susentorno init' first.`,
      ),
    );
  }
  preconditions.push({ name: 'Environment', ...pass(`${ENV_DIR_NAME} found in ${deps.cwd}`) });

  const network = resolveIsolationNetwork(isolationName, deps.interfaces);
  if (!network.found) {
    return blocked(
      'Host network',
      inconclusive(
        `could not find an IPv4 address on adapter '${network.adapterAlias}'. ${createHostNetworkHint(isolationName)}`,
      ),
    );
  }
  preconditions.push({
    name: 'Host network',
    ...pass(`${network.adapterAlias} at ${network.address}`),
  });

  let assignment: AndroidAssignment | null;
  try {
    assignment = readAndroidAssignment(paths, isolationName);
  } catch (error) {
    if (!(error instanceof AndroidAssignmentError)) throw error;
    return blocked('Assignment', inconclusive(error.message));
  }
  if (!assignment) {
    return blocked(
      'Assignment',
      inconclusive(
        `no device is assigned for ${scope}. Run 'susentorno android-setup${flag}' first.`,
      ),
    );
  }
  const device = assignment.device;
  subject = `${describeAssignedDevice(device)} on ${scope}`;
  preconditions.push({
    name: 'Assignment',
    ...pass(printable(describeAssignedDevice(device), 120)),
  });

  const hosting = `'susentorno run-hosting --android${flag}'`;
  const endpoint = `${network.address}:${ADB_SSH_PORT}`;
  let service: AdbServiceState;
  try {
    service = await deps.probeService({ address: network.address, assignment });
  } catch (error) {
    return blocked('Enabled run', unobserved(error));
  }
  if (service === 'unreachable') {
    return blocked(
      'Enabled run',
      inconclusive(
        `no ADB service answers at ${endpoint}, so no run has ADB enabled for ${scope}. ` +
          `Start ${hosting} in this directory, then rerun.`,
      ),
    );
  }
  if (service === 'other-keys') {
    return blocked(
      'Enabled run',
      inconclusive(
        `the ADB service at ${endpoint} does not use this environment's keys. It belongs to a run for ` +
          `another environment, or the assignment changed after hosting started. ` +
          `Stop that run, start ${hosting} in this directory, then rerun.`,
      ),
    );
  }
  preconditions.push({
    name: 'Enabled run',
    ...pass(`the ADB service at ${endpoint} uses this environment's keys`),
  });

  if (device.kind !== 'usb') {
    const checks = await runChain(deps.stepTimeoutMs, [
      [
        CHECK_NAMES[0],
        async () =>
          inconclusive(
            `the assignment is an ${describeAssignedDevice(device)}, not a USB phone, so the USB checks do not apply`,
          ),
      ],
    ]);
    return finish(subject, preconditions, checks);
  }

  const serial = device.serial;
  let windows: UsbipdDevice;
  let node = '';
  let container: FoundAdbContainer;
  const checks = await runChain(deps.stepTimeoutMs, [
    [
      CHECK_NAMES[0],
      async () => {
        try {
          windows = await deps.usb.locate(serial);
        } catch (error) {
          if (
            error instanceof UsbipdDeviceMissingError ||
            error instanceof UsbipdDeviceAmbiguousError
          ) {
            return fail(printable(error.message, 400));
          }
          return unobserved(error);
        }
        return pass(
          `Windows lists it at bus ${printable(windows.busId ?? '?', 20)} (${printable(windows.description)})`,
        );
      },
    ],
    [
      CHECK_NAMES[1],
      async () =>
        windows.attached
          ? pass(`attached to WSL (bus ${printable(windows.busId ?? '?', 20)})`)
          : fail(
              windows.persistedGuid === null
                ? `Windows shows the phone but it is not attached to WSL, and it is not bound either. ` +
                    `USB tethering may be on, which makes the phone appear as another USB device. ` +
                    `Unplug the phone, or turn USB tethering off on it. If it stays like this, or the phone is ` +
                    `on another USB port, run 'susentorno android-setup${flag}' to bind it again; the run then attaches it.`
                : `Windows shows the phone but it is not attached to WSL. The run attaches it. One possible ` +
                    `cause is USB debugging being off: hosting detaches a phone that offers no ADB interface. ` +
                    `Check USB debugging in Developer options, and read the run's ADB lines for what is stopping the attach.`,
            ),
    ],
    [
      CHECK_NAMES[2],
      async () => {
        let listed;
        try {
          listed = await deps.linux.listDevices();
        } catch (error) {
          return unobserved(error);
        }
        const matches = listed.filter((entry) => sameSerial(entry.serial, serial));
        if (matches.length === 1) {
          node = matches[0].node;
          if (!matches[0].hasAdbInterface) {
            return fail(
              `the Linux side lists it at ${node}, but it offers no ADB interface, so USB debugging may be off ` +
                `(or its USB mode leaves ADB out). Turn on USB debugging in Developer options; hosting then serves it by itself.`,
            );
          }
          return pass(`the Linux side lists it at ${node}`);
        }
        return fail(
          matches.length === 0
            ? `the Linux side lists no USB device with the assigned serial (${listed.length} device(s) listed)`
            : `the Linux side lists ${matches.length} USB devices with the assigned serial`,
        );
      },
    ],
    [
      CHECK_NAMES[3],
      async () => {
        let found: FoundAdbContainer[];
        try {
          found = await deps.findContainers(paths, isolationName);
        } catch (error) {
          return unobserved(error);
        }
        if (found.length === 0) {
          return fail(
            `no ADB container exists for this run, so nothing is granted the phone's node ${node}. ` +
              `If the run has only just attached the phone, rerun in a few seconds; otherwise read its ADB lines.`,
          );
        }
        if (found.length > 1) {
          return fail(
            `${found.length} ADB containers exist for this run; exactly one may hold the phone`,
          );
        }
        container = found[0];
        const problem = grantProblem(container, serial, node);
        return problem
          ? fail(problem)
          : pass(
              `the container holds only ${node}, with group ${ADB_DEVICE_GROUP_ID} and no other device access`,
            );
      },
    ],
    [
      CHECK_NAMES[4],
      async () => {
        let state: AdbDeviceState;
        try {
          state = await deps.readDeviceState(container.id);
        } catch (error) {
          return unobserved(error);
        }
        if (state === 'ready') return pass('the ADB server lists the phone as authorized');
        if (state === 'unauthorized') {
          return fail(
            'awaiting authorization: the phone has not approved this ADB key. Unlock the phone and approve it.',
          );
        }
        return inconclusive(
          'the ADB server does not yet list the phone as ready or unauthorized (still connecting, offline, or not listed). Rerun in a few seconds.',
        );
      },
    ],
    [
      CHECK_NAMES[5],
      async () => {
        let output: string;
        try {
          output = await deps.shellEcho(container.id, serial);
        } catch (error) {
          if (error instanceof AdbRefusedError) return fail(printable(error.message, 300));
          return unobserved(error);
        }
        return output.trim() === SHELL_ECHO_TEXT
          ? pass('the phone answered the fixed echo command')
          : fail(`the phone answered '${printable(output.trim(), 60)}' instead of the echo`);
      },
    ],
  ]);
  return finish(subject, preconditions, checks);
}

/** What is wrong with the container's access, or undefined if it holds exactly the current node. */
function grantProblem(
  container: FoundAdbContainer,
  serial: string,
  node: string,
): string | undefined {
  const problems: string[] = [];
  const label = container.device ?? '';
  if (!sameSerial(label.startsWith('usb:') ? label.slice('usb:'.length) : null, serial)) {
    problems.push(`it was started for ${printable(label, 80)}, not usb:${serial}`);
  }
  const nodes = container.grantedNodes;
  if (nodes.length === 0) {
    problems.push(`it holds no device node, where the current node is ${node}`);
  } else if (nodes.length > 1) {
    problems.push(
      `it holds ${nodes.length} device nodes (${nodes.map((n) => printable(n, 40)).join(', ')}), where the current node is ${node}`,
    );
  } else if (nodes[0] !== node) {
    problems.push(`it holds ${printable(nodes[0], 40)}, but the current node is ${node}`);
  }
  const { privileged, groupAdd, cgroupRules, deviceRequests } = container.otherDeviceAccess;
  if (privileged) problems.push('it is privileged');
  if (cgroupRules.length > 0) problems.push(`it has ${cgroupRules.length} device cgroup rule(s)`);
  if (deviceRequests > 0) problems.push(`it has ${deviceRequests} device request(s)`);
  if (groupAdd.length !== 1 || groupAdd[0] !== String(ADB_DEVICE_GROUP_ID)) {
    problems.push(
      `its supplementary groups are [${groupAdd.map((g) => printable(g, 20)).join(', ')}], not only ${ADB_DEVICE_GROUP_ID}`,
    );
  }
  return problems.length === 0
    ? undefined
    : `the container's grant is not exactly the current node: ${problems.join('; ')}`;
}

/** Runs the steps in order. A step runs only if every earlier one passed. Never rejects. */
async function runChain(
  timeoutMs: number = STEP_TIMEOUT_MS,
  steps: [name: string, run: () => Promise<Observation>][],
): Promise<CheckOutcome[]> {
  const outcomes: CheckOutcome[] = [];
  for (const name of CHECK_NAMES) {
    const step = steps.find(([stepName]) => stepName === name);
    const earlier = outcomes.find((outcome) => outcome.result !== 'PASS');
    if (!step || earlier) {
      const cause = earlier
        ? `${earlier.name} was ${earlier.result}`
        : 'an earlier check did not run';
      outcomes.push({ name, ...inconclusive(`not checked: ${cause}`) });
      continue;
    }
    let observation: Observation;
    try {
      observation = await withinTime(step[1](), timeoutMs);
    } catch (error) {
      observation = unobserved(error);
    }
    outcomes.push({ name, ...observation });
  }
  return outcomes;
}

function finish(
  subject: string,
  preconditions: CheckOutcome[],
  checks: CheckOutcome[],
): AndroidCheckReport {
  return {
    subject,
    preconditions,
    checks,
    result: combineResults([...preconditions, ...checks].map((outcome) => outcome.result)),
  };
}

/** The report as printed: one line per check, then the overall result. */
export function formatAndroidCheck(report: AndroidCheckReport): string {
  const lines = [`android-check: ${printable(report.subject, 200)}`];
  for (const { name, result, detail } of [...report.preconditions, ...report.checks]) {
    lines.push(`${result.padEnd(12)} ${name}: ${detail}`);
  }
  lines.push(`Result: ${report.result}`);
  return lines.join('\n');
}
