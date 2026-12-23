# 03: The guest apply step warns using the real settings file

**What to build:** when home settings transforms are applied in a guest, whether by guest setup or by running the apply script directly, the user is warned if applying a target's chain a second time would change what was just written. This catches transforms that only act on existing data, which the `{}` check on the host cannot see. See `../spec.md`.

**Blocked by:** 02 (`update-shares` warns when home settings transforms are not idempotent).

**Status:** ready-for-review

- [x] The applier reuses the check from 02, grouping by resolved target path. Its starting input is what the chain's first transform received in the normal apply, including the `{}` fallback for a missing or unparseable file.
- [x] The second application is kept in memory. The target holds the result of one application.
- [x] The warning names the target and its transforms, says "not idempotent" and that replay will apply them again, and goes to standard error.
- [x] A jq error on the second application only is a warning that includes the jq message.
- [x] A target with a transform that fails its normal application is not checked.
- [x] Warnings do not change the applier's exit code, and a run with no problem prints nothing about idempotence.
- [x] `cli` tier tests run the packaged applier and cover: a transform that appends only when a key is present, against a target that has it (warns, exit 0, one application written); and an idempotent transform (no warning).
- [x] An existing environment gets the check after `update-shares`, through the bundled applier in both VM shares.
- [x] The user documentation says that the apply step in the guest also warns.
