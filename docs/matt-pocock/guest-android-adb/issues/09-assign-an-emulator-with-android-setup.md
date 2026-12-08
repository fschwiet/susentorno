# 09: Save and clear an assignment with `android-setup`

**What to build:** From an environment directory in an elevated terminal, an operator runs `susentorno android-setup` and gets a saved assignment for the selected isolation name, with its tunnel keys and firewall rule in place. `--clear` undoes it. This first slice supports only the test-only emulator assignment from the [spec](../spec.md). USB phones arrive in ticket 18.

**Blocked by:** None (can start immediately)

**Status:** ready-for-review

- [x] `android-setup --emulator-endpoint <host:port>` saves an assignment for the environment and isolation name. The option is labelled "(test use only)" and rejects any endpoint that is not host loopback.
- [x] The saved form distinguishes an emulator endpoint from a USB serial, so ticket 18 can add USB without changing its readers.
- [x] The assignment includes an SSH host key and a forwarding key pair. It is stored outside every VM share and every directory mounted into the proxy stack, and the environment's ignore file keeps it out of source control.
- [x] Rerunning for the same device keeps the keys and repairs the firewall rule. A different device replaces the assignment and every key.
- [x] Setup creates one inbound rule for TCP `15022`, scoped to the Internal-switch interface, its host address, and the dedicated `node.exe` copy. `create-host-network` does not create this rule.
- [x] `--clear` removes the assignment, its keys, and the rule. If the endpoint is still listening, it says so and tells the operator to keep the phone unplugged until it is down.
- [x] Missing elevation, environment, or host network is reported by name with its fix, before anything changes.
- [x] Without `--emulator-endpoint` or `--clear`, the command says that USB assignment is not available yet.
- [x] `host-network` tests cover the real rule's scoping, no duplicates on rerun, and removal by `delete-host-network`. `cli` tests cover parsing, help, and refusals. `unit` tests cover saving, replacing, and clearing.
- [x] An ADR records the ADB path as the spec's Documentation section describes. The network isolation and hosting lifecycle ADRs point to it, and the glossary defines **Assigned phone** and **ADB service**.

## Comments

- `--clear` needs elevation and an environment but not the host network, so an assignment can still be retired after `delete-host-network`. Assigning a device needs all three.
- The assignment is one file per isolation name under `.susentorno/android/`, holding the device and its keys together, so a replacement is atomic.
- `ssh2` is added here instead of in ticket 12, to generate the keys. About 1 in 256 of the ed25519 pairs it generates is malformed, so each pair is checked and regenerated if needed. Its optional native addons are not built.
- `pnpm test:unit` has one failure that predates this ticket: `setupGuestWindowsDocs.test.ts` rejects the `cmdkey /pass:` mention in ADR 0032.
