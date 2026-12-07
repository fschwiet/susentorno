import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadAdbClientFiles } from '../../../src/android/adbClient';
import { AdbToolsError } from '../../../src/android/adbToolsError';

const sha256 = (data: string): string => createHash('sha256').update(data).digest('hex');
const ARCHIVE = 'the windows archive';
const release = {
  version: '1.2.3',
  windows: { url: 'https://example.test/tools-win.zip', sha256: sha256(ARCHIVE) },
  linux: { url: 'https://example.test/tools-linux.zip', sha256: sha256('unused') },
};

let homedir: string;
beforeEach(() => void (homedir = mkdtempSync(join(tmpdir(), 'susentorno-adb-client-test-'))));
afterEach(() => rmSync(homedir, { recursive: true, force: true }));

/** Each member's content is its own name, read out of the archive it was given. */
const extract = async (archive: string, members: string[], directory: string) => {
  expect(readFileSync(archive, 'utf8')).toBe(ARCHIVE);
  for (const member of members) {
    mkdirSync(dirname(join(directory, member)), { recursive: true });
    writeFileSync(join(directory, member), member);
  }
};

describe('loadAdbClientFiles', () => {
  it('returns the client with its digests, and downloads the archive only once', async () => {
    const downloads: string[] = [];
    const download = async (url: string) => {
      downloads.push(url);
      return Buffer.from(ARCHIVE);
    };
    const load = () => loadAdbClientFiles({ homedir, download, extract, release });
    const files = await load();
    expect(files.map(({ name }) => name)).toEqual(['adb.exe', 'AdbWinApi.dll', 'AdbWinUsbApi.dll']);
    expect(String(files[0].data)).toBe('platform-tools/adb.exe');
    expect(files[0].sha256).toBe(sha256('platform-tools/adb.exe'));
    await load();
    expect(downloads).toEqual([release.windows.url]);
  });

  it('refuses an archive that does not match its pinned digest', async () => {
    const download = async () => Buffer.from('something else');
    await expect(
      loadAdbClientFiles({ homedir, download, extract, release }),
    ).rejects.toBeInstanceOf(AdbToolsError);
  });
});
