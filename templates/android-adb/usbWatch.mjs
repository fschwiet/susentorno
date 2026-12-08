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
//
// Run as a program it reads the process's arguments and streams. Imported, it exports
// the same logic with its streams, clock and exit passed in, for tests.
import { closeSync, openSync } from 'node:fs';
import process from 'node:process';
import { clearInterval, setInterval } from 'node:timers';
import { pathToFileURL } from 'node:url';
import { listUsbDevices } from './usbSysfs.mjs';

/** The arguments as a watch, or null when they are not a serial and a node this program accepts. */
export function parseWatchArguments(args) {
  const [serial, node, root = '', interval = '1000'] = args;
  if (
    !/^[A-Za-z0-9._-]{1,64}$/.test(serial ?? '') ||
    !/^\/dev\/bus\/usb\/[0-9]{3}\/[0-9]{3}$/.test(node ?? '')
  ) {
    return null;
  }
  return { serial, node, root, intervalMs: Number(interval) };
}

/** What is wrong with the node, or null when it is the assigned device. */
function problem({ serial, node, root }) {
  const found = listUsbDevices(root).filter(
    (device) => device.serial?.toLowerCase() === serial.toLowerCase(),
  );
  if (found.length === 0) return 'the assigned serial is no longer attached';
  if (found.length > 1) return `${found.length} attached devices have the assigned serial`;
  if (found[0].node !== node) return `the assigned phone is now at ${found[0].node}, not ${node}`;
  return null;
}

const check = (watch) => {
  try {
    return problem(watch);
  } catch (error) {
    return `the kernel's device list could not be read: ${error.message}`;
  }
};

/** What is wrong at the start, as the line to print, or null. */
function startupProblem(watch) {
  const first = check(watch);
  if (first !== null) return `unverified ${first}`;
  try {
    closeSync(openSync(`${watch.root}${watch.node}`, 'r+'));
  } catch (error) {
    return `inaccessible ${watch.node} could not be opened read-write: ${error.code ?? error.message}`;
  }
  return null;
}

const everyInterval = (callback, ms) => {
  const timer = setInterval(callback, ms);
  return () => clearInterval(timer);
};

/**
 * Starts watching. `stdout` has `write(text, callback)`, `stdin` is the host's end of the
 * stream, `exit(code)` ends the program, and `every(callback, ms)` returns a function that
 * cancels what it started.
 */
export function watchDevice(watch, { stdin, stdout, exit, every = everyInterval }) {
  let cancel = () => {};
  const finish = (line) =>
    stdout.write(`${line}\n`, () => {
      cancel();
      exit(0);
    });

  const refused = startupProblem(watch);
  if (refused !== null) return finish(refused);

  stdout.write('ok\n');
  stdin.resume();
  stdin.on('end', () => exit(0));
  stdin.on('error', () => exit(0));
  cancel = every(() => {
    const lost = check(watch);
    if (lost !== null) finish(`lost ${lost}`);
  }, watch.intervalMs);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const watch = parseWatchArguments(process.argv.slice(2));
  if (watch === null) {
    process.stderr.write('usage: usbWatch.mjs <serial> <node>\n');
    process.exit(2);
  }
  watchDevice(watch, {
    stdin: process.stdin,
    stdout: process.stdout,
    exit: (code) => process.exit(code),
  });
}
