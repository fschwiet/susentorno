# Choose the ADB server and device transport

Type: grilling
Status: claimed
Blocked by: 01, 02

## Question

How should a dedicated ADB server container reach the selected USB device on the supported Windows and WSL 2 setup? Compare adapting `C:/code/docker-adb` with other ways to run the server in a container. Specify USB ownership, device selection, server networking, permitted mounts, required privileges, authorization key storage, client and server compatibility, and what changes when an emulator replaces the physical device during development.

## Comments

- The local `docker-adb` Compose example grants access to the entire Linux USB bus and mounts the host's udev state. The single-device boundary calls for a new container configuration. The example's non-root server and dedicated key files are useful starting points.
- `usbipd-win` attaches a selected phone to WSL 2 and takes it away from Windows until detach. The attached device can be used across WSL 2 distributions, so the ADB container still needs a device grant limited to the selected phone. The installer enables USB/IP access from local subnets by default. The host needs to restrict access to the intended WSL client and verify that guests on the Internal switch cannot reach USB/IP. [Microsoft's WSL USB guide](https://learn.microsoft.com/en-us/windows/wsl/connect-usb) and [usbipd-win documentation](https://github.com/dorssel/usbipd-win#how-to-install)
- Docker's documented Windows USB/IP recipe applies to its Hyper-V backend. Susentorno requires the WSL 2 backend. Validate that the supported Docker Desktop setup can pass exactly the attached phone's device node to an unprivileged container on a physical host. [Docker's USB/IP guide](https://docs.docker.com/desktop/features/usbip/) and [the Docker Desktop backend decision](../../../adr/0030-proxy-containers-bind-mount-configuration-read-only.md)

The user chose `usbipd-win` with the existing Docker Desktop WSL 2 backend for the first release, subject to physical-host validation.

The user asked whether the phone can idle or lock during a session and whether manually unlocking it is enough to recover. Google documents that supported Pixels with USB Protection allow an established USB data connection to continue after locking. A new USB data connection may require unlocking. A USB reset or unplug can also end the WSL attachment, which then needs to be re-established. [Android USB Protection](https://support.google.com/android/answer/16778864) and [usbipd-win attachment behavior](https://github.com/dorssel/usbipd-win#connecting-devices)

Proposed behavior is to preserve access during ordinary screen lock, then let the host recover a lost attachment only after it verifies the same assigned phone. The operator unlocks the phone when Android requires it and approves the authorization prompt if it appears. [Define the physical-host Android check](07-define-physical-android-check.md) can verify both an idle, locked session and recovery after a USB disconnect on the intended phone with its regular settings.
