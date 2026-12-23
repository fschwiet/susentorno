import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  checkUsbipExposure,
  createUsbipd,
  findHostAdbProcesses,
  findWslNetwork,
  narrowUsbipFirewall,
  isUsbSerial,
  printable,
  UsbipdDeviceAmbiguousError,
  UsbipdAttachError,
  UsbipdDeviceMissingError,
  UsbipdError,
  type UsbipdRun,
} from '../../../src/android/usbipd';
import {
  asWindowsMask,
  capturedRule,
  fakeFirewall,
  EMPTY_POLICY_LIST,
  fakeUsbipd,
  GUID_A,
  GUID_B,
  HELD_ATTACH_OUTPUT,
  NOT_SHARED_OUTPUT,
  OTHER_ATTACH_FAILURE,
  installerRow,
  narrowRow,
  PIXEL,
  WSL,
} from './fakeUsbipd';

/*
 * Fixture provenance: see fakeUsbipd.ts for the CAPTURED and FROM SOURCE labels. Used here:
 *  - CAPTURED: read from tests/fixtures/usbipd-win, which a real usbipd-win 5.3.0 produced.
 *  - FROM SOURCE: written by hand from dorssel/usbipd-win at tag v5.3.0. State shape from
 *    Usbipd.Automation/Device.cs and Usbipd/CommandHandlersCli.cs (State), messages from
 *    CommandHandlersCli.cs and ConsoleTools.cs, exit codes from Usbipd/ExitCode.cs.
 *    No real phone was attached to produce any of them.
 */
const capturedOutputs = JSON.parse(
  readFileSync(
    new URL('../../fixtures/usbipd-win/captured-v5.3.0-cli-outputs.json', import.meta.url),
    'utf8',
  ),
) as { commands: Record<string, { exit: number; output: string }> };

describe('usbipd adapter: finding the phone', () => {
  it('reads the CAPTURED empty state of a real usbipd-win as no devices', async () => {
    const real = capturedOutputs.commands['state'];
    expect(real.exit).toBe(0);
    const host = fakeUsbipd([]);
    host.stateOutput = real.output;
    expect(await createUsbipd(host.run).listCandidates()).toEqual({ candidates: [], unusable: [] });
  });

  it('lists a connected device by the serial in its instance ID', async () => {
    const host = fakeUsbipd([PIXEL]);
    const { candidates } = await createUsbipd(host.run).listCandidates();
    expect(candidates).toEqual([
      expect.objectContaining({
        serial: '0A1B2C3D4E5F',
        vidPid: '18D1:4EE7',
        description: 'Pixel 6',
        busId: '2-3',
        bound: false,
      }),
    ]);
  });

  it('does not offer a device whose Windows instance ID is not a real serial', async () => {
    // Windows invents the last segment, with ampersands, when the device has no serial
    // (Microsoft's "USB Device Registry Entries" shows USB\VID_045E&PID_07A5\5&109d12e&0&1).
    const host = fakeUsbipd([
      {
        InstanceId: 'USB\\VID_045E&PID_07A5\\5&109d12e&0&1',
        Description: 'No serial',
        BusId: '1-4',
      },
      { InstanceId: 'USB\\VID_18D1&PID_4EE7\\ABC\\DEF', Description: 'Slash', BusId: '1-5' },
      { InstanceId: 'USB\\VID_18D1&PID_4EE7\\A B', Description: 'Space', BusId: '1-6' },
    ]);
    const { candidates, unusable } = await createUsbipd(host.run).listCandidates();
    expect(candidates).toEqual([]);
    expect(unusable.map((u) => u.busId)).toEqual(['1-4', '1-5', '1-6']);
  });

  it('keeps an ambiguous serial out of the choices', async () => {
    const host = fakeUsbipd([
      PIXEL,
      { ...PIXEL, InstanceId: 'USB\\VID_04E8&PID_6860\\0a1b2c3d4e5f', BusId: '2-4' },
    ]);
    const { candidates, unusable } = await createUsbipd(host.run).listCandidates();
    expect(candidates).toEqual([]);
    expect(unusable).toHaveLength(2);
    await expect(createUsbipd(host.run).locate('0A1B2C3D4E5F')).rejects.toThrow(
      /2 connected devices.*2-3.*2-4/,
    );
  });

  it('refuses a serial that is not connected, and one with unsafe characters before asking usbipd', async () => {
    const host = fakeUsbipd([PIXEL]);
    const usb = createUsbipd(host.run);
    await expect(usb.locate('NOPE123')).rejects.toThrow(
      /no connected USB device has the serial NOPE123/,
    );
    host.calls.length = 0;
    await expect(usb.locate('a"; calc #')).rejects.toThrow(UsbipdError);
    expect(host.calls).toEqual([]);
  });

  it('strips control characters from everything it shows', async () => {
    const host = fakeUsbipd([{ ...PIXEL, Description: 'Evil\u001b[31m\r\nINJECT\u0007' }]);
    const { candidates } = await createUsbipd(host.run).listCandidates();
    expect(candidates[0].description).not.toMatch(/\p{Cc}/u);
    expect(printable('a\u0000b\u202ec')).not.toMatch(/[\p{Cc}\p{Cf}]/u);
  });

  it('validates serials', () => {
    expect(isUsbSerial('0A1B2C3D4E5F')).toBe(true);
    expect(isUsbSerial('R58M.1-b_c')).toBe(true);
    for (const bad of ['', 'a b', 'a&b', 'a;b', '$(x)', "a'b", 'a\nb', 'x'.repeat(65)]) {
      expect(isUsbSerial(bad), JSON.stringify(bad)).toBe(false);
    }
  });

  it('reports malformed or failing state output', async () => {
    const host = fakeUsbipd([]);
    host.stateOutput = '{"Devices": [{"InstanceId": 7}]}';
    await expect(createUsbipd(host.run).listCandidates()).rejects.toThrow(/unexpected output/);
    host.stateOutput = 'not json';
    await expect(createUsbipd(host.run).listCandidates()).rejects.toThrow(/unexpected output/);
  });

  it('names the fix when usbipd-win is not installed', async () => {
    const host = fakeUsbipd([]);
    host.missing = true;
    await expect(createUsbipd(host.run).listCandidates()).rejects.toThrow(
      /usbipd-win is not installed.*winget install.*usbipd/s,
    );
  });
});

