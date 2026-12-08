import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  attachmentRecordFile,
  clearAttachmentRecord,
  readAttachmentRecord,
  saveAttachmentRecord,
} from '../../../src/android/attachmentRecord';
import {
  androidAssignmentFile,
  clearAndroidAssignment,
  saveAndroidAssignment,
} from '../../../src/android/assignment';
import { envPaths } from '../../../src/envPaths';

let cwd: string;
const paths = () => envPaths(cwd);

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'susentorno-attachment-'));
  mkdirSync(paths().root);
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

describe('the record of a phone this environment attached', () => {
  it('holds the serial and nothing else', () => {
    saveAttachmentRecord(paths(), 'test', 'SERIAL1');
    expect(readAttachmentRecord(paths(), 'test')).toBe('SERIAL1');
    expect(JSON.parse(readFileSync(attachmentRecordFile(paths(), 'test'), 'utf8'))).toEqual({
      serial: 'SERIAL1',
    });
  });

  it('belongs to one isolation name, and the unnamed one is not "default"', () => {
    saveAttachmentRecord(paths(), 'test', 'A1');
    saveAttachmentRecord(paths(), undefined, 'B2');
    expect(readAttachmentRecord(paths(), 'test')).toBe('A1');
    expect(readAttachmentRecord(paths(), undefined)).toBe('B2');
    expect(readAttachmentRecord(paths(), 'default')).toBeUndefined();
  });

  it('is replaced by a later one, and is gone once cleared, however often', () => {
    saveAttachmentRecord(paths(), 'test', 'A1');
    saveAttachmentRecord(paths(), 'test', 'B2');
    expect(readAttachmentRecord(paths(), 'test')).toBe('B2');
    clearAttachmentRecord(paths(), 'test');
    clearAttachmentRecord(paths(), 'test');
    expect(readAttachmentRecord(paths(), 'test')).toBeUndefined();
  });

  it('survives clearing the assignment, which is how a leftover is still found', () => {
    saveAndroidAssignment(paths(), 'test', { kind: 'usb', serial: 'A1' });
    saveAttachmentRecord(paths(), 'test', 'A1');
    clearAndroidAssignment(paths(), 'test');
    expect(readAttachmentRecord(paths(), 'test')).toBe('A1');
  });

  it('is kept apart from the assignment directory', () => {
    expect(dirname(attachmentRecordFile(paths(), 'test'))).not.toBe(
      dirname(androidAssignmentFile(paths(), 'test')),
    );
  });

  it.each([
    ['not JSON', 'not json'],
    ['no serial', '{}'],
    ['a serial that is not text', '{"serial":5}'],
    ['a serial that is not safe to carry', '{"serial":"A B&calc"}'],
    ['nothing', ''],
  ])('is treated as absent, not as an error, when it holds %s', (_case, text) => {
    saveAttachmentRecord(paths(), 'test', 'A1');
    writeFileSync(attachmentRecordFile(paths(), 'test'), text);
    expect(readAttachmentRecord(paths(), 'test')).toBeUndefined();
  });

  it('is treated as absent when its place holds a directory', () => {
    mkdirSync(attachmentRecordFile(paths(), 'test'), { recursive: true });
    expect(readAttachmentRecord(paths(), 'test')).toBeUndefined();
  });

  it('refuses a serial it could not trust, saving nothing', () => {
    expect(() => saveAttachmentRecord(paths(), 'test', '2-3 --force')).toThrow(/serial/);
    expect(readAttachmentRecord(paths(), 'test')).toBeUndefined();
  });

  it('is replaced by a later attachment even when it was damaged', () => {
    saveAttachmentRecord(paths(), 'test', 'A1');
    writeFileSync(attachmentRecordFile(paths(), 'test'), 'garbage');
    saveAttachmentRecord(paths(), 'test', 'B2');
    expect(readAttachmentRecord(paths(), 'test')).toBe('B2');
  });
});
