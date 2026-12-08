// Reads the USB devices the kernel lists, for the programs that check which phone is
// attached. Everything here is read-only. The root argument is empty in the container,
// and a directory tree in tests.
import { readdirSync, readFileSync } from 'node:fs';

// Devices only, as `1-2` or `1-2.3`: not the root hubs (`usb1`) or interfaces (`1-2:1.0`).
const DEVICE_NAME = /^[0-9]+-[0-9]+(\.[0-9]+)*$/;
const NUMBER = /^[0-9]{1,3}$/;

const read = (directory, file) => {
  try {
    return readFileSync(`${directory}/${file}`, 'utf8').trim();
  } catch {
    return null;
  }
};

const pad = (number) => number.padStart(3, '0');

/**
 * Every USB device in the kernel's list. The serial and IDs are whatever the device
 * says, so they are untrusted text. The node is the path usbfs gives the device now.
 */
export function listUsbDevices(root = '') {
  const base = `${root}/sys/bus/usb/devices`;
  const devices = [];
  let names;
  try {
    names = readdirSync(base);
  } catch (error) {
    // The kernel has no USB subsystem until something is attached, so there is none to list.
    if (error.code === 'ENOENT') return devices;
    throw error;
  }
  for (const name of names) {
    if (!DEVICE_NAME.test(name)) continue;
    const directory = `${base}/${name}`;
    const bus = read(directory, 'busnum');
    const number = read(directory, 'devnum');
    if (bus === null || number === null || !NUMBER.test(bus) || !NUMBER.test(number)) continue;
    devices.push({
      serial: read(directory, 'serial'),
      vendorId: read(directory, 'idVendor'),
      productId: read(directory, 'idProduct'),
      node: `/dev/bus/usb/${pad(bus)}/${pad(number)}`,
    });
  }
  return devices;
}
