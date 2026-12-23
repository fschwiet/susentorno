Status: ready-for-agent

# Warn about home settings transforms that are not idempotent

## Problem Statement

Guest setup recovers from failure by replay, so every provisioning step has to be idempotent. That includes applying the home settings transforms, which run again on every replay and every time the user runs the apply step by hand.

Nothing checks this. A transform such as `.plugins += ["x"]` previews cleanly in `update-shares`, applies cleanly in the guest, and then adds a duplicate on every later run. The user only finds out by reading the settings file in the guest.

## Solution

susentorno applies each target's transforms a second time to their own output and warns when the result changes.

- On the host, `update-shares` (with or without `--dry-run`) does this starting from an empty object.
- In the guest, the apply step does this starting from the real settings file, whether guest setup runs the step or the user runs the apply script directly.

The result is a warning only. Nothing is blocked, no exit code changes, and the files written are the same as today.

The check can show that transforms are not idempotent. It cannot prove that they are, so a clean run prints nothing and never claims the transforms were verified.

The transforms susentorno ships are also covered by an automated test.

## User Stories

1. As a user writing a home settings transform, I want `update-shares` to warn me when it is not idempotent, so that I can fix it before any guest runs it.
2. As a user writing a home settings transform, I want the warning to name the target and the transforms involved, so that I know which files to edit.
3. As a user, I want the warning to say which platforms are affected, so that I know which guests will see the problem.
4. As a user previewing with `--dry-run`, I want the same warning, so that I can check transforms without changing the VM shares.
5. As a user, I want `update-shares` to still copy the shares and exit successfully when it warns, so that a deliberate or false-positive case never blocks me.
6. As a user with several transforms for one target, I want them checked together in manifest order, so that an interaction between them is caught even when each is idempotent alone.
7. As a user, I want Linux and Windows chains checked separately, so that a platform-only transform is judged only with the transforms that run beside it.
8. As a user, I want one warning for a problem that both platforms share, so that the output is not repeated.
9. As a user, I want a difference in key order or formatting alone to be ignored, so that I am not warned about changes that do not matter.
10. As a user, I want a transform that fails only when applied a second time to be reported, so that I learn a replay would fail.
11. As a user, I want the existing `{}` preview output unchanged, so that I can still see what each transform produces.
12. As a user, I want the existing behavior for a transform that fails its first preview unchanged (error, nothing copied), so that broken jq is still stopped.
13. As a user, I want no warning from the shipped defaults, so that a warning always means something.
14. As a developer in a guest, I want the apply step to check against my real settings file, so that problems that only appear with existing data are caught.
15. As a developer in a guest, I want the warning when I run the apply script directly, so that I see it while iterating on a transform.
16. As a user running guest setup, I want the warning not to fail the step, so that an isolated guest is still set up.
17. As a developer in a guest, I want the second application kept in memory, so that checking never writes a settings file.
18. As a user with an existing environment, I want to get the guest-side check by running `update-shares`, so that I do not have to recreate the environment.
19. As a susentorno maintainer, I want a test that applies every shipped transform twice, so that a non-idempotent default cannot be released.
20. As a susentorno maintainer, I want that test to start from populated settings as well as `{}`, so that a transform that only acts on existing data is still tested.

## Implementation Decisions

- **The check:** for one target, apply its transform chain to an input, giving the first result, then apply the same chain to the first result. The transforms are not idempotent for that input if the two results differ as parsed JSON.
- **Chain, not single transform:** a chain is every manifest entry for one target on one platform, in manifest order. Each entry's output is the next entry's input.
- **One shared check:** host and guest use the same logic from the home settings transform module, with the jq runner it already accepts.
- **Host input is `{}`:** the check in `update-shares` runs separately for Linux and Windows. It groups entries by the target string written in the manifest, because guest environment variables and home directory cannot be resolved on the host. Two spellings of the same file are therefore checked as separate targets on the host; the guest check, which groups by resolved path, covers that.
- **Guest input is the real file:** the input is what the chain's first transform received in the normal apply, including the `{}` fallback for a missing or unparseable file. The first result is what was written to the target.
- **Skip on failure:** if any transform for a target fails in the normal preview or apply, that target is not checked; the existing error reporting stands.
- **Second-pass failure:** a jq error during the second application is a warning that includes the jq message. It does not change the exit code.
- **Warnings** go to standard error, contain the words "not idempotent" (or, for a second-pass failure, say the second application failed), name the target and its transforms, and say that replay will apply them again.
- **No success message** about idempotence.
- **Delivery:** the guest check is part of the bundled applier, which already reaches both VM shares.
- **ADR:** this supports the existing requirement in ADR-0031 that every step is idempotent. No new ADR is needed. The user documentation for home settings transforms should mention the warning and that its absence is not proof.

## Testing Decisions

Tests assert only on what a user sees: exit code, output, and the files written. Both seams already exist, and both are in the `cli` tier. Tests that need `jq` self-skip without it, as their neighbors do.

**The `update-shares` command**, next to the existing `update-shares` tests:

- A transform that appends to an array warns, the shares are still copied, and the exit code is 0.
- The same with `--dry-run`, with nothing copied.
- Two transforms for one target that are idempotent alone but not together warn. Example: one sets `.y = .x`, the next sets `.x = 1`.
- The shipped defaults produce no warning.

**The packaged applier**, next to the existing applier tests:

- Every shipped transform chain, applied twice with real jq, gives the same result, starting from `{}` and from a populated object. The populated object should hold existing values at the keys the shipped transforms touch, plus unrelated keys.
- A transform that only misbehaves on existing data (for example, one that appends only when a key is present) warns when the target has that data, exits 0, and leaves the target holding the result of one application.
- A run over an idempotent transform prints no warning.

The bash and PowerShell wrappers only run the applier and pass its output through, so they need no new tests. No `guest` tier test is added.

## Out of Scope

- Proving that a transform is idempotent for every input.
- Running the host check against sample or user-supplied settings files.
- Failing, blocking, or reverting anything on a warning.
- Fixing a settings file that already holds duplicates.
- Checking pre-isolation steps, post-isolation steps, or customization inputs other than home settings transforms.

## Further Notes

`{}` alone misses transforms that act only on existing data, such as `if .permissions then .permissions.allow += ["x"] else . end` or `.hooks[]?.args += ["-v"]`. That is why the guest check exists.

A transform whose output depends on the time or environment can warn even though the user intends it. The warning is harmless there.
