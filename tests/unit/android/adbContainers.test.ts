import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  adbContainerLabels,
  findAdbContainers,
  isPhoneHeldElsewhere,
  releaseRecordedPhone,
  removeLeftoverAdbContainers,
} from '../../../src/android/adbContainers';
import {
  attachmentRecordFile,
  readAttachmentRecord,
  saveAttachmentRecord,
} from '../../../src/android/attachmentRecord';
import { saveAndroidAssignment } from '../../../src/android/assignment';
import { writeFileSync } from 'node:fs';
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
    /** The Docker status of each container, such as `exited`; absent means running. */
    status: {} as Record<string, string>,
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
            State: { Status: fake.status[id] ?? 'running' },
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

describe('detaching a phone that a killed run recorded', () => {
  let cwd: string;
  let paths: ReturnType<typeof envPaths>;
  let detached: string[];
  const detach = async (serial: string) => void detached.push(serial);
  const hosted = () => readAttachmentRecord(paths, 'test');

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'susentorno-adb-record-'));
    paths = envPaths(cwd);
    mkdirSync(paths.root);
    detached = [];
  });
  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  it('detaches it when the run was killed before the container existed, then forgets it', async () => {
    saveAttachmentRecord(paths, 'test', 'SERIAL1');
    const { docker } = fakeDocker({});
    await removeLeftoverAdbContainers(paths, 'test', docker, detach);
    expect(detached).toEqual(['SERIAL1']);
    expect(hosted()).toBeUndefined();
  });

  it('keeps the record when the detach fails, and tries again at the next start', async () => {
    saveAttachmentRecord(paths, 'test', 'SERIAL1');
    const { docker } = fakeDocker({ phone: adbContainerLabels(paths, 'test', PHONE) });
    await expect(
      removeLeftoverAdbContainers(paths, 'test', docker, async () => {
        throw new Error('could not detach the phone');
      }),
    ).rejects.toThrow('could not detach the phone');
    expect(hosted()).toBe('SERIAL1');

    await removeLeftoverAdbContainers(paths, 'test', docker, detach);
    expect(detached).toEqual(['SERIAL1']);
    expect(hosted()).toBeUndefined();
  });

  it('detaches a phone once when both the record and a container name it', async () => {
    saveAttachmentRecord(paths, 'test', 'serial1');
    const { docker, left } = fakeDocker({ phone: adbContainerLabels(paths, 'test', PHONE) });
    await removeLeftoverAdbContainers(paths, 'test', docker, detach);
    expect(left()).toEqual([]);
    expect(detached).toEqual(['SERIAL1']);
    expect(hosted()).toBeUndefined();
  });

  it('detaches a recorded phone other than the one a container served', async () => {
    saveAttachmentRecord(paths, 'test', 'OTHER9');
    const { docker } = fakeDocker({ phone: adbContainerLabels(paths, 'test', PHONE) });
    await removeLeftoverAdbContainers(paths, 'test', docker, detach);
    expect(detached.sort()).toEqual(['OTHER9', 'SERIAL1']);
    expect(hosted()).toBeUndefined();
  });

  it('removes every container before it detaches anything, and one failure does not hide the rest', async () => {
    saveAttachmentRecord(paths, 'test', 'OTHER9');
    const fake = fakeDocker({
      first: adbContainerLabels(paths, 'test', PHONE),
      second: adbContainerLabels(paths, 'test', { kind: 'usb', serial: 'THIRD3' }),
    });
    await expect(
      removeLeftoverAdbContainers(paths, 'test', fake.docker, async (serial) => {
        detached.push(serial);
        if (serial === 'SERIAL1') throw new Error('could not detach SERIAL1');
      }),
    ).rejects.toThrow('could not detach SERIAL1');
    expect(fake.left()).toEqual([]);
    expect(detached.sort()).toEqual(['OTHER9', 'SERIAL1', 'THIRD3']);
    // The one that failed was not recorded, and the one that was is gone.
    expect(hosted()).toBeUndefined();
  });

  it('never treats an assignment as evidence of a leftover', async () => {
    saveAndroidAssignment(paths, 'test', PHONE);
    const { docker } = fakeDocker({});
    await removeLeftoverAdbContainers(paths, 'test', docker, detach);
    expect(detached).toEqual([]);
  });

  it.each([
    ['another environment', () => ELSEWHERE],
    ['another isolation name of this environment', () => paths],
  ])('leaves a phone alone while a live container of %s holds it', async (_case, whose) => {
    saveAttachmentRecord(paths, 'test', 'SERIAL1');
    const labels = adbContainerLabels(whose(), whose() === paths ? 'other' : 'test', PHONE);
    const { docker, left } = fakeDocker({ theirs: labels });
    await removeLeftoverAdbContainers(paths, 'test', docker, detach);
    expect(detached).toEqual([]);
    expect(left()).toEqual(['theirs']);
    // The record is no longer evidence of anything, since someone else has attached it since.
    expect(hosted()).toBeUndefined();
  });

  it('leaves a phone alone that only the labels of our own container name, if another live one holds it', async () => {
    const { docker } = fakeDocker({
      own: adbContainerLabels(paths, 'test', PHONE),
      theirs: adbContainerLabels(ELSEWHERE, 'test', PHONE),
    });
    await removeLeftoverAdbContainers(paths, 'test', docker, detach);
    expect(detached).toEqual([]);
  });

  it.each(['exited', 'dead', 'created'])(
    'detaches a phone that a container of another environment held while it was %s',
    async (status) => {
      saveAttachmentRecord(paths, 'test', 'SERIAL1');
      const fake = fakeDocker({ theirs: adbContainerLabels(ELSEWHERE, 'test', PHONE) });
      fake.status.theirs = status;
      await removeLeftoverAdbContainers(paths, 'test', fake.docker, detach);
      expect(detached).toEqual(['SERIAL1']);
    },
  );

  it('is not held back by a live container of another environment that holds a different phone', async () => {
    saveAttachmentRecord(paths, 'test', 'SERIAL1');
    const { docker } = fakeDocker({
      theirs: adbContainerLabels(ELSEWHERE, 'test', { kind: 'usb', serial: 'OTHER9' }),
    });
    await removeLeftoverAdbContainers(paths, 'test', docker, detach);
    expect(detached).toEqual(['SERIAL1']);
  });

  it.each([
    ['not JSON', 'not json'],
    ['an unsafe serial', '{"serial":"A B&calc"}'],
  ])('is not stopped by a damaged record: %s', async (_case, text) => {
    saveAttachmentRecord(paths, 'test', 'SERIAL1');
    writeFileSync(attachmentRecordFile(paths, 'test'), text);
    const { docker } = fakeDocker({});
    await removeLeftoverAdbContainers(paths, 'test', docker, detach);
    expect(detached).toEqual([]);
  });

  it('keeps a record when it is not given a way to detach, as the test sweep is not', async () => {
    saveAttachmentRecord(paths, 'test', 'SERIAL1');
    await removeLeftoverAdbContainers(paths, 'test', fakeDocker({}).docker);
    expect(hosted()).toBe('SERIAL1');
  });

  describe('for android-setup, which retires or replaces an assignment', () => {
    it('reports nothing when there is no record', async () => {
      expect(await releaseRecordedPhone(paths, 'test', fakeDocker({}).docker, detach)).toBe(
        undefined,
      );
      expect(detached).toEqual([]);
    });

    it('detaches the recorded phone and forgets it', async () => {
      saveAttachmentRecord(paths, 'test', 'SERIAL1');
      const result = await releaseRecordedPhone(paths, 'test', fakeDocker({}).docker, detach);
      expect(result).toEqual({ serial: 'SERIAL1', outcome: 'detached' });
      expect(detached).toEqual(['SERIAL1']);
      expect(hosted()).toBeUndefined();
    });

    it('leaves a phone alone that a live container of another environment holds', async () => {
      saveAttachmentRecord(paths, 'test', 'SERIAL1');
      const { docker } = fakeDocker({ theirs: adbContainerLabels(ELSEWHERE, 'test', PHONE) });
      const result = await releaseRecordedPhone(paths, 'test', docker, detach);
      expect(result).toEqual({ serial: 'SERIAL1', outcome: 'left alone' });
      expect(detached).toEqual([]);
      expect(hosted()).toBeUndefined();
    });

    it('keeps the record, and throws, when the detach fails', async () => {
      saveAttachmentRecord(paths, 'test', 'SERIAL1');
      await expect(
        releaseRecordedPhone(paths, 'test', fakeDocker({}).docker, async () => {
          throw new Error('could not detach');
        }),
      ).rejects.toThrow('could not detach');
      expect(hosted()).toBe('SERIAL1');
    });
  });
});

