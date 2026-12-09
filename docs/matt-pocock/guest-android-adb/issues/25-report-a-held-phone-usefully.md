# 25: Report a phone held by another program usefully

**What to build:** When another Windows program holds the phone, the operator sees why the attach failed and can recover.

**Blocked by:** None

**Status:** needs-triage

Found in [ticket 22](22-check-the-usb-assumptions-on-the-physical-host.md), with a host `adb` server holding the phone. The real output is recorded there.

- The message keeps the first 200 characters of `usbipd`'s output, all `info` lines, so `Device busy (exported)` and the warning are lost.
- The restart budget ran out after about 2.5 minutes, and the ADB service stayed stopped until `run-hosting` was restarted.
- The final message names the failing component `starting the ADB container`, although the attach failed.

- [ ] The message shows `usbipd`'s warning and error lines.
- [ ] The failing component is named correctly.
- [ ] It is decided whether a held phone should use the restart budget or wait, as an absent phone does.
