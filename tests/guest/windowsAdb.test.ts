import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execa } from 'execa';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findAdbContainers } from '../../src/android/adbContainers';
import { readAndroidAssignment } from '../../src/android/assignment';
import { ADB_GUEST_PORT } from '../../src/android/guestAdb';
import { envPaths } from '../../src/envPaths';
import { createRealPowerShellExec } from '../../src/guestSetup/powerShellExec';
import {
  createWindowsGuestExecutor,
  type WindowsGuestExecutor,
} from '../../src/guestSetup/windows/guestExecutor';
import { resolveHostNetworkNames } from '../../src/hostNetwork/hostNetworkNames';
import { startProxyStack, stopProxyStack, waitForProxyLine, type ProxyStack } from '../proxyStack';
import { envParent, repoRoot } from '../testEnvRoot';
import { MARKER_PROPERTY, startAndroidEmulator, type AndroidEmulator } from './android/emulator';
import { buildFixtureApk, FIXTURE_PACKAGE } from './android/fixtureApk';
import { sweepAndroidResidue } from './android/residue';
import { requestedAvd } from './android/sdk';
import { artifactsDir } from './diagnostics';
import { ISOLATION_NAME } from './hyperv/imageCache';
import { ensureWindowsCredential, type WindowsCredential } from './hyperv/windowsCredential';
import {
  createWindowsTestGuest,
  destroyWindowsTestGuest,
  type WindowsTestGuest,
} from './hyperv/windowsTestGuest';
import { collectWindowsDiagnostics } from './windowsDiagnostics';
import { scanArtifactsForSecrets, type NamedSecret } from './windowsE2eSupport';
import { createWindowsGuestExec, waitForPowerShellDirect } from './windowsGuestExec';

const ROLE = 'windowsAdb';
const GUEST_FOLDER = 'C:\\susentorno-test-adb';
const DEVICE_FOLDER = '/data/local/tmp';
const INVOCATION_TIMEOUT_MS = 3 * 60_000;

const avd = requestedAvd();
const exec = createRealPowerShellExec();
const cliPath = join(repoRoot, 'dist', 'cli.js');
const roleArtifacts = join(artifactsDir, ROLE);
const { switchName } = resolveHostNetworkNames(ISOLATION_NAME);

let emulator: AndroidEmulator;
let stack: ProxyStack | undefined;
let guest: WindowsTestGuest | undefined;
let credential: WindowsCredential;
let executor: WindowsGuestExecutor | undefined;
/** What the launcher printed: the one way these tests run ADB against the device. */
let adbCommand: string;
let localServerBefore: string;

/** Runs the packaged CLI in the test environment and keeps its output with the diagnostics. */
async function runCli(args: string[], input?: string): Promise<string> {
  const result = await execa('node', [cliPath, ...args, '--isolation-name', ISOLATION_NAME], {
    cwd: envParent,
    reject: false,
    all: true,
    input: input ?? '',
  });
  const output = result.all ?? '';
  appendFileSync(join(roleArtifacts, `${args[0]}.log`), `${output}\n`);
  expect(result.exitCode, output).toBe(0);
  return output;
}

/** Runs a script in the guest and returns its standard output. Fails on a nonzero exit code. */
async function inGuest(script: string): Promise<string> {
  const result = await executor!.invoke(script, { timeoutMs: INVOCATION_TIMEOUT_MS });
  expect(result.exitCode, `${script}\n${result.stdout}${result.stderr}`).toBe(0);
  return result.stdout.trim();
}

const adb = (args: string) => inGuest(`${adbCommand} ${args}; exit $LASTEXITCODE`);

const sha256InGuest = (path: string) =>
  inGuest(`(Get-FileHash -Algorithm SHA256 -LiteralPath '${path}').Hash.ToLowerInvariant()`);

/** The guest's own ADB server: which process it is, and the devices it lists. */
const describeLocalServer = () =>
  inGuest(
    [
      "$ErrorActionPreference = 'Stop'",
      '$owner = @(Get-NetTCPConnection -State Listen -LocalPort 5037).OwningProcess | Select-Object -Unique',
      '$process = Get-Process -Id $owner',
      '"$($process.ProcessName) $($process.Id) started $($process.StartTime.Ticks)"',
      `& '${GUEST_FOLDER}\\adb.exe' -H 127.0.0.1 -P 5037 devices`,
      'exit $LASTEXITCODE',
    ].join('\n'),
  );

