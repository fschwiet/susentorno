import { once } from 'node:events';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { Duplex, PassThrough } from 'node:stream';
import ssh2, { type Client, type ClientChannel, type ConnectConfig } from 'ssh2';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ADB_SSH_LIMITS,
  startAdbSshListener,
  type AdbSshListener,
} from '../../../src/android/adbSshListener';
import { generateSshKeyPair } from '../../../src/android/sshKeyPair';

const hostKey = generateSshKeyPair('host');
const enrolled = generateSshKeyPair('enrolled');

let listener: AdbSshListener;
let openRelay: () => Duplex | undefined;
let clock: ReturnType<typeof manualClock>;
const clients = new Set<Client>();

/** Nothing elapses until the test says so. */
function manualClock() {
  const pending = new Map<() => void, number>();
  return {
    after(delayMs: number, callback: () => void) {
      pending.set(callback, delayMs);
      return () => void pending.delete(callback);
    },
    elapse() {
      const due = [...pending.keys()];
      pending.clear();
      for (const callback of due) callback();
    },
  };
}

beforeEach(async () => {
  openRelay = () => new PassThrough();
  clock = manualClock();
  listener = await startAdbSshListener({
    address: '127.0.0.1',
    port: 0,
    hostKey,
    forwardingKey: enrolled,
    openRelay: () => openRelay(),
    clock,
  });
});

afterEach(async () => {
  for (const client of clients) client.destroy();
  clients.clear();
  await listener.close();
});

async function connectClient(config: ConnectConfig = {}): Promise<Client> {
  const client = new ssh2.Client();
  clients.add(client);
  client.on('error', () => {});
  const ready = once(client, 'ready');
  client.connect({
    host: '127.0.0.1',
    port: listener.port,
    username: 'guest',
    privateKey: enrolled.privateKey,
    ...config,
  });
  await ready;
  return client;
}

function forward(client: Client, host = 'susentorno-adb', port = 5037): Promise<ClientChannel> {
  return new Promise((resolve, reject) => {
    client.forwardOut('127.0.0.1', 1, host, port, (error, channel) =>
      error ? reject(error) : resolve(channel),
    );
  });
}

async function expectEcho(client: Client, text = 'hello'): Promise<void> {
  const channel = await forward(client);
  channel.write(text);
  expect(String((await once(channel, 'data'))[0])).toBe(text);
  channel.end();
}

/** The methods an abusive client needs from ssh2's internals, to send what its API would not. */
interface RawProtocol {
  _packetRW: {
    write: { allocStart: number; alloc(size: number): Buffer; finalize(packet: Buffer): Buffer };
  };
  _cipher: { encrypt(packet: Buffer): void };
  rekey(): void;
  parse: unknown;
}

const protocolOf = (client: Client) => (client as unknown as { _protocol: RawProtocol })._protocol;

/** Sends one encrypted message exactly as given. */
function sendMessage(client: Client, payload: Buffer): void {
  const { _packetRW, _cipher } = protocolOf(client);
  const packet = _packetRW.write.alloc(payload.length);
  packet.set(payload, _packetRW.write.allocStart);
  _cipher.encrypt(_packetRW.write.finalize(packet));
}

const socketOf = (client: Client) => (client as unknown as { _sock: Socket })._sock;
/** Unlike once(), does not reject for the error that comes first. */
const closeOf = (client: Client) =>
  new Promise<void>((resolve) => client.once('close', () => resolve()));
const uint32 = (value: number) => {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value);
  return buffer;
};
const sshString = (text: string) =>
  Buffer.concat([uint32(Buffer.byteLength(text)), Buffer.from(text)]);

const CHANNEL_OPEN = 90;
const CHANNEL_DATA = 94;
const CHANNEL_EOF = 96;
const CHANNEL_CLOSE = 97;

const openMessage = (window: number, packetSize: number, sender = 500) =>
  Buffer.concat([
    Buffer.from([CHANNEL_OPEN]),
    sshString('direct-tcpip'),
    ...[sender, window, packetSize].map(uint32),
    sshString('susentorno-adb'),
    uint32(5037),
    sshString('127.0.0.1'),
    uint32(1),
  ]);
const dataMessage = (channel: number, data: Buffer) =>
  Buffer.concat([Buffer.from([CHANNEL_DATA]), uint32(channel), uint32(data.length), data]);
