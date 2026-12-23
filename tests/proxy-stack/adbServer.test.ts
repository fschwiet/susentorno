import {
  constants,
  createHash,
  createPrivateKey,
  createPublicKey,
  publicDecrypt,
} from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createConnection, createServer, type AddressInfo, type Server } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execa } from 'execa';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adbHostRequest } from '../../src/android/adbHostRequest';
import { startAdbServer, type AdbServer } from '../../src/android/adbServer';
import { prepareAdbTools, type AdbTools } from '../../src/android/adbTools';
import { saveAndroidAssignment, type AndroidAssignment } from '../../src/android/assignment';
import { openContainerStream } from '../../src/android/containerStream';
import { DeviceUnavailableError, DeviceUnverifiedError } from '../../src/android/deviceTransport';
import { createEmulatorTransport } from '../../src/android/emulatorTransport';
import { createUsbLinuxSide } from '../../src/android/usbLinux';
import { envPaths, type EnvPaths } from '../../src/envPaths';
import { envParent } from '../testEnvRoot';
import { startStubAdbDevice, type StubAdbDevice } from './stubAdbDevice';

const NODE = '/nodejs/bin/node';
// Large enough to fill every buffer between the device and a client that stops reading.
const BULK = Buffer.alloc(64 * 1024 * 1024);
for (let i = 0; i < BULK.length; i++) BULK[i] = (i * 31 + (i >> 8)) & 0xff;

const ADB = ['/opt/adb/adb', '-L', 'localfilesystem:/run/adb/server.sock'];
// The first run downloads Platform-Tools and the base image.
const PREPARE_TIMEOUT_MS = 10 * 60_000;

let cwd: string;
let paths: EnvPaths;
let tools: AdbTools;
let stub: StubAdbDevice;
let assignment: AndroidAssignment;
let server: AdbServer;

const docker = (...args: string[]) => execa('docker', args, { reject: false, all: true });
const inContainer = (...args: string[]) => docker('exec', server.containerId, ...args);
const adb = (...args: string[]) => inContainer(...ADB, ...args);

const start = (device = stub) =>
  startAdbServer({
    paths,
    isolationName: 'test',
    assignment,
    transport: createEmulatorTransport({ kind: 'emulator', host: '127.0.0.1', port: device.port }),
  });

/** This test's own containers, whatever state they are in. */
async function ownContainers(): Promise<string[]> {
  const { stdout } = await docker('ps', '-aq', '--filter', `label=susentorno.environment=${cwd}`);
  return stdout.split('\n').filter(Boolean);
}

/** The server's device list, asked through the host relay. */
async function devices(of = server): Promise<string> {
  return adbHostRequest(of.openConnection(), 'host:devices');
}

beforeAll(async () => {
  cwd = mkdtempSync(join(tmpdir(), 'susentorno-adb-server-'));
  paths = envPaths(cwd);
  mkdirSync(paths.root);
  // Kept between runs, so only the first one downloads the archives.
  const toolsHome = join(envParent, 'android-home');
  tools = await prepareAdbTools({ homedir: toolsHome, notify: () => {} });
  stub = await startStubAdbDevice(BULK);
  assignment = saveAndroidAssignment(paths, 'test', {
    kind: 'emulator',
    host: '127.0.0.1',
    port: stub.port,
  }).assignment;
  server = await start();
}, PREPARE_TIMEOUT_MS);

afterAll(async () => {
  await server?.close();
  await stub?.close();
  const left = await ownContainers();
  if (left.length > 0) await docker('rm', '-f', ...left);
  rmSync(cwd, { recursive: true, force: true });
  expect(left).toEqual([]);
});

