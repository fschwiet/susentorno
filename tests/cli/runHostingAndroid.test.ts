import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execa } from 'execa';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { clearAndroidAssignment, saveAndroidAssignment } from '../../src/android/assignment';
import { envPaths } from '../../src/envPaths';
import { createRealPowerShellExec } from '../../src/guestSetup/powerShellExec';
import { checkElevated } from '../checkElevated';

const cliPath = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const credentialsFixture = fileURLToPath(new URL('../fixtures/credentials.json', import.meta.url));
const authFixture = fileURLToPath(new URL('../fixtures/auth.json', import.meta.url));

const ISOLATION_NAME = 'cli-android-test';
const ADAPTER = `vEthernet (susentorno-${ISOLATION_NAME}-internal)`;
const RULE_NAME = `susentorno-${ISOLATION_NAME} ADB SSH (VM inbound)`;
const EMULATOR = { kind: 'emulator', host: '127.0.0.1', port: 5555 } as const;
const exec = createRealPowerShellExec();
const removeRule = () =>
  exec.run(`Remove-NetFirewallRule -DisplayName '${RULE_NAME}' -ErrorAction SilentlyContinue`);

let dir: string;
let cwd: string;
let fakeAdapter: string;

beforeAll(async () => {
  await checkElevated();
  dir = mkdtempSync(join(tmpdir(), 'susentorno-run-hosting-android-'));
  cwd = join(dir, 'environment');
  mkdirSync(cwd);
  await execa(
    'node',
    [cliPath, 'init', '--credentials', credentialsFixture, '--codex-credentials', authFixture],
    { cwd },
  );
  await execa('node', [cliPath, 'generate-ca'], { cwd });
  // Every refusal here comes before anything binds, so the adapter only has to be listed.
  // This tier cannot create a real one. The address is reserved for documentation.
  fakeAdapter = join(dir, 'fakeAdapter.mjs');
  writeFileSync(
    fakeAdapter,
    `import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
os.networkInterfaces = () => ({
  ${JSON.stringify(ADAPTER)}: [
    { address: '192.0.2.1', netmask: '255.255.255.0', family: 'IPv4', internal: false },
  ],
});
syncBuiltinESMExports();
`,
  );
  await removeRule();
}, 60_000);

afterAll(async () => {
  await removeRule();
  rmSync(dir, { recursive: true, force: true });
});

const runHosting = (...args: string[]) =>
  execa('node', [cliPath, 'run-hosting', '--no-refresh', ...args], {
    cwd,
    reject: false,
    stdin: 'ignore',
    timeout: 50_000,
    env: { NODE_OPTIONS: `--import ${pathToFileURL(fakeAdapter).href}` },
  });
const runAndroid = (...args: string[]) =>
  runHosting('--isolation-name', ISOLATION_NAME, '--android', ...args);

describe('susentorno run-hosting --android', () => {
  it('documents both options and that ADB is off by default', async () => {
    const { stdout } = await runHosting('--help');
    const help = stdout.replace(/\s+/g, ' ');
    expect(help).toContain('--android ');
    expect(help).toContain('--android-phone-offline');
    expect(help).toContain('off unless --android is given');
  });

  it('refuses --no-forward', async () => {
    const { exitCode, stderr } = await runHosting('--no-forward', '--android');
    expect(exitCode).toBe(1);
    expect(stderr).toContain('--android cannot be combined with --no-forward');
  }, 60_000);

  it('refuses the offline confirmation without --android', async () => {
    const { exitCode, stderr } = await runHosting('--no-forward', '--android-phone-offline');
    expect(exitCode).toBe(1);
    expect(stderr).toContain('Add --android');
  }, 60_000);

  it('refuses a missing assignment and names the setup command', async () => {
    clearAndroidAssignment(envPaths(cwd), ISOLATION_NAME);
    const { exitCode, stdout, stderr } = await runAndroid('--android-phone-offline');
    expect(exitCode).toBe(1);
    expect(stderr).toContain('needs an assigned device');
    expect(stderr).toContain(`'susentorno android-setup --isolation-name ${ISOLATION_NAME}'`);
    expect(stdout).not.toContain('listening');
  }, 60_000);

  describe('with an assignment', () => {
    beforeAll(() => void saveAndroidAssignment(envPaths(cwd), ISOLATION_NAME, EMULATOR));

    it('refuses to start without a terminal or the offline confirmation', async () => {
      const { exitCode, stdout, stderr } = await runAndroid();
      expect(exitCode).toBe(1);
      expect(stderr).toContain('pass --android-phone-offline');
      expect(stdout).not.toContain('listening');
    }, 60_000);

    it('refuses a missing firewall rule, then a wrongly scoped one', async () => {
      const missing = await runAndroid('--android-phone-offline');
      expect(missing.exitCode).toBe(1);
      expect(missing.stderr).toContain(`the firewall rule '${RULE_NAME}' is missing`);
      expect(missing.stderr).toContain('Rerun ');

      // Right port and address, but for any program on any interface.
      const created = await exec.run(
        `New-NetFirewallRule -DisplayName '${RULE_NAME}' -Direction Inbound -Protocol TCP ` +
          `-LocalPort 15022 -LocalAddress 192.0.2.1 -Action Allow`,
      );
      expect(created.exitCode).toBe(0);
      const wrong = await runAndroid('--android-phone-offline');
      expect(wrong.exitCode).toBe(1);
      expect(wrong.stderr).toContain('is not limited to guests');
      expect(wrong.stderr).toContain(
        `'susentorno android-setup --isolation-name ${ISOLATION_NAME}'`,
      );
      expect(`${missing.stdout}${wrong.stdout}`).not.toContain('listening');
    }, 120_000);
  });
});
