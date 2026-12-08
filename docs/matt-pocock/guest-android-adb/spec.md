# Spec: USB Android device access for an isolated Windows guest

Status: ready-for-agent

Source: [wayfinder map](map.md) and its resolved tickets `issues/01`–`issues/08`. Where this spec summarizes a ticket, the ticket's Answer is authoritative. Decisions marked **(new)** were not made in a ticket. They fill gaps found while checking the tickets against the codebase.

## Problem Statement

A susentorno user develops Android software with coding agents inside an isolated Windows guest. The phone they test on is plugged into the host by USB. The guest cannot see it: Hyper-V gives the guest no USB access, and the guest's only network path is the proxy stack on the Internal switch. The agent can build an APK but cannot install it, read its logs, or run a shell command on the device.

The obvious workarounds break the isolation the user chose susentorno for. An ADB server listening on the host accepts unauthenticated clients, exposes every attached device, and can be told to open network connections of its own. Attaching the guest to a normal network removes the boundary entirely.

## Solution

The user assigns one USB phone to an environment, then opts in each time they start `run-hosting`. While that run is up, guests on the selected Internal switch can use native `adb.exe` against that phone and no other. They can discover it, run shell commands, read logcat, install APKs, and push and pull files.

The ADB server runs on the host in a dedicated container with no network. The guest reaches it through an SSH tunnel that can only carry traffic to that server. A launcher in the guest opens the tunnel and prints the exact command to use.

From the user's side:

1. Enable USB debugging on the phone, take the phone offline, and plug it in.
2. In the environment directory, run `susentorno android-setup` from an elevated terminal and pick the phone.
3. Start `susentorno run-hosting --android`, confirm the phone is offline, and approve the ADB key on the phone.
4. Provision the guest, either as part of `setup-guest-windows` or with `susentorno android-setup-guest` for a guest that is already isolated.
5. In the guest, run the launcher and use the `adb.exe -H 127.0.0.1 -P <port>` command it prints.

Unplugging the phone cuts device access immediately. Stopping `run-hosting` closes everything. The next start has ADB off unless the user opts in again.

## User Stories

### Assigning a phone

1. As a susentorno user, I want one elevated host command that lists USB candidates and makes me choose one, so that a phone is never shared by accident.
2. As a susentorno user, I want to name the phone by serial with a flag, so that I can script the assignment.
3. As a susentorno user, I want setup to refuse a device whose USB serial is missing or ambiguous, so that the assignment always identifies one phone.
4. As a susentorno user, I want setup to do the administrative USB/IP bind, so that `run-hosting` never needs elevation for it.
5. As a security-conscious user, I want setup to restrict the USB/IP service to the WSL attachment path, so that guests and my LAN cannot reach it.
6. As a susentorno user, I want setup to download and verify the pinned Platform-Tools on the host, so that neither the container nor the isolated guest has to fetch anything.
7. As a susentorno user, I want each missing prerequisite (elevation, environment, host network, `usbipd-win`, Docker) reported by name with its fix, so that I can correct it without reading source.
8. As a susentorno user, I want rerunning setup for the same phone to repair the bind and firewall rules and keep the existing keys, so that I don't have to approve the phone or provision guests again.
9. As a susentorno user, I want assigning a different phone to replace the assignment and generate new keys, so that the old phone's authority does not carry over.

### Enabling access for a run

10. As a security-conscious user, I want every `run-hosting` start to have ADB off by default, including after a host restart, so that access never persists unnoticed.
11. As a susentorno user, I want to opt in with a flag and confirm the phone is offline for this run, so that the phone's own network path is a deliberate decision each time.
12. As a susentorno user, I want a flag that supplies the offline confirmation, so that I can start hosting from a script.
13. As a susentorno user, I want opting in without a saved assignment to fail at startup and name the setup command, so that I don't run believing ADB is available.
14. As a susentorno user, I want the assignment and keys kept across ordinary stops, so that I set up a phone once.
15. As a susentorno user, I want to approve a dedicated ADB key on the phone, so that this access is separate from my own computer's.
16. As a susentorno user, I want hosting to report when the phone is attached, awaiting approval, and ready, so that I know what to do next.

### Provisioning a guest