describe('the confined ADB server', () => {
  it('lists exactly the assigned device, through the host relay', async () => {
    await expect.poll(() => devices(), { timeout: 15_000 }).toBe('emulator-5554\tdevice\n');
  });

  it('runs a shell command on it, through the host relay', async () => {
    const stream = server.openConnection();
    stream.on('error', () => {});
    stream.write('0012host:transport-any');
    // The server drops a second request sent before it answers the first.
    const [selected] = (await once(stream, 'data')) as [Buffer];
    expect(selected.toString()).toBe('OKAY');
    stream.write('000eshell:echo one');
    let reply = '';
    for await (const chunk of stream) reply += String(chunk);
    expect(reply).toBe('OKAYstub:shell:echo one\n');
  });

  it('loses nothing when a client reads slowly', async () => {
    const stream = server.openConnection();
    stream.write('0012host:transport-any');
    await once(stream, 'data');
    stream.pause();
    stream.write('0009exec:bulk');
    // Long enough for the container's side to fill up and have to wait.
    await new Promise((resolve) => setTimeout(resolve, 5000));
    const received: Buffer[] = [];
    for await (const chunk of stream) received.push(chunk as Buffer);
    const reply = Buffer.concat(received);
    expect(reply.toString('latin1', 0, 4)).toBe('OKAY');
    expect(reply.length - 4).toBe(BULK.length);
    expect(reply.subarray(4).equals(BULK)).toBe(true);
  });

  it.each([
    // Always one whole USB packet, so the device never notices it by itself.
    { length: 512, runs: 3 },
    { length: 4_000_256, runs: 20 },
  ])('finishes every upload of $length bytes', async ({ length, runs }) => {
    await expect.poll(() => devices(), { timeout: 15_000 }).toContain('\tdevice');
    const sent = BULK.subarray(0, length);
    const expected = createHash('sha256').update(sent).digest('hex');
    const service = `exec:sha256 ${length}`;
    for (let run = 1; run <= runs; run++) {
      const stream = server.openConnection();
      stream.on('error', () => {});
      stream.write('0012host:transport-any');
      await once(stream, 'data');
      stream.write(service.length.toString(16).padStart(4, '0') + service);
      const [opened] = (await once(stream, 'data')) as [Buffer];
      expect(opened.toString()).toBe('OKAY');
      stream.write(sent);
      const giveUp = setTimeout(() => stream.destroy(new Error('frozen')), 5000);
      let reply = '';
      try {
        for await (const chunk of stream) reply += String(chunk);
      } catch (error) {
        reply = (error as Error).message;
      }
      clearTimeout(giveUp);
      expect(reply, `upload ${run}`).toBe(expected);
    }
  });

  it('authenticates with the dedicated key and holds no other', () => {
    // The stub refuses each signature, so a second key would have signed too.
    expect(stub.signatures).toHaveLength(1);
    const [{ token, signature }] = stub.signatures;
    const publicKey = createPublicKey(createPrivateKey(assignment.adbKey.privateKey));
    const signed = publicDecrypt(
      { key: publicKey, padding: constants.RSA_PKCS1_PADDING },
      signature,
    );
    expect(signed.subarray(-20)).toEqual(token);
    expect(stub.offeredPublicKeys.map((key) => key.split(' ')[0])).toEqual([
      assignment.adbKey.publicKey,
    ]);
  });

  it('relays bytes unchanged in both directions, with half-close', async () => {
    // Any program will do for the stream itself; this one echoes.
    const echo = [NODE, '-e', 'process.stdin.pipe(process.stdout)'];
    const stream = openContainerStream(server.containerId, echo);
    const sent = BULK.subarray(0, 8 * 1024 * 1024);
    stream.end(sent);
    const received: Buffer[] = [];
    for await (const chunk of stream) received.push(chunk as Buffer);
    expect(Buffer.concat(received).equals(sent)).toBe(true);
  });

  it('opens no host port', async () => {
    const { stdout } = await docker('port', server.containerId);
    expect(stdout).toBe('');
  });
});

describe('the container', () => {
  it('is non-root, without capabilities, privilege escalation, or a writable root', async () => {
    const script = `
      const fs = require('node:fs');
      const status = fs.readFileSync('/proc/1/status', 'utf8');
      const field = (name) => status.match(new RegExp('^' + name + ':\\\\s+(.*)$', 'm'))[1];
      const write = (path) => { try { fs.writeFileSync(path, 'x'); return 'written'; } catch (e) { return e.code; } };
      console.log(JSON.stringify({
        uid: field('Uid').split('\\t')[0], capabilities: [field('CapEff'), field('CapPrm'), field('CapBnd')].map(Number),
        noNewPrivileges: field('NoNewPrivs'), seccomp: field('Seccomp'),
        root: write('/x'), tmp: write('/tmp/x'), home: write('/home/nonroot/x'),
        key: write('/home/nonroot/.android/adbkey'), newKey: write('/home/nonroot/.android/other'),
        keys: fs.readdirSync('/home/nonroot/.android').sort(), usb: fs.existsSync('/dev/bus'),
        interfaces: Object.keys(require('node:os').networkInterfaces()),
      }));`;
    const { stdout } = await inContainer(NODE, '-e', script);
    expect(JSON.parse(stdout)).toEqual({
      uid: '65532',
      capabilities: [0, 0, 0],
      noNewPrivileges: '1',
      seccomp: '2',
      root: 'EROFS',
      tmp: 'EROFS',
      home: 'EROFS',
      key: 'EROFS',
      newKey: 'EROFS',
      keys: ['adbkey', 'adbkey.pub'],
      usb: false,
      interfaces: ['lo'],
    });
  });

  it('has the key files as its only host mount, no device, and no restart policy', async () => {
    const { stdout } = await docker('inspect', server.containerId);
    const [{ HostConfig, Mounts, Config }] = JSON.parse(stdout);
    expect(Mounts).toHaveLength(1);
    expect(Mounts[0]).toMatchObject({ Type: 'bind', RW: false });
    expect(Mounts[0].Destination).toBe('/home/nonroot/.android');
    expect(HostConfig.Devices ?? []).toEqual([]);
    expect(HostConfig.Privileged).toBe(false);
    expect(HostConfig.RestartPolicy.Name).toBe('no');
    expect(Config.Labels).toMatchObject({
      'susentorno.environment': dirname(paths.root),
      'susentorno.adb-isolation': 'isolation-test',
      'susentorno.adb-device': `emulator:127.0.0.1:${stub.port}`,
    });
  });
});

