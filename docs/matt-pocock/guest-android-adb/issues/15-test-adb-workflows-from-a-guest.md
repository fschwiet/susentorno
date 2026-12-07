# 15: Test the ADB workflows from a disposable guest

**What to build:** A maintainer names an Android virtual device in an environment variable and runs the `guest` tier. The test proves every supported ADB workflow from a real isolated Windows guest, through the packaged commands. Without the variable, the tier needs nothing new.

**Blocked by:** 14 (Provision an isolated guest and launch the tunnel)

**Status:** ready-for-agent

- [ ] Without the variable, the test is reported as skipped and the preflight shows the emulator prerequisite as skipped. Other guest tests are unaffected.
- [ ] With it, the fixture requires `emulator -accel-check`, a cold boot with `-accel on`, boot completion, and a host-local shell probe within a deadline. A failure is reported as an unmet prerequisite with the check output and emulator logs.
- [ ] The emulator is offline, and the probe's host ADB server is stopped before hosting starts.
- [ ] The test uses the packaged `android-setup --emulator-endpoint`, `run-hosting --android`, and `android-setup-guest` with one disposable Windows guest that starts on the test Internal switch.
- [ ] From the guest, through the launcher's printed command:
  - [ ] Discovery shows exactly one device.
  - [ ] Shell and logcat return known output.
  - [ ] A test APK that exists only in the guest installs and is listed.
  - [ ] A file survives push and pull byte for byte.
- [ ] A guest-local ADB server on `5037` keeps the same process and device list.
- [ ] Listeners, containers, relays, credentials, the host network, the emulator, and the guest are removed after success or failure. Environment state stays under `test-results/.susentorno`, and diagnostics follow the tier's existing layout.
- [ ] The test tier guide and development guide describe the variable, the Pixel 6 API 35 baseline, and how to run only this test.
- [ ] The test has passed at least once on the development machine, and the ticket records how long it took. If the emulator can't run there, record the failed prerequisite and leave this ticket open.
