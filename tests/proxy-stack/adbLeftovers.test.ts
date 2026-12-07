import { join } from 'node:path';
import { execa } from 'execa';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { adbContainerLabels } from '../../src/android/adbContainers';
import { prepareAdbTools } from '../../src/android/adbTools';
import { envPaths } from '../../src/envPaths';
import { startProxyStack, stopProxyStack, type ProxyStack } from '../proxyStack';
import { envParent } from '../testEnvRoot';

const PHONE = { kind: 'usb', serial: 'LEFTOVER-TEST' } as const;
const OWN = envPaths(envParent);
const OTHER = envPaths(join(envParent, 'another-environment'));

const containers: Record<string, string> = {};
let stack: ProxyStack | undefined;

const isRunning = async (id: string) => {
  const args = ['inspect', '--format', '{{.State.Running}}', id];
  return (await execa('docker', args, { reject: false })).stdout === 'true';
};

beforeAll(async () => {
  const home = join(envParent, 'android-home');
  const { image } = await prepareAdbTools({ homedir: home, notify: () => {} });
  const { 'susentorno.environment': environment } = adbContainerLabels(OWN, undefined, PHONE);
  const labelled: Record<string, Record<string, string>> = {
    own: adbContainerLabels(OWN, undefined, PHONE),
    'another isolation name': adbContainerLabels(OWN, 'test', PHONE),
    'another environment': adbContainerLabels(OTHER, undefined, PHONE),
    'not an ADB container': { 'susentorno.environment': environment },
  };
  for (const [name, labels] of Object.entries(labelled)) {
    const { stdout } = await execa('docker', [
      ...['run', '--detach', '--network', 'none', '--entrypoint', '/nodejs/bin/node'],
      ...Object.entries(labels).flatMap(([label, value]) => ['--label', `${label}=${value}`]),
      ...[image, '-e', 'setInterval(() => {}, 1000)'],
    ]);
    containers[name] = stdout.trim();
  }
  // The first run downloads Platform-Tools and the base image.
}, 10 * 60_000);

afterAll(async () => {
  if (stack) await stopProxyStack(stack);
  const ids = Object.values(containers);
  if (ids.length > 0) await execa('docker', ['rm', '--force', ...ids], { reject: false });
});

it('run-hosting without --android removes its own leftover ADB container and no other', async () => {
  for (const [name, id] of Object.entries(containers)) expect(await isRunning(id), name).toBe(true);
  stack = await startProxyStack();
  const { own, ...others } = containers;
  expect((await execa('docker', ['inspect', own], { reject: false })).exitCode).not.toBe(0);
  for (const [name, id] of Object.entries(others)) expect(await isRunning(id), name).toBe(true);
}, 120_000);
