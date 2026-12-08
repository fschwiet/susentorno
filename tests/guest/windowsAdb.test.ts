import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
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
import { createHostNetwork } from '../../src/hostNetwork/createHostNetwork';
import { deleteHostNetwork } from '../../src/hostNetwork/deleteHostNetwork';
import { resolveHostNetworkNames } from '../../src/hostNetwork/hostNetworkNames';
import { quoteForPowerShell } from '../../src/guestSetup/quoteForPowerShell';
import { DEFAULT_NAT_ADAPTER } from '../../src/runHosting/forwarder';
import { detectTakenRanges, findFreeSubnet } from '../../src/hostNetwork/subnetSelection';
import {
  runHostingToExit,
  startProxyStack,
  stopProxyStack,
  waitForProxyLine,
  type ProxyStack,
} from '../proxyStack';
import { envParent, repoRoot } from '../testEnvRoot';
import {
  isAndroidEmulatorRunning,
  MARKER_PROPERTY,
  startAndroidEmulator,
  type AndroidEmulator,
} from './android/emulator';
import { buildFixtureApk, FIXTURE_PACKAGE } from './android/fixtureApk';
import {
  buildSshProbe,
  buildTcpProbe,
  type SshProbeOptions,
  type SshProbeResult,
  type TcpProbeResult,
} from './android/guestProbes';
import { sweepAndroidResidue } from './android/residue';
import { requestedAvd } from './android/sdk';
import { artifactsDir } from './diagnostics';
import { ISOLATION_NAME, OTHER_ISOLATION_NAME } from './hyperv/imageCache';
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
const other = resolveHostNetworkNames(OTHER_ISOLATION_NAME);

let emulator: AndroidEmulator;
let stack: ProxyStack | undefined;
let guest: WindowsTestGuest | undefined;
let credential: WindowsCredential;
let executor: WindowsGuestExecutor | undefined;
/** What the launcher printed: the one way these tests run ADB against the device. */
let adbCommand: string;
let localServerBefore: string;
/** The Internal-switch host address and SSH port the guest was provisioned with. */
let hostIp: string;
let sshPort: number;
/** Read while the assignment exists, since the test clears it. */
let secrets: NamedSecret[] = [];
let launcherPath: string;

/** Runs the packaged CLI in the test environment and keeps its output with the diagnostics. */
async function runCliToExit(
  args: string[],
  input?: string,
): Promise<{ exitCode: number | undefined; output: string }> {
  const result = await execa('node', [cliPath, ...args, '--isolation-name', ISOLATION_NAME], {
    cwd: envParent,
    reject: false,
    all: true,
    input: input ?? '',
  });
  const output = result.all ?? '';
  appendFileSync(join(roleArtifacts, `${args[0]}.log`), `${output}\n`);
  return { exitCode: result.exitCode, output };
}

/** Like runCliToExit, for a command that has to succeed. */
async function runCli(args: string[], input?: string): Promise<string> {
  const { exitCode, output } = await runCliToExit(args, input);
  expect(exitCode, output).toBe(0);
  return output;
}

/** Runs a script in the guest and says how it ended, for a command that is expected to fail. */
const inGuestToExit = (script: string) =>
  executor!.invoke(script, { timeoutMs: INVOCATION_TIMEOUT_MS });

/** Runs a script in the guest and returns its standard output. Fails on a nonzero exit code. */
async function inGuest(script: string): Promise<string> {
  const result = await inGuestToExit(script);
  expect(result.exitCode, `${script}\n${result.stdout}${result.stderr}`).toBe(0);
  return result.stdout.trim();
}

const adb = (args: string) => inGuest(`${adbCommand} ${args}; exit $LASTEXITCODE`);

/** The printed command, which may fail. Both output streams, since adb says why on the second. */
async function adbToExit(args: string): Promise<{ exitCode: number; output: string }> {
  const result = await inGuestToExit(`${adbCommand} ${args} 2>&1 | Out-String; exit $LASTEXITCODE`);
  return { exitCode: result.exitCode, output: `${result.stdout}${result.stderr}`.trim() };
}

