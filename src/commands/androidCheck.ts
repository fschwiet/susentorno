import type { Command } from 'commander';
import { formatAndroidCheck, runAndroidCheck, type AndroidCheckDeps } from '../android/adbCheck';
import { findAdbContainers } from '../android/adbContainers';
import { readFirstDeviceState, runShellEcho } from '../android/adbDeviceProbe';
import { probeAdbService } from '../android/adbEndpoint';
import { SERVER_RELAY } from '../android/adbServer';
import { openContainerStream } from '../android/containerStream';
import { createUsbLinuxSide } from '../android/usbLinux';
import { createUsbipd, realUsbipdRun } from '../android/usbipd';
import { HostNetworkError } from '../hostNetwork/hostNetworkError';

const COMMAND = 'android-check';
/** The ADB server answers in milliseconds when the phone is there; this only bounds a broken one. */
const ADB_PROBE_TIMEOUT_MS = 10_000;

export interface AndroidCheckOptions {
  isolationName?: string;
}

/** What the check observes with, and where it prints; tests supply fakes. */
export interface AndroidCheckEnvironment extends AndroidCheckDeps {
  /** Standard output and standard error. */
  out: (text: string) => void;
  err: (line: string) => void;
}

/** Everything the command does, less registration. Returns the exit code: 0 only for PASS. */
export async function executeAndroidCheck(
  options: AndroidCheckOptions,
  env: AndroidCheckEnvironment,
): Promise<number> {
  const { out, err, ...deps } = env;
  try {
    const report = await runAndroidCheck(options.isolationName, deps);
    out(formatAndroidCheck(report));
    return report.result === 'PASS' ? 0 : 1;
  } catch (error) {
    if (error instanceof HostNetworkError) {
      err(`${COMMAND}: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

/** The real observers. None of them changes anything, and none needs elevation. */
function realDeps(cwd: string): AndroidCheckDeps {
  return {
    cwd,
    probeService: probeAdbService,
    usb: createUsbipd(realUsbipdRun),
    linux: createUsbLinuxSide(),
    findContainers: (paths, isolationName) => findAdbContainers(paths, isolationName),
    readDeviceState: (container) =>
      readFirstDeviceState(openContainerStream(container, SERVER_RELAY), ADB_PROBE_TIMEOUT_MS),
    shellEcho: (container, serial) =>
      runShellEcho(openContainerStream(container, SERVER_RELAY), serial, ADB_PROBE_TIMEOUT_MS),
  };
}

export function registerAndroidCheck(program: Command): void {
  program
    .command(COMMAND)
    .description(
      'Report, for a running ' +
        "'susentorno run-hosting --android', which link of the USB chain to the assigned phone works, " +
        'which is wrong, and which could not be observed: Windows USB visibility, attachment to WSL, the ' +
        "current device node, that the ADB container's grant is exactly that node, the ADB authorization " +
        'state, and a bounded shell echo. Each prints PASS, FAIL, or INCONCLUSIVE; only PASS exits 0. ' +
        'It changes nothing and needs no elevation. Run it from the environment directory.',
    )
    .option(
      '--isolation-name <name>',
      'Host network the run serves, as passed to create-host-network ' +
        '(letters, digits, and hyphens only); omit for the default one',
    )
    .action(async (options: AndroidCheckOptions) => {
      const code = await executeAndroidCheck(options, {
        ...realDeps(process.cwd()),
        out: (text) => console.log(text),
        err: (line) => console.error(line),
      });
      // A check that timed out may leave its docker process running; do not wait for it.
      process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
    });
}
