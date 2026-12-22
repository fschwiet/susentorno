# 23: Accept the feature on the physical host

**What to build:** Recorded evidence that an isolated Windows guest can use the assigned USB phone, and only that phone, on the supported Windows host. This is the last step before the feature is called supported.

**Blocked by:** 16 (Test ADB isolation and lifecycle from a disposable guest), 21 (Write the operator guide), 22 (Check the USB assumptions on the physical host), and the rework tickets that 22 created: 24, 25, 26, 27, 28, 29, 30

**Status:** resolved

Follow the operator guide as written, and note anywhere it was wrong or unclear. Record host and guest evidence separately under `## Comments`. Both are required.

- [x] The phone model, Android version, and actual approval steps are recorded.
- [x] Host: `android-check` reports `PASS`.
- [x] Guest: discovery shows exactly the assigned phone, and a shell `echo` answers.
- [x] The guest probe still works after the phone has been locked and idle for 10 minutes with its usual settings.
- [x] After unplugging, access is lost. After replugging the same phone, it returns in the same run. Any action needed is recorded.
- [x] The same is true after a USB reset, tested separately.
- [x] Stopping hosting returns the phone to Windows, and a default restart exposes no ADB listener.
- [x] After a Windows reboot, `run-hosting --android` reaches `ready` without rerunning `android-setup`, and a guest still cannot reach TCP 3240 on the host. Record the WSL adapter's GUID, address, and subnet before and after ([ticket 24](24-keep-the-usbip-rule-valid-across-a-reboot.md)).
- [x] With hosting started from a terminal that is not elevated, USB tethering is turned on from the guest's ADB shell. Windows loses the phone's network adapter and access returns with no host command. Record how long the adapter was up, and repeat with NCM if the phone supports it ([ticket 28](28-keep-usb-tethering-off-the-host.md)).
- [x] After `docker desktop restart` while hosting runs, hosting reports that the proxy is down and then back, and guest web access returns with no host command. Check with and without `--android` ([ticket 29](29-recover-the-proxy-after-docker-restarts.md)).
- [x] With a host `adb` server holding the phone, hosting reports `waiting for phone` and names the other program, and it is still waiting after 3 minutes. After `adb kill-server` on the host, it reaches `ready` with no restart ([ticket 25](25-report-a-held-phone-usefully.md)).
- [x] If any attachment closes at once during these checks (most likely after a phone reboot or turning USB debugging on), hosting reports it as `waiting for phone`, saying the attachment closed, not `phone unverified`. Record the line, or record that none was seen ([ticket 26](26-handle-an-attachment-that-closes-at-once.md)).
- [x] With USB debugging turned off while hosting runs, hosting reports `waiting for phone`, saying USB debugging may be off, and `android-check` names the same cause. After turning it back on, hosting reaches `ready` with no host command ([ticket 27](27-say-that-usb-debugging-may-be-off.md)).
- [x] After Docker Desktop has stopped its engine for idleness (its backend log shows the engine stopped), `run-hosting --android` starts without refusing with `the ADB image ... is not built` ([ticket 30](30-find-an-image-that-inspect-misses.md)).
- [x] With a real `usbipd policy` rule in place, record the actual output of `usbipd policy list` and confirm that the row layout matches what [ticket 28](28-keep-usb-tethering-off-the-host.md) assumes. Only the empty list was captured before, so the row layout was a guess. If it differs, record the difference and raise a rework ticket.
- [x] (Skipped) Optional: with a second phone plugged in, the guest still sees only the assigned one. Record it as skipped if not done.
- [x] The operator guide's "not verified on a physical host" notice is removed.


## Setup used

Host environment `C:\my-susentorno`, hosting run from an unelevated PowerShell. Phone SM-A075M (serial `R8YL11ABCDL`, Android 17), AutoBind policy `69b3d000-0865-4c64-805f-1173dd7efcb5` for bus 1-1. The guest was a Windows 11 VM.

## Comments`. Both are required.

