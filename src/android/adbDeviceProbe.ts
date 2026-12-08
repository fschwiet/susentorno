import type { Duplex } from 'node:stream';
import { frameAdbRequest, parseAdbLength } from './adbFraming';
import { trackAdbDevice, type AdbDeviceState } from './adbDeviceTracker';
import { requireSerial } from './usbipd';

/** What the fixed shell command prints. Fixed, so nothing a device says is ever in a request. */
export const SHELL_ECHO_TEXT = 'susentorno-android-check';
const SHELL_ECHO_REQUEST = `shell:echo ${SHELL_ECHO_TEXT}`;
/** The command's whole answer is a few dozen bytes; anything more is already wrong. */
const OUTPUT_LIMIT = 4096;

/** The ADB server answered a request with FAIL, which is an observation and not a fault of the probe. */
export class AdbRefusedError extends Error {}

/**
 * The first device state an ADB server reports, then stops listening. Rejects if it reports
 * none in time or the stream ends first. Uses up the stream and always destroys it.
 */
export function readFirstDeviceState(stream: Duplex, timeoutMs: number): Promise<AdbDeviceState> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (result: AdbDeviceState | Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.destroy();
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    const timer = setTimeout(
      () => settle(new Error(`the ADB server did not report its devices within ${timeoutMs} ms`)),
      timeoutMs,
    );
    stream.on('error', settle);
    void trackAdbDevice(stream, settle).then(() =>
      settle(new Error('the ADB server closed the connection before reporting its devices')),
    );
  });
}

/**
 * Runs the fixed shell echo on the device with this serial, through an ADB server, and returns
 * what it printed. Rejects with AdbRefusedError if the server refuses, and with an ordinary
 * error for anything else, including taking longer than the time allowed. Uses up the stream
 * and always destroys it.
 */
export function runShellEcho(stream: Duplex, serial: string, timeoutMs: number): Promise<string> {
  const request = (text: string): void => {
    stream.write(frameAdbRequest(text));
  };
  return new Promise((resolve, reject) => {
    requireSerial(serial);
    let phase: 'transport' | 'shell' | 'output' = 'transport';
    let received = Buffer.alloc(0);
    let settled = false;
    const settle = (result: string | Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.destroy();
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    const timer = setTimeout(
      () => settle(new Error(`the ADB server did not answer within ${timeoutMs} ms`)),
      timeoutMs,
    );
    const keepOutput = (): void => {
      if (received.length >= OUTPUT_LIMIT) settle(received.toString('utf8', 0, OUTPUT_LIMIT));
    };
    stream.on('error', settle);
    stream.on('end', () => {
      if (phase === 'output') settle(received.toString('utf8'));
      else settle(new Error('the ADB server closed the connection before answering'));
    });
    stream.on('close', () => {
      if (phase !== 'output') settle(new Error('the ADB server closed the connection'));
    });
    stream.on('data', (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      // Each request is answered OKAY, or FAIL with a four-digit hex length and a message.
      while (phase !== 'output') {
        if (received.length < 4) return;
        const status = received.toString('latin1', 0, 4);
        if (status === 'OKAY') {
          received = received.subarray(4);
          if (phase === 'transport') {
            phase = 'shell';
            request(SHELL_ECHO_REQUEST);
          } else {
            phase = 'output';
          }
        } else if (status === 'FAIL') {
          if (received.length < 8) return;
          const length = parseAdbLength(received.toString('latin1', 4, 8));
          if (length === undefined)
            return settle(new Error('the ADB server sent a malformed reply'));
          if (received.length < 8 + length) return;
          const reason = received.toString('utf8', 8, 8 + length);
          return settle(new AdbRefusedError(`the ADB server refused the request: ${reason}`));
        } else {
          return settle(new Error('the ADB server sent a malformed reply'));
        }
      }
      keepOutput();
    });
    request(`host:transport:${serial}`);
  });
}
