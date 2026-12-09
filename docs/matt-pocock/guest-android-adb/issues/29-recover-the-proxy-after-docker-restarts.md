# 29: Recover the proxy container after Docker restarts

**What to build:** While `run-hosting` runs, a Docker Desktop restart does not leave the proxy stopped without notice.

**Blocked by:** None

**Status:** needs-triage

Found while doing [ticket 22](22-check-the-usb-assumptions-on-the-physical-host.md), but not specific to Android. After `docker desktop restart`, and after `docker desktop stop`, `wsl --shutdown`, `docker desktop start`, the Envoy container stayed `Exited (0)` despite `restart: unless-stopped`. Hosting logged nothing about it, and its ADB message said `The proxy stack is not affected`. Guest web access was not tried.

- [ ] The loss is reproduced from a guest, with and without `--android`.
- [ ] Hosting restores the proxy, or reports that it is down.
- [ ] The ADB message does not claim the proxy is unaffected when that is not known.
