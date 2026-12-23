/**
 * Everything susentorno knows about usbipd-win, and about the Windows Firewall rule
 * that lets USB/IP in, lives in this module. If a physical check shows that
 * usbipd-win behaves differently, this is the one place to change.
 *
 * Sources, all of dorssel/usbipd-win at tag v5.3.0 (commit aa3db8b82c4cb5071fd31bc54211606c70886912):
 *  - Usbipd/CommandHandlersCli.cs: `bind` and `unbind` act on a bus ID, a VID:PID or a GUID;
 *    `bind` only records the device in the registry and leaves it with Windows until it is
 *    attached; `unbind --guid` works for a device that is unplugged; `state` prints the JSON.
 *  - Usbipd.Automation/Device.cs and State.cs: the shape of that JSON (PascalCase names).
 *  - Usbipd/ExitCode.cs: 0 success, 1 failure, 2 parse error, 3 access denied, 4 canceled.
 *  - Usbipd/ConsoleTools.cs: messages go to stderr as `usbipd: <level>: <text>`.
 *  - Installer/Server.wxs: the installer's firewall rule, named `usbipd`, TCP 3240, all
 *    profiles, scope localSubnet, tied to usbipd.exe. Reproduced by a real install in a
 *    disposable guest: tests/fixtures/usbipd-win/captured-v5.3.0-firewall-rule.json.
 *  - Usbipd/Wsl.cs: in NAT mode `attach --wsl` reaches the host at the WSL network's gateway.
 *  - Usbipd/CommandHandlersCli.cs, `policy add|list|remove`: an Allow rule for the AutoBind
 *    operation on a bus ID makes `attach` bind the device on that port itself, with no
 *    elevation, whatever USB product it is now. A real `policy list` with no rules is in
 *    tests/fixtures/usbipd-win/captured-v5.3.0-policy-list-empty.json; the rows are not captured.
 *    `attach` of a device that is neither bound nor covered says "Device is not shared".
 *  - Microsoft Learn, "USB Device Registry Entries": a device with a serial has the instance
 *    ID USB\VID_xxxx&PID_xxxx\<serial>; one without gets a generated one containing `&`.
 *
 * Bus IDs and GUIDs are locators for the current attachment. They are never saved, and
 * the serial never becomes part of a command line. The one exception is an AutoBind policy:
 * usbipd keeps it by bus ID, so susentorno records the GUID of a policy it created, never the
 * bus ID, and never uses a policy to decide which device is the phone: usbipd only ever gets a bus ID or a
 * GUID that this module read from its own `state` output and validated.
 */
import { execa } from 'execa';
import { existsSync } from 'node:fs';
import type { NetworkInterfaceInfo } from 'node:os';
import path from 'node:path';
import type { PowerShellExec } from '../guestSetup/powerShellExec';
import { quoteForPowerShell } from '../guestSetup/quoteForPowerShell';
import { AndroidAssignmentError, GUID } from './assignment';

/** A usbipd-win condition the operator has to correct; commands print the message as it is. */
export class UsbipdError extends AndroidAssignmentError {}

/** usbipd.exe was not found. */
export class UsbipdMissingError extends UsbipdError {}

/**
 * What the operator should do about the assigned phone depends on who is asking: a command
 * says to rerun it, and hosting has nothing to rerun. So the observation is kept apart from
 * the advice, and `message` has both for the commands.
 */
class UsbipdDeviceError extends UsbipdError {
  constructor(
    /** What was observed. */
    readonly fact: string,
    remedy?: string,
  ) {
    super(remedy === undefined ? fact : `${fact}. ${remedy}`);
  }
}

/**
 * `usbipd attach` failed. `fact` is what to quote of what it said: for a device Windows holds,
 * only the line naming the cause, if there is one; otherwise its error and warning lines (its
 * `info` lines say nothing about why). `message` has those lines and what to try for the commands.
 */
export class UsbipdAttachError extends UsbipdError {
  constructor(
    readonly fact: string | undefined,
    /** Another Windows program has the device open, so Windows will not give it up. */
    readonly heldByWindows: boolean,
    message: string,
    /** The phone is neither bound nor covered by an AutoBind policy, so usbipd will not attach it. */
    readonly notShared = false,
  ) {
    super(message);
  }
}

/** No connected device has the assigned serial. Expected while the phone is unplugged. */
export class UsbipdDeviceMissingError extends UsbipdDeviceError {}

/** More than one connected device has the assigned serial, so none can be told to be the phone. */
export class UsbipdDeviceAmbiguousError extends UsbipdDeviceError {}

export const USBIP_PORT = 3240;
/** The display name the installer gives its firewall rule. */
export const USBIPD_RULE_DISPLAY_NAME = 'usbipd';

const INSTALL_FIX =
  'usbipd-win is not installed. Install it as an administrator, for example ' +
  "'winget install --exact dorssel.usbipd-win', or from https://github.com/dorssel/usbipd-win/releases, " +
  'then rerun.';

/**
 * Serial text is chosen by whoever made the device, so only a conservative alphabet is
 * accepted. That also rules out every Windows-generated instance ID, which contains `&`.
 */
