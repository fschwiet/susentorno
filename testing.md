# Test tiers

susentorno's automated tests are divided into five tiers: `unit`, `cli`, `host-network`, `proxy-stack`, and `guest`. Each tier is named for the **highest observable interface it crosses**—its test surface—not for its size or importance. This makes both test placement and runtime prerequisites predictable.

The tier names use the project's domain vocabulary (see [GLOSSARY.md](GLOSSARY.md)). In particular, `guest` names the domain actor whose behavior is observed, not the virtualization mechanism used by the harness.

| Tier | Package command | Directory | Vitest config | Observable surface |
| --- | --- | --- | --- | --- |
| `unit` | `pnpm test:unit` | `tests/unit/` | `vitest.config.ts` | In-process behavior through a module interface or an intentional internal seam |
| `cli` | `pnpm test:cli` | `tests/cli/` | `vitest.cli.config.ts` | The packaged CLI (`dist/cli.js`) and the filesystem artifacts it generates |
| `host-network` | `pnpm test:host-network` | `tests/host-network/` | `vitest.host-network.config.ts` | Real Hyper-V switch/firewall state created and torn down through the host-network orchestration |
| `proxy-stack` | `pnpm test:proxy-stack` | `tests/proxy-stack/` | `vitest.proxy-stack.config.ts` | The live proxy stack (Docker plus local upstream adapters), without entering a guest |
| `guest` | `pnpm test:guest` | `tests/guest/` | `vitest.guest.config.ts` | Behavior observed through a disposable guest |

## What each tier exercises

- **`unit`** tests call an in-process module interface or intentional internal seam. Using an in-memory or stub adapter does not change the tier because the observation is still made through the module. Unit tests require no external services.

- **`cli`** tests invoke the built, user-facing `susentorno` command and assert on its behavior or generated artifacts. They also run shipped guest programs, such as the ADB launcher, on the host. Several in-process modules may participate, but the observable interface is the packaged command.

- **`host-network`** tests invoke the host-network orchestration against real Hyper-V and real Windows Firewall state — not mocked — always scoped to the `test` isolation name so they never touch a developer's real `susentorno-internal` switch. The packaged CLI's parsing, registration, and output remain covered by the CLI tier/manual verification. This is a deliberate, narrow exception to the "avoid creating new tiers" guidance below and to [ADR-0010](docs/adr/0010-vm-tests-via-qemu-in-wsl2.md)'s "Hyper-V is not the test runtime" stance — see [ADR-0023](docs/adr/0023-cli-owned-host-network-with-real-hyperv-tier.md) for why this specific surface is safe to test for real where guest-boot behavior isn't.

- **`proxy-stack`** tests bring up the real proxy stack, including Envoy in Docker, networking, and local mock upstreams. They observe stack behavior without booting a guest. The tier also runs the ADB service's confined container, with a stub device in place of a phone, and the image's USB programs, which find no phone on the Docker Desktop kernel. The helper that gives the container its phone's node needs a real USB node, so no automated tier runs it successfully end to end. It has been exercised only in manual runs, with a simulated device and with a real phone.

- **`guest`** tests make their observations from inside a disposable guest. They generally cross the CLI and proxy stack too, but the guest is the highest exercised surface. The harness boots real Hyper-V VMs from differencing disks off a golden image it builds itself, on a real Internal switch served by the real `run-hosting` (see [ADR-0025](docs/adr/0025-guest-layer-tested-against-real-hyperv.md)); the only substitution left is a stub `gh`. On failure, diagnostics (serial console, guest journal, route/NAT/resolver dumps) land in `test-results/guest/<timestamp>/<role>/`. Golden-image build evidence is not per run: it lands in `test-results/golden-build/` (`ubuntu/current/` holds the latest build's serial log, plus VM state and a 640x480 console frame if it failed, and `ubuntu/previous/` the attempt before; `windows/screenshots/` holds the Windows build's periodic frames). The Ubuntu build also fails at once when its serial log shows a kernel `Oops`, `BUG:`, general protection fault, or `Kernel panic`.

  The Windows role, `windowsE2e`, runs the packaged `setup-guest-windows` against a disposable Windows 11 guest on the Default Switch, twice. Run 1 deliberately fails at the last post-isolation step (a customized `99-fail.ps1`) and checks the real residual-state footer; run 2 removes that step and must exit `0`. The role then makes its assertions from inside the isolated guest and scans both runs' logs and every artifact for the two passwords. The one substitution is a `gh.cmd` shim (exit `0` for any arguments) at the front of the guest's machine PATH, which shadows the real GitHub.cli that step 01 still installs; Git and everything else arrive from the shipped steps. The golden Windows image carries only a WinGet-ready App Installer. The role takes roughly 25-30 minutes once the image exists (the beforeAll budget is 2 hours), because run 1 installs the whole toolchain and run 2 replays every step, and it writes `reboot-evidence.txt` and both run logs beside the diagnostics.

  The `windowsAdb` role tests ADB access to an assigned Android device, and is opt-in. It runs only when `SUSENTORNO_ANDROID_AVD` names an Android virtual device, and is reported as skipped otherwise. The baseline is a Pixel 6 with API 35. The test boots that device in the Android Emulator, assigns it with `android-setup --emulator-endpoint`, serves it with `run-hosting --android`, and provisions one Windows guest, which starts on the test Internal switch, with `android-setup-guest`. Every ADB assertion then uses the command the launcher printed in the guest. The role also tests what the guest cannot do, each time beside a control that shows the valid path working: raw ADB to the SSH port, a key the service has not enrolled, an SSH session, a reverse forward and forwarding to any other destination are refused, while the proxy stack keeps answering. It moves the guest's one adapter to the Internal switch of a second isolation name, `adb-other`, and shows that the valid key cannot reach the service from there and that the switch's host address exposes no ADB endpoint. Then it disconnects and reconnects the emulator, stops and restarts hosting with and without `--android`, and runs `android-setup --clear`, to show that access ends when it should and that the printed command then fails without starting an ADB server. The emulator boots a second time for that, so the role takes about 20 minutes. An emulator that does not boot is reported as an unmet prerequisite, with the end of its log. `emulator.log`, `accel-check.txt`, and each command's output are kept with the role's other diagnostics.

  The emulator cold boots from a throwaway copy of the virtual device's definition in `test-results/android-emulator`, with new, empty disks, so your own device is never changed. It has no network from the start: it gets no Wi-Fi device, and its other interface leads nowhere. It uses ports `5640` to `5642`, and its host ADB server uses `15137` instead of `5037`, so an ADB server or emulator of your own can keep running.

