# Choose how the guest reaches the ADB server

Type: grilling
Status: claimed
Blocked by: 03

## Question

How should native `adb.exe` reach the selected ADB server in the isolated phase? Compare guest-initiated SSH forwarding and a host-initiated tunnel where practical. Specify the reachable endpoint, which side authenticates, what the guest can open through the tunnel, and how the Windows client selects the server. Decide how the endpoint coexists with an existing guest-local server and whether tools that assume the default local ADB port can use it.
