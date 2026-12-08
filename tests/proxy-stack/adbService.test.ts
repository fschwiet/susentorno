import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import ssh2, { type Client, type ClientChannel } from 'ssh2';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { adbHostRequest } from '../../src/android/adbHostRequest';
import { startAdbService, type AdbService } from '../../src/android/adbService';
import { prepareAdbTools } from '../../src/android/adbTools';
import { saveAndroidAssignment, type AndroidAssignment } from '../../src/android/assignment';
import { createEmulatorTransport } from '../../src/android/emulatorTransport';
import { envPaths } from '../../src/envPaths';
import { envParent } from '../testEnvRoot';
import { startStubAdbDevice, type StubAdbDevice } from './stubAdbDevice';

const BULK = Buffer.alloc(64 * 1024 * 1024);
for (let i = 0; i < BULK.length; i++) BULK[i] = (i * 31 + (i >> 8)) & 0xff;

let cwd: string;
let stub: StubAdbDevice;
let assignment: AndroidAssignment;
let service: AdbService;
let client: Client;
const reports: string[] = [];

async function ownContainers(): Promise<string[]> {
  const filter = `label=susentorno.environment=${cwd}`;
  const { stdout } = await execa('docker', ['ps', '-aq', '--filter', filter]);
  return stdout.split('\n').filter(Boolean);
}

const forward = () =>
  new Promise<ClientChannel>((resolve, reject) => {
    client.forwardOut('127.0.0.1', 1, 'susentorno-adb', 5037, (error, channel) =>
      error ? reject(error) : resolve(channel),
    );
  });

beforeAll(
  async () => {
    cwd = mkdtempSync(join(tmpdir(), 'susentorno-adb-service-'));
    const paths = envPaths(cwd);
    mkdirSync(paths.root);
    await prepareAdbTools({ homedir: join(envParent, 'android-home'), notify: () => {} });
    stub = await startStubAdbDevice(BULK);
    const device = { kind: 'emulator', host: '127.0.0.1', port: stub.port } as const;
    ({ assignment } = saveAndroidAssignment(paths, 'test', device));
    service = await startAdbService(
      {
        paths,
        isolationName: 'test',
        assignment,
        listenAddress: '127.0.0.1',
        port: 0,
        report: (line) => reports.push(line),
      },
      { transport: createEmulatorTransport(device) },
    );
    client = new ssh2.Client();
    client.on('error', () => {});
    client.connect({
      host: '127.0.0.1',
      port: service.port,
      username: 'guest',
      privateKey: assignment.forwardingKey.privateKey,
    });
    await once(client, 'ready');
  },
  // The first run downloads Platform-Tools and the base image.
  10 * 60_000,
);

afterAll(async () => {
  client?.destroy();
  await service?.close();
  await stub?.close();
  const left = await ownContainers();
  if (left.length > 0) await execa('docker', ['rm', '-f', ...left]);
  rmSync(cwd, { recursive: true, force: true });
  expect(left).toEqual([]);
});

/** Waits for a line after the first `from`, and returns how many there are up to it. */
const reaches = async (state: string, from = 0): Promise<number> => {
  const index = () => reports.findIndex((line, i) => i >= from && line.startsWith(state));
  await expect.poll(index, { timeout: 30_000 }).toBeGreaterThanOrEqual(from);
  return index() + 1;
};

// The stub asks for approval each time, as a phone does when it first sees the key.
it('lists the device through an SSH forward', async () => {
  await reaches('ADB ready');
  await expect
    .poll(async () => adbHostRequest(await forward(), 'host:devices'), { timeout: 15_000 })
    .toBe('emulator-5554\tdevice\n');
});

it('carries a large transfer unchanged to a client that stops reading for a while', async () => {
  const channel = await forward();
  channel.write('0012host:transport-any');
  await once(channel, 'data');
  channel.pause();
  channel.write('0009exec:bulk');
  await new Promise((resolve) => setTimeout(resolve, 3000));
  const received: Buffer[] = [];
  channel.on('data', (chunk: Buffer) => received.push(chunk));
  channel.resume();
  await once(channel, 'close');
  const reply = Buffer.concat(received);
  expect(reply.length - 4).toBe(BULK.length);
  expect(reply.subarray(4).equals(BULK)).toBe(true);
});

const listsDevice = () =>
  expect
    .poll(async () => adbHostRequest(await forward(), 'host:devices').catch(String), {
      timeout: 15_000,
    })
    .toBe('emulator-5554\tdevice\n');

it('replaces a server that a client stopped', async () => {
  const [before] = await ownContainers();
  const count = reports.length;
  const channel = await forward();
  channel.on('error', () => {});
  channel.write('0009host:kill');
  const failed = await reaches('ADB service failed, retrying', count);
  expect(reports[count]).toContain('the ADB server exited');
  await reaches('ADB ready', failed);
  const after = await ownContainers();
  expect(after).toHaveLength(1);
  expect(after).not.toContain(before);
  await listsDevice();
});

it('replaces the container when the device drops, and waits for approval if it is asked for', async () => {
  const [before] = await ownContainers();
  const count = reports.length;
  stub.approve(false);
  stub.disconnect();
  const waiting = await reaches('ADB waiting for phone', count);
  expect(await ownContainers()).not.toContain(before);
  const asking = await reaches('ADB awaiting authorization', waiting);
  expect(await adbHostRequest(await forward(), 'host:devices')).toBe(
    'emulator-5554\tunauthorized\n',
  );
  stub.approve(true);
  await reaches('ADB ready', asking);
  await listsDevice();
  expect(await ownContainers()).toHaveLength(1);
});

it('closes an active forward and removes the container when it is closed', async () => {
  expect(await ownContainers()).toHaveLength(1);
  const before = [...reports];
  const channel = await forward();
  // Holds the connection open: the server reports device changes until the client leaves.
  channel.write('0012host:track-devices');
  await once(channel, 'data');
  const disconnected = new Promise<void>((resolve) => client.once('close', () => resolve()));
  await service.close();
  await disconnected;
  expect(await ownContainers()).toEqual([]);
  expect(reports).toEqual(before);
});
