# The ADB container gets one verified phone node, prepared by a helper container

`usbipd-win` attaches the **assigned phone** to WSL 2, and the ADB container ([[adb-through-a-dedicated-ssh-listener]]) is granted that phone's device node and no other. Docker Desktop's kernel creates the node as `root:root 0600`, which the container's non-root user cannot open through any group. So after the phone's serial is verified on the Linux side, a short-lived helper container sets that one node to a dedicated group and mode `0660`. The helper runs as root with only `CAP_CHOWN`, no network, and only that node mounted. The ADB container joins the group and stays non-root with no capabilities.

## Considered Options

- **Run the ADB container as root or privileged.** Rejected: it serves untrusted guests, so the root step belongs in a container that never does.
- **Grant the whole USB bus.** Rejected: it would expose every device attached to WSL, not only the assigned phone.
- **Change the node through `wsl -d docker-desktop`.** It worked, but rejected: it relies on running commands in Docker Desktop's own distribution.
- **A udev rule in another WSL distribution, or a Docker CDI device definition.** Rejected untested: both add configuration outside susentorno's control.
- **Docker Desktop's own USB/IP support.** Rejected: Docker documents it for the Hyper-V backend, and susentorno requires WSL 2 ([[proxy-containers-bind-mount-configuration-read-only]]).

## Consequences

- Linux reuses device numbers, so an old grant could reach a different phone. The container is discarded whenever the phone is lost, and every attachment repeats the serial check and the helper step.
