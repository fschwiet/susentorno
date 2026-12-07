import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';
import type { Duplex } from 'node:stream';
import type { EnvPaths } from '../envPaths';
import { adbHostRequest } from './adbHostRequest';
import { adbImageName } from './adbTools';
import { AdbToolsError } from './adbToolsError';
import { writeAdbKeyFiles, type AndroidAssignment, type AssignedDevice } from './assignment';
import { openContainerStream } from './containerStream';
import type { DeviceNodeGrant, DeviceTransport } from './deviceTransport';
import { realDockerCli, type DockerCli } from './dockerCli';

/** On every ADB container: the directory that owns the environment, as on the proxy's containers. */
export const ENVIRONMENT_LABEL = 'susentorno.environment';
/** On ADB containers only: the assigned device, so cleanup can find both after a killed run. */
export const ADB_DEVICE_LABEL = 'susentorno.adb-device';

const CONTAINER_USER = '65532:65532';
const CONTAINER_KEY_DIR = '/home/nonroot/.android';
const SERVER_RELAY = ['/nodejs/bin/node', '/opt/susentorno/serverRelay.mjs'];

const READY_DEADLINE_MS = 20_000;
const READY_RETRY_MS = 250;
/** How long after losing the device to wait for Docker to report that the server exited. */
const EXIT_REPORT_GRACE_MS = 2000;

export interface AdbServerOptions {
  paths: EnvPaths;
  isolationName: string | undefined;
  assignment: AndroidAssignment;
  transport: DeviceTransport;
}

/** Why a server ended by itself: its device went away, or the server or container stopped. */
export interface AdbServerEnd {
  component: 'device' | 'server';
  detail: string;
}

/** One confined ADB server holding the assigned device. It is never restarted; start another. */
export interface AdbServer {
  containerId: string;
  /** Opens a connection to the server's private socket. Needs an 'error' listener. */
  openConnection(): Duplex;
  /** Resolves when the server can no longer serve the device. The caller still closes it. */
  ended: Promise<AdbServerEnd>;
  /** Closes every connection, removes the container, and releases the device. */
  close(): Promise<void>;
}

/**
 * Acquires the device, starts a confined container for it, and connects the two.
 * Resolves once the server answers through the relay, which can be just before it
 * lists the device. Throws DeviceUnavailableError when the device is absent and
 * AdbToolsError when the image is missing, leaving nothing behind either way.
 */
export async function startAdbServer(
  { paths, isolationName, assignment, transport }: AdbServerOptions,
  docker: DockerCli = realDockerCli,
): Promise<AdbServer> {
  const image = adbImageName();
  if ((await docker(['image', 'inspect', image])).exitCode !== 0) {
    throw new AdbToolsError(
      `the ADB image ${image} is not available. Check that Docker is running, then rerun 'susentorno android-setup'.`,
    );
  }

  const device = await transport.acquire();
  const name = `susentorno-adb-${randomBytes(6).toString('hex')}`;
  const connections = new Set<Duplex>();
  const open = (program: readonly string[]): Duplex => {
    const stream = openContainerStream(name, program);
    connections.add(stream);
    stream.once('close', () => connections.delete(stream));
    return stream;
  };
  const close = async (): Promise<void> => {
    for (const stream of connections) stream.destroy();
    try {
      await removeContainer(docker, name);
    } finally {
      await device.release();
    }
  };

  try {
    const run = await docker([
      'run',
      '--detach',
      ...['--name', name],
      ...['--label', `${ENVIRONMENT_LABEL}=${dirname(paths.root)}`],
      ...['--label', `${ADB_DEVICE_LABEL}=${deviceLabel(assignment.device)}`],
      ...confinement(writeAdbKeyFiles(paths, isolationName, assignment), device.grant),
      image,
    ]);
    if (run.exitCode !== 0) {
      throw new Error(`could not start the ADB container: ${run.stderr.trim()}`);
    }
    const exited = waitForExit(docker, name);
    await waitUntilAnswering(() => open(SERVER_RELAY), exited);
    device.connect(open);
    return {
      containerId: run.stdout.trim(),
      openConnection: () => open(SERVER_RELAY),
      ended: waitForEnd(device.lost, exited),
      close,
    };
  } catch (error) {
    // The first failure explains more than a cleanup that fails after it.
    await close().catch(() => {});
    throw error;
  }
}

