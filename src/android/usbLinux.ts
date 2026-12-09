import { adbImageName } from './adbTools';
import { realDockerCli, type DockerCli } from './dockerCli';
import { isUsbSerial } from './usbipd';

/**
 * The group the ADB container joins to open the phone's node. Docker Desktop's kernel
 * creates the node as root:root 0600, so the helper container gives that one node this
 * group and mode 0660. The number is arbitrary and belongs to no account in the image.
 */
export const ADB_DEVICE_GROUP_ID = 20777;

/** Where the helper container finds the one node it was given; the program's own default. */
const HELPER_NODE_PATH = '/dev/susentorno-usb-node';
const NODE_PATTERN = /^\/dev\/bus\/usb\/[0-9]{3}\/[0-9]{3}$/;

const NODE_BINARY = '/nodejs/bin/node';
const PROGRAMS = '/opt/susentorno';

/** One device the Linux side lists. */
export interface LinuxUsbDevice {
  /** As the device reports it; null when it has none or one that is unsafe to carry. */
  serial: string | null;
  /** `/dev/bus/usb/BBB/DDD`, where it is now. Device numbers are reused. */
  node: string;
  /**
   * Whether it has an interface with ADB's class, subclass and protocol (ff/42/01). A phone
   * with USB debugging off, or in a USB mode that leaves ADB out, has none.
   */
  hasAdbInterface: boolean;
}

/** What the host learns and changes on the Linux side of the attachment, in Docker Desktop's VM. */
export interface UsbLinuxSide {
  /** Every USB device the Linux kernel lists, from a container that is given none. */
  listDevices(): Promise<LinuxUsbDevice[]>;
  /** Sets this one node to the dedicated group and mode 0660, with the helper container. */
  grantNode(node: string): Promise<void>;
}

/**
 * Both operations are short-lived containers of the ADB image, running one fixed program.
 * Neither is the ADB container, and neither is given the host's network, a shell,
 * or anything beyond what is listed here.
 */
export function createUsbLinuxSide(docker: DockerCli = realDockerCli): UsbLinuxSide {
  /** The settings both containers share, which deny everything the program does not need. */
  const common = (user: string): string[] => [
    ...['run', '--rm', '--pull', 'never'],
    ...['--network', 'none'],
    ...['--user', user],
    ...['--cap-drop', 'ALL'],
    ...['--security-opt', 'no-new-privileges'],
    // Named so that a daemon default cannot turn off the built-in profile.
    ...['--security-opt', 'seccomp=builtin'],
    '--read-only',
    ...['--entrypoint', NODE_BINARY],
  ];

  return {
    async listDevices() {
      // No device, no mount: the kernel's device list is readable without either.
      const result = await docker([
        ...common('65532:65532'),
        adbImageName(),
        `${PROGRAMS}/usbDevices.mjs`,
      ]);
      const devices = result.exitCode === 0 ? parseDevices(result.stdout) : null;
      if (!devices) {
        throw new Error(
          `could not list the USB devices on the Linux side: ${printableText(result.stderr || result.stdout)}`,
        );
      }
      return devices;
    },

    async grantNode(node) {
      if (!NODE_PATTERN.test(node)) throw new Error(`'${printableText(node)}' is not a USB node.`);
      // The helper changes the node it was given, which is only ever one this module verified.
      const result = await docker([
        ...common('0:0'),
        ...['--cap-add', 'CHOWN'],
        ...['--mount', `type=bind,source=${node},target=${HELPER_NODE_PATH}`],
        adbImageName(),
        `${PROGRAMS}/grantNode.mjs`,
        String(ADB_DEVICE_GROUP_ID),
        HELPER_NODE_PATH,
      ]);
      if (result.exitCode !== 0 || result.stdout.trim() !== 'granted') {
        throw new Error(
          `could not set permissions on the USB node ${node}: ${printableText(result.stderr || result.stdout)}`,
        );
      }
    },
  };
}

/** Null unless the output is a list. Whatever a device says about itself is checked here. */
function parseDevices(stdout: string): LinuxUsbDevice[] | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(raw)) return null;
  const devices: LinuxUsbDevice[] = [];
  for (const item of raw as Record<string, unknown>[]) {
    const node = item?.node;
    if (typeof node !== 'string' || !NODE_PATTERN.test(node)) continue;
    const serial = typeof item.serial === 'string' && isUsbSerial(item.serial) ? item.serial : null;
    devices.push({ serial, node, hasAdbInterface: item.hasAdbInterface === true });
  }
  return devices;
}

/** Docker's and the programs' own text, kept to one short printable line. */
function printableText(text: string): string {
  const line = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  return line.length > 200 ? `${line.slice(0, 200)}...` : line;
}
