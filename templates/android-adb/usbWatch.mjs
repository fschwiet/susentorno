// Watches the one granted device node from inside the ADB container: that the node can
// be opened, and that it still belongs to the assigned serial. The host runs it with
// `docker exec -i` for as long as the container serves the device.
//
//   usbWatch.mjs <serial> <node>
//
// Prints one line, `ok`, `unverified <reason>` or `inaccessible <reason>`, and then, if
// the device goes away or the node comes to belong to another device, `lost <reason>`.
// It prints no text that the device supplied. Ends when it has reported a problem, or
// when the host closes its stdin.
import { closeSync, openSync } from 'node:fs';
import process from 'node:process';
import { setInterval } from 'node:timers';
import { listUsbDevices } from './usbSysfs.mjs';

const [serial, node, root = '', interval = '1000'] = process.argv.slice(2);
if (
  !/^[A-Za-z0-9._-]{1,64}$/.test(serial ?? '') ||
  !/^\/dev\/bus\/usb\/[0-9]{3}\/[0-9]{3}$/.test(node ?? '')
) {
  process.stderr.write('usage: usbWatch.mjs <serial> <node>\n');
  process.exit(2);
}

/** What is wrong with the node, or null when it is the assigned device. */
function problem() {
  const found = listUsbDevices(root).filter(
    (device) => device.serial?.toLowerCase() === serial.toLowerCase(),
  );
  if (found.length === 0) return 'the assigned serial is no longer attached';
  if (found.length > 1) return `${found.length} attached devices have the assigned serial`;
  if (found[0].node !== node) return `the assigned phone is now at ${found[0].node}, not ${node}`;
  return null;
}

const finish = (line) => process.stdout.write(`${line}\n`, () => process.exit(0));

const check = () => {
  try {
    return problem();
  } catch (error) {
    return `the kernel's device list could not be read: ${error.message}`;
  }
};

/** What is wrong at the start, as the line to print, or null. */
function startupProblem() {
  const first = check();
  if (first !== null) return `unverified ${first}`;
  try {
    closeSync(openSync(`${root}${node}`, 'r+'));
  } catch (error) {
    return `inaccessible ${node} could not be opened read-write: ${error.code ?? error.message}`;
  }
  return null;
}

const refused = startupProblem();
if (refused !== null) finish(refused);
else {
  process.stdout.write('ok\n');
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('error', () => process.exit(0));
  setInterval(() => {
    const lost = check();
    if (lost !== null) finish(`lost ${lost}`);
  }, Number(interval));
}
