import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir, type NetworkInterfaceInfo } from 'node:os';
import { join } from 'node:path';
import { adbContainerLabels } from '../../../src/android/adbContainers';
import { readAndroidAssignment } from '../../../src/android/assignment';
import { readAttachmentRecord, saveAttachmentRecord } from '../../../src/android/attachmentRecord';
import type { DockerResult } from '../../../src/android/dockerCli';
import {
  executeAndroidSetup,
  type AndroidSetupCommandOptions,
} from '../../../src/commands/androidSetup';
import { envPaths } from '../../../src/envPaths';
import {
  fakeFirewall,
  fakeUsbipd,
  GUID_A,
  GUID_B,
  installerRow,
  PIXEL,
  WSL,
  asWindowsMask,
  type FakeDevice,
} from '../android/fakeUsbipd';

/*
 * android-setup for a USB phone, driven through executeAndroidSetup with usbipd.exe's
 * process output and the Windows Firewall faked. See ../android/fakeUsbipd.ts for which
 * fixtures were captured from a real usbipd-win and which were written from its source.
 */

const HOST_IP = '192.168.67.1';
const SERIAL = '0A1B2C3D4E5F';
const OTHER: FakeDevice = {
  InstanceId: 'USB\\VID_04E8&PID_6860\\R58M1234567',
  Description: 'Galaxy',
  BusId: '2-4',
};

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'susentorno-android-usb-'));
  mkdirSync(envPaths(cwd).root);
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

function fakeHost(devices: FakeDevice[] = [PIXEL]) {
  const usbipd = fakeUsbipd(devices);
  const firewall = fakeFirewall([installerRow]);
  const host = {
    usbipd,
    firewall,
    elevated: true,
    hasWsl: true,
    adbRules: [] as string[],
    adbRuleCreationFails: false,
    adbProcesses: '',
    /** The ADB containers Docker lists, by id, with their labels. */
    containers: {} as Record<string, Record<string, string>>,
    answer: undefined as string | undefined,
    questions: [] as string[],
    out: [] as string[],
    err: [] as string[],
    async run(options: AndroidSetupCommandOptions): Promise<number> {
      host.out = [];
      host.err = [];
      return executeAndroidSetup(
        { isolationName: 'test', ...options },
        {
          exec: { run: async (command) => respond(command) },
          usbipdRun: usbipd.run,
          docker: async (args: string[]): Promise<DockerResult> => {
            const ok = (stdout: string): DockerResult => ({ exitCode: 0, stdout, stderr: '' });
            if (args[0] === 'ps') return ok(Object.keys(host.containers).join('\n'));
            return ok(
              JSON.stringify(
                Object.entries(host.containers).map(([Id, Labels]) => ({
                  Id,
                  Config: { Labels },
                  State: { Status: 'running' },
                })),
              ),
            );
          },
          ask:
            host.answer === undefined
              ? undefined
              : async (q) => (host.questions.push(q), host.answer!),
          cwd,
          prepareTools: async () => {},
          homedir: 'C:\\Users\\me',
          interfaces: {
            'vEthernet (susentorno-test-internal)': [
              { address: HOST_IP, netmask: '255.255.255.0', family: 'IPv4', internal: false },
            ],
            'vEthernet (susentorno-one-internal)': [
              {
                address: '192.168.68.1',
                netmask: '255.255.255.0',
                family: 'IPv4',
                internal: false,
              },
            ],
            'vEthernet (susentorno-two-internal)': [
              {
                address: '192.168.69.1',
                netmask: '255.255.255.0',
                family: 'IPv4',
                internal: false,
              },
            ],
            ...(host.hasWsl
              ? {
                  [WSL.adapterAlias]: [
                    {
                      address: WSL.address,
                      netmask: '255.255.240.0',
                      family: 'IPv4',
                      internal: false,
                    },
                  ],
                }
              : {}),
          } as unknown as NodeJS.Dict<NetworkInterfaceInfo[]>,
          out: (line) => host.out.push(line),
          err: (line) => host.err.push(line),
        },
      );
    },
    assignment: () => readAndroidAssignment(envPaths(cwd), 'test'),
    bound: () => usbipd.devices.filter((d) => d.PersistedGuid).map((d) => d.InstanceId),
    all: () => [...host.out, ...host.err].join('\n'),
  };
  function respond(command: string) {
    const ok = (stdout = '') => ({ exitCode: 0, stdout });
    if (command.includes('WindowsPrincipal')) return ok(host.elevated ? 'True' : 'False');
    if (command.includes('Remove-NetFirewallRule')) {
      const before = host.adbRules.length;
      host.adbRules = host.adbRules.filter((name) => !command.includes(`'${name}'`));
      return ok(`${before - host.adbRules.length},0`);
    }
    if (command.includes('New-NetFirewallRule')) {
      if (host.adbRuleCreationFails) return { exitCode: 1, stdout: 'ERROR: firewall said no' };
      host.adbRules.push(/-DisplayName '([^']+)'/.exec(command)![1]);
      return ok();
    }
    if (command.includes('Get-NetTCPConnection')) return ok('0');
    if (command.includes('Get-Process')) return ok(host.adbProcesses);
    return firewall.run(command);
  }
  return host;
}

