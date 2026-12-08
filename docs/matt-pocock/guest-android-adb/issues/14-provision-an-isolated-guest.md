# 14: Provision an isolated guest and launch the tunnel

**What to build:** With an ADB-enabled run up, an operator runs `susentorno android-setup-guest` against an already isolated Windows guest. Inside the guest, the user runs the launcher and gets a complete `adb.exe` command that works against the assigned device.

**Blocked by:** 12 (Serve the assigned device from `run-hosting --android`)

**Status:** ready-for-review

- [x] The command takes `--vm-name`, `--guest-username`, and `--isolation-name`, and prompts for the guest password. There is no password option.
- [x] Before the password prompt, it checks elevation, the environment, the assignment, the live endpoint, and that the VM is running with one adapter on the selected Internal switch. It never moves, stops, or starts the VM.
- [x] Provisioning is one module that acts only through the existing PowerShell Direct executor, so ticket 17 can reuse it. It can also remove everything it installed.
- [x] It installs the pinned client files, launcher, forwarding key, pinned SSH host key, and endpoint settings in a susentorno-owned folder of the guest user account. The private key's permissions are limited to that account.
- [x] Client files are sent in chunks and checked by SHA-256 in the guest. Matching files are skipped on a rerun.
- [x] A guest without the Windows OpenSSH client fails with its fix.
- [x] Provisioning succeeds while the device is missing or unapproved.
- [x] The launcher opens or reuses a background tunnel on `127.0.0.1:15037`, ignores the user's SSH configuration, requires the pinned host key, and never prompts. It works under the guest's default execution policy.
- [x] It prints the full path of the provisioned `adb.exe` with `-H 127.0.0.1 -P 15037`, and does not change PATH.
- [x] An unreachable endpoint and an occupied port produce the launcher messages in the spec's table.
- [x] The private forwarding key never appears in process arguments, output, errors, or the VM share.
- [x] `unit` tests use the existing fake executor for install, skip, removal, hash mismatch, missing OpenSSH client, and wrong switch. `cli` tests cover parsing and refusals.
- [x] The ticket records a manual run in a disposable Windows guest that lists the emulator through the printed command. If that can't be done here, say so and leave it to ticket 15.

## Comments

### Manual run in a disposable Windows guest

Run on 2026-12-07 with Windows 10.0.26300 and the `Pixel_6` virtual device (API 35), cold booted with `-read-only -no-snapshot -no-window -accel on`. It was put in airplane mode once booted, so it was not offline while booting. The guest was a disposable VM from the guest tier's golden Windows image, started on the `test` Internal switch. The environment was a throwaway one, with the test policy lists and the packaged commands.

With hosting down, `android-setup-guest` refused and named `run-hosting --android --isolation-name test`. With hosting up and the emulator not started, it provisioned the guest. The first run took 118 seconds and the rerun, which sent no client file, 22 seconds.

In the guest, whose effective execution policy was `Restricted`, the launcher opened the tunnel and said that the host was not serving a device. After the emulator started, the same tunnel was reused:

```text
> connect.cmd
C:\Users\Administrator\AppData\Local\susentorno-adb\platform-tools\adb.exe -H 127.0.0.1 -P 15037

> <that command> devices
List of devices attached
emulator-5554   device

> <that command> shell echo hello-from-guest
hello-from-guest
```

- The key file's only permission was for the guest user account. PATH was unchanged, and the guest had no ADB server.
- With the tunnel stopped, the printed command failed with exit code 1 and started no server.
- With another process on the port: `port 15037 on 127.0.0.1 is in use by another process (powershell, process ID 5800). Free the port, then rerun the launcher.`
- With hosting killed, the tunnel ended by itself. The launcher then took 13 seconds to report `cannot reach the ADB service at 192.168.190.1:15022 (...)`, with what to check on the host.
- Removal, called from a temporary script, left no folder and no `ssh.exe`. A second removal reported nothing to remove.
- The guest commands ran over PowerShell Direct, not at the guest's desktop. The password was piped to the prompt.
- Error wording was tidied after this run. The `cli` tests repeat the launcher and guest scripts on the host.

### Keeping the key out of the guest's event log

A first version put the key in the script it sent. Windows PowerShell recorded that script whole in its operational log, with no logging policy set. The key is now encrypted to a one-time RSA key that the guest makes, so no script contains it. In the manual run the guest's log held the provisioning scripts but not the key. Neither did the VM shares or the output of hosting and provisioning.

### Choices the spec left open

- Everything is in `%LOCALAPPDATA%\susentorno-adb`. The launcher is `connect.cmd`, which runs `connect.ps1` with the execution policy bypassed for that process only. A policy set by Group Policy would still apply.
- The launcher's standard output is the command and nothing else. Messages go to standard error. If the path contains a space it is quoted, and a message says that PowerShell needs `&` in front.
- The live endpoint check connects with the assignment's keys, so it also refuses another environment's service, or one started before the assignment changed.
- A tunnel that accepts a connection but carries nothing for 10 seconds is replaced.

### For later tickets

- Ticket 17: `provisionGuestAdb` and `removeGuestAdb` (`src/android/guestAdb.ts`) take the existing executor and an abort signal. They throw `GuestAdbError` for a problem in the guest, and let `WindowsGuestError` through. `loadAdbClientFiles` (`src/android/adbClient.ts`) reads the client from the cache and throws `AdbToolsError`. `probeAdbService` (`src/android/adbEndpoint.ts`) can tell whether ADB is enabled.
- Ticket 15: the emulator and one guest fit in 16 GB of memory, with 5.6 GB free while both ran. The emulator again started a host ADB server after booting, which had to be stopped.
- Ticket 15: the launcher can be run from a captured PowerShell Direct invocation. The tunnel does not hold its output open, and outlives the invocation.
