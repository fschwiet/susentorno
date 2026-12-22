import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  DeviceAttachError,
  DeviceUnavailableError,
  DeviceUnverifiedError,
  type AcquiredDevice,
} from '../../../src/android/deviceTransport';
import { ADB_DEVICE_GROUP_ID, type LinuxUsbDevice } from '../../../src/android/usbLinux';
import { detachAssignedPhone, createUsbTransport } from '../../../src/android/usbTransport';
import { createUsbipd } from '../../../src/android/usbipd';
import {
  fakeUsbipd,
  GUID_A,
  HELD_ATTACH_OUTPUT,
  OTHER_ATTACH_FAILURE,
  PIXEL,
  type FakeDevice,
} from './fakeUsbipd';

const SERIAL = '0A1B2C3D4E5F';
const BOUND: FakeDevice = { ...PIXEL, PersistedGuid: GUID_A };
const NODE = '/dev/bus/usb/001/004';

/** A phone and what the kernel lists; each step is recorded in order. */
function setup(windows: FakeDevice[] = [BOUND]) {
  const usb = fakeUsbipd(windows);
  const events: string[] = [];
  const world = {
    usb,
    events,
    /** What Docker Desktop's kernel lists. Attaching the bus ID adds `onAttach`. */
    linux: [] as LinuxUsbDevice[],
    onAttach: [{ serial: SERIAL, node: NODE, hasAdbInterface: true }] as LinuxUsbDevice[],
    /** Runs after the helper changed the node, as a replug would. */
    afterGrant: () => {},
    grantError: undefined as Error | undefined,
    grants: [] as string[],
    listCalls: 0,
    /** What the attachment record was told, in order. */
    record: [] as string[],
    saveError: undefined as Error | undefined,
    /** Whether a live ADB container of another environment holds the phone, or why that is unknown. */
    held: false as boolean | Error,
    heldChecks: 0,
    /** Runs during the look at who holds the phone, the slow step before the attach. */
    whileChecking: () => {},
  };
  const run = usb.run;
  usb.run = async (args) => {
    const result = await run(args);
    if (args[0] === 'attach' || args[0] === 'detach')
      events.push(`${args[0]} ${args[3] ?? args[2]}`);
    if (args[0] === 'attach' && result.exitCode === 0) world.linux = [...world.onAttach];
    if (args[0] === 'detach' && result.exitCode === 0) world.linux = [];
    return result;
  };
  const linux = {
    async listDevices() {
      world.listCalls++;
      events.push('list');
      return world.linux;
    },
    async grantNode(node: string) {
      events.push(`grant ${node}`);
      if (world.grantError) throw world.grantError;
      world.grants.push(node);
      world.afterGrant();
    },
  };
  // Short waits, such as between looks at the Linux side, pass at once. A long one, such as
  // the time the watcher has to answer, passes only when the test fires it.
  const slowTimers: (() => void)[] = [];
  const clock = {
    after(delayMs: number, callback: () => void) {
      if (delayMs <= 1000) {
        callback();
        return () => {};
      }
      slowTimers.push(callback);
      return () => slowTimers.splice(slowTimers.indexOf(callback), 1);
    },
  };
  const transport = createUsbTransport({
    serial: SERIAL,
    isolationName: 'test',
    usb: createUsbipd((args) => usb.run(args)),
    linux,
    clock,
    heldElsewhere: async () => {
      world.heldChecks++;
      world.whileChecking();
      if (world.held instanceof Error) throw world.held;
      return world.held;
    },
    record: {
      save(serial: string) {
        if (world.saveError) throw world.saveError;
        // Whether anything had been attached yet when the record was written.
        const attached = usb.calls.some((call) => call[0] === 'attach');
        world.record.push(`save ${serial}${attached ? ' after attach' : ''}`);
      },
      clear: () => void world.record.push('clear'),
    },
  });
  return { world, transport, slowTimers };
}

const failure = async (attempt: Promise<unknown>): Promise<Error> =>
  attempt.then(
    () => {
      throw new Error('expected a failure');
    },
    (error: Error) => error,
  );

