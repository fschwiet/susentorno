import { dirname, resolve } from 'node:path';
import type { EnvPaths } from '../envPaths';
import type { AssignedDevice } from './assignment';
import { realDockerCli, type DockerCli } from './dockerCli';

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
  }[];

  const environment = normalizePath(dirname(paths.root));
  const isolation = isolationLabel(isolationName).toLowerCase();
  return containers.flatMap(({ Id, Config }) => {
    const labels = Config.Labels ?? {};
    const own =
      labels[ENVIRONMENT_LABEL] !== undefined &&
      normalizePath(labels[ENVIRONMENT_LABEL]) === environment &&
      // Windows ignores the case of everything an isolation name selects.
      labels[ISOLATION_LABEL]?.toLowerCase() === isolation;
    return own ? [{ id: Id, device: labels[ADB_DEVICE_LABEL] }] : [];
  });
}

/**
 * Removes what a killed run left behind. For a process that is about to host this
 * environment and isolation name itself, so nothing it finds can be in use. Throws
 * if any of it may still be there.
 */
export async function removeLeftoverAdbContainers(
  paths: EnvPaths,
  isolationName: string | undefined,
  docker: DockerCli = realDockerCli,
): Promise<void> {
  for (const { id } of await findAdbContainers(paths, isolationName, docker)) {
    await removeAdbContainer(docker, id);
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
