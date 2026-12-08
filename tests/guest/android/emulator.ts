import { randomBytes } from 'node:crypto';
import { createWriteStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execa } from 'execa';
import type { PowerShellExec } from '../../../src/guestSetup/powerShellExec';
import { killProcessTree } from '../../../src/runHosting/killProcessTree';
import { rmEnvRoot } from '../../rmEnvRoot';
import { envParent } from '../../testEnvRoot';
import { checkAcceleration } from './checkAndroidEmulator';
import { findAndroidSdk, findAvd, type AndroidSdk } from './sdk';

/**
 * Outside the range an ADB server searches for emulators, so one that a developer runs
 * never takes this one over.
 */
const CONSOLE_PORT = 5640;
const ADB_PORT = 5641;
/** Where the emulator's network interface ends. Nothing connects to it. */
const DEAD_END_PORT = 5642;
/**
 * The emulator starts an ADB server by itself. Giving it and the probe a port of their
 * own means that every server found there is the fixture's, and one on 5037 never is.
 */
const PROBE_SERVER_PORT = 15137;
/** On the emulator's command line, so that an aborted run's processes can be found. */
const EMULATOR_ID = 'susentorno-test-android';

/** Holds everything the emulator writes. Recreated for every boot. */
const emulatorHome = join(envParent, 'android-emulator');

const READY_DEADLINE_MS = 10 * 60_000;
/** The emulator restarts its ADB server if that is stopped soon after booting. */
const SERVER_QUIET_MS = 20_000;

/** The host cannot supply the emulator. Nothing has been learned about susentorno. */
export class EmulatorPrerequisiteError extends Error {}

export interface AndroidEmulator {
  /** For `android-setup --emulator-endpoint`. The same after every start. */
  endpoint: string;
  /** Set on the device under MARKER_PROPERTY by the readiness probe, and different for every boot. */
  marker: string;
  /** Ends the emulator and removes what it wrote. Safe to repeat. */
  stop(): Promise<void>;
}

export const MARKER_PROPERTY = 'debug.susentorno.fixture';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Cold boots the named virtual device, offline, and returns once it has answered a
 * host-local shell command and no host ADB server is left to compete for it. The boot
 * uses a throwaway copy of the device's definition, because even a read-only emulator
 * writes into the directory it is started from.
 *
 * Throws EmulatorPrerequisiteError, with the emulator's logs, if it does not get there.
 * The logs go to `logDir`, and a later start in the same run adds to them.
 */
export async function startAndroidEmulator(
  exec: PowerShellExec,
  avd: string,
  logDir: string,
): Promise<AndroidEmulator> {
  mkdirSync(logDir, { recursive: true });
  const logPath = join(logDir, 'emulator.log');
  const stop = () => removeAndroidEmulator(exec);
  await stop();
  let acceleration = '(not checked)';
  try {
    const sdk = findAndroidSdk();
    acceleration = await checkAcceleration(sdk.emulator);
    writeFileSync(join(logDir, 'accel-check.txt'), acceleration);
    await requirePortsFree(exec);
    const env = createEmulatorHome(sdk, avd);
    const exited = launch(sdk, avd, env, logPath);
    const marker = await waitUntilReady(sdk, env, exited);
    await stopProbeServer(exec, sdk, env);
    return { endpoint: `127.0.0.1:${ADB_PORT}`, marker, stop };
  } catch (error) {
    await stop().catch((failure) => console.error(`android emulator: ${String(failure)}`));
    throw new EmulatorPrerequisiteError(
      `unmet prerequisite: the Android emulator '${avd}' is not usable on this host. ` +
        `${error instanceof Error ? error.message : String(error)}\n` +
        `--- emulator -accel-check ---\n${acceleration}\n` +
        `--- last lines of ${logPath} ---\n${tail(logPath)}`,
      { cause: error },
    );
  }
}

