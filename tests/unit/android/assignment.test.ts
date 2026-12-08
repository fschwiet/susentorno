import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ssh2 from 'ssh2';
import { isUsableAdbKeyPair } from '../../../src/android/adbKeyPair';
import { envPaths, type EnvPaths } from '../../../src/envPaths';
import {
  AndroidAssignmentError,
  androidAssignmentFile,
  clearAndroidAssignment,
  parseEmulatorEndpoint,
  readAndroidAssignment,
  saveAndroidAssignment,
  writeAdbKeyFiles,
  type AssignedDevice,
} from '../../../src/android/assignment';

const EMULATOR: AssignedDevice = { kind: 'emulator', host: '127.0.0.1', port: 5555 };

let cwd: string;
let paths: EnvPaths;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'susentorno-assignment-'));
  paths = envPaths(cwd);
  mkdirSync(paths.root);
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

describe('saving an assignment', () => {
  it('has none to read until one is saved', () => {
    expect(readAndroidAssignment(paths, undefined)).toBeNull();
  });

  it.each<AssignedDevice>([EMULATOR, { kind: 'usb', serial: 'R5CT1234' }])(
    'reads back a saved $kind device with its keys',
    (device) => {
      const saved = saveAndroidAssignment(paths, 'test', device);
      expect(saved.change).toBe('created');
      expect(saved.assignment.device).toEqual(device);
      expect(readAndroidAssignment(paths, 'test')).toEqual(saved.assignment);
    },
  );

  it('creates two different usable key pairs', () => {
    const { assignment } = saveAndroidAssignment(paths, undefined, EMULATOR);
    const { sshHostKey, forwardingKey } = assignment;
    expect(sshHostKey.publicKey).not.toBe(forwardingKey.publicKey);
    for (const pair of [sshHostKey, forwardingKey]) {
      expect(pair.privateKey).toContain('BEGIN OPENSSH PRIVATE KEY');
      const privateKey = ssh2.utils.parseKey(pair.privateKey);
      const publicKey = ssh2.utils.parseKey(pair.publicKey);
      if (privateKey instanceof Error) throw privateKey;
      if (publicKey instanceof Error) throw publicKey;
      const signer = Array.isArray(privateKey) ? privateKey[0] : privateKey;
      expect(publicKey.type).toBe('ssh-ed25519');
      expect(publicKey.verify(Buffer.from('probe'), signer.sign(Buffer.from('probe')))).toBe(true);
    }
  });

  it('creates a usable ADB key pair', () => {
    const { assignment } = saveAndroidAssignment(paths, undefined, EMULATOR);
    expect(isUsableAdbKeyPair(assignment.adbKey)).toBe(true);
  });

  it('keeps every key for the same device', () => {
    const first = saveAndroidAssignment(paths, undefined, EMULATOR);
    const second = saveAndroidAssignment(paths, undefined, { ...EMULATOR });
    expect(second).toEqual({ change: 'kept', assignment: first.assignment });
  });

  it.each<AssignedDevice>([
    { kind: 'emulator', host: '127.0.0.1', port: 5557 },
    { kind: 'usb', serial: '127.0.0.1:5555' },
  ])('replaces the device and every key for a different device: %j', (device) => {
    const first = saveAndroidAssignment(paths, undefined, EMULATOR).assignment;
    const second = saveAndroidAssignment(paths, undefined, device);
    expect(second.change).toBe('replaced');
    expect(second.assignment.device).toEqual(device);
    expect(second.assignment.sshHostKey.privateKey).not.toBe(first.sshHostKey.privateKey);
    expect(second.assignment.forwardingKey.privateKey).not.toBe(first.forwardingKey.privateKey);
    expect(second.assignment.adbKey.privateKey).not.toBe(first.adbKey.privateKey);
    expect(readAndroidAssignment(paths, undefined)).toEqual(second.assignment);
  });

  it('keeps isolation names apart, including one that is literally "default"', () => {
    const unnamed = saveAndroidAssignment(paths, undefined, EMULATOR).assignment;
    const named = saveAndroidAssignment(paths, 'default', EMULATOR).assignment;
    expect(named.forwardingKey.publicKey).not.toBe(unnamed.forwardingKey.publicKey);
    clearAndroidAssignment(paths, 'default');
    expect(readAndroidAssignment(paths, 'default')).toBeNull();
    expect(readAndroidAssignment(paths, undefined)).toEqual(unnamed);
  });

  it('stays outside every VM share and the proxy directory', () => {
    const file = androidAssignmentFile(paths, 'test');
    expect(file.startsWith(join(paths.root, 'android'))).toBe(true);
    for (const exposed of [paths.vmShared, paths.vmSharedWindows, paths.proxy]) {
      expect(file.startsWith(exposed)).toBe(false);
    }
  });

  it('refuses an isolation name that could escape the assignment directory', () => {
    expect(() => androidAssignmentFile(paths, '../proxy')).toThrow('is invalid');
  });
});

