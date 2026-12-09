# `run-hosting` owns the whole hosting lifecycle as one long-running command

`run-hosting` is the single foreground command that owns the proxy stack and its supporting host services. It reads the allow, auth, and block lists; writes current Claude and Codex secrets; assembles upstream trust; derives the TLS leaf; starts and supervises Envoy colors and declared host-run MCP servers; streams classified access logs; and serves the gateway forwarder, DNS, and DHCP. It watches all three policy files and the Claude and Codex credential sources, applying changes without a separate build or log-viewer command; `mcp-servers.yaml` is deliberately read only at startup.

## Considered Options

- **Separate configuration generation and log-following commands.** Rejected because policy and credential changes need to take effect automatically, and an independent Docker log follower would lose the container across a swap.

## Consequences

- `run-hosting` must remain running for an isolated guest to obtain an address, resolve names, and reach permitted destinations.
- Credential and policy changes use [[blue-green-container-swap-for-restarts]] through the stable gateway described by [[loopback-publish-with-node-forwarder]].
- A fatal MCP-server or proxy-stack failure tears down the owned services together rather than leaving a silently degraded subset. The opt-in ADB service is the one exception: its faults after startup are reported and never end hosting ([[adb-through-a-dedicated-ssh-listener]]).
- A proxy container that stops while `run-hosting` runs, for example when Docker restarts, is a loss, not a fatal error at once. Hosting reports it once and restores the proxy, retrying while Docker is unavailable. Each attempt reads the policy and credentials as they are then, and an attempt whose inputs changed while it started is redone, so what serves is never older than them. An attempt also accepts the lost color serving again by itself, and follows its access log again. Only if the proxy is not serving 5 minutes after the loss was detected does hosting exit nonzero through its normal fatal path; every Docker command is cancelled at that limit, so a hung one cannot keep the process alive. A swap that fails is a loss only after the same number of consecutive failed checks.