/** Finds the fixture's processes by their command lines, so it also cleans up after an aborted run. */
export async function removeAndroidEmulator(exec: PowerShellExec): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const pids = await findFixtureProcesses(exec);
    if (pids.length === 0) break;
    if (Date.now() > deadline) {
      throw new Error(`the emulator's processes did not end: ${pids.join(', ')}`);
    }
    for (const pid of pids) await killProcessTree(pid, 'SIGKILL');
    await sleep(500);
  }
  await rmEnvRoot(emulatorHome);
}

/** Whether the fixture's emulator is still up, without asking it anything. */
export async function isAndroidEmulatorRunning(exec: PowerShellExec): Promise<boolean> {
  return (await listeningPorts(exec, [CONSOLE_PORT, ADB_PORT])).length === 2;
}

async function findFixtureProcesses(exec: PowerShellExec): Promise<number[]> {
  const { exitCode, stdout } = await exec.run(
    "$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process | Where-Object { " +
      `($_.Name -match '^(emulator|qemu-system-.+)\\.exe$' -and $_.CommandLine -like '*-id ${EMULATOR_ID}*') -or ` +
      `($_.Name -eq 'adb.exe' -and $_.CommandLine -match 'tcp:(\\S+:)?${PROBE_SERVER_PORT}\\b') ` +
      '} | ForEach-Object { "PID|$($_.ProcessId)" }',
  );
  if (exitCode !== 0) throw new Error(`could not look for the emulator's processes: ${stdout}`);
  return [...stdout.matchAll(/^PID\|(\d+)\s*$/gm)].map((match) => Number(match[1]));
}

async function listeningPorts(exec: PowerShellExec, ports: number[]): Promise<string[]> {
  const { exitCode, stdout } = await exec.run(
    "$ErrorActionPreference = 'Stop'; Get-NetTCPConnection -State Listen | " +
      `Where-Object { $_.LocalPort -in ${ports.join(',')} } | ` +
      'ForEach-Object { "PORT|$($_.LocalPort) (process $($_.OwningProcess))" }',
  );
  if (exitCode !== 0) throw new Error(`could not list listening ports: ${stdout}`);
  return [...new Set([...stdout.matchAll(/^PORT\|(.+?)\s*$/gm)].map((match) => match[1]))];
}

async function requirePortsFree(exec: PowerShellExec): Promise<void> {
  const ports = [CONSOLE_PORT, ADB_PORT, DEAD_END_PORT, PROBE_SERVER_PORT];
  const held = await listeningPorts(exec, ports);
  if (held.length > 0) throw new Error(`Ports it needs are in use: ${held.join(', ')}. Free them.`);
}

/** Writes the throwaway device and returns the environment that confines the emulator to it. */
function createEmulatorHome(sdk: AndroidSdk, avd: string): NodeJS.ProcessEnv {
  const source = findAvd(avd);
  const avdHome = join(emulatorHome, 'avd');
  const directory = join(avdHome, `${avd}.avd`);
  const temp = join(emulatorHome, 'tmp');
  mkdirSync(directory, { recursive: true });
  mkdirSync(temp);
  for (const [from, to, rewrite] of [
    [source.ini, join(avdHome, `${avd}.ini`), (text: string) => relocateAvdIni(text, directory)],
    [source.config, join(directory, 'config.ini'), detachAvdConfig],
  ] as const) {
    writeFileSync(to, rewrite(readFileSync(from, 'utf8')));
  }
  return {
    ...process.env,
    ANDROID_HOME: sdk.root,
    ANDROID_SDK_ROOT: sdk.root,
    ANDROID_USER_HOME: emulatorHome,
    ANDROID_EMULATOR_HOME: emulatorHome,
    ANDROID_AVD_HOME: avdHome,
    ANDROID_ADB_SERVER_PORT: String(PROBE_SERVER_PORT),
    TEMP: temp,
    TMP: temp,
  };
}

