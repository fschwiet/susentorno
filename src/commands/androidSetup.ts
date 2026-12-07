import { homedir, type NetworkInterfaceInfo } from 'node:os';
import { InvalidArgumentError, Option, type Command } from 'commander';
import {
  assignAndroidDevice,
  clearAndroidSetup,
  type AssignDeviceResult,
  type ClearAndroidSetupResult,
} from '../android/androidSetup';
import { prepareAdbTools, type AdbToolsDeps } from '../android/adbTools';
import { AdbToolsError } from '../android/adbToolsError';
import {
  AndroidAssignmentError,
  describeAssignedDevice,
  parseEmulatorEndpoint,
  type AssignedDevice,
} from '../android/assignment';
import { ENV_DIR_NAME, envPaths, hasEnvironment } from '../envPaths';
import { isElevated } from '../guestSetup/elevationCheck';
import { createRealPowerShellExec, type PowerShellExec } from '../guestSetup/powerShellExec';
import { ADB_SSH_PORT } from '../hostNetwork/adbFirewallRule';
import { HostNetworkError } from '../hostNetwork/hostNetworkError';

const COMMAND = 'android-setup';

export interface AndroidSetupCommandOptions {
  isolationName?: string;
  emulatorEndpoint?: AssignedDevice;
  clear?: boolean;
}

/** What the command needs from the machine it runs on; tests supply fakes. */
export interface AndroidSetupEnvironment {
  exec: PowerShellExec;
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

  if (!options.clear && !options.emulatorEndpoint) {
    return fail(
      'USB assignment is not available yet. Pass --clear to remove a saved assignment, ' +
        'or --emulator-endpoint to assign an emulator (test use only).',
    );
  }
  if (!(await isElevated(env.exec))) {
    return fail(
      'this command requires an elevated (Administrator) PowerShell/terminal — re-run it from one.',
    );
  }
  if (!hasEnvironment(env.cwd)) {
    return fail(`no ${ENV_DIR_NAME} in ${env.cwd} — run 'susentorno init' first`);
  }

  const deps = {
    exec: env.exec,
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
    const cleared = await clearAndroidSetup(deps, options.isolationName);
    reportCleared(env, cleared);
    return cleared.ruleError === undefined ? 0 : fail(cleared.ruleError);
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
}

function reportCleared(env: AndroidSetupEnvironment, result: ClearAndroidSetupResult): void {
  env.out(
    `${COMMAND}: ${result.assignmentRemoved ? 'cleared the assignment and its keys.' : 'no assignment was saved.'}`,
  );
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
      'Assign one Android device to this environment for the selected host network: download ' +
        'the pinned Android SDK Platform-Tools, build the ADB image, save the assignment with its keys, and ' +
        'open the host firewall for the ADB service. Requires Docker. USB assignment is not available ' +
        'yet. Requires an elevated (Administrator) PowerShell/terminal. Rerunning for the same device keeps its ' +
        'keys and repairs the firewall rule; a different device replaces the assignment and every key.',
    )
    .option(
      '--isolation-name <name>',
      'Host network to assign the device to, as passed to create-host-network ' +
        '(letters, digits, and hyphens only); omit for the default one',
    )
    .option(
      '--emulator-endpoint <host:port>',
      "assign an Android Emulator's ADB endpoint on host loopback instead of a USB phone (test use only)",
      parseEmulatorEndpointOption,
    )
    .addOption(
      new Option(
        '--clear',
        'remove the saved assignment, its keys, and the firewall rule',
      ).conflicts('emulatorEndpoint'),
    )
    .action(async (options: AndroidSetupCommandOptions) => {
      process.exitCode = await executeAndroidSetup(options, {
        exec: createRealPowerShellExec(),
        cwd: process.cwd(),
        homedir: homedir(),
        prepareTools: prepareAdbTools,
        out: (line) => console.log(line),
        err: (line) => console.error(line),
      });
    });
}
