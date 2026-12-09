import { homedir, type NetworkInterfaceInfo } from 'node:os';
import { InvalidArgumentError, Option, type Command } from 'commander';
import {
  assignAndroidDevice,
  clearAndroidSetup,
  type AssignDeviceResult,
  type ClearAndroidSetupResult,
  type PolicyRemoval,
  type RecordedPhoneOutcome,
} from '../android/androidSetup';
import { realDockerCli, type DockerCli } from '../android/dockerCli';
import { prepareAdbTools, type AdbToolsDeps } from '../android/adbTools';
import { AdbToolsError } from '../android/adbToolsError';
import {
  AndroidAssignmentError,
  describeAssignedDevice,
  parseEmulatorEndpoint,
  type AssignedDevice,
} from '../android/assignment';
import {
  createUsbipd,
  isUsbSerial,
  printable,
  realUsbipdRun,
  type UsbListing,
  type Usbipd,
  type UsbipdRun,
} from '../android/usbipd';
import { PromptEndedError, promptText } from '../cliPrompt';
import { ENV_DIR_NAME, envPaths, hasEnvironment } from '../envPaths';
import { isElevated } from '../guestSetup/elevationCheck';
import { createRealPowerShellExec, type PowerShellExec } from '../guestSetup/powerShellExec';
import { ADB_SSH_PORT } from '../hostNetwork/adbFirewallRule';
import { HostNetworkError } from '../hostNetwork/hostNetworkError';

const COMMAND = 'android-setup';

export interface AndroidSetupCommandOptions {
  isolationName?: string;
  emulatorEndpoint?: AssignedDevice;
  /** Skips the interactive choice of USB phone. */
  serial?: string;
  clear?: boolean;
}

/** What the command needs from the machine it runs on; tests supply fakes. */
export interface AndroidSetupEnvironment {
  exec: PowerShellExec;
  /** Runs usbipd.exe; the process boundary of the USB adapter. */
  usbipdRun: UsbipdRun;
  /** Looks for ADB containers that may hold a phone before one is detached. */
  docker?: DockerCli;
  /** Absent when there is no terminal to choose at. */
  ask?: (question: string) => Promise<string>;
  cwd: string;
  homedir: string;
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
  prepareTools: (deps: Pick<AdbToolsDeps, 'homedir' | 'notify'>) => Promise<unknown>;
  /** Standard output and standard error. */
  out: (line: string) => void;
  err: (line: string) => void;
}

/** Everything the command does, less registration. Returns the exit code. */
export async function executeAndroidSetup(
  options: AndroidSetupCommandOptions,
  env: AndroidSetupEnvironment,
): Promise<number> {
  const fail = (message: string): number => {
    env.err(`${COMMAND}: ${message}`);
    return 1;
  };

  if (!(await isElevated(env.exec))) {
    return fail(
      'this command requires an elevated (Administrator) PowerShell/terminal — re-run it from one.',
    );
  }
  if (!hasEnvironment(env.cwd)) {
    return fail(`no ${ENV_DIR_NAME} in ${env.cwd} — run 'susentorno init' first`);
  }

  const usb = createUsbipd(env.usbipdRun);
  const deps = {
    exec: env.exec,
    usb,
    docker: env.docker,
    paths: envPaths(env.cwd),
    homedir: env.homedir,
    interfaces: env.interfaces,
    prepareTools: () =>
      env.prepareTools({
        homedir: env.homedir,
        notify: (line) => env.out(`${COMMAND}: ${line}`),
      }),
  };
  try {
    if (options.emulatorEndpoint) {
      reportAssigned(
        env,
        await assignAndroidDevice(deps, options.isolationName, options.emulatorEndpoint),
      );
      return 0;
    }
    if (options.clear) {
      const cleared = await clearAndroidSetup(deps, options.isolationName);
      reportCleared(env, cleared);
      const usbError = cleared.usb?.kind === 'failed' ? cleared.usb.error : undefined;
      const recordError =
        cleared.recordedPhone?.outcome === 'failed' ? cleared.recordedPhone.error : undefined;
      const policyError = cleared.policy.kind === 'failed' ? cleared.policy.error : undefined;
      const failure = [cleared.ruleError, usbError, policyError, recordError]
        .filter(Boolean)
        .join(' ');
      return failure === '' ? 0 : fail(failure);
    }
    const serial = options.serial ?? (await chooseUsbPhone(env, usb));
    reportAssigned(
      env,
      await assignAndroidDevice(deps, options.isolationName, { kind: 'usb', serial }),
    );
    return 0;
  } catch (error) {
    if (
      error instanceof HostNetworkError ||
      error instanceof AndroidAssignmentError ||
      error instanceof AdbToolsError
    ) {
      return fail(error.message);
    }
    throw error;
  }
}

