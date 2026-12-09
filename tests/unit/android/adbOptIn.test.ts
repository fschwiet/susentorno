import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { confirmAdbOptIn } from '../../../src/android/adbOptIn';
import type { DockerCli, DockerResult } from '../../../src/android/dockerCli';
import { createUsbipd } from '../../../src/android/usbipd';
import { fakeUsbipd, installerRow, narrowRow, WSL } from './fakeUsbipd';
import { androidAssignmentFile, saveAndroidAssignment } from '../../../src/android/assignment';
import { PromptEndedError } from '../../../src/cliPrompt';
import { envPaths } from '../../../src/envPaths';

const EMULATOR = { kind: 'emulator', host: '127.0.0.1', port: 5555 } as const;
const SCOPED_RULE = {
  enabled: 'True',
  direction: 'Inbound',
  action: 'Allow',
  protocol: 'TCP',
  localPort: '15022',
  interfaceAlias: 'vEthernet (susentorno-test-internal)',
  localAddress: '192.168.67.1',
  program: 'C:\\Users\\me\\.susentorno-host\\node-copy-with-custom-firewall-rules.exe',
};

let cwd: string;
let rules: object[];
let questions: string[];
let imageProblem: DockerResult | undefined;

/** Docker, which has the ADB image unless the test says otherwise. */
const docker: DockerCli = async () => imageProblem ?? { exitCode: 0, stdout: '', stderr: '' };

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'susentorno-adb-opt-in-'));
  mkdirSync(envPaths(cwd).root);
  saveAndroidAssignment(envPaths(cwd), 'test', EMULATOR);
  rules = [SCOPED_RULE];
  questions = [];
  imageProblem = undefined;
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

/** `answer` undefined means there is no terminal to ask at. */
const optIn = (answer?: string | Error, phoneOffline = false) =>
  confirmAdbOptIn(
    {
      paths: envPaths(cwd),
      isolationName: 'test',
      network: { adapterAlias: 'vEthernet (susentorno-test-internal)', address: '192.168.67.1' },
      homedir: 'C:\\Users\\me',
      phoneOffline,
    },
    {
      exec: { run: async () => ({ exitCode: 0, stdout: JSON.stringify(rules) }) },
      docker,
      ask:
        answer === undefined
          ? undefined
          : async (question) => {
              questions.push(question);
              if (answer instanceof Error) throw answer;
              return answer;
            },
    },
  );

describe('opting in to ADB', () => {
  it.each(['y', 'Y', 'yes', 'YES'])('accepts %j as the offline confirmation', async (answer) => {
    const { assignment } = await optIn(answer);
    expect(assignment.device).toEqual(EMULATOR);
    expect(questions).toEqual([expect.stringContaining('emulator at 127.0.0.1:5555')]);
  });

  it('takes the flag instead, and then asks nothing', async () => {
    await optIn('n', true);
    await optIn(undefined, true);
    expect(questions).toEqual([]);
  });

  it.each(['', 'n', 'maybe', new PromptEndedError('cancelled', 'q')])(
    'refuses when the answer is %j',
    async (answer) => {
      await expect(optIn(answer)).rejects.toThrow(/not confirmed.*offline/i);
    },
  );

  it('refuses without a terminal or the flag', async () => {
    await expect(optIn()).rejects.toThrow('--android-phone-offline');
  });
});

