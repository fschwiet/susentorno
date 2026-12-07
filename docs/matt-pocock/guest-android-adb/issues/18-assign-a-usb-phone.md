# 18: Assign a USB phone with `android-setup`

**What to build:** An operator runs `android-setup` with a phone plugged in, picks it from a list, and gets a saved assignment for its verified serial. The phone is ready to attach to WSL, and USB/IP is closed to guests and the LAN.

The maintainer chose to build this before the physical checks, which replaces the order in the [spec](../spec.md)'s Further Notes. Expect some rework after ticket 22.

**Blocked by:** 11 (Run a confined ADB server against the assigned emulator)

**Status:** ready-for-agent

- [ ] The command lists USB candidates and requires an explicit choice. `--serial` skips the prompt.
- [ ] A missing, duplicated, or otherwise ambiguous serial is refused, and nothing is saved.
- [ ] Setup binds the phone with `usbipd-win`. If `usbipd-win` is missing, it names the fix. A phone held by another Windows program produces a message saying so.
- [ ] Setup narrows the `usbipd-win` firewall rule to the WSL path and confirms the result.
- [ ] Rerunning for the same serial repairs the bind and rules and keeps all keys, including when the phone now appears as a different USB product.
- [ ] `--clear` also removes the bind, and works with the phone unplugged.
- [ ] All `usbipd-win` and USB-specific firewall knowledge is in one adapter, so a failed physical check changes one place.
- [ ] `unit` tests drive the command with that adapter's process output faked. Each fixture notes whether it was captured from a real `usbipd-win` or written from its documentation or source.
- [ ] Where possible without a phone, the real installer's firewall rule and empty device list are captured in a disposable Windows guest. Otherwise the ticket records that they were not.
- [ ] The ticket lists every assumption that still needs a physical phone, for ticket 22.