describe('usbipd adapter: binding', () => {
  it('binds the one connected device by bus ID and never passes the serial', async () => {
    const host = fakeUsbipd([PIXEL]);
    const result = await createUsbipd(host.run).bind('0A1B2C3D4E5F');
    expect(host.calls.filter(([verb]) => verb === 'bind')).toEqual([['bind', '--busid', '2-3']]);
    expect(host.calls.flat().join(' ')).not.toContain('0A1B2C3D4E5F');
    expect(result).toMatchObject({ busId: '2-3', newlyBound: true, staleRemoved: 0, warnings: [] });
    expect(host.devices[0].PersistedGuid).not.toBeNull();
  });

  it('leaves a device that is already bound alone', async () => {
    const host = fakeUsbipd([{ ...PIXEL, PersistedGuid: GUID_A }]);
    const result = await createUsbipd(host.run).bind('0A1B2C3D4E5F');
    expect(host.calls.some(([verb]) => verb === 'bind')).toBe(false);
    expect(result.newlyBound).toBe(false);
  });

  it('repairs a phone that came back as a different USB product, removing the old bind', async () => {
    // Enabling USB debugging can re-enumerate the phone as another product. The old
    // identity is only a persisted record now; the new one is connected and unbound.
    const host = fakeUsbipd([
      {
        InstanceId: 'USB\\VID_18D1&PID_4EE1\\0A1B2C3D4E5F',
        Description: 'Pixel 6 (MTP)',
        BusId: null,
        PersistedGuid: GUID_A,
      },
      PIXEL,
    ]);
    const result = await createUsbipd(host.run).bind('0A1B2C3D4E5F');
    expect(host.calls).toContainEqual(['unbind', '--guid', GUID_A]);
    expect(host.calls).toContainEqual(['bind', '--busid', '2-3']);
    expect(result).toMatchObject({ newlyBound: true, staleRemoved: 1 });
  });

  it('does not touch a bind that belongs to a different serial', async () => {
    const host = fakeUsbipd([
      PIXEL,
      {
        InstanceId: 'USB\\VID_18D1&PID_4EE7\\OTHER',
        Description: 'Mine',
        BusId: '2-4',
        PersistedGuid: GUID_A,
      },
    ]);
    await createUsbipd(host.run).bind('0A1B2C3D4E5F');
    expect(host.calls.some(([verb]) => verb === 'unbind')).toBe(false);
  });

  it.each([
    [3, 'Access denied; this operation requires administrator privileges.', /elevated/],
    [1, "There is no device with busid '2-3'.", /unplugged.*rerun/],
    [1, 'something else broke', /bind failed.*something else broke/],
  ])('explains a failed bind (exit %i)', async (exitCode, stderr, expected) => {
    const host = fakeUsbipd([PIXEL]);
    host.bindExit = exitCode;
    host.bindStderr = `usbipd: error: ${stderr}\n`;
    await expect(createUsbipd(host.run).bind('0A1B2C3D4E5F')).rejects.toThrow(expected);
  });

  it("passes on usbipd-win's warning about an incompatible USB filter driver", async () => {
    const host = fakeUsbipd([PIXEL]);
    host.bindStderr =
      "usbipd: warning: USB filter 'USBPcap' is known to be incompatible with this software; 'bind --force' will be required.\n";
    const result = await createUsbipd(host.run).bind('0A1B2C3D4E5F');
    expect(result.warnings.join(' ')).toContain("USB filter 'USBPcap'");
  });

  it('refuses when usbipd says it bound but the state shows no bind', async () => {
    const host = fakeUsbipd([PIXEL]);
    const run = host.run;
    host.run = (async (args) => {
      if (args[0] === 'bind') return { exitCode: 0, stdout: '', stderr: '' };
      return run(args);
    }) as UsbipdRun;
    await expect(createUsbipd(host.run).bind('0A1B2C3D4E5F')).rejects.toThrow(/not shown as bound/);
  });
});

