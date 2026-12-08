# Define the Windows guest ADB workflows

Type: grilling
Status: resolved

## Question

Which workflows must work through native `adb.exe` during the isolated phase? Define acceptance examples for discovery, shell, logcat, APK installation, and file transfer. Decide whether `adb forward` or `adb reverse` must reach a service in the Windows guest, and whether tools that assume the default local ADB port are part of the first release. Define what should happen if the guest already has a local ADB server.

## Answer

The first release supports native `adb.exe` in the Windows guest during the isolated phase. Acceptance covers the following workflows against the assigned Android device.

- Discover the device with `adb devices`.
- Run a device command with `adb shell` and read device logs with `adb logcat`.
- Install an APK from the Windows guest with `adb install`.
- Transfer files in both directions between the Windows guest and the device with `adb push` and `adb pull`.

Guest-local services that depend on `adb forward` or `adb reverse` are outside the first-release workflow contract. [Choose how the guest reaches the ADB server](04-choose-guest-adb-connection.md) covers endpoint selection, coexistence with a guest-local server, and any support for tools that assume the default ADB port. [Define the ADB isolation boundary](02-define-adb-isolation-boundary.md) covers what the protocol may expose beyond the required workflows.
