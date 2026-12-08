import type { Duplex } from 'node:stream';
import { frameAdbRequest, parseAdbLength } from './adbFraming';

/**
 * Sends one `host:` request to an ADB server and returns its reply, for the host's
 * own questions to the server. Uses up the stream.
 */
export function adbHostRequest(stream: Duplex, request: string, timeoutMs = 5000): Promise<string> {
  return new Promise((resolve, reject) => {
    let received = Buffer.alloc(0);
    const settle = (result: string | Error) => {
      clearTimeout(timer);
      stream.off('data', onData);
      stream.destroy();
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    // Every reply is OKAY or FAIL, then a four-digit hex length, then that many bytes.
    const onData = (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      if (received.length < 8) return;
      const length = parseAdbLength(received.toString('latin1', 4, 8));
      if (length === undefined) return settle(new Error('the ADB server sent a malformed reply'));
      if (received.length < 8 + length) return;
      const body = received.toString('utf8', 8, 8 + length);
      const ok = received.toString('latin1', 0, 4) === 'OKAY';
      settle(ok ? body : new Error(`the ADB server refused ${request}: ${body}`));
    };
    const timer = setTimeout(
      () => settle(new Error(`the ADB server did not answer ${request}`)),
      timeoutMs,
    );
    // Stays attached: destroying the stream can still raise one.
    stream.on('error', settle);
    stream.on('close', () => settle(new Error('the ADB server closed the connection')));
    stream.on('data', onData);
    stream.write(frameAdbRequest(request));
  });
}