/** Lists the candidates and asks which one. Throws, with nothing changed, unless the answer is one of them. */
async function chooseUsbPhone(env: AndroidSetupEnvironment, usb: Usbipd): Promise<string> {
  const listing = await usb.listCandidates();
  showListing(env, listing);
  if (listing.candidates.length === 0) {
    throw new AndroidAssignmentError(
      'No USB device with a usable serial is connected. Plug the phone in, enable USB debugging, ' +
        'unlock it, and rerun. Turn USB debugging on first: it can make the phone appear as a different USB device.',
    );
  }
  if (!env.ask) {
    throw new AndroidAssignmentError(
      'there is no terminal to choose at. Pass --serial <usb-serial> with one of the serials above.',
    );
  }
  let answer: string;
  try {
    answer = (
      await env.ask(`Number of the phone to assign [1-${listing.candidates.length}]`)
    ).trim();
  } catch (error) {
    if (error instanceof PromptEndedError) {
      throw new AndroidAssignmentError(
        'input ended before a phone was chosen. Nothing was changed.',
      );
    }
    throw error;
  }
  const index = /^\d+$/.test(answer) ? Number(answer) : 0;
  if (index < 1 || index > listing.candidates.length) {
    throw new AndroidAssignmentError(
      `'${printable(answer, 20)}' is not one of the numbers listed. Nothing was changed.`,
    );
  }
  return listing.candidates[index - 1].serial;
}

function showListing(env: AndroidSetupEnvironment, { candidates, unusable }: UsbListing): void {
  env.out(`${COMMAND}: connected USB devices that can be assigned:`);
  candidates.forEach((candidate, index) => {
    const state = candidate.attached ? ', attached' : candidate.bound ? ', already bound' : '';
    env.out(
      `  ${index + 1}) ${candidate.description} (${candidate.vidPid}) serial ${candidate.serial}, bus ${candidate.busId}${state}`,
    );
  });
  if (unusable.length > 0) env.out(`${COMMAND}: not offered:`);
  for (const device of unusable) {
    env.out(`  bus ${device.busId} ${device.description}: ${device.reason}`);
  }
}

/** Tells what became of a phone an earlier run-hosting left attached. */
function reportRecordedPhone(env: AndroidSetupEnvironment, phone?: RecordedPhoneOutcome): void {
  if (!phone) return;
  const name = `USB phone ${phone.serial}`;
  if (phone.outcome === 'detached') {
    env.out(`  detached ${name} from WSL, which an earlier run-hosting had left attached.`);
  } else if (phone.outcome === 'left alone') {
    env.out(
      `  ${name} was left attached to WSL: a running ADB container of another environment or host network holds it.`,
    );
  } else {
    env.err(
      `${COMMAND}: warning: could not detach ${name} from WSL, which an earlier run-hosting had left attached: ` +
        `${phone.error}. The next run-hosting start for this host network tries again.`,
    );
  }
}

function reportAssigned(env: AndroidSetupEnvironment, result: AssignDeviceResult): void {
  const device = describeAssignedDevice(result.assignment.device);
  const messages = {
    created: `assigned ${device} and created its keys.`,
    kept: `${device} was already assigned; kept its keys.`,
    replaced:
      `assigned ${device} in place of the previous device and replaced every key. ` +
      "Restart run-hosting if it is running, and provision guests again with 'susentorno android-setup-guest'.",
  };
  env.out(`${COMMAND}: ${messages[result.change]}`);
  env.out(`  The host firewall admits guests to ${result.hostIp}:${ADB_SSH_PORT}.`);
  reportRecordedPhone(env, result.recordedPhone);
  if (result.policy) reportPolicyRemoval(env, result.policy);
  if (result.policy?.kind === 'failed') env.err(`${COMMAND}: warning: ${result.policy.error}`);
  const usb = result.usb;
  if (!usb) return;
  env.out(
    `  usbipd-win: ${usb.newlyBound ? 'bound' : 'was already bound:'} bus ${usb.busId}. USB/IP (TCP 3240) is limited to ` +
      `the WSL network ${usb.wsl.subnet} (host address ${usb.wsl.address}), and the effective firewall rules were read back to confirm it.`,
  );
  env.out(
    usb.policy.created
      ? `  Added a usbipd AutoBind policy for USB port bus ${usb.busId}, so hosting can attach the phone without a bind if it comes back as another USB product, such as with USB tethering on.`
      : `  A usbipd AutoBind policy for USB port bus ${usb.busId} was already there.`,
  );
  if (usb.earlierPolicyRemoved) {
    env.out(
      `  Removed the earlier AutoBind policy ${usb.earlierPolicyRemoved}, for the port the phone was on before.`,
    );
  }
  if (usb.earlierPolicyError) {
    env.err(
      `${COMMAND}: warning: the earlier AutoBind policy is still there: ${usb.earlierPolicyError}`,
    );
  }
  if (usb.staleRemoved > 0) {
    env.out(
      `  Removed ${usb.staleRemoved} earlier bind(s) of this phone under a different USB product.`,
    );
  }
  if (usb.previousPhoneUnbound) {
    env.out(`  Unbound the previous phone ${usb.previousPhoneUnbound}.`);
  }
  for (const warning of usb.warnings) env.err(`${COMMAND}: warning from usbipd-win: ${warning}`);
  if (usb.previousPhoneError) {
    env.err(`${COMMAND}: warning: the previous phone is still bound: ${usb.previousPhoneError}`);
  }
  if (usb.adbProcesses.length > 0) {
    env.err(
      `${COMMAND}: warning: adb.exe is running on this host (process ${usb.adbProcesses.join(', ')}). ` +
        "It can hold the phone so it cannot be attached to WSL. Stop it with 'adb kill-server'.",
    );
  }
}