describe('usbipd adapter: unbinding', () => {
  it('removes the bind of a phone that is unplugged, by GUID', async () => {
    const host = fakeUsbipd([{ ...PIXEL, BusId: null, PersistedGuid: GUID_A }]);
    expect(await createUsbipd(host.run).unbind('0A1B2C3D4E5F')).toEqual({ removed: 1 });
    expect(host.calls).toContainEqual(['unbind', '--guid', GUID_A]);
    expect(host.devices).toEqual([]);
  });

  it('removes every bind recorded for the serial, whatever product it had', async () => {
    const host = fakeUsbipd([
      { ...PIXEL, PersistedGuid: GUID_A },
      {
        InstanceId: 'USB\\VID_18D1&PID_4EE1\\0A1B2C3D4E5F',
        Description: 'old',
        BusId: null,
        PersistedGuid: '99999999-2222-3333-4444-555555555555',
      },
    ]);
    expect(await createUsbipd(host.run).unbind('0A1B2C3D4E5F')).toEqual({ removed: 2 });
  });

  it('finds nothing to remove when the phone was never bound', async () => {
    const host = fakeUsbipd([PIXEL]);
    expect(await createUsbipd(host.run).unbind('0A1B2C3D4E5F')).toEqual({ removed: 0 });
  });
});

/* ---------------------------------------------------------------------------
 * The firewall rule
 * ------------------------------------------------------------------------- */

