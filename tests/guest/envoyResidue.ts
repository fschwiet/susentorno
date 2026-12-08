import { resolve } from 'node:path';
import { execa } from 'execa';
import { envParent } from '../testEnvRoot';

/**
 * Removes the Envoy containers that an earlier run of this tier left. A killed test runner
 * cannot stop run-hosting cleanly, which leaves the container until the next hosting start.
 * Only containers labelled as belonging to the test environment are touched, so a developer's
 * own environment is never.
 */
export async function removeTestEnvoyContainers(): Promise<void> {
  const { stdout: ids } = await execa('docker', [
    ...['ps', '--all', '--quiet'],
    ...['--filter', 'label=com.docker.compose.project=susentorno'],
    ...['--filter', 'name=susentorno-envoy'],
  ]);
  const containerIds = ids.split(/\s+/).filter(Boolean);
  if (containerIds.length === 0) return;
  const { stdout } = await execa('docker', ['inspect', ...containerIds]);
  const owned = (
    JSON.parse(stdout) as Array<{ Id: string; Config: { Labels?: Record<string, string> } }>
  ).filter(({ Config }) => {
    const environment = Config.Labels?.['susentorno.environment'];
    return (
      environment !== undefined &&
      resolve(environment).toLowerCase() === resolve(envParent).toLowerCase()
    );
  });
  if (owned.length > 0) await execa('docker', ['rm', '--force', ...owned.map(({ Id }) => Id)]);
}
