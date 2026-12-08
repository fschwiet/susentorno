import { dirname, resolve } from 'node:path';
import type { EnvPaths } from '../envPaths';
import type { AssignedDevice } from './assignment';
import { realDockerCli, type DockerCli } from './dockerCli';
import { clearAttachmentRecord, readAttachmentRecord } from './attachmentRecord';
import { isUsbSerial, sameSerial } from './usbipd';

/** The directory that owns the environment, as on the proxy's containers. */
const ENVIRONMENT_LABEL = 'susentorno.environment';
/** On ADB containers only: the host network the container serves. */
const ISOLATION_LABEL = 'susentorno.adb-isolation';
/** On ADB containers only: the assigned device. */
const ADB_DEVICE_LABEL = 'susentorno.adb-device';

/** What every ADB container carries, so that a later process can tell whose it is. */
export function adbContainerLabels(
  paths: EnvPaths,
  isolationName: string | undefined,
  device: AssignedDevice,
): Record<string, string> {
  return {
    [ENVIRONMENT_LABEL]: dirname(paths.root),
    [ISOLATION_LABEL]: isolationLabel(isolationName),
    [ADB_DEVICE_LABEL]:
      device.kind === 'usb' ? `usb:${device.serial}` : `emulator:${device.host}:${device.port}`,
  };
}

export interface FoundAdbContainer {
  id: string;
  /** As labelled: `usb:<serial>` or `emulator:<host>:<port>`. */
  device: string;
  /** The device nodes the container was granted: one for a USB phone, none for an emulator. */
  grantedNodes: string[];
  /** Whatever else would let the container reach a device, as docker inspect reports it. */
  otherDeviceAccess: {
    privileged: boolean;
    /** The supplementary groups the container joins; the dedicated device group is one of them. */
    groupAdd: string[];
    /** Raw device cgroup rules, which allow access to devices with no `--device`. */
    cgroupRules: string[];
    /** Device requests, such as a GPU. */
    deviceRequests: number;
  };
}

/** Every ADB container on this host, whoever's it is. */
interface HostAdbContainer extends FoundAdbContainer {
  /** Of this environment and isolation name. */
  own: boolean;
  /** Not known to have stopped, so it may still hold its device. */
  live: boolean;
}

/** The ADB containers of this environment and isolation name, running or not, and no others. */
export async function findAdbContainers(
  paths: EnvPaths,
  isolationName: string | undefined,
  docker: DockerCli = realDockerCli,
): Promise<FoundAdbContainer[]> {
  return (await findHostAdbContainers(paths, isolationName, docker))
    .filter(({ own }) => own)
    .map(({ own: _own, live: _live, ...found }) => found);
}

async function findHostAdbContainers(
  paths: EnvPaths,
  isolationName: string | undefined,
  docker: DockerCli,
): Promise<HostAdbContainer[]> {
  const filter = `label=${ADB_DEVICE_LABEL}`;
  const listed = await docker(['ps', '--all', '--quiet', '--no-trunc', '--filter', filter]);
  if (listed.exitCode !== 0) {
    throw new Error(`could not look for ADB containers: ${listed.stderr.trim()}`);
  }
  const ids = listed.stdout.split(/\s+/).filter(Boolean);
  if (ids.length === 0) return [];

  // Docker still describes the rest when one of them has just been removed.
  const inspected = await docker(['inspect', ...ids]);
  if (inspected.exitCode !== 0 && !/no such (object|container)/i.test(inspected.stderr)) {
    throw new Error(`could not inspect the ADB containers: ${inspected.stderr.trim()}`);
  }
  const containers = JSON.parse(inspected.stdout) as {
    Id: string;
    Config: { Labels: Record<string, string> | null };
    State?: { Status?: string };
    HostConfig?: {
      Devices?: { PathOnHost: string }[] | null;
      Privileged?: boolean;
      GroupAdd?: string[] | null;
      DeviceCgroupRules?: string[] | null;
      DeviceRequests?: unknown[] | null;
    };
  }[];

  const environment = normalizePath(dirname(paths.root));
  const isolation = isolationLabel(isolationName).toLowerCase();
  return containers.map(({ Id, Config, State, HostConfig }) => {
    const labels = Config.Labels ?? {};
    const own =
      labels[ENVIRONMENT_LABEL] !== undefined &&
      normalizePath(labels[ENVIRONMENT_LABEL]) === environment &&
      // Windows ignores the case of everything an isolation name selects.
      labels[ISOLATION_LABEL]?.toLowerCase() === isolation;
    const grantedNodes = (HostConfig?.Devices ?? []).map((device) => device.PathOnHost);
    const otherDeviceAccess = {
      privileged: HostConfig?.Privileged === true,
      groupAdd: (HostConfig?.GroupAdd ?? []).map(String),
      cgroupRules: HostConfig?.DeviceCgroupRules ?? [],
      deviceRequests: HostConfig?.DeviceRequests?.length ?? 0,
    };
    return {
      id: Id,
      device: labels[ADB_DEVICE_LABEL],
      grantedNodes,
      otherDeviceAccess,
      own,
      // An unknown status counts as live, since the cost of being wrong is detaching a phone in use.
      live: !['exited', 'dead', 'created'].includes(State?.Status ?? ''),
    };
  });
}

