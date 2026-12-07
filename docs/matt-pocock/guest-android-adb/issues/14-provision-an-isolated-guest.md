# 14: Provision an isolated guest and launch the tunnel

**What to build:** With an ADB-enabled run up, an operator runs `susentorno android-setup-guest` against an already isolated Windows guest. Inside the guest, the user runs the launcher and gets a complete `adb.exe` command that works against the assigned device.

**Blocked by:** 12 (Serve the assigned device from `run-hosting --android`)

**Status:** ready-for-agent

- [ ] The command takes `--vm-name`, `--guest-username`, and `--isolation-name`, and prompts for the guest password. There is no password option.
- [ ] Before the password prompt, it checks elevation, the environment, the assignment, the live endpoint, and that the VM is running with one adapter on the selected Internal switch. It never moves, stops, or starts the VM.
- [ ] Provisioning is one module that acts only through the existing PowerShell Direct executor, so ticket 17 can reuse it. It can also remove everything it installed.
- [ ] It installs the pinned client files, launcher, forwarding key, pinned SSH host key, and endpoint settings in a susentorno-owned folder of the guest user account. The private key's permissions are limited to that account.
- [ ] Client files are sent in chunks and checked by SHA-256 in the guest. Matching files are skipped on a rerun.
- [ ] A guest without the Windows OpenSSH client fails with its fix.
- [ ] Provisioning succeeds while the device is missing or unapproved.
- [ ] The launcher opens or reuses a background tunnel on `127.0.0.1:15037`, ignores the user's SSH configuration, requires the pinned host key, and never prompts. It works under the guest's default execution policy.
- [ ] It prints the full path of the provisioned `adb.exe` with `-H 127.0.0.1 -P 15037`, and does not change PATH.
- [ ] An unreachable endpoint and an occupied port produce the launcher messages in the spec's table.
- [ ] The private forwarding key never appears in process arguments, output, errors, or the VM share.
- [ ] `unit` tests use the existing fake executor for install, skip, removal, hash mismatch, missing OpenSSH client, and wrong switch. `cli` tests cover parsing and refusals.
- [ ] The ticket records a manual run in a disposable Windows guest that lists the emulator through the printed command. If that can't be done here, say so and leave it to ticket 15.
