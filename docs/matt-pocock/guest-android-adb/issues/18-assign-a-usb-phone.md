# 18: Assign a USB phone with `android-setup`

**What to build:** An operator runs `android-setup` with a phone plugged in, picks it from a list, and gets a saved assignment for its verified serial. The phone is ready to attach to WSL, and USB/IP is closed to guests and the LAN.

The maintainer chose to build this before the physical checks, which replaces the order in the [spec](../spec.md)'s Further Notes. Expect some rework after ticket 22.

**Blocked by:** 11 (Run a confined ADB server against the assigned emulator)

**Status:** ready-for-review

- [x] The command lists USB candidates and requires an explicit choice. `--serial` skips the prompt.
- [x] A missing, duplicated, or otherwise ambiguous serial is refused, and nothing is saved.
- [x] Setup binds the phone with `usbipd-win`. If `usbipd-win` is missing, it names the fix. A phone held by another Windows program produces a message saying so.
- [x] Setup narrows the `usbipd-win` firewall rule to the WSL path and confirms the result.
- [x] Rerunning for the same serial repairs the bind and rules and keeps all keys, including when the phone now appears as a different USB product.
- [x] `--clear` also removes the bind, and works with the phone unplugged.
- [x] All `usbipd-win` and USB-specific firewall knowledge is in one adapter, so a failed physical check changes one place.
- [x] `unit` tests drive the command with that adapter's process output faked. Each fixture notes whether it was captured from a real `usbipd-win` or written from its documentation or source.
- [x] Where possible without a phone, the real installer's firewall rule and empty device list are captured in a disposable Windows guest. Otherwise the ticket records that they were not.
- [x] The ticket lists every assumption that still needs a physical phone, for ticket 22.

## Comments

### Result

`android-setup` assigns a USB phone. All `usbipd-win` and USB firewall knowledge is in `src/android/usbipd.ts`. Nothing here used a physical phone, so every USB behaviour below that a phone would exercise is listed under "Still needs a physical phone".

Release studied and used throughout: **usbipd-win v5.3.0** (tag `v5.3.0`, commit `aa3db8b82c4cb5071fd31bc54211606c70886912`), from `dorssel/usbipd-win`: `README.md`, `Installer/Server.wxs`, `Usbipd/CommandHandlersCli.cs`, `Usbipd/ConsoleTools.cs`, `Usbipd/ExitCode.cs`, `Usbipd/Wsl.cs`, `Usbipd.Automation/Device.cs` and `State.cs`, and the wiki page "Automation" (wiki commit `a4eec20e`). The x64 installer, `usbipd-win_5.3.0_x64.msi`, was verified before use: its SHA-256 `1c984914aec944de19b64eff232421439629699f8138e3ddc29301175bc6d938` equals the digest GitHub lists for the release asset, and its Authenticode signature is valid (Frans van Dorsselaer). It was downloaded on the host, never installed there, and copied into one disposable guest over PowerShell Direct. That guest was a differencing disk of the existing Windows golden image on the Default Switch, and was deleted afterwards along with its disk (checked: only `DockerDesktopVM` remains, no `usbipd`, rule or service on the host). The golden image was not changed. The guest was created three times: the first run was lost to a host freeze and reboot, the second found the problem described under "Findings", and the third confirmed the fix.

### Findings from the sources and the real install

