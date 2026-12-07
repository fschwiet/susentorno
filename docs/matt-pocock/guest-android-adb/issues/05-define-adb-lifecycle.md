# Define how ADB access is enabled and revoked

Type: grilling
Status: claimed
Blocked by: 04

## Question

Who owns the ADB server, tunnel, and device authorization, and how is access enabled, discovered, and revoked for one environment? Decide how setup replay, host and guest restarts, phone disconnect or replacement, and teardown affect the endpoint. Define the observable behavior when the feature is disabled or the selected device is unavailable or unauthorized.

## Comments

The operator agreed to these defaults in the first discussion round.

1. Have `run-hosting` supervise the host-side ADB service. Require explicit opt-in and offline-phone confirmation on each start, with the assignment and keys saved across restarts. [Hosting lifecycle ADR](../../../adr/0008-run-hosting-owns-hosting-lifecycle.md)
2. Open the guest loopback tunnel on demand. A guest launcher starts or reuses it and displays the explicit `adb.exe` endpoint. Guest setup installs or refreshes the launcher during replay. [Guest setup replay ADR](../../../adr/0031-guest-setup-recovers-by-replay.md)
3. Keep the proxy stack available when the assigned phone is unplugged or unauthorized, or when the ADB service fails. Report the ADB condition separately.

The second discussion round is awaiting operator input on these proposals.

4. Provide live host-side revocation that closes active tunnels, stops the ADB service, releases USB, and invalidates the guest forwarding credential. Stopping `run-hosting` ends the current session and keeps enrollment for the next explicit opt-in.
5. Retry on USB loss only while access is enabled and only after verifying the same assigned phone. A replacement requires a new assignment and explicit opt-in.
6. Use PowerShell Direct for guest provisioning after isolation and reconcile the guest setup on replay. The launcher reports tunnel failures. Host status distinguishes disabled, device missing, device unauthorized, and service failure. [Windows setup control ADR](../../../adr/0032-setup-guest-windows-over-powershell-direct-bridge.md)
