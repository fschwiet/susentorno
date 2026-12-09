import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { templatesDir } from '../templates';
import { AdbImageMissingError, AdbToolsError } from './adbToolsError';
import { realDockerCli, requireDocker, type DockerCli } from './dockerCli';
import {
  ANDROID_SDK_LICENSE_URL,
  downloadOverHttps,
  ensurePlatformToolsArchives,
  extractWithWindowsTar,
  PLATFORM_TOOLS,
  type Download,
  type ExtractMembers,
  type PlatformToolsArchives,
  type PlatformToolsRelease,
} from './platformTools';

/**
 * Throws AdbImageMissingError, naming the exact `android-setup` command, unless Docker has
 * the image this version runs. An image that Docker cannot be asked about is a plain error,
 * since it may be there once Docker answers.
 */
export async function requireAdbImage(
  docker: DockerCli,
  isolationName: string | undefined,
): Promise<void> {
  const image = adbImageName();
  let inspected = await docker(['image', 'inspect', image]);
  if (inspected.exitCode === 0) return;
  if (isNoSuchImage(inspected.stderr)) {
    // Docker Desktop's Resource Saver answers a short-name inspect from its cache with a 404
    // while the engine is stopped. The fully qualified name is not served from the cache: it
    // wakes the engine, which gives the real answer.
    inspected = await docker(['image', 'inspect', `docker.io/library/${image}`]);
    if (inspected.exitCode === 0) return;
  }
  if (isNoSuchImage(inspected.stderr)) {
    const flag = isolationName === undefined ? '' : ` --isolation-name ${isolationName}`;
    throw new AdbImageMissingError(
      `the ADB image ${image} is not built. Run 'susentorno android-setup${flag}' to build it ` +
        '(a susentorno update changes the image)',
    );
  }
  throw new Error(
    `could not check for the ADB image ${image}. Check that Docker is running: ${inspected.stderr.trim()}`,
  );
}

/** Susentorno's own part of the image: its recipe and the fixed relay programs. */
const IMAGE_SOURCES = [
  'Dockerfile',
  'serverRelay.mjs',
  'emulatorRelay.mjs',
  'usbSysfs.mjs',
  'usbDevices.mjs',
  'usbWatch.mjs',
  'grantNode.mjs',
];

/** What the server needs from the Linux archive. */
const SERVER_MEMBERS = ['platform-tools/adb', 'platform-tools/lib64/libc++.so'];

export interface AdbToolsDeps {
  homedir: string;
  notify: (line: string) => void;
  docker?: DockerCli;
  download?: Download;
  extract?: ExtractMembers;
  release?: PlatformToolsRelease;
}

export interface AdbTools {
  image: string;
  archives: PlatformToolsArchives;
}

/** Host-wide, since every environment uses the same pinned archives. */
export function platformToolsCacheDir(homedir: string): string {
  return join(homedir, '.susentorno-host', 'platform-tools');
}

const imageSource = (name: string): string => join(templatesDir(), 'android-adb', name);

/**
 * Names the image by what goes into it, so an image built by another susentorno
 * version is never mistaken for this one's, and building this one replaces nothing.
 */
export function adbImageName(release: PlatformToolsRelease = PLATFORM_TOOLS): string {
  const hash = createHash('sha256').update(release.linux.sha256);
  for (const name of IMAGE_SOURCES) hash.update('\0').update(readFileSync(imageSource(name)));
  return `susentorno-adb:${release.version}-${hash.digest('hex').slice(0, 12)}`;
}

/**
 * Downloads and verifies the pinned Platform-Tools and builds the ADB image.
 * Touches no assignment, and is safe to rerun. Throws AdbToolsError for anything
 * the operator can fix.
 */
export async function prepareAdbTools({
  homedir,
  notify,
  docker = realDockerCli,
  download = downloadOverHttps,
  extract = extractWithWindowsTar,
  release = PLATFORM_TOOLS,
}: AdbToolsDeps): Promise<AdbTools> {
  await requireDocker(docker);
  notify(
    `Using Android SDK Platform-Tools ${release.version} from Google, ` +
      `under the Android SDK license: ${ANDROID_SDK_LICENSE_URL}`,
  );
  const archives = await ensurePlatformToolsArchives(
    platformToolsCacheDir(homedir),
    download,
    release,
  );

  const image = adbImageName(release);
  notify(`Building the ADB image ${image}.`);
  const context = mkdtempSync(join(tmpdir(), 'susentorno-adb-image-'));
  try {
    await extract(archives.linux, SERVER_MEMBERS, context);
    for (const name of IMAGE_SOURCES) copyFileSync(imageSource(name), join(context, name));
    const build = await docker([
      ...['buildx', 'build', '--load', '--platform', 'linux/amd64', '--network', 'none'],
      ...['--tag', image, context],
    ]);
    if (build.exitCode !== 0) {
      throw new AdbToolsError(
        `could not build the ADB image. Check that Docker can reach gcr.io for the base image, then rerun.\n${build.stderr}`,
      );
    }
  } finally {
    rmSync(context, { recursive: true, force: true });
  }
  return { image, archives };
}

/** Docker's words for an image it does not have. */
const isNoSuchImage = (stderr: string): boolean => /no such image/i.test(stderr);
