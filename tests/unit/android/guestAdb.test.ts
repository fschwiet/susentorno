import { constants, createHash, generateKeyPairSync, privateDecrypt } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AdbClientFile } from '../../../src/android/adbClient';
import {
  ADB_CHUNK_BYTES,
  GuestAdbError,
  provisionGuestAdb,
  removeGuestAdb,
} from '../../../src/android/guestAdb';
import { generateSshKeyPair } from '../../../src/android/sshKeyPair';
import type { WindowsGuestResult } from '../../../src/guestSetup/windows/guestExecutor';
import { fakeExecutors, guestOk } from '../guestSetup/windows/flowFakes';

const FOLDER = 'C:\\Users\\dev\\AppData\\Local\\susentorno-adb';
const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');
const clientFile = (name: string, data: Buffer): AdbClientFile => ({
  name,
  data,
  sha256: sha256(data),
});

const bigFile = Buffer.alloc(ADB_CHUNK_BYTES * 2 + 5, 'adb');
const CLIENT = [
  clientFile('adb.exe', bigFile),
  clientFile('AdbWinApi.dll', Buffer.from('a small library')),
];
const assignment = {
  sshHostKey: generateSshKeyPair('host'),
  forwardingKey: generateSshKeyPair('forwarding'),
};

const oneTime = generateKeyPairSync('rsa', { modulusLength: 2048 });

interface Request {
  file: string;
  offset: number;
  data: string;
  sha256: string;
  names: string[];
  blocks: string[];
  files: { name: string; data: string }[];
}