const narrowed = (host: ReturnType<typeof fakeHost>) =>
  host.firewall.rows.every(
    (r) =>
      r.interfaceAlias === 'Any' &&
      r.localAddress === WSL.address &&
      r.remoteAddress === asWindowsMask(WSL.subnet),
  );

describe('android-setup assigns a USB phone', () => {
  it('binds it, narrows USB/IP to the WSL path, saves the verified serial and opens the ADB port', async () => {
    const host = fakeHost();
    expect(await host.run({ serial: SERIAL })).toBe(0);
    expect(host.assignment()?.device).toEqual({ kind: 'usb', serial: SERIAL });
    expect(host.bound()).toEqual([PIXEL.InstanceId]);
    expect(narrowed(host)).toBe(true);
    expect(host.adbRules).toEqual(['susentorno-test ADB SSH (VM inbound)']);
    const output = host.all();
    expect(output).toContain(`USB phone ${SERIAL}`);
    expect(output).toContain('2-3');
    expect(output).toContain(WSL.subnet);
    expect(output).toContain(WSL.address);
    expect(output).not.toContain('PRIVATE KEY');
    expect(host.err).toEqual([]);
  });

  it('lists the candidates and takes the one the operator picks', async () => {
    const host = fakeHost([PIXEL, OTHER]);
    host.answer = '2';
    const code = await host.run({});
    expect(host.err).toEqual([]);
    expect(code).toBe(0);
    expect(host.assignment()?.device).toEqual({ kind: 'usb', serial: 'R58M1234567' });
    expect(host.bound()).toEqual([OTHER.InstanceId]);
    expect(host.out.join('\n')).toMatch(/1\).*Pixel 6.*0A1B2C3D4E5F/);
    expect(host.out.join('\n')).toMatch(/2\).*Galaxy.*R58M1234567/);
  });

  it.each(['', 'abc', '0', '3', '1 2'])(
    'refuses the answer %j and changes nothing',
    async (answer) => {
      const host = fakeHost([PIXEL, OTHER]);
      host.answer = answer;
      expect(await host.run({})).toBe(1);
      expect(host.err.join('\n')).toContain('not one of the numbers');
      expect(host.assignment()).toBeNull();
      expect(host.bound()).toEqual([]);
      expect(host.adbRules).toEqual([]);
    },
  );

  it('needs --serial when there is no terminal to choose at, and still shows the candidates', async () => {
    const host = fakeHost();
    expect(await host.run({})).toBe(1);
    expect(host.err.join('\n')).toContain('--serial');
    expect(host.out.join('\n')).toContain(SERIAL);
    expect(host.bound()).toEqual([]);
  });

  it('tells the operator what to do when no phone is connected', async () => {
    const host = fakeHost([]);
    host.answer = '1';
    expect(await host.run({})).toBe(1);
    expect(host.err.join('\n')).toMatch(/No USB device with a usable serial.*USB debugging/s);
  });

  it('explains devices it cannot offer, without control characters', async () => {
    const host = fakeHost([
      PIXEL,
      {
        InstanceId: 'USB\\VID_045E&PID_07A5\\5&109d12e&0&1',
        Description: 'Mouse\u001b[2J\r\nrm -rf',
        BusId: '1-4',
      },
    ]);
    host.answer = '1';
    await host.run({});
    const output = host.out.join('\n');
    expect(output).toMatch(/1-4.*no usable USB serial/);
    expect(output.split('\n').every((line) => !/\p{Cc}/u.test(line))).toBe(true);
    expect(output.split('\n').some((line) => line.startsWith('rm -rf'))).toBe(false);
  });
});

