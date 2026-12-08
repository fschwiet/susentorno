# 11: Run a confined ADB server against the assigned emulator

**What to build:** `android-setup` also prepares a pinned ADB server on the host. A confined container with no network then runs that server and sees exactly the assigned emulator, reached only through fixed relays.

**Blocked by:** 09 (Save and clear an assignment with `android-setup`)

**Status:** ready-for-review

- [x] `android-setup` downloads the Windows and Linux Platform-Tools archives for one pinned release, checks both against SHA-256 digests in source, caches them in host-controlled storage, and builds the ADB image locally. It shows where to find the Android SDK license first.
- [x] A digest mismatch or missing Docker fails setup with its fix and leaves an earlier assignment working. A rerun reuses verified archives.
- [x] The assignment gains a dedicated ADB key pair, with the same keep and replace rules as the other keys.
- [x] The container matches the spec's Container section: no network, non-root, no capabilities, no privilege escalation, read-only root filesystem, no Docker restart policy. Its only host mount is the ADB key files, read-only.
- [x] The server uses only the dedicated key and never generates another.
- [x] The host reaches the server's private socket through one fixed program run with `docker exec -i` per connection. No host port is opened, and relayed data never becomes a process argument.
- [x] With an emulator assignment, a second fixed relay connects the container's own loopback to the emulator's endpoint. The container gets no device node.
- [x] How the device reaches the container is a replaceable part, so ticket 19 can add USB without changing the server, host relay, or confinement.
- [x] `proxy-stack` tests start the container with a stub device endpoint. From inside it, host services, peer containers, the LAN, and the internet are unreachable. `adb connect` reaches nothing, and `adb forward` creates no reachable host listener.
- [x] The ticket records a manual run against a real emulator in which the server lists exactly one device and answers a shell command through the host relay.

## Comments

### Manual run against a real emulator

Run on 2026-12-07 with Windows 10.0.26300, Docker Engine 29.9.2, and the `Pixel_6` virtual device (API 35, Google APIs), cold booted with `-read-only -no-snapshot -no-window -accel on` and put in airplane mode. The environment was a throwaway one using the `test` isolation name.

`android-setup --isolation-name test --emulator-endpoint 127.0.0.1:5555` downloaded both archives, built the image, and saved the assignment. A rerun kept the keys. A temporary script, since deleted, then called `startAdbServer` and offered its `openConnection()` on a loopback port, so that the pinned Windows `adb.exe` could use the host relay. No other ADB server was running on the host:

```text
> adb.exe -H 127.0.0.1 -P 15999 devices
List of devices attached
emulator-5554   device

> adb.exe -H 127.0.0.1 -P 15999 shell "echo hello-from-emulator; getprop ro.product.model; getprop ro.build.version.sdk; settings get global airplane_mode_on"
hello-from-emulator
sdk_gphone64_x86_64
35
1
```

- A 64 MiB file was pushed, then pulled 12 times. Every copy matched.
- An earlier version of the relay sometimes cut a pull short, in 3 of the first 14. Its output pipe is non-blocking, and Node's file stream gives up on one that stays full. The relays now use a socket for it, and a `proxy-stack` test with a client that stops reading covers this.
- Stopping the emulator ended the server with `component: 'device'`, and closing it removed the container.
- This image does not enforce ADB authorization, so the run does not show the key being approved. The `proxy-stack` stub does enforce it: the server signed with the dedicated key only, then offered that key's public half.

### For later tickets

- `startAdbServer` (`src/android/adbServer.ts`) is one attempt: it acquires the device, starts a container, and connects them. When `ended` resolves, close it and start another. It names `device` or `server` as the cause, so ticket 13 can keep a missing device out of the retry budget. An absent device is a `DeviceUnavailableError` and starts no container.
- `DeviceTransport` (`src/android/deviceTransport.ts`) is the replaceable part. Ticket 19 returns a `grant` with the verified node and its group. Acquiring comes before the container exists, and a container is never reused after a loss, as ticket 10 found necessary.
- ADB containers carry the `susentorno.environment` and `susentorno.adb-device` labels. The second is `usb:<serial>` or `emulator:<host>:<port>`.
- The image is named after its contents. After an upgrade that changes it, `startAdbServer` asks for `android-setup` to be rerun.
- The verified archives are cached in `.susentorno-host/platform-tools` in the user's home directory, shared by every environment. `--clear` leaves them and the image in place.
- An assignment saved by ticket 09 has no ADB key. It is reported as damaged, with `--clear` as the fix.
- The emulator started a host ADB server on port `5037` about two seconds after it finished booting. Ticket 15 has to stop that one too, not only the one its probe starts.

### Platform-Tools and base image

- Release 37.0.3. Both archives matched the size and SHA-1 in Google's `repository2-3.xml` before their SHA-256 digests were pinned.
- The base image is Google's distroless Node image, pinned by digest. It has no shell or package manager, and the build installs nothing.
- The container names Docker's built-in seccomp profile explicitly. `adb connect` also accepts vsock addresses, which `--network none` does not cover and that profile denies.

### Test result

`pnpm test:proxy-stack` has one failure outside this ticket: `allowlistEnforcement.test.ts` expects the real `archive.ubuntu.com` to answer on port 80. That day it returned 403 to this host, including to a plain `curl` with no proxy stack running.
