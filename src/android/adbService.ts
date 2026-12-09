import { ADB_SSH_PORT } from '../hostNetwork/adbFirewallRule';
import type { EnvPaths } from '../envPaths';
import { removeLeftoverAdbContainers } from './adbContainers';
import type { AdbDeviceState } from './adbDeviceTracker';
import { startAdbServer, type AdbServer, type AdbServerOptions } from './adbServer';
import { AdbImageMissingError } from './adbToolsError';
import { startAdbSshListener } from './adbSshListener';
import { realDockerCli } from './dockerCli';
import { detachPhoneOnThisHost } from './usbTransport';
import { describeAssignedDevice, type AndroidAssignment } from './assignment';
import { realClock, type Clock } from './clock';
import {
  DeviceAttachError,
  DeviceUnavailableError,
  DeviceUnverifiedError,
  type DeviceTransport,
} from './deviceTransport';

const MAX_REPORT_LENGTH = 500;

/** The delay before each restart of a failed service. When they are used up, it stops. */
const RESTART_DELAYS_MS = [1000, 5000, 15_000, 30_000, 60_000];
/** How long the device has to stay ready before earlier failures no longer count. */
const READY_RESET_MS = 5 * 60_000;
const DEVICE_RETRY_MS = 3000;
/** How long a connected device may go without answering before it is connected afresh. */
const DEVICE_ANSWER_MS = 30_000;

export type AdbServiceState =
  | 'waiting for phone'
  | 'phone unverified'
  | 'awaiting authorization'
  | 'ready'
  | 'service failed, retrying'
  | 'service stopped';

/** What the operator does next in each state, or does not have to. */
const NEXT_ACTION: Record<AdbServiceState, string> = {
  'waiting for phone': 'Reconnect it, and unlock it if needed. Access then returns by itself',
  'phone unverified':
    'Reconnect the assigned phone, and unlock it if needed. Access then returns by itself',
  'awaiting authorization': 'Unlock it and approve the ADB key',
  ready:
    'Guests on this Internal switch can use it. To end access, disconnect it or stop run-hosting',
  'service failed, retrying': 'No action is needed yet. The proxy stack is not affected',
  'service stopped':
    'Fix this, then restart run-hosting with --android. The proxy stack is not affected',
};

export interface AdbServiceOptions {
  paths: EnvPaths;
  isolationName: string | undefined;
  assignment: AndroidAssignment;
  /** The Internal-switch host address. The listener binds nothing else. */
  listenAddress: string;
  port?: number;
  /** Receives one line for the operator each time the service's state changes. */
  report: (line: string) => void;
}

/** What the service reaches the machine through; tests supply fakes. */
export interface AdbServiceDeps {
  transport: DeviceTransport;
  startServer?: (options: AdbServerOptions) => Promise<AdbServer>;
  /** Removes every ADB container of this environment and isolation name. */
  removeLeftovers?: () => Promise<void>;
  clock?: Clock;
}

export interface AdbService {
  port: number;
  /** Closes active forwards and the listener, then removes the container. Never rejects. */
  close(): Promise<void>;
}

/** Why there is no server, or no longer one. Only a fault uses up a restart. */
interface Interruption {
  state: 'waiting for phone' | 'phone unverified' | 'fault';
  detail: string;
  /** What the operator does instead of the usual next step for the state. */
  action?: string;
  /** For a fault: the part of the service that failed. */
  component?: string;
  /** For a fault: no restart can help, so the service stops at once. */
  final?: boolean;
}

/** The parts of the service that can fail, as `service stopped` names them. */
const COMPONENT = {
  cleanup: 'cleaning up an earlier ADB container',
  image: 'the ADB image',
  start: 'starting the ADB container',
  attach: 'attaching the phone',
  server: 'the ADB server',
  removal: 'removing the ADB container',
};

/**
 * Owns everything behind the guest's ADB access: the SSH listener for as long as
 * hosting runs, and the confined server with its relays while there is a device.
 * Rejects only if the listener cannot bind. After that every fault is reported and
 * contained, because an ADB fault must never end hosting. The server starts in the
 * background, so a slow or missing device does not delay hosting either.
 *
 * Every attempt gets a new container, and none begins until the last one's container is
 * known to be gone: a grant left behind could reach a different phone later.
 */