17. As a susentorno user, I want `setup-guest-windows` to provision ADB when the environment has an assigned phone, so that a new guest is ready in one command.
18. As a susentorno user, I want a separate command for a guest that is already isolated, so that I can add ADB without a full replay.
19. As a susentorno user, I want the separate command to check that the VM is running with its single adapter on the selected Internal switch before changing anything, so that the wrong VM is never provisioned.
20. As a susentorno user, I want the separate command to leave the VM's adapter and power state alone, so that the guest never returns to the Default Switch just to gain ADB.
21. As a susentorno user, I want provisioning to succeed while the phone is unplugged or unapproved, so that the phone does not have to be ready first.
22. As a susentorno user, I want a replay for an environment with no assignment to remove old ADB settings and credentials from the guest, so that retired access leaves nothing behind.
23. As a security-conscious user, I want the forwarding credential kept out of process arguments, logs, and the VM share, so that provisioning does not leak it.

### Using the phone from the guest

24. As a guest user, I want a launcher that opens or reuses the tunnel and prints a complete command, so that I don't have to know how the tunnel works.
25. As a guest user, I want `adb devices` to show exactly the assigned phone, so that commands never go to another device.
26. As a guest user, I want `adb shell` and `adb logcat` to work, so that my agent can run and debug on the device.
27. As a guest user, I want to install an APK that exists only in the guest, so that I can test what I just built.
28. As a guest user, I want `adb push` and `adb pull` to preserve bytes exactly, so that I can trust transferred files.
29. As a guest user, I want my own ADB server on port `5037` left untouched, so that a guest-local emulator keeps working.
30. As a guest user, I want the printed command to use the provisioned `adb.exe` by full path, so that another ADB version on my PATH cannot disrupt the server.
31. As a guest user, I want a command run while the tunnel is down to fail without starting a local server, so that I never talk to the wrong one.
32. As a guest user, I want the launcher to name the port and report a conflict when another process holds it, so that I can free it.
33. As a guest user, I want to rerun the launcher after a guest restart and continue, so that no host action is needed.

### Isolation

34. As a security-conscious user, I want access limited to guests on the selected isolation name's Internal switch, so that other guests and my LAN have no path to the phone.
35. As a security-conscious user, I want to grant access to one guest by giving it its own isolation name, so that the existing boundary is the only rule I need to understand.
36. As a security-conscious user, I want the tunnel credential to allow only the fixed ADB destination, so that it gives no shell, file access, or route into the host.
37. As a security-conscious user, I want the ADB server in a container with no network, no added privileges, and one device node, so that a compromised server reaches nothing else.
38. As a security-conscious user, I want another phone plugged into the host to stay invisible to the guest, so that my personal phone is never exposed.
39. As a security-conscious user, I want the private ADB key to stay on the host, so that a guest cannot reuse the phone's trust elsewhere.
40. As a security-conscious user, I want malformed or hostile traffic on the SSH listener to be unable to stop hosting, so that an untrusted guest cannot take down the proxy stack through this feature.

### Failure and recovery

41. As a susentorno user, I want unplugging the phone to cut access while the proxy stack keeps serving, so that I have an instant off switch that costs nothing else.
42. As a susentorno user, I want access restored in the same run when I replug the same phone, so that a loose cable does not force a restart.
43. As a security-conscious user, I want the phone's identity checked again before every reattachment is granted, so that a different phone in the same port never gets through.
44. As a susentorno user, I want hosting to distinguish a missing phone, an unverified phone, an unapproved phone, and a failed service, so that each message points at one fix.
45. As a susentorno user, I want a failed ADB service retried a bounded number of times and then reported as stopped, so that a permanent fault does not loop forever.
46. As a susentorno user, I want an established session to survive ordinary screen lock, so that long agent runs are not interrupted.
47. As a susentorno user, I want leftovers from a killed `run-hosting` cleaned up at the next start, so that the phone is not stuck attached to a dead run.

### Retirement

48. As a susentorno user, I want one command that clears the assignment and its host-side keys, so that I can retire a phone.
49. As a susentorno user, I want that command to tell me if the old endpoint is still up and to keep the phone unplugged until it is down, so that a lingering run cannot reattach it.
50. As a susentorno user, I want the docs to explain that revoking USB debugging authorizations on the phone also removes trust for other computers, so that I can decide whether to do it.

