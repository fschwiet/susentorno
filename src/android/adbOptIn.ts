import { PromptEndedError } from '../cliPrompt';
import type { EnvPaths } from '../envPaths';
import type { PowerShellExec } from '../guestSetup/powerShellExec';
import { queryAdbFirewallRule } from '../hostNetwork/adbFirewallRule';
import { resolveHostNetworkNames } from '../hostNetwork/hostNetworkNames';
import { getDedicatedNodePath } from '../runHosting/relaunchViaDedicatedNode';
import {
  AndroidAssignmentError,
  describeAssignedDevice,
  readAndroidAssignment,
  type AndroidAssignment,
  type AssignedDevice,
} from './assignment';
import type { DeviceTransport } from './deviceTransport';
import { createEmulatorTransport } from './emulatorTransport';

/** Why hosting will not start with ADB; the command prints the message as it is. */
export class AdbOptInError extends Error {}

export interface AdbOptInOptions {
  paths: EnvPaths;
  isolationName: string | undefined;
  /** The Internal switch this run serves. */
  network: { adapterAlias: string; address: string };
  homedir: string;
  /** The operator has already confirmed, with the flag, that the device is offline. */
  phoneOffline: boolean;
}

export interface AdbOptInDeps {
  exec: PowerShellExec;
  /** Absent when there is no terminal to ask at. */
  ask: ((question: string) => Promise<string>) | undefined;
}

export interface AdbOptIn {
  assignment: AndroidAssignment;
  transport: DeviceTransport;
}

/**
 * Decides whether this run may serve ADB: checks everything the operator has to set up
 * first, then asks for the offline confirmation. Throws AdbOptInError, naming the fix,
 * for anything that must stop hosting from starting. Changes nothing.
 */
export async function confirmAdbOptIn(
  { paths, isolationName, network, homedir, phoneOffline }: AdbOptInOptions,
  { exec, ask }: AdbOptInDeps,
): Promise<AdbOptIn> {
  const flag = isolationName === undefined ? '' : ` --isolation-name ${isolationName}`;
  const setup = `'susentorno android-setup${flag}'`;

  const assignment = readAssignment(paths, isolationName);
  if (!assignment) {
    throw new AdbOptInError(
      `--android needs an assigned device, and none is saved for this host network. Run ${setup} first.`,
    );
  }
  const transport = createTransport(assignment.device);
  const device = describeAssignedDevice(assignment.device);
  if (!phoneOffline && !ask) {
    throw new AdbOptInError(
      `--android needs confirmation that the ${device} is offline, and there is no terminal to ask at. ` +
        'Take it offline, then pass --android-phone-offline.',
    );
  }

  const { adbRuleName } = resolveHostNetworkNames(isolationName);
  const rule = await queryAdbFirewallRule(exec, {
    ruleName: adbRuleName,
    adapterAlias: network.adapterAlias,
    hostIp: network.address,
    nodePath: getDedicatedNodePath(homedir),
  });
  if (rule !== 'scoped') {
    const problem = {
      missing: 'is missing',
      'wrongly scoped': `is not limited to guests reaching ${network.address} on this host network`,
      unknown: 'could not be checked',
    }[rule];
    throw new AdbOptInError(
      `the firewall rule '${adbRuleName}' ${problem}. Rerun ${setup} to repair it.`,
    );
  }

  if (!phoneOffline && !(await confirmOffline(ask!, device))) {
    throw new AdbOptInError(
      `not confirmed that the ${device} is offline. Take it offline, then start again, ` +
        'or start without --android.',
    );
  }
  return { assignment, transport };
}

function readAssignment(
  paths: EnvPaths,
  isolationName: string | undefined,
): AndroidAssignment | null {
  try {
    return readAndroidAssignment(paths, isolationName);
  } catch (error) {
    if (error instanceof AndroidAssignmentError) throw new AdbOptInError(error.message);
    throw error;
  }
}

function createTransport(device: AssignedDevice): DeviceTransport {
  if (device.kind === 'emulator') return createEmulatorTransport(device);
  throw new AdbOptInError(
    `the ${describeAssignedDevice(device)} cannot be served yet. Start without --android.`,
  );
}

async function confirmOffline(
  ask: (question: string) => Promise<string>,
  device: string,
): Promise<boolean> {
  try {
    const answer = await ask(
      `Guests will be able to run commands on the ${device}, and its own network is outside network policy. ` +
        'Is it offline, with Wi-Fi and mobile data off, and will it stay offline for this run? [y/N]',
    );
    return /^y(es)?$/i.test(answer);
  } catch (error) {
    if (error instanceof PromptEndedError) return false;
    throw error;
  }
}
