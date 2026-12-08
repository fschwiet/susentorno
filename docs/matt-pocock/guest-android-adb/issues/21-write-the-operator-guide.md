# 21: Write the operator guide

**What to build:** An operator who has never used the feature can set up a phone, use it from a guest, recover from each failure, and retire it by following one guide.

**Blocked by:** 17 (Provision ADB as part of `setup-guest-windows`), 20 (Report USB evidence with `android-check`)

**Status:** ready-for-review

- [x] The guide covers setup in this order: enable USB debugging, take the phone offline, plug it in, run `android-setup`, start hosting with opt-in, approve the key, provision the guest, run the launcher.
- [x] It explains why USB debugging comes before `android-setup`, and why the phone must stay offline.
- [x] It says who gets access: every guest on the selected Internal switch. It shows how to limit access to one guest with its own isolation name.
- [x] It includes the recovery table from the [spec](../spec.md), matched to the messages the commands actually print.
- [x] It covers retirement: unplug, confirm the endpoint is down, clear the assignment, and replay guest setup. It explains the wider effect of revoking USB debugging authorizations on the phone.
- [x] It lists what is unsupported, including `adb forward`, `adb reverse`, and tools that need port `5037`.
- [x] `usbipd-win` is listed as a prerequisite for this feature only. The guide is linked from the README and the guest setup docs.
- [x] A short notice says USB support has not been verified on a physical host. Ticket 23 removes it.

## Comments

### Record (2026-12-08)

The guide is [setup-android.md](../../../../setup-android.md), linked from the README (Setup and Host prerequisites) and from `setup-guest.md` (Windows guest and G14). Nothing ran against `usbipd-win` or a phone. The guide describes what the code does, and says so in its notice. The notice sits between `physical-host-notice` comment markers, so ticket 23 can delete it whole. `tests/unit/docs/androidOperatorGuideDocs.test.ts` checks that every quoted message still exists in the code or launcher, that every option is documented, and that the guide's links and anchors resolve.

Where the guide differs from the spec's recovery table, it follows what the commands print:

- Hosting's missing and unverified phone lines say `Reconnect it, and unlock it if needed. Access then returns by itself`. Some reasons inside them end in `then rerun` (`no connected USB device has the serial`), which contradicts that, since a running host has nothing to rerun.
- A phone that is connected but not bound prints a `waiting for phone` line that says to rerun `android-setup`. The spec table has no row for it.
- `service stopped` prints the last failure's reason only. It does not name a failing component.
- The launcher has two more messages: the key mismatch (`does not match this guest's keys`, rerun `android-setup-guest`) and `the tunnel is open, but the host is not serving a device right now`.
- `android-setup --clear` says nothing when the endpoint is down. It speaks only when the endpoint is listening or could not be checked, so "confirm the endpoint is down" means reading that silence.

Found and not changed:

- After an update, the missing ADB image is reported as `service failed, retrying`, whose next action says `No action is needed yet`. The reason (`the ADB image ... is not available ... rerun 'susentorno android-setup'`) needs action, the retries are wasted, and it omits `--isolation-name`.
- Retiring a guest's ADB files needs a full `setup-guest-windows` replay. `android-setup-guest` refuses without an assignment.
- `awaiting authorization` is a `FAIL` in `android-check`, though it is expected before the first approval.

### Review fixes (2026-12-08)

[setup-android.md](../../../../setup-android.md) now matches the changed messages: the not-bound reason and action, the failing component in `service stopped`, the image refusal at startup and during a run, the attachment record and what `--clear` does with it. The "then rerun" and "no failing component" and "image reported as retrying" caveats recorded above no longer apply. The docs test also compared its fragments with a regular expression that replaced the letter `s` rather than whitespace, which is fixed.
