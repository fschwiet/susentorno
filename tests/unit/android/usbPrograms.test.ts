import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { templatesDir } from '../../../src/templates';

/*
 * The fixed programs that run in the ADB image against the kernel's USB device list, here
 * against a directory tree laid out as /sys/bus/usb/devices and /dev/bus/usb are.
 */
const program = (name: string): string => join(templatesDir(), 'android-adb', name);

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'susentorno-usb-programs-'));
  mkdirSync(join(root, 'sys', 'bus', 'usb', 'devices'), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function plug(
  name: string,
  { serial, bus = '1', device = '2' }: { serial?: string; bus?: string; device?: string },
): void {
  const directory = join(root, 'sys', 'bus', 'usb', 'devices', name);
  mkdirSync(directory, { recursive: true });
  const files = { busnum: bus, devnum: device, idVendor: '18d1', idProduct: '4ee7' };
  for (const [file, value] of Object.entries({ ...files, ...(serial ? { serial } : {}) })) {
    writeFileSync(join(directory, file), `${value}\n`);
  }
  const node = join(root, 'dev', 'bus', 'usb', bus.padStart(3, '0'), device.padStart(3, '0'));
  mkdirSync(dirname(node), { recursive: true });
  writeFileSync(node, '');
}
const unplug = (name: string): void =>
  rmSync(join(root, 'sys', 'bus', 'usb', 'devices', name), { recursive: true, force: true });

describe('usbDevices.mjs', () => {
  const list = async () =>
    JSON.parse((await execa('node', [program('usbDevices.mjs'), root])).stdout);

  it('lists devices with their serial and current node, and nothing that is not a device', async () => {
    plug('1-1', { serial: 'SIMPHONE0001', device: '2' });
    plug('1-2.3', { serial: 'SIMPHONE0002', bus: '2', device: '17' });
    plug('1-3', {});
    // A root hub, which the kernel lists beside the devices.
    plug('usb1', { serial: 'vhci_hcd.0' });
    const devices = (await list()).sort((a: { node: string }, b: { node: string }) =>
      a.node.localeCompare(b.node),
    );
    expect(devices).toEqual([
      { serial: 'SIMPHONE0001', vendorId: '18d1', productId: '4ee7', node: '/dev/bus/usb/001/002' },
      { serial: null, vendorId: '18d1', productId: '4ee7', node: '/dev/bus/usb/001/002' },
      { serial: 'SIMPHONE0002', vendorId: '18d1', productId: '4ee7', node: '/dev/bus/usb/002/017' },
    ]);
  });

  it('lists nothing while the kernel has no USB subsystem', async () => {
    rmSync(join(root, 'sys'), { recursive: true });
    expect(await list()).toEqual([]);
  });

  it('skips a device whose numbers are not numbers', async () => {
    plug('1-1', { serial: 'A', bus: '../..', device: '2' });
    expect(await list()).toEqual([]);
  });
});

/** Runs the watcher, collecting its lines. */
function watch(serial: string, node: string) {
  const child = spawn('node', [program('usbWatch.mjs'), serial, node, root, '20']);
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (text: string) => (out += text));
  const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
  const lines = async (count: number): Promise<string[]> => {
    for (let i = 0; i < 400 && out.split('\n').filter(Boolean).length < count; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return out.split('\n').filter(Boolean);
  };
  return { child, exited, lines };
}

describe('usbWatch.mjs', () => {
  const NODE = '/dev/bus/usb/001/002';

  it('reports ok for the assigned device at its node, and then its loss', async () => {
    plug('1-1', { serial: 'SIMPHONE0001' });
    const watcher = watch('simphone0001', NODE);
    expect(await watcher.lines(1)).toEqual(['ok']);
    unplug('1-1');
    expect(await watcher.lines(2)).toEqual([
      'ok',
      'lost the assigned serial is no longer attached',
    ]);
    expect(await watcher.exited).toBe(0);
  });

  it('reports a different phone that reuses the number as lost, not as the assigned one', async () => {
    plug('1-1', { serial: 'SIMPHONE0001' });
    const watcher = watch('SIMPHONE0001', NODE);
    await watcher.lines(1);
    unplug('1-1');
    plug('1-1', { serial: 'OTHERPHONE99' });
    expect((await watcher.lines(2))[1]).toMatch(/^lost /);
  });

  it('reports the assigned phone at another node as lost', async () => {
    plug('1-1', { serial: 'SIMPHONE0001' });
    const watcher = watch('SIMPHONE0001', NODE);
    await watcher.lines(1);
    unplug('1-1');
    plug('1-1', { serial: 'SIMPHONE0001', device: '4' });
    expect(await watcher.lines(2)).toEqual([
      'ok',
      'lost the assigned phone is now at /dev/bus/usb/001/004, not /dev/bus/usb/001/002',
    ]);
  });

  it.each([
    ['nothing has the serial', () => {}, /^unverified the assigned serial is no longer attached$/],
    [
      'two devices have it',
      () => {
        plug('1-1', { serial: 'SIMPHONE0001' });
        plug('1-2', { serial: 'SIMPHONE0001', device: '3' });
      },
      /^unverified 2 attached devices have the assigned serial$/,
    ],
    [
      'the phone is at another node',
      () => plug('1-1', { serial: 'SIMPHONE0001', device: '5' }),
      /^unverified the assigned phone is now at \/dev\/bus\/usb\/001\/005/,
    ],
  ])('refuses at the start when %s', async (_name, arrange, expected) => {
    arrange();
    const watcher = watch('SIMPHONE0001', NODE);
    const [line] = await watcher.lines(1);
    expect(line).toMatch(expected);
    expect(await watcher.exited).toBe(0);
  });

  it('reports a node that cannot be opened as inaccessible, not as a lost phone', async () => {
    plug('1-1', { serial: 'SIMPHONE0001' });
    rmSync(join(root, 'dev'), { recursive: true });
    const watcher = watch('SIMPHONE0001', NODE);
    expect((await watcher.lines(1))[0]).toMatch(
      /^inaccessible \/dev\/bus\/usb\/001\/002 could not be opened read-write: ENOENT$/,
    );
  });

  it('stops when the host closes its stdin', async () => {
    plug('1-1', { serial: 'SIMPHONE0001' });
    const watcher = watch('SIMPHONE0001', NODE);
    await watcher.lines(1);
    watcher.child.stdin.end();
    expect(await watcher.exited).toBe(0);
  });

  it.each([
    ['a serial with a space', 'A B', NODE],
    ['a node outside /dev/bus/usb', 'ABC', '/etc/passwd'],
    ['a node with a path in it', 'ABC', '/dev/bus/usb/001/../002'],
  ])('refuses %s', async (_name, serial, node) => {
    const result = await execa('node', [program('usbWatch.mjs'), serial, node, root], {
      reject: false,
    });
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe('');
  });
});

describe('grantNode.mjs', () => {
  const run = (...args: string[]) =>
    execa('node', [program('grantNode.mjs'), ...args], { reject: false });

  it('changes nothing that is not a USB device node', async () => {
    const file = join(root, 'regular');
    writeFileSync(file, '');
    chmodSync(file, 0o600);
    const result = await run('20777', file);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('not a USB device node');
    expect(result.stdout).toBe('');
  });

  it.each([['0'], ['-1'], ['20777 --x'], ['abc'], ['']])('refuses the group %j', async (gid) => {
    const result = await run(gid);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('usage');
  });
});
