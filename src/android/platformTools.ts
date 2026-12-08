import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execa } from 'execa';
import { writeFileAtomic } from '../writeFileAtomic';
import { AdbToolsError } from './adbToolsError';

interface PinnedArchive {
  url: string;
  sha256: string;
}

export interface PlatformToolsRelease {
  version: string;
  /** For the guest's `adb.exe`. */
  windows: PinnedArchive;
  /** For the ADB server's container. */
  linux: PinnedArchive;
}

/**
 * The one release both ends of the connection use: an ADB client that finds a
 * server of another version kills it. To move to another, take the file names from
 * https://dl.google.com/android/repository/repository2-3.xml, check each download
 * against the size and SHA-1 there, and pin its SHA-256 here.
 */
export const PLATFORM_TOOLS: PlatformToolsRelease = {
  version: '37.0.3',
  windows: {
    url: 'https://dl.google.com/android/repository/platform-tools_r37.0.3-win.zip',
    sha256: '89d108360a3bf2924d3bea837239edaccc22fd6ff5befd3787c4348a9fe4f09d',
  },
  linux: {
    url: 'https://dl.google.com/android/repository/platform-tools_r37.0.3-linux.zip',
    sha256: '214548146cadb2ca3508143d8a1d4be4c59de5bb837253e3ede89ed74cf450d1',
  },
};

export const ANDROID_SDK_LICENSE_URL = 'https://developer.android.com/studio/terms';

export type Download = (url: string) => Promise<Uint8Array>;

const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

export const downloadOverHttps: Download = async (url) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
};

export interface PlatformToolsArchives {
  windows: string;
  linux: string;
}

/**
 * Returns the paths of both archives, verified on this call. A cached archive that
 * no longer matches its digest is downloaded again, and a download that does not
 * match is never written to the cache.
 */
export async function ensurePlatformToolsArchives(
  cacheDir: string,
  download: Download,
  release: PlatformToolsRelease = PLATFORM_TOOLS,
): Promise<PlatformToolsArchives> {
  return {
    windows: await ensurePinnedArchive(cacheDir, download, release.windows),
    linux: await ensurePinnedArchive(cacheDir, download, release.linux),
  };
}

/** The same for one archive. */
export async function ensurePinnedArchive(
  cacheDir: string,
  download: Download,
  { url, sha256 }: PinnedArchive,
): Promise<string> {
  const file = join(cacheDir, url.slice(url.lastIndexOf('/') + 1));
  if (cachedDigest(file) === sha256) return file;

  let bytes: Uint8Array;
  try {
    bytes = await download(url);
  } catch (error) {
    const { message, cause } = error as Error;
    const detail = cause instanceof Error ? `${message}: ${cause.message}` : message;
    throw new AdbToolsError(
      `could not download ${url} (${detail}). Check this host's connection to dl.google.com, then rerun.`,
    );
  }
  const actual = digest(bytes);
  if (actual !== sha256) {
    throw new AdbToolsError(
      `${url} does not match its pinned SHA-256 (expected ${sha256}, got ${actual}) and was discarded. ` +
        'Check that nothing between this host and dl.google.com alters downloads, then rerun.',
    );
  }
  mkdirSync(cacheDir, { recursive: true });
  writeFileAtomic(file, bytes);
  return file;
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function cachedDigest(file: string): string | null {
  try {
    return digest(readFileSync(file));
  } catch {
    return null;
  }
}

/** Extracts the named members of a verified archive into `directory`, keeping their paths. */
export type ExtractMembers = (
  archive: string,
  members: string[],
  directory: string,
) => Promise<void>;

/** Uses the tar that ships with Windows, by full path: one from Git earlier on PATH cannot read zip. */
export const extractWithWindowsTar: ExtractMembers = async (archive, members, directory) => {
  const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  await execa(tar, ['-xf', archive, '-C', directory, ...members]);
};