- [x] The phone model, Android version, and actual approval steps are recorded.
- [x] Host: `android-check` reports `PASS`.
- [x] Guest: discovery shows exactly the assigned phone, and a shell `echo` answers.
- [x] The guest probe still works after the phone has been locked and idle for 10 minutes with its usual settings.
- [x] After unplugging, access is lost. After replugging the same phone, it returns in the same run. Any action needed is recorded.
- [x] The same is true after a USB reset, tested separately.
- [x] Stopping hosting returns the phone to Windows, and a default restart exposes no ADB listener.
- [x] After a Windows reboot, `run-hosting --android` reaches `ready` without rerunning `android-setup`, and a guest still cannot reach TCP 3240 on the host. Record the WSL adapter's GUID, address, and subnet before and after ([ticket 24](24-keep-the-usbip-rule-valid-across-a-reboot.md)).
- [x] With hosting started from a terminal that is not elevated, USB tethering is turned on from the guest's ADB shell. Windows loses the phone's network adapter and access returns with no host command. Record how long the adapter was up, and repeat with NCM if the phone supports it ([ticket 28](28-keep-usb-tethering-off-the-host.md)).
- [x] After `docker desktop restart` while hosting runs, hosting reports that the proxy is down and then back, and guest web access returns with no host command. Check with and without `--android` ([ticket 29](29-recover-the-proxy-after-docker-restarts.md)).
- [x] With a host `adb` server holding the phone, hosting reports `waiting for phone` and names the other program, and it is still waiting after 3 minutes. After `adb kill-server` on the host, it reaches `ready` with no restart ([ticket 25](25-report-a-held-phone-usefully.md)).
- [x] If any attachment closes at once during these checks (most likely after a phone reboot or turning USB debugging on), hosting reports it as `waiting for phone`, saying the attachment closed, not `phone unverified`. Record the line, or record that none was seen ([ticket 26](26-handle-an-attachment-that-closes-at-once.md)).
- [x] With USB debugging turned off while hosting runs, hosting reports `waiting for phone`, saying USB debugging may be off, and `android-check` names the same cause. After turning it back on, hosting reaches `ready` with no host command ([ticket 27](27-say-that-usb-debugging-may-be-off.md)).
- [x] After Docker Desktop has stopped its engine for idleness (its backend log shows the engine stopped), `run-hosting --android` starts without refusing with `the ADB image ... is not built` ([ticket 30](30-find-an-image-that-inspect-misses.md)).
- [x] With a real `usbipd policy` rule in place, record the actual output of `usbipd policy list` and confirm that the row layout matches what [ticket 28](28-keep-usb-tethering-off-the-host.md) assumes. Only the empty list was captured before, so the row layout was a guess. If it differs, record the difference and raise a rework ticket.
- [x] (Skipped) Optional: with a second phone plugged in, the guest still sees only the assigned one. Record it as skipped if not done.
- [x] The operator guide's "not verified on a physical host" notice is removed.


## Where this stands (2026-12-22)

Resume with the unchecked items above, in this order: **optional second phone (item 26), then remove the guide notice (item 27)**. Everything else is recorded under `## Comments`.

**Setup in use.** Host environment `C:\my-susentorno`, run from an unelevated PowerShell. The phone is SM-A075M (serial `R8YL11ABCDL`, Android 17), already assigned and approved, with AutoBind policy `69b3d000-0865-4c64-805f-1173dd7efcb5` for bus 1-1. The agent session runs in the Windows guest and reaches the host share as `\\192.168.67.1\shared\temp` (= `D:\share\temp` on the host). Helper scripts for the host are in `ticket23\` there: `host-snapshot.ps1 -Label <x>` (read-only state dump: `android-check`, WSL adapter GUID and address, firewall rule, listeners on 15022 and 3240; its "susentorno install" section fails because of a wrong pnpm path, so ignore it), `watch-adapters.ps1`, `usb-reset.ps1`, and `docker-idle-log.ps1`. The guest-side loggers (device state to `guest-watch.log`; a web probe, `curl --ssl-no-revoke https://update.googleapis.com/` every 2 s, to `guest-web.log`) were shell loops that ended with the session. Start them again if needed. `run-hosting --android` was last started at host 16:08.

