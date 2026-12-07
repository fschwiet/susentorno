// Copies one connection between stdin/stdout and the ADB server's private socket.
// The host runs it with `docker exec -i`, once per connection. It takes no arguments.
import { createConnection, Socket } from 'node:net';
import process from 'node:process';

const fail = (error) => {
  process.stderr.write(`ADB server relay: ${error.message}\n`, () => process.exit(1));
};

// A socket waits for a host that reads slowly. process.stdout would block the other
// direction meanwhile, and a file stream gives up, because this pipe is non-blocking.
const output = new Socket({ fd: 1, readable: false, writable: true });
// Half-open, so a client that has finished sending still gets the rest of its reply.
const server = createConnection({ path: '/run/adb/server.sock', allowHalfOpen: true });

server.on('error', fail);
output.on('error', fail);
process.stdin.on('error', fail);
process.stdin.pipe(server);
server.pipe(output);
// The server never half-closes, so the end of its output ends the connection.
output.on('finish', () => process.exit(0));
