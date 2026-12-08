import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { confirmAdbOptIn } from '../../../src/android/adbOptIn';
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

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'susentorno-adb-opt-in-'));
  mkdirSync(envPaths(cwd).root);
  saveAndroidAssignment(envPaths(cwd), 'test', EMULATOR);
  rules = [SCOPED_RULE];
  questions = [];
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

  it('a USB assignment, until hosting can attach one', async () => {
    saveAndroidAssignment(envPaths(cwd), 'test', { kind: 'usb', serial: 'ABC123' });
    await expect(optIn('y')).rejects.toThrow('USB phone ABC123 cannot be served yet');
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
      { exec: { run: async () => result }, ask: undefined },
    );
    await expect(attempt).rejects.toThrow(/could not be checked/);
  }
});
