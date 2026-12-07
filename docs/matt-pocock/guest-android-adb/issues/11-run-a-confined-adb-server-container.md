# 11: Run a confined ADB server against the assigned emulator

**What to build:** `android-setup` also prepares a pinned ADB server on the host. A confined container with no network then runs that server and sees exactly the assigned emulator, reached only through fixed relays.

**Blocked by:** 09 (Save and clear an assignment with `android-setup`)

**Status:** ready-for-agent

- [ ] `android-setup` downloads the Windows and Linux Platform-Tools archives for one pinned release, checks both against SHA-256 digests in source, caches them in host-controlled storage, and builds the ADB image locally. It shows where to find the Android SDK license first.
- [ ] A digest mismatch or missing Docker fails setup with its fix and leaves an earlier assignment working. A rerun reuses verified archives.
- [ ] The assignment gains a dedicated ADB key pair, with the same keep and replace rules as the other keys.
- [ ] The container matches the spec's Container section: no network, non-root, no capabilities, no privilege escalation, read-only root filesystem, no Docker restart policy. Its only host mount is the ADB key files, read-only.
- [ ] The server uses only the dedicated key and never generates another.
- [ ] The host reaches the server's private socket through one fixed program run with `docker exec -i` per connection. No host port is opened, and relayed data never becomes a process argument.
- [ ] With an emulator assignment, a second fixed relay connects the container's own loopback to the emulator's endpoint. The container gets no device node.
- [ ] How the device reaches the container is a replaceable part, so ticket 19 can add USB without changing the server, host relay, or confinement.
- [ ] `proxy-stack` tests start the container with a stub device endpoint. From inside it, host services, peer containers, the LAN, and the internet are unreachable. `adb connect` reaches nothing, and `adb forward` creates no reachable host listener.
- [ ] The ticket records a manual run against a real emulator in which the server lists exactly one device and answers a shell command through the host relay.
