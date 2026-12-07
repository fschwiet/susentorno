import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, type NetworkInterfaceInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AdbServiceState } from '../../../src/android/adbEndpoint';
import { AdbToolsError } from '../../../src/android/adbToolsError';
import { androidAssignmentFile, saveAndroidAssignment } from '../../../src/android/assignment';
import {
  executeAndroidSetupGuest,
  type AndroidSetupGuestOptions,
} from '../../../src/commands/androidSetupGuest';
import { envPaths } from '../../../src/envPaths';
import type { PowerShellExec } from '../../../src/guestSetup/powerShellExec';
import type { WindowsGuestResult } from '../../../src/guestSetup/windows/guestExecutor';
import {
  authRejection,
  fakeExecutors,
  fakeHyperV,
  guestOk,
  scriptedPrompts,
  type EventLog,
  type GuestBehavior,
} from '../guestSetup/windows/flowFakes';

const HOST_IP = '192.168.67.1';
const SWITCH = 'susentorno-test-internal';
const GUEST_PASSWORD = 'guest-password-1';
const EMULATOR = { kind: 'emulator', host: '127.0.0.1', port: 5555 } as const;

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'susentorno-android-setup-guest-'));
  mkdirSync(envPaths(cwd).root);
  saveAndroidAssignment(envPaths(cwd), 'test', EMULATOR);
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

const oneTime = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({
  format: 'jwk',
});

/** A guest with nothing installed, where every operation succeeds. */
const acceptingGuest =
  (openSsh = true): GuestBehavior =>
  (script) => {
    if (!script.startsWith('# susentorno adb:')) return guestOk('ready');
    return guestOk(
      JSON.stringify({
        Outcome: 'ok',
        OpenSsh: openSsh,
        Folder: 'C:\\Users\\dev\\AppData\\Local\\susentorno-adb',
        Files: [],
        Modulus: Buffer.from(oneTime.n!, 'base64url').toString('base64'),
        Exponent: Buffer.from(oneTime.e!, 'base64url').toString('base64'),
      }),
    );
  };

function setup(
  vm: Parameters<typeof fakeHyperV>[0] = {},
  answers: Parameters<typeof scriptedPrompts>[0] = { 'Guest password': [GUEST_PASSWORD] },
) {
  const events: EventLog = [];
  const hyperV = fakeHyperV({ vmState: 'Running', switchName: SWITCH, ...vm }, { events });
  const exec: PowerShellExec = {
    run: async (command, options) =>
      command.includes('WindowsPrincipal')
        ? { exitCode: 0, stdout: host.elevated ? 'True' : 'False' }
        : hyperV.exec.run(command, options),
  };
  const { prompts, asked } = scriptedPrompts(answers, events);
  const host = {
    elevated: true,
    service: 'serving' as AdbServiceState | Promise<AdbServiceState>,
    clientFailure: undefined as Error | undefined,
    behavior: acceptingGuest(),
    hyperV,
    asked,
    executors: fakeExecutors((script, credential): WindowsGuestResult | Error =>
      host.behavior(script, credential),
    ),
    interrupts: new EventEmitter(),
    out: [] as string[],
    err: [] as string[],
    run: (options: AndroidSetupGuestOptions = {}): Promise<number> =>
      executeAndroidSetupGuest(
        { vmName: 'win-dev', guestUsername: 'dev', isolationName: 'test', ...options },
        {
          exec,
          cwd,
          interfaces: {
            [`vEthernet (${SWITCH})`]: [
              { address: HOST_IP, netmask: '255.255.255.0', family: 'IPv4', internal: false },
            ],
          } as unknown as NodeJS.Dict<NetworkInterfaceInfo[]>,
          prompts,
          probeService: async () => host.service,
          loadClientFiles: async () => {
            if (host.clientFailure) throw host.clientFailure;
            return [{ name: 'adb.exe', data: Buffer.from('adb'), sha256: 'abc' }];
          },
          createExecutor: (executorOptions) => host.executors.create(executorOptions),
          out: (line) => host.out.push(line),
          err: (line) => host.err.push(line),
          interrupts: host.interrupts,
          exit: () => {},
        },
      ),
  };
  return host;
}

async function expectRefusal(
  host: ReturnType<typeof setup>,
  texts: string[],
  options?: AndroidSetupGuestOptions,
): Promise<void> {
  expect(await host.run(options)).toBe(1);
  for (const text of texts) expect(host.err.join('\n')).toContain(text);
  expect(host.asked.some(({ kind }) => kind === 'masked')).toBe(false);
  expect(host.executors.created).toEqual([]);
}

