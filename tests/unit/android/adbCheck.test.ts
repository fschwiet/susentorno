import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  combineResults,
  formatAndroidCheck,
  runAndroidCheck,
  type AndroidCheckDeps,
  type AndroidCheckReport,
  type CheckResult,
} from '../../../src/android/adbCheck';
import { AdbRefusedError, SHELL_ECHO_TEXT } from '../../../src/android/adbDeviceProbe';
import type { FoundAdbContainer } from '../../../src/android/adbContainers';
import { saveAndroidAssignment, type AndroidAssignment } from '../../../src/android/assignment';
import { ADB_DEVICE_GROUP_ID } from '../../../src/android/usbLinux';
import {
  UsbipdDeviceAmbiguousError,
  UsbipdDeviceMissingError,
  UsbipdError,
  UsbipdMissingError,
  type UsbipdDevice,
} from '../../../src/android/usbipd';
import { envPaths } from '../../../src/envPaths';

const SERIAL = 'SERIAL1';
const NODE = '/dev/bus/usb/001/005';
const ADDRESS = '192.168.67.1';
const EMULATOR = { kind: 'emulator', host: '127.0.0.1', port: 5555 } as const;

const phone: UsbipdDevice = {
  instanceId: `USB\\VID_18D1&PID_4EE7\\${SERIAL}`,
  description: 'Pixel 6',
  busId: '2-3',
  persistedGuid: '11111111-2222-3333-4444-555555555555',
  attached: true,
  serial: SERIAL,
  vidPid: '18D1:4EE7',
};

const granted: FoundAdbContainer = {
  id: 'container1',
  device: `usb:${SERIAL}`,
  grantedNodes: [NODE],
  otherDeviceAccess: {
    privileged: false,
    groupAdd: [String(ADB_DEVICE_GROUP_ID)],
    cgroupRules: [],
    deviceRequests: 0,
  },
};

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'susentorno-android-check-'));
  mkdirSync(envPaths(cwd).root);
  saveAndroidAssignment(envPaths(cwd), 'test', { kind: 'usb', serial: SERIAL });
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

/** Every observation succeeds; a test replaces the one it is about. Calls are recorded in order. */
function healthy(calls: string[] = []): AndroidCheckDeps {
  return {
    cwd,
    interfaces: {
      'vEthernet (susentorno-test-internal)': [
        {
          address: ADDRESS,
          netmask: '255.255.255.0',
          family: 'IPv4',
          internal: false,
          mac: '',
          cidr: null,
        },
      ],
    },
    probeService: async () => 'serving',
    usb: {
      locate: async () => {
        calls.push('locate');
        return phone;
      },
    },
    linux: {
      listDevices: async () => {
        calls.push('list');
        return [
          { serial: 'OTHER', node: '/dev/bus/usb/001/002', hasAdbInterface: true },
          { serial: SERIAL, node: NODE, hasAdbInterface: true },
        ];
      },
    },
    findContainers: async () => {
      calls.push('containers');
      return [granted];
    },
    readDeviceState: async () => {
      calls.push('state');
      return 'ready';
    },
    shellEcho: async () => {
      calls.push('echo');
      return `${SHELL_ECHO_TEXT}\r\n`;
    },
  };
}

const check = (deps: Partial<AndroidCheckDeps> = {}, isolationName: string | undefined = 'test') =>
  runAndroidCheck(isolationName, { ...healthy(), ...deps });

const NAMES = [
  'Windows USB visibility',
  'Attachment to WSL',
  'Current node',
  'Container grant',
  'ADB authorization',
  'Shell echo',
];
const outcomes = (report: AndroidCheckReport): CheckResult[] => report.checks.map((c) => c.result);
const detailOf = (report: AndroidCheckReport, name: string): string =>
  report.checks.find((c) => c.name === name)!.detail;

describe('android-check on a healthy run', () => {
  it('passes every check, in order, and each touches only what it observes', async () => {
    const calls: string[] = [];
    const report = await runAndroidCheck('test', healthy(calls));
    expect(report.checks.map((c) => c.name)).toEqual(NAMES);
    expect(outcomes(report)).toEqual(Array(6).fill('PASS'));
    expect(report.result).toBe('PASS');
    expect(calls).toEqual(['locate', 'list', 'containers', 'state', 'echo']);
    expect(report.preconditions.map((c) => [c.name, c.result])).toEqual([
      ['Environment', 'PASS'],
      ['Host network', 'PASS'],
      ['Assignment', 'PASS'],
      ['Enabled run', 'PASS'],
    ]);
  });

  it('finds the container of this environment and isolation name, and asks the echo of the assigned serial', async () => {
    const asked: unknown[][] = [];
    await check({
      findContainers: async (paths, isolation) => {
        asked.push([paths.root, isolation]);
        return [granted];
      },
      shellEcho: async (container, serial) => {
        asked.push([container, serial]);
        return SHELL_ECHO_TEXT;
      },
    });
    expect(asked).toEqual([
      [envPaths(cwd).root, 'test'],
      ['container1', SERIAL],
    ]);
  });
});

