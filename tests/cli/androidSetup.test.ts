import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execa } from 'execa';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { androidAssignmentFile, saveAndroidAssignment } from '../../src/android/assignment';
import { envPaths } from '../../src/envPaths';
import { checkElevated } from '../checkElevated';

const cliPath = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const credentialsFixture = fileURLToPath(new URL('../fixtures/credentials.json', import.meta.url));
const authFixture = fileURLToPath(new URL('../fixtures/auth.json', import.meta.url));

// android-setup itself requires an elevated host
beforeAll(checkElevated);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'susentorno-android-setup-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const androidSetup = (...args: string[]) =>
  execa('node', [cliPath, 'android-setup', ...args], { cwd: dir, reject: false });

describe('susentorno android-setup: command surface', () => {
  it('documents its options, elevation, and that the emulator is for tests', async () => {
    const { exitCode, stdout } = await androidSetup('--help');
    expect(exitCode).toBe(0);
    const help = stdout.replace(/\s+/g, ' ');
    for (const phrase of [
      '--isolation-name <name>',
      '--clear',
      'elevated (Administrator)',
      '--serial <usb-serial>',
      'usbipd-win',
      'Enable USB debugging on the phone first',
      'Requires Docker',
    ]) {
      expect(help, phrase).toContain(phrase);
    }
    expect(help).toMatch(/--emulator-endpoint <host:port> [^-]*\(test use only\)/);
  });

  it.each([
    ['192.168.1.5:5555', 'not host loopback'],
    ['127.0.0.1', 'is not <host:port>'],
  ])('refuses the emulator endpoint %s', async (endpoint, reason) => {
    const { exitCode, stderr } = await androidSetup('--emulator-endpoint', endpoint);
    expect(exitCode).toBe(1);
    expect(stderr).toContain(reason);
  });

  it('refuses --clear together with a device', async () => {
    const { exitCode, stderr } = await androidSetup(
      '--clear',
      '--emulator-endpoint',
      '127.0.0.1:5555',
    );
    expect(exitCode).toBe(1);
    expect(stderr).toContain('cannot be used with option');
  });

  it.each([
    ['a$(calc)', 'is not a usable USB serial'],
    ['5&109d12e&0&1', 'is not a usable USB serial'],
  ])('refuses the unsafe --serial %s before reading anything', async (serial, reason) => {
    const { exitCode, stderr } = await androidSetup('--serial', serial);
    expect(exitCode).toBe(1);
    expect(stderr).toContain(reason);
  });

  it.each([['--clear'], ['--emulator-endpoint', '127.0.0.1:5555']])(
    'refuses --serial together with %s',
    async (...other) => {
      const { exitCode, stderr } = await androidSetup('--serial', 'ABC123', ...other);
      expect(exitCode).toBe(1);
      expect(stderr).toContain('cannot be used with option');
    },
  );

  it('names a missing environment when given no device', async () => {
    const { exitCode, stderr } = await androidSetup();
    expect(exitCode).toBe(1);
    expect(stderr).toContain("run 'susentorno init' first");
  });
});

describe('susentorno android-setup: missing prerequisites', () => {
  it('names a missing environment', async () => {
    const { exitCode, stderr } = await androidSetup('--emulator-endpoint', '127.0.0.1:5555');
    expect(exitCode).toBe(1);
    expect(stderr).toContain('no .susentorno in');
    expect(stderr).toContain("run 'susentorno init' first");
  });

  it('names a missing host network and saves nothing', async () => {
    mkdirSync(envPaths(dir).root);
    const { exitCode, stderr } = await androidSetup(
      '--isolation-name',
      'does-not-exist',
      '--emulator-endpoint',
      '127.0.0.1:5555',
    );
    expect(exitCode).toBe(1);
    expect(stderr).toContain(
      "Run 'susentorno create-host-network --isolation-name does-not-exist' first.",
    );
    expect(existsSync(envPaths(dir).androidDir)).toBe(false);
  });
});

describe('susentorno android-setup: a saved assignment', () => {
  it('is kept out of source control by the generated ignore file', async () => {
    await execa(
      'node',
      [cliPath, 'init', '--credentials', credentialsFixture, '--codex-credentials', authFixture],
      { cwd: dir },
    );
    await execa('git', ['init', '-q'], { cwd: dir });
    const paths = envPaths(dir);
    for (const isolationName of [undefined, 'test']) {
      saveAndroidAssignment(paths, isolationName, { kind: 'usb', serial: 'ABC123' });
      expect(existsSync(androidAssignmentFile(paths, isolationName))).toBe(true);
    }
    const { stdout } = await execa('git', ['ls-files', '--others', '--exclude-standard'], {
      cwd: dir,
    });
    expect(stdout).toContain('.susentorno/.gitignore');
    expect(stdout).not.toContain('.susentorno/android');
  });

  it('is removed by --clear, even without a host network', async () => {
    const paths = envPaths(dir);
    mkdirSync(paths.root);
    saveAndroidAssignment(paths, 'does-not-exist', { kind: 'usb', serial: 'ABC123' });
    const { exitCode, stdout } = await androidSetup(
      '--clear',
      '--isolation-name',
      'does-not-exist',
    );
    expect(exitCode).toBe(0);
    expect(stdout).toContain('cleared the assignment and its keys');
    expect(existsSync(androidAssignmentFile(paths, 'does-not-exist'))).toBe(false);
  });
});
