# susentorno

susentorno creates development environments in which coding agents run inside isolated guests while a host-controlled network boundary limits their destinations and supplies credentials without placing usable secrets in the guests.

## Environments and machines

**Environment**: The complete configuration and generated state for one isolated agent workspace, owned by a single working directory. _Avoid_: Deployment, sandbox, project

**Host**: The trusted machine that owns environments, credentials, VM lifecycle, and the guest's controlled network boundary. _Avoid_: Host machine, proxy machine

**Guest**: An untrusted Windows or Ubuntu virtual machine in which coding agents and development tools run. _Avoid_: Agent, client, sandbox

**Supported guest platform**: A repository-approved tuple of operating-system product, edition, architecture, and OS release against which guest setup is supported. A monthly patch or build and the language or licensing channel of a test fixture are not part of the tuple. _Avoid_: Supported version, verified image

**Guest user account**: The single existing account in a guest through which guest setup acts and the human then develops; guest setup never creates it. On Windows it must be a local administrator. _Avoid_: Guest user, development account, guest admin, VM user

**VM share account**: The restricted host-local account a guest authenticates as to read its VM share; never a guest logon. _Avoid_: Share user, SMB user, susentorno account

**Setup phase**: The temporary period in which a guest has general network access so its prerequisites and pre-isolation configuration can be installed. _Avoid_: NAT phase, online phase

**Isolated phase**: The normal operating period in which a guest has no general Internet route and reaches external services only through the proxy stack. _Avoid_: Host-only mode, offline phase

## Network policy

**Proxy stack**: The host-controlled network boundary through which an isolated guest's permitted external traffic flows. _Avoid_: Envoy, proxy container, forwarder

**Upstream trust bundle**: The assembled set of certificate authorities the proxy stack validates terminated upstream connections against, combining the public root program with the host's ambient trust. _Avoid_: CA bundle, trusted_ca, root bundle

**Network policy**: An environment's combined destination handling, resolved from its allow list, auth list, and block list into the proxy stack's actual configuration. _Avoid_: Allowlist, policy file

**Allow list**: The file naming plain passthrough destinations a guest may reach, with no credential handling. _Avoid_: Allowlist, passthrough list

**Auth list**: The file naming destinations the proxy stack TLS-terminates — either to inject a host credential or to observe an authentication candidate. _Avoid_: Authenticated list, credential list

**Block list**: The file naming destinations that are always denied, overriding a matching entry in the allow list or auth list even if one exists. _Avoid_: Blocklist, denylist, blacklist

**Passthrough destination**: An allow list destination whose encrypted traffic remains end-to-end between the guest and the external service. _Avoid_: Normal host, unprotected destination

**Credential-injected destination**: An auth list destination where the proxy stack may replace a recognized placeholder credential with a host credential. _Avoid_: Authenticated destination, terminated host

**Authentication candidate**: An auth list destination whose requests remain unmodified while limited authentication-header evidence is reported to help classify it later. _Avoid_: Credential candidate, observed host

**Open destination**: A destination reached only because `run-hosting --skip-allow-list` turned off allow list enforcement, not because it appears on the allow list, auth list, or block list. _Avoid_: Unlisted destination, skipped destination

**Blocked destination**: A destination denied specifically because it appears on the block list, as distinct from one denied only for not appearing on the allow list. _Avoid_: Denied destination, blacklisted destination

**Internal switch**: The Hyper-V network shared only by the host and isolated guests, with the host acting as the guests' constrained network edge. _Avoid_: Host-only network, VMnet

**Host network**: The Internal switch plus its host IP assignment and inbound firewall rules, provisioned and torn down together as one unit by `create-host-network`/`delete-host-network`. Distinct from **Internal switch**, which names only the Hyper-V object itself. _Avoid_: Internal switch (when the firewall/IP bundle, not just the switch, is meant)

**Isolation name**: The name that selects which parallel set of susentorno host objects a command acts on — the Internal switch and its firewall rules, the share account, and, for the test tiers, the guest VMs and SMB share derived from the same name — so a sandboxed installation can coexist with the default one on the same machine. Omitting it selects the unnamed default. _Avoid_: Sandbox name, test name

**Host-run MCP server**: A Model Context Protocol server process that susentorno launches and owns on the host, reachable from an isolated guest at a dedicated hostname through the proxy stack, giving the guest's coding agents host-credentialed tool access without exposing host credentials to the guest itself. _Avoid_: MCP server, tool server

## Android access

**Assigned phone**: The one USB phone an environment has saved for an isolation name, identified by its USB serial, and the only device guests on that Internal switch can reach through the ADB service. Tests assign an Android Emulator in its place. _Avoid_: Shared phone, connected device, test device

**ADB service**: The opt-in part of `run-hosting` that gives guests on the selected Internal switch access to the assigned phone, comprising a confined ADB server and the SSH listener that forwards only to it. It is separate from the proxy stack, and its failure does not end hosting. _Avoid_: ADB proxy, ADB server (when the whole service is meant)

## Credentials

**Host credential**: A usable credential retained on the trusted host and made available to the proxy stack for a specific external service. _Avoid_: Real token, proxy credential

**Placeholder credential**: A deliberately unusable value stored in a guest that preserves a tool's signed-in configuration shape and signals eligibility for host-credential injection. _Avoid_: Fake credential, guest credential

**Host credential channel**: The association between one external service's host credential, placeholder credential, policy destinations, and refresh lifecycle. _Avoid_: Auth type, secret file, credential channel

**Placeholder mount**: A location in the guest environment where a host credential channel's placeholder credential is deposited so a specific tool discovers it. One channel can have more than one placeholder mount (e.g., the codex channel's placeholder can be mounted at both the Codex CLI's `~/.codex/auth.json` and the Pi Coding Agent's `~/.pi/agent/auth.json`); a mount may also occupy only part of a shared, multi-provider file rather than the entire file. _Avoid_: Guest destination, auth file

**Ambient trust**: The host's non-public trusted roots — those a terminating proxy in front of the host introduces — propagated into a guest so it can validate the same upstreams the host can. Distinct from **Upstream trust bundle**, which is what the proxy stack validates _its_ upstreams against. _Avoid_: extra CAs, corporate roots

## Provisioning

**VM share**: An environment's generated, read-only provisioning bundle exposed to a guest. _Avoid_: Template folder, shared folder

**Customization input**: A user-authored script, resource, or settings transform that an environment incorporates when regenerating its VM shares. _Avoid_: Override, custom template

**Pre-isolation step**: A provisioning step that runs during the setup phase, before the guest loses general network access. _Avoid_: Pre-script, setup script

**Post-isolation step**: A provisioning step that runs after general network access has been removed from the guest. _Avoid_: Post-script, offline script

**Replay**: A rerun of guest setup that returns the guest to the setup phase and runs every provisioning step again from the start, rather than resuming where a failure stopped. _Avoid_: Resume, retry

**Home settings transform**: An ordered, declarative customization that merges environment-specific values into a guest user's JSON settings. _Avoid_: jq file, settings patch

**Guest role**: One disposable guest identity within the guest test tier, from which its VM name, differencing disk, diagnostic channel, and artifacts directory all derive. Follows **Isolation name** in reaching from domain vocabulary into the test tiers. _Avoid_: test guest, VM name
