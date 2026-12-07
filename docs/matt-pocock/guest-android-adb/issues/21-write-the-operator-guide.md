# 21: Write the operator guide

**What to build:** An operator who has never used the feature can set up a phone, use it from a guest, recover from each failure, and retire it by following one guide.

**Blocked by:** 17 (Provision ADB as part of `setup-guest-windows`), 20 (Report USB evidence with `android-check`)

**Status:** ready-for-agent

- [ ] The guide covers setup in this order: enable USB debugging, take the phone offline, plug it in, run `android-setup`, start hosting with opt-in, approve the key, provision the guest, run the launcher.
- [ ] It explains why USB debugging comes before `android-setup`, and why the phone must stay offline.
- [ ] It says who gets access: every guest on the selected Internal switch. It shows how to limit access to one guest with its own isolation name.
- [ ] It includes the recovery table from the [spec](../spec.md), matched to the messages the commands actually print.
- [ ] It covers retirement: unplug, confirm the endpoint is down, clear the assignment, and replay guest setup. It explains the wider effect of revoking USB debugging authorizations on the phone.
- [ ] It lists what is unsupported, including `adb forward`, `adb reverse`, and tools that need port `5037`.
- [ ] `usbipd-win` is listed as a prerequisite for this feature only. The guide is linked from the README and the guest setup docs.
- [ ] A short notice says USB support has not been verified on a physical host. Ticket 23 removes it.