- **Interface.** `bind` and `unbind` take `--busid`, `--hardware-id` (VID:PID) or, for unbind, `--guid`. The adapter binds by bus ID and unbinds by GUID, both read from its own `usbipd state` output. A VID:PID is ambiguous with two identical phones, and it is the identity that can change when USB debugging is enabled. `unbind --guid` works for a phone that is unplugged, which is how `--clear` works with the phone unplugged.
- **`bind` does not take the device from Windows.** The v5.3.0 help text of the real binary says so (captured): "Unless the '--force' option is used, shared devices remain available to the host until they are attached to another machine." So a phone held by another Windows program does not fail at `bind`, only when it is attached (ticket 19). The adapter therefore does three things: it names a running host `adb.exe`, the usual holder, as a warning; it passes on usbipd-win's own warning about an incompatible USB filter driver (`USBPcap`, `UsbDk` and others, per `ConsoleTools.cs`, which says `bind --force` will be required) and never adds `--force` itself; and a failed bind tells the operator to close any program that has the phone open. `--force` makes the host unable to use the device and was not used.
- **Elevation.** `bind` and `unbind` need it (exit code 3, `Access denied; this operation requires administrator privileges.`). `attach --wsl` and `state` do not, per the README and source. The command checks elevation before reading anything from usbipd.
- **Exit codes** (`ExitCode.cs`): 0 success, 1 failure, 2 parse error, 3 access denied, 4 canceled. Captured from the real binary: `bind`, `unbind` and `attach` of an absent bus ID exit 1 with `usbipd: error: There is no device with busid '1-1'.`; a malformed bus ID exits 2.
- **`usbipd state` JSON.** `{"Devices": [...]}` with PascalCase properties `BusId`, `ClientIPAddress`, `Description`, `InstanceId`, `IsForced`, `PersistedGuid`, `StubInstanceId`. A connected device has a `BusId`, a bound one a `PersistedGuid`, an attached one a `ClientIPAddress`. The empty state is captured from the real binary. The shape with devices in it is from `Device.cs`.
- **Serial.** The serial is the last segment of the Windows instance ID, `USB\VID_xxxx&PID_xxxx\<serial>`. For a device without a serial, Windows generates that segment with ampersands (Microsoft Learn, "USB Device Registry Entries", which shows `USB\VID_045E&PID_07A5\5&109d12e&0&1`), and the `IgnoreHWSerNum` setting does the same. A serial is accepted only if it is 1 to 64 of `A-Z a-z 0-9 . _ -`, which rejects every generated ID, and anything that could be misread by a shell or printed as a control sequence.
- **Installer firewall rule** (captured from the real install and matching `Installer/Server.wxs`): display name `usbipd` (its `Name` is a GUID that differs per install), inbound, allow, all profiles, TCP 3240, remote scope `LocalSubnet`, any interface, any local address, program `C:\Program Files\usbipd-win\usbipd.exe`, no service. The `attach --wsl` client reaches the host at the WSL network's gateway in NAT mode and at loopback in mirrored and virtioproxy mode (`Wsl.cs`).
- **Real PowerShell, real rule.** The adapter's own rule query was run in the guest against the real installer rule in the `ActiveStore`, before and after its own narrowing command (with the guest's adapter standing in for the WSL network). It found the installed rule too wide and the narrowed one narrow. That run found two things the fakes could not: the `ActiveStore` reports Enabled, Direction and Action as numbers (1 and 2) where the persistent store reports names, and a real Windows rule set has dozens of enabled inbound Allow rules for Any port and any program that are limited to an app package (Start, Windows Security and so on). Without the second fix the check would have reported "too wide" on every Windows 11 host. The adapter now reads the rule's `PackageFamilyName` and ignores package-limited rules, which cannot admit `usbipd.exe`. The same query on this host, where usbipd-win is not installed, reports "no rule", with no false positive. The real before and after rows are in `tests/fixtures/usbipd-win/captured-v5.3.0-activestore-rules.json`.

### Design

- **One adapter**, `src/android/usbipd.ts`, with two process boundaries: `UsbipdRun` (runs `usbipd.exe` by argument array, no shell) and the existing `PowerShellExec` for the firewall and for `Get-Process`. The executable is found on the PATH or in the installer's folder. Windows hands a missing program to `cmd.exe`, which reports exit code 1, and the `cli` test found that; the adapter now looks for the file itself.
- **Order in `assignAndroidDevice` for a USB phone.** Everything that can refuse comes first and changes nothing: the serial, usbipd-win, the WSL network, the one connected phone with that serial. Then the tools are prepared. Then the phone is bound, the usbipd-win rule is narrowed and the effective rules read back, and only then is the assignment saved and the ADB rule created. A failure before saving unbinds a bind this run made, and says so, or says in capitals that the phone is still bound and how to remove it. An earlier assignment is never touched until the new phone is bound and confirmed. A failure after saving says that the assignment and bind are saved and a rerun finishes. A different phone also unbinds the phone it replaced.
- **Narrowing.** `Set-NetFirewallRule -DisplayName usbipd -InterfaceAlias <WSL adapter> -LocalAddress <its address>`, then the effective rules in every store, including group policy, are read back. Any enabled inbound Allow rule that can admit TCP 3240 to `usbipd.exe` (Any or a matching port, range or protocol, program Any or `usbipd.exe`, no package) must be limited to exactly the WSL adapter and its address, or setup fails closed and names the rules. An unreadable store and a missing rule are also failures. Mirrored WSL networking has no WSL adapter and is refused with the reason.
- **Repair and a different USB product.** Binds and rebinds go by serial, not VID:PID. A rerun binds the connected device, removes persisted binds of the same serial under another instance ID, and keeps the saved assignment and every key, because the saved identity is the serial alone. Matching is case-insensitive, as for Windows instance IDs.
- **Clearing.** `--clear` removes the bind by GUID (the phone may be unplugged), and removes the keys even when that fails, naming the phone and the `usbipd unbind` command. With `usbipd-win` uninstalled there is nothing bound (its uninstaller runs `unbind --all`), so it is not an error. An unreadable assignment is warned about, since its phone cannot be identified. An emulator assignment never asks usbipd anything.
- **Interactive choice.** Candidates are numbered, with description, VID:PID, serial and bus ID; devices that cannot be offered are listed with the reason; the answer must be one of the numbers. Without a terminal and without `--serial`, it lists and refuses. Control characters from device-supplied text are replaced before printing.
- **Not touched, as asked.** `src/android/adbOptIn.ts` still refuses a USB assignment at hosting start; attach, detach, the Linux-side check and the rule check at hosting start remain tickets 19, 20 and 22.

### Interface left for tickets 19 and 20

All from `src/android/usbipd.ts`.

