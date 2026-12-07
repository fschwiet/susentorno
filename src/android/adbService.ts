import { ADB_SSH_PORT } from '../hostNetwork/adbFirewallRule';
import type { EnvPaths } from '../envPaths';
import { startAdbServer, type AdbServer, type AdbServerOptions } from './adbServer';
import { startAdbSshListener } from './adbSshListener';
import { describeAssignedDevice, type AndroidAssignment } from './assignment';
import { realClock, type Clock } from './clock';
import type { DeviceTransport } from './deviceTransport';

const MAX_REPORT_LENGTH = 500;

export interface AdbServiceOptions {
  paths: EnvPaths;
  isolationName: string | undefined;
  assignment: AndroidAssignment;
  /** The Internal-switch host address. The listener binds nothing else. */
  listenAddress: string;
  port?: number;
  /** Receives one line for the operator each time access to the device changes. */
  report: (line: string) => void;
}

/** What the service reaches the machine through; tests supply fakes. */
export interface AdbServiceDeps {
  transport: DeviceTransport;
  startServer?: (options: AdbServerOptions) => Promise<AdbServer>;
  clock?: Clock;
}

export interface AdbService {
  port: number;
  /** Closes active forwards and the listener, then removes the container. Never rejects. */
  close(): Promise<void>;
}

/**
 * Owns everything behind the guest's ADB access: the SSH listener for as long as
 * hosting runs, and the confined server with its relays while there is a device.
 * Rejects only if the listener cannot bind. After that every fault is reported and
 * contained, because an ADB fault must never end hosting. The server starts in the
 * background, so a slow or missing device does not delay hosting either.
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
  { transport, startServer = startAdbServer, clock = realClock }: AdbServiceDeps,
): Promise<AdbService> {
  const device = describeAssignedDevice(assignment.device);
  let server: AdbServer | undefined;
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

  const reportUnavailable = (reason: string): void =>
    report(
      `ADB access to the ${device} is unavailable: ${toOneLine(reason)}. ` +
        'The proxy stack is not affected. Correct this, then restart run-hosting.',
    );

  const runServer = async (): Promise<void> => {
    let started: AdbServer;
    try {
      started = await startServer({ paths, isolationName, assignment, transport });
    } catch (error) {
      if (!closing) reportUnavailable(messageOf(error));
      return;
    }
    if (!closing) {
      server = started;
      report(`guests on this Internal switch can now use ADB with the ${device}.`);
      const end = await Promise.race([started.ended, stopped]);
      server = undefined;
      if (end && !closing) reportUnavailable(end.detail);
    }
    try {
      await started.close();
    } catch (error) {
      report(`could not clean up the ADB server: ${toOneLine(messageOf(error))}`);
    }
  };
  const running = runServer();

  return {
    port: listener.port,
    async close() {
      closing = true;
      stop();
      await listener.close();
      await running;
    },
  };
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** A reason can quote the server's log, which a guest can write to, so nothing that could steer the terminal may pass. */
function toOneLine(text: string): string {
  const line = text.replace(/\p{C}+/gu, ' ').trim();
  const cut = line.length > MAX_REPORT_LENGTH ? `${line.slice(0, MAX_REPORT_LENGTH)}...` : line;
  return cut.replace(/\.$/, '');
}