## Placing a new test

Place a test in the tier for the highest stable interface through which its behavior is observed:

- Direct module call or intentional internal seam → `unit`
- Packaged CLI invocation → `cli`
- Live proxy stack without entering a guest → `proxy-stack`
- Behavior driven or observed inside a disposable guest → `guest`

Composition depth, number of modules involved, line count, and runtime do not determine the tier. Prefer assertions at the highest stable interface that directly exposes the behavior, and do not reach through that interface to inspect private state.

Within a tier, add the test to the file whose existing interface or capability it extends. Create a new file only for a distinct capability. A focused internal seam belongs in `unit` when its contract is independently useful and stable, such as a protocol codec, deterministic state machine, parser, formatter, or adapter with meaningful failure behavior.

Avoid creating new tiers. If a test seems not to fit, first restate the behavior in terms of the highest surface that observes it.

## Prerequisites per tier

Install the project's Node dependencies before running any tier.

| Tier | Additional prerequisites |
| --- | --- |
| `unit` | None. |
| `cli` | A production build (`pnpm build`). The default pipeline builds before this tier. `jq` on PATH is optional: tests that need it self-skip when it is unavailable, and the preflight reports its entry as skipped. The Windows OpenSSH client is optional in the same way, for the tests of the guest's ADB launcher. |
| `host-network` | A Windows host with Hyper-V available (the `vmms` service running), and an elevated (Administrator) PowerShell/terminal. No Docker/WSL2 required. |
| `proxy-stack` | A Windows host, a production build (`pnpm build`), Docker running, and Docker Compose available (`docker compose version` succeeds). Windows Firewall must not block this `node.exe`. Stop any live `susentorno run-hosting` process first. No guest or real credential is required. The first run also needs `dl.google.com` and `gcr.io` to build the ADB image. It keeps the downloaded Platform-Tools in `test-results/android-home`, and leaves the `susentorno-adb` image in Docker. |
| `guest` | A Windows host with Hyper-V available (the `vmms` service running), an elevated (Administrator) PowerShell/terminal, Docker running, Docker Compose available, a running `ssh-agent`, and `SUSENTORNO_WINDOWS_ISO` (required) pointing at an **x64, `en-us`** Windows 11 Enterprise evaluation ISO. That path should be local, not a mapped drive or network share: Hyper-V attaches the ISO directly to the build VM, and mapped drive letters are invisible to it. Stop any live `susentorno run-hosting` process first — this tier binds the real `:80`/`:443` and manages the same Envoy containers. The first run builds a golden Ubuntu image (~20–30 minutes) and a golden Windows image (60–120 minutes; changing the Windows provisioning script, as the `winget-ready` stage did, invalidates the stamp and forces one rebuild); later runs reuse them from `.image-cache/`, which grows by roughly 50–60 GB. Every run hashes the full ISO. The ADB test is optional and has its own prerequisites; see [below](#the-adb-guest-test). |

Guest images are cached in `.image-cache/`. Ubuntu images refresh automatically, but a stale Windows image requires an explicit `SUSENTORNO_WINDOWS_IMAGE_REBUILD=1` rebuild.

A missing live-tier prerequisite is an environmental failure, not a product failure. Each live tier fails fast on its own prerequisites; run `pnpm preflight` to report every tier's missing prerequisites together.

## The preflight suite

The preflight is a **preflight suite, not a tier**. It exercises no product surface; it checks whether this host can run each tier. `pnpm preflight` runs every tier's prerequisites in a few seconds and reports one test per prerequisite, grouped by tier. Unlike a tier, it does not stop at the first failure, so one run lists everything to fix. A tier with no prerequisites appears as an empty, skipped group.

Each tier's prerequisites are an ordered list of `{ name, check }` entries (see `tests/prerequisites.ts`), exported from that tier's `prerequisites.ts`, such as `tests/proxy-stack/prerequisites.ts`. `check` is an async function that resolves when the prerequisite is met and throws an error whose message names the fix when it is not. An optional prerequisite, such as `cli`'s `jq`, resolves with `skipPrerequisite(reason)` when absent; the preflight shows it as a skipped test with that reason, and a tier's `globalSetup` does not treat it as a failure. Windows-only checks (elevation, Hyper-V, Windows Firewall, the Windows ISO) fail on any other platform, such as inside a susentorno Linux guest, with a message that the tier needs a Windows Hyper-V host. The tier's `globalSetup` runs the same list in order and stops at the first failure, so the preflight passing means the tier will get past its own checks.

To add a prerequisite, add an entry to the tier's list. Both the tier's `globalSetup` and the preflight pick it up with no other edit, and removing an entry removes its preflight test. A prerequisite shared by several tiers is listed in each tier that needs it. The tier → list map in `tests/preflight/preflight.test.ts` changes only when a tier is added. The suite's config is `vitest.preflight.config.ts`, and its tests run serially because several checks touch shared host state.

## Running individual tests

Pass a file to its tier command:

```powershell
pnpm test:unit -- .\tests\unit\collisions.test.ts
```

Or select tests by name:

```powershell
pnpm test:unit -- -t "VM share collision detection"
```

Substitute the appropriate tier command when running tests outside `unit`.

### The ADB guest test

Besides the `guest` tier's prerequisites, the `windowsAdb` role needs:

- the Windows Hypervisor Platform feature, so that `emulator -accel-check` succeeds;
- the Android SDK packages `emulator`, `platform-tools`, `build-tools`, `platforms;android-35`, and a system image. The SDK is found through `ANDROID_HOME`, or in `%LOCALAPPDATA%\Android\Sdk`;
- a JDK in `JAVA_HOME`, to sign the test APK, which is built during the test;
- a Pixel 6 API 35 virtual device. Other devices may work but are not the baseline;
- `dl.google.com` and `gcr.io` on the first run. `android-setup` keeps the Platform-Tools it downloads in `.susentorno-host\platform-tools` in your home directory, and leaves the `susentorno-adb` image in Docker.

The emulator and the guest together need about 7 GB of free memory. To run only this test, from an elevated PowerShell:

```powershell
$env:SUSENTORNO_ANDROID_AVD = 'Pixel_6'   # a name from: emulator -list-avds
pnpm test:guest windowsAdb
```

`pnpm preflight` checks everything except that the emulator boots. While the variable is set, a missing prerequisite fails the whole `guest` tier. Unset it to run the other guest tests without an emulator.

## Test support and residue

Support code used by more than one tier lives at the root of `tests/`, including `proxyStack.ts`, `testEnvRoot.ts`, `rmEnvRoot.ts`, `checkDockerRunning.ts`, `checkNoRunningProxy.ts`, `checkElevated.ts`, `checkHypervAvailable.ts`, `checkDockerComposeAvailable.ts`, `requireWindowsHost.ts`, `checkGatewayPortsFree.ts`, `sshAgentIdentity.ts`, `prerequisites.ts`, and `tests/fixtures/`. Tier-specific setup and harness code stays in its tier directory, such as `tests/proxy-stack/globalSetup.ts`, `tests/guest/checkWindowsIso.ts`, and `tests/guest/hyperv/`.

The proxy-stack and guest suites create their throwaway environment under `test-results/.susentorno`. They do not use a repository-root `.susentorno`. A root `.susentorno` may be a manually created, long-running environment and must not be treated as disposable test residue.

The guest tier's startup and teardown sweeps cover both of its isolation names, `test` and `adb-other`: the VMs, host networks, firewall rules, ADB containers, assignments and the emulator. They also remove an Envoy container left by an aborted run, but only one labelled as belonging to the test environment under `test-results`, so a developer's own environment keeps its container.

## usbipd-win fixtures

`tests/fixtures/usbipd-win/` holds output captured from a real usbipd-win 5.3.0: the firewall rule its installer creates and the output of its commands with no device attached, both taken in a disposable Windows guest. It also holds two captures from a physical host, not from a guest: the output of a failed `usbipd attach` while a host `adb.exe` server held the phone, and the output of `usbipd policy list` with no policy rules. Every other usbipd-win fixture in the `unit` tests, such as the JSON of `usbipd state` with a phone in it, was written from the project's documentation and source at tag `v5.3.0`, and is labelled that way in `tests/unit/android/fakeUsbipd.ts`. No real phone has produced any of them yet. When a real capture replaces one, change its label.
