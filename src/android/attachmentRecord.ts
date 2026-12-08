import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { EnvPaths } from '../envPaths';
import { resolveHostNetworkNames } from '../hostNetwork/hostNetworkNames';
import { writeFileAtomic } from '../writeFileAtomic';
import { isUsbSerial, requireSerial } from './usbipd';

/** What the USB transport keeps about the phone it attached, so a later run can find it again. */
export interface AttachmentRecord {
  save(serial: string): void;
  clear(): void;
}

/**
 * One small file for each isolation name, beside the assignment directory and not in it,
 * so retiring the assignment cannot delete the only evidence that a phone is still
 * attached. It holds the serial and nothing else: a bus ID or a node says where the phone
 * was, and device numbers are reused.
 */
export function attachmentRecordFile(paths: EnvPaths, isolationName: string | undefined): string {
  resolveHostNetworkNames(isolationName); // rejects a name that is not safe as a path segment
  const name = isolationName === undefined ? 'default' : `isolation-${isolationName}`;
  return join(paths.androidDir, 'attached', `${name}.json`);
}

/** Written before the phone is attached, so a run killed at any point after still leaves it. */
export function saveAttachmentRecord(
  paths: EnvPaths,
  isolationName: string | undefined,
  serial: string,
): void {
  requireSerial(serial);
  const file = attachmentRecordFile(paths, isolationName);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileAtomic(file, `${JSON.stringify({ serial })}\n`);
}

/**
 * The serial of the phone this environment and isolation name may have left attached.
 * Never throws: a record that is missing, unreadable or damaged is the same as none, since
 * it must not stop hosting, and the next attachment replaces it.
 */
export function readAttachmentRecord(
  paths: EnvPaths,
  isolationName: string | undefined,
): string | undefined {
  try {
    const file = attachmentRecordFile(paths, isolationName);
    if (!existsSync(file)) return undefined;
    const serial = (JSON.parse(readFileSync(file, 'utf8')) as { serial?: unknown } | null)?.serial;
    return typeof serial === 'string' && isUsbSerial(serial) ? serial : undefined;
  } catch {
    return undefined;
  }
}

/** Removes the record, once the phone is known to be detached. Never throws. */
export function clearAttachmentRecord(paths: EnvPaths, isolationName: string | undefined): void {
  try {
    rmSync(attachmentRecordFile(paths, isolationName), { force: true });
  } catch {
    // Left in place, the next start detaches a phone that is already detached, which is harmless.
  }
}

export function attachmentRecordFor(
  paths: EnvPaths,
  isolationName: string | undefined,
): AttachmentRecord {
  return {
    save: (serial) => saveAttachmentRecord(paths, isolationName, serial),
    clear: () => clearAttachmentRecord(paths, isolationName),
  };
}
