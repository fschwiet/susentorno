import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { dirname, join } from 'node:path';
import type { EnvPaths } from '../envPaths';
import { resolveHostNetworkNames } from '../hostNetwork/hostNetworkNames';
import { writeFileAtomic } from '../writeFileAtomic';
import { generateAdbKeyPair, isUsableAdbKeyPair, type AdbKeyPair } from './adbKeyPair';
import { generateSshKeyPair, isUsableSshKeyPair, type SshKeyPair } from './sshKeyPair';

/** The one device an assignment names. `emulator` is the test-only stand-in for a USB phone. */
export type AssignedDevice =
  { kind: 'usb'; serial: string } | { kind: 'emulator'; host: string; port: number };

export interface AndroidAssignment {
  device: AssignedDevice;
  /** Identifies the ADB service to the guest, which pins the public half. */
  sshHostKey: SshKeyPair;
  /** Authenticates the guest to the ADB service; the guest holds the private half. */
  forwardingKey: SshKeyPair;
  /** Authenticates the ADB server to the device. Only the host ever holds the private half. */
  adbKey: AdbKeyPair;
}

/** An assignment or device the operator has to correct; commands print the message as it is. */
export class AndroidAssignmentError extends Error {}

/**
 * One directory per isolation name, so everything an assignment owns is removed
 * with it. The prefix keeps an isolation name of "default" apart from the unnamed one.
 */
function assignmentDir(paths: EnvPaths, isolationName: string | undefined): string {
  resolveHostNetworkNames(isolationName); // rejects a name that is not safe as a path segment
  return join(
    paths.androidDir,
    isolationName === undefined ? 'default' : `isolation-${isolationName}`,
  );
}

export function androidAssignmentFile(paths: EnvPaths, isolationName: string | undefined): string {
  return join(assignmentDir(paths, isolationName), 'assignment.json');
}

function adbKeyDir(paths: EnvPaths, isolationName: string | undefined): string {
  return join(assignmentDir(paths, isolationName), 'adb-key');
}

/**
 * Writes the ADB key out as the files an ADB server reads, and returns their
 * directory, which holds nothing else and so can be mounted whole. The assignment
 * file stays the one source: these are rewritten for every container.
 */
export function writeAdbKeyFiles(
  paths: EnvPaths,
  isolationName: string | undefined,
  { adbKey }: AndroidAssignment,
): string {
  const dir = adbKeyDir(paths, isolationName);
  mkdirSync(dir, { recursive: true });
  writeFileAtomic(join(dir, 'adbkey'), adbKey.privateKey);
  writeFileAtomic(join(dir, 'adbkey.pub'), `${adbKey.publicKey} susentorno\n`);
  return dir;
}

/** Null when nothing is assigned. Throws AndroidAssignmentError when the saved file is unusable. */
export function readAndroidAssignment(
  paths: EnvPaths,
  isolationName: string | undefined,
): AndroidAssignment | null {
  const file = androidAssignmentFile(paths, isolationName);
  if (!existsSync(file)) return null;
  const assignment = parseAssignment(readFileSync(file, 'utf8'));
  if (!assignment) {
    const flag = isolationName === undefined ? '' : ` --isolation-name ${isolationName}`;
    throw new AndroidAssignmentError(
      `the saved assignment at ${file} is damaged. ` +
        `Run 'susentorno android-setup --clear${flag}', then assign the device again.`,
    );
  }
  return assignment;
}

export interface SavedAssignment {
  assignment: AndroidAssignment;
  change: 'created' | 'kept' | 'replaced';
}

/**
 * Assigns `device`. The same device keeps its assignment and keys; a different
 * one gets new keys, so the old device's authority does not carry over. Device
 * and keys share one file, written atomically, so they can never be mismatched.
 */
export function saveAndroidAssignment(
  paths: EnvPaths,
  isolationName: string | undefined,
  device: AssignedDevice,
): SavedAssignment {
  const existing = readAndroidAssignment(paths, isolationName);
  if (existing && isSameDevice(existing.device, device)) {
    return { assignment: existing, change: 'kept' };
  }
  const assignment: AndroidAssignment = {
    device,
    sshHostKey: generateSshKeyPair('susentorno-adb-host'),
    forwardingKey: generateSshKeyPair('susentorno-adb-forwarding'),
    adbKey: generateAdbKeyPair(),
  };
  const file = androidAssignmentFile(paths, isolationName);
  mkdirSync(dirname(file), { recursive: true });
  // First, so a failure leaves the old assignment whole: its files are rewritten on use.
  rmSync(adbKeyDir(paths, isolationName), { recursive: true, force: true });
  writeFileAtomic(file, `${JSON.stringify(assignment, null, 2)}\n`);
  return { assignment, change: existing ? 'replaced' : 'created' };
}

/** Removes the assignment and its keys, readable or not. False when there was none. */
export function clearAndroidAssignment(
  paths: EnvPaths,
  isolationName: string | undefined,
): boolean {
  const dir = assignmentDir(paths, isolationName);
  if (!existsSync(dir)) return false;
  rmSync(dir, { recursive: true });
  return true;
}

/*
 * The AutoBind policy susentorno made for an assignment's USB port. Only the policy's GUID is
 * kept, in a file of its own beside the assignment, so that removing it never touches one the
 * operator added, and so that the record is not replaced with the assignment's keys.
 */