function reportPolicyRemoval(env: AndroidSetupEnvironment, policy: PolicyRemoval): void {
  if (policy.kind === 'removed') {
    env.out(
      `  removed the AutoBind policy ${policy.guid} that android-setup had made for the phone's USB port.`,
    );
  } else if (policy.kind === 'kept') {
    env.out(
      `  kept the AutoBind policy ${policy.guid}: another saved assignment in this environment still relies on it.`,
    );
  }
}

function reportCleared(env: AndroidSetupEnvironment, result: ClearAndroidSetupResult): void {
  env.out(
    `${COMMAND}: ${result.assignmentRemoved ? 'cleared the assignment and its keys.' : 'no assignment was saved.'}`,
  );
  reportRecordedPhone(env, result.recordedPhone);
  if (result.usb?.kind === 'unbound') {
    env.out(
      result.usb.removed > 0
        ? `  removed the USB/IP bind of USB phone ${result.usb.serial}.`
        : `  USB phone ${result.usb.serial} had no USB/IP bind to remove.`,
    );
  } else if (result.usb?.kind === 'unreadable') {
    env.err(
      `${COMMAND}: warning: the saved assignment was unreadable, so any USB/IP bind of its phone was not removed. ` +
        "List binds with 'usbipd list' and remove one with 'usbipd unbind --guid <guid>' in an elevated terminal.",
    );
  }
  reportPolicyRemoval(env, result.policy);
  if (result.endpoint === 'down') return;
  const state =
    result.endpoint === 'listening'
      ? `the ADB endpoint on port ${ADB_SSH_PORT} is still listening.`
      : `could not confirm that the ADB endpoint on port ${ADB_SSH_PORT} is down.`;
  env.err(
    `${COMMAND}: ${state} Keep the phone unplugged until it is down: ` +
      `stop run-hosting, then rerun '${COMMAND} --clear' to check.`,
  );
}

function parseSerialOption(value: string): string {
  if (!isUsbSerial(value)) {
    throw new InvalidArgumentError(
      `'${printable(value, 40)}' is not a usable USB serial: use 1 to 64 letters, digits, dots, hyphens or underscores`,
    );
  }
  return value;
}

function parseEmulatorEndpointOption(value: string): AssignedDevice {
  try {
    return parseEmulatorEndpoint(value);
  } catch (error) {
    if (error instanceof AndroidAssignmentError) throw new InvalidArgumentError(error.message);
    throw error;
  }
}

export function registerAndroidSetup(program: Command): void {
  program
    .command(COMMAND)
    .description(
      'Assign one USB phone to this environment for the selected host network. Lists the connected USB ' +
        'devices and asks which one (or pass --serial), binds it with usbipd-win, limits the usbipd-win ' +
        'firewall rule to the WSL network and confirms it, downloads the pinned Android SDK Platform-Tools, ' +
        'builds the ADB image, saves the assignment with its keys, and opens the host firewall for the ADB ' +
        'service. Enable USB debugging on the phone first. Requires Docker, usbipd-win and an elevated ' +
        '(Administrator) PowerShell/terminal. Rerunning for the same phone keeps its keys and repairs the ' +
        'bind and firewall rules; a different phone replaces the assignment and every key. --clear also ' +
        'removes the bind, and works with the phone unplugged.',
    )
    .option(
      '--isolation-name <name>',
      'Host network to assign the device to, as passed to create-host-network ' +
        '(letters, digits, and hyphens only); omit for the default one',
    )
    .addOption(
      new Option(
        '--serial <usb-serial>',
        'assign the connected USB phone with this serial without asking; a missing, duplicated or unsafe serial is refused',
      )
        .argParser(parseSerialOption)
        .conflicts(['emulatorEndpoint', 'clear']),
    )
    .option(
      '--emulator-endpoint <host:port>',
      "assign an Android Emulator's ADB endpoint on host loopback instead of a USB phone (test use only)",
      parseEmulatorEndpointOption,
    )
    .addOption(
      new Option(
        '--clear',
        'remove the saved assignment, its keys, the ADB firewall rule and the USB/IP bind (the phone may be unplugged)',
      ).conflicts('emulatorEndpoint'),
    )
    .action(async (options: AndroidSetupCommandOptions) => {
      process.exitCode = await executeAndroidSetup(options, {
        exec: createRealPowerShellExec(),
        usbipdRun: realUsbipdRun,
        docker: realDockerCli,
        ask: process.stdin.isTTY ? (question) => promptText(question) : undefined,
        cwd: process.cwd(),
        homedir: homedir(),
        prepareTools: prepareAdbTools,
        out: (line) => console.log(line),
        err: (line) => console.error(line),
      });
    });
}
