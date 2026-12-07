# 16: Test ADB isolation and lifecycle from a disposable guest

**What to build:** The opt-in guest test also proves what a guest cannot do, and that access ends when it should.

**Blocked by:** 13 (Report ADB state and recover from faults), 15 (Test the ADB workflows from a disposable guest)

**Status:** ready-for-agent

- [ ] From the authorized switch, raw ADB to the SSH port, a wrong key, an SSH session, and forwarding to another destination all fail. The proxy stack still serves afterwards.
- [ ] The same guest's adapter is moved to a second test Internal switch and its attachment is confirmed. The listener is unreachable with the valid key, and that switch's host address exposes no ADB endpoint. After moving back, a connection succeeds.
- [ ] Disconnecting the emulator cuts device access while the proxy stack serves. Reconnecting it restores access in the same run.
- [ ] Stopping hosting closes an active forward while the emulator is still running.
- [ ] With the tunnel down, the printed command fails, starts no ADB server, and does not use port `5037`.
- [ ] Restarting hosting without `--android` exposes no ADB listener.
- [ ] After `android-setup --clear`, `run-hosting --android` refuses to start.
- [ ] The residue sweep covers the second isolation name, including after an aborted run.
- [ ] Only one guest VM is used, because the development machine lacks memory for two.
