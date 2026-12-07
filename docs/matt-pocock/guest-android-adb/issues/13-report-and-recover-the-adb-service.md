# 13: Report ADB state and recover from faults

**What to build:** During an enabled run, the operator can tell from hosting output whether the device is missing, unapproved, ready, or failed, and what to do about it. Faults recover on their own within a limit, and the proxy stack keeps serving throughout.

**Blocked by:** 12 (Serve the assigned device from `run-hosting --android`)

**Status:** ready-for-agent

- [ ] Hosting reports the states named in the [spec](../spec.md). Each change prints one line with the assignment and the next action, and repeats are not printed. Ticket 19 adds the condition that produces `phone unverified`.
- [ ] Losing the device closes access to it. When it returns, access resumes in the same run without operator action on the host.
- [ ] A failed container or server is restarted up to 5 consecutive times with increasing delay. After that, `service stopped` names the failing component and lasts until hosting restarts with a fresh opt-in.
- [ ] The count resets after 5 minutes in `ready`. A missing or unapproved device never uses it.
- [ ] `adb kill-server` from a client is recovered like any other server exit.
- [ ] No ADB condition after startup ends hosting or interrupts the proxy stack.
- [ ] Every `run-hosting` start, with or without `--android`, removes an ADB container left by a killed run. It identifies the container by its labels and touches nothing else.
- [ ] `unit` tests drive every state change, retry exhaustion, the reset, and stale cleanup with fake adapters and a fake clock.
- [ ] The ticket records a manual run in which the emulator is stopped and restarted while a proxied request still succeeds.