describe('android-setup refuses a USB phone it cannot identify, and saves nothing', () => {
  const nothingChanged = (host: ReturnType<typeof fakeHost>) => {
    expect(host.assignment()).toBeNull();
    expect(existsSync(envPaths(cwd).androidDir)).toBe(false);
    expect(host.bound()).toEqual([]);
    expect(host.adbRules).toEqual([]);
    expect(host.usbipd.calls.some(([verb]) => verb === 'bind')).toBe(false);
  };

  it('a serial that is not connected', async () => {
    const host = fakeHost();
    expect(await host.run({ serial: 'NOPE123' })).toBe(1);
    expect(host.err.join('\n')).toContain('no connected USB device has the serial NOPE123');
    nothingChanged(host);
  });

  it('a serial two devices share', async () => {
    const host = fakeHost([
      PIXEL,
      { ...OTHER, InstanceId: 'USB\\VID_04E8&PID_6860\\0a1b2c3d4e5f' },
    ]);
    expect(await host.run({ serial: SERIAL })).toBe(1);
    expect(host.err.join('\n')).toMatch(/2 connected devices have the serial/);
    nothingChanged(host);
  });

  it.each(['5&109d12e&0&1', 'a b', '$(calc)', "x'; y", ''])(
    'a serial that is not one, %j, never reaching usbipd',
    async (serial) => {
      const host = fakeHost();
      expect(await host.run({ serial })).toBe(1);
      expect(host.err.join('\n')).toContain('not a usable USB serial');
      expect(host.usbipd.calls.filter(([verb]) => verb !== '--version')).toEqual([]);
      nothingChanged(host);
    },
  );

  it('a missing usbipd-win, naming the fix', async () => {
    const host = fakeHost();
    host.usbipd.missing = true;
    expect(await host.run({ serial: SERIAL })).toBe(1);
    expect(host.err.join('\n')).toMatch(/usbipd-win is not installed.*winget install/s);
    nothingChanged(host);
  });

  it('a missing WSL network, before binding anything', async () => {
    const host = fakeHost();
    host.hasWsl = false;
    expect(await host.run({ serial: SERIAL })).toBe(1);
    expect(host.err.join('\n')).toContain('WSL network adapter');
    nothingChanged(host);
  });
});

describe('android-setup when a step fails partway', () => {
  it('says a phone held by another Windows program may be, and leaves nothing bound or saved', async () => {
    const host = fakeHost();
    host.usbipd.bindExit = 1;
    host.usbipd.bindStderr = 'usbipd: error: the device is busy\n';
    expect(await host.run({ serial: SERIAL })).toBe(1);
    expect(host.err.join('\n')).toMatch(/another Windows program has the phone open/);
    expect(host.assignment()).toBeNull();
    expect(host.bound()).toEqual([]);
  });

  it('names a running adb.exe, the usual holder, but still assigns', async () => {
    const host = fakeHost();
    host.adbProcesses = '4242';
    expect(await host.run({ serial: SERIAL })).toBe(0);
    expect(host.all()).toMatch(/adb\.exe.*4242.*adb kill-server/s);
  });

  it('fails closed when another enabled rule still admits USB/IP more widely, and unbinds the new phone', async () => {
    const host = fakeHost();
    host.firewall.rows.push({
      ...installerRow,
      name: 'x',
      displayName: 'Open USBIP',
      interfaceAlias: 'Any',
      localAddress: 'Any',
      remoteAddress: 'Any',
    });
    expect(await host.run({ serial: SERIAL })).toBe(1);
    expect(host.err.join('\n')).toMatch(/not confirmed.*'Open USBIP'.*unbound again/s);
    expect(host.assignment()).toBeNull();
    expect(host.bound()).toEqual([]);
    expect(host.adbRules).toEqual([]);
  });

  it('says so when it cannot unbind the new phone either', async () => {
    const host = fakeHost();
    host.firewall.setFails = true;
    host.usbipd.unbindExit = 1;
    expect(await host.run({ serial: SERIAL })).toBe(1);
    expect(host.err.join('\n')).toMatch(/STILL BOUND.*usbipd unbind/s);
    expect(host.bound()).toEqual([PIXEL.InstanceId]);
    expect(host.assignment()).toBeNull();
  });

  it('keeps an earlier assignment, its bind and its keys working when a different phone fails', async () => {
    const host = fakeHost([PIXEL, OTHER]);
    await host.run({ serial: SERIAL });
    const before = host.assignment();
    host.firewall.rows.push({
      ...installerRow,
      name: 'x',
      displayName: 'Open USBIP',
      interfaceAlias: 'Any',
      localAddress: 'Any',
      remoteAddress: 'Any',
    });
    expect(await host.run({ serial: 'R58M1234567' })).toBe(1);
    expect(host.assignment()).toEqual(before);
    expect(host.bound()).toEqual([PIXEL.InstanceId]);
  });

  it('says the phone is bound and saved when only the ADB firewall rule failed, and a rerun finishes', async () => {
    const host = fakeHost();
    host.adbRuleCreationFails = true;
    expect(await host.run({ serial: SERIAL })).toBe(1);
    expect(host.err.join('\n')).toMatch(/firewall said no.*bound.*rerun/s);
    expect(host.bound()).toEqual([PIXEL.InstanceId]);
    host.adbRuleCreationFails = false;
    const saved = host.assignment();
    expect(await host.run({ serial: SERIAL })).toBe(0);
    expect(host.assignment()).toEqual(saved);
    expect(host.adbRules).toHaveLength(1);
  });
});