// Each names its fix before the operator is asked anything.
describe('configuration that refuses the opt-in', () => {
  afterEach(() => expect(questions).toEqual([]));
  const setup = "'susentorno android-setup --isolation-name test'";

  it('a missing assignment', async () => {
    rmSync(androidAssignmentFile(envPaths(cwd), 'test'));
    await expect(optIn('y')).rejects.toThrow(setup);
  });

  it('a damaged assignment', async () => {
    writeFileSync(androidAssignmentFile(envPaths(cwd), 'test'), '{}');
    await expect(optIn('y')).rejects.toThrow('android-setup --clear --isolation-name test');
  });

  it('a missing firewall rule', async () => {
    rules = [];
    const refusal = expect(optIn('y')).rejects;
    await refusal.toThrow(/is missing/);
    await expect(optIn('y')).rejects.toThrow(setup);
  });

  it.each(Object.keys(SCOPED_RULE))('a firewall rule with another %s', async (field) => {
    rules = [{ ...SCOPED_RULE, [field]: 'Any' }];
    await expect(optIn('y')).rejects.toThrow(/is not limited to/);
    rules = [SCOPED_RULE, { ...SCOPED_RULE, [field]: 'Any' }];
    await expect(optIn('y')).rejects.toThrow(setup);
  });
});