describe('attaching and verifying the assigned phone', () => {
  it('finds the phone, attaches it, reads its serial on the Linux side, then grants that node', async () => {
    const { world, transport } = setup();
    const device = await transport.acquire();
    expect(world.events).toEqual(['attach 2-3', 'list', `grant ${NODE}`, 'list']);
    expect(device.grant).toEqual({ node: NODE, groupId: ADB_DEVICE_GROUP_ID });
  });

  it('grants the node the serial has now, not one belonging to another phone on the Linux side', async () => {
    const { world, transport } = setup();
    world.onAttach = [
      { serial: 'OTHERPHONE99', node: '/dev/bus/usb/001/002', hasAdbInterface: true },
      { serial: SERIAL.toLowerCase(), node: NODE, hasAdbInterface: true },
    ];
    expect((await transport.acquire()).grant?.node).toBe(NODE);
  });

  it('detaches a phone that is still attached from before, then attaches it afresh', async () => {
    const { world, transport } = setup([{ ...BOUND, ClientIPAddress: '172.26.144.2' }]);
    await transport.acquire();
    expect(world.events.slice(0, 2)).toEqual(['detach 2-3', 'attach 2-3']);
  });

  it('starts from nothing each time: a replugged phone gets its new bus ID and node', async () => {
    const { world, transport } = setup();
    const first = await transport.acquire();
    await first.release();
    world.usb.devices = [{ ...BOUND, BusId: '1-7', ClientIPAddress: null }];
    world.onAttach = [{ serial: SERIAL, node: '/dev/bus/usb/002/009', hasAdbInterface: true }];
    world.events.length = 0;
    const second = await transport.acquire();
    expect(world.events[0]).toBe('attach 1-7');
    expect(second.grant?.node).toBe('/dev/bus/usb/002/009');
  });

  describe('is not the phone, or cannot be told to be', () => {
    it.each([
      [
        'another serial on the Linux side',
        (w: ReturnType<typeof setup>['world']) =>
          (w.onAttach = [{ serial: 'OTHERPHONE99', node: NODE, hasAdbInterface: true }]),
      ],
      [
        'no serial on the Linux side',
        (w: ReturnType<typeof setup>['world']) =>
          (w.onAttach = [{ serial: null, node: NODE, hasAdbInterface: true }]),
      ],
      [
        'the serial twice on the Linux side',
        (w: ReturnType<typeof setup>['world']) =>
          (w.onAttach = [
            { serial: SERIAL, node: NODE, hasAdbInterface: true },
            { serial: SERIAL, node: '/dev/bus/usb/001/005', hasAdbInterface: true },
          ]),
      ],
      [
        'nothing on the Linux side, however long it waits',
        (w: ReturnType<typeof setup>['world']) => (w.onAttach = []),
      ],
    ])('%s: detaches it, grants nothing, and reports phone unverified', async (_name, arrange) => {
      const { world, transport } = setup();
      arrange(world);
      expect(await failure(transport.acquire())).toBeInstanceOf(DeviceUnverifiedError);
      expect(world.grants).toEqual([]);
      expect(world.events.at(-1)).toBe('detach 2-3');
      expect(world.usb.devices[0].ClientIPAddress).toBeNull();
    });

    it('does not wait forever for the Linux side', async () => {
      const { world, transport } = setup();
      world.onAttach = [];
      await failure(transport.acquire());
      expect(world.listCalls).toBeLessThanOrEqual(40);
    });

    it('two connected devices with the serial: attaches neither', async () => {
      const twin = { ...BOUND, InstanceId: 'USB\\VID_04E8&PID_6860\\0a1b2c3d4e5f', BusId: '2-4' };
      const { world, transport } = setup([BOUND, twin]);
      expect(await failure(transport.acquire())).toBeInstanceOf(DeviceUnverifiedError);
      expect(world.events).toEqual([]);
    });

    it('a phone that was replugged between the serial check and the grant', async () => {
      for (const after of [
        [{ serial: 'OTHERPHONE99', node: NODE, hasAdbInterface: true }],
        [{ serial: SERIAL, node: '/dev/bus/usb/001/005', hasAdbInterface: true }],
        [],
      ]) {
        const { world, transport } = setup();
        world.afterGrant = () => (world.linux = after);
        const error = await failure(transport.acquire());
        expect(error).toBeInstanceOf(DeviceUnverifiedError);
        expect(world.events.at(-1)).toBe('detach 2-3');
        // It does not wait for a phone that was there a moment ago.
        expect(world.listCalls).toBe(2);
      }
    });
  });

  describe('an attachment that closes at once', () => {
    /** usbipd attach exits 0, then the connection closes: Windows shows it plugged in, not attached. */
    function closeOnAttach(world: ReturnType<typeof setup>['world']) {
      const inner = world.usb.run;
      world.usb.run = async (args) => {
        const result = await inner(args);
        if (args[0] === 'attach') {
          world.usb.devices = world.usb.devices.map((d) => ({ ...d, ClientIPAddress: null }));
        }
        return result;
      };
      world.onAttach = [];
    }

    it('is waiting for the phone, not an unverified phone, and ends well before the appear window', async () => {
      const { world, transport } = setup();
      closeOnAttach(world);
      const error = (await failure(transport.acquire())) as DeviceUnavailableError;
      expect(error).toBeInstanceOf(DeviceUnavailableError);
      expect(error).not.toBeInstanceOf(DeviceUnverifiedError);
      expect(error.message).toMatch(/closed/i);
      expect(error.message).not.toContain('may not be the assigned phone');
      expect(error.action).toMatch(/no action is needed/i);
      expect(error.action).toMatch(/tries again by itself/i);
      expect(error.action).toMatch(/reconnect the phone if this keeps happening/i);
      expect(world.listCalls).toBeLessThanOrEqual(2);
      // Nothing is left attached (the cleanup finds nothing to detach), and the record goes.
      expect(world.usb.devices[0].ClientIPAddress).toBeNull();
      expect(world.record.at(-1)).toBe('clear');
      expect(world.grants).toEqual([]);
    });

    it('Windows shows the serial attached and the Linux side never lists it: still unverified', async () => {
      const { world, transport } = setup();
      world.onAttach = [];
      const error = await failure(transport.acquire());
      expect(error).toBeInstanceOf(DeviceUnverifiedError);
      expect(error.message).toContain('may not be the assigned phone');
      expect(world.grants).toEqual([]);
    });

    it('something attached at the bus ID while the serial is not attached: unverified, not closed', async () => {
      const { world, transport } = setup();
      const inner = world.usb.run;
      world.usb.run = async (args) => {
        const result = await inner(args);
        if (args[0] === 'attach') {
          world.usb.devices = [
            {
              ...BOUND,
              InstanceId: 'USB\\VID_18D1&PID_4EE7\\OTHERPHONE99',
              ClientIPAddress: '172.26.144.2',
            },
            { ...BOUND, BusId: '2-9', ClientIPAddress: null },
          ];
        }
        return result;
      };
      world.onAttach = [];
      const error = await failure(transport.acquire());
      expect(error).toBeInstanceOf(DeviceUnverifiedError);
      expect(world.grants).toEqual([]);
    });

    it('Windows state unreadable during the wait: today unverified result', async () => {
      const { world, transport } = setup();
      const inner = world.usb.run;
      world.usb.run = async (args) => {
        const result = await inner(args);
        if (args[0] === 'attach') world.usb.stateOutput = 'not json';
        // Only the reads during the wait fail; the cleanup afterwards can read again.
        if (args[0] === 'state' && world.usb.stateOutput !== undefined && world.listCalls >= 1) {
          world.usb.stateOutput = undefined;
        }
        return result;
      };
      world.onAttach = [];
      const error = await failure(transport.acquire());
      expect(error).toBeInstanceOf(DeviceUnverifiedError);
    });

    it('the serial vanishing while another device is attached at its bus ID is still the serial gone, and both are detached', async () => {
      const { world, transport } = setup();
      const inner = world.usb.run;
      world.usb.run = async (args) => {
        const result = await inner(args);
        if (args[0] === 'attach') {
          world.usb.devices = [
            {
              ...BOUND,
              InstanceId: 'USB\\VID_18D1&PID_4EE7\\OTHERPHONE99',
              ClientIPAddress: '172.26.144.2',
            },
          ];
        }
        return result;
      };
      world.onAttach = [];
      const error = await failure(transport.acquire());
      expectSerialGone(error);
      expect(world.events.at(-1)).toBe('detach 2-3');
      expect(world.usb.devices[0].ClientIPAddress).toBeNull();
      expect(world.record.at(-1)).toBe('clear');
      expect(world.grants).toEqual([]);
    });

    it('says so when the serial vanishes from Windows while it is awaited on the Linux side', async () => {
      const { world, transport } = setup();
      const inner = world.usb.run;
      world.usb.run = async (args) => {
        const result = await inner(args);
        if (args[0] === 'attach') world.usb.devices = [];
        return result;
      };
      world.onAttach = [];
      expectSerialGone(await failure(transport.acquire()));
    });
  });

  describe('offers no ADB interface', () => {
    function withoutAdb(world: ReturnType<typeof setup>['world']) {
      world.onAttach = [{ serial: SERIAL, node: NODE, hasAdbInterface: false }];
    }

    it('is waiting for the phone, naming USB debugging, and grants nothing', async () => {
      const { world, transport } = setup();
      withoutAdb(world);
      const error = await failure(transport.acquire());
      expect(error).toBeInstanceOf(DeviceUnavailableError);
      expect(error.message).toContain('USB debugging');
      expect((error as DeviceUnavailableError).action).toContain(
        'USB debugging in Developer options',
      );
      expect((error as DeviceUnavailableError).action).toContain('returns by itself');
      expect(world.grants).toEqual([]);
      expect(world.events.some((event) => event.startsWith('grant'))).toBe(false);
    });

    it('detaches the phone, and clears the record once that is confirmed', async () => {
      const { world, transport } = setup();
      withoutAdb(world);
      await failure(transport.acquire());
      expect(world.events.at(-1)).toBe('detach 2-3');
      expect(world.usb.devices[0].ClientIPAddress).toBeNull();
      expect(world.record.at(-1)).toBe('clear');
    });

    it('keeps the record when the detach fails', async () => {
      const { world, transport } = setup();
      withoutAdb(world);
      world.usb.detachExit = 1;
      const error = await failure(transport.acquire());
      expect(world.record).not.toContain('clear');
      expect(error.message).toContain('could not detach');
    });

    it('is served once the phone offers ADB', async () => {
      const { world, transport } = setup();
      withoutAdb(world);
      await failure(transport.acquire());
      world.onAttach = [{ serial: SERIAL, node: NODE, hasAdbInterface: true }];
      const device = await transport.acquire();
      expect(device.grant?.node).toBe(NODE);
    });
  });

  describe('under a product that is not bound, with an AutoBind policy for its port', () => {
    const covered = (windows: FakeDevice[]) => {
      const harness = setup(windows);
      harness.world.usb.policies = [{ guid: GUID_A, effect: 'Allow', busId: '2-3' }];
      return harness;
    };

    it('attaches the phone and reaches the node, with no command from the operator', async () => {
      const { world, transport } = covered([PIXEL]);
      const device = await transport.acquire();
      expect(world.events).toEqual(['attach 2-3', 'list', `grant ${NODE}`, 'list']);
      expect(device.grant?.node).toBe(NODE);
    });

    it('still refuses a device with another serial on that port, and attaches nothing', async () => {
      const { world, transport } = covered([
        { ...PIXEL, InstanceId: 'USB\\VID_18D1&PID_4EE7\\SOMEONEELSE' },
      ]);
      expect(await failure(transport.acquire())).toBeInstanceOf(DeviceUnavailableError);
      expect(world.events).toEqual([]);
    });

    it('still refuses a device with no usable serial on that port, and attaches nothing', async () => {
      const { world, transport } = covered([
        { ...PIXEL, InstanceId: 'USB\\VID_18D1&PID_4EE7\\5&109d12e&0&1' },
      ]);
      expect(await failure(transport.acquire())).toBeInstanceOf(DeviceUnavailableError);
      expect(world.events).toEqual([]);
    });

    it('still refuses two devices with the assigned serial, and attaches nothing', async () => {
      const twin = { ...PIXEL, InstanceId: 'USB\\VID_04E8&PID_6864\\0a1b2c3d4e5f', BusId: '2-4' };
      const { world, transport } = covered([PIXEL, twin]);
      expect(await failure(transport.acquire())).toBeInstanceOf(DeviceUnverifiedError);
      expect(world.events).toEqual([]);
    });

    it('still detaches the phone when the Linux side shows another serial, so a swapped-in device gets nothing', async () => {
      const { world, transport } = covered([PIXEL]);
      world.onAttach = [{ serial: 'SOMEONEELSE', node: NODE, hasAdbInterface: true }];
      const error = await failure(transport.acquire());
      expect(error).toBeInstanceOf(DeviceUnverifiedError);
      expect(world.grants).toEqual([]);
      expect(world.events).toContain('detach 2-3');
    });
  });

  /** Windows stopped listing the serial, which does not show that anyone unplugged it. */
  function expectSerialGone(error: Error): void {
    expect(error).toBeInstanceOf(DeviceUnavailableError);
    expect(error).not.toBeInstanceOf(DeviceUnverifiedError);
    expect(error.message).toBe('Windows stopped listing the phone while it was being attached');
    expect((error as DeviceUnavailableError).action).toBe(
      'Hosting tries again by itself. Reconnect the phone if this keeps happening',
    );
  }

  describe('is absent, which is not a fault', () => {
    it('reports an unplugged phone as unavailable and starts nothing', async () => {
      const { world, transport } = setup([]);
      const error = await failure(transport.acquire());
      expect(error).toBeInstanceOf(DeviceUnavailableError);
      expect(error).not.toBeInstanceOf(DeviceUnverifiedError);
      expect(world.events).toEqual([]);
    });

    it('a phone that Windows shows under another serial is not this phone', async () => {
      const { transport } = setup([{ ...BOUND, InstanceId: 'USB\\VID_18D1&PID_4EE7\\OTHER1' }]);
      expect(await failure(transport.acquire())).toBeInstanceOf(DeviceUnavailableError);
    });

    it('a phone that is neither bound nor covered by a policy may be tethering, so unplugging comes before android-setup', async () => {
      const { world, transport } = setup([PIXEL]);
      const error = (await failure(transport.acquire())) as DeviceUnavailableError;
      expect(error).toBeInstanceOf(DeviceUnavailableError);
      expect(error).not.toBeInstanceOf(DeviceUnverifiedError);
      expect(error).not.toBeInstanceOf(DeviceAttachError);
      expect(error.message).toMatch(/USB tethering may be on/);
      const action = error.action!;
      expect(action).toMatch(/Unplug the phone, or turn USB tethering off/);
      expect(action.indexOf('Unplug')).toBeLessThan(action.indexOf('android-setup'));
      expect(action).toContain("'susentorno android-setup --isolation-name test'");
      // The refused attach is the only thing tried, and nothing is left attached or granted.
      expect(world.events).toEqual(['attach 2-3']);
      expect(world.grants).toEqual([]);
      expect(world.record).toEqual(['save ' + SERIAL, 'clear']);
    });

    it('says a phone that is missing or twice present will be picked up, without telling the operator to rerun', async () => {
      const missing = await failure(setup([]).transport.acquire());
      expect(missing.message).toContain(`no connected USB device has the serial ${SERIAL}`);
      const twin = { ...BOUND, InstanceId: 'USB\\VID_04E8&PID_6860\\0a1b2c3d4e5f', BusId: '2-4' };
      const twice = await failure(setup([BOUND, twin]).transport.acquire());
      expect(twice.message).toContain('2 connected devices have the serial');
      for (const error of [missing, twice, await failure(setup([PIXEL]).transport.acquire())]) {
        expect(error.message).not.toMatch(/rerun/i);
        expect((error as DeviceUnavailableError).action ?? '').not.toMatch(/then rerun/i);
      }
    });

    it('says Windows stopped listing a phone that vanished as its attach failed', async () => {
      const { world, transport } = setup();
      world.usb.attachExit = 1;
      const inner = world.usb.run;
      world.usb.run = async (args) => {
        if (args[0] === 'attach') world.usb.devices = [];
        return inner(args);
      };
      expectSerialGone(await failure(transport.acquire()));
    });
  });

  describe('is held by another Windows program', () => {
    it('is unavailable, with the usbipd text and an action to close the program', async () => {
      const { world, transport } = setup();
      world.usb.attachExit = 1;
      world.usb.attachOutput = HELD_ATTACH_OUTPUT;
      const error = (await failure(transport.acquire())) as DeviceUnavailableError;
      expect(error).toBeInstanceOf(DeviceUnavailableError);
      expect(error).not.toBeInstanceOf(DeviceUnverifiedError);
      expect(error.message).toContain('in use by another Windows program');
      expect(error.message).toContain('Device busy (exported)');
      expect(error.message).not.toContain('appears to be used by Windows');
      expect(error.message).not.toContain('Using WSL distribution');
      expect(error.action).toContain('adb kill-server');
      expect(error.action).toContain('Access then returns by itself');
    });

    it('leaves the phone detached and the record cleared', async () => {
      const { world, transport } = setup();
      world.usb.attachExit = 1;
      world.usb.attachOutput = HELD_ATTACH_OUTPUT;
      await failure(transport.acquire());
      expect(world.usb.devices[0].ClientIPAddress ?? null).toBeNull();
      expect(world.linux).toEqual([]);
      expect(world.record).toEqual([`save ${SERIAL}`, 'clear']);
    });

    it('is not reported as held when the phone has gone meanwhile', async () => {
      const { world, transport } = setup();
      world.usb.attachExit = 1;
      world.usb.attachOutput = HELD_ATTACH_OUTPUT;
      const inner = world.usb.run;
      world.usb.run = async (args) => {
        if (args[0] === 'attach') world.usb.devices = [];
        return inner(args);
      };
      expectSerialGone(await failure(transport.acquire()));
    });
  });

  describe('is a fault in the service', () => {
    it('a failed attach says which part failed, with the error line and no info text', async () => {
      const { world, transport } = setup();
      world.usb.attachExit = 1;
      world.usb.attachOutput = OTHER_ATTACH_FAILURE.join('\n');
      const error = await failure(transport.acquire());
      expect(error).toBeInstanceOf(DeviceAttachError);
      expect(error).not.toBeInstanceOf(DeviceUnavailableError);
      expect(error.message).toContain('tcp connect');
      expect(error.message).not.toContain('Detected networking');
    });

    it('a failed attach of a phone that is still there', async () => {
      const { world, transport } = setup();
      world.usb.attachExit = 1;
      const error = await failure(transport.acquire());
      expect(error).not.toBeInstanceOf(DeviceUnavailableError);
      expect(error.message).toContain('attach');
    });

    it('a helper that cannot set the permissions: detaches and grants nothing', async () => {
      const { world, transport } = setup();
      world.grantError = new Error('could not set permissions on the USB node');
      const error = await failure(transport.acquire());
      expect(error).not.toBeInstanceOf(DeviceUnavailableError);
      expect(error.message).toContain('could not set permissions');
      expect(world.events.at(-1)).toBe('detach 2-3');
    });

    it('says so when the phone cannot be detached afterwards', async () => {
      const { world, transport } = setup();
      world.onAttach = [{ serial: 'OTHERPHONE99', node: NODE, hasAdbInterface: true }];
      world.usb.detachExit = 1;
      const error = await failure(transport.acquire());
      expect(error).not.toBeInstanceOf(DeviceUnverifiedError);
      expect(error.message).toContain('may not be the assigned phone');
      expect(error.message).toContain('could not detach');
    });
  });
});

