import { homedir } from 'node:os';
import { createRealPowerShellExec } from '../../src/guestSetup/powerShellExec';
import { createHostNetwork } from '../../src/hostNetwork/createHostNetwork';
import { deleteHostNetwork } from '../../src/hostNetwork/deleteHostNetwork';
import { detectTakenRanges, findFreeSubnet } from '../../src/hostNetwork/subnetSelection';
import { DEFAULT_NAT_ADAPTER } from '../../src/runHosting/forwarder';
import { runPrerequisites } from '../prerequisites';
import { ensureSshAgentIdentity, removeSshAgentIdentity } from '../sshAgentIdentity';
import { sweepAndroidResidue } from './android/residue';
import { removeTestEnvoyContainers } from './envoyResidue';
import { ensureHarnessKeys } from './harnessKeys';
import { guestPrerequisites } from './prerequisites';
import { ensureGoldenImage } from './hyperv/goldenImage';
import {
  harnessKeyPath,
  ISOLATION_NAME,
  OTHER_ISOLATION_NAME,
  TEST_ISOLATION_NAMES,
  windowsIsoPath,
} from './hyperv/imageCache';
import { sweepIsolationResidue } from './hyperv/sweep';
import { ensureWindowsCredential } from './hyperv/windowsCredential';
import { ensureWindowsGoldenImage } from './hyperv/windowsGoldenImage';

const exec = createRealPowerShellExec();

/** Both names, since either may hold a leftover assignment, firewall rule or container. */
async function sweepTestAndroidResidue(): Promise<void> {
  const failures: unknown[] = [];
  for (const isolationName of TEST_ISOLATION_NAMES) {
    await sweepAndroidResidue(exec, isolationName).catch((error) => failures.push(error));
  }
  if (failures.length > 0) throw new AggregateError(failures, failures.join('\n'));
}

export async function setup(): Promise<void> {
  await runPrerequisites(guestPrerequisites);

  const keys = await ensureHarnessKeys();
  await ensureSshAgentIdentity(harnessKeyPath);
  await sweepIsolationResidue(exec);
  await sweepTestAndroidResidue();
  await removeTestEnvoyContainers();
  await ensureGoldenImage(exec, keys);

  // The prerequisite list above has already validated the ISO.
  console.log('guest: building/validating the Windows golden image...');
  await ensureWindowsGoldenImage(exec, windowsIsoPath(), ensureWindowsCredential());

  // The other name's network is made by the one role that needs it. Its VM is gone by now.
  await deleteHostNetwork({ exec, isolationName: OTHER_ISOLATION_NAME, homedir: homedir() });
  await deleteHostNetwork({ exec, isolationName: ISOLATION_NAME, homedir: homedir() });
  const subnet = findFreeSubnet(detectTakenRanges());
  if (subnet === null) {
    throw new Error(
      'guest: no free 192.168.x.0/24 subnet is available for the test host network. ' +
        'Free one up, or delete a stale susentorno Internal switch, and re-run.',
    );
  }
  const { hostIp } = await createHostNetwork({
    exec,
    isolationName: ISOLATION_NAME,
    subnet,
    natAdapterAlias: DEFAULT_NAT_ADAPTER,
    homedir: homedir(),
    promptSubnet: async () => subnet,
  });
  console.log(`guest: host network ready — susentorno-test-internal at ${hostIp}`);
}

/** Named so Vitest can tear down resources even when setup itself rejects. */
export async function teardown(): Promise<void> {
  await sweepIsolationResidue(exec).catch((error) =>
    console.error(`guest teardown: sweep failed: ${String(error)}`),
  );
  await sweepTestAndroidResidue().catch((error) =>
    console.error(`guest teardown: ${String(error)}`),
  );
  await removeTestEnvoyContainers().catch((error) =>
    console.error(`guest teardown: could not remove the Envoy container: ${String(error)}`),
  );
  for (const isolationName of TEST_ISOLATION_NAMES) {
    await deleteHostNetwork({ exec, isolationName, homedir: homedir() }).catch((error) =>
      console.error(
        `guest teardown: delete-host-network failed for '${isolationName}': ${String(error)}`,
      ),
    );
  }
  await removeSshAgentIdentity(harnessKeyPath).catch(() => {});
}
