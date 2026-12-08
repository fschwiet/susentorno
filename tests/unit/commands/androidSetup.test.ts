import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir, type NetworkInterfaceInfo } from 'node:os';
import { join } from 'node:path';
import { AdbToolsError } from '../../../src/android/adbToolsError';
import { envPaths } from '../../../src/envPaths';
import { readAndroidAssignment } from '../../../src/android/assignment';
import {
  executeAndroidSetup,
  type AndroidSetupCommandOptions,
} from '../../../src/commands/androidSetup';

const HOST_IP = '192.168.67.1';
const RULE = 'susentorno-test ADB SSH (VM inbound)';
const EMULATOR = { kind: 'emulator', host: '127.0.0.1', port: 5555 } as const;

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'susentorno-android-setup-'));
  mkdirSync(envPaths(cwd).root);
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

/** A host whose firewall rules and listeners are plain state. */
function fakeHost() {
  const host = {
    elevated: true,
    hasNetwork: true,
    rules: [] as string[],
    ruleRemovalFails: false,
    ruleCreationFails: false,
    /** What the listener query answers: a count, or undefined when the query itself fails. */
    listeners: 0 as number | undefined,
    toolsFail: false,
    changes: 0,
    out: [] as string[],
    err: [] as string[],
    async run(options: AndroidSetupCommandOptions): Promise<number> {
      host.out = [];
      host.err = [];
      return executeAndroidSetup(
        { isolationName: 'test', ...options },
        {
          exec: { run: async (command) => respond(command) },
          usbipdRun: async () => ({ exitCode: null, stdout: '', stderr: '', missing: true }),
          cwd,
          prepareTools: async ({ notify }) => {
            if (host.toolsFail) throw new AdbToolsError('Docker is not available. Start it.');
            notify('license notice');
          },
          homedir: 'C:\\Users\\me',
          interfaces: (host.hasNetwork
            ? {
                'vEthernet (susentorno-test-internal)': [
                  { address: HOST_IP, netmask: '255.255.255.0', family: 'IPv4', internal: false },
                ],
              }
            : {}) as NodeJS.Dict<NetworkInterfaceInfo[]>,
          out: (line) => host.out.push(line),
          err: (line) => host.err.push(line),
        },
      );
    },
    assignment: () => readAndroidAssignment(envPaths(cwd), 'test'),
  };
  function respond(command: string) {
    const ok = (stdout = '') => ({ exitCode: 0, stdout });
    if (command.includes('WindowsPrincipal')) return ok(host.elevated ? 'True' : 'False');
    if (command.includes('Remove-NetFirewallRule')) {
      host.changes++;
      if (host.ruleRemovalFails) return ok('0,1');
      const before = host.rules.length;
      host.rules = host.rules.filter((name) => !command.includes(`'${name}'`));
      return ok(`${before - host.rules.length},0`);
    }
    if (command.includes('New-NetFirewallRule')) {
      host.changes++;
      if (host.ruleCreationFails) return { exitCode: 1, stdout: 'ERROR: firewall said no' };
      host.rules.push(/-DisplayName '([^']+)'/.exec(command)![1]);
      return ok();
    }
    if (command.includes('Get-NetTCPConnection')) {
      return host.listeners === undefined
        ? { exitCode: 1, stdout: 'ERROR: no CIM' }
        : ok(String(host.listeners));
    }
    throw new Error(`unexpected command: ${command}`);
  }
  return host;
}

describe('android-setup --emulator-endpoint', () => {
  it('saves the assignment, opens the rule, and prints no private key', async () => {
    const host = fakeHost();
    expect(await host.run({ emulatorEndpoint: EMULATOR })).toBe(0);
    expect(host.assignment()?.device).toEqual(EMULATOR);
    expect(host.rules).toEqual([RULE]);
    const output = host.out.join('\n');
    expect(output).toContain('emulator at 127.0.0.1:5555');
    expect(output).toContain(`${HOST_IP}:15022`);
    expect(output).not.toContain('PRIVATE KEY');
    expect(host.err).toEqual([]);
  });

  it('keeps the keys and restores a missing rule when rerun for the same device', async () => {
    const host = fakeHost();
    await host.run({ emulatorEndpoint: EMULATOR });
    const before = host.assignment();
    host.rules = [];
    expect(await host.run({ emulatorEndpoint: EMULATOR })).toBe(0);
    expect(host.assignment()).toEqual(before);
    expect(host.rules).toEqual([RULE]);
    expect(host.out.join('\n')).toContain('kept its keys');
  });

  it('says guests must be provisioned again when a different device replaces the keys', async () => {
    const host = fakeHost();
    await host.run({ emulatorEndpoint: EMULATOR });
    const before = host.assignment()!;
    expect(await host.run({ emulatorEndpoint: { ...EMULATOR, port: 5557 } })).toBe(0);
    expect(host.assignment()!.forwardingKey).not.toEqual(before.forwardingKey);
    expect(host.out.join('\n')).toContain('provision guests again');
    expect(host.rules).toEqual([RULE]);
  });

  it('reports a firewall failure and is repaired by a rerun', async () => {
    const host = fakeHost();
    host.ruleCreationFails = true;
    expect(await host.run({ emulatorEndpoint: EMULATOR })).toBe(1);
    expect(host.err.join('\n')).toContain('firewall said no');
    const saved = host.assignment();
    host.ruleCreationFails = false;
    expect(await host.run({ emulatorEndpoint: EMULATOR })).toBe(0);
    expect(host.assignment()).toEqual(saved);
    expect(host.rules).toEqual([RULE]);
  });

  it('does not add a second rule when the old one cannot be removed', async () => {
    const host = fakeHost();
    await host.run({ emulatorEndpoint: EMULATOR });
    host.ruleRemovalFails = true;
    expect(await host.run({ emulatorEndpoint: EMULATOR })).toBe(1);
    expect(host.rules).toEqual([RULE]);
  });
});

