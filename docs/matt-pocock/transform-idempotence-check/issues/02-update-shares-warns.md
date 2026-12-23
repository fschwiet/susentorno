# 02: `update-shares` warns when home settings transforms are not idempotent

**What to build:** a user who runs `update-shares`, with or without `--dry-run`, is warned when the transforms for a target, applied to `{}` and then again to their own output, change the result. The warning never blocks anything. See `../spec.md`.

**Blocked by:** None (can start immediately).

**Status:** ready-for-review

- [x] The check lives in the home settings transform module and can take any starting input, so that the guest applier can reuse it.
- [x] A chain is every manifest entry for one target on one platform, in manifest order. Linux and Windows are checked separately, grouping by the target string as written in the manifest.
- [x] Results are compared as parsed JSON, so key order and formatting are ignored.
- [x] The warning goes to standard error, says "not idempotent", names the target, its transforms and the affected platforms, and says that replay will apply them again.
- [x] A problem shared by both platforms is reported once.
- [x] A jq error on the second application only is a warning that says the second application failed and includes the jq message.
- [x] A target with a transform that fails its first application is not checked, and the existing error behavior is unchanged.
- [x] Warnings do not change the exit code or what is copied. Nothing is printed about idempotence when there is no problem.
- [x] The existing `{}` preview output is unchanged.
- [x] `cli` tier tests cover: an appending transform (warns, shares copied, exit 0); the same with `--dry-run` (warns, nothing copied); two transforms that are idempotent alone but not together, such as `.y = .x` followed by `.x = 1` (warns); and the shipped defaults (no warning).
- [x] The user documentation for home settings transforms mentions the warning and that its absence is not proof of idempotence.
