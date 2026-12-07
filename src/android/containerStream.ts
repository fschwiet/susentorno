import { spawn } from 'node:child_process';
import { Duplex } from 'node:stream';
import type { ReadableWritablePair } from 'node:stream/web';

const STDERR_LIMIT = 4096;

/**
 * Runs one fixed program in a container with `docker exec -i` and returns its stdin
 * and stdout as a stream. The caller names the program; relayed data travels only
 * on the stream. Ending the writable side half-closes. Destroying the stream stops
 * the docker process, which closes the program's stdin.
 *
 * A program that fails destroys the stream with an error, possibly after the end of
 * its output, so every caller needs an 'error' listener.
 */
export function openContainerStream(containerId: string, program: readonly string[]): Duplex {
  const child = spawn('docker', ['exec', '-i', containerId, ...program], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  // Documented for Node streams, though its types allow only web streams in this form.
  const pair = { readable: child.stdout, writable: child.stdin } as unknown as ReadableWritablePair;
  const stream = Duplex.from(pair);

  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text: string) => {
    stderr = (stderr + text).slice(-STDERR_LIMIT);
  });
  // Kept after the stream closes, when a late EPIPE would otherwise be unhandled.
  for (const pipe of [child.stdin, child.stdout, child.stderr]) pipe.on('error', () => {});

  child.on('error', (error) => stream.destroy(error));
  child.on('close', (code) => {
    if (code !== 0) {
      stream.destroy(new Error(stderr.trim() || `docker exec exited with code ${code}`));
    } else if (stream.readableEnded) {
      stream.destroy();
    } else {
      // Let the caller read what is already buffered.
      stream.once('end', () => stream.destroy());
    }
  });
  stream.once('close', () => child.kill());
  return stream;
}
