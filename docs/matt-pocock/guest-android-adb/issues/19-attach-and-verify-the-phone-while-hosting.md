# 19: Attach and verify the assigned phone while hosting

**What to build:** With a USB assignment, `run-hosting --android` attaches the phone to WSL, proves it is the assigned one, and grants the ADB container that single device. Unplugging cuts access, and only the same phone gets it back.

The maintainer chose to build this before the physical checks, which replaces the order in the [spec](../spec.md)'s Further Notes. If ticket 10 could not rehearse the USB chain, build on the spec's assumptions and expect some rework after ticket 22.

**Blocked by:** 10 (Rehearse the USB chain with a simulated device), 13 (Report ADB state and recover from faults), 18 (Assign a USB phone with `android-setup`)

**Status:** ready-for-agent

- [ ] Each attachment finds the one Windows device with the assigned serial, attaches it, reads the serial on the Linux side, resolves the current node, and only then creates a container granted that node.
- [ ] A mismatch or ambiguity at any step detaches the device, grants nothing, and reports `phone unverified`.
- [ ] Bus IDs and nodes are never saved. A disconnect or reset discards the container and its grant, and the sequence starts again.
- [ ] `usbipd`'s auto-attach is not used.
- [ ] The container's non-root user reaches the node through a supplementary group. If it can't, the service reports the failure. It never falls back to root, privileged mode, or a wider grant.
- [ ] The assigned serial on an unbound device tells the operator to rerun `android-setup`.
- [ ] A USB assignment refuses to start if `usbipd-win` is missing or its firewall rule is wider than the WSL path. Emulator assignments skip both checks.
- [ ] Stopping hosting detaches the phone. Stale cleanup at the next start also detaches a phone left by a killed run.
- [ ] `unit` tests cover serial match, mismatch, duplicate, and missing; unplug, reset, and reconnect with a new node; a different phone in the same port; an absent phone not using the retry budget; and detach on shutdown and stale cleanup.
- [ ] If ticket 10 produced a working simulated device, the ticket records a manual run of the Linux-side verification and single-device grant against it.
- [ ] The opt-in emulator guest test still passes.
- [ ] The ticket lists every assumption that still needs a physical phone, for ticket 22.
