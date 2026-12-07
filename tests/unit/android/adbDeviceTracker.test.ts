import { PassThrough, Duplex } from 'node:stream';
import type { ReadableWritablePair } from 'node:stream/web';
import { beforeEach, describe, expect, it } from 'vitest';
import { trackAdbDevice, type AdbDeviceState } from '../../../src/android/adbDeviceTracker';

let states: AdbDeviceState[];
let fromServer: PassThrough;
let sent: string;
let ended: Promise<void>;

const tick = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  states = [];
  sent = '';
  fromServer = new PassThrough();
  const toServer = new PassThrough().on('data', (data) => (sent += String(data)));
  // Documented for Node streams, though its types allow only web streams in this form.
  const pair = { readable: fromServer, writable: toServer } as unknown as ReadableWritablePair;
  const stream = Duplex.from(pair);
  ended = trackAdbDevice(stream, (state) => states.push(state));
});

describe('tracking the device through an ADB server', () => {
  it('asks once and follows the list as it changes, however it is split', async () => {
    const updates =
      'OKAY' +
      '0000' +
      '0013SERIAL1234\toffline\n' +
      '0018SERIAL1234\tunauthorized\n' +
      '0012SERIAL1234\tdevice\n' +
      '0000';
    for (const byte of updates) {
      fromServer.write(byte);
      await tick();
    }
    expect(sent).toBe('0012host:track-devices');
    expect(states).toEqual([
      'not answering',
      'not answering',
      'unauthorized',
      'ready',
      'not answering',
    ]);
  });

  it.each([
    ['a refusal', 'FAIL0004nope'],
    ['a malformed length', 'OKAYzzzz'],
  ])('ends on %s', async (_case, reply) => {
    fromServer.write(reply);
    await ended;
    expect(states).toEqual([]);
  });

  it('ends when the server goes away, with or without an error', async () => {
    fromServer.destroy(new Error('docker exec exited with code 1'));
    await ended;
  });

  it('ends when the server closes the connection', async () => {
    fromServer.end('OKAY0000');
    await ended;
    expect(states).toEqual(['not answering']);
  });
});
