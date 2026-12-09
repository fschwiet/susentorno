# 27: Say that USB debugging may be off

**What to build:** With USB debugging off, hosting and `android-check` tell the operator to check it.

**Blocked by:** None

**Status:** needs-triage

Found in [ticket 22](22-check-the-usb-assumptions-on-the-physical-host.md). The phone was attached with no ADB interface. Hosting's last message stayed `the assigned serial is no longer attached`, and `android-check` said to rerun in a few seconds. The kernel log showed a reattach about every 33 s.

- [ ] Both messages mention USB debugging in this case.
