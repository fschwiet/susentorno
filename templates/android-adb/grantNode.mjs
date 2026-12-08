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

const USB_DEVICE_MAJOR = 189;
const [gid, path = '/dev/susentorno-usb-node'] = process.argv.slice(2);

const fail = (message) => {
  process.stderr.write(`grant USB node: ${message}\n`);
  process.exit(1);
};

if (!/^[1-9][0-9]{0,8}$/.test(gid ?? '')) fail('usage: grantNode.mjs <group id>');
const before = lstatSync(path);
// Never change anything but a USB device node, whatever was mounted here.
if (!before.isCharacterDevice() || (before.rdev >> 8) % 4096 !== USB_DEVICE_MAJOR) {
  fail('the mounted path is not a USB device node');
}
chownSync(path, before.uid, Number(gid));
chmodSync(path, 0o660);
const after = lstatSync(path);
if (after.gid !== Number(gid) || (after.mode & 0o7777) !== 0o660) fail('the change did not take');
process.stdout.write('granted\n');
