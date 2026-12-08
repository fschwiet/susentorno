# 19: Attach and verify the assigned phone while hosting

**What to build:** With a USB assignment, `run-hosting --android` attaches the phone to WSL, proves it is the assigned one, and grants the ADB container that single device. Unplugging cuts access, and only the same phone gets it back.

The maintainer chose to build this before the physical checks, which replaces the order in the [spec](../spec.md)'s Further Notes. If ticket 10 could not rehearse the USB chain, build on the spec's assumptions and expect some rework after ticket 22.

**Blocked by:** 10 (Rehearse the USB chain with a simulated device), 13 (Report ADB state and recover from faults), 18 (Assign a USB phone with `android-setup`)

**Status:** resolved

- [x] Each attachment finds the one Windows device with the assigned serial, attaches it, reads the serial on the Linux side, resolves the current node, and only then creates a container granted that node.
- [x] A mismatch or ambiguity at any step detaches the device, grants nothing, and reports `phone unverified`.
- [x] Bus IDs and nodes are never saved. A disconnect or reset discards the container and its grant, and the sequence starts again.
- [x] `usbipd`'s auto-attach is not used.
- [x] After each serial check, a short-lived helper container limited as the spec's Container section describes sets only the verified node to a dedicated group and mode `0660`, then exits. The ADB container is created after that.
- [x] The ADB container's non-root user reaches the node through that supplementary group. If the helper fails or the node can't be opened, the service reports the failure. The ADB container never falls back to root, privileged mode, or a wider grant.
- [x] The assigned serial on an unbound device tells the operator to rerun `android-setup`.
- [x] A USB assignment refuses to start if `usbipd-win` is missing or its firewall rule is wider than the WSL path. Emulator assignments skip both checks.
- [x] Stopping hosting detaches the phone. Stale cleanup at the next start also detaches a phone left by a killed run.
- [x] `unit` tests cover serial match, mismatch, duplicate, and missing; unplug, reset, and reconnect with a new node; a different phone in the same port; an absent phone not using the retry budget; and detach on shutdown and stale cleanup.
- [x] If ticket 10 produced a working simulated device, the ticket records a manual run of the Linux-side verification and single-device grant against it.
- [x] The opt-in emulator guest test still passes. It ran in the full `pnpm check` at `6ef7517`, after the review fixes: all 99 guest tests passed and none were skipped. The emulator path is unchanged apart from `connect` now being awaited, which returns at once for an emulator.
- [x] The ticket lists every assumption that still needs a physical phone, for ticket 22.

## Comments

**Decision needed: how the non-root container user gets access to the phone's node.**

[Ticket 10](10-rehearse-the-usb-chain-with-a-simulated-device.md) found that Docker Desktop's WSL 2 kernel creates USB nodes as `root:root 0600`. The spec's supplementary group matching the node's group therefore gives no access. Opening the node failed with `Permission denied`, even with group `0` added. This was seen with a simulated device, and a phone is expected to behave the same way.

Options:

1. **Change the one verified node before creating the container.** After the serial check, a separate root step sets that node to a dedicated group and mode `0660`. The ADB container keeps the spec's confinement and joins that group. This worked in ticket 10, both through `wsl -d docker-desktop` and through a short-lived helper container with only `CAP_CHOWN` and that node mounted. The cost is a root step inside Docker Desktop's VM on every attachment, which the spec does not currently allow for.
2. **Have something else set the permissions,** such as a udev rule in another WSL distribution or a Docker CDI device definition. Neither was tested. Both add configuration outside susentorno's control.
3. **Wait for ticket 22** to show what mode a real phone's node gets, then decide.

Option 1 with the helper container is recommended. It leaves the ADB container's privileges and device grant unchanged, and does not rely on running commands in Docker Desktop's own distribution. If it is accepted, update the spec's Container section and [ticket 03](03-choose-adb-server-and-device-transport.md), then return this ticket to `ready-for-agent`.

The rest of the Linux-side sequence worked. Ticket 10 lists what to build on and has the scripts to recreate the simulated device. One finding supports an existing requirement here: a container left running after a disconnect could later open a different phone that reused the device number, so it must be removed before reattaching.

**Decision (2026-12-07):** the maintainer approved option 1 with the helper container. The spec's Container section, [ticket 03](03-choose-adb-server-and-device-transport.md), and the checklist above are updated to match.

### Record (2026-12-08)

