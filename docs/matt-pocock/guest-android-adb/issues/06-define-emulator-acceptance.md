# Define emulator-backed acceptance from a development guest

Type: grilling
Status: claimed
Blocked by: 05

## Question

What must an Android Emulator test prove when development takes place inside a susentorno guest? Define which test launches an emulator alongside the ADB server and which assertions originate from a separate disposable Windows guest across the Internal switch. Identify the rejection and cleanup cases, where the assertions fit in the existing test tiers, and how to detect unavailable or unreliable emulator acceleration. State which claims still require the physical host.
