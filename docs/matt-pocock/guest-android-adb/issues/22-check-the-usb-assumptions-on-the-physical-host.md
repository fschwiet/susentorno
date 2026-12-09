# 22: Check the USB assumptions on the physical host

**What to build:** An answer, from a real phone on the supported Windows host, to each USB assumption the implementation rests on. No agent ticket waits for this one. It can be done by hand at any time, and is easier once tickets 18 to 20 are finished because the commands do most of the steps.

**Blocked by:** None (can start whenever the host and phone are available)

**Status:** ready-for-review

Record each result under `## Comments` with the Windows, `usbipd-win`, WSL, and Docker Desktop versions. Where a command's output was faked in tests, save the real output with serial numbers replaced.

- [x] 1. `usbipd attach --wsl` works with only Docker Desktop's own WSL distribution running. If not, note what else must be running.
- [x] 2. The phone's node is visible to Docker Desktop and can be granted to a container by itself.
- [x] 3. After the helper container sets the node's group and mode, a non-root container user can open it through that supplementary group. Record the node's original owner, group, and mode.
- [x] 4. The Linux side shows the phone's USB serial, and it matches the one Windows shows.
- [x] 5. With the `usbipd-win` firewall rule narrowed to the WSL path, attachment still works and a guest on the Internal switch cannot reach the USB/IP port.
- [x] The extra assumptions listed in tickets 18 and 19 are checked, if those tickets are done.
- [x] Each failure is written up as a new ticket. If 2 to 5 fail, reopen the decision in [ticket 03](03-choose-adb-server-and-device-transport.md) before changing the container's privileges or device access.

## Comments

### Partial results (2026-12-08)

Windows 11 Pro 10.0.26300.10248, `usbipd-win` 5.3.0, WSL 2.7.10.0 (kernel 6.18.33.2-microsoft-standard-WSL2), Docker Desktop 4.82.0 (engine 29.6.1). Phone: Samsung Galaxy A07 (`04e8:6860`), USB debugging on.

**Host prerequisite found.** The host had a leftover `.wslconfig` with `networkingMode = mirrored`, which `android-setup` does not support. The file was deleted, giving the default NAT mode.

**`android-setup`** bound the phone and narrowed the `usbipd` rule to `vEthernet (WSL (Hyper-V firewall))` and its address. The remote scope stayed `LocalSubnet`.

1. **Pass.** With `Ubuntu` (the default distribution) stopped, `usbipd attach --wsl --busid 1-1` chose `docker-desktop` itself, loaded `vhci_hcd`, and left `Ubuntu` stopped. This was through the narrowed rule.
2. **Pass.** A container with `--device /dev/bus/usb/001/003` saw only that node.
3. **Pass.** Original node: uid 0, gid 0, mode 0600, major 189. A non-root user without the group got `EACCES`. Under `run-hosting --android` the node became gid 20777, mode 0660, and the ADB container's user 65532 opened it read-write. The container was not privileged, had no network or added capabilities, and held only that device.
4. **Pass.** The product's listing container returned the Windows serial, same case: `[{"serial":"<serial>","vendorId":"04e8","productId":"6860","node":"/dev/bus/usb/001/003"}]`.
5. **Pass.** Attach works through the narrowed rule, and a Windows guest on the Internal switch could not reach USB/IP (see "Guest check" below).

**To follow up.** One attach, made about 8 s after a detach, exited 0 but the connection closed about 30 ms after it began, leaving no Linux device and no `ClientIPAddress`. The next attach held. Seen once.

Real `usbipd attach` output:

```text
usbipd: info: Using WSL distribution 'docker-desktop' to attach; the device will be available in all WSL 2 distributions.
usbipd: info: Loading vhci_hcd module.
usbipd: info: Detected networking mode 'nat'.
usbipd: info: Using IP address 172.30.224.1 to reach the host.
usbipd: info: Firewall check not possible with this distribution (no bash, or wrong version of bash).
```

Real `usbipd state` entry after `bind` (the attached entry also has `ClientIPAddress`):

```json
{
  "BusId": "1-1",
  "ClientIPAddress": null,
  "Description": "Galaxy A07, SAMSUNG Mobile USB Modem #2, SAMSUNG Android ADB Interface",
  "InstanceId": "USB\\VID_04E8&PID_6860\\<serial>",
  "IsForced": false,
  "PersistedGuid": "<guid>",
  "StubInstanceId": null
}
```

### Hosting run (2026-12-08)

`run-hosting --android` reported `awaiting authorization`, then `ready` after the key was approved on the phone. Real `android-check` output:

```text
PASS         Windows USB visibility: Windows lists it at bus 1-1 (Galaxy A07, SAMSUNG Mobile USB Modem #2, SAMSUNG Android ADB Interface)
PASS         Attachment to WSL: attached to WSL (bus 1-1)
PASS         Current node: the Linux side lists it at /dev/bus/usb/001/003
PASS         Container grant: the container holds only /dev/bus/usb/001/003, with group 20777 and no other device access
PASS         ADB authorization: the ADB server lists the phone as authorized
PASS         Shell echo: the phone answered the fixed echo command
Result: PASS
```

