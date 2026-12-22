import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, type Duplex } from 'node:stream';
import ssh2, { type Client, type ClientChannel } from 'ssh2';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AdbDeviceState } from '../../../src/android/adbDeviceTracker';
import type { AdbServer, AdbServerEnd, AdbServerOptions } from '../../../src/android/adbServer';
import { startAdbService, type AdbService } from '../../../src/android/adbService';
import {
  saveAndroidAssignment,
  type AndroidAssignment,
  type AssignedDevice,
} from '../../../src/android/assignment';
import { AdbImageMissingError } from '../../../src/android/adbToolsError';
import {
  DeviceAttachError,
  DeviceUnavailableError,
  DeviceUnverifiedError,
  type DeviceTransport,
} from '../../../src/android/deviceTransport';
import { createUsbTransport } from '../../../src/android/usbTransport';
import { createUsbipd } from '../../../src/android/usbipd';
import { fakeUsbipd, GUID_A, HELD_ATTACH_OUTPUT, OTHER_ATTACH_FAILURE, PIXEL } from './fakeUsbipd';
import { envPaths } from '../../../src/envPaths';

const EMULATOR = { kind: 'emulator', host: '127.0.0.1', port: 5555 } as const;
const MINUTE = 60_000;

let cwd: string;
let assignment: AndroidAssignment;
let service: AdbService | undefined;
let reports: string[];
let client: Client | undefined;
let clock: ReturnType<typeof manualClock>;
let host: ReturnType<typeof fakeHost>;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'susentorno-adb-service-'));
  mkdirSync(envPaths(cwd).root);
  reports = [];
  clock = manualClock();
  host = fakeHost();
});
afterEach(async () => {
  client?.destroy();
  client = undefined;
  await service?.close();
  service = undefined;
  rmSync(cwd, { recursive: true, force: true });
});

/** Lets everything that does not wait for the clock happen. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** Time passes only when the test says so. */
function manualClock() {
  let now = 0;
  const pending = new Set<{ at: number; callback: () => void }>();
  return {
    after(delayMs: number, callback: () => void) {
      const timer = { at: now + delayMs, callback };
      pending.add(timer);
      return () => void pending.delete(timer);
    },
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        await settle();
        const [next] = [...pending].filter(({ at }) => at <= end).sort((a, b) => a.at - b.at);
        if (!next) break;
        pending.delete(next);
        now = next.at;
        next.callback();
      }
      now = end;
      await settle();
    },
  };
}

/** A machine with a device and Docker, whose condition the test sets. */
function fakeHost() {
  const state = {
    /** What the next attempt to start a server meets, besides a working device. */
    problem: undefined as Error | undefined,
    /** What a new server says about its device at once. */
    deviceState: 'ready' as AdbDeviceState | undefined,
    closeProblem: undefined as Error | undefined,
    cleanupProblem: undefined as Error | undefined,
    /** Holds back a server that is starting. */
    gate: Promise.resolve(),
    /** Starts, closes, and cleanups, in order. */
    events: [] as string[],
    starts: () => state.events.filter((event) => event === 'start').length,
    say: (_state: AdbDeviceState): void => {},
    end: (_end: AdbServerEnd): void => {},
    async startServer({ onDeviceState }: AdbServerOptions): Promise<AdbServer> {
      state.events.push('start');
      await state.gate;
      if (state.problem) throw state.problem;
      const relays = new Set<Duplex>();
      state.say = onDeviceState!;
      if (state.deviceState) onDeviceState!(state.deviceState);
      return {
        containerId: 'fake',
        // Echoes.
        openConnection() {
          const relay = new PassThrough();
          relays.add(relay);
          return relay;
        },
        ended: new Promise((resolve) => (state.end = resolve)),
        async close() {
          state.events.push('close');
          relays.forEach((relay) => relay.destroy());
          if (state.closeProblem) throw state.closeProblem;
        },
      };
    },
    async removeLeftovers() {
      state.events.push('clean up');
      if (state.cleanupProblem) throw state.cleanupProblem;
    },
  };
  return state;
}

