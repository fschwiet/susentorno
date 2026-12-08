import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

/**
 * Package root resolved relative to this module. Works both from src/ (vitest runs
 * the TypeScript directly) and from the bundled dist/cli.js (tsup), because each
 * sits exactly one directory below the package root.
 */
export function packageRoot(): string {
  return fileURLToPath(new URL('..', import.meta.url));
}

export function templatesDir(): string {
  return join(packageRoot(), 'templates');
}

/**
 * The PowerShell Direct bridge lives under templates/ but outside every
 * vm-shared-* directory, so update-shares never weaves it into a guest share.
 */
export function windowsGuestBridgePath(): string {
  return join(templatesDir(), 'powershell', 'windowsGuestBridge.ps1');
}

/**
 * The guest's ADB launcher. Outside every vm-shared-* directory too: it is installed
 * over PowerShell Direct, beside the keys it uses.
 */
export function adbLauncherDir(): string {
  return join(templatesDir(), 'android-guest');
}
