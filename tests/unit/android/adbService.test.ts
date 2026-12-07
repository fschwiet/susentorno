import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, type Duplex } from 'node:stream';
import ssh2, { type Client, type ClientChannel } from 'ssh2';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdbServer, AdbServerEnd } from '../../../src/android/adbServer';
import { startAdbService, type AdbService } from '../../../src/android/adbService';
import { saveAndroidAssignment, type AndroidAssignment } from '../../../src/android/assignment';
import { DeviceUnavailableError } from '../../../src/android/deviceTransport';
import { envPaths } from '../../../src/envPaths';

const EMULATOR = { kind: 'emulator', host: '127.0.0.1', port: 5555 } as const;

let cwd: string;
let assignment: AndroidAssignment;
let service: AdbService;
let reports: string[];
let client: Client | undefined;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'susentorno-adb-service-'));
  mkdirSync(envPaths(cwd).root);
  assignment = saveAndroidAssignment(envPaths(cwd), 'test', EMULATOR).assignment;
  reports = [];
});
afterEach(async () => {
  client?.destroy();
  client = undefined;
  await service.close();
  rmSync(cwd, { recursive: true, force: true });
});

/** A server that echoes, whose end and cleanup the test controls. */
function fakeServer() {
  const relays = new Set<Duplex>();
  let end: (reason: AdbServerEnd) => void;
  const ended = new Promise<AdbServerEnd>((resolve) => (end = resolve));
  const server: AdbServer = {
    containerId: 'fake',
    openConnection() {
      const relay = new PassThrough();
      relays.add(relay);
      return relay;
    },
    ended,
    close: vi.fn(async () => relays.forEach((relay) => relay.destroy())),
  };
  return { server, end: end! };
}

async function start(startServer: () => Promise<AdbServer>): Promise<void> {
  service = await startAdbService(
    {
      paths: envPaths(cwd),
      isolationName: 'test',
      assignment,
      listenAddress: '127.0.0.1',
      port: 0,
      report: (line) => reports.push(line),
    },
    {
      transport: { acquire: () => Promise.reject(new Error('the fake server needs no device')) },
      startServer,
    },
  );
}

async function forward(): Promise<ClientChannel> {
  if (!client) {
    client = new ssh2.Client();
    client.on('error', () => {});
    client.connect({
      host: '127.0.0.1',
      port: service.port,
      username: 'guest',
      privateKey: assignment.forwardingKey.privateKey,
    });
    await once(client, 'ready');
  }
  return new Promise((resolve, reject) => {
    client!.forwardOut('127.0.0.1', 1, 'susentorno-adb', 5037, (error, channel) =>
      error ? reject(error) : resolve(channel),
    );
  });
}

const reported = (text: string) =>
  expect.poll(() => reports.join('\n'), { timeout: 2000 }).toContain(text);

describe('the ADB service', () => {
  it('refuses channels until the server runs, then carries them', async () => {
    const { server } = fakeServer();
    let started: (server: AdbServer) => void;
    await start(() => new Promise((resolve) => (started = resolve)));
    await expect(forward()).rejects.toThrow(/Channel open failure/);

    started!(server);
    await reported('emulator at 127.0.0.1:5555');
    const channel = await forward();
    channel.write('hello');
    expect(String((await once(channel, 'data'))[0])).toBe('hello');
  });

  it.each([
    ['a missing device', new DeviceUnavailableError('could not connect to the emulator')],
    ['a server that does not start', new Error('could not start the ADB container')],
  ])('reports %s, keeps listening, and refuses channels', async (_case, error) => {
    await start(() => Promise.reject(error));
    await reported(error.message);
    await expect(forward()).rejects.toThrow(/Channel open failure/);
    await expect(forward()).rejects.toThrow(/Channel open failure/);
  });

  it.each(['device', 'server'] as const)(
    'closes active forwards and the server when the %s ends, and keeps listening',
    async (component) => {
      const { server, end } = fakeServer();
      await start(async () => server);
      await reported('emulator at');
      const channel = await forward();
      channel.resume();
      const closed = once(channel, 'close');
      end({ component, detail: 'it went away' });
      await closed;
      await reported('it went away');
      expect(server.close).toHaveBeenCalledTimes(1);
      await expect(forward()).rejects.toThrow(/Channel open failure/);
    },
  );

  it('prints nothing a guest could use to control the terminal', async () => {
    const { server, end } = fakeServer();
    await start(async () => server);
    end({
      component: 'server',
      detail: `exited: \u001b[2J\r\n\u009b31mfake line ${'x'.repeat(5000)}`,
    });
    await reported('exited:');
    expect(reports.join('')).not.toMatch(/\p{Cc}/u);
    expect(Math.max(...reports.map((line) => line.length))).toBeLessThan(1000);
  });

  it('closes forwards, the listener, and the server, and does not call that a fault', async () => {
    const { server } = fakeServer();
    await start(async () => server);
    await reported('emulator at');
    (await forward()).resume();
    const disconnected = once(client!, 'close');
    const before = [...reports];
    await service.close();
    await disconnected;
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(reports).toEqual(before);
    client = undefined;
    await expect(forward()).rejects.toThrow(/ECONNREFUSED/);
  });

  it('closes a server that was still starting', async () => {
    const { server } = fakeServer();
    let started: (server: AdbServer) => void;
    await start(() => new Promise((resolve) => (started = resolve)));
    const closing = service.close();
    started!(server);
    await closing;
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(reports).toEqual([]);
  });

  it('reports a container it could not remove, without failing', async () => {
    const { server } = fakeServer();
    vi.mocked(server.close).mockRejectedValue(new Error('could not remove the ADB container x'));
    await start(async () => server);
    await reported('emulator at');
    await service.close();
    expect(reports.join('\n')).toContain('could not remove the ADB container x');
  });
});
