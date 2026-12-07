# 12: Serve the assigned device from `run-hosting --android`

**What to build:** An operator starts `run-hosting --android`, confirms the phone is offline, and an SSH client holding the forwarding key can reach the ADB server through a tunnel on the Internal-switch address. Without the flag, hosting behaves exactly as it does today.

**Blocked by:** 11 (Run a confined ADB server against the assigned emulator)

**Status:** ready-for-agent

- [ ] ADB is off unless `--android` is given. The offline confirmation is a prompt, or `--android-phone-offline`. With neither a terminal nor the flag, startup fails.
- [ ] Startup is refused with the fix named for a missing assignment, a missing or wrongly scoped firewall rule, or `--android` with `--no-forward`.
- [ ] One ADB service module owns the container, relay, and SSH listener. `run-hosting` only starts it, prints what it reports, and closes it. USB, container, and clock dependencies are injected so tests can fake them.
- [ ] The listener runs in the hosting process using `ssh2` and binds only to the Internal-switch host address on port `15022`.
- [ ] Only the enrolled public key is accepted, checked on both the key probe and the signed request.
- [ ] A direct TCP channel is accepted only for the one fixed destination, and no guest-supplied address is ever dialled. Sessions, reverse forwarding, Unix-socket forwarding, and all other requests are rejected.
- [ ] Unauthenticated connections, authentication time, and concurrent channels are limited.
- [ ] Malformed or abruptly closed connections, channel errors, and relay process failures never reach the process-wide uncaught exception handler. Hosting keeps serving.
- [ ] Channel requests are refused while the server is unavailable, and the listener stays up.
- [ ] Stopping hosting closes active forwards and the listener and removes the ADB container.
- [ ] `unit` tests use a real SSH client against the listener for accepted and rejected keys, each rejected request type, the limits, and malformed input. `cli` tests cover the startup refusals.
- [ ] The ticket records a manual run on the host in which the pinned `adb.exe` uses an SSH forward to list the emulator and run a shell command.
