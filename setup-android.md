# Android phone access (ADB)

An optional feature for Windows guests. One USB phone, plugged into the host, can be used from an isolated Windows guest with the native `adb.exe`: discover it, run shell commands, read logcat, install an APK that exists only in the guest, and push and pull files. This doc takes you from a phone in your hand to the first `adb` command in the guest, then covers recovery and retirement.

Complete [setup-machine.md](setup-machine.md), [setup-environment.md](setup-environment.md) and the Windows part of [setup-guest.md](setup-guest.md#windows-guest) first. You can add a phone to an environment and guest that are already working.

## How it works, and what it grants

`run-hosting` can run an **ADB service** for one **assigned phone**. The ADB server runs in a dedicated Docker container on the host with no network. The guest reaches it through an SSH tunnel to a listener inside `run-hosting`, on the Internal-switch host address, port `15022`. The tunnel can reach that server and nothing else. The reasoning is in [ADR 0034](docs/adr/0034-adb-through-a-dedicated-ssh-listener.md), and the terms are in [GLOSSARY.md](GLOSSARY.md#android-access).

Three things to understand before you start:

- **ADB is off unless you ask for it, every time.** Each `run-hosting` start has ADB off. You opt in with `--android`, and it warns you to keep the phone offline. Stopping `run-hosting` closes everything. The assignment and its keys are kept for the next run.
- **Every guest on the selected Internal switch can use the phone.** Anyone in such a guest who holds the guest's tunnel key can run commands on the phone. Guests on other host networks (other `--isolation-name` values) and other host interfaces cannot. To give the phone to one guest only, give that guest its own isolation name. See [Limiting access to one guest](#limiting-access-to-one-guest).
- **The phone's own network is outside network policy.** A guest can run commands on the phone, so a phone with Wi-Fi or mobile data is a route around the proxy stack that susentorno can neither enforce against nor see. That is why you take it offline, keep it offline, and unplug it if it reconnects. Hosting warns you of this at every opt-in but does not wait for an answer, so a phone that has come back online is still served. Use a dedicated test phone, not your personal one.

## Prerequisites

This is the only part of susentorno that needs these, so they are not in the [host prerequisites](README.md#host-prerequisites).

- **`usbipd-win`** on the host, which shares the phone's USB connection with WSL 2. `android-setup` reports it if it is missing and suggests `winget install --exact dorssel.usbipd-win` from an elevated terminal. The release this feature was studied against is 5.3.0.
- **WSL 2 in NAT networking mode, running.** Docker Desktop's WSL 2 backend (already required) starts it. **Mirrored networking is refused**, because USB/IP can only be limited to the WSL path with NAT. `android-setup` says `mirrored networking is not supported`. NAT networking mode is WSL's default mode.
- **Docker running on the host**, and a host connection to `dl.google.com` and `gcr.io`: `android-setup` downloads Google's Android SDK Platform-Tools, checks them against pinned digests, and builds the ADB image locally. It prints the Android SDK license link (<https://developer.android.com/studio/terms>) first. Nothing is downloaded by the container or the guest.
- **The environment and host network** from the earlier setup docs, in the directory you run the commands from (the one containing `.susentorno`).
- **A Windows guest** that has the **Windows OpenSSH client** (the optional Windows feature, `ssh.exe`). An isolated guest cannot download it. Provisioning fails with the fix if it is missing. Linux guests are not supported.
- **An Android phone** you can dedicate to this, with a USB cable.

Commands take `--isolation-name <name>` to select a host network created with `create-host-network --isolation-name <name>`. Omit it for the default `susentorno-internal` network. Use the same value for every command below, and add it to the examples.

## Keep USB tethering off

USB tethering shares the phone's network connection with the computer it is plugged into, and it makes the phone appear to Windows as a different USB device that is not bound for sharing. **A guest can turn it on.** Even on a locked phone in airplane mode, a shell command run through the ADB service can switch the USB mode to tethering with no prompt, and can change **Default USB configuration** (the mode the phone starts when it is plugged in and unlocked) so that tethering starts again at the next unlock. That default stays set after the run and after the guest is gone.

Without tethering protection, Windows would get a network adapter from the phone, with a default route and the phone as a DNS server, and nothing would attach the phone to WSL. What susentorno does about it:

- `android-setup` adds one `usbipd-win` **AutoBind policy** for the USB port the phone is on, so that `usbipd attach` shares a device on that port without a prior bind and without elevation. While hosting, a phone with the assigned serial is attached whatever USB product it currently is, bound or not, so tethering is taken away from Windows within seconds. Every identity check stays: exactly one Windows device with that serial before the attach, the same serial on the Linux side after it, and a device with another serial on that port is never attached.
- The policy is kept by `usbipd-win`, by bus ID, and it stays until `android-setup --clear` or the assignment of a different phone removes it. A policy of yours that names a hardware ID as well as the port matches only that USB product, so it does not count as covering the port. `android-setup` removes only a policy it made, never one you added, and not one that another saved assignment in this environment still uses. A saved assignment of another susentorno environment on the same host is not visible to it, so if you use the same port from two environments, clearing one can remove the policy the other relies on; rerun `android-setup` in the other to add it again. If it cannot remove one it says so and gives the `usbipd policy remove` command. **While the policy exists, other programs on the host can attach a device plugged into that port to WSL without an elevated bind.** susentorno never uses the policy to decide which device is the phone.

What this does not remove: Windows has the phone's network connection until hosting attaches the phone, and nothing attaches it after hosting stops. A program on the phone can try to connect to services on the host over that adapter. Windows Firewall blocks inbound connections on it by default, as on the Internal switch, but an allow rule that is not tied to an interface, such as one for a development server, can apply to both. So:

- **Keep USB tethering off** on the phone.
- **Set "Default USB configuration" to "Charging phone only"** (Developer options), and remember that a guest can change both.
- **Unplug the phone when a run ends.** Before using the phone again with this or any other computer, check that default.
- **Use the same USB port**, or rerun `android-setup` after moving the phone to another one. The policy is for one port.
- If Windows asks what kind of network the phone's connection is, leave it as **Public**.

## Set up a phone

Do these in order. The order matters.

### 1. Enable USB debugging on the phone

Turn on Developer options, then **USB debugging** (Settings, usually under System or About phone). Do this **before** `android-setup`. Enabling USB debugging, or changing the phone's USB mode, can make it re-enumerate as a different USB device. `android-setup` binds the device it sees now, and adds a policy for its USB port that lets hosting attach it under another product, but doing this first avoids a window in which Windows has it. Windows may also show the phone under another serial, or none, until USB debugging is on, and `android-setup` can only assign a phone with a real serial.

If you change this later, rerun `android-setup` (see [Recovery](#recovery)).

### 2. Take the phone offline

Turn off Wi-Fi and mobile data (airplane mode with Wi-Fi left off is the usual way; removing the SIM is stricter). The phone must stay offline while ADB is enabled. susentorno cannot check or enforce this; it only warns you in step 5.

### 3. Plug the phone in, and unlock it

Plug it into the host and unlock the screen. Set **Default USB configuration** to **Charging phone only** and keep USB tethering off (see [Keep USB tethering off](#keep-usb-tethering-off)). Use the same USB port every time. Do not change the phone's USB mode afterwards: like enabling USB debugging, it can make the phone appear as a different USB device.

### 4. Assign the phone with `android-setup`

In an **Administrator** PowerShell on the host, from the environment directory:

```powershell
susentorno android-setup
```

It lists the connected USB devices that can be assigned and asks for a number:

```text
android-setup: connected USB devices that can be assigned:
  1) <description> (<vid:pid>) serial <serial>, bus <bus id>
Number of the phone to assign [1-1]
```

To skip the question (for a script, or when there is no terminal), pass the serial the list shows: `susentorno android-setup --serial <usb-serial>`.

What it does, in order, changing nothing until everything that can refuse has been checked: confirms `usbipd-win`, the WSL network and the one connected phone with that serial; downloads and verifies the Platform-Tools and builds the ADB image; binds the phone with `usbipd-win` (this needs the elevation); adds an AutoBind policy for the USB port the phone is on, once (a rerun adds none, and after a move to another port the earlier one is replaced); limits the `usbipd-win` firewall rule by address (any interface, the host's address on the WSL network as the local address, the WSL subnet as the remote address) and reads the effective rules back to confirm it; saves the assignment with its keys; and opens the host firewall for the ADB service on the Internal switch. You should end with:

```text
android-setup: assigned USB phone <serial> and created its keys.
  The host firewall admits guests to <internal switch host address>:15022.
  usbipd-win: bound: bus <bus id>. USB/IP (TCP 3240) is limited to the WSL network <subnet> (host address <address>), and the effective firewall rules were read back to confirm it.
  Added a usbipd AutoBind policy for USB port bus <bus id>, so hosting can attach the phone without a bind if it comes back as another USB product, such as with USB tethering on.
```

`android-setup` creates the assignment, a dedicated ADB key (the one you approve on the phone, kept apart from your own computer's), an SSH host key and the guest's tunnel key, all under `.susentorno/android`. That folder is outside every VM share and every folder the proxy mounts, and the environment's ignore file keeps it out of source control.

If it warns that `adb.exe` is running on the host, close it with `adb kill-server`. A host ADB server, Android Studio or a phone manager can hold the phone so it cannot be attached to WSL.

Rerunning it for the same phone is safe: it repairs the bind and firewall rules and keeps every key, so you need not approve the phone or provision guests again. Assigning a **different** phone replaces the assignment and every key, unbinds the old phone, and means guests must be provisioned again.

### 5. Start hosting with ADB enabled

In the environment directory on the host (a normal terminal is enough):

```powershell
susentorno run-hosting --android
```

`run-hosting` checks the setup before it starts anything, then warns you and carries on:

```text
run-hosting: WARNING — guests will be able to run commands on the USB phone <serial>, and its own network is outside network policy. Keep it offline, with Wi-Fi and mobile data off, for this run.
```

It asks nothing, so it starts the same way from a script. If the phone is not offline, stop `run-hosting` or unplug the phone. `--android` cannot be combined with `--no-forward`.

Once the listener is up you see `run-hosting: ADB service listening on <address>:15022`. The service then attaches the phone to WSL, checks it is the assigned phone, and reports its state, one line per change, starting with `run-hosting: ADB `. Repeats are not printed. Depending on the phone's state you see some of these:

```text
run-hosting: ADB waiting for phone (USB phone <serial>): <reason>. Reconnect it, and unlock it if needed. Access then returns by itself.
run-hosting: ADB awaiting authorization (USB phone <serial>). Unlock it and approve the ADB key.
run-hosting: ADB ready (USB phone <serial>). Guests on this Internal switch can use it. To end access, disconnect it or stop run-hosting.
```

The ADB service starts in the background, so a slow or missing phone never delays the proxy stack, and an ADB problem never stops it. A configuration problem, though, stops hosting from starting. See [Hosting refuses to start](#hosting-refuses-to-start).

### 6. Approve the key on the phone

While the line says `awaiting authorization`, unlock the phone and approve the "Allow USB debugging?" prompt. If Android offers to always allow this computer, accepting it spares you the prompt after each reattachment. The key being approved is susentorno's dedicated one, not your own computer's. The line changes to `ready`.

Hosting may stay in `awaiting authorization` until you do. You can provision the guest in the meantime.

### 7. Provision the guest

The guest needs the pinned `adb.exe`, a launcher, the tunnel key, the host's pinned SSH key and the endpoint settings. They live in `%LOCALAPPDATA%\susentorno-adb` of the guest user account. Provisioning does not need the phone to be connected or approved, and the key never appears in a command line, a log, or a VM share. Pick one.

- **A new guest, or one you are replaying.** `susentorno setup-guest-windows` provisions ADB in its phase G14 when the environment has an assignment for the isolation name. See [setup-guest.md](setup-guest.md#what-the-command-does). It does not need ADB to be enabled in that run. If `run-hosting --android` is not serving, G14 says so and names the command.
- **A guest that is already isolated.** In an **Administrator** PowerShell on the host, with `run-hosting --android` running for the same environment and isolation name:

  ```powershell
  susentorno android-setup-guest
  ```

  It asks for the Hyper-V VM name and the guest user account's name and password (masked). `--vm-name <name>` and `--guest-username <user>` skip the first two prompts. There is no password option. Before asking for the password it checks elevation, the environment, the assignment, that the ADB service is answering with this environment's keys, and that the VM is running with its single adapter on the selected Internal switch. It never moves, starts or stops the VM. It is safe to rerun, and files that already match are not sent again. It ends with the path of the launcher:

  ```text
  android-setup-guest: VM '<name>' is ready to use ADB. In the guest, run:
    C:\Users\<account>\AppData\Local\susentorno-adb\connect.cmd
    It opens the tunnel and prints the adb.exe command to use.
  ```

### 8. Run the launcher in the guest

In a terminal in the guest, as the guest user account:

```powershell
& "$env:LOCALAPPDATA\susentorno-adb\connect.cmd"
```

It opens the SSH tunnel in the background (or reuses a healthy one) and prints one line, the full `adb.exe` command to use:

```text
C:\Users\<account>\AppData\Local\susentorno-adb\platform-tools\adb.exe -H 127.0.0.1 -P 15037
```

Put that command in front of any `adb` subcommand:

```powershell
C:\Users\<account>\AppData\Local\susentorno-adb\platform-tools\adb.exe -H 127.0.0.1 -P 15037 devices
```

You should see exactly one device, the assigned phone, as `device`. If it says `unauthorized`, go back to step 6. Then `shell`, `logcat`, `install`, `push` and `pull` work as usual.

- Use the printed full path. The launcher does not change `PATH`, because a different `adb` version on the guest could reject the server's version and kill it.
- Use `127.0.0.1` literally. ADB treats `localhost` as local and may start a server there.
- With the tunnel down, the printed command fails and starts no server. If the path contains a space the launcher quotes it, and in PowerShell you also put `& ` in front.
- After a guest restart, or after `run-hosting` has been stopped and started again, run the launcher again: the tunnel is gone, and `adb` is refused until you do. No host action is needed beyond hosting being up.
- A guest's own ADB server on port `5037`, such as one for a guest-local emulator, is left alone.
- An established session survives an ordinary screen lock.

## Checking the chain from the host: `android-check`

When something is wrong, or to gather evidence after the phone is working, run this on the host, from the environment directory, while `run-hosting --android` is running. It needs no elevation and changes nothing:

```powershell
susentorno android-check
```

It checks Windows USB visibility, attachment to WSL, the current device node, that the ADB container holds exactly that node, the ADB authorization state, and a bounded `shell echo`. Each line is `PASS`, `FAIL` (it observed a mismatch) or `INCONCLUSIVE` (something it needed could not be observed), then an overall `Result:`. Only `PASS` exits zero.

```text
android-check: USB phone <serial> on the default host network
PASS         Container grant: the container holds only /dev/bus/usb/001/005, with group 20777 and no other device access
FAIL         ADB authorization: awaiting authorization: the phone has not approved this ADB key. Unlock the phone and approve it.
INCONCLUSIVE Shell echo: not checked: ADB authorization was FAIL
Result: FAIL
```

(This sample is trimmed to show the format. A full report has one line for each precondition and each check.)

- A check runs only if every earlier one passed. Later ones then read `not checked: <earlier check> was <result>`, so fix the first non-`PASS` line first.
- `INCONCLUSIVE` is not `FAIL`. It means the check could not tell, for example because `usbipd-win` is missing, Docker could not be read, or the phone was still connecting. Rerun after a few seconds.
- A phone that has not been approved yet is a `FAIL` at `ADB authorization`, not a fault in the chain.
- `Current node` fails with `but it offers no ADB interface, so USB debugging may be off (or its USB mode leaves ADB out)` when the Linux side lists the phone but it has no ADB interface. Turn on USB debugging in Developer options; hosting then serves it by itself.
- `Attachment to WSL` fails when Windows shows the phone but it is not attached to WSL. When the phone is bound but not attached, its text names a possible `cause is USB debugging being off: hosting detaches a phone that offers no ADB interface.` The hint applies to that bound-but-not-attached failure (a phone that is not bound either is told that USB tethering may be on, and to unplug it or turn tethering off, before it is told to rerun `android-setup`). Check USB debugging in Developer options, and read the run's ADB lines for what is stopping the attach. Debugging being off cannot be told from a USB mode that leaves ADB out, so both say "may be".
- If no ADB service answers, the first line says to start `run-hosting --android` and rerun.
- `android-check` observes the host side only. Whether the guest sees the phone is the `devices` command in step 8.

## Limiting access to one guest

Everything above applies to every guest on the Internal switch of the isolation name you chose, and susentorno has no per-guest rule inside one switch. To give the phone to one guest, make that guest the only one on its own host network:

1. `susentorno create-host-network --isolation-name <name>` (see [setup-machine.md](setup-machine.md)).
2. Create the guest and run `setup-guest-windows --isolation-name <name>` for it.
3. Pass the same `--isolation-name <name>` to `android-setup`, `run-hosting --android`, `android-setup-guest`, and `android-check`.

The assignment belongs to one environment and one isolation name, and the tunnel key is scoped to it. The host refuses guests on other isolation names and other host interfaces. If a second environment has also saved the same phone, only one `run-hosting` can hold the gateway ports and USB/IP attaches a phone to one client, so only one of them can use it at a time.

## Limits

- **Not supported:** `adb forward` and `adb reverse` (guest services that depend on them), tools that need the assigned phone on the default ADB port `5037`, USB passthrough into the guest, `fastboot` and bootloader flashing, Linux guests, more than one phone per assignment, wireless debugging, and per-guest authorization inside one Internal switch. A guest can use up the service's restarts with `adb kill-server`, which ends ADB access for that Internal switch and nothing else (see `service stopped` below).
- **Mirrored WSL networking is refused.** Use NAT.
- **After updating or switching susentorno, rerun `android-setup`.** The ADB image's name depends on the susentorno version and the pinned Platform-Tools, so a different build does not find the earlier image. Rerunning for the same phone keeps its keys and builds the new image. If the pinned Platform-Tools changed, also rerun `android-setup-guest` or replay guest setup to refresh the guest's `adb.exe`. Matching files are skipped.
- **What the `usbipd-win` firewall rule admits.** `android-setup` sets the rule to any interface, with the host's address on the WSL network as the local address and the WSL subnet (for example `172.30.224.0/20`, read from the WSL adapter) as the remote address. It is not tied to the WSL adapter, because Windows stores an adapter as an interface GUID and a reboot can give the WSL adapter a new GUID with the same name and address. A rule tied to the old GUID admits nothing, which is the failure this avoids. A guest on the Internal switch cannot use the rule: its own address is outside the WSL subnet, and replies to a WSL address go to the WSL adapter, not the guest (checked with a real guest). `run-hosting --android` checks the effective rules on every start and changes none, so it needs no elevation for USB/IP. There are two refusals. **Too wide** means a rule admits more than the WSL subnet, for example after a `usbipd-win` upgrade or reinstall restored the installer's `LocalSubnet` scope, or another rule admits TCP 3240; rerun `android-setup`, and remove other wider rules in Windows Firewall yourself. **Out of date** (`the USB/IP firewall rule is out of date: ... no longer match the current WSL network`) means the rule was set for a different WSL address or subnet (including a smaller one, such as a `/20` rule after the WSL subnet grew to `/19`), or is in the earlier form tied to the WSL adapter; rerun `android-setup`, which converts it and keeps the assignment's keys. A rerun is needed only in these cases, not after an ordinary reboot.
- **Uploads run a command that does nothing on the phone.** `usbipd-win` can lose the end of a USB transfer, which would freeze `adb push` and `adb install` ([usbipd-win #924](https://github.com/dorssel/usbipd-win/issues/924)). When an upload makes no progress for 100 ms, the ADB service runs `true` on the phone, which gets it moving again. You may see these commands in the phone's logs, and a slow upload can pause briefly.
- **Other Windows programs can hold the phone.** A running host `adb.exe` server, Android Studio, or a phone manager can have the phone open, and then it cannot be attached to WSL. Hosting reports `waiting for phone`, quoting the line of `usbipd`'s error text that names the cause if there is one, and keeps trying, so closing the program (or `adb kill-server` on the host) is enough: access returns by itself in the same run. While hosting is stopped Windows has the phone again, and if a host `adb` touches it the phone asks to allow that computer's key: tap **Don't allow**. `usbipd-win` does not take the phone from Windows when it is bound, so this is expected at the attach, in `run-hosting`'s output.
- **While the phone is attached, Windows cannot use it.** The ADB service attaches it to WSL for the whole enabled run. File transfer, Android Studio and a host `adb` will not see it until the run stops or you unplug it, when it is detached.
- **The phone must have a real USB serial** to be assigned, and a serial that matches on the Windows and Linux sides to be served.
- **Only one environment runs at a time.** Starting any environment replaces whichever proxy was running (see the [README](README.md#network-topology)).
- A `run-hosting` that is killed rather than stopped can leave its ADB container behind, or the phone attached with no container at all. Before it attaches a phone, hosting saves the phone's serial (and nothing else) in `.susentorno/android/attached`, and it removes that record once the detach is confirmed. The next `run-hosting` for the same environment and isolation name, with or without `--android`, removes the container and detaches the phone the container or the record names. It keeps the record if the detach fails and tries again at the next start. It never detaches a phone because an assignment names it, and leaves one alone while a running ADB container of another environment or isolation name holds the same serial.
- `android-setup` also has an `--emulator-endpoint` option. It exists for susentorno's own tests and is not covered here.

## Recovery

Each row gives where you see the message, what it says, and what to do. Quoted text is what the commands print. `<...>` is filled in.

| Where | What it says | What to do |
| --- | --- | --- |
| Guest launcher | `cannot reach the ADB service at <address>:15022 (...)` | On the host, check that `susentorno run-hosting --android` is running for this guest's environment and isolation name, then rerun the launcher. |
| Guest launcher | `port 15037 on 127.0.0.1 is in use by another process (<name>, process ID <n>). Free the port, then rerun the launcher.` (or `... is in use or reserved. Free it, then rerun the launcher.`) | Stop the process that holds the port, or free it, then rerun the launcher. |
| Guest launcher | `the ADB service at <address> does not match this guest's keys` | On the host run `susentorno android-setup-guest` for this VM, then rerun the launcher. This is what a replaced assignment, or hosting for another environment, looks like. |
| Guest launcher | `the tunnel is open, but the host is not serving a device right now. The output of run-hosting on the host says why.` | Read the `ADB` lines in the `run-hosting` terminal and act on them as below. |
| Guest launcher | `the Windows OpenSSH client is missing` | Add the Windows OpenSSH client to the guest, then rerun. |
| `run-hosting` | `ADB waiting for phone (USB phone <serial>): <reason>. Reconnect it, and unlock it if needed. Access then returns by itself.` | Plug the assigned phone in and unlock it. The reason says what hosting saw, for example `no connected USB device has the serial <serial>`. Hosting looks for it every few seconds and restores access in the same run, so you do not restart anything. |
| `run-hosting` | `ADB waiting for phone ...: the phone is connected but not shared over USB/IP, and no usbipd policy covers its USB port. USB tethering may be on, which makes the phone appear as another USB device. Unplug the phone, or turn USB tethering off on it. If it stays like this, or the phone is on another USB port, run 'susentorno android-setup' to share it again. Access then returns by itself.` | The phone is neither bound nor covered by the policy, for example because tethering made it another USB device on a different USB port. Unplug the phone, or turn USB tethering off on it, and check **Default USB configuration** is "Charging phone only". Windows may have a network adapter from the phone until then. If that does not help, or you moved the phone to another USB port, run `susentorno android-setup` (with the same `--isolation-name`) in an elevated terminal. It keeps the keys. Hosting waits for the phone and does not use its restarts for this. |
| `run-hosting` | `ADB waiting for phone ...: the phone is attached to WSL and a running ADB container of another environment or host network holds it. Another susentorno run on this host is serving this phone. Stop that run (or its ADB access). Access then returns here by itself.` | Two runs assigned the same phone. This one does not take it from the other. Stop the other `run-hosting`, or restart it without `--android`, and this run picks the phone up within a few seconds. |
| `run-hosting` | `ADB waiting for phone ...: the attachment closed as soon as it was made. This can happen just after the phone reboots or USB debugging changes. No action is needed: hosting tries again by itself. Reconnect the phone if this keeps happening.` | Usually nothing: the next attempt, a few seconds later, normally holds and hosting reaches `ready` in the same run. It never uses a restart for this. If the line keeps coming back, unplug and reconnect the phone. |
| `run-hosting` | `ADB waiting for phone ...: Windows stopped listing the phone while it was being attached. Hosting tries again by itself. Reconnect the phone if this keeps happening.` | Usually nothing: hosting tries again a few seconds later, and never uses a restart for this. If the phone really is unplugged, the next try says `no connected USB device has the serial <serial>`: plug it in. If the line keeps coming back, unplug and reconnect the phone. |
| `run-hosting` | `ADB waiting for phone ...: the phone is attached but offers no ADB interface, so USB debugging may be off, or its USB mode may leave ADB out. Turn on USB debugging in Developer options on the phone. Access then returns by itself.` | Turn on USB debugging in Developer options, and set the USB mode to file transfer if it is on charging only. Hosting detached the phone and grants it nothing until it offers an ADB interface. It looks again every few seconds, never uses its restarts for this, and reaches `ready` in the same run. |
| `android-check` | `Attachment to WSL`: `Windows shows the phone but it is not attached to WSL. The run attaches it. One possible cause is USB debugging being off: hosting detaches a phone that offers no ADB interface. Check USB debugging in Developer options, and read the run's ADB lines for what is stopping the attach.` | Turn on USB debugging in Developer options (and set the USB mode to file transfer if it is on charging only), then read the `ADB` lines in the `run-hosting` terminal. Debugging being off cannot be told from a USB mode that leaves ADB out, so the text says "may be". If the phone is not bound either, the text is `Windows shows the phone but it is not attached to WSL, and it is not bound either. USB tethering may be on, which makes the phone appear as another USB device. Unplug the phone, or turn USB tethering off on it. If it stays like this, or the phone is on another USB port, run 'susentorno android-setup' to bind it again; the run then attaches it.` Do that: unplug the phone or turn tethering off, and rerun `android-setup` if it stays so or the phone moved to another USB port. |
| `run-hosting` | `ADB phone unverified (USB phone <serial>): <reason>. Reconnect the assigned phone, and unlock it if needed. Access then returns by itself.` | Hosting could not show that what is plugged in is the assigned phone, for example two devices have the serial, or Windows shows a device attached but no device with the assigned serial appeared, or it moved while being prepared. It attaches nothing until it can. Unplug other phones and reconnect the assigned one. |
| `run-hosting` | `ADB awaiting authorization (USB phone <serial>). Unlock it and approve the ADB key.` In the guest, `adb devices` shows `unauthorized`. | Unlock the phone and approve the prompt, then run `devices` again. |
| `run-hosting` | `ADB service failed, retrying (USB phone <serial>): <reason>. No action is needed yet.` | Wait. It restarts up to five times, waiting 1, 5, 15, 30 and then 60 seconds. A phone that is missing or unapproved never uses these. If the same reason keeps coming back, fix it now rather than waiting for `service stopped`. |
| `run-hosting` | `ADB service stopped (USB phone <serial>): failing component: <component>. It failed <n> times in a row. Last error: <reason>. Fix this, then restart run-hosting with --android.` | Retries are used up, and ADB stays off until you restart. Read the reason, fix it, then stop and start `run-hosting --android`. The line names the failing component: `cleaning up an earlier ADB container`, `starting the ADB container` (the container itself and preparing the phone), `attaching the phone` (`usbipd attach` failed for a reason other than a missing or held phone, for example `WSL usbip: error: tcp connect`), `the ADB server`, or `removing the ADB container`. The last error says what went wrong in it. The count of restarts resets after the phone has stayed `ready` for 5 minutes without a break. |
| `run-hosting` | `ADB service stopped (USB phone <serial>): failing component: the ADB image. the ADB image susentorno-adb:<version> is not built. Run 'susentorno android-setup --isolation-name <name>' to build it (a susentorno update changes the image).` This only happens if the image goes missing after `run-hosting` started. It stops at once and does not use the retries. | Run the command it names, then restart `run-hosting --android`. If Docker cannot be asked at all, the line is `service failed, retrying` with `could not check for the ADB image`. Start Docker. |
| `run-hosting` | `ADB waiting for phone ...: the phone is in use by another Windows program: <usbipd's line naming the cause, for example WSL usbip: error: Attach Request for 1-1 failed - Device busy (exported)>. Close that program (a host adb.exe server, for example with `adb kill-server`, Android Studio, or a phone manager). Access then returns by itself.` | Close the other program. If `usbipd` gave no `Device busy` line, the message quotes nothing from it. Hosting keeps trying every few seconds and never uses its restarts for this, so it reaches `ready` in the same run once the program lets go. |
| `run-hosting` | `usbipd could not attach bus ID <id> (exit <n>): <usbipd's error and warning lines>. If another Windows program has the phone open ... close it.` (inside a `failed, retrying` line, and `service stopped` names `attaching the phone`) | The attach failed for a reason other than a held or missing phone, so it uses the restarts. Read the quoted `usbipd` text, for example `WSL usbip: error: tcp connect` means the USB/IP firewall rule or WSL network needs repair: rerun `android-setup`. |

### Hosting refuses to start

These stop `run-hosting --android` before anything starts, each naming the fix. Plain `run-hosting` is not affected.

| It says | What to do |
| --- | --- |
| `--android needs an assigned device, and none is saved for this host network. Run 'susentorno android-setup' first.` | Run `android-setup` in the environment directory, with the same `--isolation-name`. |
| `usbipd-win is not installed.` | Install it, as an administrator, then run `android-setup`. |
| `USB/IP is not confirmed to be limited to the WSL network (<detail>). Rerun 'susentorno android-setup' to narrow it, or remove the wider rules in Windows Firewall.` | A rule admits more than the WSL subnet. Rerun `android-setup`. A `usbipd-win` upgrade is the usual cause. |
| `The USB/IP firewall rules could not be read because access was denied (<detail>). Start run-hosting from an elevated (Administrator) terminal.` | Windows refused to show the firewall rules. Normally `run-hosting` reads them without elevation, so this means something on the host restricts that read. Start `run-hosting` from an elevated terminal. |
| `The USB/IP firewall rule is out of date: '<name>' no longer match the current WSL network (<address> on <subnet>). Rerun 'susentorno android-setup' to update it.` | The WSL address or subnet changed, or the rule is in the earlier adapter-limited form. Rerun `android-setup`; it keeps the keys. |
| `the firewall rule '<name>' is missing` (or `is not limited to guests reaching <address> on this host network`, or `could not be checked`). `Rerun 'susentorno android-setup' to repair it.` | Rerun `android-setup`. Recreating the host network (`delete-host-network`) removes the rule, so rerun it afterwards too. |
| `the ADB image susentorno-adb:<version> is not built. Run 'susentorno android-setup --isolation-name <name>' to build it (a susentorno update changes the image)` (or `could not check for the ADB image ...` when Docker does not answer) | Run the command it names, or start Docker. This is what a susentorno update looks like. |
| `--android cannot be combined with --no-forward ...` | Drop one of them. |
| `the saved assignment at <file> is damaged. Run 'susentorno android-setup --clear', then assign the device again.` | Do as it says. `setup-guest-windows` also refuses a damaged assignment, before asking for a password. |

## Retire a phone

To stop using a phone for good, or to hand it back. Do these in order.

1. **Unplug the phone.** This cuts access at once. An enabled run could otherwise reattach the same verified phone.
2. **Stop `run-hosting`** (Ctrl-C in its terminal) and confirm it has exited. Stopping hosting closes active forwards and the listener, removes the ADB container and releases the USB attachment. If it is slow to stop, keep the phone unplugged.
3. **Clear the assignment.** In an **Administrator** PowerShell in the environment directory, with the same `--isolation-name`:

   ```powershell
   susentorno android-setup --clear
   ```

   This removes the saved assignment and its keys, the ADB firewall rule, the `usbipd-win` bind, and the AutoBind policy it made (not one you added, and not one that another saved assignment in this environment still uses). It works with the phone unplugged. It says `cleared the assignment and its keys.` and, if the phone had a bind, that it removed it, and that it `removed the AutoBind policy <guid> that android-setup had made for the phone's USB port.` (or `kept the AutoBind policy <guid>: another saved assignment in this environment still relies on it.`). If it cannot remove the policy it fails and prints `Run 'usbipd policy remove --guid <guid>' in an elevated terminal.` If a killed `run-hosting` left the phone attached, it also detaches it (`detached USB phone <serial> from WSL, which an earlier run-hosting had left attached.`). If that fails it says so and keeps the record, and the next `run-hosting` start tries again.

   **It tells you about the endpoint only when it is not down.** If it prints `the ADB endpoint on port 15022 is still listening.` (or `could not confirm that the ADB endpoint on port 15022 is down.`) followed by `Keep the phone unplugged until it is down: stop run-hosting, then rerun 'android-setup --clear' to check.`, do that. If it prints nothing about the endpoint, it found it down.

4. **Replay guest setup**, so the guest drops its ADB files. Run `susentorno setup-guest-windows` again for each guest you provisioned. With no assignment for the isolation name, its phase G14 closes the tunnel and removes `%LOCALAPPDATA%\susentorno-adb`, including the tunnel key, and says so if it removed anything. This is the full replay described in [setup-guest.md](setup-guest.md#rerunning-is-a-replay), not a quick command. Nothing on the host accepts the old key once the assignment is cleared.
5. **Optionally, on the phone: Revoke USB debugging authorizations** (Developer options). This removes the trust the phone gave the dedicated ADB key. **It also removes the trust the phone gave every other computer you have approved**, such as your own development machine, which will then prompt again. The host's dedicated key is deleted by `--clear` anyway, so this is only worth doing if you want the phone to forget its approvals. Turning USB debugging off is the other option.

Clearing the assignment does not end an enabled run, and a run that is still up still serves the old assignment. That is why steps 1 and 2 come first.

## What is on the host

- `.susentorno/android`: the assignment and its keys, per isolation name, and while a phone is attached the record of its serial. Outside every VM share.
- The Platform-Tools archives, cached under the home directory, and the `susentorno-adb:<version>` Docker image built from them.
- A Windows Firewall rule for `15022`, scoped to the Internal-switch interface, its host address, the port and the dedicated `node.exe` copy, created by `android-setup` and removed by `--clear` or `delete-host-network`. The narrowed `usbipd-win` rule for TCP `3240`, which `--clear` leaves narrowed. A `usbipd-win` AutoBind policy for the phone's USB port, made by `android-setup` and removed by `--clear`; its GUID is recorded in `.susentorno/android` beside the assignment.
- While enabled: the ADB container, the SSH listener on `<Internal-switch host address>:15022`, and the phone's attachment to WSL. Nothing listens on `15022` in a run without `--android`.