### Acceptance and maintenance

51. As a maintainer developing inside a susentorno guest, I want the whole guest-facing path tested with an Android Emulator, so that I can work on this feature without USB.
52. As a maintainer, I want ordinary guest-tier runs to need no emulator, so that the default pipeline keeps its prerequisites.
53. As a maintainer, I want an emulator that fails to start reported as an unmet prerequisite with its logs, so that I don't debug the product for a fixture fault.
54. As a susentorno user on a physical host, I want `susentorno android-check` to report each link in the USB chain, so that I can see where it breaks.
55. As a susentorno user, I want `android-check` to separate an observed mismatch from something it could not observe, so that I don't read "unknown" as "broken".
56. As a maintainer, I want the identity, reconnect, and retry logic tested with fakes, so that cases I can't produce without USB are still covered.

## Implementation Decisions

### Commands and options (names new, behavior from tickets 05, 07, 08)

| Command | Elevation | Purpose |
| --- | --- | --- |
| `android-setup` | Required | Assign a phone, or clear the assignment with `--clear`. |
| `run-hosting --android` | None added | Enable ADB for this run. |
| `android-setup-guest` | Required | Provision a guest that is already isolated. |
| `android-check` | None | Report physical-host evidence for an enabled run. |

- All four accept `--isolation-name`, with the unnamed default when omitted.
- `android-setup` takes `--serial <usb-serial>` to skip the interactive choice. It also takes `--emulator-endpoint <host:port>`, labelled "(test use only)" in help and described under Testing Decisions.
- `run-hosting --android` prompts for the offline confirmation. `--android-phone-offline` supplies it. With no terminal and no flag, startup fails.
- `--android` with `--no-forward` is rejected, as `--isolation-name` is today, because there is no guest-facing address to serve.
- `android-setup-guest` takes `--vm-name` and `--guest-username` and prompts for the guest password, following `setup-guest-windows`. There is no password option.

### Assignment (tickets 02, 03, 05, 08)

- An assignment belongs to one environment and one isolation name. It records the verified USB serial, the dedicated ADB key pair, the SSH host key, and the forwarding key pair. `android-setup` creates all of them.
- It is stored in the environment's host-controlled state, outside every VM share and every directory the proxy stack mounts. The environment's default-deny ignore file already keeps it out of source control, so add no exception for it.
- **(new)** Exclusive use is enforced at run time. Only one `run-hosting` can hold the gateway ports, and USB/IP attaches a device to one client. Two environments may save the same phone, but only one can use it at a time. There is no host-wide registry.
- **(new)** Rerunning for the same serial repairs the bind and firewall rules and keeps all keys. A different serial replaces the assignment and every key, so guests must be provisioned again.
- `--clear` removes the assignment and its keys. **(new)** It also removes the USB/IP bind and the ADB firewall rule. If the endpoint is still listening, it says so and tells the operator to keep the phone unplugged until it is down.

**USB debugging must be enabled before `android-setup` (new).** Turning on USB debugging or changing the USB mode can make the phone re-enumerate as a different USB product, while the USB/IP bind belongs to the earlier identity. The docs put this step first. If hosting finds the right serial on an unbound device, it tells the operator to rerun `android-setup`.

### Platform-Tools (ticket 03, sourcing new)

- The guest `adb.exe` and the container's Linux server come from the same pinned Platform-Tools release.
- The susentorno package does not bundle them, which avoids redistributing Android SDK components. `android-setup` downloads both official archives on the host, checks them against SHA-256 digests pinned in source, caches them in host-controlled storage, and builds the ADB image locally. It shows where to find the Android SDK license before downloading.
- A digest mismatch fails setup and leaves any earlier assignment working.

### The ADB service in `run-hosting` (tickets 03, 05)

One new module owns the ADB container, the relay, the SSH listener, and USB attachment. `run-hosting` starts it, gives it the assignment and Internal-switch address, prints the states it reports, and closes it. Everything below stays behind that interface.