/** A copy of adb.exe stands in for the guest user's own, and serves the default port. */
const startLocalServer = (clientFolder: string) =>
  inGuest(
    [
      "$ErrorActionPreference = 'Stop'",
      `Copy-Item -Path '${clientFolder}\\*' -Destination '${GUEST_FOLDER}'`,
      // Without -Wait, which would also wait for the server it leaves running.
      `Start-Process -FilePath '${GUEST_FOLDER}\\adb.exe' -ArgumentList 'start-server' -WindowStyle Hidden`,
      '$deadline = [DateTime]::UtcNow.AddSeconds(60)',
      'while (-not (Get-NetTCPConnection -State Listen -LocalPort 5037 -ErrorAction SilentlyContinue)) {',
      "  if ([DateTime]::UtcNow -gt $deadline) { throw 'no ADB server on 5037' }",
      '  Start-Sleep -Milliseconds 500',
      '}',
    ].join('\n'),
  );

function secretsUnderTest(): NamedSecret[] {
  const secrets = credential ? [{ name: 'guest password', value: credential.password }] : [];
  const assignment = readAndroidAssignment(envPaths(envParent), ISOLATION_NAME);
  for (const name of ['forwardingKey', 'sshHostKey', 'adbKey'] as const) {
    // One line from inside the key, since a log could hold it with other line endings.
    const lines = assignment?.[name].privateKey.trim().split(/\r?\n/) ?? [];
    const value = lines[Math.floor(lines.length / 2)];
    if (value) secrets.push({ name: `private half of ${name}`, value });
  }
  return secrets;
}

async function collectDiagnostics(): Promise<void> {
  if (stack) writeFileSync(join(roleArtifacts, 'run-hosting.log'), stack.stdoutLines.join('\n'));
  if (!executor) return;
  const session = createWindowsGuestExec(executor);
  await collectWindowsDiagnostics(session, ROLE, { exec });
  const { stdout } = await session.capture(
    [
      'Get-Process ssh, adb -ErrorAction SilentlyContinue | Format-Table Id, ProcessName, Path | Out-String -Width 200',
      `Get-NetTCPConnection -State Listen -LocalPort 5037, ${ADB_GUEST_PORT} -ErrorAction SilentlyContinue | Out-String`,
      // ssh lets nobody read its log while it runs.
      'Get-Process ssh -ErrorAction SilentlyContinue | Stop-Process -Force -PassThru | Wait-Process',
      "Get-Content -LiteralPath (Join-Path $env:LOCALAPPDATA 'susentorno-adb/tunnel.log')",
    ].join('\n'),
  );
  writeFileSync(join(roleArtifacts, 'adb.txt'), stdout);
}