describe('android-setup rerun and replacement', () => {
  it('repairs the bind and the rules for the same phone and keeps every key', async () => {
    const host = fakeHost();
    await host.run({ serial: SERIAL });
    const before = host.assignment();
    host.usbipd.devices = host.usbipd.devices.map((d) => ({ ...d, PersistedGuid: null }));
    host.firewall.rows = [installerRow];
    host.adbRules = [];
    expect(await host.run({ serial: SERIAL })).toBe(0);
    expect(host.assignment()).toEqual(before);
    expect(host.bound()).toEqual([PIXEL.InstanceId]);
    expect(narrowed(host)).toBe(true);
    expect(host.adbRules).toHaveLength(1);
    expect(host.out.join('\n')).toContain('kept its keys');
  });

  it('converts a rule in the earlier, interface-limited form and keeps every key', async () => {
    const host = fakeHost();
    await host.run({ serial: SERIAL });
    const before = host.assignment();
    host.firewall.rows = [
      {
        ...installerRow,
        interfaceAlias: WSL.adapterAlias,
        localAddress: WSL.address,
        remoteAddress: 'LocalSubnet',
      },
    ];
    expect(await host.run({ serial: SERIAL })).toBe(0);
    expect(host.assignment()).toEqual(before);
    expect(narrowed(host)).toBe(true);
  });

  it('does the same when the phone now appears as a different USB product', async () => {
    const host = fakeHost();
    await host.run({ serial: SERIAL });
    const before = host.assignment();
    const reenumerated = { ...PIXEL, InstanceId: 'USB\\VID_18D1&PID_D001\\0A1B2C3D4E5F' };
    host.usbipd.devices = [{ ...PIXEL, BusId: null, PersistedGuid: GUID_A }, reenumerated];
    expect(await host.run({ serial: SERIAL })).toBe(0);
    expect(host.assignment()).toEqual(before);
    expect(host.bound()).toEqual([reenumerated.InstanceId]);
    expect(host.out.join('\n')).toMatch(/earlier bind.*different USB product/);
  });

  it('replaces the assignment and every key for a different phone, and unbinds the old one', async () => {
    const host = fakeHost([PIXEL, OTHER]);
    await host.run({ serial: SERIAL });
    const before = host.assignment()!;
    expect(await host.run({ serial: 'R58M1234567' })).toBe(0);
    expect(host.assignment()!.forwardingKey).not.toEqual(before.forwardingKey);
    expect(host.bound()).toEqual([OTHER.InstanceId]);
    expect(host.out.join('\n')).toContain('provision guests again');
  });
});