- **Configuration errors stop startup. Runtime faults do not (startup rule new).** A missing assignment, missing offline confirmation, missing or wrongly scoped firewall rule, missing ADB image (the refusal names the exact `android-setup` command, with `--isolation-name` when one is used), or missing `usbipd-win` makes `run-hosting --android` refuse to start. After startup, no ADB condition ends hosting. This is a deliberate exception to the existing rule that a failed owned service tears down the rest.
- **Errors are contained (new).** `run-hosting` exits on any uncaught exception. The SSH listener parses bytes from an untrusted guest in that same process, so every connection, channel, and child-process error must be handled inside the module.
- **States.** The module reports `waiting for phone`, `phone unverified`, `awaiting authorization`, `ready`, `service failed, retrying`, and `service stopped`. Each change prints one line naming the assignment and the next action. Repeats are not printed.
- **Retries (values new).** Up to 5 consecutive restarts with increasing delay, then `service stopped` until hosting restarts with a fresh opt-in. The count resets after 5 minutes in `ready`. An absent or unapproved phone never uses the budget. A guest can use it up with `adb kill-server`, which ends ADB access for its Internal switch and nothing else.
- **Shutdown.** Closing the module closes active forwards and the listener, removes the container, and detaches the phone. This differs from Envoy, whose container is left running after Ctrl-C. The ADB container has no Docker restart policy.
- **Stale cleanup (new).** Every `run-hosting` start, with or without `--android`, removes a leftover susentorno ADB container and detaches the phone it was using. The container carries the existing environment label plus the assigned serial, so cleanup can identify both. **(review fix)** A run killed after `usbipd attach` but before the container exists leaves no label, so before each attach the module also writes a small attachment record for the environment and isolation name, in `android/attached` beside the assignment directory. It holds the serial only, never a bus ID or node, and is removed only once the detach is confirmed. Cleanup uses the labels and the record, keeps the record if the detach fails so the next start retries, and treats a damaged record as none. An assignment is not evidence of a leftover, and a live ADB container of another environment or isolation name that holds the same serial means the phone is left alone. `android-setup --clear` and replacing a phone detach the recorded phone on the same terms.

### USB attachment (ticket 03)

- `usbipd-win` attaches the phone to WSL 2. Binding needs elevation and happens in `android-setup`. Attaching does not, and happens in `run-hosting`.
- Each attachment follows the same sequence: find the one Windows device with the assigned serial, attach it, read the serial of the resulting Linux device, resolve its current node, then create a container granted that single node. A phone that is already attached is detached and attached afresh unless a live ADB container of another environment or isolation name holds the same serial, in which case nothing is touched and hosting waits for it. If Docker cannot say, nothing is detached and it is an ordinary fault. Any mismatch or ambiguity detaches the device and reports `phone unverified`. The attempt also keeps the bus ID it attached, in memory only, and a rejected device is detached from that bus ID as well, so a different device swapped in between lookup and attach does not stay attached to WSL. No other device is touched.
- Bus IDs and device nodes are locators for the current attachment and are never saved. A disconnect discards the container and its grant, and so does a reset that re-enumerates the device. Linux re-enumerates a device whose descriptors or serial changed across a reset, which gives it a new node, and the watcher then discards the container. An in-place reset that leaves them unchanged keeps the same verified device, node and container.
- **(new)** The module does its own reattachment. It does not use `usbipd`'s auto-attach, which would skip the identity check.
- **USB/IP exposure.** The `usbipd-win` installer opens its port to local subnets, which includes the Internal switch. `android-setup` narrows that rule to the WSL path. **(new)** Because an upgrade or reinstall may restore the broad rule, every `--android` start checks it again and refuses to start if it is too wide.

### Container (ticket 03)

- It runs with no network, as non-root, with all capabilities dropped, no privilege escalation, and a read-only root filesystem. Its only device is the verified node. Its only host mount is the dedicated ADB key files, read-only.
- The server uses only the dedicated key and must not generate another.
- The non-root user gets access to the node through a dedicated supplementary group. Docker Desktop's kernel creates the node as `root:root 0600`, so a separate short-lived helper container first sets that one verified node to the dedicated group and mode `0660`. This runs after every serial check and before the ADB container is created. The helper runs as root with only `CAP_CHOWN`, no network, no privilege escalation, and no device or host path other than that node. It runs a fixed program and exits. The ADB container's own confinement does not change. The maintainer approved this after [ticket 10](issues/10-rehearse-the-usb-chain-with-a-simulated-device.md). If it does not work on the physical host, stop and revisit ticket 03. Do not run the ADB container as root or use privileged mode.

