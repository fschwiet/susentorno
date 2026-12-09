# 22: Check the USB assumptions on the physical host

**What to build:** An answer, from a real phone on the supported Windows host, to each USB assumption the implementation rests on. No agent ticket waits for this one. It can be done by hand at any time, and is easier once tickets 18 to 20 are finished because the commands do most of the steps.

**Blocked by:** None (can start whenever the host and phone are available)

**Status:** ready-for-human

Record each result under `## Comments` with the Windows, `usbipd-win`, WSL, and Docker Desktop versions. Where a command's output was faked in tests, save the real output with serial numbers replaced.

- [x] 1. `usbipd attach --wsl` works with only Docker Desktop's own WSL distribution running. If not, note what else must be running.
- [x] 2. The phone's node is visible to Docker Desktop and can be granted to a container by itself.
- [x] 3. After the helper container sets the node's group and mode, a non-root container user can open it through that supplementary group. Record the node's original owner, group, and mode.
- [x] 4. The Linux side shows the phone's USB serial, and it matches the one Windows shows.
- [x] 5. With the `usbipd-win` firewall rule narrowed to the WSL path, attachment still works and a guest on the Internal switch cannot reach the USB/IP port.
- [ ] The extra assumptions listed in tickets 18 and 19 are checked, if those tickets are done.
- [ ] Each failure is written up as a new ticket. If 2 to 5 fail, reopen the decision in [ticket 03](03-choose-adb-server-and-device-transport.md) before changing the container's privileges or device access.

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

### Handoff: where to continue

**Done:** items 1 to 5; from tickets 18 and 19, the real serial and `usbipd state` shape, bind and rebind across a USB product change, unplug and replug, and the 11-minute idle check.

**Still to check:**

- [ ] A host `adb` server holds the phone: what `bind` and `attach` say, and whether the restart budget treats it too harshly.
- [ ] Phone reboot or USB reset while hosting.
- [ ] Docker Desktop and WSL restart while hosting: the watcher reports the loss; whether the WSL address changes and makes the narrowed rule stale.
- [ ] `usbipd state` and `attach` work from a non-elevated terminal.
- [ ] Reinstalling or upgrading `usbipd-win` widens the rule again and hosting refuses to start.
- [ ] After a killed `run-hosting`, the next start detaches the recorded phone. An attachment record was left in place for this.
- [ ] Exit codes and messages of a failing `attach` and `detach` with a real device.

Not applicable on this host: mirrored networking (refusal not run), several `vEthernet (WSL...)` adapters, and a USB filter driver warning.

**Then:** write a new ticket for each item under "To follow up" above (they are not yet written), and tick the last two boxes. Consider whether `setup-android.md`'s "Not verified on a physical host" notice can change.

**State left on the host:**

- Test environment: `C:\code\temp\adb-check`, with this phone assigned on the default host network. It has a fake GitHub token, and copies of the host's Claude and Codex credentials. `C:\my-susentorno` was not used.
- Nothing is running: no hosting, no containers, `sus-entorno` off. The phone is detached, still bound in `usbipd`. The narrowed `usbipd` rule and the ADB firewall rule are in place.
- `usbipd-win` is installed, `.wslconfig` is deleted, and `dist` was rebuilt on branch `update-dependencies`.

**To resume:** take the phone offline, start Docker Desktop, then from `C:\code\temp\adb-check` run `susentorno run-hosting --android` in a terminal and stop it with Ctrl-C. Check "Default USB configuration" is "Charging phone only" first. If Docker or WSL restarted and hosting says USB/IP is not limited to the WSL network, rerun `susentorno android-setup`.

**When finished:** unplug the phone, stop hosting, run `susentorno android-setup --clear` from the test environment (elevated), and delete `C:\code\temp\adb-check`.
