import { randomBytes } from 'node:crypto';
import type { Duplex } from 'node:stream';
import type { EnvPaths } from '../envPaths';
import { adbContainerLabels, removeAdbContainer } from './adbContainers';
import { trackAdbDevice, type AdbDeviceState } from './adbDeviceTracker';
import { adbHostRequest } from './adbHostRequest';
import { adbImageName } from './adbTools';
import { AdbToolsError } from './adbToolsError';
import { writeAdbKeyFiles, type AndroidAssignment } from './assignment';
import { openContainerStream } from './containerStream';
import {
  DeviceUnavailableError,
  type DeviceNodeGrant,
  type DeviceTransport,
} from './deviceTransport';
import { realDockerCli, type DockerCli } from './dockerCli';

const CONTAINER_USER = '65532:65532';
const CONTAINER_KEY_DIR = '/home/nonroot/.android';
export const SERVER_RELAY = ['/nodejs/bin/node', '/opt/susentorno/serverRelay.mjs'];

const READY_DEADLINE_MS = 20_000;
const READY_RETRY_MS = 250;
/** How long after losing the device or the server to wait for Docker to report an exit. */
const EXIT_REPORT_GRACE_MS = 2000;

export interface AdbServerOptions {
  paths: EnvPaths;
  isolationName: string | undefined;
  assignment: AndroidAssignment;
  transport: DeviceTransport;
  /** Called with what the server says about the device, each time it says anything. */
  onDeviceState?: (state: AdbDeviceState) => void;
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
 * lists the device. Throws DeviceUnavailableError when the device is absent or goes
 * away meanwhile, and then leaves nothing behind. Any other error is a fault, and says
 * so if the container could not be removed.
 */
export async function startAdbServer(
  { paths, isolationName, assignment, transport, onDeviceState = () => {} }: AdbServerOptions,
  docker: DockerCli = realDockerCli,
): Promise<AdbServer> {
  const image = adbImageName();
  if ((await docker(['image', 'inspect', image])).exitCode !== 0) {
    throw new AdbToolsError(
      `the ADB image ${image} is not available. Check that Docker is running, then rerun 'susentorno android-setup'.`,
    );
  }

  const device = await transport.acquire();
  let lostReason: string | undefined;
  void device.lost.then((reason) => (lostReason = reason));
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
      await removeAdbContainer(docker, name);
    } finally {
      await device.release();
    }
  };

  try {
    const labels = adbContainerLabels(paths, isolationName, assignment.device);
    const run = await docker([
      'run',
      '--detach',
      ...['--name', name],
      ...Object.entries(labels).flatMap(([label, value]) => ['--label', `${label}=${value}`]),
      ...confinement(prepareKeyDir(paths, isolationName, assignment), device.grant),
      image,
    ]);
    if (run.exitCode !== 0) {
      throw new Error(`could not start the ADB container: ${run.stderr.trim()}`);
    }
    const exited = waitForExit(docker, name);
    await waitUntilAnswering(() => open(SERVER_RELAY), exited);
    const silent = trackAdbDevice(open(SERVER_RELAY), onDeviceState);
    await device.connect(open);
    return {
      containerId: run.stdout.trim(),
      openConnection: () => open(SERVER_RELAY),
      ended: waitForEnd(device.lost, exited, silent),
      close,
    };
  } catch (error) {
    // Read before closing, which lets go of the device and so looks like losing it.
    const lostFirst = lostReason;
    try {
      await close();
    } catch (cleanupError) {
      const reason = `${(error as Error).message}; then ${(cleanupError as Error).message}`;
      throw new Error(reason, { cause: cleanupError });
    }
    if (lostFirst !== undefined) throw new DeviceUnavailableError(lostFirst, { cause: error });
    throw error;
  }
}

function prepareKeyDir(...args: Parameters<typeof writeAdbKeyFiles>): string {
  try {
    return writeAdbKeyFiles(...args);
  } catch (error) {
    throw new Error(`could not write the ADB key files: ${(error as Error).message}`, {
      cause: error,
    });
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

/** Resolves with the reason once the container is no longer running. Never rejects. */
async function waitForExit(docker: DockerCli, name: string): Promise<string> {
  const wait = await docker(['wait', name]);
  if (wait.exitCode !== 0) return `lost track of the ADB container: ${wait.stderr.trim()}`;
  const code = wait.stdout.trim();
  // A client asked it to stop, and what it logs about that explains nothing.
  if (code === '0') return 'the ADB server exited, as it does after adb kill-server';
  const logs = await docker(['logs', '--tail', '5', name]);
  const detail = `${logs.stdout}\n${logs.stderr}`.trim();
  return `the ADB server exited with code ${code}${detail && `: ${detail}`}`;
}

/**
 * A server that exits also drops its device and stops reporting, so either of those is
 * blamed only if Docker reports no exit, and the device only if the server outlives it.
 */
async function waitForEnd(
  lost: Promise<string>,
  exited: Promise<string>,
  silent: Promise<void>,
): Promise<AdbServerEnd> {
  const grace = () => new Promise((resolve) => setTimeout(resolve, EXIT_REPORT_GRACE_MS));
  const silentEnd: AdbServerEnd = {
    component: 'server',
    detail: 'the ADB server stopped reporting its device',
  };
  let isSilent = false;
  return Promise.race([
    exited.then((detail): AdbServerEnd => ({ component: 'server', detail })),
    silent.then(async () => {
      isSilent = true;
      await grace();
      return silentEnd;
    }),
    lost.then(async (detail): Promise<AdbServerEnd> => {
      await grace();
      return isSilent ? silentEnd : { component: 'device', detail };
    }),
  ]);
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