Built on tickets 10, 11, 13 and 18, and on the maintainer's decision above. Nothing here ran against `usbipd-win` or a phone: the Windows side is tested with the fake from ticket 18, and the Linux side was run for real against ticket 10's simulated devices.

#### What was built

- `src/android/usbipd.ts`: `attach(busId)` (`usbipd attach --wsl --busid <id>`, never `--auto-attach`) and `detach(serial)`, which reads the current state and detaches only the attached devices that have the assigned serial, by their current bus ID, then fails only if one is still attached. `locate` now throws `UsbipdDeviceMissingError` or `UsbipdDeviceAmbiguousError` (both still `UsbipdError`) so a missing phone and an ambiguous one are told apart.
- `src/android/usbTransport.ts`: `createUsbTransport({ serial, isolationName, usb, linux, clock })` is the USB `DeviceTransport`. Each `acquire()` starts from nothing: locate the one Windows device (absent: `DeviceUnavailableError`; two: `DeviceUnverifiedError`; unbound: `DeviceUnavailableError` telling the operator to rerun `android-setup`), detach it if something left it attached, attach it, list the Linux side until exactly one device has the serial (none after about 10 s, or two: unverified), run the helper on that node, then list again and require the same serial at the same node, with no waiting (unverified otherwise). Any failure after the attach detaches the phone, and a failed detach is added to the error. A failed attach of a phone that is still plugged in, and a failed helper, are ordinary faults and use the restart budget. `connect(openProgram)` runs the watcher below and resolves only when it says `ok`. `release()` detaches the assigned phone, tries again after a failure and does nothing after a success. `detachAssignedPhone(usb, serial)` and `detachPhoneOnThisHost(serial)` skip silently when `usbipd-win` is missing.
- `src/android/usbLinux.ts`: `createUsbLinuxSide(docker)` has `listDevices()` (every device the Linux kernel lists, from a container given none) and `grantNode(node)` (the helper). Serials and nodes from the Linux side are validated (`isUsbSerial`, `/dev/bus/usb/NNN/NNN`) before use.
- Fixed programs in the ADB image (`templates/android-adb`, added to the image sources and the Dockerfile, so the image name changes and `android-setup` must be rerun once): `usbSysfs.mjs` (shared reader of `/sys/bus/usb/devices`), `usbDevices.mjs` (the list), `usbWatch.mjs` (the watcher) and `grantNode.mjs` (the helper's program).
- `AcquiredDevice.connect` may return a promise, and `startAdbServer` awaits it before guests can be served. A rejection discards the container and releases the device, and `DeviceUnverifiedError` then reaches the service as `phone unverified`.
- `adbOptIn.ts`: a USB assignment now needs `usbipd-win` installed and the USB/IP firewall rule `narrow`, each refusal naming the fix before anything is asked. Emulator assignments skip both and never call usbipd.
- `adbContainers.ts`: `removeLeftoverAdbContainers` takes a `detachPhone` callback and calls it with the serial from a leftover container's `usb:<serial>` label, after the container is removed. `startAdbService` and the no-`--android` start in `run-hosting` pass `detachPhoneOnThisHost`. `FoundAdbContainer` gained `grantedNodes`.

#### Design decisions

- **The Linux side is read by a container, not through `wsl -d docker-desktop`.** A confined non-root container with no device reads `/sys/bus/usb/devices` (ticket 10 showed this works), so nothing runs in Docker Desktop's own distribution. Both short-lived containers run the ADB image with `--entrypoint /nodejs/bin/node` and a fixed program, so neither has a shell. If no USB subsystem is loaded, the list is empty, not an error.
- **A watcher runs inside the ADB container** (`docker exec -i`, the same mechanism as the relays). It opens the granted node read-write as the container's own user, which proves the group grant works, then checks once a second that exactly one device has the assigned serial and that it is still at the granted node. This is the check "after the permission step and before serving" in its final form, because it also sees the container's own view. A change settles `lost`, so a replug that reuses the device number is noticed within about a second, and the container is discarded before the next attachment. It prints no text the device supplied. It adds no privilege: it runs as the same user, with the same single grant.
- **Serials compare without regard to case**, as in ticket 18. Two devices with the serial on the Linux side are ambiguous.
- **`phone unverified` versus `waiting for phone`.** A phone that is absent on Windows, one that is unplugged during the attach, and an unbound phone are `waiting for phone`. A duplicate serial, a serial that does not appear on the Linux side, a different serial there, a moved node, and a watcher that refuses are `phone unverified`. An unbound phone's message carries the `android-setup` command with the isolation name, since the next action text is fixed per state.
- **Detach never touches another device.** If `usbipd attach` put a different device on the bus ID by a race, it is not detached: `detach` finds only devices that have the assigned serial. That device is attached to WSL but not granted to anything. Detach uses a bus ID only from the current state.
- **A leftover phone with no container is still detached.** If a run is killed after attaching but before the container exists, the label route finds nothing, but the next `acquire()` detaches a phone that is already attached before it attaches it again.
- **Unchanged:** the ADB container's confinement, its single `--device` and one `--group-add`, and the relay. The group is `20777`, in `ADB_DEVICE_GROUP_ID`.

#### The helper container, exactly

```text
docker run --rm --pull never --network none --user 0:0 --cap-drop ALL --cap-add CHOWN
  --security-opt no-new-privileges --security-opt seccomp=builtin --read-only
  --entrypoint /nodejs/bin/node
  --mount type=bind,source=<the verified node>,target=/dev/susentorno-usb-node
  <susentorno-adb image> /opt/susentorno/grantNode.mjs 20777 /dev/susentorno-usb-node
```

No `--device`, `--volume`, `--privileged` or `--group-add`. `--mount` fails if the node vanished, where `--volume` would create a directory. The node is validated as `/dev/bus/usb/NNN/NNN` before the command is built. The program refuses unless the mounted path is a character device with major number 189 (USB), then sets that path's group to `20777` and its mode to `0660` and prints `granted`. It never opens the node. The listing container is the same without `--cap-add`, without the mount, and with `--user 65532:65532`. `confinement()` for the ADB container is unchanged.

#### Evidence: ticket 10's simulated devices, product code

2026-12-08, Docker Desktop 4.97.0, Engine 29.9.2, kernel 6.18.54.1-microsoft-standard-WSL2. `vhci_hcd` was loaded by hand with `modprobe` in the `docker-desktop` distribution, and the simulators from ticket 10's scripts were started by a temporary script that stood in for `usbipd` (its `attach` started a privileged simulator, its `detach` removed it). Everything else was the product: `createUsbTransport`, `createUsbLinuxSide` with the real helper and listing containers, `startAdbServer` with the real ADB image and the real Linux `adb` server, and `startAdbService`. Output, abridged:

```text
1. one phone
/dev/bus/usb/001/001 root:root(0) 600        (hub, untouched)
/dev/bus/usb/001/002 root:(20777) 660         (the verified node, after the helper)
ADB container: devices [/dev/bus/usb/001/002], groupAdd [20777], user 65532:65532, privileged false,
  capDrop [ALL], network none, securityOpt [no-new-privileges, seccomp=builtin], readonly true
adb host:devices -> "SIMPHONE0001\tdevice"       /dev/bus/usb in the container: 001/002
after close: container gone, simulator detached

2. two phones at once, one container each
A granted /dev/bus/usb/001/003, B granted /dev/bus/usb/001/004, both nodes root:20777 660
A sees only 001/003, B sees only 001/004
A host:devices -> SIMPHONE0001, B host:devices -> SIMPHONE0002
A opening B's node -> ENOENT (A opening its own -> OPENED), B opening A's node -> ENOENT
closing A leaves B serving and attached

3. unplug and replug
unplug detected by the watcher: {"component":"device","detail":"the assigned serial is no longer attached"}
the stale container opening its old node -> ENODEV; no container left after close
another phone in the port, assigned phone absent -> DeviceUnavailableError (no connected USB device has the serial)
replug: new grant /dev/bus/usb/001/006 (first was 001/005), served, one node changed, hubs untouched

4. mismatches
other serial behind the assigned serial's bus ID -> DeviceUnverifiedError, simulator detached, no node changed, no container
replug between the serial check and the grant (the phone swapped for another serial after the real helper ran)
  -> DeviceUnverifiedError, phone detached, no container
two Linux devices with the serial -> DeviceUnverifiedError

5. startAdbService with a USB transport
17:30:35 ADB waiting for phone (USB phone SIMPHONE0001): no connected USB device has the serial SIMPHONE0001. ...
17:30:48 ADB ready (USB phone SIMPHONE0001). ...             (plugged in)
17:31:02 ADB waiting for phone (...): the assigned serial is no longer attached. ...   (unplugged, 3 s later)
17:31:19 ADB ready (...)                                       (replugged; no container existed in between)
17:31:31 closing: no container left, simulator detached
```

The simulated device does not enforce ADB authorization, so `awaiting authorization` was not seen. After the run all simulated devices, their containers and the four USB modules (`vhci_hcd`, `usbip_core`, `usbcore`, `usb_common`) were removed, and `/sys/bus/usb` is gone again. The VM's other modules (netfilter and Docker networking) were loaded by Docker, not by this run. One new image, `susentorno-adb:37.0.3-75675475813c`, was built from the changed sources and sits beside the earlier one.

#### For ticket 20

- **The enabled run's container:** `findAdbContainers(paths, isolationName)` returns each container of this environment and isolation name with its `device` label (`usb:<serial>`) and `grantedNodes`, the `PathOnHost` of each `--device` from `docker inspect`. There is none while the phone is missing or unverified. The group is in the same inspect output as `HostConfig.GroupAdd`, and `ADB_DEVICE_GROUP_ID` is its expected value.
- **The current node:** `createUsbLinuxSide().listDevices()` returns `{ serial, node }` for every Linux USB device, read-only and with no elevation. `createUsbipd(realUsbipdRun).readState()` and `locate(serial)` give the Windows side, and `UsbipdMissingError` against `UsbipdDeviceMissingError` separates "not observable" from "not there".
- `usbWatch.mjs` can be run by hand in the container: `docker exec <container> /nodejs/bin/node /opt/susentorno/usbWatch.mjs <serial> <node>` prints `ok` if the node opens and belongs to the serial.

#### Verification

After the last code edit: `pnpm format:check` clean, `pnpm lint` clean, `pnpm typecheck` clean, `pnpm test:unit` 157 files, 1887 tests passed (1805 at the start), `pnpm build`, `pnpm test:cli` 87 passed and 1 skipped (the optional `jq`-less case), `pnpm test:host-network` 8 passed, `pnpm test:proxy-stack` 91 passed (88 at the start, 3 added). The guest tier and the emulator were not run.

#### Assumptions that still need a physical phone (for ticket 22)

1. `usbipd attach --wsl --busid <id>` is called with no distribution name, so it targets the default WSL distribution. On this host that is `Ubuntu`, which was stopped, and `docker-desktop` was also listed as stopped. Whether the attach works, starts a distribution, or needs one running, and whether it then works with only Docker Desktop's distribution, is untested (spec assumption 1). If it needs a named distribution, the change is in `usbipd.ts`.
2. `usbipd attach` loads `vhci_hcd` itself. The simulated run loaded it by hand, and the module was absent before.
3. The state after an attach shows `ClientIPAddress` and the same bus ID, and after a detach or an unplug `ClientIPAddress` is gone promptly. `detach` relies on this to decide whether a phone is still attached.
4. The exit codes and messages of `attach` and `detach` with a real device. Only a missing device was captured. A phone another Windows program holds fails the attach, and here that is a fault that uses the restart budget, which may be too harsh for `adb.exe` on the host.
5. A phone's serial on the Linux side equals the serial in its Windows instance ID, apart from case. This is the single comparison the whole verification rests on. Phones with composite interfaces, or ones that report a different serial in another USB mode, may not match.
6. A real phone appears in `/sys/bus/usb/devices` within about 10 s of the attach returning (20 looks, 0.5 s apart, plus the time each listing container takes).
7. A real phone's node is `root:root 0600` too and is created at `/dev/bus/usb/BBB/DDD` with major 189, so the helper accepts it. Whether another running distribution's udev changes the mode first is unknown.
8. A real `adb` server in the container with only that node granted finds the phone, including after `unauthorized` and authorization. The simulator answers only the connect message. Whether its libusb hotplug works without netlink in the no-network container does not matter here, since every reconnect gets a new container, but its first scan does.
9. How a USB reset or a phone reboot looks through `usbipd-win`: as a vanished and returned device (the watcher notices and the container is replaced), or as nothing (the node, group and mode stayed the same on a simulated reset in ticket 10, and the container keeps serving the same verified phone).
10. The phone's USB mode and debugging state changing the instance ID: the unbound-phone message and `android-setup` rerun path are only tested against the fake.
11. A locked or idle phone keeps its attachment for 10 minutes, and Docker Desktop's VM does not stop while the proxy stack runs. A WSL or Docker Desktop restart drops the attachment, which the watcher should report as a lost phone.
12. `--device` and `--mount source=` take a path in Docker Desktop's VM, as they did in the simulated run.

### Review fixes (2026-12-08)

- **Stale cleanup.** The transport writes an attachment record (the serial only) before each `usbipd attach` and removes it once the detach is confirmed. Every `run-hosting` start, with or without `--android`, detaches the phone named by a leftover container's label or by the record, keeps the record if the detach fails, and treats a damaged record as none. It leaves a phone alone while a live ADB container of another environment or isolation name holds the same serial, and an assignment alone is never evidence of a leftover. `src/android/attachmentRecord.ts`, `removeLeftoverAdbContainers` and `releaseRecordedPhone` in `src/android/adbContainers.ts`.
- **Rejected device.** The attempt keeps the bus ID it attached, in memory, and a failed verification detaches whatever is attached at that bus ID as well as the saved serial (`detachBusId` in `src/android/usbipd.ts`). No other device is touched, and a failed attach does not detach by bus ID.
- **Reset check.** The maintainer's claim holds in the Linux kernel source (`drivers/usb/core/hub.c`, v6.12). `usb_reset_and_verify_device()` calls `hub_port_init()` and then `descriptors_changed(udev, &descriptor, bos)`. That function returns 1 if the device descriptor differs from the stored one (which includes vendor, product and the serial string index), if a configuration or the BOS descriptor differs, or if the serial string read back differs from `udev->serial`. On a change the reset logs `device firmware changed` and takes the `re_enumerate` path, `hub_port_logical_disconnect()`, which removes the device and lets it be detected again with a new device number, so the watcher loses its node and the container is discarded. When nothing changed, the reset restores the configuration and returns 0 with the same `usb_device`, node and serial. The spec's reset sentence now says so. This is from reading the source, not from a reset on a physical phone, which ticket 22 still covers.
- The `usb:<serial>` label comparison in `adbCheck.ts` and the transport and setup comparisons now use `sameSerial`.
- **Test tier.** `tests/unit/android/usbPrograms.test.ts` no longer runs the shipped programs as child processes. `usbWatch.mjs` and `grantNode.mjs` now export their logic (`parseWatchArguments`, `watchDevice` with its streams, clock and exit passed in, and `grantNode` with the file system passed in) and run it only when started as the entry point, so `unit` calls them in-process, with a fake clock and a fake USB device node for the helper. `tests/proxy-stack/adbUsbPrograms.test.ts` runs each entry point from the real image, in the product's confinement, against a fake sysfs tree bind-mounted as the root: the list, `ok` then `lost`, each refusal and exit code, closing stdin, and the helper's refusals. The programs changed, so the ADB image name changed and `android-setup` must be rerun once. A missing node for the helper now exits 1 with a message instead of an uncaught exception. Prior art in `unit`: `tests/unit/guestSetup/windows/stepRunner.test.ts` runs the generated step wrapper in a real `powershell.exe`, and `tests/unit/guest/serialLog.test.ts` and `goldenBuildEvidence.test.ts` spawn `powershell.exe` as a fixture. Those are accepted, but they need a Windows interpreter and test a script `src` generates, or a fixture, not an image program, and none is a stated precedent for this tier rule.

### Second review round (2026-12-08)

- `acquire()` no longer takes an attached phone from another run. If the phone is attached and a live ADB container of another environment or isolation name holds the same serial (`isPhoneHeldElsewhere`, which cleanup shares through the same `heldElsewhere` rule in `adbContainers.ts`), it detaches and attaches nothing, writes no record, and throws `DeviceUnavailableError` with its own next action, so the state stays `waiting for phone`, uses no restarts and recovers by itself. A phone that no live container holds is detached and attached afresh as before. If Docker cannot answer, nothing is detached and it is an ordinary fault. The check is asked only about a phone that is already attached, and is injected (`heldElsewhere`) from `adbOptIn.ts`.
- **Not handled:** two runs that start at the same moment can still both see a phone that nobody holds yet and race, since neither container exists before the attach. No locking was built for that. The later attach detaches the earlier one, and the earlier run's watcher then reports the phone lost and it waits for the other to finish.
- `adbService.ts` had a raw NUL byte in the template literal that keys its printed-state check, so Git treated the file as binary. It is now the escape `
`.
