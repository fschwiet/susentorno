# 26: Handle an attachment that closes at once

**What to build:** A brief failed attachment does not tell the operator that the device may not be the assigned phone.

**Blocked by:** None

**Status:** needs-triage

Found in [ticket 22](22-check-the-usb-assumptions-on-the-physical-host.md). `usbipd attach` exits 0, but the connection closes within about 0.2 s and no Linux device appears. Seen three times: about 8 s after a detach, after turning USB debugging on, and after a phone reboot. The next attempt held each time. Under hosting it is reported as `phone unverified`. The cause is unknown.

- [ ] The case is told apart from a serial mismatch, or retried before it is reported.
- [ ] A real mismatch still detaches the device and grants nothing.