describe('usbipd firewall exposure', () => {
  it("finds the installer's CAPTURED rule too wide, and narrows it to the WSL addresses", async () => {
    const fw = fakeFirewall([installerRow]);
    expect(await checkUsbipExposure(fw, WSL)).toMatchObject({ state: 'too wide' });
    await narrowUsbipFirewall(fw, WSL);
    expect(await checkUsbipExposure(fw, WSL)).toEqual({ state: 'narrow' });
    expect(fw.rows[0]).toMatchObject({
      interfaceAlias: 'Any',
      localAddress: WSL.address,
      remoteAddress: asWindowsMask(WSL.subnet),
    });
  });

  it('clears an interface limit an earlier version set', async () => {
    const fw = fakeFirewall([{ ...installerRow, interfaceAlias: 'Ethernet 2' }]);
    await narrowUsbipFirewall(fw, WSL);
    expect(fw.rows[0].interfaceAlias).toBe('Any');
  });

  it('stays narrow when the WSL adapter is recreated with the same address and subnet', async () => {
    // The rule holds no adapter identity, so there is nothing for a new interface GUID to invalidate.
    const fw = fakeFirewall([narrowRow]);
    expect(await checkUsbipExposure(fw, { ...WSL, adapterAlias: 'vEthernet (WSL 2)' })).toEqual({
      state: 'narrow',
    });
  });

  it('reads the subnet by meaning, whether Windows writes a prefix length, a mask or a range', async () => {
    for (const remoteAddress of [
      WSL.subnet,
      asWindowsMask(WSL.subnet),
      '172.26.144.0-172.26.159.255',
    ]) {
      expect(
        await checkUsbipExposure(fakeFirewall([{ ...narrowRow, remoteAddress }]), WSL),
        remoteAddress,
      ).toEqual({ state: 'narrow' });
    }
  });

  it.each([
    ['Any', 'Any'],
    ['LocalSubnet', 'LocalSubnet'],
    ['a wider prefix', '172.26.0.0/16'],
    ['a wider mask', '172.26.0.0/255.255.0.0'],
    ['a range past the subnet', '172.26.144.0-172.26.160.1'],
    ['a list with the LAN in it', `${asWindowsMask(WSL.subnet)},192.168.67.0/255.255.255.0`],
    ['an unreadable value', 'DNS'],
  ])('refuses a remote scope of %s as too wide', async (_name, remoteAddress) => {
    const result = await checkUsbipExposure(fakeFirewall([{ ...narrowRow, remoteAddress }]), WSL);
    expect(result).toMatchObject({ state: 'too wide', detail: expect.stringContaining('usbipd') });
  });

  it.each([['Any'], ['172.26.144.1,172.26.144.2'], ['LocalSubnet'], ['172.26.144.0/20'], ['']])(
    'refuses a local address of %j as too wide',
    async (localAddress) => {
      expect(
        await checkUsbipExposure(fakeFirewall([{ ...narrowRow, localAddress }]), WSL),
      ).toMatchObject({ state: 'too wide' });
    },
  );

  it('does not accept another single host address as the WSL host', async () => {
    const other = { ...narrowRow, localAddress: '172.26.144.2' };
    expect(await checkUsbipExposure(fakeFirewall([other]), WSL)).toMatchObject({ state: 'stale' });
  });

  it.each([
    ['the address changed', { address: '172.26.144.9' }],
    ['the subnet moved', { address: '172.30.224.1', subnet: '172.30.224.0/20' }],
  ])('calls the rule stale, not too wide, when %s', async (_name, change) => {
    const result = await checkUsbipExposure(fakeFirewall([narrowRow]), { ...WSL, ...change });
    expect(result.state).toBe('stale');
    expect(result).toMatchObject({ detail: expect.stringMatching(/no longer match/) });
  });

  it.each([
    ['a /20 rule after the subnet expanded to /19', '172.26.144.0/20', '172.26.128.0/19'],
    ['a single remote host', '172.26.144.5', '172.26.144.0/20'],
  ])('does not accept %s, and calls it stale', async (_name, remoteAddress, subnet) => {
    const wsl = { ...WSL, subnet };
    const result = await checkUsbipExposure(fakeFirewall([{ ...narrowRow, remoteAddress }]), wsl);
    expect(result).toMatchObject({
      state: 'stale',
      detail: expect.stringMatching(/no longer match/),
    });
  });

  it('keeps a rule wider than the current subnet too wide, even when the subnet contracted', async () => {
    const wsl = { ...WSL, subnet: '172.26.144.0/21' };
    const result = await checkUsbipExposure(fakeFirewall([narrowRow]), wsl);
    expect(result.state).toBe('too wide');
  });

  it('calls a rule in the old form, limited to the adapter with LocalSubnet, stale', async () => {
    const old = {
      ...installerRow,
      interfaceAlias: WSL.adapterAlias,
      localAddress: WSL.address,
      remoteAddress: 'LocalSubnet',
    };
    expect(await checkUsbipExposure(fakeFirewall([old]), WSL)).toMatchObject({ state: 'stale' });
  });

  it('refuses a rule limited to some other interface as too wide', async () => {
    const other = { ...narrowRow, interfaceAlias: 'vEthernet (susentorno-internal)' };
    expect(await checkUsbipExposure(fakeFirewall([other]), WSL)).toMatchObject({
      state: 'too wide',
    });
  });

  it('fails closed when another enabled rule admits USB/IP more widely', async () => {
    for (const other of [
      {
        ...installerRow,
        name: 'x',
        displayName: 'Allow 3000-4000',
        localPort: '3000-4000',
        program: 'Any',
      },
      {
        ...installerRow,
        name: 'y',
        displayName: 'Any port',
        localPort: 'Any',
        program: 'Any',
        interfaceAlias: 'Any',
        remoteAddress: 'Any',
      },
      {
        ...installerRow,
        name: 'z',
        displayName: 'Other adapter',
        interfaceAlias: 'vEthernet (susentorno-internal)',
      },
      {
        ...narrowRow,
        name: 'w',
        displayName: 'Two adapters',
        interfaceAlias: `${WSL.adapterAlias}|Ethernet`,
      },
    ]) {
      const result = await checkUsbipExposure(fakeFirewall([narrowRow, other]), WSL);
      expect(result.state, other.displayName).toBe('too wide');
      expect(result).toMatchObject({ detail: expect.stringContaining(other.displayName) });
    }
  });

  it('ignores rules that cannot admit usbipd: disabled, outbound, blocking, UDP, another port or program', async () => {
    const wide = { ...installerRow, interfaceAlias: 'Any' };
    for (const harmless of [
      { ...wide, enabled: 'False' },
      { ...wide, direction: 'Outbound' },
      { ...wide, action: 'Block' },
      { ...wide, protocol: 'UDP' },
      { ...wide, localPort: '3241' },
      { ...wide, localPort: '1-3239' },
      { ...wide, program: 'C:\\Windows\\System32\\svchost.exe' },
      { ...wide, service: 'Spooler' },
    ]) {
      expect(
        await checkUsbipExposure(fakeFirewall([narrowRow, harmless]), WSL),
        JSON.stringify(harmless),
      ).toEqual({
        state: 'narrow',
      });
    }
  });

  it('reads the rules without enumerating filters with -All, so a non-elevated read works', async () => {
    // The fake denies an -All enumeration, as Windows does without elevation.
    expect(await checkUsbipExposure(fakeFirewall([installerRow]), WSL)).toMatchObject({
      state: 'too wide',
    });
    expect(await checkUsbipExposure(fakeFirewall([narrowRow]), WSL)).toEqual({ state: 'narrow' });
  });

  it('reports a denied read as denied, apart from other unreadable results', async () => {
    const denied = fakeFirewall([installerRow]);
    denied.denied = true;
    const result = await checkUsbipExposure(denied, WSL);
    expect(result).toMatchObject({ state: 'denied' });
    expect(result).not.toMatchObject({ state: 'narrow' });
    const other = fakeFirewall([installerRow]);
    other.unreadable = true;
    expect(await checkUsbipExposure(other, WSL)).toMatchObject({ state: 'unknown' });
  });

  it('reports a missing rule, an unreadable store, and malformed output as not narrow', async () => {
    expect(await checkUsbipExposure(fakeFirewall([]), WSL)).toMatchObject({ state: 'no rule' });
    const unreadable = fakeFirewall([installerRow]);
    unreadable.unreadable = true;
    expect(await checkUsbipExposure(unreadable, WSL)).toMatchObject({ state: 'unknown' });
    expect(
      await checkUsbipExposure({ run: async () => ({ exitCode: 0, stdout: '{"nope":1}' }) }, WSL),
    ).toMatchObject({ state: 'unknown' });
    const noRemote = Object.fromEntries(
      Object.entries(narrowRow).filter(([key]) => key !== 'remoteAddress'),
    ) as Record<string, string>;
    expect(await checkUsbipExposure(fakeFirewall([noRemote]), WSL)).toMatchObject({
      state: 'unknown',
    });
  });

  it('refuses to narrow a rule that is not there', async () => {
    const fw = fakeFirewall([]);
    fw.setFails = true;
    await expect(narrowUsbipFirewall(fw, WSL)).rejects.toThrow(
      /could not be limited.*reinstall usbipd-win/s,
    );
  });
});