const SERIAL_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
export const isUsbSerial = (value: string): boolean => SERIAL_PATTERN.test(value);

/** Control and format characters (including bidi overrides) become `?`; long text is cut. */
export function printable(text: string, max = 80): string {
  const clean = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '?');
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}

export interface UsbipdRunResult {
  /** Null when the program could not be started. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** usbipd.exe does not exist. */
  missing?: boolean;
}

/** Runs usbipd.exe with these arguments, no shell involved. */
export type UsbipdRun = (args: string[]) => Promise<UsbipdRunResult>;

/**
 * Finds usbipd.exe on the PATH, then in the installer's default folder, since the
 * installer's PATH change only reaches processes started after it. The file is looked
 * for here rather than left to the spawn, because Windows would otherwise hand a missing
 * program to cmd.exe, which reports it as an ordinary failure with exit code 1.
 */
function findUsbipdExe(): string | undefined {
  const folders = (process.env.PATH ?? '').split(path.delimiter).filter((folder) => folder !== '');
  folders.push(path.join(process.env.ProgramW6432 ?? 'C:\\Program Files', 'usbipd-win'));
  return folders.map((folder) => path.join(folder, 'usbipd.exe')).find((file) => existsSync(file));
}

/** Thin execa wrapper with no unit test of its own, like the other real executors. */
export const realUsbipdRun: UsbipdRun = async (args) => {
  const file = findUsbipdExe();
  if (!file) return { exitCode: null, stdout: '', stderr: '', missing: true };
  const result = await execa(file, args, { reject: false, timeout: 60_000, windowsHide: true });
  return {
    exitCode: result.exitCode ?? null,
    stdout: result.stdout ?? '',
    stderr: result.stderr || result.shortMessage || '',
  };
};

export interface UsbipdDevice {
  instanceId: string;
  description: string;
  /** Present while the device is plugged in. */
  busId: string | null;
  /** Present while the device is bound, plugged in or not. */
  persistedGuid: string | null;
  attached: boolean;
  /** The serial from the instance ID; null when Windows made the ID up or it is unsafe. */
  serial: string | null;
  /** `18D1:4EE7`. */
  vidPid: string | null;
}

/** A rule of `usbipd policy list`. */
export interface UsbipdPolicy {
  guid: string;
  effect: 'Allow' | 'Deny';
  /** The USB port the rule is for; null for a rule by hardware ID. */
  busId: string | null;
  /** `18D1:4EE7`, for a rule by hardware ID. */
  vidPid: string | null;
}

/** The AutoBind policy covering a USB port, and whether this run made it. */
export interface CreatedPolicy {
  guid: string;
  created: boolean;
}

export interface UsbCandidate {
  serial: string;
  vidPid: string;
  description: string;
  busId: string;
  bound: boolean;
  attached: boolean;
}

export interface UnusableDevice {
  busId: string;
  description: string;
  reason: string;
}

export interface UsbListing {
  candidates: UsbCandidate[];
  unusable: UnusableDevice[];
}

export interface BindResult {
  busId: string;
  /** False when the phone was already bound, so a rollback must leave the bind alone. */
  newlyBound: boolean;
  /** Binds of the same serial under another USB product, removed as stale. */
  staleRemoved: number;
  /** Warnings usbipd printed, safe to show. */
  warnings: string[];
}

const BUS_ID = /^[1-9][0-9]*-[1-9][0-9]*$/;
const INSTANCE_ID = /^USB\\VID_([0-9A-F]{4})&PID_([0-9A-F]{4})\\([^\\]+)$/i;

