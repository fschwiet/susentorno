# 10: Rehearse the USB chain with a simulated device

**What to build:** Early evidence for the USB assumptions in the [spec](../spec.md), gathered without a phone. Attach a simulated USB device to the WSL 2 kernel that Docker Desktop uses, then see whether a confined container can be given that one device. The result tells ticket 19 what to build on before anyone can reach the physical host.

This is throwaway investigation, limited to one session. "This cannot be rehearsed here" is an acceptable result.

**Blocked by:** None (can start immediately)

**Status:** ready-for-review

Starting point: Docker Desktop's WSL 2 kernel on the development machine (`6.18.54.1`) is configured with the USB/IP virtual host controller as a loadable module. It was not loaded when checked. A small software USB/IP server presenting one device with a known serial could be attached through it. Whether the module loads and accepts such a device has not been tried.

- [x] Record whether a simulated device can be attached, with the kernel and Docker Desktop versions used.
- [x] If it can, record the observed answer to each of these, with the evidence:
  - [x] The device's node is visible to Docker Desktop and can be granted to a container by itself. (Assumption 2)
  - [x] A non-root user with all capabilities dropped can open the node through a supplementary group. Record the node's owner, group, and mode. (Assumption 3)
  - [x] The device's USB serial and current node can be read from the Linux side, and how. (Assumption 4)
  - [x] With two simulated devices attached, a container granted one cannot open the other.
  - [x] What a running container sees after its device detaches and reattaches.
- [x] Findings are appended to this ticket under `## Comments`. They state that a simulated device does not replace the physical checks in ticket 22.
- [x] If a finding contradicts the spec, set ticket 19 to `needs-info` and describe the decision needed. Do not work around it with root, privileged mode, or a wider device grant.
- [x] Simulated devices, containers, and any loaded module are removed afterwards. No product code changes.

## Comments

### Result

The chain can be rehearsed here. Everything asked was observed, and **assumption 3 fails as the spec words it**: the node is `root:root 0600`, so its group has no access. Ticket 19 is set to `needs-info` with the decision needed.

A simulated device does not replace the physical checks in [ticket 22](22-check-the-usb-assumptions-on-the-physical-host.md). Nothing here used `usbipd-win`, its firewall rule, a USB/IP network connection, or a phone, so assumptions 1 and 5 are untouched.

Versions: Windows 10.0.26300.9711, WSL 3.0.3.0, kernel `6.18.54.1-microsoft-standard-WSL2`, Docker Desktop 4.97.0 (244584), Engine 29.9.2, runc 1.5.2. Tested 2026-12-07.

Every container under test used these options, plus the `--group-add` and `--device` shown with each result. Its only mount, unless noted, was the read-only script directory.

```text
--network none --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --read-only
```

The probe confirmed `CapEff 0`, `CapBnd 0`, `NoNewPrivs 1`, and `Seccomp 2` in each one.

### Observed

**Attachment works.** `modprobe vhci-hcd` in the `docker-desktop` distribution succeeded and also loaded `usbip_core`, `usbcore`, and `usb_common`. That distribution and the containers reported the same kernel boot ID. Two simulated high-speed devices enumerated:

```text
usb 1-1: new high-speed USB device number 2 using vhci_hcd
usb 1-2: new high-speed USB device number 3 using vhci_hcd
```

**Assumption 2, a single-node grant: yes.** With `--device /dev/bus/usb/001/002`, the container's `/dev/bus/usb` held only `001/002`.

**Assumption 3, access through the node's existing group: no.** The node was owner `0`, group `0`, mode `0600`, and was unchanged when checked again later. No udev process was found in the VM. Docker copies the owner, group, and mode into the container:

```text
--group-add 0 --device /dev/bus/usb/001/002
uid 1000 groups [0, 1000]
/dev/bus/usb/001/002 owner 0:0 mode 600 rdev 189:1
  FAILED [Errno 13] Permission denied
```

After a separate root step set that one node to group `20777` and mode `0660`, the same confinement could open it. Without the group it still could not. This is a candidate for the decision, not an approved design:

```text
--group-add 20777 --device /dev/bus/usb/001/002
/dev/bus/usb/001/002 owner 0:20777 mode 660 rdev 189:1
  OPEN OK, serial from device: SIMPHONE0001
```

Two ways of making the change worked:

- `chgrp` and `chmod` run as root through `wsl -d docker-desktop`.
- A short-lived helper container running as root with only `CAP_CHOWN`, no network, and the one node bind-mounted. It could change the node but got `Operation not permitted` when it tried to read it.

The results below used nodes changed this way.

**Assumption 4, serial and current node: yes.** For each `/sys/bus/usb/devices/<bus>-<port>` directory, `serial` is the serial, and `busnum` and `devnum` zero-padded to three digits give `/dev/bus/usb/BBB/DDD`. The `dev` file gives the matching major and minor numbers. A confined non-root container with no device could read the serial, `busnum`, and `devnum` too, so verification needs no privilege.

