# Define how ADB access is enabled and revoked

Type: grilling
Status: resolved
Blocked by: 04

## Question

Who owns the ADB server, tunnel, and device authorization, and how is access enabled, discovered, and revoked for one environment? Decide how setup replay, host and guest restarts, phone disconnect or replacement, and teardown affect the endpoint. Define the observable behavior when the feature is disabled or the selected device is unavailable or unauthorized.

## Answer

- **Host ownership and activation.** `run-hosting` supervises the ADB container, fixed relay, and SSH listener for the environment and its isolation name. Each start defaults to ADB disabled. The operator explicitly opts in and confirms the assigned phone is offline for that run. The assignment and keys persist across ordinary stops and host restarts. The host retains the device authorization private key, and the operator approves it on the phone. [Hosting lifecycle ADR](../../../adr/0008-run-hosting-owns-hosting-lifecycle.md) and [Choose the ADB server and device transport](03-choose-adb-server-and-device-transport.md)
- **Guest provisioning.** Windows guest setup provisions the forwarding credential, pinned host key, and endpoint after isolation through PowerShell Direct. A separate command applies the same provisioning to an existing isolated Windows guest without a full replay. Replay refreshes the setup for the selected environment and removes stale ADB settings and credentials when the guest is no longer enrolled. [Guest setup replay ADR](../../../adr/0031-guest-setup-recovers-by-replay.md) and [Windows setup control ADR](../../../adr/0032-setup-guest-windows-over-powershell-direct-bridge.md)
- **Guest use.** The guest launcher starts or reuses the tunnel on demand and displays the explicit `adb.exe -H 127.0.0.1 -P <port>` endpoint. After a guest restart, the user invokes the launcher again. If the tunnel or relay is unavailable, the command fails without starting or falling back to a local ADB server. [Choose how the guest reaches the ADB server](04-choose-guest-adb-connection.md)
- **Disconnect and recovery.** Unplugging the phone immediately cuts device access while ordinary hosting continues. During the same enabled run, the host retries only after verifying the same assigned phone and resolving its current USB device node. The operator unlocks the phone or approves the key again if Android prompts. A replacement phone requires a new assignment and a fresh opt-in on a new hosting run. [Define the ADB isolation boundary](02-define-adb-isolation-boundary.md) and [Choose the ADB server and device transport](03-choose-adb-server-and-device-transport.md)
- **Shutdown and removal.** To end access for the run, stop `run-hosting`. Stopping hosting closes active forwards and the listener, stops the dedicated container, and releases the USB attachment. Any subsequent start requires fresh opt-in. For permanent removal, stop hosting and remove the assignment and associated authorization material. Deleting the environment's host network closes its guest-facing path. The operator workflow will specify cleanup and how to retire the phone's trust in the ADB key. [Define the host and guest ADB setup and recovery workflow](08-define-adb-setup-and-recovery.md)
- **Status.** The disabled state has no guest-facing ADB listener. During an enabled run, host diagnostics distinguish a missing or unverified phone, an unauthorized phone, and an ADB service failure. The guest launcher reports connection and local port errors. When the server is reachable and phone approval is pending, the guest can see the assigned phone's native ADB `unauthorized` state. An ADB failure leaves the proxy stack available.

## Comments

The operator agreed to these defaults in the first discussion round.

1. Have `run-hosting` supervise the host-side ADB service. Require explicit opt-in and offline-phone confirmation on each start, with the assignment and keys saved across restarts. [Hosting lifecycle ADR](../../../adr/0008-run-hosting-owns-hosting-lifecycle.md)
2. Open the guest loopback tunnel on demand. A guest launcher starts or reuses it and displays the explicit `adb.exe` endpoint. Guest setup installs or refreshes the launcher during replay. [Guest setup replay ADR](../../../adr/0031-guest-setup-recovers-by-replay.md)
3. Keep the proxy stack available when the assigned phone is unplugged or unauthorized, or when the ADB service fails. Report the ADB condition separately.

In the second round, the operator chose unplugging the phone or stopping hosting to cut access. They agreed to automatic recovery for the same verified phone and asked for both integrated guest setup and a separate command for existing guests.