export function createUsbipd(run: UsbipdRun) {
  async function call(args: string[]): Promise<UsbipdRunResult> {
    const result = await run(args);
    if (result.missing) throw new UsbipdMissingError(INSTALL_FIX);
    return result;
  }

  async function readState(): Promise<UsbipdDevice[]> {
    const result = await call(['state']);
    const devices = result.exitCode === 0 ? parseState(result.stdout) : null;
    if (!devices) {
      throw new UsbipdError(
        `usbipd state gave unexpected output (exit ${result.exitCode}): ` +
          `${printable(result.stderr || result.stdout, 200)}. Check that usbipd-win 5.x is installed and its service is running.`,
      );
    }
    return devices;
  }

  /** The one plugged-in device with this serial. Serials match without regard to case, as Windows treats instance IDs. */
  async function locate(serial: string): Promise<UsbipdDevice> {
    requireSerial(serial);
    const matches = (await readState()).filter(
      (device) => device.busId !== null && sameSerial(device.serial, serial),
    );
    if (matches.length === 0) {
      throw new UsbipdDeviceMissingError(
        `no connected USB device has the serial ${serial}`,
        'Plug the phone in, enable USB debugging, and unlock it, then rerun. ' +
          'Windows may show it under another serial, or none, until USB debugging is on.',
      );
    }
    if (matches.length > 1) {
      throw new UsbipdDeviceAmbiguousError(
        `${matches.length} connected devices have the serial ${serial} (bus IDs ${matches.map((m) => m.busId).join(', ')})`,
        'The assignment must identify one phone. Unplug the others, then rerun.',
      );
    }
    return matches[0];
  }

  async function listPolicies(): Promise<UsbipdPolicy[]> {
    const result = await call(['policy', 'list']);
    const policies = result.exitCode === 0 ? parsePolicyList(result.stdout) : null;
    if (!policies) {
      throw new UsbipdError(
        `usbipd policy list gave unexpected output (exit ${result.exitCode}): ` +
          `${printable(result.stderr || result.stdout, 200)}. Check that usbipd-win 5.x is installed and its service is running.`,
      );
    }
    return policies;
  }

  async function unbindGuid(guid: string): Promise<boolean> {
    const result = await call(['unbind', '--guid', guid]);
    return result.exitCode === 0;
  }

  return {
    /** Throws UsbipdMissingError, naming the fix, when usbipd-win is absent. */
    async requireInstalled(): Promise<void> {
      await call(['--version']);
    },

    /** Windows USB visibility for ticket 20 as well: needs no elevation. */
    readState,

    /** The one plugged-in device with this serial; refuses a missing, duplicated or unsafe serial. */
    locate,

    /** The policy rules usbipd holds. Needs no elevation. */
    listPolicies,

    /**
     * Makes sure an Allow rule for the AutoBind operation covers this USB port, adding one only
     * when none does, so that `attach` binds whatever USB product the phone has on it. A rule
     * that also names a hardware ID matches only that product, so it does not cover the port.
     * `created` is false for a rule that was already there, whoever made it. Needs elevation to add.
     */
    async ensureAutoBindPolicy(busId: string): Promise<CreatedPolicy> {
      requireBusId(busId);
      const covering = (policies: UsbipdPolicy[]): UsbipdPolicy | undefined =>
        policies.find(
          (rule) => rule.effect === 'Allow' && rule.busId === busId && rule.vidPid === null,
        );
      const existing = covering(await listPolicies());
      if (existing) return { guid: existing.guid, created: false };
      const result = await call([
        'policy',
        'add',
        '--effect',
        'Allow',
        '--operation',
        'AutoBind',
        '--busid',
        busId,
      ]);
      if (result.exitCode !== 0) {
        const text = result.stderr + result.stdout;
        if (result.exitCode === 3 || /requires administrator privileges/i.test(text)) {
          throw new UsbipdError(
            'adding the usbipd policy for the phone needs an elevated (Administrator) terminal - rerun from one.',
          );
        }
        throw new UsbipdError(
          `usbipd policy add failed (exit ${result.exitCode}): ${printable(text.trim(), 200)}.`,
        );
      }
      const added = covering(await listPolicies());
      if (!added) {
        throw new UsbipdError(
          `usbipd added a policy for bus ID ${busId}, but it is not in 'usbipd policy list'. Check 'usbipd policy list', then rerun.`,
        );
      }
      return { guid: added.guid, created: true };
    },

    /** Removes the policy with this GUID, and nothing else. Needs elevation. */
    async removePolicy(guid: string): Promise<void> {
      if (!GUID.test(guid)) throw new UsbipdError(`'${printable(guid, 40)}' is not a policy GUID.`);
      const result = await call(['policy', 'remove', '--guid', guid]);
      if (result.exitCode !== 0) {
        throw new UsbipdError(
          `could not remove the usbipd policy ${guid}. Run 'usbipd policy remove --guid ${guid}' in an elevated terminal.`,
        );
      }
    },

    async listCandidates(): Promise<UsbListing> {
      const connected = (await readState()).filter((device) => device.busId !== null);
      const candidates: UsbCandidate[] = [];
      const unusable: UnusableDevice[] = [];
      for (const device of connected) {
        const busId = device.busId!;
        if (device.serial === null) {
          unusable.push({ busId, description: device.description, reason: 'no usable USB serial' });
        } else if (
          connected.filter((other) => sameSerial(other.serial, device.serial!)).length > 1
        ) {
          unusable.push({
            busId,
            description: device.description,
            reason: 'its serial is not unique',
          });
        } else {
          candidates.push({
            serial: device.serial,
            vidPid: device.vidPid!,
            description: device.description,
            busId,
            bound: device.persistedGuid !== null,
            attached: device.attached,
          });
        }
      }
      return { candidates, unusable };
    },

    /**
     * Shares the phone, by its bus ID, whatever USB product it currently is, and removes
     * binds the same serial left under an earlier product. Needs elevation.
     */
    async bind(serial: string): Promise<BindResult> {
      const located = await locate(serial);
      const stale = (await readState()).filter(
        (device) =>
          device.persistedGuid !== null &&
          sameSerial(device.serial, serial) &&
          device.instanceId !== located.instanceId,
      );
      let newlyBound = false;
      const warnings: string[] = [];
      if (located.persistedGuid === null) {
        const result = await call(['bind', '--busid', located.busId!]);
        if (result.exitCode !== 0) throw bindFailure(result, serial);
        newlyBound = true;
        warnings.push(...warningLines(result.stderr));
        const after = (await readState()).find(
          (device) => device.instanceId === located.instanceId,
        );
        if (after?.persistedGuid == null) {
          throw new UsbipdError(
            `usbipd bound bus ID ${located.busId}, but the phone is not shown as bound. ` +
              'Check that the USBIP Device Host service is running (restart Windows if the installer asked for it), then rerun.',
          );
        }
      }
      let staleRemoved = 0;
      for (const device of stale) {
        if (await unbindGuid(device.persistedGuid!)) staleRemoved++;
        else
          warnings.push(
            `could not remove an earlier bind of this phone (${printable(device.instanceId)})`,
          );
      }
      return { busId: located.busId!, newlyBound, staleRemoved, warnings };
    },

    /**
     * Attaches the device on this bus ID to WSL 2, never with usbipd's auto-attach, which
     * would reattach without checking who is plugged in. The bus ID is a locator for this
     * attachment only: pass the one `locate` just returned. Needs no elevation.
     */
    async attach(busId: string): Promise<void> {
      requireBusId(busId);
      const result = await call(['attach', '--wsl', '--busid', busId]);
      if (result.exitCode !== 0) {
        // execa strips each stream's final newline, so the two need one between them.
        const text = `${result.stderr}\n${result.stdout}`;
        const fact = attachFact(text);
        const held = HELD_BY_WINDOWS.test(text);
        throw new UsbipdAttachError(
          held ? busyLine(result) : fact,
          held,
          `usbipd could not attach bus ID ${busId} (exit ${result.exitCode}): ${fact}. ` +
            'If another Windows program has the phone open (an adb.exe server, Android Studio, ' +
            'a phone manager), close it.',
          NOT_SHARED.test(text),
        );
      }
    },

    /**
     * What Windows shows, in one reading, about the assigned serial and the bus ID an attempt
     * attached: whether the serial is plugged in, whether it is attached, and whether anything
     * is attached at that bus ID. Throws when the state cannot be read.
     */
    async observeAttachment(
      serial: string,
      busId: string,
    ): Promise<{ plugged: boolean; serialAttached: boolean; busIdAttached: boolean }> {
      const devices = await readState();
      const mine = devices.filter(
        (device) => device.busId !== null && sameSerial(device.serial, serial),
      );
      return {
        plugged: mine.length > 0,
        serialAttached: mine.some((device) => device.attached),
        busIdAttached: devices.some((device) => device.busId === busId && device.attached),
      };
    },

    /**
     * Detaches whatever is attached at this bus ID, which the caller attached itself a moment
     * ago and is now rejecting. For a device that was swapped in before the serial could be
     * checked, which a detach by serial cannot find. Nothing at another bus ID is touched, and
     * nothing is done for a bus ID that is not attached. Fails only if it is still attached.
     */
    async detachBusId(busId: string): Promise<void> {
      if (!BUS_ID.test(busId))
        throw new UsbipdError(`'${printable(busId, 40)}' is not a USB bus ID.`);
      const attachedHere = async (): Promise<boolean> =>
        (await readState()).some((device) => device.busId === busId && device.attached);
      if (!(await attachedHere())) return;
      await call(['detach', '--busid', busId]);
      if (await attachedHere()) {
        throw new UsbipdError(
          `could not detach bus ID ${busId} from WSL. Run 'usbipd detach --busid ${busId}' in a terminal.`,
        );
      }
    },

    /**
     * Detaches the assigned phone and nothing else: the bus ID comes from the current state,
     * for the devices that have this serial and are attached. A phone that is not attached
     * or not plugged in has nothing to detach. Fails only if one is still attached afterwards.
     * Needs no elevation.
     */
    async detach(serial: string): Promise<{ detached: number }> {
      requireSerial(serial);
      const attachedBusIds = async (): Promise<string[]> =>
        (await readState())
          .filter((device) => device.attached && sameSerial(device.serial, serial))
          .flatMap((device) => (device.busId === null ? [] : [device.busId]));
      let detached = 0;
      for (const busId of await attachedBusIds()) {
        const result = await call(['detach', '--busid', busId]);
        if (result.exitCode === 0) detached++;
      }
      const left = await attachedBusIds();
      if (left.length > 0) {
        throw new UsbipdError(
          `could not detach the phone ${serial} from WSL (bus ID ${left.join(', ')}). ` +
            `Run 'usbipd detach --busid ${left[0]}' in a terminal.`,
        );
      }
      return { detached };
    },

    /**
     * Removes every bind recorded for the serial, including a phone that is unplugged.
     * Needs elevation. A bind that cannot be removed is an error, since the phone would
     * stay shared.
     */
    async unbind(serial: string): Promise<{ removed: number }> {
      requireSerial(serial);
      const binds = (await readState()).filter(
        (device) => device.persistedGuid !== null && sameSerial(device.serial, serial),
      );
      let removed = 0;
      for (const device of binds) {
        if (!(await unbindGuid(device.persistedGuid!))) {
          throw new UsbipdError(
            `could not remove the USB/IP bind of ${serial}. Run 'usbipd unbind --guid ${device.persistedGuid}' in an elevated terminal.`,
          );
        }
        removed++;
      }
      return { removed };
    },
  };
}