/** Runs a probe script from guestProbes.ts, and keeps what it found with the diagnostics. */
async function probe<T>(script: string): Promise<T> {
  const output = await inGuest(script);
  appendFileSync(join(roleArtifacts, 'probes.log'), `${output}\n`);
  return JSON.parse(output) as T;
}

const tcpProbe = (host: string, port: number, options?: Parameters<typeof buildTcpProbe>[2]) =>
  probe<TcpProbeResult>(buildTcpProbe(host, port, options));
const sshProbe = (options: SshProbeOptions) => probe<SshProbeResult>(buildSshProbe(options));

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

const RELAY = 'susentorno-adb:5037';

/** The valid key reaches the ADB server, which is what makes each refusal mean something. */
async function expectValidKeyReachesRelay(): Promise<void> {
  const control = await sshProbe({ key: 'forwarding', request: { forward: RELAY } });
  expect(control, JSON.stringify(control)).toMatchObject({
    outcome: 'listening',
    reply: expect.stringMatching(/^OKAY/),
  });
}

/** Only the proxy stack answers this: the default-deny page for a host that is not allowed. */
async function expectProxyServes(): Promise<void> {
  const status = await inGuest(
    "& curl.exe -s -o NUL -w '%{http_code}' --max-time 20 http://blocked.example.com/",
  );
  expect(status, 'the proxy stack did not answer').toBe('403');
}

/** The one device the guest should list through the printed command. */
async function expectOneDevice(): Promise<void> {
  const [heading, ...devices] = (await adb('devices')).split(/\r?\n/);
  expect(heading).toBe('List of devices attached');
  expect(devices).toEqual([expect.stringMatching(/^emulator-\d+\tdevice$/)]);
}

/** How many sockets listen on the port on the host, whoever owns them. */
async function hostListeners(port: number): Promise<number> {
  const { stdout } = await exec.run(
    `@(Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction SilentlyContinue).Count`,
  );
  return Number(stdout.trim());
}

const relaunch = async () => {
  adbCommand = await inGuest(`& '${launcherPath}'; exit $LASTEXITCODE`);
};

/** The guest's ADB processes and the ports they listen on, to show that a command added none. */
const describeGuestAdb = () =>
  inGuest(
    [
      '$ids = @(Get-Process adb -ErrorAction SilentlyContinue | Sort-Object Id | ForEach-Object { $_.Id })',
      '$ports = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |',
      '  Where-Object { $ids -contains $_.OwningProcess } | ForEach-Object { $_.LocalPort } | Sort-Object -Unique)',
      "\"adb processes: $($ids -join ','); listening on: $($ports -join ',')\"",
    ].join('\n'),
  );

