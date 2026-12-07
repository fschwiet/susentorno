# Define the ADB isolation boundary

Type: grilling
Status: resolved

## Question

What authority does enabling ADB grant to an untrusted guest, and how is that authority scoped to an environment, an isolation name, and a device? Decide what remains reachable if the ADB server can initiate outbound connections or the guest can run commands on a phone with Wi-Fi or cellular access. Cover another guest on the same Internal switch, a guest on another isolation name, and an additional device appearing on the server. State any deliberate exception to the existing network policy and the conditions under which it is acceptable.

Can the container's network access be bounded independently of the phone's connectivity? Compare preserving the network policy through both paths with an explicit opt-in for a dedicated test phone that the operator keeps offline. Decide what susentorno can enforce or verify and what remains the operator's responsibility. Consider the case where the phone is offline at setup and later regains connectivity while ADB is still available.

## Answer

- **Guest scope.** Enabling ADB for an environment grants access to every guest on the Internal switch selected by its isolation name. The host denies access from other isolation names and other host interfaces. An operator who wants to grant access to one guest gives it a dedicated isolation name and keeps it as the only guest on that switch. Today, isolation names are used to keep susentorno tests from interfering with installed environments. This access rule follows the existing [network isolation boundary](../../../adr/0003-transparent-interception-and-network-isolation-boundary.md).
- **Device scope.** The host exclusively assigns one selected USB phone to one environment. Only that phone is available through the ADB server. Plugging another phone into the host leaves it invisible to the guest. If the assigned phone disappears or its identity becomes ambiguous, access to a device stops until the host can establish that it is the assigned phone.
- **Container scope.** The host permits the dedicated ADB server container to reply over the approved guest connection and communicate over the assigned device transport. It denies all other outbound access, including to host services, peer containers, the LAN, and the internet. Guests may use native ADB commands within that boundary, including commands that disrupt their own ADB session. The host must contain or block any operation that would expose another reachable listener or expand access beyond the approved path. [Choose the ADB server and device transport](03-choose-adb-server-and-device-transport.md) and [Choose how the guest reaches the ADB server](04-choose-guest-adb-connection.md) will specify how to enforce these limits.
- **Phone connectivity.** The operator confirms at enable time that the dedicated test phone has no usable external network connection and keeps it offline while access is enabled. Android settings and ADB observations provide point-in-time information only. Susentorno's enforceable boundary covers the container and the approved guest connection. If the phone regains connectivity, the operator immediately revokes access or disconnects USB. Phone traffic falls outside the guest's network policy. [Egress through the host proxy](../../../adr/0001-egress-through-host-envoy-proxy.md)

## Comments

The user agreed with the proposed first-release direction. Make access opt-in for a dedicated test phone that the operator keeps offline. Susentorno enforces the ADB container's isolation separately. The remaining decision is to specify the enforced container boundary, which guests and USB devices are in scope, and what the host can verify about the phone's connectivity.