const channelMessage = (type: number, channel: number) =>
  Buffer.concat([Buffer.from([type]), uint32(channel)]);

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A relay that produces for as long as it is read, as `cat /dev/zero` would. */
function endlessRelay() {
  const relay = new Duplex({
    read() {
      setImmediate(() => {
        relay.produced += 65536;
        relay.push(Buffer.alloc(65536));
      });
    },
    write: (_chunk, _encoding, done) => done(),
  }) as Duplex & { produced: number };
  relay.produced = 0;
  return relay;
}

describe('the ADB SSH listener', () => {
  it('carries a channel to the relay for the enrolled key', async () => {
    await expectEcho(await connectClient());
  });
});

describe('authentication', () => {
  const refusal = /All configured authentication methods failed/;

  it('refuses another key, a password, and no credential', async () => {
    const other = generateSshKeyPair('other');
    await expect(connectClient({ privateKey: other.privateKey })).rejects.toThrow(refusal);
    await expect(connectClient({ privateKey: undefined, password: 'x' })).rejects.toThrow(refusal);
    await expect(connectClient({ privateKey: undefined })).rejects.toThrow(refusal);
  });

  /** Offers one key's public half and signs with whatever the test gives. */
  const signer = (publicKey: string, sign: (data: Buffer) => Buffer) =>
    ({
      getIdentities: (done: (error: undefined, keys: unknown[]) => void) =>
        done(undefined, [ssh2.utils.parseKey(publicKey)]),
      sign: (_key: unknown, data: Buffer, ...rest: unknown[]) =>
        (rest.at(-1) as (error: undefined, signature: Buffer) => void)(undefined, sign(data)),
    }) as unknown as ssh2.BaseAgent;
  const agentFor = (publicKey: string, sign: (data: Buffer) => Buffer) =>
    Object.assign(
      Object.create(ssh2.BaseAgent.prototype),
      signer(publicKey, sign),
    ) as ssh2.BaseAgent;
  const privateKeyOf = (pair: { privateKey: string }) =>
    [ssh2.utils.parseKey(pair.privateKey)].flat()[0] as ssh2.ParsedKey;

  it('refuses the enrolled public key when the signature is not from its private half', async () => {
    const other = privateKeyOf(generateSshKeyPair('other'));
    let signed = 0;
    const agent = agentFor(enrolled.publicKey, (data) => {
      signed++;
      return other.sign(data) as Buffer;
    });
    await expect(connectClient({ privateKey: undefined, agent })).rejects.toThrow(refusal);
    // The probe passed, so it was the signed request that was refused.
    expect(signed).toBe(1);

    const genuine = agentFor(
      enrolled.publicKey,
      (data) => privateKeyOf(enrolled).sign(data) as Buffer,
    );
    await expectEcho(await connectClient({ privateKey: undefined, agent: genuine }));
  });

  it('refuses another key at the probe, before it signs anything', async () => {
    const other = generateSshKeyPair('other');
    let signed = 0;
    const agent = agentFor(other.publicKey, (data) => {
      signed++;
      return privateKeyOf(other).sign(data) as Buffer;
    });
    await expect(connectClient({ privateKey: undefined, agent })).rejects.toThrow(refusal);
    expect(signed).toBe(0);
  });
});

describe('what an authenticated client may open', () => {
  let client: Client;
  let opened: number;
  beforeEach(async () => {
    opened = 0;
    openRelay = () => {
      opened++;
      return new PassThrough();
    };
    client = await connectClient();
  });
  // Every refusal leaves the connection usable for the one thing it is for.
  afterEach(async () => {
    expect(opened).toBe(0);
    await expectEcho(client);
  });

  it.each([
    ['another host', '127.0.0.1', 5037],
    ['another port', 'susentorno-adb', 5038],
    ['a name that differs only in case', 'SUSENTORNO-ADB', 5037],
    ['a name with a NUL', 'susentorno-adb\0', 5037],
  ])('refuses a channel to %s, and dials nothing', async (_case, host, port) => {
    await expect(forward(client, host, port)).rejects.toThrow(/Channel open failure/);
  });

  it('never dials the address a guest names', async () => {
    let dialled = 0;
    const target = createServer(() => dialled++);
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const { port } = target.address() as AddressInfo;
    await expect(forward(client, '127.0.0.1', port)).rejects.toThrow(/Channel open failure/);
    await pause(50);
    expect(dialled).toBe(0);
    target.close();
  });

  const attempt = (start: (done: (error?: Error | null) => void) => void) =>
    new Promise<void>((resolve, reject) => start((error) => (error ? reject(error) : resolve())));

  it.each<[string, (done: (error?: Error | null) => void) => void]>([
    ['a command', (done) => client.exec('whoami', done)],
    ['a shell', (done) => client.shell(done)],
    ['SFTP', (done) => client.sftp(done)],
    ['another subsystem', (done) => client.subsys('netconf', done)],
    ['X11 forwarding', (done) => client.exec('x', { x11: true }, done)],
    ['agent forwarding', (done) => client.exec('x', { agentForward: true } as object, done)],
    ['reverse forwarding', (done) => client.forwardIn('127.0.0.1', 0, done)],
    ['a Unix socket', (done) => client.openssh_forwardOutStreamLocal('/var/run/docker.sock', done)],
    ['a reverse Unix socket', (done) => client.openssh_forwardInStreamLocal('/tmp/socket', done)],
  ])('refuses %s', async (_case, start) => {
    await expect(attempt(start)).rejects.toThrow();
  });

  it('refuses a tunnel device and an unknown channel type', async () => {
    for (const type of ['tun@openssh.com', 'no-such-type']) {
      const refused = once(socketOf(client), 'data');
      sendMessage(
        client,
        Buffer.concat([
          Buffer.from([CHANNEL_OPEN]),
          sshString(type),
          ...[700, 65536, 32768, 1, 0].map(uint32),
        ]),
      );
      await refused;
    }
  });
});