describe('what has to be in place before the six checks', () => {
  const allInconclusive = (report: AndroidCheckReport) => {
    expect(outcomes(report)).toEqual(Array(6).fill('INCONCLUSIVE'));
    expect(report.result).toBe('INCONCLUSIVE');
  };

  it('is INCONCLUSIVE, and names the fix, with no environment', async () => {
    rmSync(envPaths(cwd).root, { recursive: true });
    const report = await check();
    allInconclusive(report);
    expect(report.preconditions.at(-1)).toMatchObject({
      name: 'Environment',
      result: 'INCONCLUSIVE',
    });
    expect(report.preconditions.at(-1)!.detail).toContain("'susentorno init'");
  });

  it('is INCONCLUSIVE, and names the fix, with no host network', async () => {
    const report = await check({ interfaces: {} });
    allInconclusive(report);
    expect(report.preconditions.at(-1)!.detail).toContain(
      'create-host-network --isolation-name test',
    );
  });

  it('is INCONCLUSIVE, and names the fix, with no assignment', async () => {
    rmSync(join(envPaths(cwd).androidDir), { recursive: true });
    const report = await check();
    allInconclusive(report);
    expect(report.preconditions.at(-1)).toMatchObject({
      name: 'Assignment',
      result: 'INCONCLUSIVE',
    });
    expect(report.preconditions.at(-1)!.detail).toContain(
      "'susentorno android-setup --isolation-name test'",
    );
  });

  it('is INCONCLUSIVE when the saved assignment is damaged', async () => {
    const { writeFileSync } = await import('node:fs');
    const { androidAssignmentFile } = await import('../../../src/android/assignment');
    writeFileSync(androidAssignmentFile(envPaths(cwd), 'test'), '{');
    const report = await check();
    allInconclusive(report);
    expect(report.preconditions.at(-1)!.detail).toContain('is damaged');
  });

  it('is INCONCLUSIVE, and names the fix, when no run has ADB enabled', async () => {
    const calls: string[] = [];
    const report = await runAndroidCheck('test', {
      ...healthy(calls),
      probeService: async () => 'unreachable',
    });
    allInconclusive(report);
    const detail = report.preconditions.at(-1)!.detail;
    expect(report.preconditions.at(-1)!.name).toBe('Enabled run');
    expect(detail).toContain(`${ADDRESS}:15022`);
    expect(detail).toContain("'susentorno run-hosting --android --isolation-name test'");
    expect(calls).toEqual([]);
  });

  it('is INCONCLUSIVE, and names the fix, for a run that belongs to another environment', async () => {
    const report = await check({ probeService: async () => 'other-keys' });
    allInconclusive(report);
    const detail = report.preconditions.at(-1)!.detail;
    expect(detail).toContain('another environment');
    expect(detail).toContain("'susentorno run-hosting --android --isolation-name test'");
  });

  it('is INCONCLUSIVE when the run cannot be probed', async () => {
    const report = await check({
      probeService: async () => {
        throw new Error('boom');
      },
    });
    allInconclusive(report);
    expect(report.preconditions.at(-1)!.detail).toContain('boom');
  });

  it('uses the unnamed isolation name without a flag in its fixes', async () => {
    const report = await runAndroidCheck(undefined, { ...healthy(), interfaces: {} });
    expect(report.preconditions.at(-1)!.detail).not.toContain('--isolation-name');
  });
});

describe('an emulator assignment', () => {
  it('reports its USB checks, and everything after them, as INCONCLUSIVE', async () => {
    saveAndroidAssignment(envPaths(cwd), 'test', EMULATOR);
    const calls: string[] = [];
    const report = await runAndroidCheck('test', healthy(calls));
    expect(outcomes(report)).toEqual(Array(6).fill('INCONCLUSIVE'));
    expect(report.result).toBe('INCONCLUSIVE');
    expect(detailOf(report, 'Windows USB visibility')).toContain('emulator');
    expect(calls).toEqual([]);
  });
});