export type Usbipd = ReturnType<typeof createUsbipd>;

function requireBusId(busId: string): void {
  if (!BUS_ID.test(busId)) throw new UsbipdError(`'${printable(busId, 40)}' is not a USB bus ID.`);
}

/** Throws UsbipdError unless this is a serial that is safe to carry and print. */
export function requireSerial(serial: string): void {
  if (!isUsbSerial(serial)) {
    throw new UsbipdError(
      `'${printable(serial, 40)}' is not a usable USB serial. A serial is 1 to 64 letters, digits, dots, ` +
        'hyphens or underscores; a device whose Windows ID has no real serial cannot be assigned.',
    );
  }
}

export function sameSerial(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && a.toLowerCase() === b.toLowerCase();
}

/** usbipd's words when Windows has the device open (the exact text for `Device busy` is from a real run). */
const HELD_BY_WINDOWS = /Device busy|appears to be used by Windows/i;

/** usbipd's words for a device that is neither bound nor covered by an AutoBind policy (from the usbipd.exe binary's strings). */
const NOT_SHARED = /Device is not shared/i;

/** The error and warning lines of an attach, each cleaned and cut; the whole output if there are none. */
function attachFact(output: string): string {
  const lines = output
    .split(/\r?\n/)
    .filter((line) => /\b(?:error|warning): /.test(line))
    .map((line) => printable(line.trim(), 200));
  return lines.length > 0 ? lines.join('; ') : printable(output.trim(), 200);
}

