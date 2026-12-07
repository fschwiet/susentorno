# Choose how the guest reaches the ADB server

Type: grilling
Status: claimed
Blocked by: 03

## Question

How should native `adb.exe` reach the selected ADB server in the isolated phase? Compare guest-initiated SSH forwarding and a host-initiated tunnel where practical. Specify the reachable endpoint, which side authenticates, what the guest can open through the tunnel, and how the Windows client selects the server. Decide how the endpoint coexists with an existing guest-local server and whether tools that assume the default local ADB port can use it.

## Comments

- Guest-initiated SSH can present a loopback port to `adb.exe`. The guest verifies the host's pinned SSH key. The host checks a dedicated guest credential and allows forwarding only to the fixed ADB relay. Host-initiated SSH can create the same loopback port through a remote forward, but requires a guest SSH listener and per-guest authentication. A direct TCP relay would rely on the Internal switch and host firewall for authorization and would carry unencrypted ADB traffic on that switch. [OpenSSH forwarding](https://man.openbsd.org/ssh) and [server-side forwarding controls](https://man.openbsd.org/sshd_config#PermitOpen)
- Native `adb.exe` accepts an explicit server address and port with `-H` and `-P`. A separate endpoint lets tools select the assigned phone while a guest-local server continues to own port `5037`. For a loopback tunnel, acceptance should check what happens when the tunnel is down, since ADB may start a server when it interprets the selected endpoint as local. [ADB client options](https://android.googlesource.com/platform/packages/modules/adb/+/refs/heads/main/docs/user/adb.1.md) and [ADB server startup behavior](https://android.googlesource.com/platform/packages/modules/adb/+/refs/heads/main/client/adb_client.cpp)
