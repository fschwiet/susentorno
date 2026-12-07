# Define the ADB isolation boundary

Type: grilling
Status: claimed

## Question

What authority does enabling ADB grant to an untrusted guest, and how is that authority scoped to an environment, an isolation name, and a device? Decide what remains reachable if the ADB server can initiate outbound connections or the guest can run commands on a phone with Wi-Fi or cellular access. Cover another guest on the same Internal switch, a guest on another isolation name, and an additional device appearing on the server. State any deliberate exception to the existing network policy and the conditions under which it is acceptable.

Can the container's network access be bounded independently of the phone's connectivity? Compare preserving the network policy through both paths with an explicit opt-in for a dedicated test phone that the operator keeps offline. Decide what susentorno can enforce or verify and what remains the operator's responsibility. Consider the case where the phone is offline at setup and later regains connectivity while ADB is still available.

## Comments

The user agreed with the proposed first-release direction. Make access opt-in for a dedicated test phone that the operator keeps offline. Susentorno enforces the ADB container's isolation separately. The remaining decision is to specify the enforced container boundary, which guests and USB devices are in scope, and what the host can verify about the phone's connectivity.
