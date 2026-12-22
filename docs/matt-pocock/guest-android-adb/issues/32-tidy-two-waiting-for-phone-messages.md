# 32: Tidy two `waiting for phone` messages

**What to build:** The `waiting for phone` lines say what happened: the other-program line is not cut in the middle of `usbipd`'s text, and a start with the phone plugged in does not say it was unplugged.

**Blocked by:** None

**Category:** bug

**Status:** needs-triage

Found in [ticket 23](23-accept-the-feature-on-the-physical-host.md), on the physical host.

1. **Cut text.** The `in use by another Windows program` line ends `WSL usbip: error: Attach Request for 1-1 failed - Devic... Close that program ...`. `attachFact` in `src/android/usbipd.ts` cuts each line at 200 characters.
2. **"Unplugged" at startup.** On two starts of `run-hosting --android` on 2026-12-22, before `ADB ready`, hosting printed `the phone was unplugged while it was being attached. Reconnect it, and unlock it if needed. Access then returns by itself.` A third start, after a Windows reboot, did not. Hosting recovered by itself each time. The operator confirmed that they did not touch the phone between those two starts, so the message was wrong.
