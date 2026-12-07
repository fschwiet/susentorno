import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execa } from 'execa';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startAdbSshListener } from '../../src/android/adbSshListener';
import {
  clearAndroidAssignment,
  saveAndroidAssignment,
  type AndroidAssignment,
} from '../../src/android/assignment';
import { envPaths } from '../../src/envPaths';
import { checkElevated } from '../checkElevated';

const cliPath = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const ISOLATION_NAME = 'cli-android-guest-test';
const EMULATOR = { kind: 'emulator', host: '127.0.0.1', port: 5555 } as const;

let dir: string;
let fakeAdapter: string;

beforeAll(async () => {
  await checkElevated();
  dir = mkdtempSync(join(tmpdir(), 'susentorno-android-setup-guest-'));
  mkdirSync(envPaths(dir).root);
  // This tier has no Internal switch, so one is listed on an otherwise unused loopback address.
  fakeAdapter = join(dir, 'fakeAdapter.mjs');
  writeFileSync(
    fakeAdapter,
    `import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
os.networkInterfaces = () => ({
  'vEthernet (susentorno-${ISOLATION_NAME}-internal)': [
    { address: '127.94.1.1', netmask: '255.255.255.0', family: 'IPv4', internal: false },
  ],
});
syncBuiltinESMExports();
`,
  );
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const run = (args: string[], cwd = dir) =>
  execa('node', [cliPath, 'android-setup-guest', ...args], {
    cwd,
    reject: false,
    input: '',
    timeout: 50_000,
    env: { NODE_OPTIONS: `--import ${pathToFileURL(fakeAdapter).href}` },
  });
const runIsolated = (...args: string[]) => run(['--isolation-name', ISOLATION_NAME, ...args]);

describe('susentorno android-setup-guest', () => {
  it('documents its options, its prerequisites, and that it leaves the VM alone', async () => {
    const { exitCode, stdout } = await run(['--help']);
    expect(exitCode).toBe(0);
    const help = stdout.replace(/\s+/g, ' ');
    for (const text of [
      '--vm-name',
      '--guest-username',
      '--isolation-name',
      'elevated (Administrator)',
      "'susentorno run-hosting --android'",
      'never moved, stopped, or started',
    ]) {
      expect(help, text).toContain(text);
    }
    expect(help).not.toMatch(/password/i);
  });

  it('has no password option', async () => {
    const { exitCode, stderr } = await run(['--guest-password', 'hunter2']);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("unknown option '--guest-password'");
  });

  it('refuses a directory with no environment', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'susentorno-android-setup-guest-empty-'));
    try {
      const { exitCode, stderr } = await run([], empty);
      expect(exitCode).toBe(1);
      expect(stderr).toContain("run 'susentorno init' first");
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it('refuses an invalid isolation name and one without a host network', async () => {
    const invalid = await run(['--isolation-name', 'bad name!']);
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stderr).toContain('only letters, digits, and hyphens are allowed');
    expect(invalid.stderr).not.toMatch(/\n\s+at /);
    const missing = await run(['--isolation-name', 'does-not-exist']);
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain('create-host-network --isolation-name does-not-exist');
  });

  it('refuses a missing assignment and names the setup command', async () => {
    clearAndroidAssignment(envPaths(dir), ISOLATION_NAME);
    const { exitCode, stderr } = await runIsolated();
    expect(exitCode).toBe(1);
    expect(stderr).toContain(`'susentorno android-setup --isolation-name ${ISOLATION_NAME}'`);
  });

  describe('with an assignment', () => {
    let assignment: AndroidAssignment;
    beforeAll(() => {
      ({ assignment } = saveAndroidAssignment(envPaths(dir), ISOLATION_NAME, EMULATOR));
    });

    it('refuses when ADB is not being hosted, before any prompt', async () => {
      const { exitCode, stdout, stderr } = await runIsolated();
      expect(exitCode).toBe(1);
      expect(stderr).toContain('is not answering at 127.94.1.1:15022');
      expect(stderr).toContain(
        `'susentorno run-hosting --android --isolation-name ${ISOLATION_NAME}'`,
      );
      expect(stdout).not.toContain('Hyper-V VM name');
    });

    it('refuses a VM that does not exist before it asks for the password', async () => {
      const listener = await startAdbSshListener({
        address: '127.94.1.1',
        port: 15022,
        hostKey: assignment.sshHostKey,
        forwardingKey: assignment.forwardingKey,
        openRelay: () => undefined,
      });
      try {
        const { exitCode, stdout, stderr } = await runIsolated(
          ...['--vm-name', 'susentorno-no-such-vm', '--guest-username', 'dev'],
        );
        expect(exitCode).toBe(1);
        expect(stderr).toContain("no VM named exactly 'susentorno-no-such-vm'");
        expect(stdout).not.toContain('Guest password');
      } finally {
        await listener.close();
      }
    });
  });
});
