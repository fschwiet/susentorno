# 28: Keep USB tethering from giving the host a network adapter

**What to build:** A known answer to whether a guest can connect the phone's network to the Windows host, and guidance that keeps tethering off.

**Blocked by:** None

**Status:** needs-triage

Found in [ticket 22](22-check-the-usb-assumptions-on-the-physical-host.md). With USB tethering on, the phone returned under another USB product that was not bound, and Windows got a network adapter from it with a default route. A guest can run shell commands on the phone. Whether it can turn tethering on that way is not tested. One phone also had a default USB configuration that enabled tethering on unlock.

- [ ] Whether a guest's ADB shell can turn tethering on is tested, with the phone offline.
- [ ] If it can, the risk is decided on and recorded.
- [ ] `setup-android.md` says to keep USB tethering off and to set "Default USB configuration" to "Charging phone only".