- `createUsbipd(run: UsbipdRun)` returns `{ requireInstalled(), readState(), locate(serial), listCandidates(), bind(serial), unbind(serial) }`. For ticket 19: `locate(serial)` is the "find the one Windows device with the assigned serial" step and returns its `busId`, `persistedGuid` (bound), `attached` and `instanceId`, refusing a missing, duplicated or unsafe serial. Attach and detach by bus ID are not implemented. Pass the bus ID that `locate` returns to `usbipd attach --wsl --busid`; never `--auto-attach`. A device that is not bound has `persistedGuid` null, which is the "rerun `android-setup`" case.
- For ticket 20: `readState()` and `locate()` are the Windows USB visibility check and need no elevation per the source (not yet seen with a phone). `UsbipdMissingError` and `UsbipdError` separate "usbipd-win absent" (inconclusive) from an observed problem.
- `findWslNetwork(interfaces)`, `checkUsbipExposure(exec, wsl)` and `narrowUsbipFirewall(exec, wsl)` are the rule check ticket 19 runs at hosting start for a USB assignment (`state` is `narrow`, `too wide`, `no rule` or `unknown`; only `narrow` may start), and `findHostAdbProcesses(exec)` names a likely holder.
- `isUsbSerial`, `requireSerial` and `printable` for any text that comes from a device. Fakes, with their CAPTURED and FROM SOURCE labels, are in `tests/unit/android/fakeUsbipd.ts`.

### Fixtures

| Fixture | Origin |
| --- | --- |
| `tests/fixtures/usbipd-win/captured-v5.3.0-firewall-rule.json` | **Captured** from a real usbipd-win 5.3.0 install (the installer's rule). |
| `tests/fixtures/usbipd-win/captured-v5.3.0-cli-outputs.json` | **Captured**: `--version`, empty `state`, `list`, and the errors and exit codes of `bind`, `unbind` and `attach` with no device. |
| `tests/fixtures/usbipd-win/captured-v5.3.0-activestore-rules.json` | **Captured**: the real enabled inbound Allow rules of a Windows 11 guest before and after the adapter's narrowing. |
| `usbipd state` JSON with devices, bind and unbind success output, the bind warnings, the "access denied" text | **Written from source** (`Device.cs`, `CommandHandlersCli.cs`, `ConsoleTools.cs`, `ExitCode.cs`, v5.3.0). No phone produced any of it. |

### Still needs a physical phone (for ticket 22)

1. A real phone's Windows instance ID is `USB\VID_xxxx&PID_xxxx\<serial>` with a serial the adapter accepts, and the serial's case matches what the Linux side reads (ticket 19 compares). Whether a phone in MTP, file-transfer or ADB mode shows the same serial, and which of its USB product identities appears as the connected device.
2. `usbipd state` shape with a real device, including `BusId`, `PersistedGuid` after `bind`, and `ClientIPAddress` after `attach`, and that `state` and `attach` need no elevation.
3. `bind --busid` on a real phone succeeds, and the state then shows it bound with the same instance ID. Whether enabling USB debugging after a bind leaves a stale record that the rerun then removes.
4. What actually happens when another Windows program (a host `adb.exe` server, Android Studio) holds the phone: whether `bind` is silent as the source implies, and what `attach` then says. The "held by another program" messages come from the source and the adapter's warnings, not from observation.
5. Whether the narrowed rule (interface `vEthernet (WSL (Hyper-V firewall))` and the host's address on it) still lets `usbipd attach --wsl` reach port 3240. This host's WSL network does exist and the adapter alias and address are what the narrowing uses, but nothing has attached through it. Also whether a WSL restart or Docker Desktop restart changes the address, which would make the narrowed rule stale until `android-setup` is rerun.
6. That a guest on the Internal switch cannot reach TCP 3240 (not tried: the narrowed rule was only checked by reading it back).
7. That an upgrade or reinstall of usbipd-win restores the wide rule, as the spec assumes, and that the hosting-start check then refuses.
8. Mirrored and virtioproxy WSL networking (not supported here) and a host with several `vEthernet (WSL...)` adapters.
9. Message wording for a USB filter driver warning on a real host that has one.

### Verification

After the last code edit, run in sequence: `pnpm format:check`, `pnpm lint` and `pnpm typecheck` clean; `pnpm test:unit` 154 files, 1805 tests passed (1736 at the start); `pnpm build`; `pnpm test:cli` 87 passed, 1 skipped (the optional `jq`-less case); `pnpm test:host-network` 8 passed; `pnpm test:proxy-stack` 88 passed. The guest tier was not run. An earlier `cli` run failed once on the missing-executable problem described under Design, found by the existing test of `--clear` with a saved USB assignment, and was fixed before the final run.

### Review fixes (2026-12-08)

`android-setup --clear` and replacing the assigned phone now detach a phone that an earlier `run-hosting` recorded as attached, on the same terms as stale cleanup (the record is kept if the detach fails, and a phone held by a live ADB container of another environment is left alone). `--clear` does this before the unbind and exits 1 if the detach failed. A rerun for the same phone leaves the record for the next hosting start. The attachment record lives beside the assignment directory, so `--clear` does not delete it unseen. `sameSerial` is used for the previous-phone comparison.
