import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { adbHostRequest } from '../../../src/android/adbHostRequest';

function serverSaying(reply: string): { stream: PassThrough; sent: () => string } {
  const stream = new PassThrough();
  let sent = '';
  stream.on('data', () => {});
  stream.write = ((chunk: string) => {
    sent += chunk;
    // What the client wrote is not read back: the reply is pushed in its place.
    stream.push(Buffer.from(reply, 'latin1'));
    return true;
  }) as typeof stream.write;
  return { stream, sent: () => sent };
}

describe('asking an ADB server a host question', () => {
  it('frames the request and returns the body of an OKAY reply', async () => {
    const server = serverSaying('OKAY0004001f');
    await expect(adbHostRequest(server.stream, 'host:version')).resolves.toBe('001f');
    expect(server.sent()).toBe('000chost:version');
  });

  it('reports a FAIL reply with its message', async () => {
    const server = serverSaying('FAIL0004nope');
    await expect(adbHostRequest(server.stream, 'host:version')).rejects.toThrow(
      /refused host:version: nope/,
    );
  });

  it.each(['zzzz', '12zz', '-001', '0x10'])(
    'rejects a reply whose length is %j as malformed',
    async (length) => {
      const server = serverSaying(`OKAY${length}abcd`);
      await expect(adbHostRequest(server.stream, 'host:version')).rejects.toThrow(/malformed/);
    },
  );
});
