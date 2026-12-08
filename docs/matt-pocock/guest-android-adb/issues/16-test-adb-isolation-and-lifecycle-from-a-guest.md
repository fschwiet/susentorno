# 16: Test ADB isolation and lifecycle from a disposable guest

**What to build:** The opt-in guest test also proves what a guest cannot do, and that access ends when it should.

**Blocked by:** 13 (Report ADB state and recover from faults), 15 (Test the ADB workflows from a disposable guest)

**Status:** ready-for-review

- [x] From the authorized switch, raw ADB to the SSH port, a wrong key, an SSH session, and forwarding to another destination all fail. The proxy stack still serves afterwards.
- [x] The same guest's adapter is moved to a second test Internal switch and its attachment is confirmed. The listener is unreachable with the valid key, and that switch's host address exposes no ADB endpoint. After moving back, a connection succeeds.
- [x] Disconnecting the emulator cuts device access while the proxy stack serves. Reconnecting it restores access in the same run.
- [x] Stopping hosting closes an active forward while the emulator is still running.
- [x] With the tunnel down, the printed command fails, starts no ADB server, and does not use port `5037`.
- [x] Restarting hosting without `--android` exposes no ADB listener.
- [x] After `android-setup --clear`, `run-hosting --android` refuses to start.
- [x] The residue sweep covers the second isolation name, including after an aborted run.
- [x] Only one guest VM is used, because the development machine lacks memory for two.

## Comments

### Passing runs

Run on 2026-12-08 with Windows 10.0.26300 and the `Pixel_6` virtual device (API 35), from an elevated PowerShell with `SUSENTORNO_ANDROID_AVD` set.

- `pnpm test:guest windowsAdb`: 23 of 23 tests passed, in 1408 s (23 min 28 s), and again in 1384 s on a second run. The emulator boots twice in a run.
- `pnpm format:check`, `lint`, `typecheck`, `test:unit` (1720 tests), `build`, `test:cli` (1 min 21 s), `test:host-network` (5 min 9 s) and `test:proxy-stack` (3 min 47 s) all pass.
- The whole `guest` tier, in 61 min 48 s: `windowsAdb` and four other files passed, and 6 of 17 tests in `phases.test.ts` failed. The Ubuntu guest took about 97 seconds to shut down, held up by a `multipathd` stop job, and `vmReconcile` gave up waiting for `Off`. The tests that follow in that file then ran against a stopped guest and returned empty output: the default route, resolver, the `:443` trusted-CA test, the dropped `:443` connection and the `:80` default-deny 403. It is not caused by this ticket, and it is left unfixed.

### What each check proves

Every refusal is paired with the valid key reaching the ADB server through the same probe, and with a request that only the proxy stack can answer (the default-deny 403).

- Raw ADB to the SSH port connects and is answered with the `SSH-2.0` banner, never `OKAY`. The same request through the tunnel returns `OKAY`.
- A key made in the guest and never enrolled gets `Permission denied (publickey)` with exit 255, and no host key or timeout error.
- An SSH command, an `sftp` subsystem and a reverse forward are refused. The first two fail at the channel (`administratively prohibited`) and not at authentication. The third logs `remote port forwarding failed`.
- Forwarding to another relay port, the host loopback, a service of the host and an unknown name is refused. ssh authenticates and listens, then the channel fails with `open failed`, so a dead tunnel would look different.
- Moving the one adapter to the Internal switch of `adb-other`: the VM's switch is read back from Hyper-V, and the guest takes a static address there. The host answers ARP for its address on that switch with the MAC of its adapter on it. The valid key then times out connecting to the first switch's address, with no authentication or host key error. The second switch's host address accepts no connection on the SSH port, `15037` or `5037`. After moving back, the guest renews its lease, and the launcher, `adb devices` and the boot marker work again.
- With the emulator stopped, `adb devices` lists no device and `adb shell` fails, while the SSH banner and the proxy stack still answer. After the emulator boots again (a new marker), the same ssh process serves the new device.
- With a `logcat` open and a line streamed through it, stopping hosting ends `logcat` and ssh, the listener is gone and the emulator still runs. The boot marker later matches, so it was never restarted.
- With hosting down, the printed command fails and names `127.0.0.1:15037`, and the guest's ADB processes and listening ports are as before: only the guest's own server on `5037`.
- Hosting restarted without `--android` prints no ADB line, opens no listener, leaves no container, and the launcher says it cannot reach the service. The assignment is still saved. Restarted with `--android`, it serves the same emulator.
- After `android-setup --clear`, `run-hosting --android` exits nonzero and names `android-setup`, with no listener and no new container.

### Choices

- `startProxyStack` has a `reuseEnvironment` option, and `runHostingToExit` runs a start that is expected to be refused.
- The second isolation name is `adb-other`, in `TEST_ISOLATION_NAMES`. The startup and teardown sweeps cover both names, deleting their host networks after their VMs. The test creates the second host network itself.
- The sweep also removes an Envoy container left by a killed runner. It only touches containers whose environment label is the test environment, so a developer's own environment keeps its container.
- The harness ends hosting with `taskkill /f`, since Windows has no signal that reaches it, so an ADB container is left until the next start removes it. A graceful removal is covered by `unit` tests and the manual runs of tickets 12 and 13, not here.

### Aborted run

The runner was killed once the VM was attached to the second switch. It left the VM running on `susentorno-adb-other-internal`, both test host networks and their firewall rules, the ADB and Envoy containers and the assignment. The next run (variable unset, 72 s) removed all of it: no VM, no test switch or firewall rule, no container, no emulator process, and an empty `android` folder.

### Left on the host

`test-results/golden-evidence-hang1` holds the evidence of the first Ubuntu golden build, which hung at `configure_apt/cmd-in-target`. The second build, 19 minutes, succeeded. The caches `.image-cache`, `test-results/android-home` and the `susentorno-adb` image remain, as does `.image-cache/old-ubuntu-golden`'s absence, since it was deleted at the user's request.
