import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { platformToolsCacheDir } from './adbTools';
import {
  downloadOverHttps,
  ensurePinnedArchive,
  extractWithWindowsTar,
  PLATFORM_TOOLS,
  type Download,
  type ExtractMembers,
  type PlatformToolsRelease,
} from './platformTools';

/** One of the files a guest needs to run the pinned `adb.exe`. */
export interface AdbClientFile {
  name: string;
  data: Uint8Array;
  sha256: string;
}

const CLIENT_FILES = ['adb.exe', 'AdbWinApi.dll', 'AdbWinUsbApi.dll'];

export interface AdbClientDeps {
  homedir: string;
  download?: Download;
  extract?: ExtractMembers;
  release?: PlatformToolsRelease;
}

/**
 * Reads the guest's client from the archive android-setup cached, verified again here.
 * Downloads only if that archive is gone or damaged. Throws AdbToolsError if it cannot.
 */
export async function loadAdbClientFiles({
  homedir,
  download = downloadOverHttps,
  extract = extractWithWindowsTar,
  release = PLATFORM_TOOLS,
}: AdbClientDeps): Promise<AdbClientFile[]> {
  const archive = await ensurePinnedArchive(
    platformToolsCacheDir(homedir),
    download,
    release.windows,
  );
  const directory = mkdtempSync(join(tmpdir(), 'susentorno-adb-client-'));
  try {
    await extract(
      archive,
      CLIENT_FILES.map((name) => `platform-tools/${name}`),
      directory,
    );
    return CLIENT_FILES.map((name) => {
      const data = readFileSync(join(directory, 'platform-tools', name));
      return { name, data, sha256: createHash('sha256').update(data).digest('hex') };
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
