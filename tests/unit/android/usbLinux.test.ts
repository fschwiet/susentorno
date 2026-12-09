import { describe, expect, it } from 'vitest';
import { adbImageName } from '../../../src/android/adbTools';
import type { DockerResult } from '../../../src/android/dockerCli';
import { ADB_DEVICE_GROUP_ID, createUsbLinuxSide } from '../../../src/android/usbLinux';

const ok = (stdout: string): DockerResult => ({ exitCode: 0, stdout, stderr: '' });

/** Docker that answers each `run` with the next result, and keeps what it was asked. */
function fakeDocker(...results: DockerResult[]) {
  const runs: string[][] = [];
  return {
    runs,
    docker: async (args: string[]): Promise<DockerResult> => {
      runs.push(args);
      return results[runs.length - 1] ?? ok('');
    },
  };
}

const flag = (args: string[], name: string): string[] =>
  args.flatMap((arg, i) => (arg === name ? [args[i + 1]] : []));

describe('listing the USB devices the Linux side sees', () => {
  const device = (fields: object) => ({
    serial: 'SIMPHONE0001',
    vendorId: '18d1',
    productId: '4ee7',
    node: '/dev/bus/usb/001/002',
    hasAdbInterface: true,
    ...fields,
  });

  it('returns each device with its serial, current node and whether it offers ADB', async () => {
    const { docker } = fakeDocker(
      ok(JSON.stringify([device({}), device({ serial: null, hasAdbInterface: false })])),
    );
    expect(await createUsbLinuxSide(docker).listDevices()).toEqual([
      { serial: 'SIMPHONE0001', node: '/dev/bus/usb/001/002', hasAdbInterface: true },
      { serial: null, node: '/dev/bus/usb/001/002', hasAdbInterface: false },
    ]);
  });

  it('counts only a true flag as an ADB interface', async () => {
    const { docker } = fakeDocker(
      ok(
        JSON.stringify([
          device({ hasAdbInterface: 'yes' }),
          device({ hasAdbInterface: 1 }),
          device({ hasAdbInterface: undefined }),
        ]),
      ),
    );
    const listed = await createUsbLinuxSide(docker).listDevices();
    expect(listed.map((entry) => entry.hasAdbInterface)).toEqual([false, false, false]);
  });

  it('treats a serial it could not safely carry as no serial, and drops a node it cannot grant', async () => {
    const { docker } = fakeDocker(
      ok(
        JSON.stringify([
          device({ serial: 'A B\u001b[2J' }),
          device({ node: '/dev/bus/usb/001/../../sda' }),
          device({ serial: 'x'.repeat(65) }),
        ]),
      ),
    );
    expect(await createUsbLinuxSide(docker).listDevices()).toEqual([
      { serial: null, node: '/dev/bus/usb/001/002', hasAdbInterface: true },
      { serial: null, node: '/dev/bus/usb/001/002', hasAdbInterface: true },
    ]);
  });

  it('asks a container with no network, no device, no mount, no capability, and a non-root user', async () => {
    const { docker, runs } = fakeDocker(ok('[]'));
    await createUsbLinuxSide(docker).listDevices();
    const args = runs[0];
    expect(args.slice(0, 2)).toEqual(['run', '--rm']);
    expect(flag(args, '--network')).toEqual(['none']);
    expect(flag(args, '--user')).toEqual(['65532:65532']);
    expect(flag(args, '--cap-drop')).toEqual(['ALL']);
    expect(flag(args, '--security-opt')).toEqual(['no-new-privileges', 'seccomp=builtin']);
    expect(args).toContain('--read-only');
    expect(flag(args, '--pull')).toEqual(['never']);
    for (const widening of [
      '--device',
      '--volume',
      '--mount',
      '--privileged',
      '--cap-add',
      '--group-add',
    ]) {
      expect(args, widening).not.toContain(widening);
    }
    expect(args.at(-1)).toBe('/opt/susentorno/usbDevices.mjs');
    expect(args).toContain(adbImageName());
  });

  it.each([
    ['a failed container', { exitCode: 125, stdout: '', stderr: 'no such image' }],
    ['output that is not JSON', ok('hello')],
    ['output that is not a list', ok('{}')],
  ])('fails on %s', async (_name, result) => {
    await expect(createUsbLinuxSide(fakeDocker(result).docker).listDevices()).rejects.toThrow(
      /could not list the USB devices/,
    );
  });
});

describe('granting the one verified node', () => {
  const NODE = '/dev/bus/usb/001/004';

  it('runs a helper with only CAP_CHOWN and only that node, and nothing else', async () => {
    const { docker, runs } = fakeDocker(ok('granted\n'));
    await createUsbLinuxSide(docker).grantNode(NODE);
    const args = runs[0];
    expect(args.slice(0, 2)).toEqual(['run', '--rm']);
    expect(flag(args, '--user')).toEqual(['0:0']);
    expect(flag(args, '--cap-drop')).toEqual(['ALL']);
    expect(flag(args, '--cap-add')).toEqual(['CHOWN']);
    expect(flag(args, '--network')).toEqual(['none']);
    expect(flag(args, '--security-opt')).toEqual(['no-new-privileges', 'seccomp=builtin']);
    expect(args).toContain('--read-only');
    expect(flag(args, '--pull')).toEqual(['never']);
    expect(flag(args, '--mount')).toEqual([
      `type=bind,source=${NODE},target=/dev/susentorno-usb-node`,
    ]);
    for (const widening of [
      '--device',
      '--volume',
      '--privileged',
      '--group-add',
      '--network=host',
    ]) {
      expect(args, widening).not.toContain(widening);
    }
    expect(args.slice(-3)).toEqual([
      '/opt/susentorno/grantNode.mjs',
      String(ADB_DEVICE_GROUP_ID),
      // The program's own default path is where the mount lands.
      '/dev/susentorno-usb-node',
    ]);
    expect(flag(args, '--entrypoint')).toEqual(['/nodejs/bin/node']);
  });

  it.each(['/dev/sda', '/dev/bus/usb/001/4', '/dev/bus/usb/001/004,readonly=false', '', 'x\n'])(
    'never mounts %j',
    async (node) => {
      const { docker, runs } = fakeDocker(ok('granted\n'));
      await expect(createUsbLinuxSide(docker).grantNode(node)).rejects.toThrow(/not a USB node/);
      expect(runs).toEqual([]);
    },
  );

  it.each([
    ['fails', { exitCode: 1, stdout: '', stderr: 'grant USB node: not a USB device node' }],
    ['says nothing', ok('')],
  ])('reports a helper that %s', async (_name, result) => {
    const attempt = createUsbLinuxSide(fakeDocker(result).docker).grantNode(NODE);
    await expect(attempt).rejects.toThrow(/could not set permissions on the USB node/);
  });
});
