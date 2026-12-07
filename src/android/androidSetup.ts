import type { NetworkInterfaceInfo } from 'node:os';
import type { EnvPaths } from '../envPaths';
import type { PowerShellExec } from '../guestSetup/powerShellExec';
import {
  queryAdbEndpoint,
  removeAdbFirewallRule,
  replaceAdbFirewallRule,
  type AdbEndpointState,
} from '../hostNetwork/adbFirewallRule';
import { HostNetworkError } from '../hostNetwork/hostNetworkError';
import { createHostNetworkHint, resolveHostNetworkNames } from '../hostNetwork/hostNetworkNames';
import { resolveIsolationNetwork } from '../runHosting/isolationNetwork';
import { getDedicatedNodePath } from '../runHosting/relaunchViaDedicatedNode';
import {
  clearAndroidAssignment,
  saveAndroidAssignment,
  type AssignedDevice,
  type SavedAssignment,
} from './assignment';

export interface AndroidSetupDeps {
  exec: PowerShellExec;
  paths: EnvPaths;
  homedir: string;
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
}

export interface AssignDeviceResult extends SavedAssignment {
  hostIp: string;
}

/**
 * Saves the assignment, then opens the port, so setup never opens it without
 * keys behind it. Rerunning after a failure at either step completes it.
 */
export async function assignAndroidDevice(
  deps: AndroidSetupDeps,
  isolationName: string | undefined,
  device: AssignedDevice,
): Promise<AssignDeviceResult> {
  const network = resolveIsolationNetwork(isolationName, deps.interfaces);
  if (!network.found) {
    throw new HostNetworkError(
      `could not find an IPv4 address on adapter '${network.adapterAlias}'. ` +
        createHostNetworkHint(isolationName),
    );
  }

  const saved = saveAndroidAssignment(deps.paths, isolationName, device);
  await replaceAdbFirewallRule(deps.exec, {
    ruleName: resolveHostNetworkNames(isolationName).adbRuleName,
    adapterAlias: network.adapterAlias,
    hostIp: network.address,
    nodePath: getDedicatedNodePath(deps.homedir),
  });
  return { ...saved, hostIp: network.address };
}

export interface ClearAndroidSetupResult {
  assignmentRemoved: boolean;
  /** Set when the rule could not be removed. The keys are removed regardless. */
  ruleError?: string;
  endpoint: AdbEndpointState;
}

/** Needs no host network, so an assignment can be retired after its network is deleted. */
export async function clearAndroidSetup(
  deps: AndroidSetupDeps,
  isolationName: string | undefined,
): Promise<ClearAndroidSetupResult> {
  const network = resolveIsolationNetwork(isolationName, deps.interfaces);
  let ruleError: string | undefined;
  try {
    await removeAdbFirewallRule(deps.exec, resolveHostNetworkNames(isolationName).adbRuleName);
  } catch (error) {
    if (!(error instanceof HostNetworkError)) throw error;
    ruleError = error.message;
  }
  const assignmentRemoved = clearAndroidAssignment(deps.paths, isolationName);
  const endpoint = await queryAdbEndpoint(deps.exec, network.found ? network.address : undefined);
  return { assignmentRemoved, ruleError, endpoint };
}
