// Copies one connection between stdin/stdout and the ADB server's private socket.
// The host runs it with `docker exec -i`, once per connection. It takes no arguments.
import { createConnection, Socket } from 'node:net';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';

const SERVER = '/run/adb/server.sock';
const USB_PACKET = 512;
const QUIET_MS = 100;
const MAX_NUDGE_INTERVAL_MS = 2000;
/** How many nudges follow an upload that the server's socket has taken completely. */
const FINAL_NUDGES = 5;

const fail = (error) => {
  process.stderr.write(`ADB server relay: ${error.message}\n`, () => process.exit(1));
};

// A socket waits for a host that reads slowly. process.stdout would block the other
// direction meanwhile, and a file stream gives up, because this pipe is non-blocking.
const output = new Socket({ fd: 1, readable: false, writable: true });
// Half-open, so a client that has finished sending still gets the rest of its reply.
const server = createConnection({ path: SERVER, allowHalfOpen: true });

server.on('error', fail);
output.on('error', fail);
process.stdin.on('error', fail);

// usbipd-win loses the zero-length USB packet that must end a payload of whole USB
// packets, so the phone waits for more, and the upload freezes until any other message
// reaches the phone: https://github.com/dorssel/usbipd-win/issues/924
// When an upload goes quiet, this has the server send such a message. Nothing here can
// see whether the phone is waiting, so an upload that is only slow gets nudged too.
let unsettledBytes = 0;
let finalNudges = 0;
let interval = QUIET_MS;
let timer;
let nudgeConnection;

function onProgress() {
  finalNudges = 0;
  interval = QUIET_MS;
  clearTimeout(timer);
  timer = setTimeout(onQuiet, interval);
}

function onQuiet() {
  const blocked = server.writableNeedDrain;
  // Less than one packet cannot freeze, so requests and typing in a shell cause no nudges.
  if (!blocked && (unsettledBytes < USB_PACKET || finalNudges >= FINAL_NUDGES)) {
    unsettledBytes = 0;
    return;
  }
  if (!blocked) finalNudges++;
  nudge();
  interval = Math.min(interval * 2, MAX_NUDGE_INTERVAL_MS);
  timer = setTimeout(onQuiet, interval);
}

/** Runs a command that does nothing on the phone. At most one is open at a time. */
function nudge() {
  nudgeConnection?.destroy();
  const connection = createConnection(SERVER);
  nudgeConnection = connection;
  // The upload's own connection reports a server that has gone.
  connection.on('error', () => {});
  connection.write('0012host:transport-any');
  connection.once('data', () => {
    connection.write('0009exec:true');
    connection.resume();
  });
}

process.stdin.on('data', (chunk) => {
  unsettledBytes += chunk.length;
  onProgress();
});
server.on('drain', onProgress);

process.stdin.pipe(server);
server.pipe(output);
// The server never half-closes, so the end of its output ends the connection.
output.on('finish', () => process.exit(0));
