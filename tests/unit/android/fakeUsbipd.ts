import { readFileSync } from 'node:fs';
import type { UsbipdRun } from '../../../src/android/usbipd';

/*
 * Fakes for usbipd-win and the Windows Firewall, shared by the adapter and command tests.
 *  - CAPTURED: read from tests/fixtures/usbipd-win, which a real usbipd-win 5.3.0 produced
 *    (the held-attach output on a physical host in ticket 22, the rest in a disposable guest).
 *  - FROM SOURCE: written by hand from dorssel/usbipd-win at tag v5.3.0. State shape from
 *    Usbipd.Automation/Device.cs and Usbipd/CommandHandlersCli.cs (State), messages from
 *    CommandHandlersCli.cs and ConsoleTools.cs, exit codes from Usbipd/ExitCode.cs.
 *    No real phone was attached to produce any of them.
 */

export interface FakeDevice {
  InstanceId: string;
  Description: string;
  IsForced?: boolean;
  BusId: string | null;
  PersistedGuid?: string | null;
  StubInstanceId?: string | null;
  ClientIPAddress?: string | null;
}

/** FROM SOURCE: the JSON `usbipd state` writes, with Device.cs's property order. */
export const stateJson = (devices: FakeDevice[]): string =>
  JSON.stringify(
    {
      Devices: devices.map((d) => ({
        BusId: d.BusId,
        ClientIPAddress: d.ClientIPAddress ?? null,
        Description: d.Description,
        InstanceId: d.InstanceId,
        IsForced: d.IsForced ?? false,
        PersistedGuid: d.PersistedGuid ?? null,
        StubInstanceId: d.StubInstanceId ?? null,
      })),
    },
    null,
    2,
  );

export const PIXEL: FakeDevice = {
  InstanceId: 'USB\\VID_18D1&PID_4EE7\\0A1B2C3D4E5F',
  Description: 'Pixel 6',
  BusId: '2-3',
};
/**
 * CAPTURED: the output of `usbipd attach --wsl` while a host adb.exe server holds the phone.
 * Recorded on a physical host in ticket 22, not in a disposable guest.
 */
export const HELD_ATTACH_OUTPUT = (
  JSON.parse(
    readFileSync(
      new URL(
        '../../fixtures/usbipd-win/captured-v5.3.0-attach-held-by-windows.json',
        import.meta.url,
      ),
      'utf8',
    ),
  ) as { lines: string[] }
).lines.join('\n');

/** FROM SOURCE: a failed attach that is not a held phone, an info line then the error line. */
export const OTHER_ATTACH_FAILURE = [
  'usbipd: info: Detected networking mode nat.',
  'WSL usbip: error: tcp connect',
];

export const GUID_A = '11111111-2222-3333-4444-555555555555';
export const GUID_B = '66666666-7777-8888-9999-aaaaaaaaaaaa';

/** A usbipd policy rule. Only Allow and Deny of the AutoBind operation exist in usbipd-win 5.3.0. */
export interface FakePolicy {
  guid: string;
  effect: 'Allow' | 'Deny';
  busId: string | null;
  vidPid?: string | null;
}

/**
 * CAPTURED: the output of `usbipd policy list` with no rules, from a real usbipd-win 5.3.0
 * (tests/fixtures/usbipd-win/captured-v5.3.0-policy-list-empty.json).
 */
export const EMPTY_POLICY_LIST = (
  JSON.parse(
    readFileSync(
      new URL('../../fixtures/usbipd-win/captured-v5.3.0-policy-list-empty.json', import.meta.url),
      'utf8',
    ),
  ) as { lines: string[] }
).lines.join('\r\n');

/**
 * FROM SOURCE for the rows (the header is CAPTURED): one rule per line under the captured
 * header, columns GUID, EFFECT, OPERATION, BUSID, VID:PID, an unset column left blank.
 */
const policyListOutput = (policies: FakePolicy[]): string =>
  [
    ...EMPTY_POLICY_LIST.split('\r\n').slice(0, 2),
    ...policies.map((p) =>
      `${p.guid}  ${p.effect.padEnd(6)}  AutoBind   ${(p.busId ?? '').padEnd(5)}  ${p.vidPid ?? ''}`.trimEnd(),
    ),
    '',
  ].join('\r\n');

/** FROM SOURCE (CommandHandlersCli.cs): attaching a device that is not bound and not covered by a policy. */
export const NOT_SHARED_OUTPUT = (busId: string): string[] => [
  "usbipd: info: Using WSL distribution 'Ubuntu' to attach; the device will be available in all WSL 2 distributions.",
  `usbipd: error: Device is not shared; run 'usbipd bind --busid=${busId}' as administrator first.`,
];

