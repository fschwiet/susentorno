# Plan ADB access for an isolated Windows guest

Labels: wayfinder:map

## Destination

An implementation-ready spec for giving a Windows guest opt-in access through `adb.exe` to an Android device connected by USB to the host. The spec defines the supported workflows, the effect on network isolation, how to develop and verify the feature from a susentorno guest, and how to verify USB on a physical host.

[USB Android device access for an isolated Windows guest](spec.md) gathers the settled decisions for implementation.

## Notes

- Development takes place inside a susentorno guest without USB. Use the Android Emulator to exercise ADB workflows during development and reserve physical-device acceptance for the host with the USB device attached.
- The development guest booted its Pixel 6 emulator (Android API 35) with Windows Hypervisor Platform acceleration and ran an ADB shell command through a separate loopback server. Test the guest-facing path with a separate disposable Windows guest on the Internal switch.
- Start from susentorno's untrusted guest model. Use the existing terms *host*, *guest*, *Internal switch*, *isolation name*, and *network policy*. Consult [the network isolation ADR](../../adr/0003-transparent-interception-and-network-isolation-boundary.md) and [the network policy ADR](../../adr/0001-egress-through-host-envoy-proxy.md) when considering how the guest reaches the ADB server or the phone's network.
- Run the ADB server in a dedicated container to isolate it from the host. Evaluate `C:/code/docker-adb` as a starting point. Its Compose file assumes Linux USB device nodes and udev, and susentorno's Windows host setup uses Docker Desktop's WSL 2 backend.
- Consult grilling and domain-modeling for decision tickets, and [the test tier guide](../../../testing.md) for acceptance planning.

## Decisions so far

- [Define the Windows guest ADB workflows](issues/01-define-windows-guest-adb-workflows.md) covers device discovery, shell, logcat, APK installation, and file transfer through native `adb.exe`.
- [Define the ADB isolation boundary](issues/02-define-adb-isolation-boundary.md) grants access by isolation name to one assigned USB phone, confines the ADB container's network access, and makes phone connectivity the operator's responsibility.
- [Choose the ADB server and device transport](issues/03-choose-adb-server-and-device-transport.md) selects `usbipd-win` on WSL 2 and grants the isolated ADB container one verified USB device.
- [Choose how the guest reaches the ADB server](issues/04-choose-guest-adb-connection.md) uses guest-initiated SSH to the fixed ADB relay and explicit server selection on a separate loopback port.
- [Define how ADB access is enabled and revoked](issues/05-define-adb-lifecycle.md) requires opt-in per hosting run, offers integrated and standalone guest provisioning, and cuts device access on unplug or hosting shutdown.
- [Define emulator-backed acceptance from a development guest](issues/06-define-emulator-acceptance.md) sets an opt-in `guest` test with an accelerated Android Emulator and one disposable Windows guest.
- [Define the physical-host Android check](issues/07-define-physical-android-check.md) requires separate host and guest evidence for the assigned USB phone, including locked idle and recovery checks.
- [Define the host and guest ADB setup and recovery workflow](issues/08-define-adb-setup-and-recovery.md) covers first use, failure recovery, and retiring a saved phone assignment.

## Not yet specified

## Out of scope

- Shipping the feature during wayfinding. The approved spec is the handoff.
- USB passthrough into the Windows guest and bootloader flashing with `fastboot.exe`.