describe('android-setup-guest', () => {
  it('provisions the guest, names the launcher, and leaves the VM alone', async () => {
    const host = setup();
    expect(await host.run()).toBe(0);
    expect(host.out.join('\n')).toContain(
      'C:\\Users\\dev\\AppData\\Local\\susentorno-adb\\connect.cmd',
    );
    expect(host.err).toEqual([]);
    expect(host.asked).toEqual([{ kind: 'masked', question: 'Guest password' }]);
    const [executor] = host.executors.created;
    expect(executor.credential).toEqual({ username: 'dev', password: GUEST_PASSWORD });
    expect(executor.disposed).toBe(true);
    expect(host.hyperV.commands.filter((command) => !command.startsWith('Get-'))).toEqual([]);
  });

  it('prints neither the private keys nor the guest password', async () => {
    const host = setup();
    const { forwardingKey, sshHostKey } = saveAndroidAssignment(
      envPaths(cwd),
      'test',
      EMULATOR,
    ).assignment;
    await host.run();
    const output = [...host.out, ...host.err].join('\n');
    expect(output).not.toContain(GUEST_PASSWORD);
    for (const { privateKey } of [forwardingKey, sshHostKey]) {
      for (const line of privateKey.trim().split('\n')) expect(output).not.toContain(line);
    }
  });

  it('asks for the VM name and username when they are not given', async () => {
    const host = setup(
      {},
      {
        'Hyper-V VM name': ['win-dev'],
        'Guest username': ['dev'],
        'Guest password': [GUEST_PASSWORD],
      },
    );
    expect(await host.run({ vmName: undefined, guestUsername: undefined })).toBe(0);
  });

  it('asks for the username and password again when the guest rejects them', async () => {
    const host = setup(
      {},
      { 'Guest username': ['dev'], 'Guest password': ['wrong', GUEST_PASSWORD] },
    );
    const accepting = acceptingGuest();
    host.behavior = (script, credential) =>
      credential.password === 'wrong' ? authRejection() : accepting(script, credential);
    expect(await host.run()).toBe(0);
    expect(host.executors.created.map(({ disposed }) => disposed)).toEqual([true, true]);
  });

  it('reports a guest without the OpenSSH client', async () => {
    const host = setup();
    host.behavior = acceptingGuest(false);
    expect(await host.run()).toBe(1);
    expect(host.err.join('\n')).toContain('Add-WindowsCapability');
    expect(host.executors.created[0].disposed).toBe(true);
  });

  describe('refuses before the password prompt', () => {
    it('without elevation', async () => {
      const host = setup();
      host.elevated = false;
      await expectRefusal(host, ['elevated (Administrator)']);
    });

    it('without an environment', async () => {
      rmSync(envPaths(cwd).root, { recursive: true });
      await expectRefusal(setup(), ["run 'susentorno init' first"]);
    });

    it('without an assignment for this isolation name', async () => {
      rmSync(androidAssignmentFile(envPaths(cwd), 'test'));
      await expectRefusal(setup(), ["'susentorno android-setup --isolation-name test'"]);
    });

    it('with a damaged assignment', async () => {
      const file = androidAssignmentFile(envPaths(cwd), 'test');
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '{}');
      await expectRefusal(setup(), ['is damaged']);
    });

    it('without a host network', async () => {
      await expectRefusal(setup(), ['create-host-network --isolation-name other'], {
        isolationName: 'other',
      });
    });

    it.each([
      ['unreachable', 'is not answering'],
      ['other-keys', "does not use this environment's current keys"],
    ] as const)('when the ADB service is %s', async (service, text) => {
      const host = setup();
      host.service = service;
      await expectRefusal(host, [
        text,
        `${HOST_IP}:15022`,
        "'susentorno run-hosting --android --isolation-name test'",
      ]);
    });

    it('when the client files cannot be read', async () => {
      const host = setup();
      host.clientFailure = new AdbToolsError('could not download it');
      await expectRefusal(host, ['could not download it']);
    });

    it('for a VM that does not exist', async () => {
      await expectRefusal(setup(), ["no VM named exactly 'nope'"], { vmName: 'nope' });
    });

    it('for a VM that is not running', async () => {
      const host = setup({ vmState: 'Off' });
      await expectRefusal(host, ["in state 'Off'"]);
      expect(host.hyperV.state.vmState).toBe('Off');
    });

    it('for a VM with two adapters', async () => {
      await expectRefusal(setup({ adapters: 2 }), ['has 2 network adapters']);
    });

    it.each(['Default Switch', 'susentorno-internal'])('for a VM on %s', async (switchName) => {
      const host = setup({ switchName });
      await expectRefusal(host, [`on switch '${switchName}'`, `'${SWITCH}'`]);
      expect(host.hyperV.state.switchName).toBe(switchName);
    });

    it('for a VM that is not connected to a switch', async () => {
      await expectRefusal(setup({ switchName: null }), ['not connected to a switch']);
    });
  });

  describe('when cancelled', () => {
    it('exits 130 when input ends at the password prompt', async () => {
      const host = setup({}, {});
      expect(await host.run()).toBe(130);
      expect(host.executors.created).toEqual([]);
    });

    it('never reaches the password prompt after Ctrl+C during the host checks', async () => {
      const host = setup();
      host.service = new Promise(() => {});
      const running = host.run();
      await new Promise((resolve) => setImmediate(resolve));
      host.interrupts.emit('SIGINT');
      expect(await running).toBe(130);
      expect(host.asked).toEqual([]);
      expect(host.err.join('\n')).not.toContain('setup-guest-windows');
    });
  });
});