export async function startAdbService(
  {
    paths,
    isolationName,
    assignment,
    listenAddress,
    port = ADB_SSH_PORT,
    report,
  }: AdbServiceOptions,
  {
    transport,
    startServer = startAdbServer,
    removeLeftovers = () =>
      removeLeftoverAdbContainers(paths, isolationName, realDockerCli, detachPhoneOnThisHost),
    clock = realClock,
  }: AdbServiceDeps,
): Promise<AdbService> {
  const device = describeAssignedDevice(assignment.device);
  let server: AdbServer | undefined;
  /** The state and next action last printed, so that only a change is printed. */
  let printed: string | undefined;
  let restarts = 0;
  // True at first, since an earlier run may have been killed.
  let mayHaveLeftovers = true;
  let closing = false;
  let stop: () => void;
  const stopped = new Promise<undefined>((resolve) => (stop = () => resolve(undefined)));

  const listener = await startAdbSshListener({
    address: listenAddress,
    port,
    hostKey: assignment.sshHostKey,
    forwardingKey: assignment.forwardingKey,
    openRelay: () => server?.openConnection(),
    clock,
  });

  const enter = (next: AdbServiceState, detail?: string, action = NEXT_ACTION[next]): void => {
    const key = `${next}
${action}`;
    if (closing || key === printed) return;
    printed = key;
    const head = `ADB ${next} (${device})`;
    const tail = `. ${action}.`;
    // The quoted reason gives way, so the whole line stays within the limit.
    const room = MAX_REPORT_LENGTH - head.length - tail.length - 2;
    const reason = detail === undefined ? '' : `: ${toOneLine(detail, Math.max(room, 0))}`;
    report(`${head}${reason}${tail}`);
  };

  const pause = async (delayMs: number): Promise<void> => {
    let cancel = (): void => {};
    const elapsed = new Promise<void>((resolve) => (cancel = clock.after(delayMs, resolve)));
    await Promise.race([elapsed, stopped]);
    cancel();
  };

  /** Follows a running server's device until either ends. Undefined when closing. */
  const serve = async (
    started: AdbServer,
    follow: (onState: (state: AdbDeviceState) => void) => void,
  ): Promise<Interruption | undefined> => {
    let cancelTimer = (): void => {};
    let current: AdbDeviceState | undefined;
    const unanswered = new Promise<Interruption>((resolve) => {
      follow((next) => {
        if (next === current) return;
        current = next;
        cancelTimer();
        cancelTimer = (): void => {};
        if (next === 'ready') {
          enter('ready');
          cancelTimer = clock.after(READY_RESET_MS, () => (restarts = 0));
        } else if (next === 'unauthorized') {
          enter('awaiting authorization');
        } else {
          const detail = `the ${device} is connected but does not answer`;
          cancelTimer = clock.after(DEVICE_ANSWER_MS, () =>
            resolve({ state: 'waiting for phone', detail }),
          );
        }
      });
    });
    const ended = started.ended.then(({ component, detail }): Interruption => ({
      state: component === 'device' ? 'waiting for phone' : 'fault',
      detail,
      component: COMPONENT.server,
    }));
    try {
      return await Promise.race([ended, unanswered, stopped]);
    } finally {
      follow(() => {});
      cancelTimer();
    }
  };

  /** Runs one server for as long as it lasts, and removes it. */
  const runServer = async (): Promise<Interruption | undefined> => {
    let deviceState: AdbDeviceState = 'not answering';
    let onState = (_state: AdbDeviceState): void => {};
    let started: AdbServer;
    let component = COMPONENT.cleanup;
    try {
      if (mayHaveLeftovers) await removeLeftovers();
      mayHaveLeftovers = false;
      if (closing) return undefined;
      component = COMPONENT.start;
      started = await startServer({
        paths,
        isolationName,
        assignment,
        transport,
        onDeviceState: (next) => {
          deviceState = next;
          onState(next);
        },
      });
    } catch (error) {
      const detail = messageOf(error);
      if (error instanceof DeviceUnverifiedError) {
        return { state: 'phone unverified', detail, action: error.action };
      }
      if (error instanceof DeviceUnavailableError) {
        return { state: 'waiting for phone', detail, action: error.action };
      }
      // Nothing was started, and nothing can be until the image is built.
      if (error instanceof AdbImageMissingError) {
        return { state: 'fault', detail, component: COMPONENT.image, final: true };
      }
      mayHaveLeftovers = true;
      return {
        state: 'fault',
        detail,
        component: error instanceof DeviceAttachError ? COMPONENT.attach : component,
      };
    }

    server = started;
    const interruption = await serve(started, (follower) => {
      onState = follower;
      follower(deviceState);
    });
    server = undefined;
    try {
      await started.close();
    } catch (error) {
      mayHaveLeftovers = true;
      if (interruption?.state !== 'fault') {
        return { state: 'fault', detail: messageOf(error), component: COMPONENT.removal };
      }
    }
    return interruption;
  };

  const supervise = async (): Promise<void> => {
    while (!closing) {
      const interruption = await runServer();
      if (!interruption) return;
      const { state: cause, detail, action, component, final } = interruption;
      if (cause !== 'fault') {
        enter(cause, detail, action);
        await pause(DEVICE_RETRY_MS);
      } else if (!final && restarts < RESTART_DELAYS_MS.length) {
        enter('service failed, retrying', detail);
        await pause(RESTART_DELAYS_MS[restarts++]);
      } else {
        const failures = final ? '' : ` It failed ${restarts + 1} times in a row. Last error: `;
        enter('service stopped', `failing component: ${component}.${failures || ' '}${detail}`);
        return;
      }
    }
  };
  const running = supervise();

  return {
    port: listener.port,
    async close() {
      if (closing) return running;
      closing = true;
      stop();
      await listener.close();
      await running;
      if (!mayHaveLeftovers) return;
      try {
        await removeLeftovers();
      } catch (error) {
        report(
          `${toOneLine(messageOf(error))}. An ADB container may remain. ` +
            'The next run-hosting for this host network removes it.',
        );
      }
    },
  };
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** A reason can quote the server's log, which a guest can write to, so nothing that could steer the terminal may pass. */
function toOneLine(text: string, limit = MAX_REPORT_LENGTH): string {
  const line = text.replace(/\p{C}+/gu, ' ').trim();
  const cut = line.length > limit ? `${line.slice(0, Math.max(limit - 3, 0))}...` : line;
  return cut.replace(/\.$/, '');
}
