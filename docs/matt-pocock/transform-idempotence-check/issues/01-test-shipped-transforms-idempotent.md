# 01: Test that the shipped home settings transforms are idempotent

**What to build:** a maintainer who changes a shipped home settings transform so that a second application gives a different result gets a failing test. See `../spec.md`.

**Blocked by:** None (can start immediately).

**Status:** ready-for-review

- [ ] A `cli` tier test, next to the existing applier tests, runs every shipped transform chain (all entries for one target on one platform, in manifest order) through the packaged applier twice with real jq, and asserts that the two results are equal as parsed JSON.
- [ ] Each chain is tested starting from `{}` and from a populated object that holds existing values at the keys the shipped transforms touch, plus unrelated keys.
- [ ] The test does not write to the real home directory.
- [ ] The test fails, not passes vacuously, if the shipped manifest is empty.
- [ ] The test self-skips without `jq`, as its neighbors do.
