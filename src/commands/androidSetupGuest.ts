import { homedir, type NetworkInterfaceInfo } from 'node:os';
import type { Command } from 'commander';
import { loadAdbClientFiles, type AdbClientFile } from '../android/adbClient';
import { probeAdbService, type AdbServiceState } from '../android/adbEndpoint';
import { AdbToolsError } from '../android/adbToolsError';
import {
  AndroidAssignmentError,
  readAndroidAssignment,
  type AndroidAssignment,
} from '../android/assignment';
import { GuestAdbError, provisionGuestAdb } from '../android/guestAdb';
import { PromptEndedError, promptMasked, promptText, type SetupAnswerPrompts } from '../cliPrompt';
import { ENV_DIR_NAME, envPaths, hasEnvironment } from '../envPaths';
import { isElevated } from '../guestSetup/elevationCheck';
import { checkVmIsolated } from '../guestSetup/isolatedVmCheck';
import { createRealPowerShellExec, type PowerShellExec } from '../guestSetup/powerShellExec';
import {
  createWindowsGuestExecutor,
  waitForPowerShellDirect,
  WindowsGuestError,
  type WindowsGuestCredential,
  type WindowsGuestExecutor,
} from '../guestSetup/windows/guestExecutor';
import {
  CANCELLED_EXIT_CODE,
  EXECUTOR_DISPOSE_TIMEOUT_MS,
  watchForInterrupt,
  type InterruptSource,
} from '../guestSetup/windows/interruptHandler';
import { pairedCredentialPrompt } from '../guestSetup/windows/setupAnswers';
import { ADB_SSH_PORT } from '../hostNetwork/adbFirewallRule';
import { HostNetworkError } from '../hostNetwork/hostNetworkError';
import { createHostNetworkHint, resolveHostNetworkNames } from '../hostNetwork/hostNetworkNames';
import { resolveIsolationNetwork } from '../runHosting/isolationNetwork';

const COMMAND = 'android-setup-guest';
/** The VM is already running, so this only has to outlast a busy guest. */
const GUEST_READY_DEADLINE_MS = 60_000;

export interface AndroidSetupGuestOptions {
  vmName?: string;
  guestUsername?: string;
  isolationName?: string;
}

/** What the command needs from the machine it runs on; tests supply fakes. */
export interface AndroidSetupGuestEnvironment {
  exec: PowerShellExec;
  cwd: string;
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
  prompts: SetupAnswerPrompts;
  probeService: (options: {
    address: string;
    assignment: AndroidAssignment;
  }) => Promise<AdbServiceState>;
  loadClientFiles: () => Promise<AdbClientFile[]>;
  createExecutor: (options: {
    vmName: string;
    credential: WindowsGuestCredential;
  }) => WindowsGuestExecutor;
  /** Standard output and standard error. */
  out: (line: string) => void;
  err: (line: string) => void;
  interrupts: InterruptSource;
  exit: (code: number) => void;
}

/** A refusal or failure whose message is printed as it is. */
class CommandError extends Error {}

/** Everything the command does, less registration. Returns the exit code. */
export async function executeAndroidSetupGuest(
  options: AndroidSetupGuestOptions,
  env: AndroidSetupGuestEnvironment,
): Promise<number> {
  const controller = new AbortController();
  const stopWatching = watchForInterrupt({
    command: COMMAND,
    source: env.interrupts,
    controller,
    print: env.err,
    exit: env.exit,
  });
  try {
    const target = await untilAborted(checkHost(options, env), controller.signal);
    const launcherPath = await provision(options, env, target, controller.signal);
    env.out(`${COMMAND}: VM '${target.vmName}' is ready to use ADB. In the guest, run:`);
    env.out(`  ${launcherPath}`);
    env.out('  It opens the tunnel and prints the adb.exe command to use.');
    return 0;
  } catch (error) {
    if (
      error instanceof PromptEndedError ||
      (error instanceof WindowsGuestError && error.kind === 'cancelled')
    ) {
      env.err(
        `${COMMAND}: cancelled. Any provisioning that had started is incomplete; rerun to finish it.`,
      );
      return CANCELLED_EXIT_CODE;
    }
    if (
      error instanceof CommandError ||
      error instanceof HostNetworkError ||
      error instanceof AndroidAssignmentError ||
      error instanceof AdbToolsError ||
      error instanceof GuestAdbError ||
      error instanceof WindowsGuestError
    ) {
      env.err(`${COMMAND}: ${error.message}`);
      return 1;
    }
    throw error;
  } finally {
    stopWatching();
  }
}