/**
 * The line that names why Windows kept the phone, if there is one. The streams, and the lines in
 * them, can run together with no newline, so a line also starts where usbipd's prefixes do.
 */
function busyLine({ stderr, stdout }: UsbipdRunResult): string | undefined {
  const line = `${stderr}\n${stdout}`
    .split(/\r?\n|(?=WSL usbip: )|(?=usbipd: (?:info|warning|error): )/)
    .find((candidate) => /Device busy/i.test(candidate));
  return line === undefined ? undefined : printable(line.trim(), 200);
}

function warningLines(stderr: string): string[] {
  return stderr
    .split(/\r?\n/)
    .filter((line) => /: warning: /.test(line))
    .map((line) => printable(line.replace(/^.*?: warning: /, ''), 200));
}

function bindFailure(result: UsbipdRunResult, serial: string): UsbipdError {
  const text = result.stderr + result.stdout;
  if (result.exitCode === 3 || /requires administrator privileges/i.test(text)) {
    return new UsbipdError(
      'binding the phone needs an elevated (Administrator) terminal - rerun from one.',
    );
  }
  if (/There is no device with busid/i.test(text)) {
    return new UsbipdError(
      `the phone ${serial} was unplugged while it was being bound. Plug it in and rerun.`,
    );
  }
  return new UsbipdError(
    `usbipd bind failed (exit ${result.exitCode}): ${printable(text.trim(), 200)}. ` +
      'If another Windows program has the phone open (an adb.exe server, Android Studio, a phone manager), ' +
      'close it, then rerun.',
  );
}

/** Null when the output is not the documented shape. */
function parseState(stdout: string): UsbipdDevice[] | null {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return null;
  }
  const list = (raw as { Devices?: unknown } | null)?.Devices;
  if (!Array.isArray(list)) return null;
  const devices: UsbipdDevice[] = [];
  for (const item of list as Record<string, unknown>[]) {
    if (typeof item?.InstanceId !== 'string' || typeof item.Description !== 'string') return null;
    const busId = typeof item.BusId === 'string' && BUS_ID.test(item.BusId) ? item.BusId : null;
    const guid =
      typeof item.PersistedGuid === 'string' && GUID.test(item.PersistedGuid)
        ? item.PersistedGuid
        : null;
    const match = INSTANCE_ID.exec(item.InstanceId);
    const serial = match && isUsbSerial(match[3]) ? match[3] : null;
    devices.push({
      instanceId: item.InstanceId,
      description: printable(item.Description),
      busId,
      persistedGuid: guid,
      attached: typeof item.ClientIPAddress === 'string' && item.ClientIPAddress !== '',
      serial,
      vidPid: match ? `${match[1]}:${match[2]}`.toUpperCase() : null,
    });
  }
  return devices;
}

/**
 * Null when the output is not the documented shape: a header line, then rows that begin with
 * a GUID, then an effect, the operation and a bus ID and/or a VID:PID. A row it cannot read
 * is a failure, not a rule to skip, since a skipped rule could be one that matters.
 */
function parsePolicyList(stdout: string): UsbipdPolicy[] | null {
  const policies: UsbipdPolicy[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const tokens = line.trim().split(/\s+/);
    if (tokens[0] === '' || !GUID.test(tokens[0])) continue;
    const [guid, effect, operation, ...rest] = tokens;
    if ((effect !== 'Allow' && effect !== 'Deny') || operation !== 'AutoBind') return null;
    const busId = rest.find((token) => BUS_ID.test(token)) ?? null;
    const hardware = rest.find((token) => /^[0-9A-F]{4}:[0-9A-F]{4}$/i.test(token));
    policies.push({ guid, effect, busId, vidPid: hardware ? hardware.toUpperCase() : null });
  }
  return policies;
}

