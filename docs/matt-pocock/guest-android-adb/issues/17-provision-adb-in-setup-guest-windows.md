# 17: Provision ADB as part of `setup-guest-windows`

**What to build:** An operator whose environment has an assignment gets a guest that is ready for ADB from one `setup-guest-windows` run. Replaying for an environment without an assignment removes any ADB access left in the guest.

**Blocked by:** 14 (Provision an isolated guest and launch the tunnel)

**Status:** ready-for-agent

- [ ] A new phase after the post-isolation steps uses the provisioning module from ticket 14.
- [ ] With an assignment for the selected isolation name, the phase provisions the guest. It does not require ADB to be enabled in the current run, and says how to enable it if it is off.
- [ ] Without an assignment, the phase removes earlier ADB files and credentials, closes a running tunnel, and succeeds quietly when there is nothing to remove.
- [ ] A failure is classified, names the phase in the residual-state footer, and is recovered by replay like every other phase.
- [ ] Ctrl+C during the phase follows the command's existing cancellation behavior.
- [ ] `unit` tests extend the existing setup-flow fakes for provisioning, removal, failure, and cancellation.
- [ ] The `windowsE2e` role asserts that a guest set up without an assignment has no ADB files.
- [ ] The guest setup docs list the new phase and the state a failure there leaves.
