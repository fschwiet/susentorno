# Define the physical-host Android check

Type: grilling
Blocked by: 04

## Question

What evidence should a proposed `susentorno android-check` command collect on the physical Windows host? Decide how it identifies an explicitly selected USB device, how it reports USB visibility, backend ownership, ADB authorization, and a harmless device command, and how it distinguishes a failed check from an inconclusive one. Decide whether it should also coordinate a guest-side probe or report host-local and guest-side evidence as distinct outcomes.