/* ---------------------------------------------------------------------------
 * USB/IP exposure: the Windows Firewall
 * ------------------------------------------------------------------------- */

/** The WSL 2 network, which is how `attach --wsl` reaches the host in NAT mode. */
export interface WslNetwork {
  adapterAlias: string;
  /** The host's address on the WSL network, which is where `attach --wsl` connects. */
  address: string;
  /** The WSL network in CIDR form, derived from the adapter's address and mask: `172.30.224.0/20`. */
  subnet: string;
}

export function findWslNetwork(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): WslNetwork {
  const found = Object.entries(interfaces)
    .filter(([name]) => name.startsWith('vEthernet (WSL'))
    .flatMap(([name, infos]) => {
      const info = infos?.find((candidate) => candidate.family === 'IPv4');
      const address = info === undefined ? null : parseIpv4(info.address);
      const prefix = info === undefined ? null : prefixLength(info.netmask);
      if (info === undefined || address === null || prefix === null) return [];
      const network = (address & maskOf(prefix)) >>> 0;
      return [
        { adapterAlias: name, address: info.address, subnet: `${formatIpv4(network)}/${prefix}` },
      ];
    });
  if (found.length !== 1) {
    throw new UsbipdError(
      `could not find exactly one WSL network adapter ('vEthernet (WSL...)') with an IPv4 address (found ${found.length}). ` +
        'USB/IP can only be limited to the WSL path with WSL 2 in NAT networking mode. Start WSL ' +
        '(Docker Desktop starts it) and rerun; mirrored networking is not supported.',
    );
  }
  return found[0];
}

/**
 * `denied` is a read Windows refused, which says nothing about the rules and needs an
 * elevated terminal, as against `unknown`, a read that failed or gave unreadable output.
 * `stale` is a rule that was narrowed for a WSL network that is not the current one (an
 * address that changed, or the earlier form tied to an adapter), as against `too wide`.
 */
export type UsbipExposure =
  | { state: 'narrow' }
  | { state: 'too wide' | 'stale' | 'no rule' | 'unknown' | 'denied'; detail: string };

/**
 * Limits the installer's rule by address, not by adapter: any interface, the host's address
 * on the WSL network as the local address, and the WSL subnet as the remote address. Windows
 * stores an adapter as an interface GUID that a reboot can replace while the name and address
 * stay, so a rule tied to one stops admitting anything. Clears an earlier interface limit.
 * A rule the user renamed is not found, so the readback has to confirm it.
 */
export async function narrowUsbipFirewall(exec: PowerShellExec, wsl: WslNetwork): Promise<void> {
  const result = await exec.run(
    `try { Set-NetFirewallRule -DisplayName ${quoteForPowerShell(USBIPD_RULE_DISPLAY_NAME)} ` +
      `-InterfaceAlias 'Any' -LocalAddress ${quoteForPowerShell(wsl.address)} -RemoteAddress ${quoteForPowerShell(wsl.subnet)} ` +
      `-ErrorAction Stop } catch { Write-Output "ERROR: $($_.Exception.Message)"; exit 1 }`,
  );
  if (result.exitCode !== 0) {
    throw new UsbipdError(
      `the firewall rule '${USBIPD_RULE_DISPLAY_NAME}' could not be limited to the WSL network: ` +
        `${printable(result.stdout.replace(/^ERROR: /, '').trim(), 200)}. Repair or reinstall usbipd-win, then rerun.`,
    );
  }
}

interface RuleRow {
  name: string;
  displayName: string;
  enabled: string;
  direction: string;
  action: string;
  protocol: string;
  localPort: string;
  interfaceAlias: string;
  localAddress: string;
  remoteAddress: string;
  program: string;
  /** The package family the rule is limited to (the rule's PackageFamilyName); empty for an ordinary program or service. */
  package: string;
  service: string;
}

/** The shared reason for a `denied` exposure; each command adds its own remedy. */
export function deniedReason(exposure: { detail: string }): string {
  return `USB/IP firewall rules could not be read because access was denied (${exposure.detail})`;
}

/**
 * Reads the effective inbound rules that can admit TCP 3240 to usbipd.exe, in every
 * store including group policy, and confirms each is limited to the WSL network. Fails
 * closed: anything wider, or anything it cannot read, is not narrow. Needs no elevation:
 * the rules are enumerated with Get-NetFirewallRule and piped into their filters, because
 * Windows denies a non-elevated process an enumeration of the filters themselves (`-All`).
 */
