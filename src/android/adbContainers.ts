import { dirname, resolve } from 'node:path';
import type { EnvPaths } from '../envPaths';
import type { AssignedDevice } from './assignment';
import { realDockerCli, type DockerCli } from './dockerCli';
import { isUsbSerial } from './usbipd';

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

/** The ADB containers of this environment and isolation name, running or not, and no others. */
export async function findAdbContainers(
  paths: EnvPaths,
  isolationName: string | undefined,
  docker: DockerCli = realDockerCli,
): Promise<FoundAdbContainer[]> {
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
  return containers.flatMap(({ Id, Config, HostConfig }) => {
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
    return own
      ? [{ id: Id, device: labels[ADB_DEVICE_LABEL], grantedNodes, otherDeviceAccess }]
      : [];
  });
}

/**
 * Removes what a killed run left behind, and detaches the phone a container was serving,
 * once the container is gone. For a process that is about to host this environment and
 * isolation name itself, so nothing it finds can be in use. Throws if any of it may still
 * be there. `detachPhone` is given only a serial that is safe to carry.
 */
export async function removeLeftoverAdbContainers(
  paths: EnvPaths,
  isolationName: string | undefined,
  docker: DockerCli = realDockerCli,
  detachPhone: (serial: string) => Promise<void> = async () => {},
): Promise<void> {
  for (const { id, device } of await findAdbContainers(paths, isolationName, docker)) {
    await removeAdbContainer(docker, id);
    const serial = device?.startsWith('usb:') ? device.slice('usb:'.length) : undefined;
    if (serial !== undefined && isUsbSerial(serial)) await detachPhone(serial);
  }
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