describe('a phone that is already attached', () => {
  const ATTACHED = { ...BOUND, ClientIPAddress: '172.26.144.2' };

  it('is left alone while another environment is serving it, and waits for it', async () => {
    const { world, transport } = setup([ATTACHED]);
    world.held = true;
    const error = (await failure(transport.acquire())) as DeviceUnavailableError;
    expect(error).toBeInstanceOf(DeviceUnavailableError);
    expect(error).not.toBeInstanceOf(DeviceUnverifiedError);
    expect(error.action).toMatch(/another susentorno run on this host is serving this phone/i);
    expect(error.action).toMatch(/stop that run.*Access then returns here by itself/is);
    expect(world.usb.calls.map((call) => call[0])).not.toContain('detach');
    expect(world.usb.calls.map((call) => call[0])).not.toContain('attach');
    expect(world.record).toEqual([]);
    expect(world.usb.devices[0].ClientIPAddress).toBe('172.26.144.2');
  });

  it('is detached and attached afresh when no live container holds it', async () => {
    const { world, transport } = setup([ATTACHED]);
    await transport.acquire();
    expect(world.events.slice(0, 2)).toEqual(['detach 2-3', 'attach 2-3']);
    expect(world.heldChecks).toBe(1);
  });

  it('is not detached, and is a fault, when Docker cannot say who holds it', async () => {
    const { world, transport } = setup([ATTACHED]);
    world.held = new Error('could not look for ADB containers: no daemon');
    const error = await failure(transport.acquire());
    expect(error).not.toBeInstanceOf(DeviceUnavailableError);
    expect(error.message).toContain('no daemon');
    expect(world.usb.calls.map((call) => call[0])).not.toContain('detach');
    expect(world.record).toEqual([]);
  });

  it('is not attached by a bus ID that another device took while it was being checked', async () => {
    const { world, transport } = setup([ATTACHED]);
    world.whileChecking = () => {
      world.usb.devices = [{ ...PIXEL, InstanceId: 'USB\\VID_18D1&PID_4EE7\\SOMEONEELSE' }];
    };
    expect(await failure(transport.acquire())).toBeInstanceOf(DeviceUnavailableError);
    expect(world.events.filter((event) => event.startsWith('attach'))).toEqual([]);
    expect(world.usb.devices[0].ClientIPAddress ?? null).toBeNull();
  });

  it('is not looked up when it is not attached', async () => {
    const { world, transport } = setup();
    await transport.acquire();
    expect(world.heldChecks).toBe(0);
  });
});