describe('Windows USB visibility', () => {
  it('passes when exactly one device has the serial', async () => {
    const report = await check();
    expect(detailOf(report, 'Windows USB visibility')).toContain('bus 2-3');
  });

  it.each([
    ['no device has the serial', new UsbipdDeviceMissingError('no connected USB device has it')],
    ['two devices have it', new UsbipdDeviceAmbiguousError('2 connected devices have it')],
  ])('fails when %s', async (_case, error) => {
    const report = await check({
      usb: {
        locate: async () => {
          throw error;
        },
      },
    });
    expect(outcomes(report)).toEqual(['FAIL', ...Array(5).fill('INCONCLUSIVE')]);
    expect(report.result).toBe('FAIL');
    expect(detailOf(report, 'Windows USB visibility')).toContain(error.message);
  });

  it.each([
    ['usbipd-win is not installed', new UsbipdMissingError('usbipd-win is not installed')],
    ['usbipd cannot be read', new UsbipdError('usbipd state gave unexpected output')],
    ['something else goes wrong', new Error('spawn EPERM')],
  ])('is INCONCLUSIVE when %s', async (_case, error) => {
    const report = await check({
      usb: {
        locate: async () => {
          throw error;
        },
      },
    });
    expect(outcomes(report)).toEqual(Array(6).fill('INCONCLUSIVE'));
    expect(detailOf(report, 'Windows USB visibility')).toContain(error.message);
  });
});

describe('attachment to WSL', () => {
  it('fails, and says if the phone is unbound, when Windows does not show it attached', async () => {
    const detached = { ...phone, attached: false };
    const bound = await check({ usb: { locate: async () => detached } });
    expect(outcomes(bound)).toEqual(['PASS', 'FAIL', ...Array(4).fill('INCONCLUSIVE')]);
    expect(detailOf(bound, 'Attachment to WSL')).toContain('not attached');
    expect(detailOf(bound, 'Attachment to WSL')).toContain('USB debugging');
    const unbound = await check({
      usb: { locate: async () => ({ ...detached, persistedGuid: null }) },
    });
    const text = detailOf(unbound, 'Attachment to WSL');
    expect(text).toContain("'susentorno android-setup --isolation-name test'");
    expect(text).toMatch(/USB tethering may be on/);
    expect(text).toMatch(/[Uu]nplug the phone, or turn USB tethering off/);
    expect(text.indexOf('nplug')).toBeLessThan(text.indexOf('android-setup'));
  });
});

describe('current node', () => {
  it('passes with the one Linux device that has the serial, whatever the case', async () => {
    const report = await check({
      linux: {
        listDevices: async () => [{ serial: 'serial1', node: NODE, hasAdbInterface: true }],
      },
    });
    expect(report.result).toBe('PASS');
    expect(detailOf(report, 'Current node')).toContain(NODE);
  });

  it.each([
    [
      'none has the serial',
      [{ serial: 'OTHER', node: '/dev/bus/usb/001/002', hasAdbInterface: true }],
    ],
    ['no device is listed', []],
    [
      'two have it',
      [
        { serial: SERIAL, node: NODE, hasAdbInterface: true },
        { serial: SERIAL, node: '/dev/bus/usb/001/006', hasAdbInterface: true },
      ],
    ],
  ])('fails when %s', async (_case, devices) => {
    const report = await check({ linux: { listDevices: async () => devices } });
    expect(outcomes(report)).toEqual(['PASS', 'PASS', 'FAIL', ...Array(3).fill('INCONCLUSIVE')]);
  });

  it('fails, saying USB debugging may be off, when the serial is listed with no ADB interface', async () => {
    const report = await check({
      linux: {
        listDevices: async () => [{ serial: SERIAL, node: NODE, hasAdbInterface: false }],
      },
    });
    expect(outcomes(report)).toEqual(['PASS', 'PASS', 'FAIL', ...Array(3).fill('INCONCLUSIVE')]);
    expect(detailOf(report, 'Current node')).toContain('USB debugging may be off');
  });

  it('is INCONCLUSIVE when the Linux side cannot be read', async () => {
    const report = await check({
      linux: {
        listDevices: async () => {
          throw new Error('could not list the USB devices on the Linux side: no such image');
        },
      },
    });
    expect(outcomes(report)).toEqual([
      'PASS',
      'PASS',
      'INCONCLUSIVE',
      ...Array(3).fill('INCONCLUSIVE'),
    ]);
    expect(detailOf(report, 'Current node')).toContain('no such image');
  });
});

