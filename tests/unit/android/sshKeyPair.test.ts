import { describe, expect, it } from 'vitest';
import { generateSshKeyPair, isUsableSshKeyPair } from '../../../src/android/sshKeyPair';

describe('generateSshKeyPair', () => {
  // ssh2 mangles about 1 in 256 pairs, so a small sample would usually miss it.
  it('always returns a full-length ed25519 public key', () => {
    for (let i = 0; i < 1500; i++) {
      const [type, blob, comment] = generateSshKeyPair('a-comment').publicKey.trim().split(' ');
      expect([type, comment]).toEqual(['ssh-ed25519', 'a-comment']);
      // string "ssh-ed25519" (4 + 11 bytes) + string key (4 + 32 bytes)
      expect(Buffer.from(blob, 'base64')).toHaveLength(51);
    }
  }, 30_000);
});

describe('isUsableSshKeyPair', () => {
  it('rejects halves of different pairs, and text that is not a key', () => {
    const a = generateSshKeyPair('a');
    const b = generateSshKeyPair('b');
    expect(isUsableSshKeyPair(a)).toBe(true);
    expect(isUsableSshKeyPair({ ...a, publicKey: b.publicKey })).toBe(false);
    expect(isUsableSshKeyPair({ ...a, privateKey: a.publicKey })).toBe(false);
    expect(isUsableSshKeyPair({ ...a, privateKey: '' })).toBe(false);
  });
});
