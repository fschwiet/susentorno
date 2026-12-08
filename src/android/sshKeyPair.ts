import ssh2 from 'ssh2';

/** Both halves in OpenSSH's own text formats, which `ssh.exe` and `ssh2` read as they are. */
export interface SshKeyPair {
  privateKey: string;
  publicKey: string;
}

/**
 * ssh2 drops a leading zero byte from the public half, so about 1 in 256 of the
 * ed25519 pairs it generates is malformed. Regenerate on that.
 */
const MAX_GENERATION_ATTEMPTS = 10;

export function generateSshKeyPair(comment: string): SshKeyPair {
  for (let attempt = 0; attempt < MAX_GENERATION_ATTEMPTS; attempt++) {
    const keys = ssh2.utils.generateKeyPairSync('ed25519', { comment });
    const pair = { privateKey: keys.private, publicKey: keys.public };
    if (isUsableSshKeyPair(pair)) return pair;
  }
  throw new Error(
    `generateSshKeyPair: produced an unusable key pair ${MAX_GENERATION_ATTEMPTS} times in a row`,
  );
}

/** True when both halves parse and the public half verifies what the private half signs. */
export function isUsableSshKeyPair(pair: SshKeyPair): boolean {
  const parsedPrivate = ssh2.utils.parseKey(pair.privateKey);
  const publicKey = ssh2.utils.parseKey(pair.publicKey);
  if (parsedPrivate instanceof Error || publicKey instanceof Error) return false;
  // ssh2 returns an array for a modern OpenSSH private key; its types say otherwise.
  const privateKey = Array.isArray(parsedPrivate) ? parsedPrivate[0] : parsedPrivate;
  if (!privateKey.isPrivateKey()) return false;
  const probe = Buffer.from('susentorno');
  const signature: unknown = privateKey.sign(probe);
  return Buffer.isBuffer(signature) && publicKey.verify(probe, signature) === true;
}