/** A TCP connection that says nothing unless told to, and never closes first. */
async function connectRaw(): Promise<Socket & { closed_: Promise<unknown> }> {
  const socket = connect({ host: '127.0.0.1', port: listener.port, allowHalfOpen: true });
  socket.on('error', () => {});
  const closed_ = new Promise((resolve) => {
    socket.once('close', resolve);
    socket.once('end', resolve);
  });
  await once(socket, 'connect');
  socket.resume();
  return Object.assign(socket, { closed_ });
}

describe('limits', () => {
  it('holds only so many unauthenticated connections, and frees a place when one ends', async () => {
    const established = await connectClient();
    const idle = [];
    for (let i = 0; i < ADB_SSH_LIMITS.unauthenticatedConnections; i++)
      idle.push(await connectRaw());
    await (
      await connectRaw()
    ).closed_;
    await expect(connectClient()).rejects.toThrow();
    await expectEcho(established);

    idle[0].destroy();
    await pause(50);
    await expectEcho(await connectClient());
    for (const socket of idle) socket.destroy();
  });

  it('closes a connection that does not authenticate in time, and no other', async () => {
    const established = await connectClient();
    const silent = await connectRaw();
    const stalled = await connectRaw();
    stalled.write('SSH-2.0-stalled\r\n');
    await pause(50);
    clock.elapse();
    await Promise.all([silent.closed_, stalled.closed_]);
    await expectEcho(established);
  });

  it('closes a connection that keeps guessing', async () => {
    let attempts = 0;
    const client = new ssh2.Client();
    clients.add(client);
    client.on('error', () => {});
    client.connect({
      host: '127.0.0.1',
      port: listener.port,
      username: 'guest',
      authHandler: (_left, _partial, next) => {
        attempts++;
        next({ type: 'password', username: 'guest', password: String(attempts) });
      },
    });
    await closeOf(client);
    expect(attempts).toBe(ADB_SSH_LIMITS.authenticationAttempts);
  });

  it('holds only so many connections in all', async () => {
    const all = [];
    for (let i = 0; i < ADB_SSH_LIMITS.connections; i++) all.push(await connectClient());
    await expect(connectClient()).rejects.toThrow();
    await expectEcho(all[0]);
  });

  it('holds only so many channels across connections, until each relay has gone', async () => {
    const relays: Duplex[] = [];
    openRelay = () => {
      relays.push(new PassThrough());
      return relays.at(-1);
    };
    const [a, b] = [await connectClient(), await connectClient()];
    const channels = [];
    for (let i = 0; i < ADB_SSH_LIMITS.channels; i++) channels.push(await forward(i % 2 ? a : b));
    await expect(forward(a)).rejects.toThrow(/Channel open failure/);
    expect(relays).toHaveLength(ADB_SSH_LIMITS.channels);

    channels[0].resume().end();
    await once(channels[0], 'close');
    await expectEcho(a);
  });

  it('frees the place of a channel closed while its relay is stuck', async () => {
    // Reads nothing and never finishes, like a server that has hung.
    const stuck = () => new Duplex({ read() {}, write() {} });
    openRelay = stuck;
    const client = await connectClient();
    for (let i = 0; i < ADB_SSH_LIMITS.channels; i++) {
      const channel = await forward(client);
      channel.write(Buffer.alloc(1024 * 1024));
      channel.close();
    }
    await pause(100);
    openRelay = () => new PassThrough();
    await expect(forward(client)).rejects.toThrow(/Channel open failure/);
    clock.elapse();
    await pause(50);
    await expectEcho(client);
  });
});