describe('the ADB image', () => {
  afterEach(() => expect(questions).toEqual([]));

  it('is required before anything is asked, and the refusal names the exact command', async () => {
    imageProblem = { exitCode: 1, stdout: '', stderr: 'Error: No such image: susentorno-adb:1' };
    await expect(optIn('y')).rejects.toThrow(
      /ADB image.*not built.*Run 'susentorno android-setup --isolation-name test'/s,
    );
  });

  it('is not guessed at when Docker cannot say', async () => {
    imageProblem = { exitCode: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' };
    await expect(optIn('y')).rejects.toThrow(/Docker.*Cannot connect to the Docker daemon/s);
  });

  it('is named without a flag for the unnamed isolation', async () => {
    imageProblem = { exitCode: 1, stdout: '', stderr: 'No such image' };
    saveAndroidAssignment(envPaths(cwd), undefined, EMULATOR);
    const attempt = confirmAdbOptIn(
      {
        paths: envPaths(cwd),
        isolationName: undefined,
        network: { adapterAlias: 'vEthernet (susentorno-internal)', address: '192.168.67.1' },
        homedir: 'C:\\Users\\me',
        phoneOffline: true,
      },
      {
        exec: {
          run: async () => ({
            exitCode: 0,
            stdout: JSON.stringify([
              { ...SCOPED_RULE, interfaceAlias: 'vEthernet (susentorno-internal)' },
            ]),
          }),
        },
        docker,
        ask: undefined,
      },
    );
    await expect(attempt).rejects.toThrow(/Run 'susentorno android-setup'/);
  });
});

it('refuses when the firewall cannot be read', async () => {
  for (const result of [
    { exitCode: 1, stdout: 'ERROR: no CIM' },
    { exitCode: 0, stdout: '' },
  ]) {
    const attempt = confirmAdbOptIn(
      {
        paths: envPaths(cwd),
        isolationName: 'test',
        network: { adapterAlias: 'a', address: '192.168.67.1' },
        homedir: 'C:\\Users\\me',
        phoneOffline: true,
      },
      { exec: { run: async () => result }, docker, ask: undefined },
    );
    await expect(attempt).rejects.toThrow(/could not be checked/);
  }
});

describe('a USB assignment', () => {
  const PHONE = { kind: 'usb', serial: 'ABC123' } as const;
  const setup = "'susentorno android-setup --isolation-name test'";
  let host: ReturnType<typeof fakeUsbipd>;
  let usbRows: Record<string, string>[];

  beforeEach(() => {
    saveAndroidAssignment(envPaths(cwd), 'test', PHONE);
    host = fakeUsbipd([]);
    usbRows = [narrowRow];
  });

  const optInUsb = (phoneOffline = true) =>
    confirmAdbOptIn(
      {
        paths: envPaths(cwd),
        isolationName: 'test',
        network: { adapterAlias: 'vEthernet (susentorno-test-internal)', address: '192.168.67.1' },
        homedir: 'C:\\Users\\me',
        phoneOffline,
      },
      {
        // The ADB rule query and the USB/IP rule query are told apart by their policy store.
        exec: {
          run: async (command) => ({
            exitCode: 0,
            stdout: JSON.stringify(command.includes('-PolicyStore ActiveStore') ? usbRows : rules),
          }),
        },
        ask: undefined,
        docker,
        usb: createUsbipd((args) => host.run(args)),
        interfaces: {
          [WSL.adapterAlias]: [{ family: 'IPv4', address: WSL.address, netmask: '255.255.240.0' }],
        } as never,
      },
    );

  it('is served when usbipd-win is installed and its rule is limited to the WSL path', async () => {
    const { assignment, transport } = await optInUsb();
    expect(assignment.device).toEqual(PHONE);
    expect(typeof transport.acquire).toBe('function');
    // Reading is all it does: nothing is attached, bound or changed before hosting serves.
    expect(
      host.calls.filter((call) => ['attach', 'bind', 'detach', 'unbind'].includes(call[0])),
    ).toEqual([]);
  });

  it('refuses when usbipd-win is missing, naming the fix', async () => {
    host.missing = true;
    await expect(optInUsb()).rejects.toThrow(/usbipd-win is not installed.*winget/s);
  });

  it.each([
    ['too wide', () => (usbRows = [installerRow]), /admit TCP 3240 beyond the WSL network/],
    ['missing', () => (usbRows = []), /no enabled inbound firewall rule/],
    [
      'in the old, interface-limited form',
      () =>
        (usbRows = [
          { ...installerRow, interfaceAlias: WSL.adapterAlias, localAddress: WSL.address },
        ]),
      /no longer match the current WSL network/,
    ],
    [
      'for another WSL address',
      () => (usbRows = [{ ...narrowRow, localAddress: '172.30.224.1' }]),
      /no longer match the current WSL network/,
    ],
  ])(
    'refuses when the USB/IP firewall rule is %s, and says to rerun android-setup',
    async (_name, arrange, detail) => {
      arrange();
      const refusal = expect(optInUsb()).rejects;
      await refusal.toThrow(detail);
      await expect(optInUsb()).rejects.toThrow(setup);
    },
  );

  it('says it needs an elevated terminal when the firewall rules cannot be read, not that they are too wide', async () => {
    const attempt = confirmAdbOptIn(
      {
        paths: envPaths(cwd),
        isolationName: 'test',
        network: { adapterAlias: 'vEthernet (susentorno-test-internal)', address: '192.168.67.1' },
        homedir: 'C:\\Users\\me',
        phoneOffline: true,
      },
      {
        exec: {
          run: async (command) =>
            command.includes('-PolicyStore ActiveStore')
              ? { exitCode: 1, stdout: 'ERROR: Access is denied.' }
              : { exitCode: 0, stdout: JSON.stringify(rules) },
        },
        ask: undefined,
        docker,
        usb: createUsbipd((args) => host.run(args)),
        interfaces: {
          [WSL.adapterAlias]: [{ family: 'IPv4', address: WSL.address, netmask: '255.255.240.0' }],
        } as never,
      },
    );
    await expect(attempt).rejects.toThrow(/access was denied.*elevated/s);
    await expect(attempt).rejects.not.toThrow(/not confirmed to be limited|android-setup/);
  });

  it('refuses when the WSL network cannot be found', async () => {
    const attempt = confirmAdbOptIn(
      {
        paths: envPaths(cwd),
        isolationName: 'test',
        network: { adapterAlias: 'vEthernet (susentorno-test-internal)', address: '192.168.67.1' },
        homedir: 'C:\\Users\\me',
        phoneOffline: true,
      },
      {
        exec: { run: async () => ({ exitCode: 0, stdout: JSON.stringify(rules) }) },
        ask: undefined,
        docker,
        usb: createUsbipd((args) => host.run(args)),
        interfaces: {},
      },
    );
    await expect(attempt).rejects.toThrow(/WSL network adapter/);
  });

  it('asks nothing about USB for an emulator', async () => {
    saveAndroidAssignment(envPaths(cwd), 'test', EMULATOR);
    host.missing = true;
    usbRows = [];
    await expect(optInUsb()).resolves.toBeDefined();
    expect(host.calls).toEqual([]);
  });
});