**To fold into the guide or tickets when closing out** (found while following the guide, not yet raised):

- After a full hosting stop, the guest's tunnel is gone and `adb` is refused until `connect.cmd` is run again. The guide says to rerun the launcher only after a guest restart.
- The `usbipd` error text in the `in use by another Windows program` line is cut at `Devic...`.
- `usbipd list` keeps a persisted bind for the phone's **RNDIS** product (`aea90281-32c4-4762-bd1e-be138477ecbc`) after the tethering tests. Check whether `android-setup --clear` removes it. If not, raise a rework ticket.
- When the host's own `adb` touches the phone while hosting is stopped, the phone prompts for the host's key (tap Don't allow). One sentence in the guide's "Other Windows programs" paragraph would help.
- `run-hosting --android` printed `the phone was unplugged while it was being attached` at startup on both starts of 2026-12-22, with the phone plugged in throughout as far as recorded. It reached `ready` by itself. Confirm with the operator, and raise a rework ticket if the phone was not touched.
- The phone does not support NCM (`svc usb getGadgetHalVersion` is `unknown`), so the NCM repeat in item 19 could not be run.

## Comments

### Host evidence (2026-12-20 15:02 -05:00)

Unelevated PowerShell. usbipd-win 5.3.0, Docker 29.6.1. `run-hosting --android` had been started from a terminal that was not elevated, asked for the offline confirmation, and reached `ready` with no complaint.

`susentorno android-check`: every line `PASS` (bus 1-1, `/dev/bus/usb/001/002`), `Result: PASS`, exit 0.

WSL adapter before any reboot: `vEthernet (WSL (Hyper-V firewall))`, GUID `{59572A6D-61F4-419A-9269-9A73108E6ED4}`, address `172.30.224.1/20`. The `usbipd` firewall rule: local `172.30.224.1`, remote `172.30.224.0/255.255.240.0`, interface Any.

`usbipd policy list` with a real rule (ticket 28). The layout matches what `parsePolicyList` assumes; the VID:PID column is blank:

```
Policy rules:
GUID                                  EFFECT  OPERATION  BUSID  VID:PID
69b3d000-0865-4c64-805f-1173dd7efcb5  Allow   AutoBind   1-1
```

### Guest evidence (2026-12-20, Windows 11 guest; guest clock -08:00)

Existing assignment and guest provisioning, launched with `connect.cmd`. `adb -H 127.0.0.1 -P 15037 devices -l` listed exactly one device:

```
R8YL11ABCDL   device usb:1-1 product:a07ub model:SM_A075M device:a07 transport_id:1
```

`adb shell echo hello-from-guest` answered. Phone: SM-A075M, Android 17 (security patch 2026-10-05), airplane mode on, Wi-Fi off, default USB configuration `sec_charging,adb`.

Idle: the phone was locked (by `input keyevent 223` from the guest; screen-off timeout 30 s) and left untouched from 11:59:46 to 12:09:48. It was locked and dozing at both ends, `devices` still showed it as `device`, and `adb shell echo` answered. **Pass**, no action needed.

### Approval steps (2026-12-20, guest clock; phone SM-A075M, Android 17)

The phone was in **File transfer** mode with USB debugging on. At 12:12 the operator ran **Developer options > Revoke USB debugging authorizations**. No other change, no USB mode switch and no replug. The guest saw this (log from a 2-second poll of `adb devices`):

```
12:12:57 (no devices)                      # revoke: the phone dropped off
12:12:59 adb.exe: protocol fault (couldn't read status): connection reset
12:13:11 R8YL11ABCDL unauthorized          # prompt shown on the phone
12:13:26 R8YL11ABCDL device                # operator approved, with "Always allow from this computer"
```

`run-hosting` printed, in order: `ADB waiting for phone ...: the assigned serial is no longer attached. Reconnect it, and unlock it if needed.`, then `ADB awaiting authorization ... Unlock it and approve the ADB key.`, then `ADB ready`. No host command was needed.

Guide note: the earlier attempt only got the prompt after switching the USB mode away from "debugging". This time it appeared at once from File transfer mode, so the mode switch looks specific to the phone being in a debugging-only mode.

### Unplug and replug (2026-12-20, guest clock)

Unplugged the cable at 12:15-12:16. The guest lost access at 12:16:01 (`adb devices` empty, then `connection reset`) and stayed without it for 3+ minutes. The phone was plugged back into the same port and unlocked at about 12:18, and the guest listed `R8YL11ABCDL device` again at 12:19:10, in the same `run-hosting` run, with `adb shell echo` answering. No host command or restart was needed. Action: replug and unlock.

### USB reset (2026-12-20, guest clock)

From the host, `usb-reset.ps1` sent `USBDEVFS_RESET` to `/dev/bus/usb/001/004` from WSL as root (host time 15:20:56.957, done 15:20:57.354). The guest lost access at 12:20:57 (`no devices`, then `connection reset`) and had `R8YL11ABCDL device` again at 12:21:13, 16 s later, in the same run, with `adb shell echo` answering. No action was needed.

### USB tethering (RNDIS) from the guest, hosting started unelevated (2026-12-20, host clock 15:23)

`run-hosting --android` was started from a terminal that was not elevated. From the guest, `adb shell svc usb setFunctions rndis` at 12:23:02 (phone then reported `rndis,adb` and an `rndis0` interface). The host's adapter watcher (`watch-adapters.ps1`, 0.3 s polling) showed `Ethernet 2 [Remote NDIS based Internet Sharing Device] Up` at 15:23:04.637 and gone at 15:23:11.371, **about 7 s up**. The guest lost access at 12:23:06 and listed the phone as `device` again at 12:23:19 (about 16 s total), with no host command. Phone was still in `rndis` mode afterwards (hosting attached it whatever product it was).

NCM: `svc usb setFunctions ncm` at 12:25:44. The phone does not appear to support it (`svc usb getGadgetHalVersion` says `unknown`): `getFunctions` still reported `rndis` afterwards, with a new `rndis0` MAC address, so it re-enumerated as RNDIS. Windows had `Ethernet 2 [Remote NDIS based Internet Sharing Device]` Up from 15:25:48.756 to 15:25:53.351 (**about 5 s**). The guest lost access at about 12:25:46 and had it back at 12:26:02, with no host command. NCM itself therefore could not be tested on this phone. Afterwards the guest set the mode back with `svc usb setFunctions mtp`; the phone's persisted default is still `sec_charging,adb`.

### USB debugging turned off and on while hosting runs (2026-12-20)

Operator turned USB debugging off on the phone at 12:28 (guest clock). The guest lost access at 12:28:51. At 12:29, `android-check` on the host printed `PASS` through `Attachment to WSL`, then:

```
FAIL         Current node: the Linux side lists it at /dev/bus/usb/001/015, but it offers no ADB interface, so USB debugging may be off (or its USB mode leaves ADB out). Turn on USB debugging in Developer options; hosting then serves it by itself.
INCONCLUSIVE Container grant: not checked: Current node was FAIL
INCONCLUSIVE ADB authorization: not checked: Current node was FAIL
INCONCLUSIVE Shell echo: not checked: Current node was FAIL
Result: FAIL
```

`run-hosting` ended on `ADB waiting for phone (USB phone R8YL11ABCDL): the phone is attached but offers no ADB interface, so USB debugging may be off, or its USB mode may leave ADB out. Turn on USB debugging in Developer options on the phone. Access then returns by itself.` After the operator turned it back on (about 12:30), the guest listed `R8YL11ABCDL device usb:1-1` again by 12:31:29, with no host command.

### Attachment that closes at once (2026-12-20)

Seen once, right after USB debugging was turned back on (host clock about 15:30). Hosting printed, in order: `ADB waiting for phone ...: the phone was unplugged while it was being attached. ...`, then `ADB waiting for phone (USB phone R8YL11ABCDL): the attachment closed as soon as it was made. This can happen just after the phone reboots or USB debugging changes. No action is needed: hosting tries again by itself. Reconnect the phone if this keeps happening.`, then `ADB ready`. It was never reported as `phone unverified`.

### Phone held by a host `adb` server (2026-12-20)

With the phone unplugged, `adb start-server` on the host (`daemon started successfully`), then the phone replugged. Host `adb devices` listed `R8YL11ABCDL unauthorized`, so the host server held it. Hosting reported and kept reporting:

```
run-hosting: ADB waiting for phone (USB phone R8YL11ABCDL): the phone is in use by another Windows program: usbipd: warning: The device appears to be used by Windows; stop the software using the device, or bind the device using the '--force' option.; usbipd: error: Failed to attach device with busid '1-1'.WSL usbip: error: Attach Request for 1-1 failed - Devic... Close that program (a host adb.exe server, for example with `adb kill-server`, Android Studio, or a phone manager). Access then returns by itself.
```

The line was unchanged after more than 3 minutes (the operator waited 3 minutes and the line still showed it). `adb kill-server` on the host at about 15:41 was followed by `ADB ready` with no restart, and the guest listed the phone as `device` with `adb shell echo` answering at 12:43. The usbipd text in the line is cut at `Devic...` (the 200-character cut noted in ticket 22).

### `docker desktop restart` while hosting runs with `--android` (2026-12-20)

Run twice. The first run, from the host at 15:44, printed:

```
run-hosting: ADB service failed, retrying (USB phone R8YL11ABCDL): lost track of the ADB container: unexpected EOF. No action is needed yet.
run-hosting: the proxy is down (green stopped serving), so guests have no web access; trying to restore it
run-hosting: reused leaf for 13 host(s)
run-hosting: ADB waiting for phone (USB phone R8YL11ABCDL): the phone was unplugged while it was being attached. Reconnect it, and unlock it if needed. Access then returns by itself.
run-hosting: reused leaf for 13 host(s)
run-hosting: the proxy is back — now serving blue
run-hosting: ADB ready (USB phone R8YL11ABCDL). Guests on this Internal switch can use it. To end access, disconnect it or stop run-hosting.
```

Guest: the phone was gone at 12:44:43 and back as `device` at 12:45:09. The first web probe was broken (certificate revocation check), so this run has no web timing. The second run (host 15:47), with a working probe (`curl --ssl-no-revoke https://update.googleapis.com/` every 2 s): web access `404` -> `000` at 12:47:26 -> `404` at 12:47:41 (**15 s**), and the phone was back as `device` at 12:47:51 (25 s), with no host command. The operator saw `ADB ready` again within the same minute.

### Stopping hosting, then a default restart (2026-12-20)

Ctrl-C in the `run-hosting --android` terminal at 15:49 (host clock). It printed `run-hosting: SIGINT received, stopping (container left running)` (the proxy container stays up by design; the ADB container was gone from `docker ps`). Host `usbipd list` then showed the phone `Shared` (bound, no longer attached), and a host `adb devices` listed `R8YL11ABCDL unauthorized`, so Windows had the phone again. The host adb's own key then prompted on the phone twice (dismissed with Don't allow). `android-check` was `INCONCLUSIVE` (`no ADB service answers at 192.168.67.1:15022`).