/** A guest whose ADB folder and tunnel are plain state, behind the flow tests' fake executor. */
function fakeGuest() {
  const guest = {
    openSsh: true,
    files: new Map<string, Buffer>(),
    /** Files whose content only the guest user account can read. */
    restricted: new Set<string>(),
    tunnel: false,
    /** Flips a bit in whatever is sent. */
    corrupts: false,
    override: {} as Record<string, WindowsGuestResult | Error>,
    operations: [] as string[],
    scripts: [] as string[],
    provision(overrides: Partial<Parameters<typeof provisionGuestAdb>[1]> = {}) {
      return provisionGuestAdb(executor(), {
        assignment,
        hostIp: '192.168.67.1',
        clientFiles: CLIENT,
        ...overrides,
      });
    },
    remove: () => removeGuestAdb(executor()),
    text: (name: string) => guest.files.get(name)?.toString('utf8'),
  };
  const ok = (value: object = {}) => guestOk(JSON.stringify({ Outcome: 'ok', ...value }));
  const { create } = fakeExecutors((script) => {
    const operation = /^# susentorno adb: ([\w-]+)/.exec(script)![1];
    const request = JSON.parse(
      /^\$request = '(.*)' \| ConvertFrom-Json$/m.exec(script)![1].replace(/''/g, "'"),
    ) as Request;
    guest.operations.push(operation);
    guest.scripts.push(script);
    const override = guest.override[operation];
    if (override) return override;
    switch (operation) {
      case 'inspect':
        return ok({
          OpenSsh: guest.openSsh,
          Folder: FOLDER,
          Files: request.names
            .filter((name) => guest.files.has(name))
            .map((name) => ({ Name: name, Sha256: sha256(guest.files.get(name)!) })),
        });
      case 'append': {
        const partial = `${request.file}.partial`;
        const before = request.offset === 0 ? Buffer.alloc(0) : guest.files.get(partial)!;
        expect(before.length).toBe(request.offset);
        const data = Buffer.from(request.data, 'base64');
        if (guest.corrupts) data[0] ^= 1;
        guest.files.set(partial, Buffer.concat([before, data]));
        return ok();
      }
      case 'commit': {
        const data = guest.files.get(`${request.file}.partial`)!;
        guest.files.delete(`${request.file}.partial`);
        if (sha256(data) !== request.sha256) return guestOk('{"Outcome":"mismatch"}');
        guest.files.set(request.file, data);
        return ok();
      }
      case 'configure':
        guest.tunnel = false;
        for (const { name, data } of request.files)
          guest.files.set(name, Buffer.from(data, 'base64'));
        return ok();
      case 'prepare-key': {
        const { n, e } = oneTime.publicKey.export({ format: 'jwk' });
        const base64 = (value = '') => Buffer.from(value, 'base64url').toString('base64');
        return ok({ Modulus: base64(n), Exponent: base64(e) });
      }
      case 'install-key': {
        const padding = { padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' };
        const decrypt = (block: string) =>
          privateDecrypt({ key: oneTime.privateKey, ...padding }, Buffer.from(block, 'base64'));
        guest.files.set(request.file, Buffer.concat(request.blocks.map(decrypt)));
        guest.restricted.add(request.file);
        return ok();
      }
      case 'remove': {
        const removed = guest.files.size > 0;
        guest.files.clear();
        guest.tunnel = false;
        return ok({ Removed: removed });
      }
      default:
        throw new Error(`unexpected operation ${operation}`);
    }
  });
  const executor = () =>
    create({ vmName: 'win-dev', credential: { username: 'dev', password: 'pw' } });
  return guest;
}

const failureOf = async (work: Promise<unknown>): Promise<Error> =>
  work.then(
    () => {
      throw new Error('expected a failure');
    },
    (error: Error) => error,
  );

describe('provisionGuestAdb', () => {
  it('installs the client, launcher, keys, and endpoint, and names the launcher', async () => {
    const guest = fakeGuest();
    const { launcherPath } = await guest.provision();

    expect(launcherPath).toBe(`${FOLDER}\\connect.cmd`);
    expect(guest.files.get('platform-tools\\adb.exe')!.equals(bigFile)).toBe(true);
    expect(guest.text('platform-tools\\AdbWinApi.dll')).toBe('a small library');
    expect(guest.text('connect.cmd')).toContain('connect.ps1');
    expect(guest.text('connect.cmd')).not.toMatch(/[^\r]\n/);
    expect(guest.text('connect.ps1')).toContain('settings.json');
    expect(JSON.parse(guest.text('settings.json')!)).toEqual({
      sshHost: '192.168.67.1',
      sshPort: 15022,
      relay: 'susentorno-adb:5037',
      guestPort: 15037,
    });
    const [type, key] = assignment.sshHostKey.publicKey.split(' ');
    expect(guest.text('known_hosts')).toBe(`[192.168.67.1]:15022 ${type} ${key}\n`);
    expect(guest.text('forwarding_key')!.trim()).toBe(assignment.forwardingKey.privateKey.trim());
    expect([...guest.restricted]).toEqual(['forwarding_key']);
    expect([...guest.files.keys()].some((name) => name.endsWith('.partial'))).toBe(false);
  });

  it('never installs the private half of the SSH host key', async () => {
    const guest = fakeGuest();
    await guest.provision();
    const body = assignment.sshHostKey.privateKey.split('\n')[2];
    for (const data of guest.files.values()) expect(data.includes(body)).toBe(false);
  });

  it('sends a large file in chunks', async () => {
    const guest = fakeGuest();
    await guest.provision({ clientFiles: [CLIENT[0]] });
    expect(guest.operations.filter((name) => name === 'append')).toHaveLength(3);
  });

  it('sends no client file again, and leaves the tunnel open, when nothing changed', async () => {
    const guest = fakeGuest();
    await guest.provision();
    guest.operations = [];
    guest.tunnel = true;
    await guest.provision();
    expect(guest.operations).not.toContain('append');
    expect(guest.tunnel).toBe(true);
  });

  it('sends only the client file that differs', async () => {
    const guest = fakeGuest();
    await guest.provision();
    guest.files.set('platform-tools\\AdbWinApi.dll', Buffer.from('another version'));
    guest.operations = [];
    await guest.provision();
    expect(guest.operations.filter((name) => name === 'append')).toHaveLength(1);
    expect(guest.text('platform-tools\\AdbWinApi.dll')).toBe('a small library');
  });

  it('replaces the keys and closes the old tunnel after a new assignment', async () => {
    const guest = fakeGuest();
    await guest.provision();
    guest.tunnel = true;
    const forwardingKey = generateSshKeyPair('new');
    await guest.provision({ assignment: { ...assignment, forwardingKey } });
    expect(guest.text('forwarding_key')!.trim()).toBe(forwardingKey.privateKey.trim());
    expect(guest.tunnel).toBe(false);
  });

  it('refuses a client file that arrives altered, and installs no key', async () => {
    const guest = fakeGuest();
    guest.corrupts = true;
    const error = await failureOf(guest.provision());
    expect(error).toBeInstanceOf(GuestAdbError);
    expect(error.message).toContain('adb.exe');
    expect(error.message).toContain('SHA-256');
    expect(guest.files.has('platform-tools\\adb.exe')).toBe(false);
    expect(guest.files.has('forwarding_key')).toBe(false);
  });

  it('changes nothing in a guest without the Windows OpenSSH client, and names the fix', async () => {
    const guest = fakeGuest();
    guest.openSsh = false;
    const error = await failureOf(guest.provision());
    expect(error).toBeInstanceOf(GuestAdbError);
    expect(error.message).toContain('OpenSSH client');
    expect(error.message).toContain('Add-WindowsCapability');
    expect(guest.files.size).toBe(0);
  });

  it('reports what the guest said about a failed operation', async () => {
    const guest = fakeGuest();
    guest.override.configure = guestOk('{"Outcome":"error","Message":"The disk is full."}');
    const error = await failureOf(guest.provision());
    expect(error).toBeInstanceOf(GuestAdbError);
    expect(error.message).toContain('The disk is full.');
    expect(error.message).toContain("'win-dev'");
  });

  // What a script contains can reach the guest's event log and any error that quotes it.
  it('puts the private key in no script, in any encoding', async () => {
    const guest = fakeGuest();
    const progress: string[] = [];
    await guest.provision({ onProgress: (line) => progress.push(line) });
    const { privateKey } = assignment.forwardingKey;
    const body = privateKey.split('\n').filter((line) => line && !line.startsWith('-----'));
    const sent = [...guest.scripts, ...progress].join('\n');
    const decoded = [...sent.matchAll(/[A-Za-z0-9+/=]{24,}/g)]
      .map(([run]) => Buffer.from(run, 'base64').toString('latin1'))
      .join('\n');
    const raw = Buffer.from(body.join(''), 'base64').toString('latin1').slice(-64);
    for (const text of [sent, decoded]) {
      expect(text).not.toContain('PRIVATE KEY');
      for (const part of [...body, raw]) expect(text).not.toContain(part);
    }
  });
});

describe('removeGuestAdb', () => {
  it('removes everything provisioning installed and closes the tunnel', async () => {
    const guest = fakeGuest();
    await guest.provision();
    guest.tunnel = true;
    expect(await guest.remove()).toEqual({ removed: true });
    expect(guest.files.size).toBe(0);
    expect(guest.tunnel).toBe(false);
  });

  it('succeeds when there is nothing to remove, with or without OpenSSH', async () => {
    const guest = fakeGuest();
    guest.openSsh = false;
    expect(await guest.remove()).toEqual({ removed: false });
  });

  it('fails when the guest could not remove it all', async () => {
    const guest = fakeGuest();
    guest.override.remove = guestOk('{"Outcome":"error","Message":"adb.exe is in use"}');
    expect((await failureOf(guest.remove())).message).toContain('adb.exe is in use');
  });
});
