# 17: Provision ADB as part of `setup-guest-windows`

**What to build:** An operator whose environment has an assignment gets a guest that is ready for ADB from one `setup-guest-windows` run. Replaying for an environment without an assignment removes any ADB access left in the guest.

**Blocked by:** 14 (Provision an isolated guest and launch the tunnel)

**Status:** ready-for-review

- [x] A new phase after the post-isolation steps uses the provisioning module from ticket 14.
- [x] With an assignment for the selected isolation name, the phase provisions the guest. It does not require ADB to be enabled in the current run, and says how to enable it if it is off.
- [x] Without an assignment, the phase removes earlier ADB files and credentials, closes a running tunnel, and succeeds quietly when there is nothing to remove.
- [x] A failure is classified, names the phase in the residual-state footer, and is recovered by replay like every other phase.
- [x] Ctrl+C during the phase follows the command's existing cancellation behavior.
- [x] `unit` tests extend the existing setup-flow fakes for provisioning, removal, failure, and cancellation.
- [x] The `windowsE2e` role asserts that a guest set up without an assignment has no ADB files.
- [x] The guest setup docs list the new phase and the state a failure there leaves.

## Comments

New phase G14 "ADB access" (completion is now G15) in `setup-guest-windows`. H2 reads the assignment and loads the pinned client before any guest password prompt, so a damaged assignment (`adb-assignment`, names `android-setup --clear`) or a missing client (`adb-client`) fails early and is never treated as no assignment. G14 probes the service, provisions with `provisionGuestAdb` from the Internal-switch address, and prints how to enable `run-hosting --android` if it is off; without an assignment it calls `removeGuestAdb` and prints only when something was removed. A guest problem is `adb-guest`; guest transport and cancellation use the existing classification. Ctrl+C passes the run signal and ends as a G14 cancellation. The G14 collaborators are injected (`WindowsSetupAdb`), wired to the real android modules in the command.

Verified: format, lint, typecheck, unit, build, cli, `windowsE2e` (asserts G14 ran and no `susentorno-adb` folder) and `phases` all passed.
