import { describe, expect, it } from 'vitest';
import { frameAdbRequest, parseAdbLength } from '../../../src/android/adbFraming';

describe('framing an ADB request', () => {
  it('puts the length of the text in bytes, as four hex digits, before it', () => {
    expect(frameAdbRequest('host:version')).toBe('000chost:version');
    expect(frameAdbRequest('host:track-devices')).toBe('0012host:track-devices');
    // Two bytes in UTF-8, one character.
    expect(frameAdbRequest('é')).toBe('0002é');
  });

  it('refuses text too long for four digits', () => {
    expect(frameAdbRequest('a'.repeat(0xffff))).toMatch(/^ffff/);
    expect(() => frameAdbRequest('a'.repeat(0x10000))).toThrow(RangeError);
  });
});

describe('reading an ADB length', () => {
  it.each([
    ['0000', 0],
    ['000c', 12],
    ['00FF', 255],
    ['ffff', 65535],
  ])('reads %s', (digits, length) => {
    expect(parseAdbLength(digits)).toBe(length);
  });

  it.each([
    ['non-hex text', 'zzzz'],
    ['a valid prefix followed by junk', '12zz'],
    ['a sign', '-1ab'],
    ['a plus sign', '+1ab'],
    ['a hex prefix', '0x1a'],
    ['padding', ' 1ab'],
    ['too few digits', '12'],
    ['too many digits', '00012'],
    ['nothing', ''],
    ['a newline', '12\n3'],
  ])('rejects %s', (_case, digits) => {
    expect(parseAdbLength(digits)).toBeUndefined();
  });
});