describe('android-setup when the ADB tools cannot be prepared', () => {
  it('names the fix and saves nothing', async () => {
    const host = fakeHost();
    host.toolsFail = true;
    expect(await host.run({ emulatorEndpoint: EMULATOR })).toBe(1);
    expect(host.err).toEqual(['android-setup: Docker is not available. Start it.']);
    expect(host.changes).toBe(0);
    expect(existsSync(envPaths(cwd).androidDir)).toBe(false);
  });

  it('leaves an earlier assignment and its rule working, even for a different device', async () => {
    const host = fakeHost();
    await host.run({ emulatorEndpoint: EMULATOR });
    expect(host.out[0]).toBe('android-setup: license notice');
    const before = host.assignment();
    host.toolsFail = true;
    expect(await host.run({ emulatorEndpoint: { ...EMULATOR, port: 5557 } })).toBe(1);
    expect(host.assignment()).toEqual(before);
    expect(host.rules).toEqual([RULE]);
  });

  it('can still clear, which needs none of them', async () => {
    const host = fakeHost();
    await host.run({ emulatorEndpoint: EMULATOR });
    host.toolsFail = true;
    expect(await host.run({ clear: true })).toBe(0);
    expect(host.assignment()).toBeNull();
  });
});

describe('android-setup refusals change nothing', () => {
  it.each<[string, (host: ReturnType<typeof fakeHost>) => void, string[]]>([
    ['elevation', (host) => void (host.elevated = false), ['elevated (Administrator)']],
    [
      'environment',
      () => rmSync(envPaths(cwd).root, { recursive: true }),
      ['no .susentorno in', "run 'susentorno init' first"],
    ],
    [
      'host network',
      (host) => void (host.hasNetwork = false),
      [
        'vEthernet (susentorno-test-internal)',
        "Run 'susentorno create-host-network --isolation-name test' first.",
      ],
    ],
  ])('names missing %s and its fix', async (_name, remove, expected) => {
    const host = fakeHost();
    remove(host);
    expect(await host.run({ emulatorEndpoint: EMULATOR })).toBe(1);
    for (const text of expected) expect(host.err.join('\n')).toContain(text);
    expect(host.changes).toBe(0);
    expect(existsSync(envPaths(cwd).androidDir)).toBe(false);
  });

  it('needs usbipd-win to assign a USB phone, and says so before changing anything', async () => {
    const host = fakeHost();
    expect(await host.run({})).toBe(1);
    expect(host.err.join('\n')).toContain('usbipd-win is not installed');
    expect(host.changes).toBe(0);
  });

  it.each([{ emulatorEndpoint: EMULATOR }, { clear: true }])(
    'reports an invalid isolation name as a message: %j',
    async (options) => {
      const host = fakeHost();
      expect(await host.run({ ...options, isolationName: '../x' })).toBe(1);
      expect(host.err.join('\n')).toContain('only letters, digits, and hyphens');
      expect(host.changes).toBe(0);
    },
  );
});

describe('android-setup --clear', () => {
  it('removes the assignment, its keys, and the rule', async () => {
    const host = fakeHost();
    await host.run({ emulatorEndpoint: EMULATOR });
    expect(await host.run({ clear: true })).toBe(0);
    expect(host.assignment()).toBeNull();
    expect(host.rules).toEqual([]);
    expect(host.out.join('\n')).toContain('cleared the assignment');
    expect(host.err).toEqual([]);
  });

  it('succeeds when there is nothing to clear', async () => {
    const host = fakeHost();
    expect(await host.run({ clear: true })).toBe(0);
    expect(host.out.join('\n')).toContain('no assignment was saved');
  });

  it('works after the host network is gone', async () => {
    const host = fakeHost();
    await host.run({ emulatorEndpoint: EMULATOR });
    host.hasNetwork = false;
    expect(await host.run({ clear: true })).toBe(0);
    expect(host.assignment()).toBeNull();
    expect(host.rules).toEqual([]);
  });

  it.each([
    [1, 'is still listening'],
    [undefined, 'could not confirm'],
  ])('warns to keep the phone unplugged with %s listeners', async (listeners, expected) => {
    const host = fakeHost();
    await host.run({ emulatorEndpoint: EMULATOR });
    host.listeners = listeners;
    expect(await host.run({ clear: true })).toBe(0);
    expect(host.assignment()).toBeNull();
    expect(host.err.join('\n')).toContain(expected);
    expect(host.err.join('\n')).toContain('Keep the phone unplugged until it is down');
  });

  it('still removes the keys, and fails, when the rule cannot be removed', async () => {
    const host = fakeHost();
    await host.run({ emulatorEndpoint: EMULATOR });
    host.ruleRemovalFails = true;
    expect(await host.run({ clear: true })).toBe(1);
    expect(host.assignment()).toBeNull();
    expect(host.err.join('\n')).toContain(RULE);
  });

  it('needs elevation', async () => {
    const host = fakeHost();
    await host.run({ emulatorEndpoint: EMULATOR });
    host.elevated = false;
    expect(await host.run({ clear: true })).toBe(1);
    expect(host.assignment()).not.toBeNull();
    expect(host.rules).toEqual([RULE]);
  });
});