describe('the relay', () => {
  it('is refused while the server is unavailable, and the listener stays up', async () => {
    openRelay = () => undefined;
    const client = await connectClient();
    await expect(forward(client)).rejects.toThrow(/Channel open failure/);
    openRelay = () => new PassThrough();
    await expectEcho(client);
  });

  it('can fail in any way without ending the connection', async () => {
    const client = await connectClient();
    openRelay = () => {
      throw new Error('spawn failed');
    };
    await expect(forward(client)).rejects.toThrow(/Channel open failure/);

    const failures: ((relay: PassThrough) => void)[] = [
      (relay) => relay.destroy(new Error('docker exec exited with code 1')),
      (relay) => relay.destroy(),
      (relay) => {
        relay.write('partial');
        setImmediate(() => relay.destroy(new Error('broken pipe')));
      },
    ];
    for (const fail of failures) {
      const relay = new PassThrough();
      openRelay = () => relay;
      const channel = await forward(client);
      channel.resume();
      const closed = once(channel, 'close');
      fail(relay);
      await closed;
    }
    openRelay = () => new PassThrough();
    await expectEcho(client);
  });

  it('carries bytes unchanged both ways, with half-close, through a rekey', async () => {
    const sent = Buffer.alloc(24 * 1024 * 1024);
    for (let i = 0; i < sent.length; i++) sent[i] = (i * 31 + (i >> 8)) & 0xff;
    const client = await connectClient();
    const channel = await forward(client);
    const received: Buffer[] = [];
    let rekeyed = false;
    client.on('handshake', () => (rekeyed = true));
    channel.on('data', (chunk: Buffer) => {
      if (received.push(chunk) === 20) protocolOf(client).rekey();
    });
    channel.end(sent);
    await once(channel, 'close');
    expect(rekeyed).toBe(true);
    expect(Buffer.concat(received).equals(sent)).toBe(true);
  });

  it('is closed with the connection that opened it', async () => {
    const relay = endlessRelay();
    openRelay = () => relay;
    const client = await connectClient();
    (await forward(client)).resume();
    await pause(20);
    const closed = once(relay, 'close');
    socketOf(client).resetAndDestroy();
    await closed;
  });
});

