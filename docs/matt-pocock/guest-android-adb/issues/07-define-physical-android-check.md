# Define the physical-host Android check

Type: grilling
Status: claimed
Blocked by: 04

## Question

What evidence should a proposed `susentorno android-check` command collect on the physical Windows host? Decide how it identifies an explicitly selected USB device, how it reports USB visibility, backend ownership, ADB authorization, and a harmless device command, and how it distinguishes a failed check from an inconclusive one. Decide whether it should also coordinate a guest-side probe or report host-local and guest-side evidence as distinct outcomes.

With the intended phone's regular settings, how should acceptance verify that ADB still works after the screen locks and the phone idles? After a cable disconnect or USB reset, verify that access closes and resumes only for the same verified phone. Record whether unlocking, a fresh authorization prompt, or any other operator action is required. Include a second connected phone as a check that the container's USB grant is limited to the assigned device. [Choose the ADB server and device transport](03-choose-adb-server-and-device-transport.md)

## Comments

The first discussion round proposed three choices.

1. Run `susentorno android-check` against an already enabled hosting run for host evidence. Require a separately run probe from the isolated Windows guest for physical acceptance.
2. Use one named phone as the first-release baseline and require a second connected phone to verify exclusion. Identify the baseline model and Android version when known.
3. Repeat the ADB probe after 10 minutes locked and idle with the assigned phone's usual lock and USB settings. Test unplug and USB reset separately, and record any operator action needed for recovery. On supported devices with USB Protection, reconnecting while locked can behave differently from keeping an existing connection open through screen lock. [Android USB Protection](https://support.google.com/android/answer/16778864)

The operator approved separate host and guest probes and a 10-minute locked idle interval. The operator made the second-phone exercise optional. The physical acceptance record can identify the assigned phone's model and Android version when the test runs.

The second discussion round is awaiting operator input on two proposals.

4. Read the selected environment's saved USB serial and inspect the enabled run without changing it. Report Windows USB visibility, WSL 2 attachment, the dedicated container's exact USB device grant, ADB authorization, and a bounded `shell echo` response. Run discovery and the same shell probe separately through the Windows guest tunnel.
5. Return `PASS` when the required host observations agree, `FAIL` on an observed mismatch, and `INCONCLUSIVE` when a prerequisite or observation is unavailable. Only `PASS` exits zero. Physical acceptance requires guest evidence and observed recovery after both unplug and USB reset. Record a skipped second-phone exercise without blocking acceptance.