/** A usbipd.exe whose state and exit codes are plain data. */
export interface FakeUsbipd {
  devices: FakeDevice[];
  calls: string[][];
  missing: boolean;
  guids: number;
  bindExit: number;
  unbindExit: number;
  attachExit: number;
  /** What a failed attach says, in place of the short default. */
  attachOutput: string | undefined;
  detachExit: number;
  /** The policy rules usbipd holds; an attach of an unbound device they allow binds it first. */
  policies: FakePolicy[];
  policyAddExit: number;
  policyRemoveExit: number;
  bindStderr: string;
  stateOutput: string | undefined;
  run: UsbipdRun;
}

export function fakeUsbipd(initial: FakeDevice[]): FakeUsbipd {
  const host: FakeUsbipd = {
    devices: initial,
    calls: [] as string[][],
    missing: false,
    guids: 0,
    bindExit: 0,
    unbindExit: 0,
    attachExit: 0,
    attachOutput: undefined,
    detachExit: 0,
    policies: [],
    policyAddExit: 0,
    policyRemoveExit: 0,
    bindStderr: '',
    stateOutput: undefined,
    run: async (args) => {
      host.calls.push(args);
      if (host.missing) return { exitCode: null, stdout: '', stderr: '', missing: true };
      const [verb, option, value] = args;
      if (verb === '--version') return { exitCode: 0, stdout: '5.3.0', stderr: '' };
      if (verb === 'state') {
        return { exitCode: 0, stdout: host.stateOutput ?? stateJson(host.devices), stderr: '' };
      }
      if (verb === 'bind' && option === '--busid') {
        if (host.bindExit === 0) {
          const guid = `00000000-0000-0000-0000-${String(++host.guids).padStart(12, '0')}`;
          host.devices = host.devices.map((d) =>
            d.BusId === value ? { ...d, PersistedGuid: guid } : d,
          );
        }
        return { exitCode: host.bindExit, stdout: '', stderr: host.bindStderr };
      }
      if (verb === 'unbind' && option === '--guid') {
        if (host.unbindExit !== 0)
          return { exitCode: host.unbindExit, stdout: '', stderr: 'usbipd: error: nope' };
        host.devices = host.devices
          .map((d) => (d.PersistedGuid === value ? { ...d, PersistedGuid: null } : d))
          .filter((d) => d.BusId !== null || d.PersistedGuid !== null);
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (verb === 'policy' && option === 'list') {
        return { exitCode: 0, stdout: policyListOutput(host.policies), stderr: '' };
      }
      if (
        verb === 'policy' &&
        option === 'add' &&
        args.join(' ') === `policy add --effect Allow --operation AutoBind --busid ${args[7]}`
      ) {
        if (host.policyAddExit !== 0)
          return {
            exitCode: host.policyAddExit,
            stdout: '',
            stderr: 'usbipd: error: This command requires administrator privileges.',
          };
        const guid = `99999999-0000-0000-0000-${String(host.policies.length + 1).padStart(12, '0')}`;
        host.policies.push({ guid, effect: 'Allow', busId: args[7] });
        return { exitCode: 0, stdout: `Policy rule created with guid '${guid}'.`, stderr: '' };
      }
      if (verb === 'policy' && option === 'remove' && args[2] === '--guid') {
        if (host.policyRemoveExit !== 0)
          return { exitCode: host.policyRemoveExit, stdout: '', stderr: 'usbipd: error: nope' };
        host.policies = host.policies.filter((p) => p.guid !== args[3]);
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      // FROM SOURCE (CommandHandlersCli.cs): `attach --wsl --busid <id>` and `detach --busid <id>`.
      if (verb === 'attach' && args.join(' ') === `attach --wsl --busid ${args[3]}`) {
        const target = host.devices.find((d) => d.BusId === args[3]);
        if (target && !target.PersistedGuid && host.attachExit === 0) {
          const allowed = host.policies.some((p) => p.effect === 'Allow' && p.busId === args[3]);
          if (!allowed) {
            return {
              exitCode: 1,
              stdout: '',
              stderr: NOT_SHARED_OUTPUT(args[3]).join('\n'),
            };
          }
          const guid = `00000000-0000-0000-0000-${String(++host.guids).padStart(12, '0')}`;
          host.devices = host.devices.map((d) =>
            d.BusId === args[3] ? { ...d, PersistedGuid: guid } : d,
          );
        }
        if (host.attachExit !== 0) {
          return {
            exitCode: host.attachExit,
            stdout: '',
            stderr: host.attachOutput ?? 'usbipd: error: attach failed',
          };
        }
        host.devices = host.devices.map((d) =>
          d.BusId === args[3] ? { ...d, ClientIPAddress: '172.26.144.2' } : d,
        );
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      if (verb === 'detach' && args.join(' ') === `detach --busid ${args[2]}`) {
        if (host.detachExit !== 0) {
          return { exitCode: host.detachExit, stdout: '', stderr: 'usbipd: error: detach failed' };
        }
        host.devices = host.devices.map((d) =>
          d.BusId === args[2] ? { ...d, ClientIPAddress: null } : d,
        );
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      throw new Error(`unexpected usbipd call: ${args.join(' ')}`);
    },
  };
  return host;
}

export const capturedRule = (
  JSON.parse(
    readFileSync(
      new URL('../../fixtures/usbipd-win/captured-v5.3.0-firewall-rule.json', import.meta.url),
      'utf8',
    ),
  ) as { rule: Record<string, string> }
).rule;

export const WSL = {
  adapterAlias: 'vEthernet (WSL (Hyper-V firewall))',
  address: '172.26.144.1',
  subnet: '172.26.144.0/20',
};

/** The remote address as Windows reports a subnet it was given as a prefix length (CAPTURED on this host in ticket 24). */
export const asWindowsMask = (cidr: string): string => {
  const [network, length] = cidr.split('/');
  const bits = Number(length);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return `${network}/${[24, 16, 8, 0].map((shift) => (mask >>> shift) & 255).join('.')}`;
};

/** The row shape checkUsbipExposure reads, from the CAPTURED installer rule (service is not in that capture; the installer sets none). */
export const installerRow = {
  name: capturedRule.Name,
  displayName: capturedRule.DisplayName,
  enabled: capturedRule.Enabled,
  direction: capturedRule.Direction,
  action: capturedRule.Action,
  protocol: capturedRule.Protocol,
  localPort: capturedRule.LocalPort,
  interfaceAlias: capturedRule.InterfaceAlias,
  localAddress: capturedRule.LocalAddress,
  remoteAddress: capturedRule.RemoteAddress,
  program: capturedRule.Program,
  service: 'Any',
};

/** The usbipd rule as android-setup leaves it: any interface, the host's WSL address, the WSL subnet. */
export const narrowRow = {
  ...installerRow,
  interfaceAlias: 'Any',
  localAddress: WSL.address,
  remoteAddress: asWindowsMask(WSL.subnet),
};

/** A Windows Firewall whose rules are plain rows. */
export function fakeFirewall(rows: Record<string, string>[]) {
  const fw = {
    rows,
    unreadable: false,
    /** Windows denies the read, as it does to a process that is not elevated. */
    denied: false,
    setFails: false,
    run: async (command: string) => {
      if (command.includes('Set-NetFirewallRule')) {
        if (fw.setFails)
          return { exitCode: 1, stdout: 'ERROR: No MSFT_NetFirewallRule objects found' };
        const alias = /-InterfaceAlias '([^']+)'/.exec(command)![1];
        const address = /-LocalAddress '([^']+)'/.exec(command)![1];
        const remote = /-RemoteAddress '([^']+)'/.exec(command)![1];
        // Windows hands back a subnet given as a prefix length in its dotted-mask form.
        fw.rows = fw.rows.map((row) =>
          row.displayName === 'usbipd'
            ? {
                ...row,
                interfaceAlias: alias,
                localAddress: address,
                remoteAddress: remote.includes('/') ? asWindowsMask(remote) : remote,
              }
            : row,
        );
        return { exitCode: 0, stdout: '' };
      }
      // CAPTURED (ticket 31): without elevation, enumerating filters with -All is denied.
      if (/Get-NetFirewall\w*Filter\s+-All/.test(command)) {
        return { exitCode: 1, stdout: 'ERROR: Access is denied.' };
      }
      if (command.includes('Get-NetFirewallRule -PolicyStore ActiveStore')) {
        if (fw.denied) return { exitCode: 1, stdout: 'ERROR: Access is denied.' };
        return fw.unreadable
          ? { exitCode: 1, stdout: 'ERROR: the store is unavailable' }
          : { exitCode: 0, stdout: JSON.stringify(fw.rows) };
      }
      throw new Error(`unexpected command: ${command}`);
    },
  };
  return fw;
}