**To follow up.** The first `run-hosting --android` refused to start with `the ADB image ... is not built`. `docker image inspect <name>:<tag>` said `No such image`, while `docker run` by the same name, `inspect` by ID and `inspect docker.io/library/<name>:<tag>` all worked (containerd image store). Adding and removing another tag cleared it. A delete and rebuild did not reproduce it. Seen once.

### Unplug, replug, and USB mode changes (2026-12-08)

- **Unplug:** hosting reported `waiting for phone` and removed the ADB container.
- **Replug (twice):** USB tethering was on when the phone returned, as `04e8:6864` instead of `04e8:6860`. The second time no setting had been changed since turning it off; the cause is unknown. The new identity was not bound, so nothing was attached, and hosting and `android-check` said to run `android-setup`. While unattached, Windows had a network adapter from the phone with a default route.
- **Turning tethering off** brought back `04e8:6860`, and hosting returned to `ready` with no command.
- **`android-setup` while tethering:** bound `04e8:6864`, kept the keys, printed `Removed 1 earlier bind(s) of this phone under a different USB product.`, and hosting returned to `ready`; `android-check` passed. Docker's VM showed no network interface from the phone.
- **Authorization** survived the reconnections with "Always allow" ticked.

**To follow up.**

- A guest can run shell commands on the phone. If it can turn tethering on, the Windows host may get a network adapter from the phone. Not tested.
- `setup-android.md` does not say to keep USB tethering off.
- With USB debugging off, the phone was attached with no ADB interface; hosting's last message stayed `the assigned serial is no longer attached` and `android-check` said to rerun in a few seconds. Neither mentions USB debugging. The kernel log showed a reattach about every 33 s.
- Turning USB debugging on produced one attachment that closed after 0.2 s, reported as `phone unverified` ("may not be the assigned phone"). The next attempt succeeded.
- **Why tethering returned:** over ADB the phone (SM-A075M, Android 17) reported `screen_unlocked_functions=RNDIS`, a default that enables tethering on unlock. A later reading showed no default, matching "Default USB configuration: Charging phone only". The operator does not believe they changed it, so why it differed is unknown.
- **Clean replug with no default:** the phone stayed `04e8:6860` with tethering off, and hosting went from `waiting for phone` back to `ready` by itself, with no `android-setup` and no authorization prompt. **Pass.** `setup-android.md` should tell operators to check this setting.

### Guest check (2026-12-08)

From a Windows guest at 192.168.67.119 on `susentorno-internal`, with `usbipd` listening on `::` port 3240:

| `Test-NetConnection` | `TcpTestSucceeded` |
| --- | --- |
| `192.168.67.1 -Port 15022` (control) | `True` |
| `192.168.67.1 -Port 3240` | `False` |
| `172.30.224.1 -Port 3240` (WSL address) | `False` |

### Idle check (2026-12-08)

The phone sat locked and untouched from 18:55 to 19:06 under `run-hosting --android`: no USB disconnects, the same ADB container, still `ready`, and `android-check` passed. **Pass.**

### After a Windows reboot (2026-12-08)

Same versions as above, with `main` at `dba1504` built.

**Fail: the narrowed `usbipd` rule does not survive a Windows reboot.** `run-hosting --android` refused to start with `USB/IP is not confirmed to be limited to the WSL network`. The WSL adapter had the same name and address (`172.30.224.1`) but a new interface GUID, and the rule still held the old one, shown as a bare GUID. It fails closed. A hand `usbipd attach` through the stale rule exited 1 after 145 s:

```text
usbipd: info: Using WSL distribution 'Ubuntu' to attach; the device will be available in all WSL 2 distributions.
usbipd: info: Loading vhci_hcd module.
usbipd: info: Detected networking mode 'nat'.
usbipd: info: Using IP address 172.30.224.1 to reach the host.
usbipd: warning: A firewall appears to be blocking the connection; ensure TCP port 3240 is allowed.
WSL usbip: error: tcp connect
usbipd: error: Failed to attach device with busid '1-1'.
```

Rerunning `android-setup` repaired the rule and kept the keys. `Ubuntu` was running this time, and `usbipd` chose it over `docker-desktop`.

### Killed `run-hosting` (2026-12-08)

The process tree was force-killed while `ready`. The phone stayed attached, and the record remained.

- **With the ADB container left running:** the next start, without `--android`, detached the phone, removed the container and the record, and opened no ADB listener. **Pass.**
- **With that container removed by hand first,** leaving only the record: the next start detached the phone and removed the record. **Pass.**

The cleanup printed nothing about the phone.

### Host `adb` server holding the phone (2026-12-08)

The host server listed the phone as `unauthorized`, which was enough to hold it. `usbipd bind` on the already bound phone exited 0 with `Device with busid '1-1' was already shared.` A first-time `bind` with a holder was not tried. `usbipd attach` exited 1 after 6 s:

```text
usbipd: info: Using WSL distribution 'Ubuntu' to attach; the device will be available in all WSL 2 distributions.
usbipd: info: Detected networking mode 'nat'.
usbipd: info: Using IP address 172.30.224.1 to reach the host.
WSL usbip: error: Attach Request for 1-1 failed - Device busy (exported)
usbipd: warning: The device appears to be used by Windows; stop the software using the device, or bind the device using the '--force' option.
usbipd: error: Failed to attach device with busid '1-1'.
```

