# Guests reach an assigned phone through a dedicated SSH listener, outside the proxy stack

An isolated Windows guest can use `adb.exe` against one **assigned phone** plugged into the host. The ADB server runs in a dedicated host container with no network. The guest reaches it by SSH to a listener in the `run-hosting` process on the Internal-switch host address, port `15022`. The listener authenticates a forwarding key scoped to the isolation name and carries TCP channels to one fixed relay and nowhere else. The listener exists only during a `run-hosting` run that opts in.

This adds one guest-facing port to the boundary in [[transparent-interception-and-network-isolation-boundary]]. `android-setup` creates its firewall rule, scoped to the Internal-switch interface, its host address, the port, and the dedicated `node.exe` copy. `create-host-network` does not create the rule, so a host network that never uses ADB never opens the port. `delete-host-network` removes it with every other rule on the interface.

The phone's own network is outside **network policy**. A guest can run commands on the phone, so a phone with Wi-Fi or cellular access is a route around the proxy stack that susentorno can neither enforce against nor monitor. The operator confirms the phone is offline at each opt-in, keeps it offline, and unplugs it if it reconnects.

## Considered Options

- **Publish ADB through the proxy stack, as [[host-run-mcp-servers]] are.** Rejected. ADB's protocol is neither HTTP nor TLS, so Envoy has no hostname to route on. An ADB server also accepts unauthenticated clients and can be told to open connections of its own, so it needs a guest credential and a container with no network, neither of which the proxy stack provides.
- **A plain TCP relay on the Internal switch.** Rejected because it would carry unauthenticated, unencrypted ADB on a switch that does not isolate its guests from one another.
- **Windows `sshd`.** Rejected because it is a separately supervised process with shell and file-transfer features to disable. A listener inside `run-hosting` never implements them and cannot outlive hosting.

## Consequences

- Every guest on the selected Internal switch that holds the forwarding key can use the phone. Limiting access to one guest means giving it its own isolation name.
- A configuration error, such as a missing assignment or firewall rule, stops an opted-in `run-hosting` from starting. After startup, no ADB fault ends hosting or interrupts the proxy stack. This is a deliberate exception to the failure rule in [[run-hosting-owns-hosting-lifecycle]]: a phone is expected to be unplugged, and unplugging it is the operator's instant off switch.
- The listener parses bytes from an untrusted guest in the hosting process, so every error it can raise must be handled inside the ADB service.
- The assignment and its private keys live in `.susentorno/android`, outside every VM share and every directory the proxy stack mounts. The environment's default-deny ignore file keeps them out of source control. Beside them is a record of the phone's serial while it is attached, so a run that is killed mid-attachment can be cleaned up; it never holds a bus ID or node.
- The guest receives the forwarding key over PowerShell Direct, encrypted to a one-time key it generates. Windows PowerShell can record a whole script in the guest's event log, so a key written into the script would outlive its removal.
