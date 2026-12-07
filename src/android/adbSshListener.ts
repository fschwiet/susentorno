import { createServer, type AddressInfo, type Socket } from 'node:net';
import { Writable, type Duplex } from 'node:stream';
import ssh2, {
  type Algorithms,
  type AuthContext,
  type Connection,
  type ParsedKey,
  type ServerChannel,
} from 'ssh2';
import { realClock, type Clock } from './clock';
import type { SshKeyPair } from './sshKeyPair';

/**
 * The only destination a guest may ask for, as in `ssh -L <port>:susentorno-adb:5037`.
 * It is a name to compare with, never an address: nothing resolves or dials it.
 */
export const ADB_RELAY_DESTINATION = { host: 'susentorno-adb', port: 5037 } as const;

/** Each channel starts a process on the host, and each connection holds its memory. */
export const ADB_SSH_LIMITS = {
  connections: 32,
  unauthenticatedConnections: 8,
  authenticationMs: 20_000,
  authenticationAttempts: 6,
  /** Across every connection. */
  channels: 16,
} as const;

/** How long a relay may take to finish after the guest closes its channel. */
const RELAY_FINISH_MS = 2000;
/** ssh2 never finishes a write to a channel whose packet size is zero, and crawls on a tiny one. */
const MIN_PACKET_SIZE = 4096;
/** Twice the window ssh2 grants a channel. It does not enforce that window itself. */
const MAX_UNREAD_CHANNEL_BYTES = 4 * 1024 * 1024;
/** Far above what flow control leaves waiting, so only unread replies can reach it. */
const MAX_UNSENT_BYTES = 4 * 1024 * 1024;

/**
 * What current OpenSSH clients offer, and no more. Compression stays off because it
 * would let a small packet expand, and toGuest counts on ciphertext never being
 * shorter than its data.
 */
const ALGORITHMS: Algorithms = {
  kex: ['curve25519-sha256', 'curve25519-sha256@libssh.org'],
  cipher: ['aes128-gcm@openssh.com', 'aes256-gcm@openssh.com'],
  compress: ['none'],
};

export interface AdbSshListenerOptions {
  address: string;
  port: number;
  hostKey: SshKeyPair;
  /** The one key accepted. Only its public half is used. */
  forwardingKey: Pick<SshKeyPair, 'publicKey'>;
  /** Opens one connection to the ADB server, or returns undefined while there is none. */
  openRelay: () => Duplex | undefined;
  clock?: Clock;
}

export interface AdbSshListener {
  port: number;
  /** Closes every forward and connection, then the listener. */
  close(): Promise<void>;
}

/**
 * Serves SSH that can do one thing: carry a TCP channel to the ADB server, for the
 * holder of the forwarding key. ssh2 refuses every request that has no handler here,
 * so sessions, reverse and Unix-socket forwarding, and the rest stay unimplemented.
 *
 * The peer is an untrusted guest and this is the hosting process, so no error may
 * escape and nothing a guest does may grow without bound. Each connection's raw
 * socket is the one thing that ends it: any fault destroys the socket, and
 * everything else is released when it closes. Rejects only if it cannot bind.
 */
export async function startAdbSshListener({
  address,
  port,
  hostKey,
  forwardingKey,
  openRelay,
  clock = realClock,
}: AdbSshListenerOptions): Promise<AdbSshListener> {
  const enrolled = ssh2.utils.parseKey(forwardingKey.publicKey);
  if (enrolled instanceof Error) throw enrolled;

  const sockets = new Set<Socket>();
  const unauthenticated = new Set<Socket>();
  let openForwards = 0;

  const serve = (socket: Socket): void => {
    if (
      sockets.size >= ADB_SSH_LIMITS.connections ||
      unauthenticated.size >= ADB_SSH_LIMITS.unauthenticatedConnections
    ) {
      socket.on('error', () => {});
      socket.destroy();
      return;
    }
    const forwards = new Set<Forward>();
    sockets.add(socket);
    unauthenticated.add(socket);
    const cancelDeadline = clock.after(ADB_SSH_LIMITS.authenticationMs, () => socket.destroy());
    socket.setNoDelay(true);
    // One listener for each waiting channel, which is more than Node expects.
    socket.setMaxListeners(0);
    socket.on('error', () => {});
    socket.on('close', () => {
      cancelDeadline();
      sockets.delete(socket);
      unauthenticated.delete(socket);
      for (const forward of forwards) forward.abort();
    });

    // A server for each connection ties ssh2's connection to the socket it came from.
    const ssh = new ssh2.Server(
      { hostKeys: [hostKey.privateKey], algorithms: ALGORITHMS },
      (connection) => {
        connection.setMaxListeners(0);
        // ssh2 only half-closes after an error, which a hostile client can ignore.
        connection.on('error', () => socket.destroy());
        connection.on('end', () => socket.destroy());

        let attempts = 0;
        connection.on('authentication', (attempt) => {
          if (isEnrolledKey(attempt, enrolled)) attempt.accept();
          else if (++attempts >= ADB_SSH_LIMITS.authenticationAttempts) socket.destroy();
          else attempt.reject(['publickey']);
        });
        connection.on('ready', () => {
          cancelDeadline();
          unauthenticated.delete(socket);
        });

        connection.on('tcpip', (accept, reject, { destIP, destPort }) => {
          const allowed =
            destIP === ADB_RELAY_DESTINATION.host &&
            destPort === ADB_RELAY_DESTINATION.port &&
            openForwards < ADB_SSH_LIMITS.channels;
          const relay = allowed ? tryOpen(openRelay) : undefined;
          if (!relay) return reject();
          openForwards++;
          const forward = joinChannel(
            { channel: accept(), relay, connection, socket, clock },
            () => {
              openForwards--;
              forwards.delete(forward);
            },
          );
          forwards.add(forward);
        });
      },
    );
    ssh.on('error', () => socket.destroy());
    ssh.injectSocket(socket);

    // Added after ssh2 has paused the socket, so this cannot start it early and lose data.
    socket.on('data', () => {
      const flooding = [...forwards].some((f) => f.unreadBytes() > MAX_UNREAD_CHANNEL_BYTES);
      if (flooding || socket.writableLength > MAX_UNSENT_BYTES) socket.destroy();
    });
  };

  const server = createServer(serve);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, address, () => {
      server.off('error', reject);
      // A failure to accept one connection must not end hosting.
      server.on('error', () => {});
      resolve();
    });
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  };
}