/**
 * Removes what a killed run left behind, and detaches the phone it had attached, once its
 * container is gone. For a process that is about to host this environment and isolation
 * name itself, so nothing it finds can be in use. Throws if any of it may still be there.
 *
 * A killed run can leave a container, and it can leave a phone attached with no container
 * at all, so two things say which phone: the label of each leftover container and this
 * environment's attachment record. An assignment is not evidence of either. A phone that a
 * live container of another environment or isolation name holds is left alone, since that
 * run attached it since. `detachPhone` is given only a serial that is safe to carry; without
 * one, no phone is detached and its record stays.
 */
export async function removeLeftoverAdbContainers(
  paths: EnvPaths,
  isolationName: string | undefined,
  docker: DockerCli = realDockerCli,
  detachPhone?: (serial: string) => Promise<void>,
): Promise<void> {
  const all = await findHostAdbContainers(paths, isolationName, docker);
  const serials: string[] = [];
  const remember = (serial: string | undefined): void => {
    if (
      serial !== undefined &&
      isUsbSerial(serial) &&
      !serials.some((s) => sameSerial(s, serial))
    ) {
      serials.push(serial);
    }
  };
  for (const { id, device } of all.filter(({ own }) => own)) {
    await removeAdbContainer(docker, id);
    remember(device?.startsWith('usb:') ? device.slice('usb:'.length) : undefined);
  }
  if (!detachPhone) return;
  remember(readAttachmentRecord(paths, isolationName));

  // One phone that will not detach must not keep the others attached.
  let firstFailure: unknown;
  for (const serial of serials) {
    try {
      await releasePhone(paths, isolationName, serial, all, detachPhone);
    } catch (error) {
      firstFailure ??= error;
    }
  }
  if (firstFailure !== undefined) throw firstFailure;
}

/** What `releaseRecordedPhone` did with the phone this environment's record names. */
export interface RecordedPhoneRelease {
  serial: string;
  outcome: 'detached' | 'left alone';
}

/**
 * For android-setup, when it retires or replaces an assignment: detaches the phone this
 * environment's attachment record names, on the same terms as stale cleanup. Undefined when
 * there is no record. Throws, with the record kept, if the phone will not detach.
 */
export async function releaseRecordedPhone(
  paths: EnvPaths,
  isolationName: string | undefined,
  docker: DockerCli,
  detachPhone: (serial: string) => Promise<void>,
): Promise<RecordedPhoneRelease | undefined> {
  const serial = readAttachmentRecord(paths, isolationName);
  if (serial === undefined) return undefined;
  const all = await findHostAdbContainers(paths, isolationName, docker);
  return { serial, outcome: await releasePhone(paths, isolationName, serial, all, detachPhone) };
}

async function releasePhone(
  paths: EnvPaths,
  isolationName: string | undefined,
  serial: string,
  all: HostAdbContainer[],
  detachPhone: (serial: string) => Promise<void>,
): Promise<'detached' | 'left alone'> {
  const held = heldElsewhere(serial, all);
  if (!held) await detachPhone(serial);
  // Reached only once the phone is detached or is someone else's, so the record has done its job.
  if (sameSerial(readAttachmentRecord(paths, isolationName) ?? null, serial)) {
    clearAttachmentRecord(paths, isolationName);
  }
  return held ? 'left alone' : 'detached';
}

/** A live container of another environment or isolation name holds this serial. */
function heldElsewhere(serial: string, all: HostAdbContainer[]): boolean {
  return all.some(
    ({ own, live, device }) =>
      !own &&
      live &&
      sameSerial(device?.startsWith('usb:') ? device.slice('usb:'.length) : null, serial),
  );
}

/**
 * Whether another susentorno run on this host is serving the phone, so that this one must
 * not take it. This environment's own leftovers do not count, since cleanup removes them.
 * Throws when Docker cannot say, and the caller must then not detach anything.
 */
export async function isPhoneHeldElsewhere(
  paths: EnvPaths,
  isolationName: string | undefined,
  serial: string,
  docker: DockerCli = realDockerCli,
): Promise<boolean> {
  return heldElsewhere(serial, await findHostAdbContainers(paths, isolationName, docker));
}

export async function removeAdbContainer(docker: DockerCli, container: string): Promise<void> {
  const removed = await docker(['rm', '--force', '--volumes', container]);
  if (removed.exitCode !== 0 && !/no such container/i.test(removed.stderr)) {
    throw new Error(`could not remove the ADB container ${container}: ${removed.stderr.trim()}`);
  }
}

/** The prefix keeps an isolation name of "default" apart from the unnamed one. */
function isolationLabel(isolationName: string | undefined): string {
  return isolationName === undefined ? 'default' : `isolation-${isolationName}`;
}

function normalizePath(path: string): string {
  const full = resolve(path);
  return process.platform === 'win32' ? full.toLowerCase() : full;
}