describe('usbipd WSL network and host adb', () => {
  const nic = (address: string, netmask = '255.255.240.0') =>
    [{ address, netmask, family: 'IPv4', internal: false }] as never;

  it('finds the one WSL network', () => {
    expect(
      findWslNetwork({
        Ethernet: nic('192.168.67.119'),
        'vEthernet (WSL (Hyper-V firewall))': nic('172.26.144.1'),
      }),
    ).toEqual(WSL);
  });

  it('derives the subnet from the adapter address and mask', () => {
    expect(
      findWslNetwork({ 'vEthernet (WSL)': nic('172.30.227.34', '255.255.240.0') }).subnet,
    ).toBe('172.30.224.0/20');
    expect(findWslNetwork({ 'vEthernet (WSL)': nic('10.1.2.3', '255.255.255.0') }).subnet).toBe(
      '10.1.2.0/24',
    );
  });

  it.each([
    [{ Ethernet: nic('10.0.0.2') }],
    [{ 'vEthernet (WSL)': nic('1.1.1.1'), 'vEthernet (WSL (Hyper-V firewall))': nic('2.2.2.2') }],
  ])('refuses none or several, naming WSL NAT mode', (interfaces) => {
    expect(() => findWslNetwork(interfaces)).toThrow(/exactly one WSL network adapter.*NAT/s);
  });

  it('lists host adb.exe process IDs, and treats a failed query as none', async () => {
    expect(
      await findHostAdbProcesses({ run: async () => ({ exitCode: 0, stdout: '4242,17\r\n' }) }),
    ).toEqual([4242, 17]);
    expect(
      await findHostAdbProcesses({ run: async () => ({ exitCode: 0, stdout: '\r\n' }) }),
    ).toEqual([]);
    expect(
      await findHostAdbProcesses({ run: async () => ({ exitCode: 1, stdout: 'ERROR: x' }) }),
    ).toEqual([]);
  });
});

