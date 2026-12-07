import { randomBytes } from 'node:crypto';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';

const command = (name: string) => Buffer.from(name, 'latin1').readUInt32LE(0);
const CNXN = command('CNXN');
const AUTH = command('AUTH');
const OPEN = command('OPEN');
const OKAY = command('OKAY');
const CLSE = command('CLSE');
const WRTE = command('WRTE');

// What the server says it accepts, and the version from which checksums are ignored.
const MAX_PAYLOAD = 1024 * 1024;
const VERSION = 0x01000001;

const AUTH_TOKEN = 1;
const AUTH_SIGNATURE = 2;
const AUTH_PUBLIC_KEY = 3;

export interface StubAdbDevice {
  port: number;
  /** Signatures the server offered before it ran out of keys: one per private key it holds. */
  signatures: { token: Buffer; signature: Buffer }[];
  /** Public keys the server then asked the device to approve. */
  offeredPublicKeys: string[];
  /** While false, the device leaves an offered key waiting. Setting it true approves the key. */
  approve(approved: boolean): void;
  /** Drops the current connection, as an unplugged device does. */
  disconnect(): void;
  close(): Promise<void>;
}

/**
 * A device's side of the ADB protocol on host loopback. It refuses every signature
 * until the server offers a public key, then approves it, as a phone's owner would,
 * unless told to wait.
 * Any shell command answers `stub:<service>`, and `exec:bulk` answers `bulk`.
 */
export async function startStubAdbDevice(bulk: Buffer = Buffer.alloc(0)): Promise<StubAdbDevice> {
  const sockets = new Set<Socket>();
  const signatures: StubAdbDevice['signatures'] = [];
  const offeredPublicKeys: string[] = [];
  let approved = true;
  const awaitingApproval = new Set<() => void>();

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const send = (cmd: number, arg0: number, arg1: number, payload: Buffer = Buffer.alloc(0)) => {
      const header = Buffer.alloc(24);
      [cmd, arg0, arg1, payload.length, 0, (cmd ^ 0xffffffff) >>> 0].forEach((word, i) =>
        header.writeUInt32LE(word, i * 4),
      );
      socket.write(Buffer.concat([header, payload]));
    };
    /** What each open stream has still to send, by the server's stream id. */
    const pending = new Map<number, Buffer>();
    const sendNext = (stream: number) => {
      const data = pending.get(stream);
      if (!data) return;
      if (data.length === 0) {
        pending.delete(stream);
        return send(CLSE, stream, stream);
      }
      pending.set(stream, data.subarray(MAX_PAYLOAD));
      send(WRTE, stream, stream, data.subarray(0, MAX_PAYLOAD));
    };
    let token = randomBytes(20);
    const challenge = () => {
      token = randomBytes(20);
      send(AUTH, AUTH_TOKEN, 0, token);
    };
    const handle = (cmd: number, arg0: number, payload: Buffer) => {
      if (cmd === CNXN) challenge();
      else if (cmd === AUTH && arg0 === AUTH_SIGNATURE) {
        signatures.push({ token, signature: payload });
        challenge();
      } else if (cmd === AUTH && arg0 === AUTH_PUBLIC_KEY) {
        offeredPublicKeys.push(payload.toString('latin1').replace(/\0$/, ''));
        const banner = 'device::ro.product.name=stub;ro.product.model=stub;ro.product.device=stub;';
        const connect = () => send(CNXN, VERSION, MAX_PAYLOAD, Buffer.from(banner));
        if (approved) connect();
        else awaitingApproval.add(connect);
      } else if (cmd === OPEN) {
        const service = payload.toString('latin1').replace(/\0$/, '');
        if (service === 'exec:bulk') pending.set(arg0, bulk);
        else if (service.startsWith('shell')) pending.set(arg0, Buffer.from(`stub:${service}\n`));
        else return send(CLSE, 0, arg0);
        send(OKAY, arg0, arg0);
        sendNext(arg0);
      } else if (cmd === OKAY) {
        // The server has taken the last write.
        sendNext(arg0);
      }
    };
    let received = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      while (received.length >= 24) {
        const end = 24 + received.readUInt32LE(12);
        if (received.length < end) return;
        const message = received.subarray(0, end);
        received = received.subarray(end);
        handle(message.readUInt32LE(0), message.readUInt32LE(4), message.subarray(24));
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const disconnect = () => sockets.forEach((socket) => socket.destroy());
  return {
    port: (server.address() as AddressInfo).port,
    signatures,
    offeredPublicKeys,
    approve(value) {
      approved = value;
      if (!approved) return;
      for (const connect of awaitingApproval) connect();
      awaitingApproval.clear();
    },
    disconnect,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        disconnect();
      }),
  };
}
