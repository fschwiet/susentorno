import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { registerAndroidCheck } from '../../../src/commands/androidCheck';
import { registerAndroidSetup } from '../../../src/commands/androidSetup';
import { registerAndroidSetupGuest } from '../../../src/commands/androidSetupGuest';
import { registerRunHosting } from '../../../src/commands/runHosting';
import { ADB_SSH_PORT } from '../../../src/hostNetwork/adbFirewallRule';
import { ADB_GUEST_PORT } from '../../../src/android/guestAdb';
import { ANDROID_SDK_LICENSE_URL } from '../../../src/android/platformTools';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path: string): string => readFileSync(join(repoRoot, path), 'utf8');

const guide = read('setup-android.md');

const program = new Command();
registerAndroidSetup(program);
registerAndroidSetupGuest(program);
registerAndroidCheck(program);
registerRunHosting(program);
const command = (name: string): Command => program.commands.find((cmd) => cmd.name() === name)!;

describe('setup-android.md matches the Android commands', () => {
  it('documents every option of the operator commands', () => {
    // The emulator option is for susentorno's own tests and is only mentioned as such.
    for (const name of ['android-setup', 'android-setup-guest', 'android-check']) {
      for (const option of command(name).options) {
        expect(guide, `${name} ${option.long}`).toContain(`${option.long}`);
      }
    }
    for (const flag of ['--android', '--android-phone-offline', '--no-forward']) {
      expect(command('run-hosting').options.map((o) => o.long)).toContain(flag);
      expect(guide, flag).toContain(`\`${flag}`);
    }
    expect(guide).toContain('for susentorno\'s own tests and is not covered here');
  });

  it('gives the fixed ports and the license link', () => {
    expect(guide).toContain(`\`${ADB_SSH_PORT}\``);
    expect(guide).toContain(`-P ${ADB_GUEST_PORT}`);
    expect(guide).toContain(ANDROID_SDK_LICENSE_URL);
  });

  // Fragments the guide paraphrases, or that complete a message the guide cuts short.
  const SOURCE_ONLY = new Set<string>([
    '[1000, 5000, 15_000, 30_000, 60_000]',
    'is offline, and there is no terminal to ask at. ',
    'Take it offline, then start again, ',
    'to repair it.',
    'If another Windows program ',
    'Stop it with',
    'is ready to use ADB. In the guest, run:',
    "check that 'susentorno run-hosting --android' is running",
    'to narrow it, or remove the wider rules in Windows Firewall.',
  ]);

  // Each quoted message must still be printed by the code it is attributed to.
  const quoted: [file: string, fragment: string][] = [
    ['src/android/adbService.ts', 'Reconnect it, and unlock it if needed. Access then returns by itself'],
    ['src/android/adbService.ts', 'Reconnect the assigned phone, and unlock it if needed. Access then returns by itself'],
    ['src/android/adbService.ts', 'Unlock it and approve the ADB key'],
    ['src/android/adbService.ts', 'Guests on this Internal switch can use it. To end access, disconnect it or stop run-hosting'],
    ['src/android/adbService.ts', 'No action is needed yet'],
    ['src/android/adbService.ts', 'Fix this, then restart run-hosting with --android'],
    ['src/android/adbService.ts', 'waiting for phone'],
    ['src/android/adbService.ts', 'phone unverified'],
    ['src/android/adbService.ts', 'awaiting authorization'],
    ['src/android/adbService.ts', 'service failed, retrying'],
    ['src/android/adbService.ts', 'service stopped'],
    ['src/android/adbService.ts', '[1000, 5000, 15_000, 30_000, 60_000]'],
    ['src/android/adbOptIn.ts', '--android needs an assigned device, and none is saved for this host network.'],
    ['src/android/adbOptIn.ts', 'USB/IP is not confirmed to be limited to the WSL network'],
    ['src/android/adbOptIn.ts', 'could not be read because access was denied'],
    ['src/android/adbOptIn.ts', 'Start run-hosting from an elevated (Administrator) terminal.'],
    ['src/android/adbOptIn.ts', 'to narrow it, or remove the wider rules in Windows Firewall.'],
    ['src/android/adbOptIn.ts', 'is offline, and there is no terminal to ask at. '],
    ['src/android/adbOptIn.ts', 'Take it offline, then pass --android-phone-offline.'],
    ['src/android/adbOptIn.ts', 'Take it offline, then start again, '],
    ['src/android/adbOptIn.ts', 'Is it offline, with Wi-Fi and mobile data off, and will it stay offline for this run? [y/N]'],
    ['src/android/adbOptIn.ts', 'to repair it.'],
    ['src/android/assignment.ts', "Run 'susentorno android-setup --clear"],
    ['src/commands/runHosting.ts', '--android cannot be combined with --no-forward'],
    ['src/android/adbTools.ts', 'is not built. Run '],
    ['src/android/adbTools.ts', "' to build it"],
    ['src/android/adbTools.ts', 'could not check for the ADB image'],
    ['src/android/adbService.ts', 'failing component: '],
    ['src/android/adbService.ts', 'cleaning up an earlier ADB container'],
    ['src/android/adbService.ts', 'starting the ADB container'],
    ['src/android/adbService.ts', 'removing the ADB container'],
    ['src/android/adbService.ts', 'attaching the phone'],
    ['src/android/usbTransport.ts', 'the phone is in use by another Windows program'],
    ['src/android/usbTransport.ts', 'Close that program (a host adb.exe server'],
    ['src/commands/androidSetup.ts', 'which an earlier run-hosting had left attached.'],
    ['src/android/usbTransport.ts', 'to share it again. Access then returns by itself'],
    ['src/android/usbTransport.ts', 'a running ADB container of another environment or host network holds it'],
    ['src/android/usbTransport.ts', 'Another susentorno run on this host is serving this phone. Stop that run (or its ADB access). Access then returns here by itself'],
    ['src/android/usbipd.ts', 'usbipd-win is not installed.'],
    ['src/android/usbipd.ts', 'mirrored networking is not supported'],
    ['src/android/usbipd.ts', 'If another Windows program '],
    ['src/android/usbipd.ts', 'could not attach bus ID'],
    ['src/android/usbipd.ts', 'no connected USB device has the serial'],
    ['src/android/usbTransport.ts', 'the phone is connected but not shared over USB/IP, and no usbipd policy covers its USB port.'],
    ['src/android/usbTransport.ts', 'USB tethering may be on, which makes the phone appear as another USB device'],
    ['src/android/usbTransport.ts', 'Unplug the phone, or turn USB tethering off on it.'],
    ['src/android/adbCheck.ts', 'USB tethering may be on, which makes the phone appear as another USB device. '],
    ['src/android/adbCheck.ts', 'Unplug the phone, or turn USB tethering off on it. If it stays like this, or the phone is '],
    ['src/commands/androidSetup.ts', 'Added a usbipd AutoBind policy for USB port bus'],
    ['src/commands/androidSetup.ts', 'removed the AutoBind policy'],
    ['src/commands/androidSetup.ts', 'kept the AutoBind policy'],
    ['src/commands/androidSetup.ts', 'another saved assignment in this environment still relies on it.'],
    ['src/android/usbipd.ts', 'usbipd policy remove --guid'],
    ['src/android/usbTransport.ts', 'the phone is attached but offers no ADB interface, so USB debugging may be off'],
    ['src/android/usbTransport.ts', 'Turn on USB debugging in Developer options on the phone. Access then returns by itself'],
    ['src/android/adbCheck.ts', 'but it offers no ADB interface, so USB debugging may be off'],
    ['src/android/adbCheck.ts', 'cause is USB debugging being off: hosting detaches a phone that offers no ADB interface.'],
    ['src/commands/androidSetup.ts', 'is still listening.'],
    ['src/commands/androidSetup.ts', 'could not confirm that the ADB endpoint on port'],
    ['src/commands/androidSetup.ts', "Keep the phone unplugged until it is down: "],
    ['src/commands/androidSetup.ts', 'cleared the assignment and its keys.'],
    ['src/commands/androidSetup.ts', 'Stop it with'],
    ['src/commands/androidSetup.ts', 'Number of the phone to assign'],
    ['src/commands/androidSetup.ts', 'connected USB devices that can be assigned:'],
    ['src/commands/androidSetup.ts', 'The host firewall admits guests to'],
    ['src/commands/androidSetupGuest.ts', 'is ready to use ADB. In the guest, run:'],
    ['src/commands/androidSetupGuest.ts', 'It opens the tunnel and prints the adb.exe command to use.'],
    ['src/commands/runHosting.ts', 'ADB service listening on'],
    ['src/android/adbCheck.ts', 'not checked: '],
    ['src/android/adbCheck.ts', 'awaiting authorization: the phone has not approved this ADB key. Unlock the phone and approve it.'],
    ['templates/android-guest/connect.ps1', 'Free the port, then rerun the launcher.'],
    ['templates/android-guest/connect.ps1', 'is in use or reserved. Free it, then rerun the launcher.'],
    ['templates/android-guest/connect.ps1', "does not match this guest's keys"],
    ['templates/android-guest/connect.ps1', 'the tunnel is open, but the host is not serving a device right now.'],
    ['templates/android-guest/connect.ps1', 'The output of run-hosting on the host says why.'],
    ['templates/android-guest/connect.ps1', 'cannot reach the ADB service at'],
    ['templates/android-guest/connect.ps1', 'the Windows OpenSSH client is missing'],
    ['templates/android-guest/connect.ps1', "check that 'susentorno run-hosting --android' is running"],
  ];

  it.each(quoted)('%s still prints %j, as the guide quotes it', (file, fragment) => {
    expect(read(file), file).toContain(fragment);
  });

  it('quotes each fragment as the guide prints it', () => {
    const text = guide.replace(/\s+/g, ' ');
    for (const [, fragment] of quoted) {
      if (SOURCE_ONLY.has(fragment)) continue;
      expect(text, fragment).toContain(fragment.trim().replace(/\s+/g, ' '));
    }
  });

  it('has the physical-host notice between markers, so it can be removed whole', () => {
    const notice = guide.match(/<!-- physical-host-notice:start -->([\s\S]*?)<!-- physical-host-notice:end -->/);
    expect(notice?.[1]).toContain('Not verified on a physical host');
    expect(guide.indexOf('physical-host-notice:start')).toBeLessThan(guide.indexOf('## How it works'));
  });
});