describe('usbipd firewall exposure against CAPTURED real rules', () => {
  const captured = JSON.parse(
    readFileSync(
      new URL('../../fixtures/usbipd-win/captured-v5.3.0-activestore-rules.json', import.meta.url),
      'utf8',
    ),
  ) as { wslStandIn: typeof WSL; before: Record<string, unknown>[]; after: unknown[] };
  // The capture predates the remote address. The installer rule's is the CAPTURED one, and the
  // other rules, none of which admits usbipd.exe, get Any: only the usbipd rule's value is read.
  const withRemote = (rows: Record<string, unknown>[]) =>
    rows.map((row) => ({
      ...row,
      remoteAddress: row.displayName === 'usbipd' ? capturedRule.RemoteAddress : 'Any',
    }));
  const readRows = (rows: unknown[]) => ({
    run: async () => ({ exitCode: 0, stdout: JSON.stringify(rows) }),
  });
  const standIn = { ...captured.wslStandIn, subnet: '172.24.26.0/24' };

  it('finds the real installer rule too wide, and no other rule of a real Windows set in the way', async () => {
    const result = await checkUsbipExposure(readRows(withRemote(captured.before)), standIn);
    // Only 'usbipd': the Start menu, Windows Security and other app-package rules, which also
    // allow Any port inbound, are limited to their package and never admit usbipd.exe.
    expect(result).toEqual({
      state: 'too wide',
      detail: "'usbipd' admit TCP 3240 beyond the WSL network",
    });
  });

  it('finds a real rule set with the rule in the earlier, interface-limited form stale', async () => {
    const result = await checkUsbipExposure(
      readRows(withRemote(captured.after as Record<string, unknown>[])),
      standIn,
    );
    expect(result).toMatchObject({ state: 'stale' });
  });
});

describe('usbipd adapter: attaching and detaching the phone', () => {
  const ATTACHED = { ...PIXEL, PersistedGuid: GUID_A, ClientIPAddress: '172.26.144.2' };

  it('attaches a bus ID to WSL, once, without auto-attach', async () => {
    const host = fakeUsbipd([{ ...PIXEL, PersistedGuid: GUID_A }]);
    await createUsbipd(host.run).attach('2-3');
    expect(host.calls).toEqual([['attach', '--wsl', '--busid', '2-3']]);
    expect(host.devices[0].ClientIPAddress).not.toBeNull();
  });

  it('refuses a bus ID that is not one, before asking usbipd', async () => {
    const host = fakeUsbipd([]);
    await expect(createUsbipd(host.run).attach('2-3 --auto-attach')).rejects.toThrow(UsbipdError);
    expect(host.calls).toEqual([]);
  });

  it('reports a failed attach with what usbipd said, stripped of control characters', async () => {
    const run = async () => ({ exitCode: 1, stdout: '', stderr: 'usbipd: error: busy\u001b[2J' });
    await expect(createUsbipd(run).attach('2-3')).rejects.toThrow('busy?[2J');
  });

  it('keeps the two output streams of a failed attach on separate lines', async () => {
    // execa strips each stream's final newline.
    const run = async () => ({
      exitCode: 1,
      stderr: 'usbipd: error: Failed to attach.',
      stdout: 'WSL usbip: error: tcp connect',
    });
    await expect(createUsbipd(run).attach('2-3')).rejects.toThrow(
      'usbipd: error: Failed to attach.; WSL usbip: error: tcp connect',
    );
  });

  it('recognizes a phone held by Windows, and quotes only the line naming the cause', async () => {
    const host = fakeUsbipd([{ ...PIXEL, PersistedGuid: GUID_A }]);
    host.attachExit = 1;
    host.attachOutput = HELD_ATTACH_OUTPUT;
    const error = await createUsbipd(host.run)
      .attach('2-3')
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UsbipdAttachError);
    const attach = error as UsbipdAttachError;
    expect(attach.heldByWindows).toBe(true);
    expect(attach.fact).toBe(
      'WSL usbip: error: Attach Request for 1-1 failed - Device busy (exported)',
    );
    expect(attach.message).toContain('Device busy (exported)');
    expect(attach.message).toContain('appears to be used by Windows');
    expect(attach.message).not.toContain('Using WSL distribution');
  });

  it('does not take another failed attach for a held phone, and quotes only its error line', async () => {
    const host = fakeUsbipd([{ ...PIXEL, PersistedGuid: GUID_A }]);
    host.attachExit = 1;
    host.attachOutput = OTHER_ATTACH_FAILURE.join('\r\n');
    const error = (await createUsbipd(host.run)
      .attach('2-3')
      .catch((caught: unknown) => caught)) as UsbipdAttachError;
    expect(error).toBeInstanceOf(UsbipdAttachError);
    expect(error.heldByWindows).toBe(false);
    expect(error.message).toContain('tcp connect');
    expect(error.message).not.toContain('Detected networking');
  });

  it('falls back to the whole output when it has no error or warning lines', async () => {
    const run = async () => ({ exitCode: 1, stdout: 'something odd', stderr: '' });
    await expect(createUsbipd(run).attach('2-3')).rejects.toThrow('something odd');
  });

  it('cleans and limits each quoted line', async () => {
    const run = async () => ({
      exitCode: 1,
      stdout: '',
      stderr: `usbipd: error: ${'x'.repeat(500)}\u001b[2J\nusbipd: warning: w\u0007`,
    });
    const error = (await createUsbipd(run)
      .attach('2-3')
      .catch((caught: unknown) => caught)) as UsbipdAttachError;
    expect(error.fact).not.toMatch(/\p{Cc}/u);
    expect(error.fact!.length).toBeLessThan(500);
  });

  it('detaches the assigned phone by its bus ID in the current state, and no other device', async () => {
    const other = {
      InstanceId: 'USB\\VID_04E8&PID_6860\\OTHER1',
      Description: 'Other phone',
      BusId: '2-4',
      PersistedGuid: GUID_A,
      ClientIPAddress: '172.26.144.2',
    };
    const host = fakeUsbipd([ATTACHED, other]);
    expect(await createUsbipd(host.run).detach('0a1b2c3d4e5f')).toEqual({ detached: 1 });
    expect(host.calls.filter((call) => call[0] === 'detach')).toEqual([
      ['detach', '--busid', '2-3'],
    ]);
    expect(host.devices[1].ClientIPAddress).toBe('172.26.144.2');
  });

  it('has nothing to detach for a phone that is not attached or not plugged in', async () => {
    const host = fakeUsbipd([{ ...PIXEL, PersistedGuid: GUID_A }]);
    const usb = createUsbipd(host.run);
    expect(await usb.detach('0A1B2C3D4E5F')).toEqual({ detached: 0 });
    expect(await usb.detach('NOTTHERE')).toEqual({ detached: 0 });
    expect(host.calls.some((call) => call[0] === 'detach')).toBe(false);
  });

  it('fails a detach only if the phone is still attached afterwards', async () => {
    const host = fakeUsbipd([ATTACHED]);
    host.detachExit = 1;
    await expect(createUsbipd(host.run).detach('0A1B2C3D4E5F')).rejects.toThrow(/could not detach/);
    // The phone was unplugged while usbipd was refusing.
    const inner = host.run;
    host.run = async (args) => {
      const result = await inner(args);
      if (args[0] === 'detach') host.devices = [];
      return result;
    };
    expect(await createUsbipd(host.run).detach('0A1B2C3D4E5F')).toEqual({ detached: 0 });
  });

  it('tells a missing phone from an ambiguous one', async () => {
    const twin = { ...PIXEL, InstanceId: 'USB\\VID_04E8&PID_6860\\0a1b2c3d4e5f', BusId: '2-4' };
    await expect(createUsbipd(fakeUsbipd([]).run).locate('0A1B2C3D4E5F')).rejects.toBeInstanceOf(
      UsbipdDeviceMissingError,
    );
    await expect(
      createUsbipd(fakeUsbipd([PIXEL, twin]).run).locate('0A1B2C3D4E5F'),
    ).rejects.toBeInstanceOf(UsbipdDeviceAmbiguousError);
  });
});

