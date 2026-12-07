# 10: Rehearse the USB chain with a simulated device

**What to build:** Early evidence for the USB assumptions in the [spec](../spec.md), gathered without a phone. Attach a simulated USB device to the WSL 2 kernel that Docker Desktop uses, then see whether a confined container can be given that one device. The result tells ticket 19 what to build on before anyone can reach the physical host.

This is throwaway investigation, limited to one session. "This cannot be rehearsed here" is an acceptable result.

**Blocked by:** None (can start immediately)

**Status:** ready-for-agent

Starting point: Docker Desktop's WSL 2 kernel on the development machine (`6.18.54.1`) is configured with the USB/IP virtual host controller as a loadable module. It was not loaded when checked. A small software USB/IP server presenting one device with a known serial could be attached through it. Whether the module loads and accepts such a device has not been tried.

- [ ] Record whether a simulated device can be attached, with the kernel and Docker Desktop versions used.
- [ ] If it can, record the observed answer to each of these, with the evidence:
  - [ ] The device's node is visible to Docker Desktop and can be granted to a container by itself. (Assumption 2)
  - [ ] A non-root user with all capabilities dropped can open the node through a supplementary group. Record the node's owner, group, and mode. (Assumption 3)
  - [ ] The device's USB serial and current node can be read from the Linux side, and how. (Assumption 4)
  - [ ] With two simulated devices attached, a container granted one cannot open the other.
  - [ ] What a running container sees after its device detaches and reattaches.
- [ ] Findings are appended to this ticket under `## Comments`. They state that a simulated device does not replace the physical checks in ticket 22.
- [ ] If a finding contradicts the spec, set ticket 19 to `needs-info` and describe the decision needed. Do not work around it with root, privileged mode, or a wider device grant.
- [ ] Simulated devices, containers, and any loaded module are removed afterwards. No product code changes.
