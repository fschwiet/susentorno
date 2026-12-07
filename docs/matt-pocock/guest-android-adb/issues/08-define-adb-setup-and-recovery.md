# Define the host and guest ADB setup and recovery workflow

Type: grilling
Status: claimed
Blocked by: 05, 07

## Question

What host and guest steps should the spec document from assigning a USB phone through running the first ADB command? Decide what the host CLI owns, how the separate command targets and provisions an existing isolated Windows guest, which steps require elevation or phone interaction, and where the physical-host check fits.

For each agreed failure state, decide what the operator should see and how they recover. Cover an inactive endpoint, a missing or unauthorized phone, a guest port conflict, a failed service, and permanent removal of the assignment and its authorization material.