export async function checkUsbipExposure(
  exec: PowerShellExec,
  wsl: WslNetwork,
): Promise<UsbipExposure> {
  // Each rule's port filter is read first and only a rule that can cover the port is
  // expanded. A rule enumeration that matches nothing is an empty array, not an error.
  const result = await exec.run(
    `try { $ErrorActionPreference = 'Stop'; ` +
      `$rows = @(Get-NetFirewallRule -PolicyStore ActiveStore -Direction Inbound -Enabled True -Action Allow | ForEach-Object { $rule = $_; ` +
      `$rule | Get-NetFirewallPortFilter | Where-Object { ` +
      `$_.Protocol -in 'TCP','Any','6' -and @($_.LocalPort | Where-Object { $_ -eq 'Any' -or $_ -eq '${USBIP_PORT}' -or $_ -like '*-*' }).Count -gt 0 } | ` +
      `ForEach-Object { $port = $_; ` +
      `[ordered]@{ name = "$($rule.Name)"; displayName = "$($rule.DisplayName)"; enabled = "$($rule.Enabled)"; ` +
      `direction = "$($rule.Direction)"; action = "$($rule.Action)"; protocol = "$($port.Protocol)"; ` +
      `localPort = (@($port.LocalPort) -join ','); ` +
      `interfaceAlias = (@(($rule | Get-NetFirewallInterfaceFilter).InterfaceAlias) -join '|'); ` +
      `localAddress = (@(($rule | Get-NetFirewallAddressFilter).LocalAddress) -join ','); ` +
      `remoteAddress = (@(($rule | Get-NetFirewallAddressFilter).RemoteAddress) -join ','); ` +
      `program = "$(($rule | Get-NetFirewallApplicationFilter).Program)"; ` +
      `package = "$($rule.PackageFamilyName)"; ` +
      `service = "$(($rule | Get-NetFirewallServiceFilter).Service)" } } }); ` +
      `ConvertTo-Json -Compress -InputObject $rows } ` +
      `catch { Write-Output "ERROR: $($_.Exception.Message)"; exit 1 }`,
  );
  if (result.exitCode !== 0 && /access (is )?denied|0x80070005/i.test(result.stdout)) {
    return {
      state: 'denied',
      detail: printable(result.stdout.trim(), 200),
    };
  }
  const rows = result.exitCode === 0 ? parseRuleRows(result.stdout) : null;
  if (!rows) {
    return {
      state: 'unknown',
      detail: `the firewall rules could not be read: ${printable(result.stdout.trim(), 200)}`,
    };
  }
  const admitting = rows.filter(admitsUsbip);
  if (admitting.length === 0) {
    return {
      state: 'no rule',
      detail: `no enabled inbound firewall rule admits TCP ${USBIP_PORT} to usbipd`,
    };
  }
  const scoped = admitting.map((rule) => ({ rule, scope: scopeOf(rule, wsl) }));
  const named = (scope: Scope): string =>
    scoped
      .filter((entry) => entry.scope === scope)
      .map((entry) => `'${printable(entry.rule.displayName, 60)}'`)
      .join(', ');
  // A rule that is too wide takes precedence: it is the one that exposes USB/IP now.
  if (scoped.some((entry) => entry.scope === 'wide')) {
    return {
      state: 'too wide',
      detail: `${named('wide')} admit TCP ${USBIP_PORT} beyond the WSL network`,
    };
  }
  if (scoped.some((entry) => entry.scope === 'stale')) {
    return {
      state: 'stale',
      detail:
        `${named('stale')} no longer match the current WSL network ` +
        `(${wsl.address} on ${wsl.subnet})`,
    };
  }
  return { state: 'narrow' };
}

function admitsUsbip(rule: RuleRow): boolean {
  const program = rule.program.toLowerCase();
  const service = rule.service.toLowerCase();
  // A rule limited to an app package (the Start menu, Windows Security...) never admits usbipd.exe.
  const packaged = !['', 'any', '*'].includes(rule.package.toLowerCase());
  return (
    !packaged &&
    ['true', '1'].includes(rule.enabled.toLowerCase()) &&
    ['inbound', '1'].includes(rule.direction.toLowerCase()) &&
    ['allow', '2'].includes(rule.action.toLowerCase()) &&
    ['tcp', 'any', '6'].includes(rule.protocol.toLowerCase()) &&
    coversPort(rule.localPort) &&
    (program === 'any' || program === '' || program.endsWith('\\usbipd.exe')) &&
    (service === 'any' || service === '' || service === 'usbipd')
  );
}

function coversPort(localPort: string): boolean {
  return localPort.split(',').some((token) => {
    const text = token.trim().toLowerCase();
    if (text === 'any') return true;
    const range = /^(\d+)-(\d+)$/.exec(text);
    if (range) return Number(range[1]) <= USBIP_PORT && USBIP_PORT <= Number(range[2]);
    return text === String(USBIP_PORT);
  });
}

type Scope = 'ok' | 'stale' | 'wide';

/** An inclusive range of IPv4 addresses, as numbers. */
interface Ipv4Range {
  first: number;
  last: number;
}

function parseIpv4(text: string): number | null {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text.trim());
  if (!parts) return null;
  const octets = parts.slice(1).map(Number);
  if (octets.some((octet) => octet > 255)) return null;
  return octets.reduce((total, octet) => total * 256 + octet, 0);
}

