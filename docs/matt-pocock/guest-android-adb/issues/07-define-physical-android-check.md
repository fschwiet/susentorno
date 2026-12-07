# Define the physical-host Android check

Type: grilling
Status: claimed
Blocked by: 04

## Question

What evidence should a proposed `susentorno android-check` command collect on the physical Windows host? Decide how it identifies an explicitly selected USB device, how it reports USB visibility, backend ownership, ADB authorization, and a harmless device command, and how it distinguishes a failed check from an inconclusive one. Decide whether it should also coordinate a guest-side probe or report host-local and guest-side evidence as distinct outcomes.

With the intended phone's regular settings, how should acceptance verify that ADB still works after the screen locks and the phone idles? After a cable disconnect or USB reset, verify that access closes and resumes only for the same verified phone. Record whether unlocking, a fresh authorization prompt, or any other operator action is required. Include a second connected phone as a check that the container's USB grant is limited to the assigned device. [Choose the ADB server and device transport](03-choose-adb-server-and-device-transport.md)