describe('android-setup --clear for a USB phone', () => {
  it('removes the bind with the phone unplugged', async () => {
    const host = fakeHost();
    await host.run({ serial: SERIAL });
    host.usbipd.devices = host.usbipd.devices.map((d) => ({ ...d, BusId: null }));
    expect(await host.run({ clear: true })).toBe(0);
    expect(host.assignment()).toBeNull();
    expect(host.usbipd.devices).toEqual([]);
    expect(host.out.join('\n')).toContain('removed the USB/IP bind');
  });

  it('removes the bind with the phone plugged in, and leaves other phones bound', async () => {
    const host = fakeHost([PIXEL, { ...OTHER, PersistedGuid: GUID_A }]);
    await host.run({ serial: SERIAL });
    expect(await host.run({ clear: true })).toBe(0);
    expect(host.bound()).toEqual([OTHER.InstanceId]);
  });

  it('still clears when usbipd-win has been uninstalled, which unbinds everything', async () => {
    const host = fakeHost();
    await host.run({ serial: SERIAL });
    host.usbipd.missing = true;
    expect(await host.run({ clear: true })).toBe(0);
    expect(host.assignment()).toBeNull();
  });

  it('removes the keys, and fails naming the phone, when the bind cannot be removed', async () => {
    const host = fakeHost();
    await host.run({ serial: SERIAL });
    host.usbipd.unbindExit = 1;
    expect(await host.run({ clear: true })).toBe(1);
    expect(host.assignment()).toBeNull();
    expect(host.err.join('\n')).toMatch(/could not remove the USB\/IP bind of 0A1B2C3D4E5F/);
  });

  it('does not ask usbipd anything for an emulator assignment', async () => {
    const host = fakeHost();
    await host.run({ emulatorEndpoint: { kind: 'emulator', host: '127.0.0.1', port: 5555 } });
    host.usbipd.calls.length = 0;
    expect(await host.run({ clear: true })).toBe(0);
    expect(host.usbipd.calls).toEqual([]);
  });

  it('warns that it could not remove a bind it cannot identify when the saved assignment is damaged', async () => {
    const host = fakeHost();
    await host.run({ serial: SERIAL });
    const { writeFileSync } = await import('node:fs');
    const { androidAssignmentFile } = await import('../../../src/android/assignment');
    writeFileSync(androidAssignmentFile(envPaths(cwd), 'test'), '{not json');
    expect(await host.run({ clear: true })).toBe(0);
    expect(host.assignment()).toBeNull();
    expect(host.err.join('\n')).toMatch(/unreadable.*usbipd unbind/s);
  });
});

describe('android-setup and a phone that a killed run left attached', () => {
  const ATTACHED = { ...PIXEL, PersistedGuid: GUID_A, ClientIPAddress: '172.26.144.2' };
  const record = () => readAttachmentRecord(envPaths(cwd), 'test');

  it('--clear detaches it, forgets it, and says so', async () => {
    const host = fakeHost([ATTACHED]);
    await host.run({ serial: SERIAL });
    saveAttachmentRecord(envPaths(cwd), 'test', SERIAL);
    expect(await host.run({ clear: true })).toBe(0);
    expect(host.usbipd.devices.every((d) => d.ClientIPAddress == null)).toBe(true);
    expect(record()).toBeUndefined();
    expect(host.out.join('\n')).toMatch(/detached USB phone 0A1B2C3D4E5F/);
  });

  it('--clear keeps the record, and fails, when the phone will not detach', async () => {
    const host = fakeHost([ATTACHED]);
    await host.run({ serial: SERIAL });
    saveAttachmentRecord(envPaths(cwd), 'test', SERIAL);
    host.usbipd.detachExit = 1;
    expect(await host.run({ clear: true })).toBe(1);
    expect(host.assignment()).toBeNull();
    expect(record()).toBe(SERIAL);
    expect(host.err.join('\n')).toMatch(/could not detach.*next run-hosting/s);
  });

  it('--clear leaves a phone alone that a live container of another environment holds', async () => {
    const host = fakeHost([ATTACHED]);
    await host.run({ serial: SERIAL });
    saveAttachmentRecord(envPaths(cwd), 'test', SERIAL);
    host.containers.theirs = adbContainerLabels(envPaths('C:\\work\\elsewhere'), 'test', {
      kind: 'usb',
      serial: SERIAL,
    });
    expect(await host.run({ clear: true })).toBe(0);
    expect(host.usbipd.devices.some((d) => d.ClientIPAddress != null)).toBe(true);
    expect(record()).toBeUndefined();
    expect(host.out.join('\n')).toMatch(/was left attached to WSL/);
  });

  it('--clear with no record detaches nothing, however the phone is attached', async () => {
    const host = fakeHost([ATTACHED]);
    await host.run({ serial: SERIAL });
    expect(await host.run({ clear: true })).toBe(0);
    expect(host.usbipd.calls.filter((call) => call[0] === 'detach')).toEqual([]);
  });

  it('replacing the phone detaches the one the record names', async () => {
    const host = fakeHost([ATTACHED, OTHER]);
    await host.run({ serial: SERIAL });
    saveAttachmentRecord(envPaths(cwd), 'test', SERIAL);
    expect(await host.run({ serial: 'R58M1234567' })).toBe(0);
    expect(host.usbipd.devices.find((d) => d.BusId === '2-3')?.ClientIPAddress).toBeNull();
    expect(record()).toBeUndefined();
    expect(host.out.join('\n')).toMatch(/detached USB phone 0A1B2C3D4E5F/);
  });

  it('rerunning for the same phone leaves its record, and the phone, for the next hosting start', async () => {
    const host = fakeHost([ATTACHED]);
    await host.run({ serial: SERIAL });
    saveAttachmentRecord(envPaths(cwd), 'test', SERIAL);
    expect(await host.run({ serial: SERIAL })).toBe(0);
    expect(record()).toBe(SERIAL);
    expect(host.usbipd.calls.filter((call) => call[0] === 'detach')).toEqual([]);
  });
});

