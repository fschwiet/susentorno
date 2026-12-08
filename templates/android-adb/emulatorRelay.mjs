// Presents the assigned emulator on the container's own loopback, carrying its one
// connection over stdin/stdout. The host runs it with `docker exec -i` and holds the
// other end. It takes no arguments.
import { createConnection, createServer, Socket } from 'node:net';
import process from 'node:process';

// The first port of ADB's emulator range, so the server lists it as emulator-5554.
const PORT = 5555;

const fail = (error) => {
  process.stderr.write(`emulator relay: ${error.message}\n`, () => process.exit(1));
};

// Not process.stdout or a file stream, for the reasons serverRelay.mjs gives.
const output = new Socket({ fd: 1, readable: false, writable: true });
output.on('error', fail);
process.stdin.on('error', fail);
// The host's end is gone, before or after the server connected.
process.stdin.on('end', () => process.exit(0));

const listener = createServer((server) => {
  // One connection only: the host holds exactly one to the emulator.
  listener.close();
  server.on('error', fail);
  process.stdin.pipe(server);
  server.pipe(output);
  output.on('finish', () => process.exit(0));
});
listener.maxConnections = 1;
listener.on('error', fail);
listener.listen(PORT, '127.0.0.1', () => {
  // How an emulator announces itself to a running server, which otherwise looks only
  // at startup. The server sends no reply.
  const request = `host:emulator:${PORT}`;
  const announcement = createConnection('/run/adb/server.sock');
  announcement.on('error', fail);
  announcement.end(request.length.toString(16).padStart(4, '0') + request);
  announcement.resume();
});