describe('a device swapped in at the bus ID', () => {
  const OTHER: FakeDevice = {
    InstanceId: 'USB\\VID_18D1&PID_4EE7\\OTHERPHONE99',
    Description: 'Another phone',
    BusId: '2-3',
    PersistedGuid: GUID_A,
  };

  /** The phone is replaced by another device between the lookup and the attach. */
  function swapOnAttach(world: ReturnType<typeof setup>['world']) {
    const inner = world.usb.run;
    world.usb.run = async (args) => {
      if (args[0] === 'attach') world.usb.devices = [OTHER, ...world.usb.devices.slice(1)];
      return inner(args);
    };
    world.onAttach = [{ serial: 'OTHERPHONE99', node: NODE, hasAdbInterface: true }];
  }

  it('is detached again, though the saved serial is not the one attached, while the serial is still plugged in', async () => {
    const { world, transport } = setup();
    swapOnAttach(world);
    const inner = world.usb.run;
    world.usb.run = async (args) => {
      const result = await inner(args);
      if (args[0] === 'attach') {
        world.usb.devices = [
          world.usb.devices[0],
          { ...BOUND, BusId: '2-9', ClientIPAddress: null },
        ];
      }
      return result;
    };
    expect(await failure(transport.acquire())).toBeInstanceOf(DeviceUnverifiedError);
    expect(world.events.at(-1)).toBe('detach 2-3');
    expect(world.usb.devices[0].ClientIPAddress).toBeNull();
    expect(world.grants).toEqual([]);
  });

  it('is detached again and is an unplug when the saved serial is gone from Windows', async () => {
    const { world, transport } = setup();
    swapOnAttach(world);
    expect(await failure(transport.acquire())).toBeInstanceOf(DeviceUnavailableError);
    expect(world.events.at(-1)).toBe('detach 2-3');
    expect(world.usb.devices[0].ClientIPAddress).toBeNull();
    expect(world.grants).toEqual([]);
  });

  it('touches no other attached device', async () => {
    const bystander: FakeDevice = {
      InstanceId: 'USB\\VID_04E8&PID_6860\\BYSTANDER1',
      Description: "Somebody else's",
      BusId: '2-4',
      PersistedGuid: GUID_A,
      ClientIPAddress: '172.26.144.2',
    };
    const { world, transport } = setup([BOUND, bystander]);
    swapOnAttach(world);
    await failure(transport.acquire());
    expect(world.usb.devices[1].ClientIPAddress).toBe('172.26.144.2');
    expect(world.events).not.toContain('detach 2-4');
  });

  it('says so when the replacement cannot be detached', async () => {
    const { world, transport } = setup();
    swapOnAttach(world);
    world.usb.detachExit = 1;
    const error = await failure(transport.acquire());
    expect(error.message).toContain('could not detach');
  });

  it('is also detached when it is swapped in during the helper step', async () => {
    const { world, transport } = setup();
    world.afterGrant = () => {
      world.usb.devices = [{ ...OTHER, ClientIPAddress: '172.26.144.2' }];
      world.linux = [{ serial: 'OTHERPHONE99', node: NODE, hasAdbInterface: true }];
    };
    expect(await failure(transport.acquire())).toBeInstanceOf(DeviceUnverifiedError);
    expect(world.usb.devices[0].ClientIPAddress).toBeNull();
  });

  it('does not detach by bus ID when the phone verified', async () => {
    const { world, transport } = setup();
    await transport.acquire();
    expect(world.events.filter((event) => event.startsWith('detach'))).toEqual([]);
  });
});