async function start(
  device: AssignedDevice = EMULATOR,
  transport: DeviceTransport = {
    acquire: () => Promise.reject(new Error('the fake server needs no device')),
  },
): Promise<void> {
  assignment = saveAndroidAssignment(envPaths(cwd), 'test', device).assignment;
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
      transport,
      startServer: host.startServer,
      removeLeftovers: host.removeLeftovers,
      clock,
    },
  );
  await settle();
}

async function forward(): Promise<ClientChannel> {
  if (!client) {
    client = new ssh2.Client();
    client.on('error', () => {});
    client.connect({
      host: '127.0.0.1',
      port: service!.port,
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

const STATES =
  /waiting for phone|phone unverified|awaiting authorization|ready|service failed, retrying|service stopped/;
/** The state named first in each line printed so far. */
const states = () => reports.map((line) => STATES.exec(line)?.[0] ?? line);

const serverExit = (): AdbServerEnd => ({
  component: 'server',
  detail: 'the ADB server exited with code 0',
});
const deviceLoss = (): AdbServerEnd => ({ component: 'device', detail: 'it was unplugged' });

/** Lets a server that is up end, and the clock run until the next one is. */
async function failAndRestart(): Promise<void> {
  const before = host.starts();
  host.end(serverExit());
  for (let waited = 0; host.starts() === before; waited += 500) {
    expect(waited).toBeLessThan(2 * MINUTE);
    await clock.advance(500);
  }
}

describe('what the ADB service reports', () => {
  it.each([
    ['a missing device', new DeviceUnavailableError('no answer'), 'waiting for phone', /Reconnect/],
    ['an unverified one', new DeviceUnverifiedError('two match'), 'phone unverified', /Reconnect/],
    ['a fault', new Error('no container'), 'service failed, retrying', /No action is needed yet/],
  ])('names %s, the assignment, and what to do', async (_case, problem, state, action) => {
    host.problem = problem;
    await start({ kind: 'usb', serial: 'SERIAL1' });
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain(state);
    expect(reports[0]).toContain('USB phone SERIAL1');
    expect(reports[0]).toContain(problem.message);
    expect(reports[0]).toMatch(action);
  });

  it('asks for approval, then says when the device is ready', async () => {
    host.deviceState = 'not answering';
    await start();
    expect(reports).toEqual([]);
    host.say('unauthorized');
    host.say('ready');
    expect(states()).toEqual(['awaiting authorization', 'ready']);
    expect(reports[0]).toMatch(/emulator at 127\.0\.0\.1:5555.*approve/);
    expect(reports[1]).toContain('emulator at 127.0.0.1:5555');
  });

  it('follows approval that is withdrawn', async () => {
    await start();
    host.say('unauthorized');
    expect(states()).toEqual(['ready', 'awaiting authorization']);
  });

  it('prints one line for a state however often it recurs', async () => {
    host.problem = new DeviceUnavailableError('no answer');
    await start();
    await clock.advance(10 * MINUTE);
    expect(host.starts()).toBeGreaterThan(10);
    expect(states()).toEqual(['waiting for phone']);

    host.problem = undefined;
    await clock.advance(MINUTE);
    host.say('ready');
    host.say('not answering');
    host.say('ready');
    expect(states()).toEqual(['waiting for phone', 'ready']);
  });

  it('prints nothing a guest could use to control the terminal', async () => {
    await start();
    host.end({
      component: 'server',
      detail: `exited: \u001b[2J\r\n\u009b31mfake line ${'x'.repeat(5000)}`,
    });
    await settle();
    expect(reports.at(-1)).toContain('exited:');
    expect(reports.join('')).not.toMatch(/\p{Cc}/u);
    expect(Math.max(...reports.map((line) => line.length))).toBeLessThan(1000);
  });
});

describe('access through the ADB service', () => {
  it('is refused until the server runs, then carried', async () => {
    let open!: () => void;
    host.gate = new Promise((resolve) => (open = resolve));
    await start();
    await expect(forward()).rejects.toThrow(/Channel open failure/);

    open();
    await settle();
    const channel = await forward();
    channel.write('hello');
    expect(String((await once(channel, 'data'))[0])).toBe('hello');
  });

  it('reaches a server whose device awaits approval, so the guest can see that', async () => {
    host.deviceState = 'unauthorized';
    await start();
    (await forward()).destroy();
  });

  it.each([
    ['device', deviceLoss(), 'waiting for phone'],
    ['server', serverExit(), 'service failed, retrying'],
  ])('closes when the %s is lost, and returns in the same run', async (_case, end, state) => {
    await start();
    const channel = await forward();
    channel.resume();
    const closed = once(channel, 'close');
    host.problem = new DeviceUnavailableError('no answer');
    host.end(end);
    await closed;
    await settle();
    expect(reports.at(-1)).toContain(end.detail);
    expect(reports.at(-1)).toContain(state);
    await expect(forward()).rejects.toThrow(/Channel open failure/);

    host.problem = undefined;
    await clock.advance(MINUTE);
    expect(reports.at(-1)).toContain('ready');
    (await forward()).destroy();
  });
});

describe('a lost device', () => {
  it('has its container removed before the next attempt', async () => {
    await start();
    host.end(deviceLoss());
    await clock.advance(MINUTE);
    expect(host.events).toEqual(['clean up', 'start', 'close', 'start']);
  });

  it('is not attached again while its container may remain', async () => {
    await start();
    host.closeProblem = new Error('could not remove the ADB container x');
    host.cleanupProblem = new Error('could not look for ADB containers');
    host.end(deviceLoss());
    await clock.advance(5_000);
    expect(host.starts()).toBe(1);
    expect(reports.at(-1)).toContain('service failed, retrying');
    expect(reports.at(-1)).toContain('could not remove the ADB container x');

    host.closeProblem = host.cleanupProblem = undefined;
    await clock.advance(MINUTE);
    expect(host.starts()).toBe(2);
    expect(host.events.slice(-2)).toEqual(['clean up', 'start']);
    expect(reports.at(-1)).toContain('ready');
  });

  it('includes one that stays connected without answering', async () => {
    await start();
    host.say('not answering');
    host.deviceState = 'not answering';
    await clock.advance(20_000);
    expect(host.starts()).toBe(1);
    await clock.advance(MINUTE);
    expect(host.starts()).toBeGreaterThan(1);
    expect(states()).toEqual(['ready', 'waiting for phone']);
    expect(reports.at(-1)).toContain('does not answer');

    host.deviceState = 'ready';
    await clock.advance(MINUTE);
    expect(reports.at(-1)).toContain('ready');
  });
});

describe('the next action for a missing phone', () => {
  it("can be the problem's own, such as running android-setup, and changes the line when it changes", async () => {
    host.problem = new DeviceUnavailableError('connected but not shared', {
      action:
        "Run 'susentorno android-setup --isolation-name test' to share it. Access then returns by itself",
    });
    await start();
    expect(reports[0]).toContain('waiting for phone');
    expect(reports[0]).toContain(
      "Run 'susentorno android-setup --isolation-name test' to share it",
    );
    expect(reports[0]).not.toContain('Reconnect it');

    // The same state with the ordinary action is a change the operator needs to see.
    host.problem = new DeviceUnavailableError('no connected USB device has the serial');
    await clock.advance(10_000);
    expect(reports).toHaveLength(2);
    expect(reports[1]).toContain(
      'Reconnect it, and unlock it if needed. Access then returns by itself',
    );
  });
});

/** A phone that usbipd-win shows, and the transport that attaches it. */
function usbPhone() {
  const usb = fakeUsbipd([{ ...PIXEL, PersistedGuid: GUID_A }]);
  const record: string[] = [];
  const run = usb.run;
  usb.run = async (args) => {
    const result = await run(args);
    if (args[0] === 'attach' && result.exitCode === 0) attached = true;
    if (args[0] === 'detach') attached = false;
    return result;
  };
  let attached = false;
  let offersAdb = true;
  const transport = createUsbTransport({
    serial: '0A1B2C3D4E5F',
    isolationName: 'test',
    usb: createUsbipd((args) => usb.run(args)),
    linux: {
      listDevices: async () =>
        attached
          ? [{ serial: '0A1B2C3D4E5F', node: '/dev/bus/usb/001/004', hasAdbInterface: offersAdb }]
          : [],
      grantNode: async () => {},
    },
    record: { save: () => void record.push('save'), clear: () => void record.push('clear') },
    clock,
  });
  return {
    usb,
    record,
    transport,
    isAttached: () => attached,
    setAttached: (value: boolean) => void (attached = value),
    setOffersAdb: (value: boolean) => void (offersAdb = value),
  };
}

/** A server start that first gets the phone from the transport, as the real one does. */
const startThroughTransport = (transport: DeviceTransport): void => {
  const inner = host.startServer;
  host.startServer = async (options) => {
    const device = await transport.acquire();
    try {
      return await inner(options);
    } catch (error) {
      await device.release();
      throw error;
    }
  };
};

describe('a phone held by another Windows program', () => {
  const USB_PHONE = { kind: 'usb', serial: '0A1B2C3D4E5F' } as const;

  const BUSY_LINE = 'WSL usbip: error: Attach Request for 1-1 failed - Device busy (exported)';
  const lines = HELD_ATTACH_OUTPUT.split('\n');
  // As seen on a physical host: the two output streams join with no newline between them.
  const runTogether = lines.filter((line) => line !== BUSY_LINE).join('\n') + BUSY_LINE;

  it.each([
    ['as captured', HELD_ATTACH_OUTPUT],
    ['with its cause run on to another line', runTogether],
    ['with another line run on to its cause', lines.join('')],
  ])('waits as an absent phone does, quoting only the cause, %s', async (_case, output) => {
    const { usb, transport, record, isAttached } = usbPhone();
    usb.attachExit = 1;
    usb.attachOutput = output;
    startThroughTransport(transport);
    await start(USB_PHONE, transport);
    expect(reports).toEqual([
      'ADB waiting for phone (USB phone 0A1B2C3D4E5F): the phone is in use by another Windows ' +
        `program: ${BUSY_LINE}. Close that program (a host adb.exe server, for example with ` +
        '`adb kill-server`, Android Studio, or a phone manager). Access then returns by itself.',
    ]);
    expect(isAttached()).toBe(false);
    expect(record.at(-1)).toBe('clear');
  });

  it('quotes nothing from usbipd when no line names the cause', async () => {
    const { usb, transport } = usbPhone();
    usb.attachExit = 1;
    usb.attachOutput = lines.filter((line) => line !== BUSY_LINE).join('\n');
    startThroughTransport(transport);
    await start(USB_PHONE, transport);
    expect(states()).toEqual(['waiting for phone']);
    expect(reports[0]).toContain(
      'the phone is in use by another Windows program. Close that program',
    );
    expect(reports[0]).not.toContain('usbipd:');
    expect(reports[0]).not.toContain('--force');
  });

  it('never stops however long it is held, and is ready by itself once it is let go', async () => {
    const { usb, transport } = usbPhone();
    usb.attachExit = 1;
    usb.attachOutput = HELD_ATTACH_OUTPUT;
    startThroughTransport(transport);
    await start(USB_PHONE, transport);
    await clock.advance(5 * MINUTE);
    expect(states()).toEqual(['waiting for phone']);
    expect(reports.join('\n')).not.toContain('service stopped');
    const attempts = host.starts();

    usb.attachExit = 0;
    await clock.advance(10_000);
    expect(states()).toEqual(['waiting for phone', 'ready']);
    expect(host.starts()).toBe(attempts + 1);
  });
});

describe('a phone that offers no ADB interface', () => {
  it('waits, saying USB debugging may be off, uses no restart, and is ready once it is on', async () => {
    const { transport, isAttached, setOffersAdb } = usbPhone();
    setOffersAdb(false);
    startThroughTransport(transport);
    await start({ kind: 'usb', serial: '0A1B2C3D4E5F' }, transport);
    expect(states()).toEqual(['waiting for phone']);
    expect(reports[0]).toContain('USB debugging may be off');
    expect(reports[0]).toContain('Turn on USB debugging in Developer options');
    expect(isAttached()).toBe(false);

    await clock.advance(5 * MINUTE);
    expect(states()).toEqual(['waiting for phone']);
    expect(reports.join('\n')).not.toContain('service failed');
    expect(reports.join('\n')).not.toContain('service stopped');

    setOffersAdb(true);
    await clock.advance(10_000);
    expect(states()).toEqual(['waiting for phone', 'ready']);
  });
});

describe('an attachment that closes at once', () => {
  it('is waiting for the phone, then ready on the next attempt, without using a restart', async () => {
    const { usb, transport, setAttached } = usbPhone();
    const run = usb.run;
    let closeNext = true;
    usb.run = async (args) => {
      const result = await run(args);
      if (args[0] === 'attach' && closeNext) {
        closeNext = false;
        // The connection closes at once: Windows shows the phone not attached.
        usb.devices = usb.devices.map((d) => ({ ...d, ClientIPAddress: null }));
        // And the Linux side never lists it.
        setAttached(false);
      }
      return result;
    };
    startThroughTransport(transport);
    await start({ kind: 'usb', serial: '0A1B2C3D4E5F' }, transport);
    expect(states()).toEqual(['waiting for phone']);
    expect(reports[0]).toMatch(/closed/i);
    expect(reports[0]).not.toContain('may not be the assigned phone');
    expect(reports[0]).toMatch(/tries again by itself/i);

    await clock.advance(10_000);
    expect(states()).toEqual(['waiting for phone', 'ready']);
    expect(reports.join('\n')).not.toContain('service failed');
  });
});

describe('a phone that Windows stops listing during an attach', () => {
  it.each([
    ['the attach fails', 1],
    ['it is awaited on the Linux side', 0],
  ])('says so when %s, then that no device is there, using no restart', async (_case, exit) => {
    const { usb, transport, setAttached } = usbPhone();
    usb.attachExit = exit;
    const run = usb.run;
    usb.run = async (args) => {
      if (args[0] === 'attach') usb.devices = [];
      const result = await run(args);
      // And the Linux side never lists it.
      if (args[0] === 'attach') setAttached(false);
      return result;
    };
    startThroughTransport(transport);
    await start({ kind: 'usb', serial: '0A1B2C3D4E5F' }, transport);
    expect(reports).toEqual([
      'ADB waiting for phone (USB phone 0A1B2C3D4E5F): Windows stopped listing the phone while ' +
        'it was being attached. Hosting tries again by itself. Reconnect the phone if this keeps ' +
        'happening.',
    ]);

    await clock.advance(5 * MINUTE);
    expect(states()).toEqual(['waiting for phone', 'waiting for phone']);
    expect(reports[1]).toContain('no connected USB device has the serial 0A1B2C3D4E5F');
  });
});

describe('a failed attach that is not a held phone', () => {
  it('is a fault that quotes the error line and names the attach as the component', async () => {
    const { usb, transport } = usbPhone();
    usb.attachExit = 1;
    usb.attachOutput = OTHER_ATTACH_FAILURE.join('\n');
    startThroughTransport(transport);
    await start({ kind: 'usb', serial: '0A1B2C3D4E5F' }, transport);
    await clock.advance(5 * MINUTE);
    expect(states()).toEqual(['service failed, retrying', 'service stopped']);
    for (const line of reports) {
      expect(line).toContain('tcp connect');
      expect(line).not.toContain('Detected networking');
    }
    expect(reports[1]).toMatch(/failing component: attaching the phone\./);
    expect(reports[1]).not.toContain('starting the ADB container');
  });

  it('keeps the whole report line within the service limit, cutting the quoted reason and not the action', async () => {
    const { usb, transport } = usbPhone();
    usb.attachExit = 1;
    usb.attachOutput = Array.from(
      { length: 6 },
      (_, i) =>
        `usbipd: error: failure ${i} ${'e'.repeat(300)}\nusbipd: warning: caution ${i} ${'w'.repeat(300)}`,
    ).join('\n');
    startThroughTransport(transport);
    await start({ kind: 'usb', serial: '0A1B2C3D4E5F' }, transport);
    await clock.advance(5 * MINUTE);
    expect(reports.length).toBeGreaterThan(0);
    for (const line of reports) {
      expect(line.length).toBeLessThanOrEqual(500);
    }
    expect(reports[0]).toMatch(/No action is needed yet\.$/);
    expect(reports[1]).toMatch(
      /failing component: attaching the phone\..*restart run-hosting with --android\.$/,
    );
    expect(reports[0]).toContain('failure 0');
  });

  it('names the attach for any attach error thrown while starting', async () => {
    host.problem = new DeviceAttachError('usbipd could not attach bus ID 2-3');
    await start();
    await clock.advance(5 * MINUTE);
    expect(reports.at(-1)).toMatch(/failing component: attaching the phone\./);
  });
});

describe('a failing service', () => {
  it('is restarted 5 times with increasing delay, then stops and names the failure', async () => {
    host.problem = new Error('could not start the ADB container: no space');
    await start();
    const delays: number[] = [];
    while (host.starts() < 6) {
      const before = host.starts();
      let waited = 0;
      while (host.starts() === before) {
        await clock.advance(500);
        waited += 500;
        expect(waited).toBeLessThan(5 * MINUTE);
      }
      delays.push(waited);
    }
    expect(delays).toHaveLength(5);
    expect(delays).toEqual([...new Set(delays)].sort((a, b) => a - b));

    expect(states()).toEqual(['service failed, retrying', 'service stopped']);
    expect(reports[1]).toContain('emulator at 127.0.0.1:5555');
    expect(reports[1]).toContain('could not start the ADB container: no space');
    expect(reports[1]).toMatch(/restart run-hosting with --android/);

    // Even if the cause goes away.
    host.problem = undefined;
    await clock.advance(60 * MINUTE);
    expect(host.starts()).toBe(6);
    expect(reports).toHaveLength(2);
    await expect(forward()).rejects.toThrow(/Channel open failure/);
  });

  it('names the container start when that keeps failing', async () => {
    host.problem = new Error('could not start the ADB container: no space');
    await start();
    await clock.advance(5 * MINUTE);
    expect(reports.at(-1)).toContain('service stopped');
    expect(reports.at(-1)).toMatch(/failing component: starting the ADB container/);
    expect(reports.at(-1)).toContain('no space');
  });

  it('names the ADB server when it keeps exiting', async () => {
    host.deviceState = undefined;
    await start();
    for (let i = 0; i < 5; i++) await failAndRestart();
    host.end(serverExit());
    await settle();
    expect(reports.at(-1)).toContain('service stopped');
    expect(reports.at(-1)).toMatch(/failing component: the ADB server\b/);
  });

  it('names the removal of the container when that is what keeps failing', async () => {
    host.deviceState = undefined;
    host.closeProblem = new Error('could not remove the ADB container x');
    await start();
    for (let i = 0; i < 6; i++) {
      host.end(deviceLoss());
      await clock.advance(2 * MINUTE);
    }
    expect(reports.at(-1)).toContain('service stopped');
    expect(reports.at(-1)).toMatch(/failing component: removing the ADB container/);
  });

  it('names the cleanup of an earlier container when that keeps failing', async () => {
    host.cleanupProblem = new Error('could not look for ADB containers: no daemon');
    await start();
    await clock.advance(5 * MINUTE);
    expect(reports.at(-1)).toContain('service stopped');
    expect(reports.at(-1)).toMatch(/failing component: cleaning up an earlier ADB container/);
  });

  it('stops at once, naming the action, when the ADB image is gone', async () => {
    host.problem = new AdbImageMissingError(
      "the ADB image x is not built. Run 'susentorno android-setup --isolation-name test'",
    );
    await start();
    expect(states()).toEqual(['service stopped']);
    expect(reports[0]).toContain("Run 'susentorno android-setup --isolation-name test'");
    expect(reports[0]).toMatch(/failing component: the ADB image/);
    host.problem = undefined;
    await clock.advance(10 * MINUTE);
    expect(host.starts()).toBe(1);
  });

  it('counts servers that start and then exit, as after adb kill-server', async () => {
    host.deviceState = undefined;
    await start();
    for (let i = 0; i < 5; i++) {
      host.say('ready');
      await failAndRestart();
    }
    host.say('ready');
    host.end(serverExit());
    await settle();
    expect(reports.at(-1)).toContain('service stopped');
    expect(reports.at(-1)).toContain('the ADB server exited with code 0');
    expect(host.events.at(-1)).toBe('close');
  });

  it('gets its 5 restarts back after 5 minutes in ready', async () => {
    host.deviceState = undefined;
    await start();
    for (let i = 0; i < 5; i++) await failAndRestart();
    host.say('ready');
    await clock.advance(5 * MINUTE);
    for (let i = 0; i < 5; i++) await failAndRestart();
    expect(reports.join('\n')).not.toContain('service stopped');
    host.end(serverExit());
    await settle();
    expect(reports.at(-1)).toContain('service stopped');
  });

  it.each([
    ['less than 5 minutes in ready', ['ready']],
    ['time awaiting approval', ['unauthorized']],
    ['time in ready with a gap', ['ready', 'not answering', 'ready']],
    ['time in ready before approval was withdrawn', ['ready', 'unauthorized', 'ready']],
  ] as [string, AdbDeviceState[]][])('does not get them back for %s', async (_case, said) => {
    host.deviceState = undefined;
    await start();
    for (let i = 0; i < 5; i++) await failAndRestart();
    const share = said[0] === 'unauthorized' ? 10 * MINUTE : 5 * MINUTE - 20_000 * said.length;
    for (const state of said) {
      host.say(state);
      await clock.advance(state === 'not answering' ? 1000 : share);
    }
    host.end(serverExit());
    await settle();
    expect(reports.at(-1)).toContain('service stopped');
  });

  it('never counts a missing, unverified, lost, or unapproved device, nor forgets failures over one', async () => {
    host.deviceState = undefined;
    await start();
    for (let i = 0; i < 4; i++) await failAndRestart();

    for (let i = 0; i < 20; i++) {
      host.say(i % 2 ? 'ready' : 'unauthorized');
      host.end(deviceLoss());
      await clock.advance(5_000);
    }
    for (const problem of [new DeviceUnavailableError('gone'), new DeviceUnverifiedError('who')]) {
      host.problem = problem;
      host.end(deviceLoss());
      await clock.advance(30 * MINUTE);
    }
    host.problem = undefined;
    await clock.advance(MINUTE);
    await failAndRestart();
    expect(reports.join('\n')).not.toContain('service stopped');
    host.end(serverExit());
    await settle();
    expect(reports.at(-1)).toContain('service stopped');
  });
});

describe('what a killed run left behind', () => {
  it('is removed before the device is touched, even if the device is missing', async () => {
    host.problem = new DeviceUnavailableError('no answer');
    await start();
    await clock.advance(MINUTE);
    expect(host.events.slice(0, 2)).toEqual(['clean up', 'start']);
    expect(host.events.filter((event) => event === 'clean up')).toHaveLength(1);
  });

  it('keeps the device from being attached until it is removed', async () => {
    host.cleanupProblem = new Error('could not look for ADB containers: no daemon');
    await start();
    expect(host.starts()).toBe(0);
    expect(reports[0]).toContain('service failed, retrying');
    expect(reports[0]).toContain('no daemon');
    host.cleanupProblem = undefined;
    await clock.advance(MINUTE);
    expect(states()).toEqual(['service failed, retrying', 'ready']);
  });
});

describe('closing the ADB service', () => {
  it('closes forwards, the listener, and the server, and does not call that a fault', async () => {
    await start();
    (await forward()).resume();
    const disconnected = once(client!, 'close');
    const before = [...reports];
    await service!.close();
    await disconnected;
    expect(host.events).toEqual(['clean up', 'start', 'close']);
    expect(reports).toEqual(before);
    client = undefined;
    await expect(forward()).rejects.toThrow(/ECONNREFUSED/);
  });

  it('closes a server that was still starting', async () => {
    let open!: () => void;
    host.gate = new Promise((resolve) => (open = resolve));
    await start();
    const closing = service!.close();
    open();
    await closing;
    expect(host.events).toEqual(['clean up', 'start', 'close']);
    expect(reports).toEqual([]);
  });

  it.each([
    ['for the device', new DeviceUnavailableError('no answer')],
    ['to restart', new Error('no container')],
  ])('does not wait out the delay while waiting %s', async (_case, problem) => {
    host.problem = problem;
    await start();
    await service!.close();
    host.problem = undefined;
    await clock.advance(10 * MINUTE);
    expect(host.starts()).toBe(1);
    expect(reports).toHaveLength(1);
  });

  it('tries once more to remove a container, and reports one it could not', async () => {
    await start();
    host.closeProblem = new Error('could not remove the ADB container x');
    host.cleanupProblem = new Error('could not look for ADB containers: no daemon');
    await service!.close();
    expect(host.events.slice(-2)).toEqual(['close', 'clean up']);
    expect(reports.at(-1)).toContain('no daemon');
  });
});
