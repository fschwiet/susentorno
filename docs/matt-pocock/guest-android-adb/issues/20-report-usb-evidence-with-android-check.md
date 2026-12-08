# 20: Report USB evidence with `android-check`

**What to build:** On the physical host, an operator runs `susentorno android-check` during an enabled run and sees which link in the USB chain works, which is wrong, and which could not be observed. Building it before the physical checks makes ticket 22 quicker to diagnose.

**Blocked by:** 19 (Attach and verify the assigned phone while hosting)

**Status:** ready-for-review

- [x] The command checks, in order: Windows USB visibility, attachment to WSL, the current node, that the container's grant is exactly that node, the ADB authorization state, and a bounded `shell echo`.
- [x] It uses the saved serial as the expected identity, changes nothing, and needs no elevation.
- [x] Each check prints `PASS`, `FAIL`, or `INCONCLUSIVE` with the observed state. A check that can't run because an earlier one failed is `INCONCLUSIVE`.
- [x] Any `FAIL` makes the result `FAIL`. Otherwise any `INCONCLUSIVE` makes it `INCONCLUSIVE`. Only `PASS` exits zero.
- [x] A missing assignment, no enabled run, or a run belonging to another environment is `INCONCLUSIVE` and names the fix.
- [x] An emulator assignment reports its USB checks as `INCONCLUSIVE`.
- [x] `unit` tests cover every result of every check and how results combine. `cli` tests cover the packaged command's output and exit code with no enabled run.

## Comments

### Record (2026-12-08)

Nothing ran against `usbipd-win` or a phone; the Windows side uses the fakes from ticket 18, and the guest tier and emulator were not run.

#### What was built

- `src/android/adbCheck.ts`: `runAndroidCheck(isolationName, deps)`, `combineResults`, `formatAndroidCheck`. Preconditions (Environment, Host network, Assignment, Enabled run) come first; then the six checks in order. A check runs only if every earlier one passed, otherwise it is `INCONCLUSIVE: not checked: <earlier> was <result>`. Each check is bounded at 60 s (`INCONCLUSIVE` on expiry).
- `src/android/adbDeviceProbe.ts`: `readFirstDeviceState` (uses `trackAdbDevice`) and `runShellEcho`, both bounded at 10 s by the command.
- `src/commands/androidCheck.ts`, registered in `src/cli.ts`. `findAdbContainers` also reports `otherDeviceAccess` (privileged, groups, cgroup rules, device requests); `SERVER_RELAY` and `sameSerial` are exported.

#### Results per check

| Check | PASS | FAIL | INCONCLUSIVE |
| --- | --- | --- | --- |
| Windows USB visibility | `locate` finds exactly one device with the serial | none has it, or more than one | usbipd-win missing, state unreadable, unsafe serial, timeout |
| Attachment to WSL | state shows it attached | visible but not attached (says if unbound: rerun android-setup) | earlier check not PASS |
| Current node | exactly one Linux device with the serial (case-insensitive) | none or several | Linux side unreadable (docker, image), timeout, earlier |
| Container grant | one container; label `usb:<serial>`; exactly one node equal to the current node; groups exactly [20777]; not privileged; no cgroup rules or device requests | no container, several, wrong label, any other node or access | docker unreadable, timeout, earlier |
| ADB authorization | server lists the device ready | `unauthorized` | not ready/unauthorized, stream error or timeout, earlier |
| Shell echo | fixed `echo susentorno-android-check` returns it | server refuses it, or another answer | timeout, stream error, earlier |

Preconditions (no environment, no host network, no assignment or a damaged one, no enabled run, a run of another environment) and emulator assignments are `INCONCLUSIVE` and name the fix. The run is found by probing the SSH listener with this assignment's keys (`other-keys` means another environment) and by the container's environment and isolation labels.

#### Samples

```text
PASS         Container grant: the container holds only /dev/bus/usb/001/005, with group 20777 and no other device access
Result: PASS

FAIL         Container grant: the container's grant is not exactly the current node: it holds /dev/bus/usb/001/004, but the current node is /dev/bus/usb/001/005
INCONCLUSIVE ADB authorization: not checked: Container grant was FAIL
Result: FAIL

INCONCLUSIVE Enabled run: no ADB service answers at 192.168.67.1:15022, so no run has ADB enabled for host network 'test'. Start 'susentorno run-hosting --android --isolation-name test' in this directory, then rerun.
Result: INCONCLUSIVE
```

#### Design decisions and uncertainties

- **The Linux side is read with `createUsbLinuxSide().listDevices()`, a short-lived `docker run --rm` container with no device, no network and no mount.** Neither the ticket nor the spec says so explicitly; they say `android-check` changes nothing, and ticket 19's handoff names this function. It is not the helper container and changes no node.
- A missing container while the phone is attached and its node known is `FAIL` (an observed absence). It can appear for a few seconds while a run attaches; rerun.
- The echo targets `host:transport:<saved serial>`, never device text. If the device's ADB serial differs in case from the saved one the server would refuse it (reported as FAIL); not seen with a real phone.
- `not answering` (offline, still connecting, not listed) is `INCONCLUSIVE`, not FAIL, since it can be transient.
- Needs no elevation: no PowerShell or elevation check is used; usbipd `state` needs none per ticket 18's sources. A non-elevated (Medium integrity) run of the packaged command worked, and `docker ps` ran at Medium integrity with exit 0. usbipd-win was not installed, so its non-elevated behaviour is unobserved.
- A timed-out observer's process may keep running briefly; the command exits explicitly after printing.

#### Verification

After the last code edit: `pnpm format:check`, `pnpm lint`, `pnpm typecheck` clean; `pnpm test:unit` 160 files, 1955 tests passed (1887 at the start); `pnpm build`; `pnpm test:cli` 95 passed, 1 skipped; `pnpm test:proxy-stack` 91 passed. `host-network` and `guest` not run (code they exercise is unchanged).
