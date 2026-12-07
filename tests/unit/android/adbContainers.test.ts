import { describe, expect, it } from 'vitest';
import {
  adbContainerLabels,
  removeLeftoverAdbContainers,
} from '../../../src/android/adbContainers';
import type { DockerResult } from '../../../src/android/dockerCli';
import { envPaths } from '../../../src/envPaths';

const HERE = envPaths('C:\\work\\here');
const ELSEWHERE = envPaths('C:\\work\\elsewhere');
const EMULATOR = { kind: 'emulator', host: '127.0.0.1', port: 5555 } as const;
const PHONE = { kind: 'usb', serial: 'SERIAL1' } as const;

const ok = (stdout = ''): DockerResult => ({ exitCode: 0, stdout, stderr: '' });
const failed = (stderr: string): DockerResult => ({ exitCode: 1, stdout: '', stderr });

/** Docker with these containers, by id. */
function fakeDocker(containers: Record<string, Record<string, string>>) {
  const left = new Map(Object.entries(containers));
  const fake = {
    left: () => [...left.keys()],
    /** Replaces the answer to one subcommand. */
    answers: {} as Record<string, (args: string[]) => DockerResult>,
    async docker(args: string[]): Promise<DockerResult> {
      const answer = fake.answers[args[0]];
      if (answer) return answer(args);
      if (args[0] === 'ps') {
        const label = args[args.indexOf('--filter') + 1].replace('label=', '');
        return ok([...left].flatMap(([id, labels]) => (label in labels ? [id] : [])).join('\n'));
      }
      if (args[0] === 'inspect') {
        const found = args.slice(1).filter((id) => left.has(id));
        const stdout = JSON.stringify(
          found.map((id) => ({ Id: id, Config: { Labels: left.get(id) } })),
        );
        return found.length === args.length - 1
          ? ok(stdout)
          : { exitCode: 1, stdout, stderr: 'Error: No such object: gone' };
      }
      const id = args.at(-1)!;
      return left.delete(id) ? ok(id) : failed(`Error: No such container: ${id}`);
    },
  };
  return fake;
}

describe('removing leftover ADB containers', () => {
  it('removes those of this environment and isolation name, whatever device they had', async () => {
    const { docker, left } = fakeDocker({
      emulator: adbContainerLabels(HERE, 'test', EMULATOR),
      phone: adbContainerLabels(HERE, 'test', PHONE),
    });
    await removeLeftoverAdbContainers(HERE, 'test', docker);
    expect(left()).toEqual([]);
  });

  it('leaves every other container alone', async () => {
    const notAdb = adbContainerLabels(HERE, undefined, PHONE);
    delete notAdb['susentorno.adb-device'];
    const others = {
      'another environment': adbContainerLabels(ELSEWHERE, undefined, PHONE),
      'another isolation name': adbContainerLabels(HERE, 'test', PHONE),
      'an isolation name of "default"': adbContainerLabels(HERE, 'default', PHONE),
      'a proxy container': { 'susentorno.environment': 'C:\\work\\here' },
      'not an ADB container': notAdb,
      'only the device label': { 'susentorno.adb-device': 'usb:SERIAL1' },
      unrelated: {},
    };
    const { docker, left } = fakeDocker({
      ...others,
      own: adbContainerLabels(HERE, undefined, PHONE),
    });
    await removeLeftoverAdbContainers(HERE, undefined, docker);
    expect(left()).toEqual(Object.keys(others));
  });

  it.runIf(process.platform === 'win32')(
    'matches names as Windows does, ignoring case',
    async () => {
      const { docker, left } = fakeDocker({ own: adbContainerLabels(HERE, 'Test', PHONE) });
      await removeLeftoverAdbContainers(envPaths('c:\\Work\\HERE'), 'test', docker);
      expect(left()).toEqual([]);
    },
  );

  it('accepts a container that goes away meanwhile', async () => {
    const fake = fakeDocker({ own: adbContainerLabels(HERE, 'test', PHONE) });
    fake.answers.ps = () => ok('own\ngone');
    await removeLeftoverAdbContainers(HERE, 'test', fake.docker);
    expect(fake.left()).toEqual([]);

    const raced = fakeDocker({ own: adbContainerLabels(HERE, 'test', PHONE) });
    raced.answers.rm = () => failed('Error: No such container: own');
    await removeLeftoverAdbContainers(HERE, 'test', raced.docker);
  });

  it.each(['ps', 'inspect', 'rm'])('fails when docker %s does', async (command) => {
    const fake = fakeDocker({ own: adbContainerLabels(HERE, 'test', PHONE) });
    fake.answers[command] = () => failed('the daemon is not running');
    await expect(removeLeftoverAdbContainers(HERE, 'test', fake.docker)).rejects.toThrow(
      /ADB container.*the daemon is not running/,
    );
  });
});
