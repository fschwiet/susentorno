# 19: Attach and verify the assigned phone while hosting

**What to build:** With a USB assignment, `run-hosting --android` attaches the phone to WSL, proves it is the assigned one, and grants the ADB container that single device. Unplugging cuts access, and only the same phone gets it back.

The maintainer chose to build this before the physical checks, which replaces the order in the [spec](../spec.md)'s Further Notes. If ticket 10 could not rehearse the USB chain, build on the spec's assumptions and expect some rework after ticket 22.

**Blocked by:** 10 (Rehearse the USB chain with a simulated device), 13 (Report ADB state and recover from faults), 18 (Assign a USB phone with `android-setup`)

**Status:** ready-for-agent

- [ ] Each attachment finds the one Windows device with the assigned serial, attaches it, reads the serial on the Linux side, resolves the current node, and only then creates a container granted that node.
- [ ] A mismatch or ambiguity at any step detaches the device, grants nothing, and reports `phone unverified`.
- [ ] Bus IDs and nodes are never saved. A disconnect or reset discards the container and its grant, and the sequence starts again.
- [ ] `usbipd`'s auto-attach is not used.
- [ ] After each serial check, a short-lived helper container limited as the spec's Container section describes sets only the verified node to a dedicated group and mode `0660`, then exits. The ADB container is created after that.
- [ ] The ADB container's non-root user reaches the node through that supplementary group. If the helper fails or the node can't be opened, the service reports the failure. The ADB container never falls back to root, privileged mode, or a wider grant.
- [ ] The assigned serial on an unbound device tells the operator to rerun `android-setup`.
- [ ] A USB assignment refuses to start if `usbipd-win` is missing or its firewall rule is wider than the WSL path. Emulator assignments skip both checks.
- [ ] Stopping hosting detaches the phone. Stale cleanup at the next start also detaches a phone left by a killed run.
- [ ] `unit` tests cover serial match, mismatch, duplicate, and missing; unplug, reset, and reconnect with a new node; a different phone in the same port; an absent phone not using the retry budget; and detach on shutdown and stale cleanup.
- [ ] If ticket 10 produced a working simulated device, the ticket records a manual run of the Linux-side verification and single-device grant against it.
- [ ] The opt-in emulator guest test still passes.
- [ ] The ticket lists every assumption that still needs a physical phone, for ticket 22.

## Comments

**Decision needed: how the non-root container user gets access to the phone's node.**

[Ticket 10](10-rehearse-the-usb-chain-with-a-simulated-device.md) found that Docker Desktop's WSL 2 kernel creates USB nodes as `root:root 0600`. The spec's supplementary group matching the node's group therefore gives no access. Opening the node failed with `Permission denied`, even with group `0` added. This was seen with a simulated device, and a phone is expected to behave the same way.

Options:

1. **Change the one verified node before creating the container.** After the serial check, a separate root step sets that node to a dedicated group and mode `0660`. The ADB container keeps the spec's confinement and joins that group. This worked in ticket 10, both through `wsl -d docker-desktop` and through a short-lived helper container with only `CAP_CHOWN` and that node mounted. The cost is a root step inside Docker Desktop's VM on every attachment, which the spec does not currently allow for.
2. **Have something else set the permissions,** such as a udev rule in another WSL distribution or a Docker CDI device definition. Neither was tested. Both add configuration outside susentorno's control.
3. **Wait for ticket 22** to show what mode a real phone's node gets, then decide.

Option 1 with the helper container is recommended. It leaves the ADB container's privileges and device grant unchanged, and does not rely on running commands in Docker Desktop's own distribution. If it is accepted, update the spec's Container section and [ticket 03](03-choose-adb-server-and-device-transport.md), then return this ticket to `ready-for-agent`.

The rest of the Linux-side sequence worked. Ticket 10 lists what to build on and has the scripts to recreate the simulated device. One finding supports an existing requirement here: a container left running after a disconnect could later open a different phone that reused the device number, so it must be removed before reattaching.

**Decision (2026-12-07):** the maintainer approved option 1 with the helper container. The spec's Container section, [ticket 03](03-choose-adb-server-and-device-transport.md), and the checklist above are updated to match.
