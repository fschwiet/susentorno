import { join } from 'node:path';
import { repoRoot } from '../../testEnvRoot';

/** The per-test guests. One differencing disk and one VM each. */
export type GuestRole = 'phases' | 'e2e' | 'fresh' | 'ambientTrust' | 'windowsE2e' | 'windowsAdb';

/**
 * One isolation name derives everything this tier touches on the host — the
 * Internal switch and its firewall rules (create-host-network's), plus the VM
 * names, differencing disks, Windows local account, and SMB share below. That
 * is what makes all of it discoverable and sweepable from one string.
 */
export const ISOLATION_NAME = 'test';
export const NAME_PREFIX = `susentorno-${ISOLATION_NAME}`;

/**
 * The windowsAdb role moves its guest to the Internal switch of this second name, to show
 * that another isolation name has no path to the first one's ADB service. Only that role
 * creates it, but every sweep has to cover it, since an aborted run can leave it behind.
 */
export const OTHER_ISOLATION_NAME = 'adb-other';
export const TEST_ISOLATION_NAMES: readonly string[] = [ISOLATION_NAME, OTHER_ISOLATION_NAME];

/**
 * Repo-local rather than under %LOCALAPPDATA%: this project avoids git
 * worktrees (its live tiers act on one shared host network adapter, so
 * parallel checkouts could not run tests concurrently anyway), so the usual
 * "every worktree rebuilds its own multi-GB image" objection cannot arise.
 * Gitignored and prettier-ignored. No environment-variable override — there is
 * no second consumer.
 */
export const imageCacheDir = join(repoRoot, '.image-cache');

export const isoUrl = 'https://releases.ubuntu.com/26.04/ubuntu-26.04-live-server-amd64.iso';
export const sha256SumsUrl = 'https://releases.ubuntu.com/26.04/SHA256SUMS';
export const isoPath = join(imageCacheDir, 'ubuntu-26.04-live-server-amd64.iso');

export const goldenVhdPath = join(imageCacheDir, `${NAME_PREFIX}-golden.vhdx`);
export const goldenStampPath = `${goldenVhdPath}.stamp`;
/**
 * Golden-build evidence (serial log, failure evidence, Windows build frames)
 * describes a build attempt, not a cached image, so it lives under test-results/
 * rather than .image-cache/. It is deliberately not under the per-run
 * test-results/guest/<timestamp>/: a failed build's evidence has to still be
 * there on the next run, and a per-run directory cannot do that. Nothing
 * deletes test-results/ wholesale, and it is gitignored.
 */
export const goldenBuildEvidenceRoot = join(repoRoot, 'test-results', 'golden-build');
/** Ubuntu build attempts: `current/` is the latest, `previous/` the one before. */
export const ubuntuGoldenBuildEvidenceDir = join(goldenBuildEvidenceRoot, 'ubuntu');

/** The client key ssh-agent gets; its public half is baked into the image. */
export const harnessKeyPath = join(imageCacheDir, 'harness_ed25519');
/** The guest's own SSH host key, generated here and installed into the image. */
export const guestHostKeyPath = join(imageCacheDir, 'guest_host_ed25519');

export function roleVhdPath(role: GuestRole): string {
  return join(imageCacheDir, `${NAME_PREFIX}-${role}.vhdx`);
}

export function roleVmName(role: GuestRole): string {
  return `${NAME_PREFIX}-${role}`;
}

export function rolePipeName(role: GuestRole): string {
  return `${NAME_PREFIX}-${role}`;
}

/**
 * Cached parents, never swept. `isSweepableChildVhd` inverts this list rather
 * than excluding one hard-coded filename: with two golden images, an
 * exclusion-of-one predicate silently destroys the other and forces a
 * multi-hour rebuild on every run.
 */
export const GOLDEN_PARENT_VHD_NAMES: readonly string[] = [
  `${NAME_PREFIX}-golden.vhdx`,
  `${NAME_PREFIX}-windows-golden.vhdx`,
];

export const WINDOWS_ISO_ENV_VAR = 'SUSENTORNO_WINDOWS_ISO';
export const WINDOWS_REBUILD_ENV_VAR = 'SUSENTORNO_WINDOWS_IMAGE_REBUILD';

/**
 * Unlike the Ubuntu ISO, the Windows evaluation cannot be downloaded
 * unattended — it sits behind a registration form yielding a short-lived
 * signed URL. The path is therefore supplied, and it is required: this is the
 * input to the guest tier's Windows ISO prerequisite (tests/guest/checkWindowsIso.ts),
 * so an unset variable fails the tier rather than silently skipping a role.
 */
export function windowsIsoPath(env: NodeJS.ProcessEnv = process.env): string {
  const value = env[WINDOWS_ISO_ENV_VAR];
  if (value === undefined || value.trim() === '') {
    throw new Error(
      `${WINDOWS_ISO_ENV_VAR} is not set. The guest tier requires it: point it at a local path ` +
        '(not a mapped drive or network share) to an x64 en-us Windows 11 Enterprise evaluation ' +
        'ISO. See testing.md.',
    );
  }
  return value;
}

export const windowsGoldenVhdPath = join(imageCacheDir, `${NAME_PREFIX}-windows-golden.vhdx`);
export const windowsGoldenStampPath = `${windowsGoldenVhdPath}.stamp`;
/** Guest Administrator password, generated once and reused; a stamp input. */
export const windowsCredentialPath = join(imageCacheDir, `${NAME_PREFIX}-windows-credential.json`);
/** The one-file ISO carrying autounattend.xml, attached as a second DVD. */
export const windowsAnswerIsoPath = join(imageCacheDir, `${NAME_PREFIX}-windows-answer.iso`);
/** See goldenBuildEvidenceRoot for why this is not under .image-cache/. */
export const windowsBuildScreenshotDir = join(goldenBuildEvidenceRoot, 'windows', 'screenshots');