describe('container grant', () => {
  const withContainers = (...containers: FoundAdbContainer[]) => ({
    findContainers: async () => containers,
  });
  const failsWith = async (container: FoundAdbContainer | FoundAdbContainer[], text: string) => {
    const report = await check(withContainers(...[container].flat()));
    expect(outcomes(report)).toEqual([
      ...Array(3).fill('PASS'),
      'FAIL',
      'INCONCLUSIVE',
      'INCONCLUSIVE',
    ]);
    expect(report.result).toBe('FAIL');
    expect(detailOf(report, 'Container grant')).toContain(text);
  };

  it('passes for exactly the current node and the dedicated group', async () => {
    const report = await check();
    const detail = detailOf(report, 'Container grant');
    expect(detail).toContain(NODE);
    expect(detail).toContain(String(ADB_DEVICE_GROUP_ID));
  });

  it('fails with no container, though the phone is attached and its node is known', async () => {
    await failsWith([], 'no ADB container');
  });

  it('fails when a node other than the current one is granted, as after a replug', async () => {
    await failsWith({ ...granted, grantedNodes: ['/dev/bus/usb/001/004'] }, '/dev/bus/usb/001/004');
  });

  it('fails when the current node is granted with another one, or no node is', async () => {
    await failsWith({ ...granted, grantedNodes: [NODE, '/dev/bus/usb/001/002'] }, '2 device nodes');
    await failsWith({ ...granted, grantedNodes: [] }, 'no device node');
  });

  it.each([
    ['privileged mode', { privileged: true }, 'privileged'],
    ['another group', { groupAdd: ['20777', '0'] }, 'group'],
    ['no group', { groupAdd: [] }, 'group'],
    ['a device cgroup rule', { cgroupRules: ['c 189:* rwm'] }, 'cgroup'],
    ['a device request', { deviceRequests: 1 }, 'device request'],
  ])('fails when the container has %s', async (_case, access, text) => {
    await failsWith(
      { ...granted, otherDeviceAccess: { ...granted.otherDeviceAccess, ...access } },
      text,
    );
  });

  it('fails when the container was started for another device, or there are two containers', async () => {
    await failsWith({ ...granted, device: 'usb:OTHER' }, 'usb:OTHER');
    await failsWith({ ...granted, device: 'emulator:127.0.0.1:5555' }, 'emulator');
    await failsWith([granted, { ...granted, id: 'second' }], '2 ADB containers');
  });

  it('is INCONCLUSIVE when docker cannot be read', async () => {
    const report = await check({
      findContainers: async () => {
        throw new Error('could not look for ADB containers: daemon is not running');
      },
    });
    expect(outcomes(report)).toEqual([...Array(3).fill('PASS'), ...Array(3).fill('INCONCLUSIVE')]);
    expect(detailOf(report, 'Container grant')).toContain('daemon is not running');
  });
});

describe('ADB authorization', () => {
  const stateOf = (state: Awaited<ReturnType<AndroidCheckDeps['readDeviceState']>>) =>
    check({ readDeviceState: async () => state });

  it('fails while the phone has not approved the key, and the echo is not tried', async () => {
    const calls: string[] = [];
    const report = await runAndroidCheck('test', {
      ...healthy(calls),
      readDeviceState: async () => 'unauthorized',
    });
    expect(outcomes(report)).toEqual([...Array(4).fill('PASS'), 'FAIL', 'INCONCLUSIVE']);
    expect(detailOf(report, 'ADB authorization')).toContain('approve');
    expect(calls).not.toContain('echo');
  });

  it('is INCONCLUSIVE while the server shows the phone as anything but ready or unauthorized', async () => {
    const report = await stateOf('not answering');
    expect(outcomes(report)).toEqual([...Array(4).fill('PASS'), 'INCONCLUSIVE', 'INCONCLUSIVE']);
  });

  it('is INCONCLUSIVE when the server cannot be asked or does not answer in time', async () => {
    const report = await check({
      readDeviceState: async () => {
        throw new Error('the ADB server did not report its devices within 10000 ms');
      },
    });
    expect(outcomes(report)).toEqual([...Array(4).fill('PASS'), 'INCONCLUSIVE', 'INCONCLUSIVE']);
    expect(detailOf(report, 'ADB authorization')).toContain('within 10000 ms');
  });

  it('asks the container that holds the grant', async () => {
    const asked: string[] = [];
    await check({
      readDeviceState: async (container) => {
        asked.push(container);
        return 'ready';
      },
    });
    expect(asked).toEqual(['container1']);
  });
});

