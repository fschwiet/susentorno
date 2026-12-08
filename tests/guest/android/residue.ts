import { removeLeftoverAdbContainers } from '../../../src/android/adbContainers';
import { clearAndroidAssignment } from '../../../src/android/assignment';
import { envPaths } from '../../../src/envPaths';
import type { PowerShellExec } from '../../../src/guestSetup/powerShellExec';
import { envParent } from '../../testEnvRoot';
import { removeAndroidEmulator } from './emulator';

/**
 * Removes what the ADB test can leave on the host besides its VM and firewall rule: the
 * emulator, the ADB containers of the test environment, and the assignment with its keys.
 * Call it with hosting stopped. Tries all of them before it throws.
 */
export async function sweepAndroidResidue(
  exec: PowerShellExec,
  isolationName: string,
): Promise<void> {
  const paths = envPaths(envParent);
  const results = await Promise.allSettled([
    removeAndroidEmulator(exec),
    removeLeftoverAdbContainers(paths, isolationName),
    (async () => clearAndroidAssignment(paths, isolationName))(),
  ]);
  const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
  if (errors.length > 0) {
    throw new AggregateError(errors, `could not remove ADB test residue: ${errors.join('; ')}`);
  }
}