describe('android-setup elevation for USB', () => {
  it('is required before anything is read from usbipd', async () => {
    const host = fakeHost();
    host.elevated = false;
    expect(await host.run({ serial: SERIAL })).toBe(1);
    expect(host.usbipd.calls).toEqual([]);
  });
});

describe("android-setup keeps an AutoBind policy for the phone's USB port", () => {
  const policies = (host: ReturnType<typeof fakeHost>) =>
    host.usbipd.policies.map((p) => `${p.effect} ${p.busId}`);

  it('adds one when it assigns the phone, and says so', async () => {
    const host = fakeHost();
    expect(await host.run({ serial: SERIAL })).toBe(0);
    expect(policies(host)).toEqual(['Allow 2-3']);
    expect(host.out.join('\n')).toMatch(/AutoBind policy.*bus 2-3/s);
  });

  it('adds no duplicate when it is rerun, for the same phone or a repaired bind', async () => {
    const host = fakeHost();
    await host.run({ serial: SERIAL });
    await host.run({ serial: SERIAL });
    host.usbipd.devices = host.usbipd.devices.map((d) => ({ ...d, PersistedGuid: null }));
    await host.run({ serial: SERIAL });
    expect(policies(host)).toEqual(['Allow 2-3']);
    expect(host.usbipd.calls.filter((call) => call[1] === 'add')).toHaveLength(1);
  });

  it('replaces it when the phone is rerun on another USB port', async () => {
    const host = fakeHost();
    await host.run({ serial: SERIAL });
    host.usbipd.devices = host.usbipd.devices.map((d) => ({ ...d, BusId: '1-7' }));
    expect(await host.run({ serial: SERIAL })).toBe(0);
    expect(policies(host)).toEqual(['Allow 1-7']);
  });

  it('replaces it when a different phone is assigned', async () => {
    const host = fakeHost([PIXEL, OTHER]);
    await host.run({ serial: SERIAL });
    expect(await host.run({ serial: 'R58M1234567' })).toBe(0);
    expect(policies(host)).toEqual(['Allow 2-4']);
  });

  it('removes it with --clear, also with the phone unplugged', async () => {
    const host = fakeHost();
    await host.run({ serial: SERIAL });
    host.usbipd.devices = host.usbipd.devices.map((d) => ({ ...d, BusId: null }));
    expect(await host.run({ clear: true })).toBe(0);
    expect(policies(host)).toEqual([]);
    expect(host.out.join('\n')).toMatch(/removed the AutoBind policy/);
  });

  it('removes it when an emulator is assigned in place of the phone', async () => {
    const host = fakeHost();
    await host.run({ serial: SERIAL });
    await host.run({ emulatorEndpoint: { kind: 'emulator', host: '127.0.0.1', port: 5555 } });
    expect(policies(host)).toEqual([]);
  });

  it('removes it with --clear even when the saved assignment is damaged', async () => {
    const host = fakeHost();
    await host.run({ serial: SERIAL });
    const { writeFileSync } = await import('node:fs');
    const { androidAssignmentFile } = await import('../../../src/android/assignment');
    writeFileSync(androidAssignmentFile(envPaths(cwd), 'test'), '{not json');
    expect(await host.run({ clear: true })).toBe(0);
    expect(policies(host)).toEqual([]);
  });

  it('leaves a policy the operator added alone: not duplicated, not removed, not replaced', async () => {
    const host = fakeHost();
    host.usbipd.policies = [{ guid: GUID_A, effect: 'Allow', busId: '2-3' }];
    await host.run({ serial: SERIAL });
    expect(host.usbipd.calls.some((call) => call[1] === 'add')).toBe(false);
    host.usbipd.devices = host.usbipd.devices.map((d) => ({ ...d, BusId: '1-7' }));
    await host.run({ serial: SERIAL });
    expect(policies(host)).toEqual(['Allow 2-3', 'Allow 1-7']);
    await host.run({ clear: true });
    expect(policies(host)).toEqual(['Allow 2-3']);
  });

  it('leaves one the operator added for another port alone when it removes its own', async () => {
    const host = fakeHost();
    host.usbipd.policies = [{ guid: GUID_B, effect: 'Allow', busId: '9-9' }];
    await host.run({ serial: SERIAL });
    await host.run({ clear: true });
    expect(policies(host)).toEqual(['Allow 9-9']);
  });

  it('keeps one that another saved assignment in this environment still relies on', async () => {
    const host = fakeHost();
    await host.run({ serial: SERIAL, isolationName: 'one' });
    await host.run({ serial: SERIAL, isolationName: 'two' });
    expect(policies(host)).toEqual(['Allow 2-3']);
    expect(await host.run({ clear: true, isolationName: 'one' })).toBe(0);
    expect(policies(host)).toEqual(['Allow 2-3']);
    expect(host.out.join('\n')).toMatch(/kept the AutoBind policy.*another/s);
    await host.run({ clear: true, isolationName: 'two' });
    expect(policies(host)).toEqual([]);
  });

  it('says how to remove a policy it cannot remove, and still clears the assignment', async () => {
    const host = fakeHost();
    await host.run({ serial: SERIAL });
    const guid = host.usbipd.policies[0].guid;
    host.usbipd.policyRemoveExit = 1;
    expect(await host.run({ clear: true })).toBe(1);
    expect(host.assignment()).toBeNull();
    expect(host.err.join('\n')).toContain(`usbipd policy remove --guid ${guid}`);
  });

  it('adds nothing and saves nothing when usbipd refuses the policy, and unbinds the new bind', async () => {
    const host = fakeHost();
    host.usbipd.policyAddExit = 3;
    expect(await host.run({ serial: SERIAL })).toBe(1);
    expect(host.err.join('\n')).toMatch(/needs an elevated/);
    expect(host.assignment()).toBeNull();
    expect(host.bound()).toEqual([]);
    expect(policies(host)).toEqual([]);
  });

  it('takes the policy it added back out when a later step refuses, and says so', async () => {
    const host = fakeHost();
    host.firewall.rows.push({
      ...installerRow,
      name: 'x',
      displayName: 'Open USBIP',
      interfaceAlias: 'Any',
      localAddress: 'Any',
      remoteAddress: 'Any',
    });
    expect(await host.run({ serial: SERIAL })).toBe(1);
    expect(policies(host)).toEqual([]);
    expect(host.err.join('\n')).toMatch(/policy.*removed again/s);
  });

  it('still removes it with --clear after only the ADB firewall rule failed, even before a rerun', async () => {
    const host = fakeHost();
    host.adbRuleCreationFails = true;
    expect(await host.run({ serial: SERIAL })).toBe(1);
    expect(policies(host)).toEqual(['Allow 2-3']);
    host.adbRuleCreationFails = false;
    expect(await host.run({ clear: true })).toBe(0);
    expect(policies(host)).toEqual([]);
  });

  it('does not take out a policy that was there before when a later step refuses', async () => {
    const host = fakeHost();
    host.usbipd.policies = [{ guid: GUID_A, effect: 'Allow', busId: '2-3' }];
    host.firewall.setFails = true;
    expect(await host.run({ serial: SERIAL })).toBe(1);
    expect(policies(host)).toEqual(['Allow 2-3']);
  });
});
