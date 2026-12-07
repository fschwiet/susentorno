# Choose how the guest reaches the ADB server

Type: grilling
Status: resolved
Blocked by: 03

## Question

How should native `adb.exe` reach the selected ADB server in the isolated phase? Compare guest-initiated SSH forwarding and a host-initiated tunnel where practical. Specify the reachable endpoint, which side authenticates, what the guest can open through the tunnel, and how the Windows client selects the server. Decide how the endpoint coexists with an existing guest-local server and whether tools that assume the default local ADB port can use it.

## Answer

- **Connection.** The Windows guest initiates SSH to a dedicated listener on the host address of the selected Internal switch. The host firewall scopes this listener to that interface, destination address, and port. Guests on other isolation names and clients on other host interfaces are denied. The guest verifies the host's pinned SSH key. The host authenticates a dedicated forwarding credential scoped to the isolation name. [Define the ADB isolation boundary](02-define-adb-isolation-boundary.md) and [the network isolation ADR](../../../adr/0003-transparent-interception-and-network-isolation-boundary.md)
- **Forwarding.** The host allows guest-initiated TCP channels only to the fixed host-controlled relay for the environment's private ADB server socket. The SSH service denies shell, command execution, and subsystem sessions, along with reverse, Unix socket, agent, X11, and tunnel-device forwarding. The relay offers no guest-selectable destination and fails closed if the assigned ADB server is unavailable. [OpenSSH forwarding controls](https://man.openbsd.org/sshd_config) and [Choose the ADB server and device transport](03-choose-adb-server-and-device-transport.md)
- **Client selection.** The SSH client listens on guest loopback at a dedicated port other than `5037`. The guest uses the pinned native client with an explicit endpoint, for example `adb.exe -H 127.0.0.1 -P <port> devices`. With default settings, plain `adb.exe` continues to use the guest-local endpoint. Tools that require `localhost:5037` are outside the first-release contract for the assigned phone. If the chosen port is busy, starting the tunnel reports the conflict. If the tunnel is down, the documented command must fail without starting a local server or falling back to port `5037`. [ADB client options](https://android.googlesource.com/platform/packages/modules/adb/+/refs/heads/main/docs/user/adb.1.md) and [Define emulator-backed acceptance from a development guest](06-define-emulator-acceptance.md)
- **Lifecycle.** Credential provisioning, endpoint discovery, and revocation are covered by [Define how ADB access is enabled and revoked](05-define-adb-lifecycle.md).

## Comments

- Guest-initiated SSH can present a loopback port to `adb.exe`. The guest verifies the host's pinned SSH key. The host checks a dedicated guest credential and allows forwarding only to the fixed ADB relay. Host-initiated SSH can create the same loopback port through a remote forward, but requires a guest SSH listener and per-guest authentication. A direct TCP relay would rely on the Internal switch and host firewall for authorization and would carry unencrypted ADB traffic on that switch. [OpenSSH forwarding](https://man.openbsd.org/ssh) and [server-side forwarding controls](https://man.openbsd.org/sshd_config#PermitOpen)
- Native `adb.exe` accepts an explicit server address and port with `-H` and `-P`. A separate endpoint lets tools select the assigned phone while a guest-local server continues to own port `5037`. For a loopback tunnel, acceptance should check what happens when the tunnel is down, since ADB may start a server when it interprets the selected endpoint as local. [ADB client options](https://android.googlesource.com/platform/packages/modules/adb/+/refs/heads/main/docs/user/adb.1.md) and [ADB server startup behavior](https://android.googlesource.com/platform/packages/modules/adb/+/refs/heads/main/client/adb_client.cpp)
- The user agreed to guest-initiated SSH with access limited to the fixed ADB relay and explicit server selection through `adb.exe -H` and `-P`.
