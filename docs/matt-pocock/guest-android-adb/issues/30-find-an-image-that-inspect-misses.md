# 30: Find an ADB image that `docker image inspect` misses

**What to build:** `run-hosting --android` does not report a built ADB image as missing.

**Blocked by:** None

**Status:** needs-triage

Found in [ticket 22](22-check-the-usb-assumptions-on-the-physical-host.md), once. Hosting refused with `the ADB image ... is not built`. `docker image inspect <name>:<tag>` said `No such image`, while `docker run` by the same name, `inspect` by ID and `inspect docker.io/library/<name>:<tag>` worked (containerd image store). Adding and removing another tag cleared it. A delete and rebuild did not reproduce it.

- [ ] The image check also succeeds in this state, or the message says how to recover.