describe('from inside the container', () => {
  let hostService: Server;
  let hostPort: number;
  let peer: string;
  /** Each target with whether a container on Docker's ordinary network is expected to reach it. */
  let targets: { name: string; host: string; port: number; control: boolean }[];

  const probe = (host: string, port: number) => `
    const socket = require('node:net').connect({ host: '${host}', port: ${port}, timeout: 3000 });
    const done = (result) => { console.log(result); process.exit(); };
    socket.on('connect', () => done('connected'));
    socket.on('timeout', () => done('timeout'));
    socket.on('error', (e) => done(e.code));`;

  beforeAll(async () => {
    hostService = createServer((socket) => {
      socket.on('error', () => {});
      socket.end();
    });
    await new Promise<void>((resolve) => hostService.listen(0, '0.0.0.0', resolve));
    hostPort = (hostService.address() as AddressInfo).port;

    const listen = `require('node:net').createServer((s) => s.end()).listen(8080)`;
    const label = `susentorno.environment=${cwd}`;
    const run = await docker(
      ...['run', '-d', '--label', label, '--entrypoint', NODE, tools.image, '-e', listen],
    );
    peer = run.stdout.trim();
    const bridge = JSON.parse((await docker('inspect', peer)).stdout)[0].NetworkSettings.Networks
      .bridge;
    const resolve = `require('node:dns').lookup('host.docker.internal', { family: 4 }, (e, a) => console.log(a))`;
    const hostAddress = (await docker('exec', peer, NODE, '-e', resolve)).stdout.trim();
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((address) => address?.family === 'IPv4' && !address.internal)!.address;
    targets = [
      { name: 'a host service', host: hostAddress, port: hostPort, control: true },
      {
        name: 'a host service by name',
        host: 'host.docker.internal',
        port: hostPort,
        control: true,
      },
      { name: "the host's network address", host: lan, port: hostPort, control: true },
      { name: 'a peer container', host: bridge.IPAddress, port: 8080, control: true },
      { name: "Docker's gateway", host: bridge.Gateway, port: 80, control: false },
      { name: 'the internet', host: '1.1.1.1', port: 443, control: false },
    ];
  });
  afterAll(async () => {
    if (peer) await docker('rm', '-f', peer);
    await new Promise((resolve) => hostService.close(resolve));
  });

  it('host services, peers, the LAN, and the internet are unreachable', async () => {
    for (const { name, host, port, control } of targets) {
      if (control) {
        const reached = await docker('exec', peer, NODE, '-e', probe(host, port));
        expect(reached.stdout, `${name}, from an ordinary container`).toBe('connected');
      }
      const { stdout } = await inContainer(NODE, '-e', probe(host, port));
      expect(stdout, name).toMatch(/^(ENETUNREACH|EAI_AGAIN|ENOTFOUND)$/);
    }
  });

  it('adb connect reaches nothing, over IP or vsock', async () => {
    for (const { name, host, port } of targets) {
      const { all } = await adb('connect', `${host}:${port}`);
      expect(all, name).toMatch(/Network is unreachable|failed to resolve host/);
    }
    // CID 2 is the machine under the container's kernel. No network namespace covers it.
    expect((await adb('connect', 'vsock:2:5555')).all).toContain('could not open vsock socket');
    expect(await devices()).toBe('emulator-5554\tdevice\n');
  });

  it('adb forward listens only on the container’s own loopback', async () => {
    const { stdout } = await adb('forward', 'tcp:0', 'tcp:1');
    const port = Number(stdout);
    expect(port).toBeGreaterThan(0);
    expect((await inContainer(NODE, '-e', probe('127.0.0.1', port))).stdout).toBe('connected');

    const addresses = Object.values(networkInterfaces())
      .flat()
      .filter((address) => address?.family === 'IPv4')
      .map((address) => address!.address);
    expect(addresses).toContain('127.0.0.1');
    for (const host of addresses) {
      const reached = await new Promise<boolean>((resolve) => {
        const socket = createConnection({ host, port, timeout: 2000 });
        const done = (result: boolean) => {
          socket.destroy();
          resolve(result);
        };
        socket.once('connect', () => done(true));
        socket.once('timeout', () => done(false));
        socket.once('error', () => done(false));
      });
      expect(reached, host).toBe(false);
    }
    expect((await docker('port', server.containerId)).stdout).toBe('');
  });
});

