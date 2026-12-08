# 12: Serve the assigned device from `run-hosting --android`

**What to build:** An operator starts `run-hosting --android`, confirms the phone is offline, and an SSH client holding the forwarding key can reach the ADB server through a tunnel on the Internal-switch address. Without the flag, hosting behaves exactly as it does today.

**Blocked by:** 11 (Run a confined ADB server against the assigned emulator)

**Status:** ready-for-review

- [x] ADB is off unless `--android` is given. The offline confirmation is a prompt, or `--android-phone-offline`. With neither a terminal nor the flag, startup fails.
- [x] Startup is refused with the fix named for a missing assignment, a missing or wrongly scoped firewall rule, or `--android` with `--no-forward`.
- [x] One ADB service module owns the container, relay, and SSH listener. `run-hosting` only starts it, prints what it reports, and closes it. USB, container, and clock dependencies are injected so tests can fake them.
- [x] The listener runs in the hosting process using `ssh2` and binds only to the Internal-switch host address on port `15022`.
- [x] Only the enrolled public key is accepted, checked on both the key probe and the signed request.
- [x] A direct TCP channel is accepted only for the one fixed destination, and no guest-supplied address is ever dialled. Sessions, reverse forwarding, Unix-socket forwarding, and all other requests are rejected.
- [x] Unauthenticated connections, authentication time, and concurrent channels are limited.
- [x] Malformed or abruptly closed connections, channel errors, and relay process failures never reach the process-wide uncaught exception handler. Hosting keeps serving.
- [x] Channel requests are refused while the server is unavailable, and the listener stays up.
- [x] Stopping hosting closes active forwards and the listener and removes the ADB container.
- [x] `unit` tests use a real SSH client against the listener for accepted and rejected keys, each rejected request type, the limits, and malformed input. `cli` tests cover the startup refusals.
- [x] The ticket records a manual run on the host in which the pinned `adb.exe` uses an SSH forward to list the emulator and run a shell command.

## Comments

### Manual run on the host

Run on 2026-12-07 with Windows 10.0.26300, OpenSSH for Windows 9.5p2, and the `Pixel_6` virtual device (API 35), cold booted with `-read-only -no-snapshot -no-window -accel on` and put in airplane mode. The environment was a throwaway one using the `test` isolation name, with the test policy lists. No ADB server was running on the host, and the client ran on the host, not in a guest.

Before `android-setup`, `run-hosting --android` refused to start and named the setup command. Afterwards:

```text
run-hosting: ADB service listening on 192.168.187.1:15022
run-hosting: guests on this Internal switch can now use ADB with the emulator at 127.0.0.1:5555.

> ssh.exe -N -L 127.0.0.1:15037:susentorno-adb:5037 adb@192.168.187.1   (pinned host key, forwarding key)
> adb.exe -H 127.0.0.1 -P 15037 devices
List of devices attached
emulator-5554   device

> adb.exe -H 127.0.0.1 -P 15037 shell "echo hello-through-ssh; getprop ro.product.model; getprop ro.build.version.sdk; settings get global airplane_mode_on"
hello-through-ssh
sdk_gphone64_x86_64
35
1
```

- Port `15022` was bound on the Internal-switch address only. A 64 MiB file survived push and pull unchanged.
- `ssh.exe` was refused a command, a reverse forward, another destination, and another key. The proxy stack still answered.
- Stopping hosting during `adb logcat` ended logcat and the tunnel, removed the ADB container, and exited 0 in about two seconds. With the tunnel down, the same `adb.exe` command failed and started no server.
- The stop was raised inside the hosting process by a temporary script that called its `SIGINT` handler. A real Ctrl-C at a console was not tried.
- The run used `--android-phone-offline`. The prompt is covered by `unit` tests only, not by a manual run.
- A run without `--android` had no listener on `15022` and no ADB container.
- Reading the firewall rule was confirmed to work from a process without elevation.

### What the listener has to guard against

`ssh2` leaves these to its caller. A first version without guards failed the tests for the first three. The last was found by reading its source:

- A channel opened with a packet size of zero hangs the whole process on the first write.
- Writes are reported as done without waiting for the socket, so a guest that stops reading makes the host buffer without limit. Starting a key exchange and never finishing it has the same effect.
- The channel window is not enforced on what the guest sends.
- After a protocol error the socket is only half-closed.

The limits are in `ADB_SSH_LIMITS`: 32 connections, 8 of them unauthenticated, 20 seconds and 6 attempts to authenticate, and 16 channels across all connections. The rate of new channels is not limited, only how many are open.

### For later tickets

- `startAdbService` (`src/android/adbService.ts`) makes one attempt to start the server. If the device is missing or the server ends, it says so and refuses channels until hosting restarts. Ticket 13 replaces that single attempt in `runServer` with its states and retries. `report` takes a plain line today.
- `Clock` (`src/android/clock.ts`) is the injected clock, used so far for the listener's deadlines. The device transport and `startServer` are the other injected parts.
- `confirmAdbOptIn` (`src/android/adbOptIn.ts`) holds every check that refuses startup, and chooses the device transport. Ticket 19 adds the USB transport and its checks there. Until then a USB assignment is refused.
- The launcher in ticket 14 forwards to `ADB_RELAY_DESTINATION`, which is `susentorno-adb:5037`. Any user name is accepted, since the key is the credential. The listener offers only `curve25519-sha256` and AES-GCM.
- A `run-hosting` that is killed leaves its ADB container running. This happened during the manual run, and ticket 13 covers it.

### Tests

The `cli` tests for the firewall refusals preload a script that lists a fake Internal-switch adapter, because that tier cannot create one. The firewall rules they read are real. The `host-network` tier checks the same query against a real host network, and a `proxy-stack` test runs the whole service with a stub device.
