import { Duplex } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  AdbRefusedError,
  readFirstDeviceState,
  runShellEcho,
  SHELL_ECHO_TEXT,
} from '../../../src/android/adbDeviceProbe';

/** An ADB server stream: each length-prefixed request gets what `answer` returns, if anything. */
function fakeServer(answer: (request: string) => string | undefined) {
  const requests: string[] = [];
  let pending = '';
  const stream = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      pending += chunk.toString('latin1');
      while (pending.length >= 4) {
        const end = 4 + parseInt(pending.slice(0, 4), 16);
        if (pending.length < end) break;
        const request = pending.slice(4, end);
        pending = pending.slice(end);
        requests.push(request);
        const reply = answer(request);
        if (reply !== undefined) stream.push(Buffer.from(reply, 'latin1'));
      }
      callback();
    },
  });
  return { stream, requests };
}

const list = (text: string) => `OKAY${text.length.toString(16).padStart(4, '0')}${text}`;
const fail = (text: string) => `FAIL${text.length.toString(16).padStart(4, '0')}${text}`;

describe('reading the device state from an ADB server', () => {
  it.each([
    ['ready', 'SERIAL1\tdevice\n'],
    ['unauthorized', 'SERIAL1\tunauthorized\n'],
    ['not answering', 'SERIAL1\toffline\n'],
    ['not answering', ''],
  ])('reports %s for the list %j and stops listening', async (state, text) => {
    const { stream } = fakeServer(() => list(text));
    expect(await readFirstDeviceState(stream, 1000)).toBe(state);
    expect(stream.destroyed).toBe(true);
  });

  it('rejects when the server says nothing in time, refuses, or goes away', async () => {
    const silent = fakeServer(() => undefined);
    await expect(readFirstDeviceState(silent.stream, 30)).rejects.toThrow(/did not report/);
    expect(silent.stream.destroyed).toBe(true);
    await expect(readFirstDeviceState(fakeServer(() => 'FAIL0000').stream, 1000)).rejects.toThrow(
      /closed/,
    );
    const broken = fakeServer(() => undefined);
    const rejected = readFirstDeviceState(broken.stream, 1000);
    broken.stream.destroy(new Error('docker exec exited with code 1'));
    await expect(rejected).rejects.toThrow(/docker exec exited/);
  });
});

describe('running the fixed shell echo through an ADB server', () => {
  const serving = (output: string) =>
    fakeServer((request) => (request.startsWith('host:transport:') ? 'OKAY' : `OKAY${output}`));

  it('targets the assigned serial, sends a fixed command, and returns the output', async () => {
    const { stream, requests } = serving(`${SHELL_ECHO_TEXT}\r\n`);
    const output = runShellEcho(stream, 'SERIAL1', 1000);
    setTimeout(() => stream.push(null), 10);
    expect(await output).toBe(`${SHELL_ECHO_TEXT}\r\n`);
    expect(requests).toEqual(['host:transport:SERIAL1', `shell:echo ${SHELL_ECHO_TEXT}`]);
  });

  it('works when the replies arrive a byte at a time', async () => {
    const { stream } = fakeServer(() => undefined);
    const output = runShellEcho(stream, 'SERIAL1', 1000);
    for (const byte of `OKAYOKAY${SHELL_ECHO_TEXT}`) stream.push(Buffer.from(byte));
    stream.push(null);
    expect(await output).toBe(SHELL_ECHO_TEXT);
  });

  it('rejects with AdbRefusedError when the server refuses either request', async () => {
    const transport = fakeServer(() => fail('device unauthorized.'));
    await expect(runShellEcho(transport.stream, 'SERIAL1', 1000)).rejects.toThrow(AdbRefusedError);
    const shell = fakeServer((request) =>
      request.startsWith('host:transport:') ? 'OKAY' : fail('closed'),
    );
    await expect(runShellEcho(shell.stream, 'SERIAL1', 1000)).rejects.toThrow(/refused.*closed/);
  });

  it('is bounded in time, whatever stage it is stuck at', async () => {
    const none = fakeServer(() => undefined);
    await expect(runShellEcho(none.stream, 'SERIAL1', 30)).rejects.toThrow(/did not answer/);
    expect(none.stream.destroyed).toBe(true);
    const stuck = fakeServer((request) =>
      request.startsWith('host:transport:') ? 'OKAY' : 'OKAY',
    );
    await expect(runShellEcho(stuck.stream, 'SERIAL1', 30)).rejects.toThrow(/did not answer/);
  });

  it.each(['12zz', '-001', '0x10', ' 010'])(
    'rejects a refusal whose length is %j as malformed',
    async (length) => {
      const server = fakeServer(() => `FAIL${length}nope`);
      await expect(runShellEcho(server.stream, 'SERIAL1', 1000)).rejects.toThrow(/malformed/);
    },
  );

  it('rejects on a malformed reply, an early close, and a stream error', async () => {
    await expect(runShellEcho(fakeServer(() => 'XXXX').stream, 'SERIAL1', 1000)).rejects.toThrow(
      /malformed/,
    );
    const early = fakeServer(() => undefined);
    const closed = runShellEcho(early.stream, 'SERIAL1', 1000);
    early.stream.push(null);
    await expect(closed).rejects.toThrow(/closed/);
    const broken = fakeServer(() => undefined);
    const errored = runShellEcho(broken.stream, 'SERIAL1', 1000);
    broken.stream.destroy(new Error('boom'));
    await expect(errored).rejects.toThrow('boom');
  });

  it('keeps no more than a bounded amount of output', async () => {
    const { stream } = serving('x'.repeat(100_000));
    const output = await runShellEcho(stream, 'SERIAL1', 1000);
    expect(output.length).toBeLessThan(10_000);
    expect(stream.destroyed).toBe(true);
  });

  it('refuses a serial that is not safe to put in a request', async () => {
    const { stream, requests } = serving('');
    await expect(runShellEcho(stream, 'A;rm -rf', 1000)).rejects.toThrow(/not a usable USB serial/);
    expect(requests).toEqual([]);
  });
});
