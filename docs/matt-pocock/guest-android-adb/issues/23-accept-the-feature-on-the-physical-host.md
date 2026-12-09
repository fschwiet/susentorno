# 23: Accept the feature on the physical host

**What to build:** Recorded evidence that an isolated Windows guest can use the assigned USB phone, and only that phone, on the supported Windows host. This is the last step before the feature is called supported.

**Blocked by:** 16 (Test ADB isolation and lifecycle from a disposable guest), 21 (Write the operator guide), 22 (Check the USB assumptions on the physical host), and the rework tickets that 22 created: 24, 25, 26, 27, 28, 29, 30

**Status:** ready-for-human

Follow the operator guide as written, and note anywhere it was wrong or unclear. Record host and guest evidence separately under `## Comments`. Both are required.

- [x] The phone model, Android version, and actual approval steps are recorded.
- [x] Host: `android-check` reports `PASS`.
- [x] Guest: discovery shows exactly the assigned phone, and a shell `echo` answers.
- [x] The guest probe still works after the phone has been locked and idle for 10 minutes with its usual settings.
- [ ] After unplugging, access is lost. After replugging the same phone, it returns in the same run. Any action needed is recorded.
- [ ] The same is true after a USB reset, tested separately.
- [ ] Stopping hosting returns the phone to Windows, and a default restart exposes no ADB listener.
- [ ] After a Windows reboot, `run-hosting --android` reaches `ready` without rerunning `android-setup`, and a guest still cannot reach TCP 3240 on the host. Record the WSL adapter's GUID, address, and subnet before and after ([ticket 24](24-keep-the-usbip-rule-valid-across-a-reboot.md)).
- [ ] With hosting started from a terminal that is not elevated, USB tethering is turned on from the guest's ADB shell. Windows loses the phone's network adapter and access returns with no host command. Record how long the adapter was up, and repeat with NCM if the phone supports it ([ticket 28](28-keep-usb-tethering-off-the-host.md)).
- [ ] After `docker desktop restart` while hosting runs, hosting reports that the proxy is down and then back, and guest web access returns with no host command. Check with and without `--android` ([ticket 29](29-recover-the-proxy-after-docker-restarts.md)).
- [ ] With a host `adb` server holding the phone, hosting reports `waiting for phone` and names the other program, and it is still waiting after 3 minutes. After `adb kill-server` on the host, it reaches `ready` with no restart ([ticket 25](25-report-a-held-phone-usefully.md)).
- [ ] If any attachment closes at once during these checks (most likely after a phone reboot or turning USB debugging on), hosting reports it as `waiting for phone`, saying the attachment closed, not `phone unverified`. Record the line, or record that none was seen ([ticket 26](26-handle-an-attachment-that-closes-at-once.md)).
- [ ] With USB debugging turned off while hosting runs, hosting reports `waiting for phone`, saying USB debugging may be off, and `android-check` names the same cause. After turning it back on, hosting reaches `ready` with no host command ([ticket 27](27-say-that-usb-debugging-may-be-off.md)).
- [ ] After Docker Desktop has stopped its engine for idleness (its backend log shows the engine stopped), `run-hosting --android` starts without refusing with `the ADB image ... is not built` ([ticket 30](30-find-an-image-that-inspect-misses.md)).
- [ ] With a real `usbipd policy` rule in place, record the actual output of `usbipd policy list` and confirm that the row layout matches what [ticket 28](28-keep-usb-tethering-off-the-host.md) assumes. Only the empty list was captured before, so the row layout was a guess. If it differs, record the difference and raise a rework ticket.
- [ ] Optional: with a second phone plugged in, the guest still sees only the assigned one. Record it as skipped if not done.
- [ ] The operator guide's "not verified on a physical host" notice is removed.

# Observations/issues

## `susentorno run-hosting --android` required elevated privileges

Raised as [ticket 31](31-run-hosting-android-without-elevation.md). Item 19 (non-elevated start) is blocked on it.

PS C:\my-susentorno> susentorno run-hosting --android
run-hosting: upstream trust bundle: 145 public roots (node v24.17.0) + 21 ambient = 166 (0 disallowed, 0 skipped)
run-hosting: USB/IP is not confirmed to be limited to the WSL network (the firewall rules could not be read: ERROR: Access is denied.). Rerun 'susentorno android-setup' to narrow it, or remove the wider rules in Windows Firewall.

## ADB key approval?

Warning didn't clearly refer to the phone (unlock it vs unlock the phone). The approval dialog didn't initially appear, I suppose it won't appear until adb is used. android-check correctly indicates adb authorization is still needed

> run-hosting: ADB awaiting authorization (USB phone R8YL11ABCDL). Unlock it and approve the ADB key.

UPDATE: After getting to step 8 in setup-android.md the device was listed as unauthorized and I returned to step 6. I think the phone's USB mode was debugging mode. I tried switching it to another mode (either charging only or share files) and at that point finally got the authorization dialog. Below is the run-hosting output as I saw and confirmed the adb authorization:

<output>
run-hosting: watching credentials, allow list, auth list, and block list; proxy is serving the current token (blue)
[WhoopDeeDoo] ready in 4460ms
run-hosting: ADB awaiting authorization (USB phone R8YL11ABCDL). Unlock it and approve the ADB key.
18:04:05  BLOCK LIST  self.events.data.microsoft.com:443
18:04:28  BLOCK TLS  sessions.bugsnag.com:443
18:04:28  BLOCK TLS  notify.bugsnag.com:443
18:04:29  BLOCK TLS  www.bing.com:443
run-hosting: ADB waiting for phone (USB phone R8YL11ABCDL): the assigned serial is no longer attached. Reconnect it, and unlock it if needed. Access then returns by itself.
run-hosting: ADB awaiting authorization (USB phone R8YL11ABCDL). Unlock it and approve the ADB key.
run-hosting: ADB ready (USB phone R8YL11ABCDL). Guests on this Internal switch can use it. To end access, disconnect it or stop run-hosting.
</output>

## Comments

### Guest evidence (2026-12-09 10:12, Windows 11 guest)

`adb -H 127.0.0.1 -P 15037 devices -l`:

```
R8YL11ABCDL   device usb:1-1 product:a07ub model:SM_A075M device:a07 transport_id:1
```

Exactly one device. `adb shell echo hello-from-guest` answered `hello-from-guest`. Model SM-A075M, Android 17.

### Guest probe after 10 minutes locked and idle (2026-12-09 10:23)

The phone was already locked with the screen off (`isKeyguardShowing=true`, `mWakefulness=Dozing`, screen-off timeout 30 s) when the 10-minute wait began at about 10:13. It was not touched during the wait. At 10:23:41 the probe still showed `R8YL11ABCDL device usb:1-1`, `adb shell echo` answered `idle-probe-ok`, and the phone was still locked and dozing. **Pass.** No approval prompt or other action was needed.