export function relocateAvdIni(text: string, directory: string): string {
  const kept = text.split(/\r?\n/).filter((line) => line && !/^path(\.rel)?\s*=/.test(line));
  return [...kept, `path=${directory}`, ''].join('\n');
}

/** Drops the paths of the original's own disks, so that the copy gets new, empty ones. */
export function detachAvdConfig(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => !/^(sdcard\.path|disk\.\w+\.path)\s*=/.test(line))
    .join('\n');
}

/**
 * Offline from the first instruction. Airplane mode could only be turned on after
 * booting, and QEMU's `restrict=on` still lets the device reach the host's DNS server. So
 * there is no Wi-Fi device, and the other interface leads to a socket nobody opens.
 */
const OFFLINE = [
  ...['-feature', '-VirtioWifi,-Wifi,-WiFiPacketStream'],
  ...['-net-socket', `listen=127.0.0.1:${DEAD_END_PORT}`],
];

/** The returned function says how the emulator ended, once it has. */
function launch(
  sdk: AndroidSdk,
  avd: string,
  env: NodeJS.ProcessEnv,
  logPath: string,
): () => string | undefined {
  const child = execa(
    sdk.emulator,
    [
      ...['-avd', avd, '-id', EMULATOR_ID, '-ports', `${CONSOLE_PORT},${ADB_PORT}`],
      ...['-accel', 'on', '-read-only', '-no-snapshot'],
      ...['-no-window', '-no-audio', '-no-boot-anim', '-no-metrics', '-verbose'],
      ...OFFLINE,
    ],
    { env, extendEnv: false, all: true, buffer: false, reject: false, stdin: 'ignore' },
  );
  child.all?.pipe(createWriteStream(logPath, { flags: 'a' }));
  let ended: string | undefined;
  void child.then((result) => {
    ended = `it exited with code ${result.exitCode ?? result.signal ?? 'unknown'}`;
  });
  return () => ended;
}

async function waitUntilReady(
  sdk: AndroidSdk,
  env: NodeJS.ProcessEnv,
  exited: () => string | undefined,
): Promise<string> {
  const deadline = Date.now() + READY_DEADLINE_MS;
  const marker = randomBytes(8).toString('hex');
  const shell = (command: string) => probe(sdk, env, ['shell', command]);
  let last = '';
  while (Date.now() < deadline) {
    const ended = exited();
    if (ended) throw new Error(`It did not boot: ${ended}.`);
    last = await shell('getprop sys.boot_completed');
    if (last === '1') {
      last = await shell(`setprop ${MARKER_PROPERTY} ${marker}; getprop ${MARKER_PROPERTY}`);
      if (last === marker) return marker;
    }
    await sleep(2000);
  }
  throw new Error(
    `It did not boot and answer a shell command within ${READY_DEADLINE_MS / 60_000} minutes. ` +
      `The last answer was '${last}'.`,
  );
}

async function probe(sdk: AndroidSdk, env: NodeJS.ProcessEnv, args: string[]): Promise<string> {
  const result = await execa(sdk.adb, ['-s', `emulator-${CONSOLE_PORT}`, ...args], {
    env,
    extendEnv: false,
    reject: false,
    all: true,
    timeout: 30_000,
  });
  return (result.all ?? '').trim();
}

async function stopProbeServer(
  exec: PowerShellExec,
  sdk: AndroidSdk,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const deadline = Date.now() + 3 * 60_000;
  let quietSince = Date.now();
  while (Date.now() - quietSince < SERVER_QUIET_MS) {
    if (Date.now() > deadline) throw new Error('Its host ADB server kept coming back.');
    if ((await listeningPorts(exec, [PROBE_SERVER_PORT])).length > 0) {
      await probe(sdk, env, ['kill-server']);
      quietSince = Date.now();
    }
    await sleep(1000);
  }
}

function tail(path: string): string {
  try {
    return readFileSync(path, 'utf8').split(/\r?\n/).slice(-60).join('\n');
  } catch {
    return '(the emulator was not started)';
  }
}