/** GitHub's heading anchor: lower case, punctuation dropped, spaces to hyphens. */
const anchorOf = (heading: string): string =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, '')
    .replace(/ /g, '-');

describe('the Android guide is linked and its links resolve', () => {
  const linksOf = (file: string): [target: string, anchor: string | undefined][] =>
    [...read(file).matchAll(/\]\(([^)\s]+)\)/g)]
      .map((match) => match[1])
      .filter((href) => !/^[a-z]+:/i.test(href))
      .map((href) => {
        const [target, anchor] = href.split('#');
        return [target || file, anchor];
      });

  it.each(['setup-android.md', 'README.md', 'setup-guest.md'])('%s', (file) => {
    for (const [target, anchor] of linksOf(file)) {
      const path = join(dirname(file), target);
      expect(existsSync(join(repoRoot, path)), `${file} links to ${target}`).toBe(true);
      if (anchor) {
        const headings = [...read(path).matchAll(/^#+ (.+)$/gm)].map((m) => anchorOf(m[1]));
        expect(headings, `${file} links to ${target}#${anchor}`).toContain(anchor);
      }
    }
  });

  it('is linked from the README and the guest setup docs', () => {
    expect(read('README.md')).toContain('(setup-android.md)');
    expect(read('setup-guest.md')).toContain('(setup-android.md)');
  });
});