`run-hosting` restarted with no `--android`: the host snapshot showed nothing listening on 15022, and from the guest `Test-NetConnection 192.168.67.1 -Port 15022` and `-Port 3240` both returned `TcpTestSucceeded False`. The guest's web probe was `404` until 12:49:19 (hosting stopped), `000`, and `404` again at 12:52:52 once hosting was back.

**Observation, not yet a ticket.** `usbipd list` after the tethering tests shows a persisted bind that `android-setup` did not make: `aea90281-32c4-4762-bd1e-be138477ecbc  Remote NDIS based Internet Sharing Device, SAMSUNG Androi...`. It came from the AutoBind policy binding the phone's RNDIS product when hosting attached it. Check whether `android-setup --clear` removes it (it removes the bind of the phone's current product).

### `docker desktop restart` while hosting runs without `--android` (2026-12-20)

Run from the host at 15:56. The guest's web probe went `404` -> `000` at 12:56:21 -> `404` at 12:56:35 (**14 s**) with no host command, and the operator saw the proxy back in the `run-hosting` output. Together with the two runs with `--android` above, the item passes both ways.

### Docker Desktop stopped for idleness, then `run-hosting --android` (2026-12-22, host clock -05:00)

`run-hosting` was stopped, the Docker Desktop window closed with the application left in the tray, and no `docker` command run. The backend log (UTC) showed the engine stopping 5 minutes after it went idle:

```
17:52:36.967Z [idle] busy -> idle
17:57:37.494Z [idle] stopping VM
17:57:38.699Z BackendAPI /engine/state --> engine stopped
17:57:38.699Z [engines] linux/wsl engine stopped
```

At 13:00:57 nothing had woken it. `susentorno run-hosting --android` at about 13:02 started without `the ADB image ... is not built`, served the proxy (blue) and reached `ADB ready`. Before `ready` it printed `ADB waiting for phone ...: the phone was unplugged while it was being attached.` once. **Pass.**

A first attempt at 12:36 did not count: Docker Desktop was quit rather than left idle.

### After a Windows reboot (2026-12-22, host clock -05:00)

The host booted at 13:06:25. `susentorno run-hosting --android` was run from an unelevated PowerShell without `android-setup`, and reached `ADB ready` with no `waiting for phone` line. `host-snapshot.ps1` at 13:08:58 (`after-reboot-20261222-130858.txt`): `android-check` `PASS` on every line, exit 0.

| WSL adapter | GUID | Address | Subnet |
| --- | --- | --- | --- |
| Before | `{59572A6D-61F4-419A-9269-9A73108E6ED4}` | `172.30.224.1/20` | `172.30.224.0/20` |
| After | `{9661E19F-B02D-4F95-BF92-F5E5761E5BB7}` | `172.30.224.1/20` | `172.30.224.0/20` |