const POLICY_RECORD = 'usb-policy.json';
/** A usbipd policy's GUID. */
export const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readPolicyFile(file: string): string | undefined {
  try {
    const guid = (JSON.parse(readFileSync(file, 'utf8')) as { guid?: unknown } | null)?.guid;
    return typeof guid === 'string' && GUID.test(guid) ? guid.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

/** The GUID of the policy this assignment's setup created, if it still has a record of one. */
export function readPolicyRecord(
  paths: EnvPaths,
  isolationName: string | undefined,
): string | undefined {
  return readPolicyFile(join(assignmentDir(paths, isolationName), POLICY_RECORD));
}

export function savePolicyRecord(
  paths: EnvPaths,
  isolationName: string | undefined,
  guid: string,
): void {
  const dir = assignmentDir(paths, isolationName);
  mkdirSync(dir, { recursive: true });
  writeFileAtomic(join(dir, POLICY_RECORD), `${JSON.stringify({ guid })}\n`);
}

export function clearPolicyRecord(paths: EnvPaths, isolationName: string | undefined): void {
  rmSync(join(assignmentDir(paths, isolationName), POLICY_RECORD), { force: true });
}

/**
 * Whether the saved assignment of any other host network in this environment records this policy.
 * Only this environment's assignments can be seen: another environment's are in its own
 * `.susentorno` (ADR 0007), so a policy that one of them relies on may still be removed.
 */
export function policyRecordedElsewhere(
  paths: EnvPaths,
  isolationName: string | undefined,
  guid: string,
): boolean {
  const own = assignmentDir(paths, isolationName);
  let entries: string[];
  try {
    entries = readdirSync(paths.androidDir);
  } catch {
    return false;
  }
  return entries.some((entry) => {
    const dir = join(paths.androidDir, entry);
    return dir !== own && readPolicyFile(join(dir, POLICY_RECORD)) === guid.toLowerCase();
  });
}

export function describeAssignedDevice(device: AssignedDevice): string {
  if (device.kind === 'usb') return `USB phone ${device.serial}`;
  const host = device.host.includes(':') ? `[${device.host}]` : device.host;
  return `emulator at ${host}:${device.port}`;
}

/**
 * Parses `--emulator-endpoint`. Only host loopback is accepted, so the option
 * cannot become a route to the network. `localhost` is saved as the address, so
 * name resolution cannot change the destination later.
 */
export function parseEmulatorEndpoint(value: string): AssignedDevice {
  const match = /^(?:\[([^\]]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(value);
  const port = Number(match?.[3]);
  if (!match || !isPort(port)) {
    throw new AndroidAssignmentError(
      `emulator endpoint '${value}' is not <host:port>, for example 127.0.0.1:5555`,
    );
  }
  const named = match[1] ?? match[2];
  const host = named.toLowerCase() === 'localhost' ? '127.0.0.1' : named;
  if (!isLoopbackAddress(host)) {
    throw new AndroidAssignmentError(
      `emulator endpoint '${value}' is not host loopback; use 127.0.0.1:<port>`,
    );
  }
  return { kind: 'emulator', host, port };
}

function isLoopbackAddress(host: string): boolean {
  return host === '::1' || (isIPv4(host) && host.startsWith('127.'));
}

function isPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}

function isSameDevice(a: AssignedDevice, b: AssignedDevice): boolean {
  if (a.kind === 'usb') return b.kind === 'usb' && a.serial === b.serial;
  return b.kind === 'emulator' && a.host === b.host && a.port === b.port;
}

function parseAssignment(text: string): AndroidAssignment | null {
  let raw: Partial<Record<keyof AndroidAssignment, unknown>> | null;
  try {
    raw = JSON.parse(text) as typeof raw;
  } catch {
    return null;
  }
  const device = parseDevice(raw?.device);
  const sshHostKey = parseKeyPair(raw?.sshHostKey, isUsableSshKeyPair);
  const forwardingKey = parseKeyPair(raw?.forwardingKey, isUsableSshKeyPair);
  const adbKey = parseKeyPair(raw?.adbKey, isUsableAdbKeyPair);
  return device && sshHostKey && forwardingKey && adbKey
    ? { device, sshHostKey, forwardingKey, adbKey }
    : null;
}

function parseDevice(value: unknown): AssignedDevice | null {
  const raw = value as Record<string, unknown> | null | undefined;
  if (raw?.kind === 'usb' && typeof raw.serial === 'string' && raw.serial !== '') {
    return { kind: 'usb', serial: raw.serial };
  }
  if (
    raw?.kind === 'emulator' &&
    typeof raw.host === 'string' &&
    isLoopbackAddress(raw.host) &&
    isPort(raw.port)
  ) {
    return { kind: 'emulator', host: raw.host, port: raw.port };
  }
  return null;
}

/** Both kinds of pair are saved as the text of their two halves. */
function parseKeyPair(
  value: unknown,
  isUsable: (pair: SshKeyPair & AdbKeyPair) => boolean,
): (SshKeyPair & AdbKeyPair) | null {
  const raw = value as Record<string, unknown> | null | undefined;
  if (typeof raw?.privateKey !== 'string' || typeof raw.publicKey !== 'string') return null;
  const pair = { privateKey: raw.privateKey, publicKey: raw.publicKey };
  return isUsable(pair) ? pair : null;
}