function readSecrets(): NamedSecret[] {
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

const savedHostingOutput = new WeakSet<string[]>();

/** Every start of hosting adds its output to one log, since the test restarts it. */
function saveHostingOutput(running: ProxyStack): void {
  if (savedHostingOutput.has(running.stdoutLines)) return;
  savedHostingOutput.add(running.stdoutLines);
  appendFileSync(
    join(roleArtifacts, 'run-hosting.log'),
    `--- run-hosting started at ${new Date().toISOString()} ---\n${running.stdoutLines.join('\n')}\n`,
  );
}

async function startHosting({ android }: { android: boolean }): Promise<ProxyStack> {
  const started = await startProxyStack({
    forward: { isolationName: ISOLATION_NAME },
    extraArgs: android ? ['--android', '--android-phone-offline'] : [],
    reuseEnvironment: true,
  });
  stack = started;
  if (android) await waitForProxyLine(started, 'ADB ready', 60_000);
  return started;
}

/** Stops hosting the way the harness always has, and keeps what it printed. */
async function stopHosting(): Promise<void> {
  const stopping = stack;
  stack = undefined;
  if (!stopping) return;
  saveHostingOutput(stopping);
  await stopProxyStack(stopping);
}

async function collectDiagnostics(): Promise<void> {
  if (stack) saveHostingOutput(stack);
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
    launcherPath = launcher!;

    await inGuest(`New-Item -ItemType Directory -Path '${GUEST_FOLDER}' | Out-Null`);
    await startLocalServer(join(launcher!, '..', 'platform-tools'));
    localServerBefore = await describeLocalServer();

    adbCommand = await inGuest(`& '${launcher}'; exit $LASTEXITCODE`);

    const settings = JSON.parse(
      await inGuest(
        "[IO.File]::ReadAllText((Join-Path $env:LOCALAPPDATA 'susentorno-adb\\settings.json'))",
      ),
    ) as { sshHost: string; sshPort: number };
    hostIp = settings.sshHost;
    sshPort = settings.sshPort;
    secrets = readSecrets();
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
        scanArtifactsForSecrets(roleArtifacts, secrets),
        'a secret leaked into output or a collected artifact',
      ).toEqual([]),
    );
    await attempt(() => executor?.dispose());
    await attempt(() => guest && destroyWindowsTestGuest(exec, guest));
    await attempt(stopHosting);
    // The guest is gone, so nothing is attached to the second network any more.
    await attempt(() =>
      deleteHostNetwork({ exec, isolationName: OTHER_ISOLATION_NAME, homedir: homedir() }),
    );
    for (const isolationName of [ISOLATION_NAME, OTHER_ISOLATION_NAME]) {
      await attempt(() => sweepAndroidResidue(exec, isolationName));
    }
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

  describe('a guest on the authorized switch', () => {
    it('is answered with SSH, and never ADB, when it speaks raw ADB to the SSH port', async () => {
      const raw = await tcpProbe(hostIp, sshPort, { listenFirst: true, sendAdbRequest: true });
      // Connected, so what follows cannot be a mistyped address or a dead listener.
      expect(raw, JSON.stringify(raw)).toMatchObject({ connect: 'connected' });
      expect(raw.banner).toMatch(/^SSH-2\.0-/);
      expect(raw.reply).not.toMatch(/OKAY|FAIL/);

      const viaTunnel = await tcpProbe('127.0.0.1', ADB_GUEST_PORT, { sendAdbRequest: true });
      expect(viaTunnel.reply, 'the same request through the tunnel').toMatch(/^OKAY/);
      await expectProxyServes();
    });

    it('is refused a key the service has not enrolled', async () => {
      const wrong = await sshProbe({ key: 'wrong', request: { forward: RELAY } });
      expect(wrong, JSON.stringify(wrong)).toMatchObject({ outcome: 'exited', exitCode: 255 });
      expect(wrong.log).toContain('Permission denied (publickey)');
      // It was the key. The host key matched, and the host answered.
      expect(wrong.log).not.toMatch(/Host key verification failed|timed out|refused/i);
      await expectValidKeyReachesRelay();
      await expectProxyServes();
    });

    it('is refused an SSH session', async () => {
      for (const request of [
        { options: [], command: 'whoami' },
        { options: ['-s'], command: 'sftp' },
      ]) {
        const refused = await sshProbe({ key: 'forwarding', request });
        const described = JSON.stringify(refused);
        expect(refused.outcome, described).toBe('exited');
        expect(refused.exitCode, described).not.toBe(0);
        // The key was accepted, and the session was what the listener turned down.
        expect(refused.log, described).not.toMatch(/Permission denied|Host key verification/);
        expect(refused.log, described).toMatch(/administratively prohibited|refused/i);
      }
      await expectValidKeyReachesRelay();
      await expectProxyServes();
    });

    it('is refused a reverse forward', async () => {
      const refused = await sshProbe({
        key: 'forwarding',
        request: { options: ['-N', '-R', '127.0.0.1:19999:127.0.0.1:5037'] },
      });
      const described = JSON.stringify(refused);
      expect(refused.outcome, described).toBe('exited');
      expect(refused.exitCode, described).not.toBe(0);
      expect(refused.log, described).toMatch(/remote port forwarding failed/i);
      await expectValidKeyReachesRelay();
    });

    it.each([
      ['another port of the relay', 'susentorno-adb:5555'],
      ['the host loopback', '127.0.0.1:5037'],
      ['a service of the host on this switch', 'HOST_IP:80'],
      ['a name that is not the relay', 'host.docker.internal:80'],
    ])('is refused forwarding to %s', async (_what, template) => {
      const destination = template.replace('HOST_IP', hostIp);
      const refused = await sshProbe({ key: 'forwarding', request: { forward: destination } });
      const described = JSON.stringify(refused);
      // ssh had authenticated and was listening, so the channel is what the listener refused.
      expect(refused.outcome, described).toBe('listening');
      expect(refused.reply, described).toBe('closed');
      expect(refused.log, described).toMatch(/channel \d+: open failed/);
      await expectValidKeyReachesRelay();
      await expectProxyServes();
    });
  });

  describe('a guest moved to the Internal switch of another isolation name', () => {
    const attachedSwitch = async () =>
      (
        await exec.run(
          `(Get-VMNetworkAdapter -VMName ${quoteForPowerShell(guest!.vmName)}).SwitchName`,
        )
      ).stdout.trim();

    async function moveAdapter(toSwitch: string): Promise<void> {
      const { exitCode, stdout } = await exec.run(
        `Connect-VMNetworkAdapter -VMName ${quoteForPowerShell(guest!.vmName)} -SwitchName ${quoteForPowerShell(toSwitch)}`,
      );
      expect(exitCode, stdout).toBe(0);
      expect(await attachedSwitch(), 'the switch the VM is attached to').toBe(toSwitch);
    }

    /** The guest's one adapter, once Windows reports it connected to whichever switch it is on. */
    const WAIT_FOR_ADAPTER = [
      "$ErrorActionPreference = 'Stop'",
      '$deadline = [DateTime]::UtcNow.AddSeconds(90)',
      'do {',
      "  $adapters = @(Get-NetAdapter | Where-Object { $_.Status -ne 'Disabled' })",
      '  if ($adapters.Count -ne 1) { throw "expected one adapter, found $($adapters.Count)" }',
      "  if ($adapters[0].Status -eq 'Up') { break }",
      '  Start-Sleep -Seconds 1',
      '} while ([DateTime]::UtcNow -lt $deadline)',
      '$index = $adapters[0].ifIndex',
      'if ($adapters[0].Status -ne \'Up\') { throw "the adapter is $($adapters[0].Status)" }',
    ].join('\n');

    const CLEAR_ADDRESSES = [
      'Get-NetRoute -InterfaceIndex $index -AddressFamily IPv4 -ErrorAction SilentlyContinue |',
      "  Where-Object { $_.DestinationPrefix -eq '0.0.0.0/0' } | Remove-NetRoute -Confirm:$false",
      'Get-NetIPAddress -InterfaceIndex $index -AddressFamily IPv4 -ErrorAction SilentlyContinue |',
      '  Remove-NetIPAddress -Confirm:$false',
    ].join('\n');

    it('cannot use the service with the valid key, and finds no ADB endpoint on that switch', async () => {
      // Before the move: the key works and the guest is on the first switch.
      await expectValidKeyReachesRelay();
      expect(await attachedSwitch()).toBe(switchName);

      const subnet = findFreeSubnet(detectTakenRanges());
      expect(subnet, 'a free subnet for the second test host network').not.toBeNull();
      const { hostIp: otherIp } = await createHostNetwork({
        exec,
        isolationName: OTHER_ISOLATION_NAME,
        subnet: subnet!,
        natAdapterAlias: DEFAULT_NAT_ADAPTER,
        homedir: homedir(),
        promptSubnet: async () => subnet!,
      });
      expect(otherIp).not.toBe(hostIp);
      console.log(`${ROLE}: moving the guest to ${other.switchName} (${otherIp})`);

      await moveAdapter(other.switchName);
      await inGuest(
        [
          WAIT_FOR_ADAPTER,
          'Set-NetIPInterface -InterfaceIndex $index -Dhcp Disabled',
          CLEAR_ADDRESSES,
          `New-NetIPAddress -InterfaceIndex $index -IPAddress ${otherIp.replace(/\.1$/, '.50')} -PrefixLength 24 -DefaultGateway ${otherIp} | Out-Null`,
        ].join('\n'),
      );

      // Nothing on the other switch's host address is an ADB endpoint.
      for (const port of [sshPort, ADB_GUEST_PORT, 5037]) {
        const result = await tcpProbe(otherIp, port);
        expect(result.connect, `${otherIp}:${port}`).not.toBe('connected');
      }
      // And the guest is attached there: the host answers for that address with the MAC of its
      // adapter on that switch. So what failed was the service, not a cut-off guest.
      const hostMac = (
        await exec.run(
          `(Get-NetAdapter -Name ${quoteForPowerShell(other.adapterAlias)}).MacAddress`,
        )
      ).stdout
        .trim()
        .replace(/[^0-9a-f]/gi, '')
        .toLowerCase();
      expect(hostMac).toMatch(/^[0-9a-f]{12}$/);
      const neighbor = await probe<{ State: string; Mac: string }>(
        [
          `$n = Get-NetNeighbor -IPAddress ${otherIp} -AddressFamily IPv4 -ErrorAction SilentlyContinue | Select-Object -First 1`,
          '[ordered]@{ State = "$($n.State)"; Mac = "$($n.LinkLayerAddress)" } | ConvertTo-Json -Compress',
        ].join('\n'),
      );
      expect(neighbor.State, JSON.stringify(neighbor)).toMatch(
        /^(Reachable|Stale|Delay|Probe|Permanent)$/,
      );
      expect(neighbor.Mac.replace(/[^0-9a-f]/gi, '').toLowerCase()).toBe(hostMac);

      // The valid key, aimed at the address the service listens on, from the other switch.
      const refused = await sshProbe({
        key: 'forwarding',
        request: { forward: RELAY },
      });
      const described = JSON.stringify(refused);
      expect(refused.outcome, described).toBe('exited');
      expect(refused.log, described).toMatch(
        /connect to host \S+ port \d+: (Connection timed out|No route to host|Network is unreachable|Connection refused)/,
      );
      expect(refused.log, described).not.toMatch(/Permission denied|Host key verification/);

      // Back on the first switch, a connection succeeds.
      await moveAdapter(switchName);
      await inGuest(
        [
          WAIT_FOR_ADAPTER,
          CLEAR_ADDRESSES,
          'Set-NetIPInterface -InterfaceIndex $index -Dhcp Enabled',
          'Set-DnsClientServerAddress -InterfaceIndex $index -ResetServerAddresses',
          '& ipconfig /renew | Out-Null',
          `$prefix = '${hostIp.replace(/\d+$/, '')}'`,
          '$deadline = [DateTime]::UtcNow.AddSeconds(90)',
          'while (-not (Get-NetIPAddress -InterfaceIndex $index -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress.StartsWith($prefix) })) {',
          "  if ([DateTime]::UtcNow -gt $deadline) { throw 'no address from the first switch' }",
          '  Start-Sleep -Seconds 1',
          '}',
        ].join('\n'),
      );
      await relaunch();
      await expectOneDevice();
      expect(await adb(`shell getprop ${MARKER_PROPERTY}`)).toBe(emulator.marker);
      await expectProxyServes();
    });
  });

  describe('access ends when it should', () => {
    it('is cut when the emulator disconnects, and restored in the same run when it returns', async () => {
      const tunnel = await inGuest('(Get-Process ssh -ErrorAction Stop).Id -join ","');
      await expectOneDevice();

      const before = stack!.stdoutLines.length;
      await emulator.stop();
      const waiting = await waitForProxyLine(stack!, 'ADB waiting for phone', 90_000, before);

      const devices = await adbToExit('devices');
      expect(devices.output, 'devices while the emulator is gone').not.toMatch(
        /emulator-\d+\s+device/,
      );
      const shell = await adbToExit('shell echo still-there');
      expect(shell.exitCode, shell.output).not.toBe(0);
      expect(shell.output).not.toContain('still-there');
      // Only the device is gone: the SSH listener and the proxy stack still answer.
      expect(await tcpProbe(hostIp, sshPort, { listenFirst: true })).toMatchObject({
        connect: 'connected',
        banner: expect.stringMatching(/^SSH-2\.0-/),
      });
      await expectProxyServes();

      console.log(`${ROLE}: booting the Android emulator '${avd}' again...`);
      emulator = await startAndroidEmulator(exec, avd!, roleArtifacts);
      await waitForProxyLine(stack!, 'ADB ready', 120_000, waiting + 1);
      await expectOneDevice();
      // The new boot, reached through the tunnel the guest opened before the disconnect.
      expect(await adb(`shell getprop ${MARKER_PROPERTY}`)).toBe(emulator.marker);
      expect(await inGuest('(Get-Process ssh -ErrorAction Stop).Id -join ","')).toBe(tunnel);
    }, 900_000);

    it('closes an active forward when hosting stops, while the emulator is still running', async () => {
      const exe = /^(.+?) -H /.exec(adbCommand)?.[1];
      expect(exe, adbCommand).toBeDefined();
      const message = `streamed-${randomBytes(8).toString('hex')}`;
      await inGuest(
        [
          "$ErrorActionPreference = 'Stop'",
          "$log = Join-Path $env:TEMP 'logcat-forward.txt'",
          'Remove-Item -LiteralPath $log -Force -ErrorAction SilentlyContinue',
          `$process = Start-Process -FilePath '${exe}' -ArgumentList '-H', '127.0.0.1', '-P', '${ADB_GUEST_PORT}', 'logcat', '-s', 'SusentornoTest' -RedirectStandardOutput $log -WindowStyle Hidden -PassThru`,
          '[IO.File]::WriteAllText((Join-Path $env:TEMP \'logcat-forward.pid\'), "$($process.Id)")',
        ].join('\n'),
      );
      // A forward in use: a line logged on the device arrives through the open logcat.
      await adb(`shell log -t SusentornoTest ${message}`);
      const streamed = await inGuest(
        [
          "$log = Join-Path $env:TEMP 'logcat-forward.txt'",
          '$deadline = [DateTime]::UtcNow.AddSeconds(30)',
          `while (-not ((Test-Path -LiteralPath $log) -and ((Get-Content -Raw -LiteralPath $log) -match '${message}'))) {`,
          '  if ([DateTime]::UtcNow -gt $deadline) { return "never" }',
          '  Start-Sleep -Milliseconds 500',
          '}',
          '"streamed"',
        ].join('\n'),
      );
      expect(streamed, 'the logcat that was left open').toBe('streamed');

      await stopHosting();

      const ended = JSON.parse(
        await inGuest(
          [
            "$id = [int] [IO.File]::ReadAllText((Join-Path $env:TEMP 'logcat-forward.pid'))",
            '$deadline = [DateTime]::UtcNow.AddSeconds(60)',
            'while ([DateTime]::UtcNow -lt $deadline -and ((Get-Process -Id $id -ErrorAction SilentlyContinue) -or (Get-Process ssh -ErrorAction SilentlyContinue))) {',
            '  Start-Sleep -Milliseconds 500',
            '}',
            '[ordered]@{ logcatRunning = [bool] (Get-Process -Id $id -ErrorAction SilentlyContinue); sshRunning = [bool] (Get-Process ssh -ErrorAction SilentlyContinue) } | ConvertTo-Json -Compress',
          ].join('\n'),
        ),
      );
      expect(ended).toEqual({ logcatRunning: false, sshRunning: false });

      // Hosting took the service with it, and left the emulator alone.
      expect(await isAndroidEmulatorRunning(exec), 'the emulator is still running').toBe(true);
      expect(await hostListeners(sshPort)).toBe(0);
      // The harness ends hosting with a forced kill, since Windows has no signal that
      // reaches it, so the container is left for the next start to remove. That cleanup
      // is checked by the next test.
    }, 300_000);

    it('fails the printed command with the tunnel down, starting no ADB server and using no port 5037', async () => {
      // The tunnel is down, as the test before this one showed, and so is hosting.
      const before = await describeGuestAdb();
      const localServer = await describeLocalServer();
      const failed = await adbToExit('devices');
      expect(failed.exitCode, failed.output).not.toBe(0);
      // It tried the address the launcher printed, and nothing answered there.
      expect(failed.output).toContain(`127.0.0.1:${ADB_GUEST_PORT}`);
      expect(failed.output).toMatch(/cannot connect|failed to connect|error/i);
      expect(failed.output).not.toMatch(/started successfully|daemon started/i);
      expect(await describeGuestAdb(), "the guest's ADB processes and their ports").toBe(before);
      expect(await describeLocalServer()).toBe(localServer);
      expect(before).toMatch(/listening on: 5037$/);
    });

    it('exposes no ADB listener when hosting restarts without --android', async () => {
      const restarted = await startHosting({ android: false });
      const printed = restarted.stdoutLines.join('\n');
      expect(printed).not.toMatch(/ADB (service listening|ready|waiting)/);
      expect(await hostListeners(sshPort)).toBe(0);
      expect(await findAdbContainers(envPaths(envParent), ISOLATION_NAME)).toEqual([]);

      const connect = await tcpProbe(hostIp, sshPort);
      expect(connect.connect, JSON.stringify(connect)).not.toBe('connected');
      const launcher = await inGuestToExit(`& '${launcherPath}'; exit $LASTEXITCODE`);
      expect(launcher.exitCode, launcher.stdout).not.toBe(0);
      expect(launcher.stderr).toContain('cannot reach the ADB service');
      // Hosting itself is up, and the assignment is still saved.
      await expectProxyServes();
      expect(readAndroidAssignment(envPaths(envParent), ISOLATION_NAME)).not.toBeNull();
    });

    it('serves the same emulator again when hosting restarts with --android', async () => {
      await stopHosting();
      await startHosting({ android: true });
      await relaunch();
      await expectOneDevice();
      // The same boot as before hosting stopped: the emulator was never restarted.
      expect(await adb(`shell getprop ${MARKER_PROPERTY}`)).toBe(emulator.marker);
    });

    it('refuses to start with --android once the assignment is cleared', async () => {
      await stopHosting();
      await runCli(['android-setup', '--clear']);
      expect(readAndroidAssignment(envPaths(envParent), ISOLATION_NAME)).toBeNull();

      // Hosting was ended by a forced kill, which may have left its container behind.
      const leftBefore = await findAdbContainers(envPaths(envParent), ISOLATION_NAME);
      const refused = await runHostingToExit({
        forward: { isolationName: ISOLATION_NAME },
        extraArgs: ['--android', '--android-phone-offline'],
      });
      writeFileSync(join(roleArtifacts, 'run-hosting-refused.log'), refused.output);
      expect(refused.exitCode, refused.output).not.toBe(0);
      expect(refused.output).toMatch(/needs an assigned device/);
      expect(refused.output).toContain(
        `susentorno android-setup --isolation-name ${ISOLATION_NAME}`,
      );
      // Nothing was started: no listener, and no container beyond those already there.
      expect(await hostListeners(sshPort)).toBe(0);
      expect(await findAdbContainers(envPaths(envParent), ISOLATION_NAME)).toEqual(leftBefore);
    });
  });

  // Last, so that it covers every use of the tunnel above.
  it("left the guest's own ADB server on 5037 as it was", async () => {
    expect(localServerBefore).toMatch(/^adb \d+ started \d+\s+List of devices attached$/);
    expect(await describeLocalServer()).toBe(localServerBefore);
  });
});