/**
 * The container's whole boundary. The grant is the only part a transport decides.
 * The built-in seccomp profile is named so that a daemon default cannot turn it off:
 * it is what denies vsock, which `adb connect` can use and `--network none` allows.
 */
function confinement(keyDir: string, grant: DeviceNodeGrant | undefined): string[] {
  return [
    // The image is only ever built locally; never take one by this name from a registry.
    ...['--pull', 'never'],
    ...['--restart', 'no'],
    ...['--network', 'none'],
    ...['--user', CONTAINER_USER],
    ...['--cap-drop', 'ALL'],
    ...['--security-opt', 'no-new-privileges'],
    ...['--security-opt', 'seccomp=builtin'],
    '--read-only',
    // In memory, for the server's private socket.
    ...['--tmpfs', '/run/adb:rw,noexec,nosuid,nodev,size=1m,mode=0700,uid=65532,gid=65532'],
    ...['--volume', `${keyDir}:${CONTAINER_KEY_DIR}:ro`],
    // A guest can make the server log, so bound what reaches the host's disk.
    ...['--log-driver', 'json-file', '--log-opt', 'max-size=1m'],
    ...(grant ? ['--device', grant.node, '--group-add', String(grant.groupId)] : []),
  ];
}

function deviceLabel(device: AssignedDevice): string {
  return device.kind === 'usb' ? `usb:${device.serial}` : `emulator:${device.host}:${device.port}`;
}

/** Resolves with the reason once the container is no longer running. Never rejects. */
async function waitForExit(docker: DockerCli, name: string): Promise<string> {
  const wait = await docker(['wait', name]);
  if (wait.exitCode !== 0) return `lost track of the ADB container: ${wait.stderr.trim()}`;
  const logs = await docker(['logs', '--tail', '5', name]);
  const detail = `${logs.stdout}\n${logs.stderr}`.trim();
  return `the ADB server exited with code ${wait.stdout.trim()}${detail && `: ${detail}`}`;
}

/** A server that exits also drops its device, so a lost device is blamed only if the server outlives it. */
async function waitForEnd(lost: Promise<string>, exited: Promise<string>): Promise<AdbServerEnd> {
  const serverEnd = exited.then((detail): AdbServerEnd => ({ component: 'server', detail }));
  const deviceEnd = lost.then(async (detail): Promise<AdbServerEnd> => {
    await new Promise((resolve) => setTimeout(resolve, EXIT_REPORT_GRACE_MS));
    return { component: 'device', detail };
  });
  return Promise.race([serverEnd, deviceEnd]);
}

async function waitUntilAnswering(open: () => Duplex, exited: Promise<string>): Promise<void> {
  let exitReason: string | undefined;
  void exited.then((reason) => (exitReason = reason));
  const deadline = Date.now() + READY_DEADLINE_MS;
  for (;;) {
    try {
      await adbHostRequest(open(), 'host:version');
      return;
    } catch (error) {
      if (exitReason !== undefined) throw new Error(exitReason, { cause: error });
      if (Date.now() > deadline) {
        throw new Error(`the ADB server did not start: ${(error as Error).message}`, {
          cause: error,
        });
      }
    }
    await new Promise((resolve) => setTimeout(resolve, READY_RETRY_MS));
  }
}

async function removeContainer(docker: DockerCli, name: string): Promise<void> {
  const removed = await docker(['rm', '--force', '--volumes', name]);
  if (removed.exitCode !== 0 && !/no such container/i.test(removed.stderr)) {
    throw new Error(`could not remove the ADB container ${name}: ${removed.stderr.trim()}`);
  }
}
