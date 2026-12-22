# 33: Warn about the phone's network without asking

**What to build:** `run-hosting --android` prints the warning about the phone's own network and carries on. It does not stop to wait for a `[y/N]` answer.

**Blocked by:** None

**Category:** enhancement

**Status:** needs-triage

Raised by the maintainer during [ticket 23](23-accept-the-feature-on-the-physical-host.md): the message is enough without blocking on a confirmation, since the operator already has to enable USB debugging on the phone to use the feature. The prompt today:

```
Guests will be able to run commands on the USB phone <serial>, and its own network is outside network policy. Is it offline, with Wi-Fi and mobile data off, and will it stay offline for this run? [y/N]
```

The warning should still say that the phone must be offline and stay offline, worded as a statement.

The confirmation is more than the prompt, so these change with it:

- `src/android/adbOptIn.ts`: `confirmOffline`, and the refusal when there is no terminal to ask at.
- `run-hosting --android-phone-offline`, which exists only to answer the prompt. To decide at triage: remove it, or keep accepting it and ignore it so that existing scripts still start.
- ADR 0034, which says the operator confirms the phone is offline at each opt-in; also the spec and `setup-android.md`.
- The tests for the prompt and the option, including `tests/unit/docs/androidOperatorGuideDocs.test.ts`, which quotes the messages.
