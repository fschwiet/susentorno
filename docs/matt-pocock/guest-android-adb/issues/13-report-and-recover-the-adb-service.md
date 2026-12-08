# 13: Report ADB state and recover from faults

**What to build:** During an enabled run, the operator can tell from hosting output whether the device is missing, unapproved, ready, or failed, and what to do about it. Faults recover on their own within a limit, and the proxy stack keeps serving throughout.

**Blocked by:** 12 (Serve the assigned device from `run-hosting --android`)

**Status:** ready-for-review

- [x] Hosting reports the states named in the [spec](../spec.md). Each change prints one line with the assignment and the next action, and repeats are not printed. Ticket 19 adds the condition that produces `phone unverified`.
- [x] Losing the device closes access to it. When it returns, access resumes in the same run without operator action on the host.
- [x] A failed container or server is restarted up to 5 consecutive times with increasing delay. After that, `service stopped` names the failing component and lasts until hosting restarts with a fresh opt-in.
- [x] The count resets after 5 minutes in `ready`. A missing or unapproved device never uses it.
- [x] `adb kill-server` from a client is recovered like any other server exit.
- [x] No ADB condition after startup ends hosting or interrupts the proxy stack.
- [x] Every `run-hosting` start, with or without `--android`, removes an ADB container left by a killed run. It identifies the container by its labels and touches nothing else.
- [x] `unit` tests drive every state change, retry exhaustion, the reset, and stale cleanup with fake adapters and a fake clock.
- [x] The ticket records a manual run in which the emulator is stopped and restarted while a proxied request still succeeds.

## Comments

### Manual run on the host

Run on 2026-12-07 with Windows 10.0.26300, Docker Engine 29.9.2, and the `Pixel_6` virtual device (API 35), cold booted with `-read-only -no-snapshot -no-window -accel on`. It was put in airplane mode after each boot, so it was not offline while booting. The environment was a throwaway one using the `test` isolation name, with the test policy lists. The pinned `adb.exe` and `ssh.exe` ran on the host, not in a guest. Another process requested `https://pypi.org/simple/pip/` through the proxy stack every 3 seconds or so.

Hosting was started before the emulator. These are its ADB lines, with the next action cut from the repeated ones:

```text
14:44:47 ADB waiting for phone (emulator at 127.0.0.1:5555). could not connect to the emulator at 127.0.0.1:5555: connect ECONNREFUSED 127.0.0.1:5555. Reconnect it, and unlock it if needed. Access then returns by itself.
14:45:55 ADB ready (emulator at 127.0.0.1:5555). Guests on this Internal switch can use it. To end access, disconnect it or stop run-hosting.
14:47:57 ADB service failed, retrying (...)      adb kill-server from the client at 14:47:56
14:47:59 ADB ready (...)
14:48:12 ADB waiting for phone (...). the emulator at 127.0.0.1:5555 closed its connection.      emulator stopped at 14:48:10
14:49:11 ADB ready (...)      emulator restarted at 14:48:33
```

- After each recovery, `adb devices` listed `emulator-5554` and a shell command answered, through the SSH tunnel opened before the first fault.
- While the emulator was stopped there was no ADB container. `adb devices` failed and started no local server.
- Every proxied request up to this point succeeded: 92 of 92 returned 200, including those made while the emulator was stopped.
- The hosting process was then killed, which left its ADB container running. A restart with `--android` replaced the container and reached `ready` 3 seconds after the listener opened. After a second kill, a restart without `--android` removed the container and opened no listener on `15022`. Proxied requests failed only while hosting itself was down.
- Two wordings changed after the first part of the run. The reason now follows a colon, and a server that exits with code 0 no longer quotes its log. The restarts used the new wording, and `adb kill-server` was repeated with it.

Not seen against a real device: `awaiting authorization`, because this image does not enforce it. The `proxy-stack` tests cover it with the stub device. `service stopped`, the 5-minute reset, and `phone unverified` are covered by `unit` tests only.

### Choices the spec left open

- The delays before the 5 restarts are 1, 5, 15, 30, and 60 seconds. A missing device is looked for every 3 seconds.
- Lines are suppressed by state, so a second reason for the same state is not printed. `service stopped` gives the last reason.
- The 5 minutes in `ready` must be unbroken. Losing the device does not reset the count either.
- A device that is connected but does not answer for 30 seconds counts as missing. It gets a new container and uses no restart.
- A container that cannot be removed is a service failure, even if losing the device was the reason to remove it. Nothing is attached again until the removal succeeds.

### Stale cleanup

ADB containers have a new label, `susentorno.adb-isolation`, beside the environment and device labels. Cleanup removes a container only if it has the device label and matches both this environment and this isolation name. A container left by a killed run therefore stays until that environment is hosted again with the same isolation name. Containers from before this ticket lack the label and are not removed.

Cleanup assumes one `run-hosting` for each environment and isolation name. It does not check whether a matching container belongs to a second live run. Two such runs already replace each other's Envoy containers.

### For later tickets

- Ticket 19: `acquire()` throws `DeviceUnverifiedError` for `phone unverified` and `DeviceUnavailableError` for a missing phone. Neither uses a restart, and any other error does. `lost` should settle promptly, because a container that fails to start is blamed on the phone only if `lost` has already settled.
- Ticket 19: `removeLeftoverAdbContainers` (`src/android/adbContainers.ts`) is where a killed run's phone can be detached. `findAdbContainers` returns each container's device label. Both starts, with and without `--android`, use it.
- Ticket 19: the next action is fixed for each state. Telling the operator to rerun `android-setup` for an unbound phone has to go in the error's message, or the table needs a variant.
- Ticket 20: `findAdbContainers` finds the enabled run's container for an environment and isolation name. There is none while the phone is missing, but the listener on `15022` still answers with the assignment's host key.
- Ticket 15: the emulator starts its host ADB server again if it is stopped soon after boot. Here it had to be stopped twice.

### Review fixes (2026-12-08)

- `service stopped` now names the failing component (`cleaning up an earlier ADB container`, `starting the ADB container`, `the ADB server`, `removing the ADB container`, or `the ADB image`), the number of failures and the last error.
- A missing ADB image is refused at startup with the exact `android-setup` command (with `--isolation-name`). If it goes missing during a run, the service stops at once, naming that command, and does not use the retries. Docker being unable to answer stays an ordinary retried fault.
- A phone that is connected but not bound now says `Run 'susentorno android-setup...' to share it again` as the next action, and the line is printed again when the next action changes. Reasons from hosting no longer say `then rerun`.
- Stale cleanup now also uses the attachment record described in ticket 19.
