import ssh2 from 'ssh2';
import { ADB_SSH_PORT } from '../hostNetwork/adbFirewallRule';
import type { AndroidAssignment } from './assignment';

/** `other-keys` is an SSH service that is not serving this assignment as it is saved now. */
export type AdbServiceState = 'serving' | 'other-keys' | 'unreachable';

export interface ProbeAdbServiceOptions {
  address: string;
  port?: number;
  assignment: Pick<AndroidAssignment, 'sshHostKey' | 'forwardingKey'>;
  timeoutMs?: number;
}

/**
 * Connects as a guest would, checking both keys. It opens no channel, so it says
 * nothing about the device and needs none.
 */
export function probeAdbService({
  address,
  port = ADB_SSH_PORT,
  assignment,
  timeoutMs = 10_000,
}: ProbeAdbServiceOptions): Promise<AdbServiceState> {
  const expected = ssh2.utils.parseKey(assignment.sshHostKey.publicKey);
  if (expected instanceof Error) throw expected;
  return new Promise((resolve) => {
    const client = new ssh2.Client();
    const finish = (state: AdbServiceState): void => {
      clearTimeout(timer);
      client.destroy();
      resolve(state);
    };
    // ssh2's own deadline does not cover a connection that never opens.
    const timer = setTimeout(() => finish('unreachable'), timeoutMs);
    let keyRejected = false;
    client.on('ready', () => finish('serving'));
    client.on('error', (error) =>
      finish(keyRejected || error.level === 'client-authentication' ? 'other-keys' : 'unreachable'),
    );
    client.on('close', () => finish('unreachable'));
    client.connect({
      host: address,
      port,
      username: 'adb',
      privateKey: assignment.forwardingKey.privateKey,
      hostVerifier: (key: Buffer) => {
        keyRejected = !key.equals(expected.getPublicSSH());
        return !keyRejected;
      },
    });
  });
}