The GUID changed; the address and subnet did not. The `usbipd` firewall rule after the reboot: local `172.30.224.1`, remote `172.30.224.0/255.255.240.0`, interface Any. `usbipd` listened on `::`, port 3240.

From the guest (10:14:18 -08:00), `Test-NetConnection 192.168.67.1 -Port 3240` returned `TcpTestSucceeded False`, and port 15022 returned `True`. **Pass.**

### Second phone (2026-12-22): skipped

A Galaxy A55 was tried. Windows could not read it (`usbipd list`: bus 1-10, `0000:0002`, `Unknown USB Device (Device Descriptor Request Failed)`), and the phone said to check the charger connection, with a cable that worked with the A07. This looks like a fault at the A55's USB port, not confirmed. Whether a guest sees only the assigned phone with a second working phone plugged in is **not verified** on a physical host.

### Operator guide notice (2026-12-22)

`setup-android.md` has no "not verified on a physical host" notice, and its docs test no longer asserts one (`f8af962`). Nothing to remove.

### Notes from following the guide (2026-12-22)

- Rerunning the launcher after hosting restarts, and the phone's prompt for the host `adb` key, are now in `setup-android.md`.
- The cut `usbipd` text and the startup `unplugged while it was being attached` line are [ticket 32](32-tidy-two-waiting-for-phone-messages.md).
- The persisted RNDIS bind needs no ticket, from reading the code: `android-setup --clear` removes every persisted bind with the assigned serial (`unbind` in `src/android/usbipd.ts`), whatever its USB product. This was not run on the host.
- NCM could not be tested: this phone does not support it.
