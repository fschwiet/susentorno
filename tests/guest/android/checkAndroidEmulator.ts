import { execa } from 'execa';
import { skipPrerequisite, type PrerequisiteSkip } from '../../prerequisites';
import { requireWindowsHost } from '../../requireWindowsHost';
import { ANDROID_AVD_ENV_VAR, findAndroidSdk, findAvd, requestedAvd } from './sdk';

/** Returns what `emulator -accel-check` printed. Throws with it when acceleration is unusable. */
export async function checkAcceleration(emulator: string): Promise<string> {
  const result = await execa(emulator, ['-accel-check'], {
    reject: false,
    all: true,
    timeout: 60_000,
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `'emulator -accel-check' exited ${result.exitCode}, so the emulator cannot run accelerated. ` +
        `Enable the Windows Hypervisor Platform feature. Its output:\n${result.all ?? ''}`,
    );
  }
  return result.all ?? '';
}

/**
 * Optional: only windowsAdb.test.ts uses the emulator. This checks what can be checked
 * in seconds; the test itself boots the emulator, and reports a failure to boot as an
 * unmet prerequisite too.
 */
export async function checkAndroidEmulator(
  env: NodeJS.ProcessEnv = process.env,
): Promise<void | PrerequisiteSkip> {
  const avd = requestedAvd(env);
  if (avd === undefined) {
    return skipPrerequisite(
      `${ANDROID_AVD_ENV_VAR} is not set, so the ADB guest test will skip. ` +
        'Set it to the name of an Android virtual device to run it.',
    );
  }
  requireWindowsHost();
  const sdk = findAndroidSdk(env);
  findAvd(avd, env);
  await checkAcceleration(sdk.emulator);
}
