import { networkInterfaces } from 'node:os';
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
import { requireAdbImage } from './adbTools';
import { realDockerCli, type DockerCli } from './dockerCli';
import type { DeviceTransport } from './deviceTransport';
import { createEmulatorTransport } from './emulatorTransport';
import { isPhoneHeldElsewhere } from './adbContainers';
import { attachmentRecordFor } from './attachmentRecord';
import { createUsbLinuxSide } from './usbLinux';
import { createUsbTransport } from './usbTransport';
import {
  checkUsbipExposure,
  createUsbipd,
  findWslNetwork,
  realUsbipdRun,
  UsbipdError,
  type Usbipd,
} from './usbipd';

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
  /** Where the ADB image is looked for. Defaults to this host's Docker. */
  docker?: DockerCli;
  /** The only way a USB assignment reaches usbipd-win. Defaults to this host's. */
  usb?: Usbipd;
  /** Where the WSL network is found. Defaults to this host's. */
  interfaces?: Parameters<typeof findWslNetwork>[0];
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
  {
    exec,
    ask,
    docker = realDockerCli,
    usb = createUsbipd(realUsbipdRun),
    interfaces,
  }: AdbOptInDeps,
): Promise<AdbOptIn> {
  const flag = isolationName === undefined ? '' : ` --isolation-name ${isolationName}`;
  const setup = `'susentorno android-setup${flag}'`;

  const assignment = readAssignment(paths, isolationName);
  if (!assignment) {
    throw new AdbOptInError(
      `--android needs an assigned device, and none is saved for this host network. Run ${setup} first.`,
    );
  }
  const device = describeAssignedDevice(assignment.device);
  const transport = await createTransport(
    paths,
    assignment.device,
    isolationName,
    { exec, usb, docker, interfaces },
    setup,
  );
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

  try {
    await requireAdbImage(docker, isolationName);
  } catch (error) {
    // Docker is needed to host at all, so one that cannot answer refuses here as well.
    throw new AdbOptInError(error instanceof Error ? error.message : String(error), {
      cause: error,
    });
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

/**
 * A USB assignment is served only while usbipd-win is installed and its firewall rule
 * reaches nothing but the WSL path, since an upgrade may have restored the broad one.
 * An emulator skips both. Nothing is attached or changed here.
 */
async function createTransport(
  paths: EnvPaths,
  device: AssignedDevice,
  isolationName: string | undefined,
  {
    exec,
    usb,
    docker,
    interfaces,
  }: {
    exec: PowerShellExec;
    usb: Usbipd;
    docker: DockerCli;
    interfaces: AdbOptInDeps['interfaces'];
  },
  setup: string,
): Promise<DeviceTransport> {
  if (device.kind === 'emulator') return createEmulatorTransport(device);
  try {
    await usb.requireInstalled();
    const exposure = await checkUsbipExposure(
      exec,
      findWslNetwork(interfaces ?? networkInterfaces()),
    );
    if (exposure.state === 'stale') {
      throw new AdbOptInError(
        `The USB/IP firewall rule is out of date: ${exposure.detail}. Rerun ${setup} to update it.`,
      );
    }
    if (exposure.state === 'denied') {
      throw new AdbOptInError(
        `The USB/IP firewall rules could not be read because access was denied (${exposure.detail}). ` +
          'Start run-hosting from an elevated (Administrator) terminal.',
      );
    }
    if (exposure.state !== 'narrow') {
      throw new AdbOptInError(
        `USB/IP is not confirmed to be limited to the WSL network (${exposure.detail}). ` +
          `Rerun ${setup} to narrow it, or remove the wider rules in Windows Firewall.`,
      );
    }
  } catch (error) {
    if (error instanceof UsbipdError) throw new AdbOptInError(error.message);
    throw error;
  }
  return createUsbTransport({
    serial: device.serial,
    isolationName,
    usb,
    linux: createUsbLinuxSide(),
    record: attachmentRecordFor(paths, isolationName),
    heldElsewhere: (serial) => isPhoneHeldElsewhere(paths, isolationName, serial, docker),
  });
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