describe('whether another run is serving a phone', () => {
  const held = (
    containers: Record<string, Record<string, string>>,
    status: Record<string, string> = {},
    serial = 'SERIAL1',
  ) => {
    const fake = fakeDocker(containers);
    Object.assign(fake.status, status);
    return isPhoneHeldElsewhere(HERE, 'test', serial, fake.docker);
  };

  it('is true for a live container of another environment, or another isolation name', async () => {
    expect(await held({ theirs: adbContainerLabels(ELSEWHERE, 'test', PHONE) })).toBe(true);
    expect(await held({ theirs: adbContainerLabels(HERE, 'other', PHONE) })).toBe(true);
    expect(
      await held({ theirs: adbContainerLabels(ELSEWHERE, 'test', PHONE) }, {}, 'serial1'),
    ).toBe(true);
  });

  it('is false for the own leftover of this environment and isolation name, which cleanup removes', async () => {
    expect(await held({ own: adbContainerLabels(HERE, 'test', PHONE) })).toBe(false);
  });

  it('is false when nothing holds it, or only a stopped container or another phone does', async () => {
    expect(await held({})).toBe(false);
    expect(
      await held({ theirs: adbContainerLabels(ELSEWHERE, 'test', PHONE) }, { theirs: 'exited' }),
    ).toBe(false);
    expect(
      await held({
        theirs: adbContainerLabels(ELSEWHERE, 'test', { kind: 'usb', serial: 'OTHER9' }),
      }),
    ).toBe(false);
    expect(await held({ theirs: adbContainerLabels(ELSEWHERE, 'test', EMULATOR) })).toBe(false);
  });

  it('throws when Docker cannot answer, rather than saying no', async () => {
    const fake = fakeDocker({});
    fake.answers.ps = () => failed('the daemon is not running');
    await expect(isPhoneHeldElsewhere(HERE, 'test', 'SERIAL1', fake.docker)).rejects.toThrow(
      /the daemon is not running/,
    );
  });
});
