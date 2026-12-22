import type { Duplex } from 'node:stream';
import type { AttachmentRecord } from './attachmentRecord';
import { realClock, type Clock } from './clock';
import {
  DeviceAttachError,
  DeviceUnavailableError,
  DeviceUnverifiedError,
  type AcquiredDevice,
  type DeviceTransport,
  type OpenContainerProgram,
} from './deviceTransport';
import { ADB_DEVICE_GROUP_ID, type LinuxUsbDevice, type UsbLinuxSide } from './usbLinux';
import {
  printable,
  requireSerial,
  sameSerial,
  UsbipdAttachError,
  UsbipdDeviceAmbiguousError,
  UsbipdDeviceMissingError,
  UsbipdMissingError,
  createUsbipd,
  realUsbipdRun,
  type Usbipd,
} from './usbipd';

const WATCHER = ['/nodejs/bin/node', '/opt/susentorno/usbWatch.mjs'];

/** How long the kernel gets to show a device after `usbipd attach` returns. */
const APPEAR_ATTEMPTS = 20;
const APPEAR_INTERVAL_MS = 500;
/** How long the watcher in the container gets to answer. */
const WATCHER_ANSWER_MS = 15_000;

export interface UsbTransportOptions {
  /** The assigned phone's USB serial. */
  serial: string;
  isolationName: string | undefined;
  /** The only way this module reaches usbipd-win. */
  usb: Usbipd;
  linux: UsbLinuxSide;
  /**
   * Written before each attachment and removed once the phone is confirmed detached, so a
   * run killed in between leaves a way to find the phone again. Holds the serial only.
   */
  record?: AttachmentRecord;
  /**
   * Whether a live ADB container of another environment or isolation name holds the serial.
   * Asked only about a phone that is already attached. Rejects when it cannot tell, and then
   * nothing is detached. Without it, an attached phone is taken.
   */
  heldElsewhere?: (serial: string) => Promise<boolean>;
  clock?: Clock;
}

/**
 * The assigned phone, reached over usbipd-win and WSL 2. Each acquisition runs the whole
 * sequence and keeps nothing from the last one: it finds the one Windows device with the
 * assigned serial, attaches it, reads the serials on the Linux side, resolves the node
 * that serial has now, has the helper container give that one node to the dedicated
 * group, and checks the node still belongs to the serial before anything may use it.
 * A bus ID or a node is a locator for this attachment only, because device numbers are
 * reused. Any mismatch or ambiguity detaches the phone and grants nothing.
 */
