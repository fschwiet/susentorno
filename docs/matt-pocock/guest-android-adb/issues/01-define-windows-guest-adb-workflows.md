# Define the Windows guest ADB workflows

Type: grilling
Status: claimed

## Question

Which workflows must work through native `adb.exe` during the isolated phase? Define acceptance examples for discovery, shell, logcat, APK installation, and file transfer. Decide whether `adb forward` or `adb reverse` must reach a service in the Windows guest, and whether tools that assume the default local ADB port are part of the first release. Define what should happen if the guest already has a local ADB server.
