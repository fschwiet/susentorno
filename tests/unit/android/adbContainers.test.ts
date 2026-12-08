import { describe, expect, it } from 'vitest';
import {
  adbContainerLabels,
  findAdbContainers,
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
    /** The device nodes each container was granted. */
    devices: {} as Record<string, string[]>,
    /** Further HostConfig fields as docker inspect reports them, by container. */
    hostConfig: {} as Record<string, Record<string, unknown>>,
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
          found.map((id) => ({
            Id: id,
            Config: { Labels: left.get(id) },
            HostConfig: {
              Devices: (fake.devices[id] ?? []).map((node) => ({ PathOnHost: node })),
              ...fake.hostConfig[id],
            },
          })),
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

describe('detaching the phone of a leftover container', () => {
  it('detaches the phone named by the label, after the container is gone', async () => {
    const order: string[] = [];
    const fake = fakeDocker({ phone: adbContainerLabels(HERE, 'test', PHONE) });
    const docker = async (args: string[]) => {
      if (args[0] === 'rm') order.push('remove');
      return fake.docker(args);
    };
    await removeLeftoverAdbContainers(HERE, 'test', docker, async (serial) => {
      order.push(`detach ${serial}`);
    });
    expect(order).toEqual(['remove', 'detach SERIAL1']);
  });

  it("detaches nothing for an emulator, or for a container that is not this one's", async () => {
    const { docker } = fakeDocker({
      emulator: adbContainerLabels(HERE, 'test', EMULATOR),
      elsewhere: adbContainerLabels(ELSEWHERE, 'test', PHONE),
    });
    const detached: string[] = [];
    await removeLeftoverAdbContainers(HERE, 'test', docker, async (serial) => {
      detached.push(serial);
    });
    expect(detached).toEqual([]);
  });

  it('does not take a serial from a label that does not hold one', async () => {
    const labels = adbContainerLabels(HERE, 'test', PHONE);
    labels['susentorno.adb-device'] = 'usb:A B&calc';
    const { docker } = fakeDocker({ odd: labels });
    const detached: string[] = [];
    await removeLeftoverAdbContainers(HERE, 'test', docker, async (serial) => {
      detached.push(serial);
    });
    expect(detached).toEqual([]);
  });

  it('fails when the phone cannot be detached, since the next run would not know', async () => {
    const { docker } = fakeDocker({ phone: adbContainerLabels(HERE, 'test', PHONE) });
    await expect(
      removeLeftoverAdbContainers(HERE, 'test', docker, async () => {
        throw new Error('could not detach the phone');
      }),
    ).rejects.toThrow('could not detach the phone');
  });
});

describe('finding the ADB containers of an environment', () => {
  it('reports each one with its device label and the nodes it was granted', async () => {
    const fake = fakeDocker({ phone: adbContainerLabels(HERE, 'test', PHONE) });
    fake.devices.phone = ['/dev/bus/usb/001/004'];
    expect(await findAdbContainers(HERE, 'test', fake.docker)).toEqual([
      {
        id: 'phone',
        device: 'usb:SERIAL1',
        grantedNodes: ['/dev/bus/usb/001/004'],
        otherDeviceAccess: { privileged: false, groupAdd: [], cgroupRules: [], deviceRequests: 0 },
      },
    ]);
  });

  it('reports the rest of the access to devices as docker describes it', async () => {
    const fake = fakeDocker({ phone: adbContainerLabels(HERE, 'test', PHONE) });
    fake.hostConfig.phone = {
      Privileged: true,
      GroupAdd: ['20777'],
      DeviceCgroupRules: ['c 189:* rwm'],
      DeviceRequests: [{ Driver: 'nvidia' }],
    };
    expect((await findAdbContainers(HERE, 'test', fake.docker))[0].otherDeviceAccess).toEqual({
      privileged: true,
      groupAdd: ['20777'],
      cgroupRules: ['c 189:* rwm'],
      deviceRequests: 1,
    });
  });

  it('reports none granted for a container with no device', async () => {
    const { docker } = fakeDocker({ emulator: adbContainerLabels(HERE, 'test', EMULATOR) });
    expect((await findAdbContainers(HERE, 'test', docker))[0].grantedNodes).toEqual([]);
  });
});