describe('the record of what this transport attached', () => {
  it('is written before the phone is attached, with the serial and nothing else', async () => {
    const { world, transport } = setup();
    await transport.acquire();
    expect(world.record).toEqual([`save ${SERIAL}`]);
  });

  it('is not written for a phone that is absent or twice present', async () => {
    const twin = { ...BOUND, InstanceId: 'USB\\VID_04E8&PID_6860\\0a1b2c3d4e5f', BusId: '2-4' };
    for (const phones of [[], [BOUND, twin]]) {
      const { world, transport } = setup(phones);
      await failure(transport.acquire());
      expect(world.record).toEqual([]);
    }
  });

  it('is removed once a rejected phone is confirmed detached', async () => {
    const { world, transport } = setup();
    world.onAttach = [{ serial: 'OTHERPHONE99', node: NODE, hasAdbInterface: true }];
    await failure(transport.acquire());
    expect(world.record).toEqual([`save ${SERIAL}`, 'clear']);
  });

  it('is kept when the detach of a rejected phone fails, so the next start retries', async () => {
    const { world, transport } = setup();
    world.onAttach = [{ serial: 'OTHERPHONE99', node: NODE, hasAdbInterface: true }];
    world.usb.detachExit = 1;
    await failure(transport.acquire());
    expect(world.record).toEqual([`save ${SERIAL}`]);
  });

  it('is removed when an attach that failed left nothing attached', async () => {
    const { world, transport } = setup();
    world.usb.attachExit = 1;
    await failure(transport.acquire());
    expect(world.record).toEqual([`save ${SERIAL}`, 'clear']);
  });

  it('is kept while the phone is held, removed when it is released, and kept if that fails', async () => {
    const { world, transport } = setup();
    const held = await transport.acquire();
    expect(world.record).toEqual([`save ${SERIAL}`]);
    world.usb.detachExit = 1;
    await expect(held.release()).rejects.toThrow('could not detach');
    expect(world.record).toEqual([`save ${SERIAL}`]);
    world.usb.detachExit = 0;
    await held.release();
    expect(world.record).toEqual([`save ${SERIAL}`, 'clear']);
  });

  it('keeps a phone from being attached when it cannot be written', async () => {
    const { world, transport } = setup();
    world.saveError = new Error('the disk is full');
    const error = await failure(transport.acquire());
    expect(error.message).toContain('the disk is full');
    expect(error).not.toBeInstanceOf(DeviceUnavailableError);
    expect(world.events).toEqual([]);
  });

  it('is removed by a detach that finds usbipd-win gone, since nothing can be attached then', async () => {
    const calls: string[] = [];
    const { world } = setup();
    world.usb.missing = true;
    await detachAssignedPhone(createUsbipd(world.usb.run), SERIAL, {
      clear: () => void calls.push('clear'),
    });
    expect(calls).toEqual(['clear']);
  });

  it('is not removed by a detach that failed', async () => {
    const calls: string[] = [];
    const { world } = setup([{ ...BOUND, ClientIPAddress: '1.2.3.4' }]);
    world.usb.detachExit = 1;
    await expect(
      detachAssignedPhone(createUsbipd(world.usb.run), SERIAL, {
        clear: () => void calls.push('clear'),
      }),
    ).rejects.toThrow('could not detach');
    expect(calls).toEqual([]);
  });
});

