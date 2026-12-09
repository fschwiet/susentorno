import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { grantNode, GrantError } from '../../../templates/android-adb/grantNode.mjs';
import { listUsbDevices } from '../../../templates/android-adb/usbSysfs.mjs';
import { parseWatchArguments, watchDevice } from '../../../templates/android-adb/usbWatch.mjs';

/*
 * The fixed programs that run in the ADB image, which read the kernel's USB device list,
 * here called as modules against a directory tree laid out as /sys/bus/usb/devices and
 * /dev/bus/usb are. Their entry points, run from the real image, are tested in the
 * proxy-stack tier (tests/proxy-stack/adbUsbPrograms.test.ts).
 */

/*
 * The kernel names an interface `<device>:<config>.<n>`. A colon cannot be in a Windows file
 * name, so on Windows the fixtures use another separator, which the listing takes as a test option.
 */
const INTERFACE_SEPARATOR = process.platform === 'win32' ? '_' : ':';
const list = () => listUsbDevices(root, { interfaceSeparator: INTERFACE_SEPARATOR });

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'susentorno-usb-programs-'));
  mkdirSync(join(root, 'sys', 'bus', 'usb', 'devices'), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function plug(
  name: string,
  {
    serial,
    bus = '1',
    device = '2',
    interfaces = [],
  }: {
    serial?: string;
    bus?: string;
    device?: string;
    /** Each interface's class, subclass and protocol files, as the device supplies them. */
    interfaces?: { cls?: string; sub?: string; protocol?: string }[];
  },
): void {
  const directory = join(root, 'sys', 'bus', 'usb', 'devices', name);
  mkdirSync(directory, { recursive: true });
  const files = { busnum: bus, devnum: device, idVendor: '18d1', idProduct: '4ee7' };
  for (const [file, value] of Object.entries({ ...files, ...(serial ? { serial } : {}) })) {
    writeFileSync(join(directory, file), `${value}\n`);
  }
  interfaces.forEach((entry, index) => {
    const interfaceDirectory = join(directory, `${name}${INTERFACE_SEPARATOR}1.${index}`);
    mkdirSync(interfaceDirectory, { recursive: true });
    const values = {
      bInterfaceClass: entry.cls,
      bInterfaceSubClass: entry.sub,
      bInterfaceProtocol: entry.protocol,
    };
    for (const [file, value] of Object.entries(values)) {
      if (value !== undefined) writeFileSync(join(interfaceDirectory, file), `${value}\n`);
    }
  });
  const node = join(root, 'dev', 'bus', 'usb', bus.padStart(3, '0'), device.padStart(3, '0'));
  mkdirSync(dirname(node), { recursive: true });
  writeFileSync(node, '');
}
const unplug = (name: string): void =>
  rmSync(join(root, 'sys', 'bus', 'usb', 'devices', name), { recursive: true, force: true });

describe('listing the kernel USB devices', () => {
  it('lists devices with their serial and current node, and nothing that is not a device', () => {
    plug('1-1', { serial: 'SIMPHONE0001', device: '2' });
    plug('1-2.3', { serial: 'SIMPHONE0002', bus: '2', device: '17' });
    plug('1-3', {});
    // A root hub, which the kernel lists beside the devices.
    plug('usb1', { serial: 'vhci_hcd.0' });
    const devices = list().sort((a, b) => a.node.localeCompare(b.node));
    expect(devices).toEqual([
      {
        serial: 'SIMPHONE0001',
        vendorId: '18d1',
        productId: '4ee7',
        node: '/dev/bus/usb/001/002',
        hasAdbInterface: false,
      },
      {
        serial: null,
        vendorId: '18d1',
        productId: '4ee7',
        node: '/dev/bus/usb/001/002',
        hasAdbInterface: false,
      },
      {
        serial: 'SIMPHONE0002',
        vendorId: '18d1',
        productId: '4ee7',
        node: '/dev/bus/usb/002/017',
        hasAdbInterface: false,
      },
    ]);
  });

  describe('the ADB interface flag', () => {
    const adb = { cls: 'ff', sub: '42', protocol: '01' };
    const flagOf = (interfaces: { cls?: string; sub?: string; protocol?: string }[]) => {
      plug('1-1', { serial: 'SIMPHONE0001', interfaces });
      return list()[0].hasAdbInterface;
    };

    it('is set for a device with an ff/42/01 interface among others', () => {
      expect(
        flagOf([
          { cls: '06', sub: '01', protocol: '01' },
          { cls: '0a', sub: '00', protocol: '00' },
          adb,
        ]),
      ).toBe(true);
    });

    it('is not set for MTP-like and modem-like interfaces only', () => {
      expect(
        flagOf([
          { cls: '06', sub: '01', protocol: '01' },
          { cls: '02', sub: '02', protocol: '01' },
          { cls: 'ff', sub: '00', protocol: '00' },
        ]),
      ).toBe(false);
    });

    it.each([
      ['uppercase', { cls: 'FF', sub: '42', protocol: '01' }],
      ['a prefix', { cls: '0xff', sub: '42', protocol: '01' }],
      ['one digit', { cls: 'ff', sub: '42', protocol: '1' }],
      ['trailing text', { cls: 'ff', sub: '42', protocol: '01 extra' }],
      ['a missing file', { cls: 'ff', sub: '42' }],
    ])('is not set when a class file is malformed: %s', (_name, entry) => {
      expect(flagOf([entry])).toBe(false);
    });
  });

  it('lists nothing while the kernel has no USB subsystem', () => {
    rmSync(join(root, 'sys'), { recursive: true });
    expect(listUsbDevices(root)).toEqual([]);
  });

  it('skips a device whose numbers are not numbers', () => {
    plug('1-1', { serial: 'A', bus: '../..', device: '2' });
    expect(listUsbDevices(root)).toEqual([]);
  });
});

/** A watcher whose clock and exit the test drives, collecting what it prints. */
function watch(serial: string, node: string) {
  const parsed = parseWatchArguments([serial, node, root, '20']);
  if (!parsed) throw new Error('the arguments were refused');
  const stdin = new PassThrough();
  let out = '';
  let exitCode: number | undefined;
  let tick: (() => void) | undefined;
  let cancelled = false;
  watchDevice(parsed, {
    stdin,
    stdout: {
      write(text, callback) {
        out += text;
        callback?.();
      },
    },
    exit: (code) => (exitCode ??= code),
    every(callback) {
      tick = callback;
      return () => (cancelled = true);
    },
  });
  return {
    stdin,
    lines: () => out.split('\n').filter(Boolean),
    /** One look at the device list, as a second passing. */
    tick: () => tick?.(),
    exitCode: () => exitCode,
    cancelled: () => cancelled,
  };
}

describe('the USB watcher', () => {
  const NODE = '/dev/bus/usb/001/002';

  it('reports ok for the assigned device at its node, and then its loss', () => {
    plug('1-1', { serial: 'SIMPHONE0001' });
    const watcher = watch('simphone0001', NODE);
    expect(watcher.lines()).toEqual(['ok']);
    watcher.tick();
    expect(watcher.lines()).toEqual(['ok']);
    unplug('1-1');
    watcher.tick();
    expect(watcher.lines()).toEqual(['ok', 'lost the assigned serial is no longer attached']);
    expect(watcher.exitCode()).toBe(0);
    expect(watcher.cancelled()).toBe(true);
  });

  it('reports a different phone that reuses the number as lost, not as the assigned one', () => {
    plug('1-1', { serial: 'SIMPHONE0001' });
    const watcher = watch('SIMPHONE0001', NODE);
    unplug('1-1');
    plug('1-1', { serial: 'OTHERPHONE99' });
    watcher.tick();
    expect(watcher.lines()[1]).toMatch(/^lost /);
  });

  it('reports the assigned phone at another node as lost', () => {
    plug('1-1', { serial: 'SIMPHONE0001' });
    const watcher = watch('SIMPHONE0001', NODE);
    unplug('1-1');
    plug('1-1', { serial: 'SIMPHONE0001', device: '4' });
    watcher.tick();
    expect(watcher.lines()).toEqual([
      'ok',
      'lost the assigned phone is now at /dev/bus/usb/001/004, not /dev/bus/usb/001/002',
    ]);
  });

  it('reports the loss when the device list cannot be read, rather than failing', () => {
    plug('1-1', { serial: 'SIMPHONE0001' });
    const watcher = watch('SIMPHONE0001', NODE);
    rmSync(join(root, 'sys'), { recursive: true });
    watcher.tick();
    expect(watcher.lines()[1]).toBe('lost the assigned serial is no longer attached');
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
  ])('refuses at the start when %s', (_name, arrange, expected) => {
    arrange();
    const watcher = watch('SIMPHONE0001', NODE);
    expect(watcher.lines()).toHaveLength(1);
    expect(watcher.lines()[0]).toMatch(expected);
    expect(watcher.exitCode()).toBe(0);
  });

  it('reports a node that cannot be opened as inaccessible, not as a lost phone', () => {
    plug('1-1', { serial: 'SIMPHONE0001' });
    rmSync(join(root, 'dev'), { recursive: true });
    const watcher = watch('SIMPHONE0001', NODE);
    expect(watcher.lines()[0]).toMatch(
      /^inaccessible \/dev\/bus\/usb\/001\/002 could not be opened read-write: ENOENT$/,
    );
    expect(watcher.exitCode()).toBe(0);
  });

  it('stops when the host closes its stdin', async () => {
    plug('1-1', { serial: 'SIMPHONE0001' });
    const watcher = watch('SIMPHONE0001', NODE);
    watcher.stdin.end();
    watcher.stdin.resume();
    await new Promise((resolve) => setImmediate(resolve));
    expect(watcher.exitCode()).toBe(0);
  });

  it.each([
    ['a serial with a space', ['A B', NODE]],
    ['no serial', [undefined, NODE]],
    ['a node outside /dev/bus/usb', ['ABC', '/etc/passwd']],
    ['a node with a path in it', ['ABC', '/dev/bus/usb/001/../002']],
    ['no node', ['ABC']],
  ])('refuses %s', (_name, args) => {
    expect(parseWatchArguments([...args, root])).toBeNull();
  });

  it('accepts a serial and a node, with the root and interval being for tests', () => {
    expect(parseWatchArguments(['ABC', NODE])).toEqual({
      serial: 'ABC',
      node: NODE,
      root: '',
      intervalMs: 1000,
    });
  });
});

describe('the USB node helper', () => {
  const NODE_PATH = '/dev/susentorno-usb-node';
  /** A node as the kernel shows one: character device 189:N, as root with mode 0600. */
  const usbNode = (major = 189, minor = 130) => ({
    isCharacterDevice: () => true,
    rdev: ((major & 0xfff) << 8) | (minor & 0xff),
    uid: 0,
    gid: 0,
    mode: 0o20600,
  });
  function fakeFs(node: ReturnType<typeof usbNode>, { takes = true } = {}) {
    const calls: string[] = [];
    let current = { ...node };
    return {
      calls,
      fs: {
        lstatSync: () => current,
        chownSync: (path: string, uid: number, gid: number) => {
          calls.push(`chown ${path} ${uid}:${gid}`);
          if (takes) current = { ...current, gid };
        },
        chmodSync: (path: string, mode: number) => {
          calls.push(`chmod ${path} ${mode.toString(8)}`);
          if (takes) current = { ...current, mode: 0o20000 | mode };
        },
      },
    };
  }

  it('gives the USB node to the group, keeping its owner, with mode 0660', () => {
    const { fs, calls } = fakeFs(usbNode());
    grantNode('20777', NODE_PATH, fs);
    expect(calls).toEqual([`chown ${NODE_PATH} 0:20777`, `chmod ${NODE_PATH} 660`]);
  });

  it('changes nothing that is not a USB device node', () => {
    for (const node of [
      { ...usbNode(), isCharacterDevice: () => false },
      usbNode(8, 0),
      usbNode(4, 64),
    ]) {
      const { fs, calls } = fakeFs(node);
      expect(() => grantNode('20777', NODE_PATH, fs)).toThrow(/not a USB device node/);
      expect(calls).toEqual([]);
    }
  });

  it('refuses a regular file on the real file system, changing nothing', () => {
    const file = join(root, 'regular');
    writeFileSync(file, '');
    expect(() => grantNode('20777', file)).toThrow(GrantError);
  });

  it('fails when the change did not take', () => {
    const { fs } = fakeFs(usbNode(), { takes: false });
    expect(() => grantNode('20777', NODE_PATH, fs)).toThrow('the change did not take');
  });

  it.each([['0'], ['-1'], ['20777 --x'], ['abc'], [''], [undefined]])(
    'refuses the group %j before looking at the path',
    (gid) => {
      const { fs, calls } = fakeFs(usbNode());
      expect(() => grantNode(gid, NODE_PATH, fs)).toThrow(/usage/);
      expect(calls).toEqual([]);
    },
  );
});
