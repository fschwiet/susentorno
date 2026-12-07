import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
} from 'node:crypto';

/** The private half as PKCS#8 PEM and the public half as base64, both as `adb keygen` writes them. */
export interface AdbKeyPair {
  privateKey: string;
  publicKey: string;
}

/** The only key size and exponent ADB's public key format can carry. */
const MODULUS_BITS = 2048;
const PUBLIC_EXPONENT = 65537;

export function generateAdbKeyPair(): AdbKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: MODULUS_BITS,
    publicExponent: PUBLIC_EXPONENT,
  });
  return {
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey: encodeAdbPublicKey(publicKey),
  };
}

/** True when the private half parses and the public half belongs to it. */
export function isUsableAdbKeyPair(pair: AdbKeyPair): boolean {
  try {
    const publicKey = createPublicKey(createPrivateKey(pair.privateKey));
    return encodeAdbPublicKey(publicKey) === pair.publicKey;
  } catch {
    return false;
  }
}

/**
 * ADB's own layout, as little-endian words: the modulus length in words,
 * -1/n mod 2^32, the modulus n, 2^4096 mod n, and the exponent.
 */
export function encodeAdbPublicKey(publicKey: KeyObject): string {
  const details = publicKey.asymmetricKeyDetails;
  if (
    publicKey.asymmetricKeyType !== 'rsa' ||
    details?.modulusLength !== MODULUS_BITS ||
    details.publicExponent !== BigInt(PUBLIC_EXPONENT)
  ) {
    throw new Error(`encodeAdbPublicKey: not an RSA-${MODULUS_BITS} key with exponent 65537`);
  }
  const modulusBytes = Buffer.from(publicKey.export({ format: 'jwk' }).n!, 'base64url');
  const n = BigInt(`0x${modulusBytes.toString('hex')}`);
  const word = 1n << 32n;
  // Newton's iteration doubles the correct low bits each round: 1, 2, 4, ... 32.
  let inverse = 1n;
  for (let bits = 1; bits < 32; bits *= 2) {
    inverse = BigInt.asUintN(32, inverse * (2n - n * inverse));
  }
  return Buffer.concat([
    littleEndian(BigInt(MODULUS_BITS / 32), 4),
    littleEndian(word - inverse, 4),
    littleEndian(n, MODULUS_BITS / 8),
    littleEndian((1n << BigInt(2 * MODULUS_BITS)) % n, MODULUS_BITS / 8),
    littleEndian(BigInt(PUBLIC_EXPONENT), 4),
  ]).toString('base64');
}

function littleEndian(value: bigint, bytes: number): Buffer {
  return Buffer.from(value.toString(16).padStart(bytes * 2, '0'), 'hex').reverse();
}
