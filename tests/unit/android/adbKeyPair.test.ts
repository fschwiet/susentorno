import { createPublicKey } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  encodeAdbPublicKey,
  generateAdbKeyPair,
  isUsableAdbKeyPair,
} from '../../../src/android/adbKeyPair';

// A throwaway pair made by `adb keygen` from Platform-Tools 37.0.3. Only its public half is kept.
const SPKI = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA78kmMaO1OeT/5nnERIMA
cBuX7xIf/mtd+64StgoV0uC84hqFCx9FbvoYMVPNZCNj91vfkXI9NhLTdL8Sb825
SAHxpeqRFqK+moMp6TqKkACzrPHjmkFHYo537IKLyazJG5TNfatHr0dhFFS2K5Gw
GLQ6T+XTr1nXohd20n/SlSsZ/OqxC4OJ3kTPEoulqCkk3c+PVvRH/QjIF5AAQVft
zwxb+cHLxp/evCQEJsQQYfxAQ1iOPyMpN0++rU+O6vZaLw7f2i7RcYKFgsD1mQLJ
F13DtJt/4qNW1SJiPt2xx8J3SbAxOXIiwHlpyhGt63wOG9CPbLDAJoMAIVpNuYbt
iwIDAQAB
-----END PUBLIC KEY-----
`;
const ADB_PUBLIC_KEY =
  'QAAAAN2tulOL7Ya5TVohAIMmwLBsj9AbDnzrrRHKaXnAInI5MbBJd8LHsd0+YiLVVqPif5u0w10XyQKZ9cCChYJx0S7a3w4vWvbqjk+tvk83KSM/jlhDQPxhEMQmBCS83p/Gy8H5WwzP7VdBAJAXyAj9R/RWj8/dJCmopYsSz0TeiYMLser8GSuV0n/Sdhei11mv0+VPOrQYsJErtlQUYUevR6t9zZQbyazJi4Lsd45iR0Ga4/GsswCQijrpKYOavqIWkeql8QFIuc1vEr900xI2PXKR31v3YyNkzVMxGPpuRR8LhRrivODSFQq2Eq77XWv+HxLvlxtwAINExHnm/+Q5taMxJsnv47gfEdXve30LfUEu0wMXgPcWbulExzIkdrBPV2FU9Mvbu6FP6FQkY7JlIKjq0TBeeFDVXr/jGWTHrzcjbPj1pciKvo5daaLQtEjcFREiOnvNVDjP/KqiaCbY7stCAxM4iZplU5v6FW3Mt14WnSJhnUpEW+baAZT3EDasbzFY2JLzQD7JlD7sATFzXLdASKx+64sHSnWEaKgBp3BjBKkRIZfJDrb5YjL7YQdhux53uQi37ayNLGaLp9k+dxj1uvGr5BWzRO1472qxnyEJTs9DlMBouFGPUvmzaLrom1+R6A1W1ddAC2FNYVOPsKojBjHmzkcTpcupd5LAp1uRlgyx7AEAAQA=';

describe('the dedicated ADB key pair', () => {
  it('encodes a public key as adb does', () => {
    expect(encodeAdbPublicKey(createPublicKey(SPKI))).toBe(ADB_PUBLIC_KEY);
  });

  it('is usable, and different every time', () => {
    const first = generateAdbKeyPair();
    const second = generateAdbKeyPair();
    expect(isUsableAdbKeyPair(first)).toBe(true);
    expect(isUsableAdbKeyPair(second)).toBe(true);
    expect(second.privateKey).not.toBe(first.privateKey);
    expect(second.publicKey).not.toBe(first.publicKey);
  });

  it('is not usable with mismatched or unreadable halves', () => {
    const pair = generateAdbKeyPair();
    const { publicKey } = generateAdbKeyPair();
    expect(isUsableAdbKeyPair({ ...pair, publicKey })).toBe(false);
    expect(isUsableAdbKeyPair({ ...pair, privateKey: 'nonsense' })).toBe(false);
  });
});
