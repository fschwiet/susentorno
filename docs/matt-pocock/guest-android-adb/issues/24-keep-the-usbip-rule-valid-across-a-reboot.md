# 24: Keep the narrowed USB/IP rule valid across a Windows reboot

**What to build:** After a Windows reboot, an operator with a USB assignment can start `run-hosting --android` without repairing the firewall by hand, and USB/IP stays closed to guests and the LAN.

**Blocked by:** None

**Status:** needs-triage

Found in [ticket 22](22-check-the-usb-assumptions-on-the-physical-host.md). After one reboot the WSL adapter had the same name and address but a new interface GUID. The `usbipd` rule still held the old GUID, so hosting refused to start and `usbipd attach` failed. `android-setup` repaired it. `wsl --shutdown` and Docker Desktop restarts did not change the GUID.

The choice affects how USB/IP is confined (rerun by the operator, repair at hosting start, which needs elevation, or a rule not tied to the interface), so decide that first.

- [ ] The behaviour after a reboot is decided.
- [ ] It is implemented, or `setup-android.md` tells the operator to rerun `android-setup` after each reboot.
- [ ] Checked across a real reboot.