### Relay (ticket 03, mechanism new)

- The host reaches the server's private socket by running one fixed byte-copying program inside the container through `docker exec -i`, once per SSH channel. Guest data travels only on stdin and stdout and never becomes an argument.
- This opens no host port, so there is no new unauthenticated ADB endpoint on the host. It also needs no shared socket directory, which makes the mounts narrower than ticket 03 allowed.
- A probe on Docker Desktop with the WSL 2 backend confirmed this against a confined container of the shape above, without the device or key mount. A 64 MiB round trip was byte-identical, half-close worked, three channels ran at once, and the first byte took about 200 ms on a single channel. The probe used an echo server, not ADB.
- If the phone is absent or the server is down, channel requests are refused. The SSH listener stays up for the whole enabled run.

### SSH listener (ticket 04, implementation new)

- The listener runs inside the `run-hosting` process using the `ssh2` library, a new dependency. Windows `sshd` was not chosen because it would add a separately supervised process with shell and file-transfer features to disable. In-process, those features are never implemented, and the listener cannot outlive hosting.
- It binds only to the Internal-switch host address, on fixed port `15022`.
- It accepts one public key for the isolation name. Both the key probe and the signed request must be compared with the enrolled key. The library's documentation sample accepts any key with a valid signature and must not be copied.
- It accepts a direct TCP channel only when the requested destination equals the one fixed relay name and port, and it never dials an address supplied by the guest. It rejects sessions, reverse forwarding, Unix-socket forwarding, and every other request.
- **(new)** It limits unauthenticated connections, authentication time, and concurrent channels, since each channel starts a process.

### Firewall and host network (tickets 02, 04, ownership new)

- `android-setup` creates the inbound rule for the SSH port. It is scoped to the Internal-switch interface, its host address, the port, and the dedicated `node.exe` copy, like the existing proxy rule. `create-host-network` does not create it, so environments that never use ADB never open the port.
- The rule name derives from the isolation name with the other host-network names. `delete-host-network` already removes rules by interface, which covers it. After recreating a host network, the operator reruns `android-setup`.

### Guest provisioning (tickets 05, 08)

- One provisioning module serves both entry points and acts only through the existing PowerShell Direct executor.
- It installs the pinned client files, launcher, forwarding key, pinned SSH host key, and endpoint settings in a susentorno-owned folder of the guest user account. The private key's permissions are limited to that account, as the OpenSSH client requires.
- **(new)** Client files are sent in chunks and checked by SHA-256 in the guest. Files that already match are skipped.
- **(new)** It requires the Windows OpenSSH client in the guest and fails with a fix if it is missing, because an isolated guest cannot install it.
- In `setup-guest-windows` it is a new phase after the post-isolation steps. With an assignment for the isolation name, it provisions. Without one, it removes any earlier ADB files. **(new)** It does not require ADB to be enabled in the current run.
- `android-setup-guest` requires an ADB-enabled run. Before its password prompt, it checks elevation, the environment, the assignment, the live endpoint, and that the VM is running with one adapter on the selected switch. It never moves or restarts the VM.

### Guest launcher (ticket 04, port and path new)

- It starts `ssh.exe` in the background with a forward bound to `127.0.0.1:15037`, or reuses its own healthy tunnel. It ignores the user's SSH configuration, requires the pinned host key, and never prompts.
- It prints the full path of the provisioned `adb.exe` followed by `-H 127.0.0.1 -P 15037`. It does not change PATH, because a different ADB version could reject the server's version and kill it.
- The literal `127.0.0.1` matters. ADB treats `localhost` as local and may start a server there. Verify this on the pinned release.
- It runs under the guest's default execution policy.