describe.skipIf(avd === undefined)('ADB from a disposable isolated Windows guest', () => {
  beforeAll(async () => {
    mkdirSync(roleArtifacts, { recursive: true });
    credential = ensureWindowsCredential();
    console.log(`${ROLE}: booting the Android emulator '${avd}'...`);
    emulator = await startAndroidEmulator(exec, avd!, roleArtifacts);

    stack = await startProxyStack({
      forward: { isolationName: ISOLATION_NAME },
      extraArgs: ['--android', '--android-phone-offline'],
      beforeHosting: async () => {
        await runCli(['android-setup', '--emulator-endpoint', emulator.endpoint]);
      },
    });
    await waitForProxyLine(stack, 'ADB ready', 60_000);

    // It shares the host's memory with the emulator, and installs nothing.
    guest = await createWindowsTestGuest(exec, ROLE, switchName, artifactsDir, {
      startupMemoryMiB: 3072,
    });
    executor = createWindowsGuestExecutor({ vmName: guest.vmName, credential });
    await waitForPowerShellDirect(executor, {
      onProgress: (ms) =>
        console.log(`${ROLE}: waiting for PowerShell Direct... (${Math.round(ms / 1000)}s)`),
    });
    const provisioned = await runCli(
      [
        ...['android-setup-guest', '--vm-name', guest.vmName],
        ...['--guest-username', credential.username],
      ],
      `${credential.password}\n`,
    );
    const launcher = /^ {2}(.+\\connect\.cmd)\s*$/m.exec(provisioned)?.[1];
    expect(launcher, provisioned).toBeDefined();

    await inGuest(`New-Item -ItemType Directory -Path '${GUEST_FOLDER}' | Out-Null`);
    await startLocalServer(join(launcher!, '..', 'platform-tools'));
    localServerBefore = await describeLocalServer();

    adbCommand = await inGuest(`& '${launcher}'; exit $LASTEXITCODE`);
  }, 2_700_000);

  afterAll(async () => {
    const failures: unknown[] = [];
    const attempt = async (step: () => unknown) => {
      try {
        await step();
      } catch (error) {
        failures.push(error);
      }
    };
    await attempt(collectDiagnostics);
    // Before the keys are removed, because it looks for them.
    await attempt(() =>
      expect(
        scanArtifactsForSecrets(roleArtifacts, secretsUnderTest()),
        'a secret leaked into output or a collected artifact',
      ).toEqual([]),
    );
    await attempt(() => executor?.dispose());
    await attempt(() => guest && destroyWindowsTestGuest(exec, guest));
    await attempt(() => stack && stopProxyStack(stack));
    await attempt(() => sweepAndroidResidue(exec, ISOLATION_NAME));
    await attempt(async () =>
      expect(await findAdbContainers(envPaths(envParent), ISOLATION_NAME)).toEqual([]),
    );
    if (failures.length > 0) throw new AggregateError(failures, failures.join('\n'));
  }, 900_000);

  it('gets a complete command from the launcher, and nothing else', () => {
    expect(adbCommand).toMatch(
      new RegExp(`^[A-Z]:\\\\\\S+\\\\adb\\.exe -H 127\\.0\\.0\\.1 -P ${ADB_GUEST_PORT}$`),
    );
  });

  it('discovers exactly one device', async () => {
    const [heading, ...devices] = (await adb('devices')).split(/\r?\n/);
    expect(heading).toBe('List of devices attached');
    expect(devices).toEqual([expect.stringMatching(/^emulator-\d+\tdevice$/)]);
  });

  it('runs a shell command on the emulator the host booted', async () => {
    expect(await adb(`shell getprop ${MARKER_PROPERTY}`)).toBe(emulator.marker);
  });

  it('reads the device log', async () => {
    const message = `logged-${randomBytes(8).toString('hex')}`;
    await adb(`shell log -t SusentornoTest ${message}`);
    const log = await adb('logcat -d -s SusentornoTest');
    expect(log).toMatch(new RegExp(`SusentornoTest\\s*: ${message}\\s*$`));
  });

  it('installs an APK that exists only in the guest', async () => {
    const list = () => adb(`shell pm list packages ${FIXTURE_PACKAGE}`);
    expect(await list()).toBe('');

    const apk = await buildFixtureApk();
    const path = `${GUEST_FOLDER}\\fixture.apk`;
    await inGuest(
      `[IO.File]::WriteAllBytes('${path}', [Convert]::FromBase64String('${apk.toString('base64')}'))`,
    );
    expect(await sha256InGuest(path)).toBe(createHash('sha256').update(apk).digest('hex'));

    expect(await adb(`install ${path}`)).toContain('Success');
    expect(await list()).toBe(`package:${FIXTURE_PACKAGE}`);
  });

  it('pushes and pulls a file without changing a byte', async () => {
    const original = `${GUEST_FOLDER}\\original.bin`;
    const returned = `${GUEST_FOLDER}\\returned.bin`;
    const onDevice = `${DEVICE_FOLDER}/susentorno-test.bin`;
    await inGuest(
      '$bytes = New-Object byte[] (32MB + 1); ' +
        '[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes); ' +
        `[IO.File]::WriteAllBytes('${original}', $bytes)`,
    );
    const expected = await sha256InGuest(original);

    await adb(`push ${original} ${onDevice}`);
    expect((await adb(`shell sha256sum ${onDevice}`)).split(' ')[0]).toBe(expected);
    await adb(`pull ${onDevice} ${returned}`);
    expect(await sha256InGuest(returned)).toBe(expected);
  });

  // Late, because the device takes a few minutes after booting to bring its network up.
  it('used a device with no network of its own', async () => {
    expect(await adb('shell ls /sys/class/net')).not.toMatch(/wlan/);
    // The emulator's own gateway, which answers even when QEMU restricts the network.
    const reply = await adb("shell 'ping -c 3 -W 2 10.0.2.2 || true'");
    expect(reply).not.toContain('bytes from');
  });

  // Last, so that it covers every use of the tunnel above.
  it("left the guest's own ADB server on 5037 as it was", async () => {
    expect(localServerBefore).toMatch(/^adb \d+ started \d+\s+List of devices attached$/);
    expect(await describeLocalServer()).toBe(localServerBefore);
  });
});
