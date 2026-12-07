import { createConnection, type Socket } from 'node:net';
import { describeAssignedDevice, type AssignedDevice } from './assignment';
import { DeviceUnavailableError, type DeviceTransport } from './deviceTransport';

type EmulatorDevice = Extract<AssignedDevice, { kind: 'emulator' }>;

const CONNECT_TIMEOUT_MS = 5000;
const EMULATOR_RELAY = ['/nodejs/bin/node', '/opt/susentorno/emulatorRelay.mjs'];

/**
 * Carries the one connection to an emulator's ADB endpoint into the container, where
 * a fixed relay offers it on loopback. The host dials only the saved endpoint, and
 * does so before the container starts, so an absent emulator never looks like a
 * failed server.
 */
export function createEmulatorTransport(device: EmulatorDevice): DeviceTransport {
  const name = describeAssignedDevice(device);
  return {
    async acquire() {
      const socket = await dial(device, name);
      let reportLost: (reason: string) => void;
      const lost = new Promise<string>((resolve) => (reportLost = resolve));
      socket.on('error', () => {});
      socket.on('close', () => reportLost(`the ${name} closed its connection`));
      return {
        lost,
        connect(openProgram) {
          const relay = openProgram(EMULATOR_RELAY);
          relay.on('error', (error) => {
            reportLost(`the relay to the ${name} failed: ${error.message}`);
          });
          relay.on('close', () => {
            reportLost(`the ADB server closed its connection to the ${name}`);
            socket.destroy();
          });
          socket.on('close', () => relay.destroy());
          if (socket.destroyed) relay.destroy();
          else socket.pipe(relay).pipe(socket);
        },
        async release() {
          socket.destroy();
        },
      };
    },
  };
}

function dial({ host, port }: EmulatorDevice, name: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host, port });
    const fail = (reason: string) => {
      socket.destroy();
      reject(new DeviceUnavailableError(`could not connect to the ${name}: ${reason}`));
    };
    const onError = (error: Error) => fail(error.message);
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => fail('timed out'));
    socket.once('error', onError);
    socket.once('connect', () => {
      socket.setTimeout(0);
      socket.off('error', onError);
      resolve(socket);
    });
  });
}
