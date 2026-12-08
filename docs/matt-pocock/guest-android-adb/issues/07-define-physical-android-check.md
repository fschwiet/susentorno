# Define the physical-host Android check

Type: grilling
Status: resolved
Blocked by: 04

## Question

What evidence should a proposed `susentorno android-check` command collect on the physical Windows host? Decide how it identifies an explicitly selected USB device, how it reports USB visibility, backend ownership, ADB authorization, and a harmless device command, and how it distinguishes a failed check from an inconclusive one. Decide whether it should also coordinate a guest-side probe or report host-local and guest-side evidence as distinct outcomes.

With the intended phone's regular settings, how should acceptance verify that ADB still works after the screen locks and the phone idles? After a cable disconnect or USB reset, verify that access closes and resumes only for the same verified phone. Record whether unlocking, a fresh authorization prompt, or any other operator action is required. Should a second connected phone be required to verify that the container's USB grant is limited to the assigned device? [Choose the ADB server and device transport](03-choose-adb-server-and-device-transport.md)

## Answer

- **Host probe.** Run `susentorno android-check` on the physical Windows host against an already enabled hosting run. The command observes the run and uses the selected environment's saved USB serial as the expected identity. Report Windows USB visibility, `usbipd-win` attachment to WSL 2, the current device node, and whether the dedicated Docker container's USB grant covers exactly that verified node. Report the ADB authorization state and, once authorized, verify a bounded `shell echo` response through the dedicated server. Treat the Windows bus ID and Linux device node as locators for the current attachment. [Choose the ADB server and device transport](03-choose-adb-server-and-device-transport.md)
- **Host result.** Report `PASS` when all required host checks succeed, `FAIL` when a check observes a mismatch, and `INCONCLUSIVE` when a prerequisite or required observation is unavailable. Identify the affected check and the observed state. Exit zero only for `PASS`.
- **Guest probe.** Run a separate check from the isolated Windows guest. Use native `adb.exe` with the explicit endpoint provided by the guest tunnel. Verify discovery of exactly the assigned phone and repeat the harmless shell probe. Record host and guest results separately and require both for overall physical acceptance. [Choose how the guest reaches the ADB server](04-choose-guest-adb-connection.md)
- **Lock and recovery.** Record the assigned phone's model and Android version and verify the phone's actual ADB authorization flow. Establish access, lock the screen, leave the phone idle for 10 minutes with its usual lock and USB settings, and repeat the guest probe while it is still locked. Exercise cable unplug and USB reset separately. For each, verify loss of device access and recovery only after the host re-verifies the assigned phone and resolves its current node. Record whether recovery required unlocking the phone, approving the ADB key again, or another operator action. [Define how ADB access is enabled and revoked](05-define-adb-lifecycle.md) and [Android USB Protection](https://support.google.com/android/answer/16778864)
- **Second phone.** The single-device grant and guest discovery checks are required. The operator may connect a second phone to verify that the container's grant and guest discovery still cover only the assigned phone. Record the exercise as skipped if omitted.

## Comments

The first discussion round proposed three choices.

1. Run `susentorno android-check` against an already enabled hosting run for host evidence. Require a separately run probe from the isolated Windows guest for physical acceptance.
2. Use one named phone as the first-release baseline and require a second connected phone to verify exclusion. Identify the baseline model and Android version when known.
3. Repeat the ADB probe after 10 minutes locked and idle with the assigned phone's usual lock and USB settings. Test unplug and USB reset separately, and record any operator action needed for recovery. On supported devices with USB Protection, reconnecting while locked can behave differently from keeping an existing connection open through screen lock. [Android USB Protection](https://support.google.com/android/answer/16778864)

The operator approved separate host and guest probes and a 10-minute locked idle interval. The operator made the second-phone exercise optional. The physical acceptance record can identify the assigned phone's model and Android version when the test runs.

The operator approved both proposals in the second discussion round.

4. Read the selected environment's saved USB serial and inspect the enabled run without changing it. Report Windows USB visibility, WSL 2 attachment, the dedicated container's exact USB device grant, ADB authorization, and a bounded `shell echo` response. Run discovery and the same shell probe separately through the Windows guest tunnel.
5. Return `PASS` when the required host observations agree, `FAIL` on an observed mismatch, and `INCONCLUSIVE` when a prerequisite or observation is unavailable. Only `PASS` exits zero. Physical acceptance requires guest evidence and observed recovery after both unplug and USB reset. Record a skipped second-phone exercise without blocking acceptance.