/** The watcher's end of the container's stream, driven by the test. */
function fakeWatcher() {
  const stream = new PassThrough();
  const programs: (readonly string[])[] = [];
  return {
    stream,
    programs,
    open: (program: readonly string[]) => (programs.push(program), stream),
    say: (line: string) => stream.write(`${line}\n`),
  };
}

describe('holding the phone for a container', () => {
  let held: AcquiredDevice;
  let world: ReturnType<typeof setup>['world'];
  let watcher: ReturnType<typeof fakeWatcher>;
  let slowTimers: (() => void)[];
  beforeEach(async () => {
    const made = setup();
    world = made.world;
    slowTimers = made.slowTimers;
    held = await made.transport.acquire();
    watcher = fakeWatcher();
  });

  it('starts the fixed watcher program with the serial and the node, and is ready when it says ok', async () => {
    const connected = Promise.resolve(held.connect(watcher.open));
    watcher.say('ok');
    await connected;
    expect(watcher.programs).toEqual([
      ['/nodejs/bin/node', '/opt/susentorno/usbWatch.mjs', SERIAL, NODE],
    ]);
  });

  it.each([
    [
      'unverified the assigned phone is now at /dev/bus/usb/001/005, not /dev/bus/usb/001/004',
      true,
    ],
    ['inaccessible /dev/bus/usb/001/004 could not be opened read-write: EACCES', false],
  ])('refuses to serve when the watcher says %s', async (line, isUnverified) => {
    const connected = Promise.resolve(held.connect(watcher.open));
    watcher.say(line);
    const error = await failure(connected);
    expect(error instanceof DeviceUnverifiedError).toBe(isUnverified);
    expect(error instanceof DeviceUnavailableError).toBe(isUnverified);
    expect(error.message).toContain(line.split(' ').slice(1).join(' '));
  });

  it('is lost when the watcher says so, with the reason', async () => {
    const connected = Promise.resolve(held.connect(watcher.open));
    watcher.say('ok');
    await connected;
    watcher.say('lost the assigned serial is no longer attached');
    expect(await held.lost).toBe('the assigned serial is no longer attached');
  });

  it('is lost when the watcher ends or fails, since nothing then watches the node', async () => {
    const connected = Promise.resolve(held.connect(watcher.open));
    watcher.say('ok');
    await connected;
    watcher.stream.destroy(new Error('container removed'));
    expect(await held.lost).toContain('container removed');
  });

  it('is not served if the watcher ends before it answers', async () => {
    const connected = Promise.resolve(held.connect(watcher.open));
    watcher.stream.end();
    expect((await failure(connected)).message).toContain('ended before');
  });

  it('is not served if the watcher never answers', async () => {
    const connected = Promise.resolve(held.connect(watcher.open));
    for (const fire of [...slowTimers]) fire();
    expect((await failure(connected)).message).toContain('did not answer');
  });

  it('detaches the phone when released, once, however often it is called', async () => {
    world.events.length = 0;
    await held.release();
    await held.release();
    expect(world.events).toEqual(['detach 2-3']);
  });

  it('reports a release that could not detach the phone, and tries again next time', async () => {
    world.usb.detachExit = 1;
    await expect(held.release()).rejects.toThrow('could not detach');
    world.usb.detachExit = 0;
    await held.release();
    expect(world.usb.devices[0].ClientIPAddress).toBeNull();
  });
});

describe('detaching a phone left by a killed run', () => {
  it('detaches the phone with that serial and no other device', async () => {
    const { world } = setup([{ ...BOUND, ClientIPAddress: '1.2.3.4' }]);
    await detachAssignedPhone(createUsbipd(world.usb.run), SERIAL);
    expect(world.events).toEqual(['detach 2-3']);
  });

  it('finds nothing to do when usbipd-win is not installed', async () => {
    const { world } = setup();
    world.usb.missing = true;
    await detachAssignedPhone(createUsbipd(world.usb.run), SERIAL);
  });

  it('does not use a serial it cannot trust', async () => {
    const { world } = setup([{ ...BOUND, ClientIPAddress: '1.2.3.4' }]);
    await expect(detachAssignedPhone(createUsbipd(world.usb.run), '2-3 --force')).rejects.toThrow(
      /not a usable USB serial/,
    );
    expect(world.events).toEqual([]);
  });
});
