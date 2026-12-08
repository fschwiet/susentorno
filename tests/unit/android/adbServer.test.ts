import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startAdbServer } from '../../../src/android/adbServer';
import { androidAssignmentFile, saveAndroidAssignment } from '../../../src/android/assignment';
import { DeviceUnavailableError } from '../../../src/android/deviceTransport';
import type { DockerResult } from '../../../src/android/dockerCli';
import { envPaths, type EnvPaths } from '../../../src/envPaths';

const ok: DockerResult = { exitCode: 0, stdout: '', stderr: '' };
const failed = (stderr: string): DockerResult => ({ exitCode: 1, stdout: '', stderr });

let paths: EnvPaths;
let released: number;
let loseDevice: (reason: string) => void;
let answers: Record<string, () => DockerResult>;

beforeEach(() => {
  paths = envPaths(mkdtempSync(join(tmpdir(), 'susentorno-adb-server-')));
  mkdirSync(paths.root);
  released = 0;
  answers = {};
});
afterEach(() => rmSync(dirname(paths.root), { recursive: true, force: true }));

/** Only the failures before the server answers; the rest needs a real container. */
async function startFailure(): Promise<Error> {
  const device = { kind: 'usb', serial: 'SERIAL1' } as const;
  const { assignment } = saveAndroidAssignment(paths, 'test', device);
  const lost = new Promise<string>((resolve) => (loseDevice = resolve));
  const acquire = async () => ({
    lost,
    connect() {},
    async release() {
      released++;
      // As a real transport does: letting go also ends the connection.
      loseDevice('let go');
    },
  });
  return startAdbServer(
    { paths, isolationName: 'test', assignment, transport: { acquire } },
    async (args) => answers[args[0]]?.() ?? ok,
  ).then(
    () => expect.unreachable('it started'),
    (error: Error) => error,
  );
}

describe('an ADB server that does not start', () => {
  it('names the container when Docker refuses it, and lets go of the device', async () => {
    answers.run = () => failed('invalid mount');
    const error = await startFailure();
    expect(error.message).toBe('could not start the ADB container: invalid mount');
    expect(error).not.toBeInstanceOf(DeviceUnavailableError);
    expect(released).toBe(1);
  });

  it('blames a device that went away meanwhile, not the container', async () => {
    answers.run = () => {
      loseDevice('it was unplugged');
      return failed('no such device');
    };
    const error = await startFailure();
    expect(error).toBeInstanceOf(DeviceUnavailableError);
    expect(error.message).toBe('it was unplugged');
  });

  it('never passes for a missing device when its container may remain', async () => {
    answers.run = () => {
      loseDevice('it was unplugged');
      return failed('no such device');
    };
    answers.rm = () => failed('the daemon is not running');
    const error = await startFailure();
    expect(error).not.toBeInstanceOf(DeviceUnavailableError);
    expect(error.message).toMatch(/could not remove the ADB container .*the daemon is not running/);
  });

  it('names the image when it is missing, and the key files when they cannot be written', async () => {
    answers.image = () => failed('No such image');
    expect((await startFailure()).message).toContain('the ADB image');
    expect(released).toBe(0);

    answers = {};
    writeFileSync(join(dirname(androidAssignmentFile(paths, 'test')), 'adb-key'), 'in the way');
    expect((await startFailure()).message).toContain('could not write the ADB key files');
    expect(released).toBe(1);
  });
});