describe('usbipd adapter: AutoBind policies', () => {
  const POLICY_ARGS = ['policy', 'add', '--effect', 'Allow', '--operation', 'AutoBind', '--busid'];

  it('reads the CAPTURED empty policy list of a real usbipd-win as no policies', async () => {
    const host = fakeUsbipd([]);
    expect(EMPTY_POLICY_LIST).toContain('GUID');
    expect(await createUsbipd(host.run).listPolicies()).toEqual([]);
  });

  it('reads rules by bus ID and by hardware ID', async () => {
    const host = fakeUsbipd([]);
    host.policies = [
      { guid: GUID_A, effect: 'Allow', busId: '2-3' },
      { guid: GUID_B, effect: 'Deny', busId: null, vidPid: '18d1:4ee7' },
    ];
    expect(await createUsbipd(host.run).listPolicies()).toEqual([
      { guid: GUID_A, effect: 'Allow', busId: '2-3', vidPid: null },
      { guid: GUID_B, effect: 'Deny', busId: null, vidPid: '18D1:4EE7' },
    ]);
  });

  it('refuses a list it cannot read, rather than treating it as empty', async () => {
    const run = async () => ({
      exitCode: 0,
      stdout: 'Policy rules:\r\n' + GUID_A + ' Maybe',
      stderr: '',
    });
    await expect(createUsbipd(run).listPolicies()).rejects.toThrow(
      /policy list gave unexpected output/,
    );
    const failing = async () => ({ exitCode: 1, stdout: '', stderr: 'usbipd: error: x' });
    await expect(createUsbipd(failing).listPolicies()).rejects.toThrow(UsbipdError);
  });

  it('adds one Allow AutoBind policy for the bus ID and says it created it', async () => {
    const host = fakeUsbipd([PIXEL]);
    const result = await createUsbipd(host.run).ensureAutoBindPolicy('2-3');
    expect(result.created).toBe(true);
    expect(host.policies).toEqual([{ guid: result.guid, effect: 'Allow', busId: '2-3' }]);
    expect(host.calls.filter((call) => call[1] === 'add')).toEqual([[...POLICY_ARGS, '2-3']]);
  });

  it('adds nothing when the same policy exists, and does not claim to have created it', async () => {
    const host = fakeUsbipd([PIXEL]);
    host.policies = [{ guid: GUID_A, effect: 'Allow', busId: '2-3' }];
    expect(await createUsbipd(host.run).ensureAutoBindPolicy('2-3')).toEqual({
      guid: GUID_A,
      created: false,
    });
    expect(host.calls.some((call) => call[1] === 'add')).toBe(false);
  });

  it('is not satisfied by a Deny rule, a rule for another port or one for a hardware ID', async () => {
    const host = fakeUsbipd([PIXEL]);
    host.policies = [
      { guid: GUID_A, effect: 'Deny', busId: '2-3' },
      { guid: GUID_B, effect: 'Allow', busId: '2-4' },
      {
        guid: '33333333-3333-3333-3333-333333333333',
        effect: 'Allow',
        busId: null,
        vidPid: '18D1:4EE7',
      },
      // Matches this port only while the phone has this USB product: not the tethering case.
      {
        guid: '44444444-4444-4444-4444-444444444444',
        effect: 'Allow',
        busId: '2-3',
        vidPid: '18D1:4EE7',
      },
    ];
    expect((await createUsbipd(host.run).ensureAutoBindPolicy('2-3')).created).toBe(true);
  });

  it('refuses a bus ID that is not one, before asking usbipd', async () => {
    const host = fakeUsbipd([]);
    await expect(createUsbipd(host.run).ensureAutoBindPolicy('2-3 --busid 1-1')).rejects.toThrow(
      UsbipdError,
    );
    expect(host.calls).toEqual([]);
  });

  it('says a policy needs an elevated terminal when usbipd refuses to add it', async () => {
    const host = fakeUsbipd([PIXEL]);
    host.policyAddExit = 3;
    await expect(createUsbipd(host.run).ensureAutoBindPolicy('2-3')).rejects.toThrow(
      /needs an elevated \(Administrator\) terminal/,
    );
  });

  it('removes a policy by its GUID only, and fails when usbipd will not', async () => {
    const host = fakeUsbipd([]);
    host.policies = [
      { guid: GUID_A, effect: 'Allow', busId: '2-3' },
      { guid: GUID_B, effect: 'Allow', busId: '2-4' },
    ];
    const usb = createUsbipd(host.run);
    await usb.removePolicy(GUID_A);
    expect(host.policies.map((p) => p.guid)).toEqual([GUID_B]);
    expect(host.calls.filter((call) => call[1] === 'remove')).toEqual([
      ['policy', 'remove', '--guid', GUID_A],
    ]);
    host.policyRemoveExit = 1;
    await expect(usb.removePolicy(GUID_B)).rejects.toThrow(
      `Run 'usbipd policy remove --guid ${GUID_B}' in an elevated terminal.`,
    );
    await expect(usb.removePolicy('not-a-guid; calc')).rejects.toThrow(UsbipdError);
  });

  it('recognizes an attach of a phone that is neither bound nor covered by a policy', async () => {
    const host = fakeUsbipd([PIXEL]);
    const error = (await createUsbipd(host.run)
      .attach('2-3')
      .catch((caught: unknown) => caught)) as UsbipdAttachError;
    expect(error).toBeInstanceOf(UsbipdAttachError);
    expect(error.notShared).toBe(true);
    expect(error.heldByWindows).toBe(false);
    expect(NOT_SHARED_OUTPUT('2-3').join('\n')).toContain('Device is not shared');
  });

  it('attaches an unbound phone that a policy covers, which usbipd binds itself', async () => {
    const host = fakeUsbipd([PIXEL]);
    host.policies = [{ guid: GUID_A, effect: 'Allow', busId: '2-3' }];
    await createUsbipd(host.run).attach('2-3');
    expect(host.devices[0].ClientIPAddress).not.toBeNull();
  });

  it('does not take another failed attach for an unshared phone', async () => {
    const host = fakeUsbipd([{ ...PIXEL, PersistedGuid: GUID_A }]);
    host.attachExit = 1;
    host.attachOutput = OTHER_ATTACH_FAILURE.join('\r\n');
    const error = (await createUsbipd(host.run)
      .attach('2-3')
      .catch((caught: unknown) => caught)) as UsbipdAttachError;
    expect(error.notShared).toBe(false);
  });
});