```text
1-1 serial=SIMPHONE0001 vid:pid=18d1:4ee7 dev=189:1 node=/dev/bus/usb/001/002 0:0 600
1-2 serial=SIMPHONE0002 vid:pid=18d1:4ee7 dev=189:2 node=/dev/bus/usb/001/003 0:0 600
usb1 serial=vhci_hcd.0 vid:pid=1d6b:0002 dev=189:0 node=/dev/bus/usb/001/001 0:0 600
```

**Two devices: the other one cannot be opened.** Both nodes were `0:20777 0660`. Each container opened its own device, and the other node did not exist in it. As a diagnostic, the second node was also bind-mounted without a grant, so that file permissions alone would have allowed it. The open still failed with `EPERM`, as did `mknod`.

**Detach and reattach: the running container loses the device and does not get it back.**

- On detach, both the open descriptor and a new open failed with `ENODEV`. The container kept running with its stale `002` node.
- On reattach, the same serial came back as `001/004`, again `root:root 0600`. The running container saw no change.
- `docker restart` then failed, because `/dev/bus/usb/001/002` no longer existed.
- **A stale grant can reach a different phone.** The grant is for a device number, and numbers are reused. A container granted `001/004` was left running while a device with another serial was replugged. On replug 125 it received number 4, and the old container could open it, although the new host node was `0600`:

```text
held fd: SIMPHONE0001 | new open: SIMPHONE0001
held fd: No such device | new open: No such device
held fd: No such device | new open: OTHERPHONE99
```

- A `USBDEVFS_RESET` from the confined container succeeded and kept the same node, group, and mode. A reset is therefore not always visible as a changed node.

**Other observations**

- `/sys` in a confined container shows the serial of every device attached to WSL, including ones it was not granted. It gives no access to them.
- `docker-desktop` was listed as `Stopped` at the start, and the VM had been up for less than a minute shortly afterwards.

### Inferred, not tested

- A phone attached through `usbipd-win` should get the same `0600` node, since the kernel creates it. Another running distribution with udev might change the mode. Ticket 22 should record the mode and which distributions were running.
- The VM appears to stop when idle, which would drop an attachment. A running proxy stack container probably prevents that.
- How a real phone's reset appears through `usbipd-win` is unknown.
- Real ADB was not run. Installing the Debian `adb` package was refused by the network policy (HTTP 403). The simulator has an ADB interface and a reply to ADB's connect message, but that reply is untested.

### What ticket 19 can build on

- Read the serial and resolve the node from `/sys/bus/usb/devices`. Ignore the `usb1` and `usb2` root hubs.
- Grant the one node with `--device`.
- On any disconnect, remove the container before attaching again. Never restart or reuse it. The number reuse above is why.
- Repeat whatever permission step is chosen after every attachment, because each new node starts at `0600`.

### Recreating the simulated device

The simulator passes the kernel one end of a Unix socketpair, so it opens no network port and skips the USB/IP import handshake. It needs only an image with Python 3. `node:24-bookworm` was used. Save the two scripts below in a temporary directory and run this from Git Bash, with `DIR` set to that directory as a `C:/...` path:

```bash
export MSYS_NO_PATHCONV=1
wsl -d docker-desktop -- modprobe vhci-hcd
# Attach. For a second device, use another name, port (0 to 7), and serial.
docker run -d --privileged --network none --name usbsim-dev0 -v "$DIR:/s:ro" \
  node:24-bookworm python3 -u /s/sim.py 0 SIMPHONE0001
# Find the node.
wsl -d docker-desktop -- grep -H . /sys/bus/usb/devices/1-1/serial /sys/bus/usb/devices/1-1/busnum /sys/bus/usb/devices/1-1/devnum
# Probe it from a confined container. Fails with EACCES while the node is 0600.
docker run --rm --network none --user 1000:1000 --cap-drop ALL \
  --security-opt no-new-privileges --read-only --group-add <gid> \
  --device /dev/bus/usb/001/002 -v "$DIR:/s:ro" \
  node:24-bookworm python3 /s/probe.py /dev/bus/usb/001/002
# Unplug, then clean up once every simulator is gone.
docker rm -f usbsim-dev0
wsl -d docker-desktop -- rmmod vhci_hcd usbip_core usbcore usb_common
```

Only the simulator is privileged, because it writes to the virtual controller in `/sys`. It stands in for `usbipd-win` and is not a model for the ADB container.

`sim.py`:

