// Sets one USB device node to a dedicated group and mode 0660, and exits. This is the
// only thing the helper container does. It runs as root with only CAP_CHOWN, no
// network, and the one verified node mounted at a fixed path:
//
//   grantNode.mjs <group id> [path]
//
// Docker Desktop's kernel creates the node as root:root 0600, which a non-root user can
// never open through any group. The path argument is for tests.
import { chmodSync, chownSync, lstatSync } from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const USB_DEVICE_MAJOR = 189;
const DEFAULT_PATH = '/dev/susentorno-usb-node';

/** Why the node was not changed. */
export class GrantError extends Error {}

/**
 * Changes the node and returns once the change is confirmed. `fs` is the file system,
 * so that a test can offer a device node that a plain directory cannot be.
 */
export function grantNode(gid, path = DEFAULT_PATH, fs = { lstatSync, chownSync, chmodSync }) {
  if (!/^[1-9][0-9]{0,8}$/.test(gid ?? '')) throw new GrantError('usage: grantNode.mjs <group id>');
  const before = fs.lstatSync(path);
  // Never change anything but a USB device node, whatever was mounted here.
  if (!before.isCharacterDevice() || (before.rdev >> 8) % 4096 !== USB_DEVICE_MAJOR) {
    throw new GrantError('the mounted path is not a USB device node');
  }
  fs.chownSync(path, before.uid, Number(gid));
  fs.chmodSync(path, 0o660);
  const after = fs.lstatSync(path);
  if (after.gid !== Number(gid) || (after.mode & 0o7777) !== 0o660) {
    throw new GrantError('the change did not take');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    grantNode(...process.argv.slice(2, 4));
    process.stdout.write('granted\n');
  } catch (error) {
    process.stderr.write(`grant USB node: ${error.message}\n`);
    process.exit(1);
  }
}