describe('shell echo', () => {
  const last = (report: AndroidCheckReport) => report.checks[5];

  it('fails when the server refuses the device it just listed as ready', async () => {
    const report = await check({
      shellEcho: async () => {
        throw new AdbRefusedError('the ADB server refused the request: device not found');
      },
    });
    expect(last(report).result).toBe('FAIL');
    expect(last(report).detail).toContain('device not found');
    expect(report.result).toBe('FAIL');
  });

  it('fails when the device answers with anything else, printed without control characters', async () => {
    const report = await check({ shellEcho: async () => 'hello\u001b[31m\u0007' });
    expect(last(report).result).toBe('FAIL');
    expect(last(report).detail).toContain('hello?[31m?');
    expect(last(report).detail).not.toMatch(/\p{Cc}/u);
  });

  it('is INCONCLUSIVE when the probe times out or breaks', async () => {
    const report = await check({
      shellEcho: async () => {
        throw new Error('the ADB server did not answer within 10000 ms');
      },
    });
    expect(last(report).result).toBe('INCONCLUSIVE');
    expect(report.result).toBe('INCONCLUSIVE');
  });
});

describe('what the report never contains', () => {
  it('has no control characters from device text, and no key', async () => {
    const hostile = '\u001b]0;owned\u0007‮';
    const assignment = JSON.parse(
      (await import('node:fs')).readFileSync(
        (await import('../../../src/android/assignment')).androidAssignmentFile(
          envPaths(cwd),
          'test',
        ),
        'utf8',
      ),
    ) as AndroidAssignment;
    const report = await check({
      usb: {
        locate: async () => ({ ...phone, description: `Pixel${hostile}`, busId: `2-3${hostile}` }),
      },
      findContainers: async () => [{ ...granted, grantedNodes: [`${NODE}${hostile}`] }],
    });
    const text = formatAndroidCheck(report);
    for (const line of text.split('\n')) expect(line).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    for (const key of [assignment.adbKey, assignment.forwardingKey, assignment.sshHostKey]) {
      expect(text).not.toContain(key.privateKey.split('\n')[1]);
    }
  });
});

describe('combining results', () => {
  it.each<[CheckResult[], CheckResult]>([
    [['PASS', 'PASS'], 'PASS'],
    [['PASS', 'INCONCLUSIVE', 'PASS'], 'INCONCLUSIVE'],
    [['INCONCLUSIVE', 'FAIL', 'PASS'], 'FAIL'],
    [['FAIL'], 'FAIL'],
    [['INCONCLUSIVE'], 'INCONCLUSIVE'],
    [[], 'INCONCLUSIVE'],
  ])('%j is %s', (results, expected) => {
    expect(combineResults(results)).toBe(expected);
  });

  it('counts a failed precondition, though every check it blocked is INCONCLUSIVE', async () => {
    const report = await check({ probeService: async () => 'unreachable' });
    expect(report.result).toBe('INCONCLUSIVE');
  });
});

describe('the printed report', () => {
  it('shows one line per check, with its result and observed state, and the overall result', async () => {
    const text = formatAndroidCheck(await check());
    const lines = text.split('\n');
    expect(lines[0]).toContain('USB phone SERIAL1');
    expect(lines.filter((line) => /^\s*PASS\s/.test(line))).toHaveLength(10);
    for (const name of NAMES) expect(text).toContain(`${name}:`);
    expect(lines.at(-1)).toBe('Result: PASS');
  });

  it('says why a check was not run', async () => {
    const text = formatAndroidCheck(await check({ interfaces: {} }));
    expect(text).toContain('not checked: Host network was INCONCLUSIVE');
    expect(text.split('\n').at(-1)).toBe('Result: INCONCLUSIVE');
  });
});

describe('an observer that never answers', () => {
  it('is INCONCLUSIVE after the time allowed, and the checks after it are not run', async () => {
    const calls: string[] = [];
    const report = await runAndroidCheck('test', {
      ...healthy(calls),
      stepTimeoutMs: 20,
      linux: { listDevices: () => new Promise(() => {}) },
    });
    expect(outcomes(report)).toEqual(['PASS', 'PASS', ...Array(4).fill('INCONCLUSIVE')]);
    expect(detailOf(report, 'Current node')).toContain('timed out after 20 ms');
    expect(report.result).toBe('INCONCLUSIVE');
    expect(calls).not.toContain('containers');
  });
});
