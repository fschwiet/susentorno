import { createServer, type AddressInfo, type Server } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { probeAdbService } from '../../../src/android/adbEndpoint';
import { startAdbSshListener, type AdbSshListener } from '../../../src/android/adbSshListener';
import { generateSshKeyPair } from '../../../src/android/sshKeyPair';

const assignment = {
  sshHostKey: generateSshKeyPair('host'),
  forwardingKey: generateSshKeyPair('forwarding'),
};
let listener: AdbSshListener;
let relaysOpened: number;

beforeEach(async () => {
  relaysOpened = 0;
  listener = await startAdbSshListener({
    address: '127.0.0.1',
    port: 0,
    hostKey: assignment.sshHostKey,
    forwardingKey: assignment.forwardingKey,
    openRelay: () => {
      relaysOpened++;
      return undefined;
    },
  });
});
afterEach(() => listener.close());

const probe = (overrides: object = {}) =>
  probeAdbService({ address: '127.0.0.1', port: listener.port, assignment, ...overrides });

describe('probeAdbService', () => {
  it('recognizes the service for this assignment, with no device behind it', async () => {
    expect(await probe()).toBe('serving');
    expect(relaysOpened).toBe(0);
  });

  it.each(['sshHostKey', 'forwardingKey'])('tells a service with another %s apart', async (key) => {
    const changed = { ...assignment, [key]: generateSshKeyPair('other') };
    expect(await probe({ assignment: changed })).toBe('other-keys');
  });

  it('reports a closed port', async () => {
    const { port } = listener;
    await listener.close();
    expect(await probe({ port })).toBe('unreachable');
  });

  it('gives up on a service that never answers', async () => {
    const silent: Server = createServer(() => {});
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = silent.address() as AddressInfo;
      expect(await probe({ port, timeoutMs: 200 })).toBe('unreachable');
    } finally {
      silent.close();
    }
  });
});