function tryOpen(openRelay: () => Duplex | undefined): Duplex | undefined {
  try {
    return openRelay();
  } catch {
    return undefined;
  }
}

interface Forward {
  /** What the guest has sent that the relay has not taken. */
  unreadBytes(): number;
  /** Drops the relay at once, when the connection has gone. */
  abort(): void;
}

interface ForwardParts {
  channel: ServerChannel;
  relay: Duplex;
  connection: Connection;
  socket: Socket;
  clock: Clock;
}

/**
 * Joins an accepted channel to its relay until both have closed, then calls `onDone`
 * once. Waiting for both means a guest cannot hold more relays, or more channels it
 * never finishes closing, than the limit allows.
 */
function joinChannel(
  { channel, relay, connection, socket, clock }: ForwardParts,
  onDone: () => void,
): Forward {
  let channelClosed = false;
  let relayClosed = false;
  let cancelFinish = (): void => {};
  const settle = (): void => {
    if (!channelClosed || !relayClosed) return;
    cancelFinish();
    onDone();
  };

  /**
   * ssh2 reports a write as done once it is encrypted, so this adds the waiting it
   * leaves out: for a socket the guest is not reading, and for a key exchange, when
   * ssh2 queues packets itself and none of the data reaches the socket.
   */
  const toGuest = new Writable({
    write(chunk: Buffer, _encoding, done) {
      const before = socket.bytesWritten;
      channel.write(chunk, (error) => {
        if (error) done(error);
        else if (socket.bytesWritten - before < chunk.length)
          connection.once('rekey', () => done());
        else if (socket.writableNeedDrain) socket.once('drain', () => done());
        else done();
      });
    },
    final(done) {
      channel.end();
      done();
    },
  });

  const guestClosed = (): void => {
    if (channelClosed) return;
    channelClosed = true;
    // What the guest already sent still reaches the server; what comes back has nowhere to go.
    relay.unpipe(toGuest);
    toGuest.destroy();
    relay.resume();
    if (!relayClosed) cancelFinish = clock.after(RELAY_FINISH_MS, () => relay.destroy());
    settle();
  };

  for (const stream of [channel, channel.stderr, relay, toGuest]) stream.on('error', () => {});
  // ssh2 ends stderr as soon as the guest closes the channel. The channel's own 'close'
  // waits until its data is read, which a stuck relay never does.
  channel.stderr.once('finish', guestClosed);
  relay.once('close', () => {
    relayClosed = true;
    if (!relay.readableEnded) {
      toGuest.destroy();
      channel.destroy();
    }
    // Discard the rest, so that the channel can finish closing.
    channel.unpipe(relay);
    channel.resume();
    settle();
  });

  const { outgoing } = channel as unknown as { outgoing?: { packetSize?: number } };
  if (!((outgoing?.packetSize ?? 0) >= MIN_PACKET_SIZE)) {
    socket.destroy();
  } else {
    channel.pipe(relay);
    relay.pipe(toGuest);
  }

  return {
    unreadBytes: () => channel.readableLength,
    abort() {
      relay.destroy();
      guestClosed();
    },
  };
}

/**
 * True for the enrolled key itself, whether the client is asking if the key would do
 * or has signed with it. A signature is always checked against the enrolled key,
 * never against the key the client sent.
 */
function isEnrolledKey(attempt: AuthContext, enrolled: ParsedKey): boolean {
  if (attempt.method !== 'publickey') return false;
  const { key, signature, blob, hashAlgo } = attempt;
  if (key.algo !== enrolled.type || !enrolled.getPublicSSH().equals(key.data)) return false;
  if (signature === undefined) return true;
  return blob !== undefined && enrolled.verify(blob, signature, hashAlgo) === true;
}