describe('the ADB key files for the container', () => {
  it('hold only the pair, and go away with the assignment', () => {
    const { assignment } = saveAndroidAssignment(paths, 'test', EMULATOR);
    const dir = writeAdbKeyFiles(paths, 'test', assignment);
    expect(readdirSync(dir).sort()).toEqual(['adbkey', 'adbkey.pub']);
    expect(readFileSync(join(dir, 'adbkey'), 'utf8')).toBe(assignment.adbKey.privateKey);
    expect(readFileSync(join(dir, 'adbkey.pub'), 'utf8')).toContain(assignment.adbKey.publicKey);
    clearAndroidAssignment(paths, 'test');
    expect(existsSync(dir)).toBe(false);
  });

  it('are kept for the same device and removed when another replaces it', () => {
    const { assignment } = saveAndroidAssignment(paths, undefined, EMULATOR);
    const dir = writeAdbKeyFiles(paths, undefined, assignment);
    saveAndroidAssignment(paths, undefined, EMULATOR);
    expect(existsSync(join(dir, 'adbkey'))).toBe(true);
    saveAndroidAssignment(paths, undefined, { kind: 'usb', serial: 'OTHER' });
    expect(existsSync(join(dir, 'adbkey'))).toBe(false);
  });
});

describe('a damaged assignment', () => {
  const save = (text: string) => {
    const file = androidAssignmentFile(paths, undefined);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  };

  it.each([
    ['text that is not JSON', () => '{'],
    ['a missing device', (good: object) => JSON.stringify({ ...good, device: undefined })],
    [
      'an unknown device kind',
      (good: object) => JSON.stringify({ ...good, device: { kind: 'x' } }),
    ],
    [
      'an empty serial',
      (good: object) => JSON.stringify({ ...good, device: { kind: 'usb', serial: '' } }),
    ],
    [
      'an emulator that is not host loopback',
      (good: object) =>
        JSON.stringify({ ...good, device: { kind: 'emulator', host: '192.168.1.5', port: 5555 } }),
    ],
    ['a missing key', (good: object) => JSON.stringify({ ...good, forwardingKey: undefined })],
    ['a missing ADB key', (good: object) => JSON.stringify({ ...good, adbKey: undefined })],
  ])('is refused and left alone: %s', (_name, damage) => {
    const good = saveAndroidAssignment(paths, undefined, EMULATOR).assignment;
    const text = damage(good);
    const file = save(text);
    expect(() => readAndroidAssignment(paths, undefined)).toThrow(AndroidAssignmentError);
    expect(() => readAndroidAssignment(paths, undefined)).toThrow('android-setup --clear');
    expect(() => saveAndroidAssignment(paths, undefined, EMULATOR)).toThrow(AndroidAssignmentError);
    expect(readFileSync(file, 'utf8')).toBe(text);
  });

  it('can still be cleared', () => {
    const file = save('{');
    expect(clearAndroidAssignment(paths, undefined)).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(clearAndroidAssignment(paths, undefined)).toBe(false);
  });
});

describe('parseEmulatorEndpoint', () => {
  it.each([
    ['127.0.0.1:5555', '127.0.0.1', 5555],
    ['localhost:5555', '127.0.0.1', 5555],
    ['LOCALHOST:5555', '127.0.0.1', 5555],
    ['127.0.0.2:65535', '127.0.0.2', 65535],
    ['[::1]:5555', '::1', 5555],
  ])('accepts host loopback %s', (value, host, port) => {
    expect(parseEmulatorEndpoint(value)).toEqual({ kind: 'emulator', host, port });
  });

  it.each([
    '192.168.1.5:5555',
    '0.0.0.0:5555',
    '[::]:5555',
    '[::ffff:192.168.1.5]:5555',
    'example.com:5555',
    '127.0.0.1.example.com:5555',
    'localhost.example.com:5555',
    'host.docker.internal:5555',
    '127.1:5555',
  ])('rejects %s, which is not host loopback', (value) => {
    expect(() => parseEmulatorEndpoint(value)).toThrow('not host loopback');
  });

  it.each([
    '',
    '127.0.0.1',
    '127.0.0.1:',
    '127.0.0.1:0',
    '127.0.0.1:65536',
    '127.0.0.1:5x',
    '::1:5555',
  ])('rejects malformed %j', (value) => {
    expect(() => parseEmulatorEndpoint(value)).toThrow(AndroidAssignmentError);
  });
});
