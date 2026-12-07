# 09: Save and clear an assignment with `android-setup`

**What to build:** From an environment directory in an elevated terminal, an operator runs `susentorno android-setup` and gets a saved assignment for the selected isolation name, with its tunnel keys and firewall rule in place. `--clear` undoes it. This first slice supports only the test-only emulator assignment from the [spec](../spec.md). USB phones arrive in ticket 18.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

- [ ] `android-setup --emulator-endpoint <host:port>` saves an assignment for the environment and isolation name. The option is labelled "(test use only)" and rejects any endpoint that is not host loopback.
- [ ] The saved form distinguishes an emulator endpoint from a USB serial, so ticket 18 can add USB without changing its readers.
- [ ] The assignment includes an SSH host key and a forwarding key pair. It is stored outside every VM share and every directory mounted into the proxy stack, and the environment's ignore file keeps it out of source control.
- [ ] Rerunning for the same device keeps the keys and repairs the firewall rule. A different device replaces the assignment and every key.
- [ ] Setup creates one inbound rule for TCP `15022`, scoped to the Internal-switch interface, its host address, and the dedicated `node.exe` copy. `create-host-network` does not create this rule.
- [ ] `--clear` removes the assignment, its keys, and the rule. If the endpoint is still listening, it says so and tells the operator to keep the phone unplugged until it is down.
- [ ] Missing elevation, environment, or host network is reported by name with its fix, before anything changes.
- [ ] Without `--emulator-endpoint` or `--clear`, the command says that USB assignment is not available yet.
- [ ] `host-network` tests cover the real rule's scoping, no duplicates on rerun, and removal by `delete-host-network`. `cli` tests cover parsing, help, and refusals. `unit` tests cover saving, replacing, and clearing.
- [ ] An ADR records the ADB path as the spec's Documentation section describes. The network isolation and hosting lifecycle ADRs point to it, and the glossary defines **Assigned phone** and **ADB service**.
