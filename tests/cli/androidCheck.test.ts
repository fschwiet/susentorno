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

const cliPath = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const ISOLATION_NAME = 'cli-android-check-test';
const ADDRESS = '127.94.3.1';
const EMULATOR = { kind: 'emulator', host: '127.0.0.1', port: 5555 } as const;

let dir: string;
let otherDir: string;
let fakeAdapter: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'susentorno-android-check-'));
  otherDir = mkdtempSync(join(tmpdir(), 'susentorno-android-check-other-'));
  mkdirSync(envPaths(dir).root);
  mkdirSync(envPaths(otherDir).root);
  // This tier has no Internal switch, so one is listed on an otherwise unused loopback address.
  fakeAdapter = join(dir, 'fakeAdapter.mjs');
  writeFileSync(
    fakeAdapter,
    `import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
os.networkInterfaces = () => ({
  'vEthernet (susentorno-${ISOLATION_NAME}-internal)': [
    { address: '${ADDRESS}', netmask: '255.255.255.0', family: 'IPv4', internal: false },
  ],
});
syncBuiltinESMExports();
`,
  );
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(otherDir, { recursive: true, force: true });
});

const run = (args: string[], cwd = dir) =>
  execa('node', [cliPath, 'android-check', ...args], {
    cwd,
    reject: false,
    input: '',
    timeout: 50_000,
    env: { NODE_OPTIONS: `--import ${pathToFileURL(fakeAdapter).href}` },
  });
const runIsolated = (...args: string[]) => run(['--isolation-name', ISOLATION_NAME, ...args]);

const listen = (assignment: AndroidAssignment) =>
  startAdbSshListener({
    address: ADDRESS,
    port: 15022,
    hostKey: assignment.sshHostKey,
    forwardingKey: assignment.forwardingKey,
    openRelay: () => undefined,
  });

describe('susentorno android-check', () => {
  it('documents what it reports, that it changes nothing, and that it needs no elevation', async () => {
    const { exitCode, stdout } = await run(['--help']);
    expect(exitCode).toBe(0);
    const help = stdout.replace(/\s+/g, ' ');
    for (const text of [
      '--isolation-name',
      'PASS, FAIL, or INCONCLUSIVE',
      'only PASS exits 0',
      'changes nothing and needs no elevation',
      "'susentorno run-hosting --android'",
    ]) {
      expect(help, text).toContain(text);
    }
  });

  it('is INCONCLUSIVE in a directory with no environment, and says what to run', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'susentorno-android-check-empty-'));
    try {
      const { exitCode, stdout } = await run([], empty);
      expect(exitCode).toBe(1);
      expect(stdout).toContain('INCONCLUSIVE Environment: no .susentorno in');
      expect(stdout).toContain("'susentorno init'");
      expect(stdout).toMatch(/Result: INCONCLUSIVE$/);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it('refuses an invalid isolation name without a stack trace', async () => {
    const { exitCode, stderr } = await run(['--isolation-name', 'bad name!']);
    expect(exitCode).toBe(1);
    expect(stderr).toContain('only letters, digits, and hyphens are allowed');
    expect(stderr).not.toMatch(/\n\s+at /);
  });

  it('is INCONCLUSIVE with no host network, and names the command that creates it', async () => {
    const { exitCode, stdout } = await run(['--isolation-name', 'does-not-exist']);
    expect(exitCode).toBe(1);
    expect(stdout).toContain('create-host-network --isolation-name does-not-exist');
    expect(stdout).toMatch(/Result: INCONCLUSIVE$/);
  });

  it('is INCONCLUSIVE with no assignment, and names the setup command', async () => {
    clearAndroidAssignment(envPaths(dir), ISOLATION_NAME);
    const { exitCode, stdout } = await runIsolated();
    expect(exitCode).toBe(1);
    expect(stdout).toContain(`'susentorno android-setup --isolation-name ${ISOLATION_NAME}'`);
    expect(stdout).toMatch(/Result: INCONCLUSIVE$/);
  });

  describe('with an assignment', () => {
    let assignment: AndroidAssignment;
    beforeAll(() => {
      ({ assignment } = saveAndroidAssignment(envPaths(dir), ISOLATION_NAME, EMULATOR));
    });

    it('is INCONCLUSIVE with no enabled run, with all six checks listed as not checked', async () => {
      const { exitCode, stdout, stderr } = await runIsolated();
      expect(exitCode).toBe(1);
      expect(stderr).toBe('');
      expect(stdout).toContain(`no ADB service answers at ${ADDRESS}:15022`);
      expect(stdout).toContain(
        `'susentorno run-hosting --android --isolation-name ${ISOLATION_NAME}'`,
      );
      for (const name of [
        'Windows USB visibility',
        'Attachment to WSL',
        'Current node',
        'Container grant',
        'ADB authorization',
        'Shell echo',
      ]) {
        expect(stdout).toContain(`INCONCLUSIVE ${name}: not checked`);
      }
      expect(stdout).toMatch(/Result: INCONCLUSIVE$/);
      expect(stdout).not.toContain('PASS         Enabled run');
    });

    it('is INCONCLUSIVE for a run that belongs to another environment, and names the fix', async () => {
      const { assignment: other } = saveAndroidAssignment(
        envPaths(otherDir),
        ISOLATION_NAME,
        EMULATOR,
      );
      const listener = await listen(other);
      try {
        const { exitCode, stdout } = await runIsolated();
        expect(exitCode).toBe(1);
        expect(stdout).toContain('belongs to a run for another environment');
        expect(stdout).toContain(
          `'susentorno run-hosting --android --isolation-name ${ISOLATION_NAME}'`,
        );
        expect(stdout).toMatch(/Result: INCONCLUSIVE$/);
      } finally {
        await listener.close();
      }
    });

    it('reports an emulator as INCONCLUSIVE for every USB check, though its run is serving', async () => {
      const listener = await listen(assignment);
      try {
        const { exitCode, stdout } = await runIsolated();
        expect(exitCode).toBe(1);
        expect(stdout).toContain('PASS         Enabled run:');
        expect(stdout).toContain(
          'INCONCLUSIVE Windows USB visibility: the assignment is an emulator',
        );
        expect(stdout).toMatch(/Result: INCONCLUSIVE$/);
        expect(stdout).not.toContain('FAIL');
      } finally {
        await listener.close();
      }
    });
  });
});
