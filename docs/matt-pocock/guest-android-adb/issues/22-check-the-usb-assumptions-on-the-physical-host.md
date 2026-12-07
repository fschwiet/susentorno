# 22: Check the USB assumptions on the physical host

**What to build:** An answer, from a real phone on the supported Windows host, to each USB assumption the implementation rests on. No agent ticket waits for this one. It can be done by hand at any time, and is easier once tickets 18 to 20 are finished because the commands do most of the steps.

**Blocked by:** None (can start whenever the host and phone are available)

**Status:** ready-for-human

Record each result under `## Comments` with the Windows, `usbipd-win`, WSL, and Docker Desktop versions. Where a command's output was faked in tests, save the real output with serial numbers replaced.

- [ ] 1. `usbipd attach --wsl` works with only Docker Desktop's own WSL distribution running. If not, note what else must be running.
- [ ] 2. The phone's node is visible to Docker Desktop and can be granted to a container by itself.
- [ ] 3. After the helper container sets the node's group and mode, a non-root container user can open it through that supplementary group. Record the node's original owner, group, and mode.
- [ ] 4. The Linux side shows the phone's USB serial, and it matches the one Windows shows.
- [ ] 5. With the `usbipd-win` firewall rule narrowed to the WSL path, attachment still works and a guest on the Internal switch cannot reach the USB/IP port.
- [ ] The extra assumptions listed in tickets 18 and 19 are checked, if those tickets are done.
- [ ] Each failure is written up as a new ticket. If 2 to 5 fail, reopen the decision in [ticket 03](03-choose-adb-server-and-device-transport.md) before changing the container's privileges or device access.