| Condition | Launcher or hosting output | Operator action |
| --- | --- | --- |
| ADB off or endpoint unreachable | Launcher: cannot reach the ADB service | Check the environment, isolation name, and `--android`, then rerun the launcher |
| Guest port in use | Launcher: names the port | Free the port, then rerun |
| Phone missing or unverified | Hosting: names the assignment. The reason says what was seen, and does not say to rerun anything | Reconnect the assigned phone and unlock it if needed |
| Phone attached and held by another run on this host | Hosting: waiting for phone, saying another susentorno run is serving it. Nothing is detached or attached | Stop that run (or its ADB access). Access then returns by itself |
| Phone connected but not bound to USB/IP | Hosting: waiting for phone, naming `android-setup` | Run `android-setup`. Access then returns by itself |
| Phone awaiting approval | Hosting: awaiting authorization. Guest: `unauthorized` | Unlock the phone and approve the key |
| Service stopped after retries | Hosting: names the failing component and the last error | Fix it, then restart hosting with a fresh opt-in |
| ADB image missing at startup, or lost during a run | Startup refusal, or `service stopped` at once, naming `android-setup` with `--isolation-name` | Run the command it names, then start hosting |

### `android-check` (ticket 07)

- It observes an enabled run and changes nothing. It reads the saved serial, then checks Windows USB visibility, WSL attachment, the current node, that the container's grant is exactly that node, the ADB authorization state, and a bounded `shell echo`.
- Each check and the overall result are `PASS`, `FAIL` (an observed mismatch), or `INCONCLUSIVE` (a prerequisite or observation is unavailable). Any `FAIL` makes the result `FAIL`. Otherwise any `INCONCLUSIVE` makes it `INCONCLUSIVE`. Only `PASS` exits zero.

### Documentation

- Add an operator guide for setup, use, recovery, and retirement, linked from the guest setup docs. List `usbipd-win` as a prerequisite for this feature only.
- Add an ADR for the ADB path. It records the extra guest-facing port, why ADB does not go through the proxy stack as host-run MCP servers do, the non-fatal failure rule, and that the phone's own network is outside network policy.
- Update the network isolation ADR's list of open ports and the hosting lifecycle ADR's failure rule to point to it.
- Add **Assigned phone** and **ADB service** to the glossary.

## Testing Decisions

A good test here observes what a guest, an operator, or Windows can observe: command output, a device list, a refused connection, a firewall rule. It does not assert on internal calls or the exact text of Docker or PowerShell commands. The [test tier guide](../../../testing.md) decides placement.

### Seams

The maintainer confirmed these seams.

1. **The disposable Windows guest** is the main seam. It already exists.
2. **The saved assignment** is the one substitution. `android-setup --emulator-endpoint` saves an emulator's ADB endpoint in place of a USB serial. Opt-in, container, relay, listener, provisioning, and retirement then run production code. This follows the existing test-only `run-hosting` options.
3. **The ADB service module** is the one new unit seam, with fake USB, container, and clock adapters.
4. **Guest provisioning** reuses the existing fake PowerShell Direct executor and setup-flow fakes.

With an emulator assignment, setup and hosting skip the `usbipd-win` steps and checks. The container keeps its confinement and gets no device node. A second fixed `docker exec` relay connects a listener on the container's own loopback to the emulator. The option accepts only host loopback endpoints, so it cannot become a route to the network.

### `guest` tier, opt-in (ticket 06)

The test runs only when an environment variable names the emulator's virtual device. Otherwise it is reported as skipped, and the preflight shows the emulator prerequisite as skipped. It uses one offline Pixel 6 API 35 emulator, real `run-hosting`, and one disposable Windows guest. The guest starts on the test Internal switch and is provisioned with `android-setup-guest`, so the test avoids the long full setup.

- **Fixture readiness.** Require `emulator -accel-check`, a cold boot with `-accel on`, boot completion, and a host-local shell probe, all within a deadline. A failure here is an unmet prerequisite and includes the emulator logs. Stop the probe's host ADB server before hosting starts so it does not compete for the emulator.
- **Workflows.** Exactly one device is discovered. Shell and logcat return known output. An APK installs and is listed. A file survives push and pull byte for byte. A guest-local server on `5037` keeps the same process and device list.
- **Rejections.** Raw ADB to the SSH port, a wrong key, an SSH session, and forwarding to another destination all fail, and the proxy stack still serves afterwards.
- **Isolation name.** Move the guest's adapter to a second test Internal switch and confirm the attachment. The listener must be unreachable with the valid key, and that switch's host address must expose no ADB endpoint. Move it back and reconnect.
- **Lifecycle.** ADB is off by default. Disconnecting the emulator cuts access while the proxy stack serves. Stopping hosting closes an active forward while the emulator is still running. With the tunnel down, the printed command fails and starts no server. A default restart has no ADB listener.
- **Cleanup.** Remove listeners, containers, relays, credentials, both test host networks, the emulator, and the guest after success or failure. The existing residue sweep must cover the second isolation name. Environment state stays under `test-results/.susentorno`.