const formatIpv4 = (value: number): string =>
  [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join('.');

const maskOf = (prefix: number): number => (prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0);

/** The prefix length of a dotted mask made of leading ones; null for anything else. */
function prefixLength(mask: string): number | null {
  const value = parseIpv4(mask);
  if (value === null) return null;
  for (let prefix = 0; prefix <= 32; prefix++) if (maskOf(prefix) === value) return prefix;
  return null;
}

/**
 * What an address filter value means: `10.0.0.0/20`, `10.0.0.0/255.255.240.0` (how Windows
 * reads a subnet back), `10.0.0.1-10.0.0.9`, or one address. Keywords such as `Any` and
 * `LocalSubnet`, and anything else, are null: they are not a range this code can bound.
 */
function parseRange(text: string): Ipv4Range | null {
  const token = text.trim();
  const slash = token.split('/');
  if (slash.length === 2) {
    const base = parseIpv4(slash[0]);
    const prefix = /^\d{1,2}$/.test(slash[1]) ? Number(slash[1]) : prefixLength(slash[1]);
    if (base === null || prefix === null || prefix > 32) return null;
    const first = (base & maskOf(prefix)) >>> 0;
    return { first, last: first + 2 ** (32 - prefix) - 1 };
  }
  const dash = token.split('-');
  if (dash.length === 2) {
    const first = parseIpv4(dash[0]);
    const last = parseIpv4(dash[1]);
    return first === null || last === null || first > last ? null : { first, last };
  }
  const single = parseIpv4(token);
  return single === null ? null : { first: single, last: single };
}

/**
 * Whether a rule admits only the current WSL network. It has to have no interface limit and
 * name the WSL host address and subnet. A rule that is bounded but for another network, or
 * the earlier form tied to the WSL adapter, is `stale`; anything that could admit more than
 * the WSL subnet, or that cannot be read, is `wide`.
 */
function scopeOf(rule: RuleRow, wsl: WslNetwork): Scope {
  const subnet = parseRange(wsl.subnet)!;
  const aliases = rule.interfaceAlias.split('|').map((alias) => alias.trim().toLowerCase());
  const limitedToAdapter = aliases.length === 1 && aliases[0] === wsl.adapterAlias.toLowerCase();
  if (!aliases.every((alias) => alias === 'any' || alias === '') && !limitedToAdapter) {
    return 'wide';
  }
  const locals = rule.localAddress.split(',').map((token) => parseRange(token));
  const remotes = rule.remoteAddress.split(',').map((token) => parseRange(token));
  if (locals.length !== 1 || locals[0] === null || locals[0].first !== locals[0].last)
    return 'wide';
  // The earlier form: it admits nothing once the adapter's GUID changes, so it is repaired, not trusted.
  if (limitedToAdapter) return formatIpv4(locals[0].first) === wsl.address ? 'stale' : 'wide';
  let stale = false;
  let reachesWsl = false;
  let wholeSubnet = false;
  for (const remote of remotes) {
    if (remote === null) return 'wide';
    const inside = subnet.first <= remote.first && remote.last <= subnet.last;
    const apart = remote.last < subnet.first || remote.first > subnet.last;
    if (!inside && !apart) return 'wide';
    if (apart) stale = true;
    else reachesWsl = true;
    if (inside && remote.first === subnet.first && remote.last === subnet.last) wholeSubnet = true;
  }
  // Part of the rule is for the current network and part for another, so it admits more than WSL.
  if (stale && reachesWsl) return 'wide';
  // Only part of the WSL network (a /20 after it grew to /19): it admits nothing wide, but it is not the current network's rule.
  if (reachesWsl && !wholeSubnet) stale = true;
  if (formatIpv4(locals[0].first) !== wsl.address) stale = true;
  return stale ? 'stale' : 'ok';
}

function parseRuleRows(stdout: string): RuleRow[] | null {
  const text = stdout.trim();
  if (text === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const fields = [
    'name',
    'displayName',
    'enabled',
    'direction',
    'action',
    'protocol',
    'localPort',
    'interfaceAlias',
    'localAddress',
    'remoteAddress',
    'program',
    'service',
  ];
  const rows: RuleRow[] = [];
  for (const row of parsed as Record<string, unknown>[]) {
    // The ActiveStore reports Enabled, Direction and Action as numbers (1 = True and
    // Inbound, 2 = Allow), the persistent store as names; both are read as text.
    const isText = (value: unknown): boolean =>
      typeof value === 'string' || typeof value === 'number';
    if (!fields.every((field) => isText(row?.[field]))) return null;
    rows.push({
      ...(Object.fromEntries(
        fields.map((field) => [field, String(row[field])]),
      ) as unknown as RuleRow),
      package: row.package === undefined || row.package === null ? '' : String(row.package),
    });
  }
  return rows;
}

/**
 * Process IDs of adb.exe running on this host. A host ADB server opens a phone through
 * WinUSB, which is the commonest program to hold one, and usbipd-win cannot attach a device
 * another program has open. Advisory only.
 */
export async function findHostAdbProcesses(exec: PowerShellExec): Promise<number[]> {
  const result = await exec.run(
    `try { @(Get-Process -Name adb -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }) -join ',' } ` +
      `catch { Write-Output "ERROR: $($_.Exception.Message)"; exit 1 }`,
  );
  if (result.exitCode !== 0) return [];
  return result.stdout
    .trim()
    .split(',')
    .filter((id) => /^\d+$/.test(id))
    .map(Number);
}