```python
# sim.py PORT SERIAL: one simulated USB device (ADB interface ff/42/01) on a vhci port.
# The kernel gets one end of a Unix socketpair, so nothing listens on a network.
import os, socket, struct, sys
port, serial = int(sys.argv[1]), sys.argv[2]
kern, me = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
dev = struct.pack('<BBHBBBBHHHBBBB', 18, 1, 0x200, 0, 0, 0, 64, 0x18d1, 0x4ee7, 0x100, 1, 2, 3, 1)
body = (struct.pack('<BBBBBBBBB', 9, 4, 0, 0, 2, 0xff, 0x42, 1, 0)
        + struct.pack('<BBBBHB', 7, 5, 0x81, 2, 512, 0) + struct.pack('<BBBBHB', 7, 5, 0x02, 2, 512, 0))
cfg = struct.pack('<BBHBBBBB', 9, 2, 9 + len(body), 1, 1, 0, 0x80, 50) + body
strings = {1: 'susentorno', 2: 'simulated-phone', 3: serial}
def control(setup):                       # returns bytes, or None to stall
    rt, req, val, idx, ln = struct.unpack('<BBHHH', setup)
    if rt == 0x80 and req == 6:
        kind, n = val >> 8, val & 255
        if kind == 1: return dev[:ln]
        if kind == 2: return cfg[:ln]
        if kind == 3:
            s = b'\x09\x04' if n == 0 else strings[n].encode('utf-16le') if n in strings else None
            return None if s is None else (bytes([len(s) + 2, 3]) + s)[:ln]
        return None
    if req == 0: return b'\0\0'[:ln]      # GET_STATUS
    return b'' if not rt & 0x80 else None # SET_CONFIGURATION, CLEAR_FEATURE, ...
def read(n):
    b = b''
    while len(b) < n:
        c = me.recv(n - len(b))
        if not c: print('kernel closed the connection', flush=True); sys.exit(0)
        b += c
    return b
def ret(seq, status, data=b'', actual=None):
    me.sendall(struct.pack('>IIIIIiiiii8x', 3, seq, 0, 0, 0, status, len(data) if actual is None else actual, 0, 0, 0) + data)
waiting, outgoing = [], []                # pending bulk-IN requests, queued replies
def pump():
    while waiting and outgoing: ret(waiting.pop(0), 0, outgoing.pop(0))
def adb(m):                               # answer CNXN so adb lists the device; ignore the rest
    if len(m) == 24 and m[:4] == b'CNXN':
        banner = b'device::ro.product.name=sim;ro.product.model=sim;ro.product.device=sim;features=cmd'
        outgoing.append(struct.pack('<4sIIIII', b'CNXN', 0x01000001, 4096, len(banner), sum(banner),
                                    struct.unpack('<I', b'CNXN')[0] ^ 0xffffffff))
        outgoing.append(banner)
fd = os.open('/sys/devices/platform/vhci_hcd.0/attach', os.O_WRONLY)
os.write(fd, f'{port} {kern.fileno()} {0x10000 + port + 1} 3'.encode())  # 3 = high speed
os.close(fd); kern.close()
print(f'attached {serial} on vhci port {port}', flush=True)
while True:
    h = read(48)
    cmd, seq, _, direction, ep = struct.unpack('>5I', h[:20])
    if cmd == 2:                          # CMD_UNLINK
        target = struct.unpack('>I', h[20:24])[0]
        hit = target in waiting
        if hit: waiting.remove(target)
        me.sendall(struct.pack('>IIIIIi24x', 4, seq, 0, 0, 0, -104 if hit else 0))
        continue
    length = struct.unpack('>i', h[24:28])[0]
    data = read(length) if direction == 0 and length else b''
    if ep == 0:
        r = control(h[40:48])
        if r is None: ret(seq, -32)
        elif direction: ret(seq, 0, r)
        else: ret(seq, 0, b'', length)
    elif direction: waiting.append(seq); pump()
    else: ret(seq, 0, b'', length); adb(data); pump()
```

`probe.py`:

```python
# probe.py NODE...: open each node read-write and ask the device itself for its serial.
import os, sys, fcntl, ctypes, struct
st = dict(l.split(':\t') for l in open('/proc/self/status').read().splitlines() if ':\t' in l)
print('uid', os.getuid(), 'groups', os.getgroups(), 'CapEff', st['CapEff'], 'CapBnd', st['CapBnd'], 'NoNewPrivs', st['NoNewPrivs'], 'Seccomp', st['Seccomp'])
for node in sys.argv[1:]:
    try:
        s = os.stat(node); print(node, 'owner %d:%d mode %o rdev %d:%d' % (s.st_uid, s.st_gid, s.st_mode & 0o7777, os.major(s.st_rdev), os.minor(s.st_rdev)))
        fd = os.open(node, os.O_RDWR)
        buf = ctypes.create_string_buffer(255)
        arg = struct.pack('@BBHHHIP', 0x80, 6, 0x303, 0x409, 255, 1000, ctypes.addressof(buf)); arg = bytearray(arg)
        n = fcntl.ioctl(fd, 0xC0185500, arg, True)   # USBDEVFS_CONTROL
        print('  OPEN OK, serial from device:', buf.raw[2:n].decode('utf-16le'))
    except OSError as e: print(' ', node, 'FAILED', e)
```

### Cleanup

All simulated devices were detached. The containers and the one temporary image were removed, and the four USB modules were unloaded. `/dev/bus` and `/sys/bus/usb` no longer exist, as before the test. The temporary scripts were deleted.

One difference from the starting module list remains: `nf_conntrack_netlink` was loaded during the session. It was not loaded explicitly, and probably came from Docker's own container networking, so it was left alone. It goes away when the VM next stops.