Prior art: the `windowsE2e` role, its PowerShell Direct harness, and the shared proxy-stack starter.

### Other tiers

- **`unit`, ADB service.** Serial match, mismatch, duplicate, and missing. Unplug, reset, and reconnect with a new node. A different phone in the same port. Retry exhaustion and budget reset. An absent phone not using the budget. Shutdown and stale cleanup. Use a real SSH client against the listener for authentication, each rejected request type, limits, and malformed input that must not throw. Prior art: the MCP supervisor and hosting loop tests.
- **`unit`, guest provisioning.** Install, skip when unchanged, removal without an assignment, hash mismatch, missing OpenSSH client, wrong switch, and no secret in output or errors. Prior art: the Windows setup-flow tests.
- **`unit`, `android-check`.** Every result and how results combine.
- **`cli`.** Parsing, help, refusals, and exit codes of the packaged commands, including `--android` with `--no-forward`.
- **`host-network`.** The real ADB firewall rule's scoping, no duplicates on rerun, and removal by `delete-host-network`.
- **`proxy-stack`.** Start the confined container with a stub device endpoint. From inside it, host services, peer containers, the LAN, and the internet are unreachable. `adb connect` reaches nothing, and `adb forward` creates no reachable host listener.
- **Existing `windowsE2e` role.** Add one assertion that a guest set up without an assignment has no ADB files.

### Physical-host acceptance (ticket 07)

This needs a person, a USB phone, and the supported Windows host. Record host and guest evidence separately. Both are required.

- Host: `android-check` reports `PASS`.
- Guest: discovery shows exactly the assigned phone, and the shell probe answers.
- Record the phone model, Android version, and the approval steps that actually occurred.
- Repeat the guest probe after 10 minutes locked and idle with the phone's usual settings.
- Unplug and USB reset, separately: access is lost, then returns only for the same verified phone. Record any action recovery needed.
- Connecting a second phone is optional. Record it as skipped if omitted.

## Out of Scope

- Guest services that depend on `adb forward` or `adb reverse`.
- Tools that need the assigned phone on port `5037`.
- USB passthrough into the guest, and `fastboot` or bootloader flashing.
- Linux guests.
- More than one phone per assignment, or wireless debugging.
- Enforcing or monitoring the phone's own network access. The operator keeps the phone offline and unplugs it if it reconnects.
- Per-guest authorization within one Internal switch. Use a separate isolation name.
- Enabling or disabling ADB in a running `run-hosting`.

## Further Notes

### Validate the USB chain early

The emulator path can be built and tested in a susentorno guest, but these assumptions can only be checked on a physical host. Check them by hand before building the USB adapter, because a failure would reopen [ticket 03](issues/03-choose-adb-server-and-device-transport.md):

1. `usbipd attach --wsl` works with only Docker Desktop's own WSL distribution running. Otherwise the docs must require another one.
2. The attached phone's node is visible to Docker Desktop and can be granted to a container by itself.
3. After the helper container sets the node's group and mode, a non-root container user can open it through that supplementary group.
4. The Linux side exposes the phone's USB serial, so identity can be checked after attachment.
5. The narrowed USB/IP firewall rule still allows the attachment.

If 2 to 5 fail, bring the result back for a decision. Do not widen the container's privileges or device access to get past it.

### Suggested order

1. Assignment storage, Platform-Tools, and the container image, using the emulator assignment.
2. The ADB service with relay and SSH listener, then `run-hosting --android`.
3. Guest provisioning, the launcher, and the opt-in guest test.
4. The USB adapter, `android-check`, and physical-host acceptance.

Steps 1 to 3 can be done by an agent without USB. Step 4 depends on the checks above and needs a person at the host.