export function createUsbTransport({
  serial,
  isolationName,
  usb,
  linux,
  record,
  heldElsewhere,
  clock = realClock,
}: UsbTransportOptions): DeviceTransport {
  requireSerial(serial);
  const flag = isolationName === undefined ? '' : ` --isolation-name ${isolationName}`;
  const sleep = (ms: number) => new Promise<void>((resolve) => void clock.after(ms, resolve));

  /**
   * Finds the one Windows device with the serial, bound or not: an AutoBind policy for its
   * port lets the attach bind whatever USB product it has now. Absent and ambiguous are told apart.
   */
  async function locate(): Promise<{ busId: string; attached: boolean }> {
    try {
      const device = await usb.locate(serial);
      return { busId: device.busId!, attached: device.attached };
    } catch (error) {
      // The operator is hosting, so the reason is the observation without a command to rerun.
      if (error instanceof UsbipdDeviceMissingError) {
        throw new DeviceUnavailableError(error.fact, { cause: error });
      }
      if (error instanceof UsbipdDeviceAmbiguousError) {
        throw new DeviceUnverifiedError(error.fact, { cause: error });
      }
      throw error;
    }
  }

  /**
   * The one device on the Linux side with the serial. Just after attaching, it
   * waits for the device to appear; later, one that is not there has been unplugged.
   */
  async function resolveDevice(
    waitToAppear: boolean,
    attachedBusId?: string,
  ): Promise<LinuxUsbDevice> {
    for (let attempt = 1; ; attempt++) {
      const found = (await linux.listDevices()).filter((device) =>
        sameSerial(device.serial, serial),
      );
      if (found.length > 1) {
        throw new DeviceUnverifiedError(
          `${found.length} devices on the Linux side have the assigned serial, so none can be shown to be the phone`,
        );
      }
      if (found.length === 1) return found[0];
      if (!waitToAppear) {
        throw new DeviceUnverifiedError(
          'the phone was unplugged or replugged while its node was being prepared, and the device ' +
            'there now cannot be shown to be the assigned phone',
        );
      }
      if (attachedBusId !== undefined) await throwIfClosedOrGone(attachedBusId);
      if (attempt >= APPEAR_ATTEMPTS) {
        throw new DeviceUnverifiedError(
          'the phone was attached, but no device with the assigned serial appeared on the Linux side. ' +
            'The device Windows attached may not be the assigned phone',
        );
      }
      await sleep(APPEAR_INTERVAL_MS);
    }
  }

  /**
   * The serial gone from Windows during an attach. A single reading cannot tell an unplug from
   * a phone Windows briefly stops listing, so this says only what was seen. If it really is
   * unplugged, the next try says no connected device has the serial.
   */
  const serialGone = (options?: { cause: unknown }): DeviceUnavailableError =>
    new DeviceUnavailableError('Windows stopped listing the phone while it was being attached', {
      ...options,
      action: 'Hosting tries again by itself. Reconnect the phone if this keeps happening',
    });

  /**
   * While waiting for the device to appear: an attachment that closed as soon as it was made
   * leaves Windows showing the serial plugged in but not attached, and nothing attached at the
   * bus ID. That is not a device that may be another phone. A serial that is gone from Windows
   * is reported as that even if something else is attached at the bus ID. Anything attached there
   * while the serial is plugged in, or a state that cannot be read, is left to the usual
   * mismatch result.
   */
  async function throwIfClosedOrGone(busId: string): Promise<void> {
    let seen: Awaited<ReturnType<Usbipd['observeAttachment']>>;
    try {
      seen = await usb.observeAttachment(serial, busId);
    } catch {
      return;
    }
    if (!seen.plugged) throw serialGone();
    if (seen.busIdAttached) return;
    if (!seen.serialAttached) {
      throw new DeviceUnavailableError(
        'the attachment closed as soon as it was made. This can happen just after the phone ' +
          'reboots or USB debugging changes',
        {
          action:
            'No action is needed: hosting tries again by itself. Reconnect the phone if this keeps happening',
        },
      );
    }
  }

  return {
    async acquire(): Promise<AcquiredDevice> {
      const located = await locate();
      if (located.attached) {
        // Another run that is serving it keeps it, and this one waits. Docker not being able
        // to say is a fault here, since taking the phone could cut that run off.
        if (await heldElsewhere?.(serial)) {
          throw new DeviceUnavailableError(
            'the phone is attached to WSL and a running ADB container of another environment or host network holds it',
            {
              action:
                'Another susentorno run on this host is serving this phone. Stop that run (or its ADB access). Access then returns here by itself',
            },
          );
        }
        // Attached by an earlier run or a person: start afresh, so the sequence below is
        // the whole of what makes it servable.
        await usb.detach(serial);
      }
      // Set before the attach, which can fail having done part of its work.
      let mayBeAttached = false;
      let busId: string | undefined;
      try {
        record?.save(serial);
        mayBeAttached = true;
        try {
          // The slow steps above can let another device take the port, so what is on it is
          // looked up again, and only a device with the serial is ever attached.
          const target = await locate();
          await usb.attach(target.busId);
          busId = target.busId;
        } catch (error) {
          // Gone from Windows meanwhile is absence, and a phone another Windows program has open
          // waits for that program. Anything else is a fault.
          if (!(await isStillConnected(usb, serial))) throw serialGone({ cause: error });
          if (error instanceof UsbipdAttachError) {
            if (error.notShared) {
              // Tethering is the likeliest cause: the phone came back as another USB product that
              // no bind or policy covers. Reconnecting fixes that, and only android-setup is the fallback.
              throw new DeviceUnavailableError(
                'the phone is connected but not shared over USB/IP, and no usbipd policy covers its USB port. ' +
                  'USB tethering may be on, which makes the phone appear as another USB device',
                {
                  cause: error,
                  action:
                    'Unplug the phone, or turn USB tethering off on it. If it stays like this, ' +
                    'or the phone is on another USB port, ' +
                    `run 'susentorno android-setup${flag}' to share it again. Access then returns by itself`,
                },
              );
            }
            if (error.heldByWindows) {
              const cause = error.fact === undefined ? '' : `: ${error.fact}`;
              throw new DeviceUnavailableError(
                `the phone is in use by another Windows program${cause}`,
                {
                  cause: error,
                  action:
                    'Close that program (a host adb.exe server, for example with `adb kill-server`, ' +
                    'Android Studio, or a phone manager). Access then returns by itself',
                },
              );
            }
            throw new DeviceAttachError(error.message, { cause: error });
          }
          throw error;
        }
        const found = await resolveDevice(true, busId);
        const node = found.node;
        if (!found.hasAdbInterface) {
          // Nothing is granted to a phone the ADB server could not use. It cannot be told
          // whether debugging is off or the USB mode leaves ADB out, so this says "may be".
          throw new DeviceUnavailableError(
            'the phone is attached but offers no ADB interface, so USB debugging may be off, ' +
              'or its USB mode may leave ADB out',
            {
              action:
                'Turn on USB debugging in Developer options on the phone. Access then returns by itself',
            },
          );
        }
        await linux.grantNode(node);
        // Device numbers are reused: it could have been replugged while the helper ran.
        const after = (await resolveDevice(false)).node;
        if (after !== node) {
          throw new DeviceUnverifiedError(
            `the phone moved from ${node} to ${after} while its node was being prepared`,
          );
        }
        return hold(node);
      } catch (error) {
        throw await detachAfter(error, mayBeAttached, busId);
      }
    },
  };

  /**
   * What goes wrong in detaching, together with what went wrong before it. A device that is
   * rejected is detached by serial, and also by the bus ID this attempt attached, since a
   * device swapped in there before the check has a different serial. The record goes only
   * when both are confirmed.
   */
  async function detachAfter(
    error: unknown,
    mayBeAttached: boolean,
    busId: string | undefined,
  ): Promise<Error> {
    const original = error instanceof Error ? error : new Error(String(error));
    if (!mayBeAttached) return original;
    const problems: string[] = [];
    const attempt = async (detach: () => Promise<unknown>): Promise<void> => {
      try {
        await detach();
      } catch (detachError) {
        problems.push((detachError as Error).message);
      }
    };
    await attempt(() => usb.detach(serial));
    if (busId !== undefined) await attempt(() => usb.detachBusId(busId));
    if (problems.length === 0) {
      record?.clear();
      return original;
    }
    return new Error(`${original.message}; then ${problems.join('; then ')}`, {
      cause: original,
    });
  }

  function hold(node: string): AcquiredDevice {
    let reportLost: (reason: string) => void = () => {};
    const lost = new Promise<string>((resolve) => (reportLost = resolve));
    let released: Promise<void> | undefined;
    let watcher: Duplex | undefined;
    return {
      grant: { node, groupId: ADB_DEVICE_GROUP_ID },
      lost,
      connect: (openProgram) => watch(openProgram),
      release() {
        // Tried again after a failure, but not repeated once it worked.
        released ??= detachAssignedPhone(usb, serial, record).catch((error: unknown) => {
          released = undefined;
          throw error;
        });
        watcher?.destroy();
        return released;
      },
    };

    /** Resolves when the watcher in the container has seen the node open and be the serial's. */
    function watch(openProgram: OpenContainerProgram): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        const stream = openProgram([...WATCHER, serial, node]);
        watcher = stream;
        let answered = false;
        let buffer = '';
        const cancelTimer = clock.after(WATCHER_ANSWER_MS, () => {
          stream.destroy();
          reject(new Error('the USB watcher in the ADB container did not answer'));
        });
        const answer = (line: string): void => {
          const [word, ...rest] = line.split(' ');
          const reason = printable(rest.join(' '), 200);
          if (word === 'ok') {
            answered = true;
            cancelTimer();
            resolve();
          } else if (word === 'unverified' || word === 'inaccessible') {
            cancelTimer();
            answered = true;
            reject(
              word === 'unverified'
                ? new DeviceUnverifiedError(reason)
                : new Error(`the ADB container cannot open the phone's node: ${reason}`),
            );
          } else if (word === 'lost') {
            reportLost(reason);
          }
        };
        stream.setEncoding('utf8');
        stream.on('data', (text: string) => {
          buffer += text;
          for (let newline = buffer.indexOf('\n'); newline >= 0; newline = buffer.indexOf('\n')) {
            answer(buffer.slice(0, newline).trim());
            buffer = buffer.slice(newline + 1);
          }
        });
        const ended = (detail: string): void => {
          cancelTimer();
          if (answered) {
            reportLost(`the watcher on the phone's node stopped: ${detail}`);
          } else {
            answered = true;
            reject(new Error(`the USB watcher ended before it answered: ${detail}`));
          }
        };
        stream.on('error', (error) => ended(printable(error.message, 200)));
        stream.on('close', () => ended('its connection closed'));
      });
    }
  }
}

/** True unless the phone is plainly not connected any more. Errors count as connected. */
async function isStillConnected(usb: Usbipd, serial: string): Promise<boolean> {
  try {
    await usb.locate(serial);
    return true;
  } catch (error) {
    return !(error instanceof UsbipdDeviceMissingError);
  }
}

/**
 * Detaches the assigned phone, and only it. Nothing to do when usbipd-win is not
 * installed, since then nothing could have attached it.
 */
export async function detachAssignedPhone(
  usb: Usbipd,
  serial: string,
  record?: Pick<AttachmentRecord, 'clear'>,
): Promise<void> {
  try {
    await usb.detach(serial);
  } catch (error) {
    if (!(error instanceof UsbipdMissingError)) throw error;
  }
  // Confirmed: detached, or there is no usbipd-win that could have attached it.
  record?.clear();
}

/** Detaches the assigned phone with this host's usbipd-win. */
export const detachPhoneOnThisHost = (serial: string): Promise<void> =>
  detachAssignedPhone(createUsbipd(realUsbipdRun), serial);
