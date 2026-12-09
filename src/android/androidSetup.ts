import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';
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
import { releaseRecordedPhone, type RecordedPhoneRelease } from './adbContainers';
import {
  AndroidAssignmentError,
  clearAndroidAssignment,
  clearPolicyRecord,
  policyRecordedElsewhere,
  readAndroidAssignment,
  readPolicyRecord,
  saveAndroidAssignment,
  savePolicyRecord,
  type AssignedDevice,
  type SavedAssignment,
} from './assignment';
import { readAttachmentRecord } from './attachmentRecord';
import type { DockerCli } from './dockerCli';
import { detachAssignedPhone } from './usbTransport';
import {
  checkUsbipExposure,
  type CreatedPolicy,
  findHostAdbProcesses,
  findWslNetwork,
  narrowUsbipFirewall,
  requireSerial,
  sameSerial,
  UsbipdMissingError,
  type Usbipd,
  type WslNetwork,
} from './usbipd';

export interface AndroidSetupDeps {
  exec: PowerShellExec;
  paths: EnvPaths;
  homedir: string;
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
  /** The only way this module reaches usbipd-win; see usbipd.ts. */
  usb: Usbipd;
  /**
   * Where live ADB containers are looked for before a phone left attached by an earlier
   * run is detached. Without it, such a phone is left to the next run-hosting start.
   */
  docker?: DockerCli;
}

/** What became of the phone an earlier run-hosting recorded as attached. */
export interface RecordedPhoneOutcome {
  serial: string;
  outcome: RecordedPhoneRelease['outcome'] | 'failed';
  /** Set when the phone could not be detached. Its record is kept for the next run-hosting. */
  error?: string;
}

/**
 * Detaches the phone this environment's attachment record names, unless `keep` is that
 * phone (the same one is being assigned again, so the next run-hosting start deals with it).
 */
