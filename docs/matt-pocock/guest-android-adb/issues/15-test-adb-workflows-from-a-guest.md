# 15: Test the ADB workflows from a disposable guest

**What to build:** A maintainer names an Android virtual device in an environment variable and runs the `guest` tier. The test proves every supported ADB workflow from a real isolated Windows guest, through the packaged commands. Without the variable, the tier needs nothing new.

**Blocked by:** 14 (Provision an isolated guest and launch the tunnel)

**Status:** ready-for-review

- [x] Without the variable, the test is reported as skipped and the preflight shows the emulator prerequisite as skipped. Other guest tests are unaffected.
- [x] With it, the fixture requires `emulator -accel-check`, a cold boot with `-accel on`, boot completion, and a host-local shell probe within a deadline. A failure is reported as an unmet prerequisite with the check output and emulator logs.
- [x] The emulator is offline, and the probe's host ADB server is stopped before hosting starts.
- [x] The test uses the packaged `android-setup --emulator-endpoint`, `run-hosting --android`, and `android-setup-guest` with one disposable Windows guest that starts on the test Internal switch.
- [x] From the guest, through the launcher's printed command:
  - [x] Discovery shows exactly one device.
  - [x] Shell and logcat return known output.
  - [x] A test APK that exists only in the guest installs and is listed.
  - [x] A file survives push and pull byte for byte.
- [x] A guest-local ADB server on `5037` keeps the same process and device list.
- [x] Listeners, containers, relays, credentials, the host network, the emulator, and the guest are removed after success or failure. Environment state stays under `test-results/.susentorno`, and diagnostics follow the tier's existing layout.
- [x] The test tier guide and development guide describe the variable, the Pixel 6 API 35 baseline, and how to run only this test.
- [x] The test has passed at least once on the development machine, and the ticket records how long it took. If the emulator can't run there, record the failed prerequisite and leave this ticket open.

## Comments

### Passing run

Run on 2026-12-07 with Windows 10.0.26300, Android Emulator 37.3.10, and the `Pixel_6` virtual device (API 35, Google APIs), from an elevated PowerShell:

```powershell
$env:SUSENTORNO_ANDROID_AVD = 'Pixel_6'
pnpm test:guest windowsAdb
```

All 8 tests passed in 12 minutes 15 seconds, with both golden images already built. Without the variable the same command reports the 8 tests as skipped and exits 0.

Cleanup was compared with the host's state from before the runs:

- After a success, after an error thrown once the guest was provisioned and its tunnel open, and after the emulator's port was found in use, nothing was left but caches and the throwaway environment.
- Killing the test runner with everything up left the VM, the host network, the containers, and the assignment. The emulator and hosting ended with the runner. The next run, without the variable, removed all of it except the Envoy container, which every aborted run leaves until the proxy stack next starts.

The whole `guest` tier was then run with the variable set and an ADB server already running on the host's port `5037`. The ADB test passed again, and that server kept its process and never listed the emulator. Other roles failed, for reasons outside this ticket:

- `e2e`, `phases`, and `fresh` could not install `cifs-utils`. The golden Ubuntu image, built on 2026-11-02, has a package index that names versions `security.ubuntu.com` no longer serves (404). The same tests fail with the same 404s on commit 682a712, without this ticket's changes.
- One `windowsE2e` test requests `http://archive.ubuntu.com/`, which answers 403 to this host without susentorno too. The `proxy-stack` test of the same behavior was changed earlier to request a real file.

### Choices the ticket left open

- **Offline from the start.** Earlier manual runs used airplane mode, which can only be turned on after booting. QEMU's `restrict=on` is not enough: the device still reached the host's DNS server address, which on this host is also its web proxy. `-wifi-socket` did not help either, because the emulator carries Wi-Fi through a separate program. The fixture turns the Wi-Fi device off and connects the other interface to a loopback socket that nobody opens. The test checks that even the emulator's own gateway does not answer.
- **The virtual device is copied, not used in place.** With `-read-only` the emulator still writes small files into the device's directory. The fixture copies only the definition, so the disks are new and nothing in `.android` changes.
- **Separate ports.** The emulator and the probe use a host ADB server on `15137`, so any server found there belongs to the fixture, and one on `5037` is never touched. The emulator's ports are outside the range that an ADB server searches.
- **The APK** has a manifest and no code. The test builds and signs it with the installed SDK, sends the bytes to the guest, and leaves no copy on the host.
- The guest starts with 3 GB of memory, not the 4 GB of `windowsE2e`. With 4 GB, Hyper-V once refused to start it beside the emulator.

### For ticket 16

- `startAndroidEmulator` (`tests/guest/android/emulator.ts`) returns the endpoint and `stop()`. Starting it again uses the same endpoint, so stopping and starting it disconnects and reconnects the assigned device. A boot takes about 3 minutes here.
- `sweepAndroidResidue` (`tests/guest/android/residue.ts`) takes the isolation name. `sweepIsolationResidue` and `deleteHostNetwork` in the tier's `globalSetup.ts` still cover only the first one.
- `startProxyStack` has a `beforeHosting` step, used here for `android-setup`. It always makes a new environment, so restarting hosting with the same assignment needs an option to keep it.
- In `windowsAdb.test.ts`, `runCli` runs a packaged command in the test environment, and `adb` runs the command the launcher printed. Both fail on a nonzero exit code, so the rejections need a variant that returns it. The test for port `5037` has to stay last.