describe('the end of an ADB server', () => {
  it('leaves no relay behind when a connection is abandoned', async () => {
    const script = `
      const fs = require('node:fs');
      const commands = fs.readdirSync('/proc').filter((pid) => /^\\d+$/.test(pid) && pid !== String(process.pid)).map((pid) => {
        try { return fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8'); } catch { return ''; }
      });
      console.log(commands.filter((c) => c.includes('serverRelay')).length);`;
    const relays = async () => Number((await inContainer(NODE, '-e', script)).stdout);
    const stream = server.openConnection();
    stream.on('error', () => {});
    // Holds the connection open: the server reports device changes until the client leaves.
    stream.write('0012host:track-devices');
    await once(stream, 'data');
    // The server's own report on its device holds the other one.
    expect(await relays()).toBe(2);
    stream.destroy();
    await expect.poll(relays, { timeout: 10_000 }).toBe(1);
  });

  it('reports a lost device, and closing removes the container', async () => {
    const device = await startStubAdbDevice();
    try {
      const own = await start(device);
      await expect.poll(() => devices(own), { timeout: 15_000 }).toContain('\tdevice');
      device.disconnect();
      expect(await own.ended).toMatchObject({ component: 'device' });
      await own.close();
      expect((await docker('inspect', own.containerId)).exitCode).not.toBe(0);
    } finally {
      await device.close();
    }
  });

  it('reports a server that a client stopped', async () => {
    const device = await startStubAdbDevice();
    const own = await start(device);
    try {
      const stream = own.openConnection();
      stream.on('error', () => {});
      stream.write('0009host:kill');
      expect(await own.ended).toMatchObject({ component: 'server' });
      const state = await docker('inspect', '-f', '{{.State.Running}}', own.containerId);
      expect(state.stdout).toBe('false');
    } finally {
      await own.close();
      await device.close();
    }
  });

  it('starts no container for an absent device', async () => {
    const device = await startStubAdbDevice();
    await device.close();
    const before = await ownContainers();
    await expect(start(device)).rejects.toThrow(DeviceUnavailableError);
    expect(await ownContainers()).toEqual(before);
  });
});

describe('serving a phone that must be checked', () => {
  it('discards the container, and lets go of the device, when it is not the assigned one', async () => {
    let released = 0;
    const before = await ownContainers();
    const transport = {
      acquire: async () => ({
        lost: new Promise<string>(() => {}),
        connect() {
          throw new DeviceUnverifiedError('the assigned phone is now at another node');
        },
        async release() {
          released++;
        },
      }),
    };
    await expect(
      startAdbServer({ paths, isolationName: 'test', assignment, transport }),
    ).rejects.toThrow(DeviceUnverifiedError);
    expect(released).toBe(1);
    expect(await ownContainers()).toEqual(before);
  });

  it('runs the USB watcher in the real container, which finds no such phone', async () => {
    const { stdout } = await inContainer(
      NODE,
      '/opt/susentorno/usbWatch.mjs',
      'NOSUCHPHONE',
      '/dev/bus/usb/001/002',
    );
    expect(stdout.trim()).toBe('unverified the assigned serial is no longer attached');
  });

  it('lists the USB devices of the Linux side from a container that is given none', async () => {
    // Docker Desktop's kernel has none until something is attached, and then lists them.
    const devices = await createUsbLinuxSide().listDevices();
    const node = /^\/dev\/bus\/usb\/\d{3}\/\d{3}$/;
    expect(devices.every((device) => node.test(device.node))).toBe(true);
  });
});