async function releaseRecordedPhoneFor(
  deps: AndroidSetupDeps,
  isolationName: string | undefined,
  keep?: string,
): Promise<RecordedPhoneOutcome | undefined> {
  if (!deps.docker) return undefined;
  const serial = readAttachmentRecord(deps.paths, isolationName);
  if (serial === undefined || (keep !== undefined && sameSerial(serial, keep))) return undefined;
  try {
    const released = await releaseRecordedPhone(deps.paths, isolationName, deps.docker, (phone) =>
      detachAssignedPhone(deps.usb, phone),
    );
    return released && { ...released };
  } catch (error) {
    return {
      serial,
      outcome: 'failed',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface AssignDeviceDeps extends AndroidSetupDeps {
  /** Downloads the pinned Platform-Tools and builds the ADB image; see prepareAdbTools. */
  prepareTools: () => Promise<unknown>;
}

/** What binding a USB phone did, for the operator. */
export interface UsbAssignOutcome {
  busId: string;
  newlyBound: boolean;
  staleRemoved: number;
  warnings: string[];
  wsl: WslNetwork;
  /** Host adb.exe processes, which may hold the phone. */
  adbProcesses: number[];
  /** Set when the previous USB phone was unbound because this one replaced it. */
  previousPhoneUnbound?: string;
  /** Set when that unbind failed; the previous phone is still shared. */
  previousPhoneError?: string;
  /** The AutoBind policy for the phone's USB port: made by this run, or already there. */
  policy: CreatedPolicy;
  /** An earlier policy of this assignment that was removed because the phone is on another port now. */
  earlierPolicyRemoved?: string;
  /** Set when removing the earlier policy failed; it still exists. */
  earlierPolicyError?: string;
}

export interface AssignDeviceResult extends SavedAssignment {
  hostIp: string;
  usb?: UsbAssignOutcome;
  /** Present when an earlier run-hosting had recorded a different phone as attached. */
  recordedPhone?: RecordedPhoneOutcome;
  /** Present when an emulator replaced a USB phone, whose policy was removed or could not be. */
  policy?: PolicyRemoval;
}

/**
 * Prepares the ADB tools before it touches the assignment, so a failure there
 * leaves an earlier one working. Saves the assignment, then opens the port, so
 * setup never opens it without keys behind it. Rerunning after a failure at any
 * step completes it. A USB phone is verified first, then bound and the USB/IP
 * firewall narrowed and read back, and only then saved, so a refusal or a failure
 * saves nothing and never leaves the new phone bound without saying so.
 */
export async function assignAndroidDevice(
  deps: AssignDeviceDeps,
  isolationName: string | undefined,
  device: AssignedDevice,
): Promise<AssignDeviceResult> {
  const assigned = await assignDevice(deps, isolationName, device);
  // After the new assignment is saved: a phone this replaced may have been left attached.
  const recordedPhone = await releaseRecordedPhoneFor(
    deps,
    isolationName,
    device.kind === 'usb' ? device.serial : undefined,
  );
  return recordedPhone ? { ...assigned, recordedPhone } : assigned;
}

async function assignDevice(
  deps: AssignDeviceDeps,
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

  const adbRule = {
    ruleName: resolveHostNetworkNames(isolationName).adbRuleName,
    adapterAlias: network.adapterAlias,
    hostIp: network.address,
    nodePath: getDedicatedNodePath(deps.homedir),
  };
  if (device.kind === 'usb') {
    return assignUsbPhone(deps, isolationName, device.serial, adbRule, network.address);
  }

  await deps.prepareTools();
  const saved = saveAndroidAssignment(deps.paths, isolationName, device);
  await replaceAdbFirewallRule(deps.exec, adbRule);
  // The phone this replaced is no longer assigned, so the policy made for its port goes too.
  const policy = await removeRecordedPolicy(deps, isolationName);
  return { ...saved, hostIp: network.address, ...(policy.kind === 'none' ? {} : { policy }) };
}

async function assignUsbPhone(
  deps: AssignDeviceDeps,
  isolationName: string | undefined,
  serial: string,
  adbRule: Parameters<typeof replaceAdbFirewallRule>[1],
  hostIp: string,
): Promise<AssignDeviceResult> {
  const { usb } = deps;
  // Everything that can refuse comes first, and none of it changes anything.
  requireSerial(serial);
  await usb.requireInstalled();
  const wsl = findWslNetwork(deps.interfaces ?? networkInterfaces());
  await usb.locate(serial);
  const previous = previousUsbSerial(deps, isolationName);
  await deps.prepareTools();

  const bound = await usb.bind(serial);
  let saved: SavedAssignment;
  let policy: CreatedPolicy | undefined;
  try {
    // So that hosting can attach the phone whatever USB product it comes back as, such as under tethering.
    policy = await usb.ensureAutoBindPolicy(bound.busId);
    await narrowUsbipFirewall(deps.exec, wsl);
    const exposure = await checkUsbipExposure(deps.exec, wsl);
    if (exposure.state === 'denied') {
      throw new AndroidAssignmentError(
        `the USB/IP firewall rules could not be read because access was denied (${exposure.detail}). ` +
          'Rerun from an elevated (Administrator) terminal.',
      );
    }
    if (exposure.state !== 'narrow') {
      throw new AndroidAssignmentError(
        `USB/IP is not confirmed to be limited to the WSL network: ${exposure.detail}. ` +
          'Remove or narrow those rules in Windows Firewall, then rerun.',
      );
    }
    saved = saveAndroidAssignment(deps.paths, isolationName, { kind: 'usb', serial });
  } catch (error) {
    throw await explainSetupFailure(error, usb, serial, {
      newlyBound: bound.newlyBound,
      policyGuid: policy?.created ? policy.guid : undefined,
    });
  }

  const outcome: UsbAssignOutcome = {
    busId: bound.busId,
    newlyBound: bound.newlyBound,
    staleRemoved: bound.staleRemoved,
    warnings: bound.warnings,
    wsl,
    adbProcesses: [],
    policy: policy!,
  };
  // Before any later step that can fail, so --clear finds a policy this run made.
  await recordPolicy(deps, isolationName, policy!, outcome);

  try {
    await replaceAdbFirewallRule(deps.exec, adbRule);
  } catch (error) {
    if (error instanceof HostNetworkError) {
      throw new HostNetworkError(
        `${error.message} The assignment is saved and USB phone ${serial} is bound; rerun to finish.`,
      );
    }
    throw error;
  }

  outcome.adbProcesses = await findHostAdbProcesses(deps.exec);
  if (previous !== undefined && !sameSerial(previous, serial)) {
    try {
      await usb.unbind(previous);
      outcome.previousPhoneUnbound = previous;
    } catch (error) {
      outcome.previousPhoneError = error instanceof Error ? error.message : String(error);
    }
  }
  return { ...saved, hostIp, usb: outcome };
}

/** The serial of the USB phone this assignment is about to replace, when there is one. */
function previousUsbSerial(
  deps: AndroidSetupDeps,
  isolationName: string | undefined,
): string | undefined {
  try {
    const existing = readAndroidAssignment(deps.paths, isolationName);
    return existing?.device.kind === 'usb' ? existing.device.serial : undefined;
  } catch (error) {
    if (error instanceof AndroidAssignmentError) return undefined;
    throw error;
  }
}

/**
 * Records the policy as susentorno's when this run made it, or when a saved assignment of this
 * environment already relies on it, so that clearing removes it only when no one else does. A policy
 * the operator added is never recorded. An earlier policy of this assignment, for a port the
 * phone is no longer on, is removed.
 */
async function recordPolicy(
  deps: AndroidSetupDeps,
  isolationName: string | undefined,
  policy: CreatedPolicy,
  outcome: UsbAssignOutcome,
): Promise<void> {
  const earlier = readPolicyRecord(deps.paths, isolationName);
  if (earlier !== undefined && earlier !== policy.guid.toLowerCase()) {
    const removal = await removeRecordedPolicy(deps, isolationName);
    if (removal.kind === 'removed') outcome.earlierPolicyRemoved = removal.guid;
    if (removal.kind === 'failed') outcome.earlierPolicyError = removal.error;
  }
  if (policy.created || policyRecordedElsewhere(deps.paths, isolationName, policy.guid)) {
    savePolicyRecord(deps.paths, isolationName, policy.guid);
  }
}

/** What became of the policy an assignment's setup had made, when its phone is no longer assigned. */
export type PolicyRemoval =
  | { kind: 'none' }
  | { kind: 'removed'; guid: string }
  | { kind: 'kept'; guid: string }
  | { kind: 'failed'; guid: string; error: string };

/**
 * Removes the policy recorded for this assignment, unless another saved assignment of this environment
 * records it too. A policy that is already gone counts as removed. The record goes with it,
 * except when removal fails, so a rerun of `--clear` can try again.
 */
async function removeRecordedPolicy(
  deps: AndroidSetupDeps,
  isolationName: string | undefined,
): Promise<PolicyRemoval> {
  const guid = readPolicyRecord(deps.paths, isolationName);
  if (guid === undefined) return { kind: 'none' };
  if (policyRecordedElsewhere(deps.paths, isolationName, guid)) {
    clearPolicyRecord(deps.paths, isolationName);
    return { kind: 'kept', guid };
  }
  try {
    const listed = (await deps.usb.listPolicies()).some((rule) => rule.guid.toLowerCase() === guid);
    if (listed) await deps.usb.removePolicy(guid);
  } catch (error) {
    if (!(error instanceof UsbipdMissingError)) {
      if (error instanceof AndroidAssignmentError) {
        return { kind: 'failed', guid, error: error.message };
      }
      throw error;
    }
  }
  clearPolicyRecord(deps.paths, isolationName);
  return { kind: 'removed', guid };
}

/**
 * Undoes what this run added before the failing step: its bind, and its policy, each only if
 * this run made it. Says in the error what state the phone was left in.
 */
async function explainSetupFailure(
  error: unknown,
  usb: Usbipd,
  serial: string,
  made: { newlyBound: boolean; policyGuid: string | undefined },
): Promise<unknown> {
  if (!(error instanceof Error)) return error;
  if (!made.newlyBound && made.policyGuid === undefined) return error;
  const undone: string[] = [];
  const stuck: string[] = [];
  if (made.policyGuid !== undefined) {
    try {
      await usb.removePolicy(made.policyGuid);
      undone.push('The usbipd AutoBind policy made by this run was removed again.');
    } catch {
      stuck.push(
        `the usbipd AutoBind policy ${made.policyGuid} STILL EXISTS. ` +
          `Remove it with 'usbipd policy remove --guid ${made.policyGuid}' in an elevated terminal`,
      );
    }
  }
  if (made.newlyBound) {
    try {
      await usb.unbind(serial);
      undone.push(`The USB/IP bind of ${serial} made by this run was unbound again.`);
    } catch {
      stuck.push(
        `USB phone ${serial} is STILL BOUND. ` +
          "Remove it with 'usbipd unbind --guid <guid>' (see 'usbipd list') in an elevated terminal",
      );
    }
  }
  const tail =
    stuck.length === 0 ? 'Nothing was saved.' : `Nothing was saved, but ${stuck.join(', and ')}.`;
  return new AndroidAssignmentError([error.message, ...undone, tail].join(' '));
}

export interface ClearAndroidSetupResult {
  assignmentRemoved: boolean;
  /** Set when the rule could not be removed. The keys are removed regardless. */
  ruleError?: string;
  endpoint: AdbEndpointState;
  /** Present when the assignment was a USB phone, or could not be read. */
  usb?: ClearUsbOutcome;
  /** Present when an earlier run-hosting had recorded a phone as attached. */
  recordedPhone?: RecordedPhoneOutcome;
  /** What became of the AutoBind policy that setup had made for the phone's USB port. */
  policy: PolicyRemoval;
}

export type ClearUsbOutcome =
  | { kind: 'unbound'; serial: string; removed: number }
  | { kind: 'failed'; serial: string; error: string }
  | { kind: 'unreadable' };

/** Needs no host network, so an assignment can be retired after its network is deleted. */
export async function clearAndroidSetup(
  deps: AndroidSetupDeps,
  isolationName: string | undefined,
): Promise<ClearAndroidSetupResult> {
  const network = resolveIsolationNetwork(isolationName, deps.interfaces);
  // Before the unbind, which an attached phone would not survive, and whatever the assignment says.
  const recordedPhone = await releaseRecordedPhoneFor(deps, isolationName);
  const usb = await unbindAssignedPhone(deps, isolationName);
  // Before the assignment goes, which takes the record of the policy with it.
  const policy = await removeRecordedPolicy(deps, isolationName);
  let ruleError: string | undefined;
  try {
    await removeAdbFirewallRule(deps.exec, resolveHostNetworkNames(isolationName).adbRuleName);
  } catch (error) {
    if (!(error instanceof HostNetworkError)) throw error;
    ruleError = error.message;
  }
  const assignmentRemoved = clearAndroidAssignment(deps.paths, isolationName);
  const endpoint = await queryAdbEndpoint(deps.exec, network.found ? network.address : undefined);
  return { assignmentRemoved, ruleError, endpoint, usb, recordedPhone, policy };
}

/**
 * Removes the USB/IP bind of the assigned phone, plugged in or not. A failure is a
 * result, so the keys are still removed. A uninstalled usbipd-win has nothing bound,
 * since its uninstaller unbinds everything.
 */
async function unbindAssignedPhone(
  deps: AndroidSetupDeps,
  isolationName: string | undefined,
): Promise<ClearUsbOutcome | undefined> {
  let existing;
  try {
    existing = readAndroidAssignment(deps.paths, isolationName);
  } catch (error) {
    if (error instanceof AndroidAssignmentError) return { kind: 'unreadable' };
    throw error;
  }
  if (existing?.device.kind !== 'usb') return undefined;
  const { serial } = existing.device;
  try {
    return { kind: 'unbound', serial, ...(await deps.usb.unbind(serial)) };
  } catch (error) {
    if (error instanceof UsbipdMissingError) return { kind: 'unbound', serial, removed: 0 };
    if (error instanceof AndroidAssignmentError)
      return { kind: 'failed', serial, error: error.message };
    throw error;
  }
}
