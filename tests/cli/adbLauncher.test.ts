import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startAdbSshListener, type AdbSshListener } from '../../src/android/adbSshListener';
import { provisionGuestAdb, removeGuestAdb } from '../../src/android/guestAdb';
import { generateSshKeyPair } from '../../src/android/sshKeyPair';
import type { WindowsGuestExecutor } from '../../src/guestSetup/windows/guestExecutor';
import { windowsSshPath } from './prerequisites';

const POWERSHELL = join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32\\WindowsPowerShell\\v1.0\\powershell.exe',
);

const assignment = {
  sshHostKey: generateSshKeyPair('host'),
  forwardingKey: generateSshKeyPair('forwarding'),
};
const adb = Buffer.alloc(800 * 1024, 'not really adb');
const clientFiles = [
  { name: 'adb.exe', data: adb, sha256: createHash('sha256').update(adb).digest('hex') },
];

let localAppData: string;
let folder: string;
let listener: AdbSshListener | undefined;
let sshPort: number;
let guestPort: number;
/** What a request for the relay gets: an ADB server's answer, no channel, or a channel that says nothing. */
let relay: 'answering' | 'absent' | 'silent';
const invoked: string[] = [];

/** Runs guest scripts on this host as the bridge does: from stdin, in Windows PowerShell. */
const localExecutor: Pick<WindowsGuestExecutor, 'vmName' | 'invoke'> = {
  vmName: 'this host',
  async invoke(script, { timeoutMs }) {
    invoked.push(script);
    const loader =
      '$encoded = [Console]::In.ReadToEnd(); ' +
      '& ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($encoded))))';
    const result = await execa(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', loader], {
      input: Buffer.from(script, 'utf8').toString('base64'),
      env: { LOCALAPPDATA: localAppData, PSModulePath: undefined },
      reject: false,
      timeout: timeoutMs,
    });
    return {
      exitCode: result.exitCode ?? 1,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
    };
  },
};

