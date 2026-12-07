import type { Duplex } from 'node:stream';

/** `not answering` covers everything between the two, such as a device still connecting. */
export type AdbDeviceState = 'ready' | 'unauthorized' | 'not answering';

/**
 * Asks an ADB server to report its devices and calls back with each update, for as
 * long as the stream lasts. Resolves when it can report no more. Never rejects.
 */
export function trackAdbDevice(
  stream: Duplex,
  onState: (state: AdbDeviceState) => void,
): Promise<void> {
  return new Promise((resolve) => {
    let received = '';
    let accepted = false;
    // Stays attached: destroying the stream can still raise one.
    stream.on('error', () => {});
    stream.on('end', () => stream.destroy());
    stream.on('close', () => resolve());
    stream.on('data', (chunk: Buffer) => {
      received += chunk.toString('latin1');
      if (!accepted) {
        if (received.length < 4) return;
        if (!received.startsWith('OKAY')) return void stream.destroy();
        accepted = true;
        received = received.slice(4);
      }
      // Each update is the whole list, after its length as four hex digits.
      while (received.length >= 4) {
        const prefix = received.slice(0, 4);
        if (!/^[0-9a-f]{4}$/i.test(prefix)) return void stream.destroy();
        const end = 4 + parseInt(prefix, 16);
        if (received.length < end) return;
        onState(stateOf(received.slice(4, end)));
        received = received.slice(end);
      }
    });
    const request = 'host:track-devices';
    stream.write(request.length.toString(16).padStart(4, '0') + request);
  });
}

/**
 * The server only ever holds the assigned device. A guest can make it list that
 * device twice, through a forward to itself, so the most useful entry counts.
 */
function stateOf(list: string): AdbDeviceState {
  const states = list.split('\n').map((line) => line.split('\t')[1]);
  // An authorized device in one of its other modes still takes the commands it can.
  if (states.some((state) => /^(device|recovery|rescue|sideload)$/.test(state ?? ''))) {
    return 'ready';
  }
  return states.includes('unauthorized') ? 'unauthorized' : 'not answering';
}
