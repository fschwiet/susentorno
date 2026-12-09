import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { saveAndroidAssignment } from '../../../src/android/assignment';
import { SHELL_ECHO_TEXT } from '../../../src/android/adbDeviceProbe';
import { executeAndroidCheck } from '../../../src/commands/androidCheck';
import { envPaths } from '../../../src/envPaths';

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'susentorno-android-check-cmd-'));
  mkdirSync(envPaths(cwd).root);
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

const env = (overrides: Record<string, unknown> = {}) => {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    deps: {
      cwd,
      interfaces: {},
      probeService: async () => 'serving' as const,
      usb: {
        locate: async () => {
          throw new Error('unused');
        },
      },
      linux: { listDevices: async () => [] },
      findContainers: async () => [],
      readDeviceState: async () => 'ready' as const,
      shellEcho: async () => SHELL_ECHO_TEXT,
      ...overrides,
    },
    print: (line: string) => out.push(line),
    printError: (line: string) => err.push(line),
  };
};

describe('susentorno android-check', () => {
  it('prints the report and exits 1 for a result that is not PASS', async () => {
    const { deps, print, printError, out, err } = env();
    expect(await executeAndroidCheck({}, { ...deps, out: print, err: printError })).toBe(1);
    const text = out.join('\n');
    expect(text).toContain('INCONCLUSIVE');
    expect(text).toContain('Result: INCONCLUSIVE');
    expect(err).toEqual([]);
  });

  it('exits 0 when every check passes', async () => {
    saveAndroidAssignment(envPaths(cwd), undefined, { kind: 'usb', serial: 'SERIAL1' });
    const node = '/dev/bus/usb/001/005';
    const { deps, print, printError, out } = env({
      interfaces: {
        'vEthernet (susentorno-internal)': [
          {
            address: '192.168.67.1',
            netmask: '255.255.255.0',
            family: 'IPv4',
            internal: false,
            mac: '',
            cidr: null,
          },
        ],
      },
      usb: {
        locate: async () => ({
          instanceId: 'x',
          description: 'Pixel 6',
          busId: '2-3',
          persistedGuid: null,
          attached: true,
          serial: 'SERIAL1',
          vidPid: null,
        }),
      },
      linux: { listDevices: async () => [{ serial: 'SERIAL1', node, hasAdbInterface: true }] },
      findContainers: async () => [
        {
          id: 'c1',
          device: 'usb:SERIAL1',
          grantedNodes: [node],
          otherDeviceAccess: {
            privileged: false,
            groupAdd: ['20777'],
            cgroupRules: [],
            deviceRequests: 0,
          },
        },
      ],
    });
    expect(await executeAndroidCheck({}, { ...deps, out: print, err: printError })).toBe(0);
    expect(out.join('\n')).toContain('Result: PASS');
  });

  it('refuses an invalid isolation name as the other commands do, without a stack trace', async () => {
    const { deps, print, printError, out, err } = env();
    const code = await executeAndroidCheck(
      { isolationName: 'bad name!' },
      { ...deps, out: print, err: printError },
    );
    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(err.join('\n')).toContain('android-check: ');
    expect(err.join('\n')).toContain('only letters, digits, and hyphens are allowed');
  });
});
