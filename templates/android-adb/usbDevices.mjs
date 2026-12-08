// Prints the USB devices the kernel lists, as a JSON array, and exits. It takes no
// arguments in the container. The host runs it in a container with no device at all,
// to learn which node a serial has now.
import process from 'node:process';
import { listUsbDevices } from './usbSysfs.mjs';

try {
  process.stdout.write(`${JSON.stringify(listUsbDevices(process.argv[2]))}\n`);
} catch (error) {
  process.stderr.write(`USB device list: ${error.message}\n`);
  process.exitCode = 1;
}