`detach` of a phone that is not attached exits 0 (`Device with busid '1-1' was already not attached.`), and of an absent bus ID exits 1 (`There is no device with busid '1-9'.`). A failing detach of an attached phone was not produced.

**To follow up.**

- The hosting message cuts `usbipd` output at 200 characters, all of it `info` lines, so `Device busy` and the warning never appear.
- The restart budget ran out about 2.5 minutes after start (6 failures), and the ADB service stopped until `run-hosting` is restarted. Closing the host `adb` server within that time was not tried.
- The final message names the failing component as `starting the ADB container`, although the attach failed.
- The stale rule after a reboot (above). `setup-android.md` or the product needs to handle it.

### Phone reboot and USB reset while hosting (2026-12-08)

- **Phone reboot: pass.** `waiting for phone` at 20:49:48, `ready` at 20:50:52 with no command, and `android-check` passed. In between, one attachment closed about 50 ms after it began and was reported as `phone unverified`; the next attempt held.
- **USB reset: pass.** A `USBDEVFS_RESET` ioctl on the node, sent from `Ubuntu` as root, made the device disconnect. Hosting reported `waiting for phone` and was `ready` 11 s later with a new device number and container. `android-check` passed.

**To follow up.** The attachment that closes at once has now been seen three times: after a detach, after turning USB debugging on, and after a phone reboot.

### Docker Desktop and WSL restart while hosting (2026-12-08)

- **`docker desktop restart`: ADB passes.** `service failed, retrying` (`lost track of the ADB container: unexpected EOF`), then `ready` about 16 s later. `android-check` passed.
- **`docker desktop stop`, `wsl --shutdown`, `docker desktop start`: ADB passes.** The same message, then `ready` about 30 s after Docker returned. The phone was attached again.
- **The WSL adapter kept its interface GUID and address** through both, so the narrowed rule stayed valid. Only the Windows reboot made it stale.

**To follow up.** The proxy's Envoy container stayed exited after each restart. Hosting logged nothing about it, and its ADB message said `The proxy stack is not affected`. This is not specific to Android.

### Non-elevated terminal (2026-12-08)

From a PowerShell window that was not elevated, with the phone already bound: `usbipd state`, `attach --wsl --busid 1-1` and `detach --busid 1-1` all exited 0. **Pass.**

### Reinstalling `usbipd-win` (2026-12-08)

`winget uninstall`, then `winget install` of the same 5.3.0. An upgrade to a newer version was not tried.

- Uninstalling removed the firewall rule. `run-hosting --android` then refused with `usbipd-win is not installed` and the install command.
- Reinstalling restored the wide rule (any interface and address, remote `LocalSubnet`) and left the phone unbound. `run-hosting --android` refused with `USB/IP is not confirmed to be limited to the WSL network`. **Pass.**
- `android-setup` bound the phone, narrowed the rule and kept the keys. Hosting reached `ready` and `android-check` passed.

A first-time `bind` while the host `adb` server held the phone printed nothing and exited 0, so the holder only shows at `attach`.

### Where things stand (2026-12-08)

All items are checked, with these limits:

- A failing `detach` of an attached phone was not produced.
- An upgrade of `usbipd-win` was not tried, only a reinstall.
- Not applicable on this host: mirrored networking (refusal not run), several `vEthernet (WSL...)` adapters, and a USB filter driver warning.

Items 1 to 5 passed, so [ticket 03](03-choose-adb-server-and-device-transport.md) is not reopened. The stale rule after a reboot is a problem with keeping item 5's rule, not with device access or container privileges.

Follow-up tickets:

- [24: Keep the narrowed USB/IP rule valid across a Windows reboot](24-keep-the-usbip-rule-valid-across-a-reboot.md)
- [25: Report a phone held by another program usefully](25-report-a-held-phone-usefully.md)
- [26: Handle an attachment that closes at once](26-handle-an-attachment-that-closes-at-once.md)
- [27: Say that USB debugging may be off](27-say-that-usb-debugging-may-be-off.md)
- [28: Keep USB tethering from giving the host a network adapter](28-keep-usb-tethering-off-the-host.md)
- [29: Recover the proxy container after Docker restarts](29-recover-the-proxy-after-docker-restarts.md)
- [30: Find an ADB image that `docker image inspect` misses](30-find-an-image-that-inspect-misses.md)

**State left on the host:**

- Test environment: `C:\code\temp\adb-check`, with this phone assigned on the default host network. It has a fake GitHub token, copies of the host's Claude and Codex credentials, and run logs that contain the phone's serial.
- No hosting, containers or host `adb` server are running. Docker Desktop and WSL are running. The phone is detached and bound. `usbipd-win` 5.3.0 is reinstalled, and its rule is narrowed again.

**Cleanup, when the environment is no longer needed:** unplug the phone, stop hosting, run `susentorno android-setup --clear` from the test environment (elevated), and delete `C:\code\temp\adb-check`.