describe('abusive clients', () => {
  // Whatever one client did, another is served afterwards.
  afterEach(async () => {
    openRelay = () => new PassThrough();
    await expectEcho(await connectClient());
  });

  it.each<[string, Buffer]>([
    ['HTTP', Buffer.from('GET / HTTP/1.1\r\nHost: x\r\n\r\n')],
    ['an endless identification', Buffer.alloc(100_000, 'S')],
    ['an identification that is not a version', Buffer.from('SSH-9\r\n')],
    [
      'a packet that is too long',
      Buffer.concat([Buffer.from('SSH-2.0-x\r\n'), Buffer.alloc(64, 0xff)]),
    ],
    [
      'a key exchange cut short',
      Buffer.concat([
        Buffer.from('SSH-2.0-x\r\n'),
        uint32(12),
        Buffer.from([4, 20]),
        Buffer.alloc(10),
      ]),
    ],
    [
      'a message out of order',
      Buffer.concat([
        Buffer.from('SSH-2.0-x\r\n'),
        uint32(12),
        Buffer.from([10, 50]),
        Buffer.alloc(10),
      ]),
    ],
  ])('are disconnected at once for sending %s', async (_case, bytes) => {
    const socket = await connectRaw();
    socket.write(bytes);
    await socket.closed_;
    // Keeps its own side open and goes on sending.
    socket.write(bytes);
    await pause(20);
    socket.destroy();
  });

  it('get no answer to raw ADB, only the deadline', async () => {
    const socket = await connectRaw();
    let received = '';
    socket.on('data', (chunk) => (received += String(chunk)));
    socket.write('000chost:devices');
    await pause(50);
    clock.elapse();
    await socket.closed_;
    expect(received).toMatch(/^SSH-2\.0-\S+\r\n$/);
  });

  it('may reset the connection at any point', async () => {
    for (const bytes of ['', 'SSH-2.0-x', 'SSH-2.0-x\r\n']) {
      const socket = await connectRaw();
      if (bytes) socket.write(bytes);
      await pause(10);
      socket.resetAndDestroy();
    }
  });

  it('may send every message type with any contents', async () => {
    let seed = 1;
    const random = (below: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % below;
    };
    for (let type = 0; type < 256; type++) {
      const client = await connectClient();
      (await forward(client)).on('error', () => {});
      for (let i = 0; i < 4; i++) {
        // Mostly small numbers, so that some fields parse and name the open channel.
        const body = Buffer.alloc(random(40)).map(() => (random(4) ? 0 : random(256)));
        sendMessage(client, Buffer.concat([Buffer.from([type]), body]));
      }
      await pause(1);
      client.destroy();
    }
  }, 60_000);

  it('may send on a channel after ending or closing it', async () => {
    for (const last of [CHANNEL_EOF, CHANNEL_CLOSE]) {
      const client = await connectClient();
      await forward(client);
      sendMessage(client, channelMessage(last, 0));
      for (let i = 0; i < 3; i++) sendMessage(client, dataMessage(0, Buffer.from('late')));
      sendMessage(client, channelMessage(CHANNEL_CLOSE, 0));
      sendMessage(client, channelMessage(CHANNEL_CLOSE, 0));
      await pause(20);
    }
  });

  it('are disconnected for a packet size too small to write to', async () => {
    for (const packetSize of [0, 1]) {
      const relay = endlessRelay();
      openRelay = () => relay;
      const client = await connectClient();
      const closed = closeOf(client);
      sendMessage(client, openMessage(0xffffffff, packetSize));
      await closed;
    }
  });

  it('cannot make the host buffer output by not reading it', async () => {
    const relay = endlessRelay();
    openRelay = () => relay;
    const client = await connectClient();
    socketOf(client).pause();
    sendMessage(client, openMessage(0xffffffff, 32768));
    await pause(300);
    const produced = relay.produced;
    expect(produced).toBeGreaterThan(0);
    await pause(700);
    expect(relay.produced).toBe(produced);
  });

  it('cannot make the host buffer output by starting a rekey and not finishing it', async () => {
    const relay = endlessRelay();
    openRelay = () => relay;
    const client = await connectClient();
    sendMessage(client, openMessage(0xffffffff, 32768));
    await pause(20);
    // The server answers a key exchange, then queues everything until the client completes it.
    const protocol = protocolOf(client);
    protocol.parse = () => {};
    protocol.rekey();
    await pause(300);
    const produced = relay.produced;
    expect(produced).toBeGreaterThan(0);
    await pause(700);
    expect(relay.produced).toBe(produced);
  });

  it('are disconnected for sending more than the channel window allows', async () => {
    const relay = new Duplex({ read() {}, write() {} });
    openRelay = () => relay;
    const client = await connectClient();
    await forward(client);
    const closed = closeOf(client);
    const block = Buffer.alloc(32000);
    // An odd length, so the window never lands on exactly zero.
    for (let i = 0; i < 1000; i++) {
      if (socketOf(client).destroyed) break;
      sendMessage(client, dataMessage(0, block.subarray(1)));
      if (i % 20 === 0) await pause(1);
    }
    await closed;
    expect(relay.destroyed).toBe(true);
  });

  it('are disconnected for asking without end and never reading the answers', async () => {
    const client = await connectClient();
    const socket = socketOf(client);
    socket.pause();
    const request = Buffer.concat([Buffer.from([80]), sshString('x'), Buffer.from([1])]);
    const deadline = Date.now() + 20_000;
    // A paused socket reports nothing, so the failed write is how it learns.
    while (!socket.destroyed && Date.now() < deadline) {
      for (let i = 0; i < 2000; i++) sendMessage(client, request);
      await pause(1);
    }
    expect(socket.destroyed).toBe(true);
  }, 30_000);
});

describe('closing the listener', () => {
  it('closes active forwards and refuses new connections', async () => {
    const relay = endlessRelay();
    openRelay = () => relay;
    const client = await connectClient();
    (await forward(client)).resume();
    const idle = await connectRaw();
    const closed = Promise.all([closeOf(client), once(relay, 'close'), idle.closed_]);
    await listener.close();
    await closed;
    await expect(connectClient()).rejects.toThrow(/ECONNREFUSED/);
  });

  it('reports an address it cannot bind', async () => {
    await expect(
      startAdbSshListener({
        address: '127.0.0.1',
        port: listener.port,
        hostKey,
        forwardingKey: enrolled,
        openRelay: () => undefined,
      }),
    ).rejects.toThrow(/EADDRINUSE/);
  });
});
