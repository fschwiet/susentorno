import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execa } from 'execa';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prepareAdbTools, type AdbTools } from '../../src/android/adbTools';
import { envParent } from '../testEnvRoot';

/*
 * The entry points of the fixed USB programs, run from the real ADB image with the
 * confinement the product gives its short-lived containers, and no USB device. A tree of
 * files laid out as /sys/bus/usb/devices and /dev/bus/usb are stands in for the kernel's
 * list, bind-mounted where the programs take their root from. The programs' logic is
 * tested in-process in tests/unit/android/usbPrograms.test.ts. What only the image can
 * show is here: that each program starts under the image's Node, imports its neighbour,
 * reads its arguments and exits as the host expects.
 */
const NODE = '/nodejs/bin/node';
const PROGRAMS = '/opt/susentorno';
const FAKE_ROOT = '/fake-kernel';
// The first run downloads Platform-Tools and the base image.
const PREPARE_TIMEOUT_MS = 10 * 60_000;

let tools: AdbTools;
let root: string;

beforeAll(async () => {
  tools = await prepareAdbTools({ homedir: join(envParent, 'android-home'), notify: () => {} });
}, PREPARE_TIMEOUT_MS);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'susentorno-usb-programs-'));
  mkdirSync(join(root, 'sys', 'bus', 'usb', 'devices'), { recursive: true });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function plug(name: string, serial: string, bus = '1', device = '2'): void {
  const directory = join(root, 'sys', 'bus', 'usb', 'devices', name);
  mkdirSync(directory, { recursive: true });
  const files = { busnum: bus, devnum: device, idVendor: '18d1', idProduct: '4ee7', serial };
  for (const [file, value] of Object.entries(files)) {
    writeFileSync(join(directory, file), `${value}\n`);
  }
  const node = join(root, 'dev', 'bus', 'usb', bus.padStart(3, '0'), device.padStart(3, '0'));
  mkdirSync(dirname(node), { recursive: true });
  writeFileSync(node, '');
}

/** The product's own short-lived container: no network, no capabilities, nothing writable. */
const confined = (...mounts: string[]): string[] => [
  ...['run', '--rm', '-i', '--pull', 'never', '--network', 'none'],
  ...['--user', '65532:65532', '--cap-drop', 'ALL', '--read-only'],
  ...['--security-opt', 'no-new-privileges', '--security-opt', 'seccomp=builtin'],
  ...mounts,
  ...['--entrypoint', NODE],
  tools.image,
];
const fakeKernel = (): string[] => ['--mount', `type=bind,source=${root},target=${FAKE_ROOT}`];

const run = (program: string, args: string[], mounts: string[] = []) =>
  execa('docker', [...confined(...mounts), `${PROGRAMS}/${program}`, ...args], { reject: false });

describe('usbDevices.mjs in the image', () => {
  it('prints the devices of the tree it is given, as a JSON list', async () => {
    plug('1-1', 'SIMPHONE0001');
    const result = await run('usbDevices.mjs', [FAKE_ROOT], fakeKernel());
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([
      {
        serial: 'SIMPHONE0001',
        vendorId: '18d1',
        productId: '4ee7',
        node: '/dev/bus/usb/001/002',
        hasAdbInterface: false,
      },
    ]);
  });

  it('lists the real kernel from a container given no device, as the host does', async () => {
    const result = await run('usbDevices.mjs', []);
    expect(result.exitCode).toBe(0);
    expect(Array.isArray(JSON.parse(result.stdout))).toBe(true);
  });
});

describe('usbWatch.mjs in the image', () => {
  const NODE_PATH = '/dev/bus/usb/001/002';
  const watch = (serial: string, node = NODE_PATH) =>
    run('usbWatch.mjs', [serial, node, FAKE_ROOT, '100'], fakeKernel());

  it('reports ok, then the loss of the phone, and exits', async () => {
    plug('1-1', 'SIMPHONE0001');
    const child = execa(
      'docker',
      [
        ...confined(...fakeKernel()),
        `${PROGRAMS}/usbWatch.mjs`,
        'SIMPHONE0001',
        NODE_PATH,
        FAKE_ROOT,
        '100',
      ],
      { reject: false },
    );
    let out = '';
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (text: string) => (out += text));
    await expect.poll(() => out, { timeout: 30_000 }).toBe('ok\n');
    rmSync(join(root, 'sys', 'bus', 'usb', 'devices', '1-1'), { recursive: true });
    const result = await child;
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('ok\nlost the assigned serial is no longer attached');
  });

  it('refuses a phone that is not there, and exits', async () => {
    const result = await watch('SIMPHONE0001');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('unverified the assigned serial is no longer attached');
  });

  it('refuses a phone at another node, and exits', async () => {
    plug('1-1', 'SIMPHONE0001', '1', '5');
    const result = await watch('SIMPHONE0001');
    expect(result.stdout).toMatch(
      /^unverified the assigned phone is now at \/dev\/bus\/usb\/001\/005/,
    );
  });

  it('stops when the host closes its stdin', async () => {
    plug('1-1', 'SIMPHONE0001');
    const child = execa(
      'docker',
      [
        ...confined(...fakeKernel()),
        `${PROGRAMS}/usbWatch.mjs`,
        'SIMPHONE0001',
        NODE_PATH,
        FAKE_ROOT,
      ],
      { reject: false },
    );
    let out = '';
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (text: string) => (out += text));
    await expect.poll(() => out, { timeout: 30_000 }).toBe('ok\n');
    child.stdin!.end();
    const result = await child;
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('ok');
  });

  it.each([
    ['a serial with a space', 'A B', NODE_PATH],
    ['a node outside /dev/bus/usb', 'ABC', '/etc/passwd'],
    ['a node with a path in it', 'ABC', '/dev/bus/usb/001/../002'],
  ])('exits 2, printing nothing, for %s', async (_name, serial, node) => {
    const result = await run('usbWatch.mjs', [serial, node]);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('usage');
  });
});

describe('grantNode.mjs in the image', () => {
  it('changes nothing that is not a USB device node', async () => {
    const result = await run('grantNode.mjs', ['20777', `${PROGRAMS}/grantNode.mjs`]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('not a USB device node');
    expect(result.stdout).toBe('');
  });

  it('fails, rather than crashing, when no node was mounted', async () => {
    const result = await run('grantNode.mjs', ['20777']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('grant USB node:');
    expect(result.stdout).toBe('');
  });

  it.each([['0'], ['-1'], ['abc']])('refuses the group %j', async (gid) => {
    const result = await run('grantNode.mjs', [gid]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('usage');
  });
});
