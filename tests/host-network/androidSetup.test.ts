import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assignAndroidDevice, clearAndroidSetup } from '../../src/android/androidSetup';
import { readAndroidAssignment } from '../../src/android/assignment';
import { createUsbipd } from '../../src/android/usbipd';
import { envPaths } from '../../src/envPaths';
import { createRealPowerShellExec } from '../../src/guestSetup/powerShellExec';
import { queryAdbFirewallRule } from '../../src/hostNetwork/adbFirewallRule';
import { createHostNetwork } from '../../src/hostNetwork/createHostNetwork';
import { deleteHostNetwork } from '../../src/hostNetwork/deleteHostNetwork';
import { detectTakenRanges, findFreeSubnet } from '../../src/hostNetwork/subnetSelection';
import { getDedicatedNodePath } from '../../src/runHosting/relaunchViaDedicatedNode';
import { queryRuleFilters } from './queryFirewallRuleFilters';

const ISOLATION_NAME = 'test';
const RULE_NAME = 'susentorno-test ADB SSH (VM inbound)';
const EMULATOR = { kind: 'emulator', host: '127.0.0.1', port: 5555 } as const;
const exec = createRealPowerShellExec();

let cwd: string;
let hostIp: string;

const deps = () => ({
  exec,
  paths: envPaths(cwd),
  homedir: homedir(),
  // Only emulator assignments are exercised here, which never ask usbipd-win anything.
  usb: createUsbipd(async () => ({ exitCode: null, stdout: '', stderr: '', missing: true })),
  // This tier has no Docker; the proxy-stack tier prepares and runs the real image.
  prepareTools: async () => {},
});
const adbRules = () => queryRuleFilters(exec, RULE_NAME);

async function deleteTestNetwork(): Promise<void> {
  await deleteHostNetwork({ exec, isolationName: ISOLATION_NAME, homedir: homedir() });
}

beforeEach(async () => {
  cwd = mkdtempSync(join(tmpdir(), 'susentorno-android-host-network-'));
  mkdirSync(envPaths(cwd).root);
  await deleteTestNetwork();
  const subnet = findFreeSubnet(detectTakenRanges())!;
  const created = await createHostNetwork({
    exec,
    isolationName: ISOLATION_NAME,
    subnet,
    natAdapterAlias: 'vEthernet (Default Switch)',
    homedir: homedir(),
    promptSubnet: async () => subnet,
  });
  hostIp = created.hostIp;
});
afterEach(async () => {
  rmSync(cwd, { recursive: true, force: true });
  await deleteTestNetwork();
});
// The fallback if beforeEach throws partway through creating the network.
afterAll(deleteTestNetwork);

describe('the ADB firewall rule against real Windows Firewall', () => {
  it('is created by android-setup alone, fully scoped, and repaired without duplicates', async () => {
    expect(await adbRules()).toEqual([]);

    const expected = {
      displayName: RULE_NAME,
      protocol: 'TCP',
      localPort: '15022',
      interfaceAlias: 'vEthernet (susentorno-test-internal)',
      localAddress: hostIp,
      program: join(homedir(), '.susentorno-host', 'node-copy-with-custom-firewall-rules.exe'),
      enabled: true,
      direction: 'Inbound',
      action: 'Allow',
    };
    const first = await assignAndroidDevice(deps(), ISOLATION_NAME, EMULATOR);
    expect(first).toMatchObject({ change: 'created', hostIp });
    expect(await adbRules()).toEqual([expected]);

    await exec.run(`Set-NetFirewallRule -DisplayName '${RULE_NAME}' -LocalAddress Any`);
    expect((await adbRules())[0].localAddress).toBe('Any');
    const second = await assignAndroidDevice(deps(), ISOLATION_NAME, EMULATOR);
    expect(second).toEqual({ ...first, change: 'kept' });
    expect(await adbRules()).toEqual([expected]);
  });

  it('is checked by run-hosting, which accepts only the rule android-setup creates', async () => {
    const check = () =>
      queryAdbFirewallRule(exec, {
        ruleName: RULE_NAME,
        adapterAlias: 'vEthernet (susentorno-test-internal)',
        hostIp,
        nodePath: getDedicatedNodePath(homedir()),
      });
    expect(await check()).toBe('missing');
    await assignAndroidDevice(deps(), ISOLATION_NAME, EMULATOR);
    expect(await check()).toBe('scoped');

    for (const change of [
      '-LocalAddress Any',
      '-InterfaceAlias Any',
      '-Program Any',
      '-LocalPort 15022,15023',
    ]) {
      await exec.run(`Set-NetFirewallRule -DisplayName '${RULE_NAME}' ${change}`);
      expect(await check(), change).toBe('wrongly scoped');
      await assignAndroidDevice(deps(), ISOLATION_NAME, EMULATOR);
    }
    expect(await check()).toBe('scoped');

    // Scoped to an address no guest uses, so it opens nothing while the test runs.
    await exec.run(
      `New-NetFirewallRule -DisplayName '${RULE_NAME}' -Direction Inbound -Protocol TCP ` +
        `-LocalPort 15022 -LocalAddress 192.0.2.1 -Action Allow`,
    );
    expect(await check(), 'a second rule with the name').toBe('wrongly scoped');
  });

  it('is removed by delete-host-network', async () => {
    await assignAndroidDevice(deps(), ISOLATION_NAME, EMULATOR);
    expect(await adbRules()).toHaveLength(1);
    await deleteTestNetwork();
    expect(await adbRules()).toEqual([]);
  });

  it('is removed by --clear, which reports whether the endpoint is still listening', async () => {
    await assignAndroidDevice(deps(), ISOLATION_NAME, EMULATOR);
    const listener = createServer();
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(15022, hostIp, resolve);
    });
    try {
      expect(await clearAndroidSetup(deps(), ISOLATION_NAME)).toMatchObject({
        assignmentRemoved: true,
        ruleError: undefined,
        endpoint: 'listening',
      });
    } finally {
      await new Promise((resolve) => listener.close(resolve));
    }
    expect(await adbRules()).toEqual([]);
    expect(readAndroidAssignment(envPaths(cwd), ISOLATION_NAME)).toBeNull();

    expect(await clearAndroidSetup(deps(), ISOLATION_NAME)).toMatchObject({
      assignmentRemoved: false,
      ruleError: undefined,
      endpoint: 'down',
    });
  });
});