/** Lets Ctrl+C end a host query or a prompt at once. Neither has anything to clean up. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = (): void => reject(new WindowsGuestError('cancelled', 'Cancelled.'));
    if (signal.aborted) cancel();
    signal.addEventListener('abort', cancel, { once: true });
    work.then(resolve, reject);
  });
}

interface Target {
  vmName: string;
  hostIp: string;
  assignment: AndroidAssignment;
  clientFiles: AdbClientFile[];
}

/** Everything that can be refused without the guest's password. */
async function checkHost(
  options: AndroidSetupGuestOptions,
  env: AndroidSetupGuestEnvironment,
): Promise<Target> {
  const { isolationName } = options;
  const flag = isolationName === undefined ? '' : ` --isolation-name ${isolationName}`;

  if (!(await isElevated(env.exec))) {
    throw new CommandError(
      'this command requires an elevated (Administrator) PowerShell/terminal — re-run it from one.',
    );
  }
  if (!hasEnvironment(env.cwd)) {
    throw new CommandError(`no ${ENV_DIR_NAME} in ${env.cwd} — run 'susentorno init' first`);
  }
  const network = resolveIsolationNetwork(isolationName, env.interfaces);
  if (!network.found) {
    throw new CommandError(
      `could not find an IPv4 address on adapter '${network.adapterAlias}'. ${createHostNetworkHint(isolationName)}`,
    );
  }
  const assignment = readAndroidAssignment(envPaths(env.cwd), isolationName);
  if (!assignment) {
    throw new CommandError(
      `no device is assigned for this host network. Run 'susentorno android-setup${flag}' first.`,
    );
  }

  const address = network.address;
  const hosting = `'susentorno run-hosting --android${flag}'`;
  const service = await env.probeService({ address, assignment });
  if (service === 'unreachable') {
    throw new CommandError(
      `the ADB service is not answering at ${address}:${ADB_SSH_PORT}. Start ${hosting} in this directory, then rerun.`,
    );
  }
  if (service === 'other-keys') {
    throw new CommandError(
      `the ADB service at ${address}:${ADB_SSH_PORT} does not use this environment's current keys. ` +
        `Another environment may be hosting, or the assignment changed after hosting started. ` +
        `Stop it, start ${hosting} in this directory, then rerun.`,
    );
  }

  const vmName = options.vmName ?? (await env.prompts.text('Hyper-V VM name'));
  const { switchName } = resolveHostNetworkNames(isolationName);
  const vm = await checkVmIsolated(env.exec, vmName, switchName);
  if (!vm.ok) throw new CommandError(vm.message);

  return { vmName, hostIp: address, assignment, clientFiles: await env.loadClientFiles() };
}

/** Asks for the username and password, again as a pair if the guest rejects them. */
async function provision(
  options: AndroidSetupGuestOptions,
  env: AndroidSetupGuestEnvironment,
  { vmName, hostIp, assignment, clientFiles }: Target,
  signal: AbortSignal,
): Promise<string> {
  const credentials = pairedCredentialPrompt(env.prompts, {
    nameQuestion: 'Guest username',
    secretQuestion: 'Guest password',
    initialName: options.guestUsername,
  });
  for (;;) {
    const answer = await untilAborted(credentials.next(), signal);
    if (answer.status === 'ended') throw new PromptEndedError(answer.reason, 'Guest password');
    const executor = env.createExecutor({
      vmName,
      credential: { username: answer.name, password: answer.secret },
    });
    try {
      env.out(`${COMMAND}: connecting to '${vmName}' over PowerShell Direct...`);
      const readiness = await waitForPowerShellDirect(executor, {
        deadlineMs: GUEST_READY_DEADLINE_MS,
        signal,
      });
      if (readiness === 'ready') {
        const { launcherPath } = await provisionGuestAdb(executor, {
          assignment,
          hostIp,
          clientFiles,
          signal,
          onProgress: (line) => env.out(`${COMMAND}: ${line}`),
        });
        return launcherPath;
      }
      env.out(
        `${COMMAND}: the guest rejected the credential for '${answer.name}'; asking for the username and password again.`,
      );
    } finally {
      // Always: the executor holds the guest password and any in-flight bridge.
      await executor.dispose().catch(() => {});
    }
  }
}

export function registerAndroidSetupGuest(program: Command): void {
  program
    .command(COMMAND)
    .description(
      'Give a Windows guest that is already isolated access to the assigned Android device: install ' +
        "adb.exe, the tunnel's keys, and a launcher in the guest user account, over PowerShell Direct. " +
        "Requires an elevated (Administrator) PowerShell/terminal and a running 'susentorno run-hosting --android' " +
        'for the same environment and host network. The VM must be running with its one adapter on the selected ' +
        'Internal switch; it is never moved, stopped, or started. The device does not have to be connected. ' +
        'Safe to rerun.',
    )
    .option(
      '--isolation-name <name>',
      'Host network the guest is on, as passed to create-host-network ' +
        '(letters, digits, and hyphens only); omit for the default one',
    )
    .option('--vm-name <name>', 'Hyper-V VM name, skipping its prompt')
    .option('--guest-username <user>', 'Guest user account, skipping its prompt')
    .action(async (options: AndroidSetupGuestOptions) => {
      const code = await executeAndroidSetupGuest(options, {
        exec: createRealPowerShellExec(),
        cwd: process.cwd(),
        prompts: {
          text: (question, defaultValue) => promptText(question, defaultValue),
          masked: (question) => promptMasked(question),
        },
        probeService: probeAdbService,
        loadClientFiles: () => loadAdbClientFiles({ homedir: homedir() }),
        createExecutor: (executorOptions) =>
          createWindowsGuestExecutor({
            ...executorOptions,
            disposeTimeoutMs: EXECUTOR_DISPOSE_TIMEOUT_MS,
          }),
        out: (line) => console.log(line),
        err: (line) => console.error(line),
        interrupts: process,
        exit: (exitCode) => process.exit(exitCode),
      });
      process.exitCode = code;
      // A prompt abandoned by Ctrl+C leaves stdin open, which would keep the process alive.
      if (code === CANCELLED_EXIT_CODE) {
        process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
      }
    });
}
