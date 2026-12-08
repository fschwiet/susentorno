# 20: Report USB evidence with `android-check`

**What to build:** On the physical host, an operator runs `susentorno android-check` during an enabled run and sees which link in the USB chain works, which is wrong, and which could not be observed. Building it before the physical checks makes ticket 22 quicker to diagnose.

**Blocked by:** 19 (Attach and verify the assigned phone while hosting)

**Status:** ready-for-agent

- [ ] The command checks, in order: Windows USB visibility, attachment to WSL, the current node, that the container's grant is exactly that node, the ADB authorization state, and a bounded `shell echo`.
- [ ] It uses the saved serial as the expected identity, changes nothing, and needs no elevation.
- [ ] Each check prints `PASS`, `FAIL`, or `INCONCLUSIVE` with the observed state. A check that can't run because an earlier one failed is `INCONCLUSIVE`.
- [ ] Any `FAIL` makes the result `FAIL`. Otherwise any `INCONCLUSIVE` makes it `INCONCLUSIVE`. Only `PASS` exits zero.
- [ ] A missing assignment, no enabled run, or a run belonging to another environment is `INCONCLUSIVE` and names the fix.
- [ ] An emulator assignment reports its USB checks as `INCONCLUSIVE`.
- [ ] `unit` tests cover every result of every check and how results combine. `cli` tests cover the packaged command's output and exit code with no enabled run.