function openRelay(): Duplex | undefined {
  if (relay === 'absent') return undefined;
  return new Duplex({
    read() {},
    write(_chunk, _encoding, callback) {
      if (relay === 'answering') this.push('OKAY00040029');
      callback();
    },
  });
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startListener(): Promise<void> {
  listener = await startAdbSshListener({
    address: '127.0.0.1',
    port: sshPort,
    hostKey: assignment.sshHostKey,
    forwardingKey: assignment.forwardingKey,
    openRelay,
  });
}

const provision = (keys = assignment) =>
  provisionGuestAdb(localExecutor, {
    assignment: keys,
    hostIp: '127.0.0.1',
    sshPort,
    guestPort,
    clientFiles,
  });

/** As a guest user would, from a console whose policy refuses scripts, with output captured. */
const launch = () =>
  execa('cmd.exe', ['/d', '/c', join(folder, 'connect.cmd')], {
    env: { PSExecutionPolicyPreference: 'Restricted' },
    reject: false,
    timeout: 60_000,
  });

const tunnelPid = (): number => Number(readFileSync(join(folder, 'tunnel.pid'), 'utf8'));
const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(!existsSync(windowsSshPath))('the ADB launcher, installed on this host', () => {
  beforeEach(async () => {
    // A space, as in the profile of an account named "First Last".
    localAppData = mkdtempSync(join(tmpdir(), 'susentorno adb launcher-'));
    folder = join(localAppData, 'susentorno-adb');
    sshPort = await freePort();
    guestPort = await freePort();
    relay = 'answering';
    invoked.length = 0;
    await startListener();
  });

  afterEach(async () => {
    await removeGuestAdb(localExecutor);
    await listener?.close();
    rmSync(localAppData, { recursive: true, force: true });
  }, 60_000);

  it('opens a tunnel, reuses it, and prints the whole command', async () => {
    await provision();
    const first = await launch();
    expect(first.stderr).not.toContain('not serving');
    expect(first.exitCode).toBe(0);
    expect(first.stdout).toBe(
      `"${join(folder, 'platform-tools', 'adb.exe')}" -H 127.0.0.1 -P ${guestPort}`,
    );
    const pid = tunnelPid();

    const second = await launch();
    expect(second.stdout).toBe(first.stdout);
    expect(tunnelPid()).toBe(pid);

    // A rerun of provisioning sends no client file again and keeps the tunnel.
    invoked.length = 0;
    await provision();
    expect(invoked.some((script) => script.startsWith('# susentorno adb: append'))).toBe(false);
    expect(isRunning(pid)).toBe(true);

    expect(await removeGuestAdb(localExecutor)).toEqual({ removed: true });
    expect(isRunning(pid)).toBe(false);
    expect(existsSync(folder)).toBe(false);
    expect(await removeGuestAdb(localExecutor)).toEqual({ removed: false });
  }, 120_000);

  it('limits the private key to the account, and shows it to no process or log', async () => {
    await provision();
    const { stdout: access } = await execa(
      POWERSHELL,
      [
        '-NoProfile',
        '-Command',
        `$acl = [IO.File]::GetAccessControl('${join(folder, 'forwarding_key')}'); ` +
          `$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; ` +
          `$rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])); ` +
          `"$($acl.AreAccessRulesProtected) $($rules.Count) $($rules[0].IdentityReference.Value -eq $me)"`,
      ],
      { env: { PSModulePath: undefined } },
    );
    expect(access).toBe('True 1 True');
    expect(existsSync(join(folder, 'forwarding_key.rsa'))).toBe(false);
    expect(readFileSync(join(folder, 'forwarding_key'), 'utf8').trim()).toBe(
      assignment.forwardingKey.privateKey.trim(),
    );

    const { stdout, stderr } = await launch();
    const { stdout: commandLine } = await execa(POWERSHELL, [
      '-NoProfile',
      '-Command',
      `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${tunnelPid()}').CommandLine`,
    ]);
    expect(commandLine).toContain('forwarding_key');
    // ssh lets nobody read its log while it runs.
    process.kill(tunnelPid());
    const log = await vi.waitFor(() => readFileSync(join(folder, 'tunnel.log'), 'utf8'), 10_000);
    const shown = [stdout, stderr, commandLine, log].join('\n');
    for (const line of assignment.forwardingKey.privateKey.trim().split('\n')) {
      expect(shown).not.toContain(line);
    }
  }, 120_000);

  it('opens the tunnel while the host has no device, and says so', async () => {
    relay = 'absent';
    await provision();
    const { exitCode, stdout, stderr } = await launch();
    expect(exitCode).toBe(0);
    expect(stdout).toContain(`-H 127.0.0.1 -P ${guestPort}`);
    expect(stderr).toContain('not serving a device');
  }, 120_000);

  it('reports an unreachable service, then works once it is back', async () => {
    await provision();
    await listener!.close();
    const down = await launch();
    expect(down.exitCode).toBe(1);
    expect(down.stdout).toBe('');
    expect(down.stderr).toContain(`cannot reach the ADB service at 127.0.0.1:${sshPort}`);
    for (const hint of ['--android', 'environment', 'isolation name', 'rerun the launcher']) {
      expect(down.stderr).toContain(hint);
    }
    await startListener();
    expect((await launch()).exitCode).toBe(0);
  }, 120_000);

  it('names the port when another process holds it', async () => {
    await provision();
    const holder: Server = createServer();
    await new Promise<void>((resolve) => holder.listen(guestPort, '127.0.0.1', resolve));
    try {
      const { exitCode, stdout, stderr } = await launch();
      expect(exitCode).toBe(1);
      expect(stdout).toBe('');
      expect(stderr).toContain(`port ${guestPort} on 127.0.0.1 is in use`);
      expect(stderr).toContain(`process ID ${process.pid}`);
      expect(stderr).toContain('rerun the launcher');
    } finally {
      await new Promise((resolve) => holder.close(resolve));
    }
  }, 120_000);

  it('refuses a service with another host key, without asking', async () => {
    await provision({ ...assignment, sshHostKey: generateSshKeyPair('other') });
    const { exitCode, stderr } = await launch();
    expect(exitCode).toBe(1);
    expect(stderr).toContain("does not match this guest's keys");
    expect(stderr).toContain('android-setup-guest');
  }, 120_000);

  it('replaces its own tunnel when that no longer carries anything', async () => {
    await provision();
    await launch();
    const pid = tunnelPid();
    relay = 'silent';
    expect((await launch()).exitCode).toBe(0);
    expect(tunnelPid()).not.toBe(pid);
    expect(isRunning(pid)).toBe(false);
  }, 120_000);

  it('replaces a client file that is running', async () => {
    await provision();
    const program = join(folder, 'platform-tools', 'adb.exe');
    writeFileSync(program, readFileSync(join(process.env.SystemRoot!, 'System32', 'PING.EXE')));
    const running = spawn(program, ['-n', '60', '127.0.0.1'], { stdio: 'ignore' });
    const ended = new Promise((resolve) => running.once('exit', resolve));
    await new Promise((resolve) => running.once('spawn', resolve));
    await provision();
    await ended;
    expect(readFileSync(program).equals(adb)).toBe(true);
  }, 120_000);
});
