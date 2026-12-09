import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  runHostingLoop,
  type RunHostingConfig,
  type RunHostingDeps,
} from '../../src/runHosting/runHostingLoop';
import type { CredentialChannelConfig } from '../../src/runHosting/credentialChannel';
import type { Credentials, ColorPorts, Color } from '../../src/runHosting/types';

const MIN = 60_000;

const VALID_ALLOWLIST = 'pypi.org:443\n';
const VALID_AUTHLIST = '#pragma claude authenticated\napi.anthropic.com:443\n';

const INVALID_ALLOWLIST = ['#pragma claude authenticated', '*.bad.example.com:443', ''].join('\n');

const COLLISION_ALLOWLIST = 'shared.example.com:443\n';
const COLLISION_AUTHLIST =
  '#pragma claude authenticated\napi.anthropic.com:443\nshared.example.com:443\n';

const PASS_LINE = 'envoy-1  | CFGM|pass|2026-07-10T12:00:00|pypi.org|-|-|-|-|-|-';
const CRED_LINE =
  'envoy-1  | CFGM|term|2026-07-10T12:00:01|api.anthropic.com|api.anthropic.com|via_upstream|200|-|10|100|-';

function claudeChannelConfig(
  creds: { value: Credentials },
  mocks: {
    writeSecret: (creds: Credentials, path: string) => void;
    nudgeRefresh: () => Promise<{ ok: boolean; stderr: string }>;
  },
  overrides: Partial<CredentialChannelConfig> = {},
): CredentialChannelConfig {
  return {
    name: 'claude',
    credentialsPath: '/fake/.credentials.json',
    secretPath: '/fake/sds-secret.yaml',
    readCredentials: () => creds.value,
    writeSecret: mocks.writeSecret,
    nudgeRefresh: mocks.nudgeRefresh,
    refreshWindowMs: 3 * MIN,
    retryIntervalMs: 2 * MIN,
    maxAttempts: 3,
    refreshEnabled: true,
    ...overrides,
  };
}

function baseConfig(channels: CredentialChannelConfig[]): RunHostingConfig {
  return {
    channels,
    policyPaths: {
      allowList: '/fake/allow-list.txt',
      authList: '/fake/auth-list.txt',
      blockList: '/fake/block-list.txt',
    },
    readyTimeoutMs: 30_000,
    drainTimeoutMs: 30_000,
  };
}

interface Harness {
  deps: RunHostingDeps;
  creds: { value: Credentials };
  allowlist: { value: string | null };
  channelConfig: CredentialChannelConfig;
  fireCredentials: (path?: string) => void;
  fireAllowlist: () => void;
  fireSigint: () => void;
  fireSigterm: () => void;
  feedLogLine: (raw: string) => void;
  endLogStream: () => void;
  mocks: {
    writeSecret: ReturnType<typeof vi.fn<(creds: Credentials, path: string) => void>>;
    allocatePorts: ReturnType<typeof vi.fn>;
    bringUpColor: ReturnType<typeof vi.fn>;
    waitColorReady: ReturnType<typeof vi.fn>;
    isColorServing: ReturnType<typeof vi.fn>;
    setActiveBackend: ReturnType<typeof vi.fn>;
    beginColorDrain: ReturnType<typeof vi.fn>;
    drainBackend: ReturnType<typeof vi.fn>;
    stopColor: ReturnType<typeof vi.fn>;
    nudgeRefresh: ReturnType<typeof vi.fn<() => Promise<{ ok: boolean; stderr: string }>>>;
    buildConfig: ReturnType<typeof vi.fn>;
    ensureLeaf: ReturnType<typeof vi.fn>;
    startLogStream: ReturnType<typeof vi.fn>;
    stopLogStream: ReturnType<typeof vi.fn>;
    watchClose: ReturnType<typeof vi.fn>;
    log: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
    allocateMcpPorts: ReturnType<typeof vi.fn>;
    spawnMcpServer: ReturnType<typeof vi.fn>;
    probeMcpReady: ReturnType<typeof vi.fn>;
    killProcessTree: ReturnType<typeof vi.fn>;
  };
}

function makeHarness(
  initial: Credentials,
  initialAllowlist: string | null = VALID_ALLOWLIST,
): Harness {
  const creds = { value: initial };
  const allowlist = { value: initialAllowlist };
  const credentialCbs = new Map<string, () => void>();
  let allowlistCb: (() => void) | null = null;
  let sigintCb: (() => void) | null = null;
  let sigtermCb: (() => void) | null = null;
  let onLine: ((raw: string) => void) | null = null;
  let onEnd: (() => void) | null = null;
  const watchClose = vi.fn();

  let portSeq = 0;
  const nextPorts = (): ColorPorts => {
    portSeq += 1;
    return { httpsPort: 20000 + portSeq, httpPort: 21000 + portSeq, adminPort: 22000 + portSeq };
  };

  const mocks = {
    writeSecret: vi.fn<(creds: Credentials, path: string) => void>(),
    allocatePorts: vi.fn(async () => nextPorts()),
    bringUpColor: vi.fn().mockResolvedValue(undefined),
    waitColorReady: vi.fn().mockResolvedValue({ ready: true }),
    isColorServing: vi.fn().mockResolvedValue(true),
    setActiveBackend: vi.fn(),
    beginColorDrain: vi.fn().mockResolvedValue(true),
    drainBackend: vi.fn().mockResolvedValue(undefined),
    stopColor: vi.fn().mockResolvedValue(undefined),
    nudgeRefresh: vi.fn(async () => ({ ok: true, stderr: '' })),
    buildConfig: vi.fn(),
    ensureLeaf: vi.fn().mockReturnValue('reused leaf for 1 host(s)'),
    startLogStream: vi.fn((_color: string, cb: (raw: string) => void, end?: () => void) => {
      onLine = cb;
      onEnd = end ?? null;
    }),
    stopLogStream: vi.fn().mockResolvedValue(undefined),
    watchClose,
    log: vi.fn(),
    error: vi.fn(),
    allocateMcpPorts: vi.fn(async (count: number) =>
      Array.from({ length: count }, (_, i) => 30000 + i),
    ),
    spawnMcpServer: vi.fn((_spec: { name: string }, _onLine: (line: string) => void) => ({
      pid: 9000,
      onExit: () => {},
    })),
    probeMcpReady: vi.fn().mockResolvedValue(true),
    killProcessTree: vi.fn().mockResolvedValue(undefined),
  };
  const channelConfig = claudeChannelConfig(creds, mocks);
  const deps: RunHostingDeps = {
    readPolicyFile: (path) => {
      if (path.endsWith('allow-list.txt')) return allowlist.value;
      if (path.endsWith('auth-list.txt')) {
        if (allowlist.value === INVALID_ALLOWLIST) return INVALID_ALLOWLIST;
        if (allowlist.value === COLLISION_ALLOWLIST) return COLLISION_AUTHLIST;
        return VALID_AUTHLIST;
      }
      if (path.endsWith('block-list.txt')) return '';
      return null;
    },
    buildConfig: mocks.buildConfig,
    ensureLeaf: mocks.ensureLeaf,
    allocatePorts: mocks.allocatePorts,
    bringUpColor: mocks.bringUpColor,
    waitColorReady: mocks.waitColorReady,
    isColorServing: mocks.isColorServing,
    setActiveBackend: mocks.setActiveBackend,
    beginColorDrain: mocks.beginColorDrain,
    drainBackend: mocks.drainBackend,
    stopColor: mocks.stopColor,
    watch: (path, onEvent) => {
      if (
        path.endsWith('allow-list.txt') ||
        path.endsWith('auth-list.txt') ||
        path.endsWith('block-list.txt')
      )
        allowlistCb = onEvent;
      else credentialCbs.set(path, onEvent);
      return { close: watchClose };
    },
    startLogStream: mocks.startLogStream,
    stopLogStream: mocks.stopLogStream,
    onSigint: (handler) => {
      sigintCb = handler;
    },
    onSigterm: (handler) => {
      sigtermCb = handler;
    },
    log: mocks.log,
    error: mocks.error,
    now: () => Date.now(),
    allocateMcpPorts: mocks.allocateMcpPorts,
    spawnMcpServer: mocks.spawnMcpServer,
    probeMcpReady: mocks.probeMcpReady,
    killProcessTree: mocks.killProcessTree,
  };
  return {
    deps,
    creds,
    allowlist,
    channelConfig,
    fireCredentials: (path = '/fake/.credentials.json') => credentialCbs.get(path)?.(),
    fireAllowlist: () => allowlistCb?.(),
    fireSigint: () => sigintCb?.(),
    fireSigterm: () => sigtermCb?.(),
    feedLogLine: (raw) => onLine?.(raw),
    endLogStream: () => onEnd?.(),
    mocks,
  };
}

/** Flush microtasks + zero-delay timers so the multi-await swap chain settles. */
async function flush(): Promise<void> {
  for (let i = 0; i < 12; i++) await vi.advanceTimersByTimeAsync(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('proxy stack supervision', () => {
  describe('startup', () => {
    it('builds config, ensures leaf, writes secret, brings up blue, sets backend, logs', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      void runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();

      expect(h.mocks.ensureLeaf).toHaveBeenCalledWith(['api.anthropic.com']);
      expect(h.mocks.buildConfig).toHaveBeenCalledTimes(1);
      expect(h.mocks.buildConfig.mock.calls[0][0].claudeAuthenticated).toEqual([
        'api.anthropic.com:443',
      ]);
      expect(h.mocks.writeSecret).toHaveBeenCalledWith(
        { accessToken: 'A', expiresAt: 60 * MIN },
        '/fake/sds-secret.yaml',
      );
      expect(h.mocks.bringUpColor).toHaveBeenCalledTimes(1);
      expect(h.mocks.bringUpColor.mock.calls[0][0]).toBe('blue');
      expect(h.mocks.waitColorReady).toHaveBeenCalledTimes(1);
      expect(h.mocks.setActiveBackend).toHaveBeenCalledTimes(1);
      expect(h.mocks.startLogStream).toHaveBeenCalledTimes(1);
      expect(h.mocks.startLogStream.mock.calls[0][0]).toBe('blue');
    });

    it('warns but still brings up the proxy on an invalid-syntax allowlist', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN }, INVALID_ALLOWLIST);
      const exit = runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();

      expect(h.mocks.error).toHaveBeenCalledWith(
        expect.stringContaining('unsupported wildcard syntax'),
      );
      expect(h.mocks.buildConfig).toHaveBeenCalledTimes(1);
      expect(h.mocks.bringUpColor).toHaveBeenCalledTimes(1);

      // Still running (not settled): a later SIGINT would resolve it.
      let settled = false;
      void exit.then(() => {
        settled = true;
      });
      await flush();
      expect(settled).toBe(false);
    });

    it('warns and resolves a collision, then brings up the proxy from the resolved config', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN }, COLLISION_ALLOWLIST);
      void runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();

      expect(h.mocks.error).toHaveBeenCalledWith(
        expect.stringContaining(
          "collision: 'shared.example.com:443' listed in passthrough and claudeAuthenticated; using claudeAuthenticated",
        ),
      );
      expect(h.mocks.buildConfig).toHaveBeenCalledTimes(1);
      expect(h.mocks.buildConfig.mock.calls[0][0].claudeAuthenticated).toEqual([
        'api.anthropic.com:443',
        'shared.example.com:443',
      ]);
      expect(h.mocks.buildConfig.mock.calls[0][0].passthrough).toEqual([]);
      expect(h.mocks.bringUpColor).toHaveBeenCalledTimes(1);
    });

    it('exits 1 when the allowlist is unreadable', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN }, null);
      const exit = runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();

      await expect(exit).resolves.toBe(1);
      expect(h.mocks.error).toHaveBeenCalledWith(expect.stringContaining('could not read policy'));
    });

    it('exits 1 when blue never becomes ready on startup', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      h.mocks.waitColorReady.mockResolvedValue({ ready: false, reason: 'timeout' });
      const exit = runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();

      await expect(exit).resolves.toBe(1);
      expect(h.mocks.error).toHaveBeenCalledWith(
        expect.stringContaining('did not become ready on startup'),
      );
      expect(h.mocks.setActiveBackend).not.toHaveBeenCalled();
    });

    it('exits 1 with the exit hint when blue exits during startup', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      h.mocks.waitColorReady.mockResolvedValue({ ready: false, reason: 'exited' });
      const exit = runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();

      await expect(exit).resolves.toBe(1);
      expect(h.mocks.error).toHaveBeenCalledWith(expect.stringContaining('exited during startup'));
      expect(h.mocks.setActiveBackend).not.toHaveBeenCalled();
    });

    it('applies an allowlist change that lands during the startup bring-up', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      let release!: () => void;
      h.mocks.bringUpColor.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      void runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush(); // startup bring-up in flight; both watchers already armed

      h.allowlist.value = VALID_ALLOWLIST.replace(
        'pypi.org:443',
        'pypi.org:443\nlate.example.com:443',
      );
      h.fireAllowlist();
      await flush();
      expect(h.mocks.bringUpColor).toHaveBeenCalledTimes(1); // still just the startup one

      release();
      await flush();

      expect(h.mocks.bringUpColor).toHaveBeenCalledTimes(2); // startup + coalesced swap
      expect(h.mocks.buildConfig).toHaveBeenCalledTimes(2);
      expect(h.mocks.buildConfig.mock.calls[1][0].passthrough).toContain('late.example.com:443');
    });
  });

  describe('inline access logging', () => {
    it('prints each parsed host+handling once and ignores non-CFGM lines', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      void runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();
      h.mocks.log.mockClear();

      h.feedLogLine('[2026-07-10 12:00:00.000][1][info][main] envoy operational line');
      h.feedLogLine(PASS_LINE);
      h.feedLogLine(PASS_LINE);
      h.feedLogLine(CRED_LINE);

      expect(h.mocks.log.mock.calls.map((c) => c[0])).toEqual([
        '12:00:00  ALLOW PASS  pypi.org:443',
        '12:00:01  ALLOW CRED  api.anthropic.com:443',
      ]);
    });
  });

  describe('allowlist changes', () => {
    it('rebuilds config, reissues leaf, swaps to green, and clears unique tracking', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      void runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();
      h.feedLogLine(PASS_LINE); // pypi.org now tracked as seen
      h.mocks.buildConfig.mockClear();
      h.mocks.ensureLeaf.mockClear();
      h.mocks.bringUpColor.mockClear();
      h.mocks.log.mockClear();

      h.allowlist.value = VALID_ALLOWLIST.replace('pypi.org:443', 'pypi.org:443\nexample.org:443');
      h.fireAllowlist();
      await flush();

      expect(h.mocks.ensureLeaf).toHaveBeenCalledWith(['api.anthropic.com']);
      expect(h.mocks.buildConfig).toHaveBeenCalledTimes(1);
      expect(h.mocks.buildConfig.mock.calls[0][0].passthrough).toContain('example.org:443');
      expect(h.mocks.log).toHaveBeenCalledWith('run-hosting: restarting proxy — policy changed');
      expect(h.mocks.bringUpColor).toHaveBeenCalledTimes(1);
      expect(h.mocks.bringUpColor.mock.calls[0][0]).toBe('green');
      expect(h.mocks.stopLogStream).toHaveBeenCalledTimes(1);
      expect(h.mocks.drainBackend).toHaveBeenCalledTimes(1);
      expect(h.mocks.stopColor).toHaveBeenCalledWith('blue');
      expect(h.mocks.log).toHaveBeenCalledWith('run-hosting: swap complete — now serving green');
      expect(h.mocks.startLogStream).toHaveBeenCalledTimes(2); // startup(blue) + swap(green)
      expect(h.mocks.startLogStream.mock.calls[1][0]).toBe('green');

      // Unique tracking was cleared: the same host+handling prints again.
      h.mocks.log.mockClear();
      h.feedLogLine(PASS_LINE);
      expect(h.mocks.log).toHaveBeenCalledWith('12:00:00  ALLOW PASS  pypi.org:443');
    });

    it('applies the resolved config on a flawed edit and warns instead of keeping previous', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      void runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();
      h.mocks.buildConfig.mockClear();
      h.mocks.bringUpColor.mockClear();

      h.allowlist.value = COLLISION_ALLOWLIST;
      h.fireAllowlist();
      await flush();

      expect(h.mocks.error).toHaveBeenCalledWith(
        expect.stringContaining("collision: 'shared.example.com:443'"),
      );
      expect(h.mocks.buildConfig).toHaveBeenCalledTimes(1);
      expect(h.mocks.buildConfig.mock.calls[0][0].claudeAuthenticated).toContain(
        'shared.example.com:443',
      );
      expect(h.mocks.bringUpColor).toHaveBeenCalledTimes(1);
    });
  });

  describe('credential changes', () => {
    it('propagates a changed token via a swap, preserving unique tracking', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      void runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();
      h.feedLogLine(PASS_LINE); // pypi.org tracked as seen
      h.mocks.writeSecret.mockClear();
      h.mocks.bringUpColor.mockClear();
      h.mocks.log.mockClear();

      h.creds.value = { accessToken: 'B', expiresAt: 60 * MIN };
      h.fireCredentials();
      await flush();

      expect(h.mocks.writeSecret).toHaveBeenCalledWith(
        { accessToken: 'B', expiresAt: 60 * MIN },
        '/fake/sds-secret.yaml',
      );
      expect(h.mocks.bringUpColor).toHaveBeenCalledWith('green', expect.anything());
      expect(h.mocks.log).toHaveBeenCalledWith(
        'run-hosting: restarting proxy — claude credentials changed (token expires 01:00:00Z, in 1h0m; no nudge pending)',
      );
      expect(h.mocks.log).toHaveBeenCalledWith('run-hosting: swap complete — now serving green');

      // Unique tracking survived the credential swap.
      h.mocks.log.mockClear();
      h.feedLogLine(PASS_LINE);
      expect(h.mocks.log).not.toHaveBeenCalled();
      h.feedLogLine(CRED_LINE); // a new key still prints (stream is live)
      expect(h.mocks.log).toHaveBeenCalledWith('12:00:01  ALLOW CRED  api.anthropic.com:443');
    });

    it('prints every upstream 401 on a credential-injected host, not just the first', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      void runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();
      h.mocks.log.mockClear();

      const rejected = (time: string) =>
        `envoy-1  | CFGM|term|${time}|api.anthropic.com|api.anthropic.com|via_upstream|503|-|10|100|401`;
      h.feedLogLine(rejected('2026-07-10T12:00:01'));
      h.feedLogLine(rejected('2026-07-10T12:00:02'));

      expect(h.mocks.log.mock.calls.map((c) => c[0])).toEqual([
        '12:00:01  ALLOW CRED  api.anthropic.com:443',
        '12:00:01  AUTH REJECTED  api.anthropic.com:443  upstream returned 401 (guest was sent 503)',
        '12:00:02  AUTH REJECTED  api.anthropic.com:443  upstream returned 401 (guest was sent 503)',
      ]);
    });

    it('prints rejections the old color flushes as it stops, but not its other traffic', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      void runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();
      h.mocks.log.mockClear();

      const feedBlue = h.mocks.startLogStream.mock.calls[0][1] as (raw: string) => void;
      let blueFollowed = true;
      h.mocks.stopLogStream.mockImplementation(async (color: Color) => {
        if (color === 'blue') blueFollowed = false;
      });
      h.mocks.stopColor.mockImplementation(async () => {
        if (!blueFollowed) return;
        feedBlue(PASS_LINE);
        feedBlue(
          'envoy-1  | CFGM|term|2026-07-10T12:00:03|api.anthropic.com|api.anthropic.com|via_upstream|503|-|10|100|401',
        );
      });

      h.creds.value = { accessToken: 'B', expiresAt: 60 * MIN };
      h.fireCredentials();
      await flush();

      const logged = h.mocks.log.mock.calls.map((c) => c[0]);
      expect(logged).toContain(
        '12:00:03  AUTH REJECTED  api.anthropic.com:443  upstream returned 401 (guest was sent 503)',
      );
      expect(logged).not.toContain('12:00:00  ALLOW PASS  pypi.org:443');
      expect(blueFollowed).toBe(false);
    });

    it('starts draining the old color only after new connections go to the new one', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      void runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();
      const bluePorts = h.mocks.setActiveBackend.mock.calls[0][0];

      h.creds.value = { accessToken: 'B', expiresAt: 60 * MIN };
      h.fireCredentials();
      await flush();

      expect(h.mocks.beginColorDrain.mock.calls).toEqual([[bluePorts]]);
      const [flipped] = h.mocks.setActiveBackend.mock.invocationCallOrder.slice(-1);
      const [drainBegun] = h.mocks.beginColorDrain.mock.invocationCallOrder;
      const [drainWaited] = h.mocks.drainBackend.mock.invocationCallOrder;
      expect(flipped).toBeLessThan(drainBegun);
      expect(drainBegun).toBeLessThan(drainWaited);
    });

    it('still completes the swap when the old color does not confirm draining', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      h.mocks.beginColorDrain.mockResolvedValue(false);
      void runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();

      h.creds.value = { accessToken: 'B', expiresAt: 60 * MIN };
      h.fireCredentials();
      await flush();

      expect(h.mocks.error).toHaveBeenCalledWith(
        expect.stringContaining('the old proxy (blue) did not confirm draining'),
      );
      expect(h.mocks.stopColor).toHaveBeenCalledWith('blue');
      expect(h.mocks.log).toHaveBeenCalledWith('run-hosting: swap complete — now serving green');
    });

    it('alternates the active color across successive swaps', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      void runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();

      h.creds.value = { accessToken: 'B', expiresAt: 60 * MIN };
      h.fireCredentials();
      await flush();
      expect(h.mocks.log).toHaveBeenCalledWith('run-hosting: swap complete — now serving green');

      h.creds.value = { accessToken: 'C', expiresAt: 60 * MIN };
      h.fireCredentials();
      await flush();
      expect(h.mocks.log).toHaveBeenCalledWith('run-hosting: swap complete — now serving blue');
      expect(h.mocks.stopColor.mock.calls.map((c) => c[0])).toEqual(['blue', 'green']);
    });

    it('does not swap when the token is unchanged', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      void runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();
      h.mocks.bringUpColor.mockClear();

      h.creds.value = { accessToken: 'A', expiresAt: 61 * MIN }; // only expiry moved
      h.fireCredentials();
      await flush();

      expect(h.mocks.bringUpColor).not.toHaveBeenCalled();
    });

    it('keeps the old color serving (non-fatal) when the new color never becomes ready', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      const exit = runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();
      h.mocks.setActiveBackend.mockClear();

      h.mocks.waitColorReady.mockResolvedValueOnce({ ready: false, reason: 'timeout' }); // the swap's green fails to serve
      h.creds.value = { accessToken: 'B', expiresAt: 60 * MIN };
      h.fireCredentials();
      await flush();

      expect(h.mocks.error).toHaveBeenCalledWith(
        expect.stringContaining('did not become ready — keeping the current proxy'),
      );
      expect(h.mocks.stopColor).toHaveBeenCalledWith('green'); // failed green torn down
      expect(h.mocks.setActiveBackend).not.toHaveBeenCalled(); // no flip
      // The loop is still running (not settled): a later SIGINT would resolve it.
      let settled = false;
      void exit.then(() => {
        settled = true;
      });
      await flush();
      expect(settled).toBe(false);
    });

    it('keeps the previous proxy and logs the exit hint when a swap color exits during startup', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      const exit = runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();

      h.mocks.waitColorReady.mockResolvedValueOnce({ ready: false, reason: 'exited' });
      h.creds.value = { accessToken: 'B', expiresAt: 60 * MIN };
      h.fireCredentials();
      await flush();

      expect(h.mocks.error).toHaveBeenCalledWith(expect.stringContaining('exited during startup'));
      expect(h.mocks.stopColor).toHaveBeenCalledWith('green');
      let settled = false;
      void exit.then(() => {
        settled = true;
      });
      await flush();
      expect(settled).toBe(false); // non-fatal on a restart
    });

    it('keeps the old color serving when docker fails to bring up the new color', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      const exit = runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();
      h.mocks.setActiveBackend.mockClear();

      h.mocks.bringUpColor.mockRejectedValueOnce(new Error('docker boom'));
      h.creds.value = { accessToken: 'B', expiresAt: 60 * MIN };
      h.fireCredentials();
      await flush();

      expect(h.mocks.error).toHaveBeenCalledWith(
        expect.stringContaining('could not start the new proxy'),
      );
      expect(h.mocks.setActiveBackend).not.toHaveBeenCalled();
      let settled = false;
      void exit.then(() => {
        settled = true;
      });
      await flush();
      expect(settled).toBe(false);
    });
  });

  describe('coalescing', () => {
    it('collapses events during an in-flight swap into exactly one follow-up swap', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      void runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();
      h.mocks.bringUpColor.mockClear();

      let release!: () => void;
      h.mocks.bringUpColor.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );

      h.fireAllowlist(); // swap 1 begins; its bring-up is blocked
      await flush();
      expect(h.mocks.bringUpColor).toHaveBeenCalledTimes(1);

      h.fireAllowlist(); // two more edits land mid-swap
      h.fireAllowlist();
      await flush();
      expect(h.mocks.bringUpColor).toHaveBeenCalledTimes(1); // nothing new while in flight

      release();
      await flush();
      expect(h.mocks.bringUpColor).toHaveBeenCalledTimes(2); // exactly one follow-up
    });

    it('clears unique tracking when both sources changed during an in-flight swap', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      void runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();
      h.feedLogLine(PASS_LINE); // tracked
      h.mocks.bringUpColor.mockClear();

      let release!: () => void;
      h.mocks.bringUpColor.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      h.creds.value = { accessToken: 'B', expiresAt: 60 * MIN };
      h.fireCredentials();
      await flush();
      expect(h.mocks.bringUpColor).toHaveBeenCalledTimes(1);

      // BOTH change while the first swap is in flight.
      h.creds.value = { accessToken: 'C', expiresAt: 60 * MIN };
      h.fireCredentials();
      h.allowlist.value = VALID_ALLOWLIST.replace(
        'pypi.org:443',
        'pypi.org:443\nboth.example.com:443',
      );
      h.fireAllowlist();
      await flush();

      release();
      await flush();
      expect(h.mocks.bringUpColor).toHaveBeenCalledTimes(2); // one follow-up for both

      // The follow-up included the allowlist change, so unique was cleared.
      h.mocks.log.mockClear();
      h.feedLogLine(PASS_LINE);
      expect(h.mocks.log).toHaveBeenCalledWith('12:00:00  ALLOW PASS  pypi.org:443');
    });
  });

  describe('refresh nudging', () => {
    it('exits non-zero after maxAttempts consecutive no-advance nudges', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 1 * MIN });
      const channel = claudeChannelConfig(h.creds, h.mocks, { maxAttempts: 3 });
      const exit = runHostingLoop(baseConfig([channel]), h.deps);
      await flush();

      await vi.advanceTimersByTimeAsync(2 * MIN);
      await vi.advanceTimersByTimeAsync(2 * MIN);
      await vi.advanceTimersByTimeAsync(2 * MIN);

      await expect(exit).resolves.toBe(1);
      expect(h.mocks.nudgeRefresh).toHaveBeenCalledTimes(3);
      expect(h.mocks.error).toHaveBeenCalledWith(
        expect.stringContaining('token did not refresh after 3 attempts'),
      );
    });

    it('resets the failure counter when a refresh succeeds mid-sequence', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 1 * MIN });
      const channel = claudeChannelConfig(h.creds, h.mocks, { maxAttempts: 3 });
      const exit = runHostingLoop(baseConfig([channel]), h.deps);
      await flush();
      await vi.advanceTimersByTimeAsync(2 * MIN);

      h.creds.value = { accessToken: 'A', expiresAt: 60 * MIN };
      h.fireCredentials();
      await flush();

      await vi.advanceTimersByTimeAsync(60 * MIN);
      await Promise.resolve();

      let settled = false;
      void exit.then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
    });
  });

  describe('shutdown', () => {
    it('SIGINT tears everything down once and exits 0; a second SIGINT is a no-op', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      const exit = runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();
      h.mocks.log.mockClear();
      h.mocks.bringUpColor.mockClear();

      h.fireSigint();
      h.fireSigint();
      await flush();

      await expect(exit).resolves.toBe(0);
      const sigintLogs = h.mocks.log.mock.calls.filter((c) => String(c[0]).includes('SIGINT'));
      expect(sigintLogs).toHaveLength(1);
      expect(h.mocks.watchClose).toHaveBeenCalledTimes(4);
      expect(h.mocks.stopLogStream).toHaveBeenCalled();
      expect(h.mocks.bringUpColor).not.toHaveBeenCalled();
    });

    it('SIGTERM tears everything down once and exits 0, same as SIGINT', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      const exit = runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();
      h.mocks.log.mockClear();
      h.mocks.bringUpColor.mockClear();

      h.fireSigterm();
      h.fireSigterm();
      await flush();

      await expect(exit).resolves.toBe(0);
      const sigtermLogs = h.mocks.log.mock.calls.filter((c) => String(c[0]).includes('SIGTERM'));
      expect(sigtermLogs).toHaveLength(1);
      expect(h.mocks.watchClose).toHaveBeenCalledTimes(4);
      expect(h.mocks.stopLogStream).toHaveBeenCalled();
      expect(h.mocks.bringUpColor).not.toHaveBeenCalled();
    });

    it('a SIGINT after a SIGTERM (or vice versa) is a no-op — only the first shutdown signal wins', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      const exit = runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush();

      h.fireSigterm();
      h.fireSigint();
      await flush();

      await expect(exit).resolves.toBe(0);
      const stopLogs = h.mocks.log.mock.calls.filter(
        (c) => String(c[0]).includes('SIGTERM') || String(c[0]).includes('SIGINT'),
      );
      expect(stopLogs).toHaveLength(1);
    });

    it('SIGINT while waiting for a color to become ready aborts the wait and exits 0', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      h.mocks.waitColorReady.mockImplementationOnce(
        (_color: Color, _ports: ColorPorts, _timeoutMs: number, signal: AbortSignal) =>
          new Promise((resolve) => {
            signal.addEventListener('abort', () => resolve({ ready: false, reason: 'timeout' }), {
              once: true,
            });
          }),
      );
      const exit = runHostingLoop(baseConfig([h.channelConfig]), h.deps);
      await flush(); // parked in the startup waitColorReady

      h.fireSigint();
      await flush();

      await expect(exit).resolves.toBe(0);
      expect(h.mocks.setActiveBackend).not.toHaveBeenCalled();
    });
  });

  describe('multiple credential channels', () => {
    it('coalesces two dirty channels into one swap, writes both secrets, commits both', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      const codexCreds = { value: { accessToken: 'X', expiresAt: 60 * MIN } as Credentials };
      const codexWrite = vi.fn();
      const codexChannel: CredentialChannelConfig = {
        name: 'codex',
        credentialsPath: '/fake/auth.json',
        secretPath: '/fake/codex-secret.yaml',
        readCredentials: () => codexCreds.value,
        writeSecret: codexWrite,
        nudgeRefresh: vi.fn().mockResolvedValue({ ok: true, stderr: '' }),
        refreshWindowMs: 3 * MIN,
        retryIntervalMs: 2 * MIN,
        maxAttempts: 3,
        refreshEnabled: true,
      };
      void runHostingLoop(baseConfig([h.channelConfig, codexChannel]), h.deps);
      await flush();
      h.mocks.bringUpColor.mockClear();
      h.mocks.writeSecret.mockClear();
      codexWrite.mockClear();

      // Block the in-flight swap so both credential events land mid-restart — the
      // window where the loop's coalescing guarantee actually applies (a pass's
      // dirty set is captured synchronously, before any awaited step; two watcher
      // callbacks fired back-to-back in the same tick land in *separate* passes
      // unless a restart is already in flight to hold them as pending).
      let release!: () => void;
      h.mocks.bringUpColor.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );

      h.fireAllowlist(); // swap begins; its bring-up is blocked
      await flush();
      expect(h.mocks.bringUpColor).toHaveBeenCalledTimes(1);

      // Both credentials change while the swap is in flight.
      h.creds.value = { accessToken: 'B', expiresAt: 60 * MIN };
      codexCreds.value = { accessToken: 'Y', expiresAt: 60 * MIN };
      h.fireCredentials('/fake/.credentials.json');
      h.fireCredentials('/fake/auth.json');
      await flush();
      expect(h.mocks.bringUpColor).toHaveBeenCalledTimes(1); // still just the blocked one

      release();
      await flush();

      // One coalesced follow-up swap serves both credential changes.
      expect(h.mocks.bringUpColor).toHaveBeenCalledTimes(2); // blocked swap + one follow-up
      expect(h.mocks.writeSecret).toHaveBeenCalledWith(
        { accessToken: 'B', expiresAt: 60 * MIN },
        '/fake/sds-secret.yaml',
      );
      expect(codexWrite).toHaveBeenCalledWith(
        { accessToken: 'Y', expiresAt: 60 * MIN },
        '/fake/codex-secret.yaml',
      );
      expect(h.mocks.log).toHaveBeenCalledWith('run-hosting: swap complete — now serving blue');

      // Both are committed: presenting the same tokens again needs no further swap.
      h.mocks.bringUpColor.mockClear();
      h.fireCredentials('/fake/.credentials.json');
      h.fireCredentials('/fake/auth.json');
      await flush();
      expect(h.mocks.bringUpColor).not.toHaveBeenCalled();
    });

    it('one channel exhausting its nudges fatals the whole loop and closes both watchers', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      const codexChannel: CredentialChannelConfig = {
        name: 'codex',
        credentialsPath: '/fake/auth.json',
        secretPath: '/fake/codex-secret.yaml',
        readCredentials: () => ({ accessToken: 'X', expiresAt: 1 * MIN }),
        writeSecret: vi.fn(),
        nudgeRefresh: vi.fn().mockResolvedValue({ ok: false, stderr: 'codex boom' }),
        refreshWindowMs: 3 * MIN,
        retryIntervalMs: 2 * MIN,
        maxAttempts: 3,
        refreshEnabled: true,
      };
      const exit = runHostingLoop(baseConfig([h.channelConfig, codexChannel]), h.deps);
      await flush();

      // Codex's token is inside the refresh window and every nudge fails -> exhaustion.
      await vi.advanceTimersByTimeAsync(2 * MIN);
      await vi.advanceTimersByTimeAsync(2 * MIN);
      await vi.advanceTimersByTimeAsync(2 * MIN);

      await expect(exit).resolves.toBe(1);
      expect(h.mocks.error).toHaveBeenCalledWith(expect.stringContaining('codex boom'));
      // Both credentials watchers + the allowlist watcher were closed (3 total).
      expect(h.mocks.watchClose).toHaveBeenCalledTimes(5);
    });
  });

  describe('host-run MCP servers', () => {
    it('allocates ports, spawns servers, and includes their hostnames in the leaf SANs and envoy config', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      const config = {
        ...baseConfig([h.channelConfig]),
        mcpServers: [{ name: 'fs', hostname: 'fs.internal', command: 'run-fs' }],
      };
      void runHostingLoop(config, h.deps);
      await flush();

      expect(h.mocks.allocateMcpPorts).toHaveBeenCalledWith(1);
      expect(h.mocks.spawnMcpServer).toHaveBeenCalledTimes(1);
      expect(h.mocks.spawnMcpServer.mock.calls[0][0]).toMatchObject({
        name: 'fs',
        hostname: 'fs.internal',
        command: 'run-fs',
        port: 30000,
      });
      expect(h.mocks.ensureLeaf).toHaveBeenCalledWith(
        expect.arrayContaining(['api.anthropic.com', 'fs.internal']),
      );
      expect(h.mocks.buildConfig.mock.calls[0][1]).toEqual([
        { hostname: 'fs.internal', port: 30000 },
      ]);
    });

    it('does not wait for MCP readiness before bringing up Envoy', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      let releaseProbe!: (ready: boolean) => void;
      h.mocks.probeMcpReady.mockImplementationOnce(
        () => new Promise<boolean>((resolve) => (releaseProbe = resolve)),
      );
      const config = {
        ...baseConfig([h.channelConfig]),
        mcpServers: [{ name: 'fs', hostname: 'fs.internal', command: 'run-fs' }],
      };
      void runHostingLoop(config, h.deps);
      await flush();

      expect(h.mocks.bringUpColor).toHaveBeenCalledTimes(1); // Envoy started despite the pending probe
      expect(h.mocks.setActiveBackend).toHaveBeenCalledTimes(1);
      releaseProbe(true);
      await flush();
    });

    it('aborts a still-pending readiness probe when startup fatals, so nothing outlives the loop', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      let probeSignal: AbortSignal | undefined;
      // A probe that never settles on its own: only the abort can end it.
      h.mocks.probeMcpReady.mockImplementationOnce(
        (_port: number, _timeoutMs: number, signal: AbortSignal) => {
          probeSignal = signal;
          return new Promise<boolean>(() => {});
        },
      );
      h.mocks.bringUpColor.mockRejectedValueOnce(new Error('docker daemon not running'));
      const config = {
        ...baseConfig([h.channelConfig]),
        mcpServers: [{ name: 'fs', hostname: 'fs.internal', command: 'run-fs' }],
      };
      const exit = runHostingLoop(config, h.deps);
      await flush();

      await expect(exit).resolves.toBe(1);
      expect(h.mocks.error).toHaveBeenCalledWith(
        expect.stringContaining('docker failed to start the proxy on startup'),
      );
      expect(probeSignal?.aborted).toBe(true);
    });

    it('a probe timeout fatals the loop, stops both colors, and stops the mcp process', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      h.mocks.probeMcpReady.mockResolvedValueOnce(false);
      const config = {
        ...baseConfig([h.channelConfig]),
        mcpServers: [{ name: 'fs', hostname: 'fs.internal', command: 'run-fs' }],
      };
      const exit = runHostingLoop(config, h.deps);
      await flush();

      await expect(exit).resolves.toBe(1);
      expect(h.mocks.error).toHaveBeenCalledWith(expect.stringContaining('did not become ready'));
      expect(h.mocks.stopColor).toHaveBeenCalledWith('blue');
      expect(h.mocks.stopColor).toHaveBeenCalledWith('green');
      expect(h.mocks.killProcessTree).toHaveBeenCalledWith(9000, 'SIGTERM');
    });

    it('an mcp server exiting after the proxy is already serving still fatals the whole loop', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      let exitCb!: (code: number | null, signal: string | null) => void;
      h.mocks.spawnMcpServer.mockImplementationOnce((_spec: unknown, _onLine: unknown) => ({
        pid: 9001,
        onExit: (cb: (code: number | null, signal: string | null) => void) => (exitCb = cb),
      }));
      const config = {
        ...baseConfig([h.channelConfig]),
        mcpServers: [{ name: 'fs', hostname: 'fs.internal', command: 'run-fs' }],
      };
      const exit = runHostingLoop(config, h.deps);
      await flush(); // proxy fully serving, mcp already reported ready

      exitCb(1, null);
      await flush();

      await expect(exit).resolves.toBe(1);
      expect(h.mocks.error).toHaveBeenCalledWith(expect.stringContaining("mcp server 'fs' exited"));
    });

    it('SIGINT stops any still-running mcp server alongside the normal clean shutdown', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      const config = {
        ...baseConfig([h.channelConfig]),
        mcpServers: [{ name: 'fs', hostname: 'fs.internal', command: 'run-fs' }],
      };
      const exit = runHostingLoop(config, h.deps);
      await flush();

      h.fireSigint();
      await flush();

      await expect(exit).resolves.toBe(0);
      expect(h.mocks.killProcessTree).toHaveBeenCalledWith(9000, 'SIGTERM');
    });

    it('substitutes {ip} and {port} into the command before spawning', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      const config = {
        ...baseConfig([h.channelConfig]),
        mcpServers: [
          { name: 'fs', hostname: 'fs.internal', command: 'run-fs --host {ip} --port {port}' },
        ],
      };
      void runHostingLoop(config, h.deps);
      await flush();

      expect(h.mocks.spawnMcpServer.mock.calls[0][0].command).toBe(
        'run-fs --host 127.0.0.1 --port 30000',
      );
    });

    it('a SIGINT racing in while an mcp fatal is stopping the Envoy colors does not win with a clean exit', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      let releaseStopColor!: () => void;
      h.mocks.stopColor.mockImplementationOnce(
        () => new Promise<void>((resolve) => (releaseStopColor = resolve)),
      );
      let exitCb!: (code: number | null, signal: string | null) => void;
      h.mocks.spawnMcpServer.mockImplementationOnce((_spec: unknown, _onLine: unknown) => ({
        pid: 9002,
        onExit: (cb: (code: number | null, signal: string | null) => void) => (exitCb = cb),
      }));
      const config = {
        ...baseConfig([h.channelConfig]),
        mcpServers: [{ name: 'fs', hostname: 'fs.internal', command: 'run-fs' }],
      };
      const exit = runHostingLoop(config, h.deps);
      await flush();

      exitCb(1, null); // mcpFatal begins; its first stopColor call is blocked
      await flush();
      h.fireSigint(); // races in while the mcp-triggered teardown is still in flight
      await flush();
      releaseStopColor();
      await flush();

      // The mcp fatal must win: exit code 1, not the SIGINT's 0.
      await expect(exit).resolves.toBe(1);
      expect(h.mocks.error).toHaveBeenCalledWith(expect.stringContaining("mcp server 'fs' exited"));
    });

    it('does not bring blue up if an mcp fatal lands while waiting on allocatePorts', async () => {
      const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
      let releaseAllocatePorts!: (ports: ColorPorts) => void;
      h.mocks.allocatePorts.mockImplementationOnce(
        () => new Promise<ColorPorts>((resolve) => (releaseAllocatePorts = resolve)),
      );
      h.mocks.probeMcpReady.mockResolvedValueOnce(false); // fires mcpFatal
      const config = {
        ...baseConfig([h.channelConfig]),
        mcpServers: [{ name: 'fs', hostname: 'fs.internal', command: 'run-fs' }],
      };
      const exit = runHostingLoop(config, h.deps);
      await flush(); // mcp probe fails and mcpFatal runs while allocatePorts() is still pending

      expect(h.mocks.error).toHaveBeenCalledWith(expect.stringContaining('did not become ready'));
      releaseAllocatePorts({ httpsPort: 29000, httpPort: 29001, adminPort: 29002 });
      await flush();

      await expect(exit).resolves.toBe(1);
      expect(h.mocks.bringUpColor).not.toHaveBeenCalled();
    });
  });
});

describe('proxy loss recovery', () => {
  const CHECK_MS = 5_000;
  const LIMIT_MS = 5 * MIN;
  const lossConfig = (h: Harness): RunHostingConfig => ({
    ...baseConfig([h.channelConfig]),
    healthCheckIntervalMs: CHECK_MS,
    recoveryLimitMs: LIMIT_MS,
    recoveryRetryMs: 1_000,
  });
  const servingColors = (h: Harness, serving: (color: Color) => boolean): void => {
    h.mocks.isColorServing.mockImplementation(async (color: Color) => serving(color));
  };
  const messages = (h: Harness, fn: 'log' | 'error'): string[] =>
    h.mocks[fn].mock.calls.map((c) => String(c[0]));
  const count = (list: string[], text: string): number =>
    list.filter((m) => m.includes(text)).length;

  it('reports the loss once, restores onto the other color, and reports recovery', async () => {
    const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
    void runHostingLoop(lossConfig(h), h.deps);
    await flush();
    servingColors(h, (color) => color !== 'blue');
    h.mocks.bringUpColor.mockClear();
    h.mocks.setActiveBackend.mockClear();
    h.mocks.startLogStream.mockClear();

    await vi.advanceTimersByTimeAsync(CHECK_MS * 4);
    await flush();

    const logs = messages(h, 'log');
    expect(count(logs, 'the proxy is down')).toBe(1);
    expect(logs.find((m) => m.includes('the proxy is down'))).toContain('no web access');
    expect(h.mocks.bringUpColor).toHaveBeenCalledTimes(1);
    expect(h.mocks.bringUpColor.mock.calls[0][0]).toBe('green');
    expect(h.mocks.setActiveBackend).toHaveBeenCalledTimes(1);
    expect(h.mocks.startLogStream.mock.calls.map((c) => c[0])).toEqual(['green']);
    expect(count(logs, 'the proxy is back')).toBe(1);
    expect(messages(h, 'error').join('\n')).not.toContain('keeping the current proxy');
    expect(messages(h, 'error').join('\n')).not.toContain('did not confirm draining');
  });

  it('does not treat one failed check as a loss', async () => {
    const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
    void runHostingLoop(lossConfig(h), h.deps);
    await flush();
    h.mocks.isColorServing.mockResolvedValueOnce(false);
    h.mocks.bringUpColor.mockClear();

    await vi.advanceTimersByTimeAsync(CHECK_MS * 10);

    expect(h.mocks.bringUpColor).not.toHaveBeenCalled();
    expect(count(messages(h, 'log'), 'the proxy is down')).toBe(0);
  });

  it('retries failed attempts without repeating the report, then recovers', async () => {
    const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
    void runHostingLoop(lossConfig(h), h.deps);
    await flush();
    servingColors(h, (color) => color !== 'blue');
    h.mocks.bringUpColor.mockRejectedValueOnce(new Error('docker is not running'));
    h.mocks.bringUpColor.mockRejectedValueOnce(new Error('docker is not running'));
    h.mocks.bringUpColor.mockClear();

    await vi.advanceTimersByTimeAsync(CHECK_MS * 4);
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();

    expect(h.mocks.bringUpColor.mock.calls.length).toBeGreaterThanOrEqual(3);
    const logs = messages(h, 'log');
    expect(count(logs, 'the proxy is down')).toBe(1);
    expect(count(logs, 'the proxy is back')).toBe(1);
  });

  it('exits 1 naming the proxy after 5 minutes of failed recovery', async () => {
    const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
    const exit = runHostingLoop(lossConfig(h), h.deps);
    await flush();
    servingColors(h, (color) => color !== 'blue');
    h.mocks.bringUpColor.mockRejectedValue(new Error('docker is not running'));

    await vi.advanceTimersByTimeAsync(CHECK_MS * 4);
    await vi.advanceTimersByTimeAsync(LIMIT_MS + 10_000);
    await flush();

    await expect(exit).resolves.toBe(1);
    const errors = messages(h, 'error').join('\n');
    expect(errors).toContain('proxy');
    expect(errors).toContain('docker is not running');
  });

  it('exits 1 after 5 minutes even if a docker command never returns', async () => {
    const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
    const exit = runHostingLoop(lossConfig(h), h.deps);
    await flush();
    servingColors(h, (color) => color !== 'blue');
    h.mocks.bringUpColor.mockImplementation(() => new Promise<void>(() => {}));

    await vi.advanceTimersByTimeAsync(CHECK_MS * 4);
    await vi.advanceTimersByTimeAsync(LIMIT_MS + 10_000);
    await flush();

    await expect(exit).resolves.toBe(1);
    expect(messages(h, 'error').join('\n')).toContain('proxy');
  });

  it('gives a later, separate loss a new 5 minutes', async () => {
    const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
    const exit = runHostingLoop(lossConfig(h), h.deps);
    let settled = false;
    void exit.then(() => (settled = true));
    await flush();
    servingColors(h, (color) => color !== 'blue');
    await vi.advanceTimersByTimeAsync(CHECK_MS * 4);
    await flush();
    await vi.advanceTimersByTimeAsync(LIMIT_MS - 30_000);
    servingColors(h, (color) => color !== 'green');
    await vi.advanceTimersByTimeAsync(CHECK_MS * 4);
    await flush();

    expect(settled).toBe(false);
    expect(count(messages(h, 'log'), 'the proxy is down')).toBe(2);
    expect(count(messages(h, 'log'), 'the proxy is back')).toBe(2);
  });

  it('applies a credential change that arrives during the outage', async () => {
    const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
    void runHostingLoop(lossConfig(h), h.deps);
    await flush();
    servingColors(h, (color) => color !== 'blue');
    let release!: () => void;
    h.mocks.bringUpColor.mockImplementationOnce(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    h.mocks.writeSecret.mockClear();
    await vi.advanceTimersByTimeAsync(CHECK_MS * 4);

    h.creds.value = { accessToken: 'B', expiresAt: 60 * MIN };
    h.fireCredentials();
    release();
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();

    expect(h.mocks.writeSecret).toHaveBeenCalledWith(
      { accessToken: 'B', expiresAt: 60 * MIN },
      '/fake/sds-secret.yaml',
    );
    const lastBringUp = h.mocks.bringUpColor.mock.invocationCallOrder.at(-1)!;
    const lastWrite = h.mocks.writeSecret.mock.invocationCallOrder.at(-1)!;
    expect(lastWrite).toBeLessThan(lastBringUp);
    expect(count(messages(h, 'log'), 'the proxy is back')).toBe(1);
  });

  it('cancels a docker command and exits at the limit even if cleanup commands never return', async () => {
    const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
    const exit = runHostingLoop(lossConfig(h), h.deps);
    let exited = false;
    void exit.then(() => (exited = true));
    await flush();
    servingColors(h, (color) => color !== 'blue');
    const signals: AbortSignal[] = [];
    h.mocks.bringUpColor.mockImplementation((_c: Color, _p: ColorPorts, signal: AbortSignal) => {
      signals.push(signal);
      return new Promise<void>(() => {});
    });
    h.mocks.stopColor.mockImplementation(() => new Promise<void>(() => {}));

    await vi.advanceTimersByTimeAsync(CHECK_MS * 3);
    await vi.advanceTimersByTimeAsync(LIMIT_MS + 1_000);
    await flush();

    expect(exited).toBe(true);
    await expect(exit).resolves.toBe(1);
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it('brings the proxy up from policy that changed while an attempt was starting', async () => {
    const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
    void runHostingLoop(lossConfig(h), h.deps);
    await flush();
    servingColors(h, (color) => color !== 'blue');
    let release!: () => void;
    h.mocks.bringUpColor.mockImplementationOnce(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    h.mocks.buildConfig.mockClear();
    h.mocks.setActiveBackend.mockClear();
    await vi.advanceTimersByTimeAsync(CHECK_MS * 3);

    h.allowlist.value = VALID_ALLOWLIST.replace('pypi.org:443', 'pypi.org:443\nexample.org:443');
    h.fireAllowlist();
    release();
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();

    expect(h.mocks.setActiveBackend).toHaveBeenCalledTimes(1);
    const lastBuild = h.mocks.buildConfig.mock.calls.length - 1;
    expect(h.mocks.buildConfig.mock.calls[lastBuild][0].passthrough).toContain('example.org:443');
    const servedPorts = h.mocks.setActiveBackend.mock.calls[0][0];
    const lastPorts = (await h.mocks.allocatePorts.mock.results.at(-1)!.value) as ColorPorts;
    expect(servedPorts).toEqual(lastPorts);
    expect(h.mocks.buildConfig.mock.invocationCallOrder.at(-1)!).toBeLessThan(
      h.mocks.bringUpColor.mock.invocationCallOrder.at(-1)!,
    );
    expect(messages(h, 'log').join('\n')).not.toContain('restarting proxy');
    expect(count(messages(h, 'log'), 'the proxy is back')).toBe(1);
  });

  it('does not treat one negative check after a failed swap as a loss', async () => {
    const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
    void runHostingLoop(lossConfig(h), h.deps);
    await flush();
    h.mocks.bringUpColor.mockRejectedValueOnce(new Error('compose failed'));
    h.mocks.isColorServing.mockResolvedValueOnce(false);
    h.mocks.bringUpColor.mockClear();

    h.creds.value = { accessToken: 'B', expiresAt: 60 * MIN };
    h.fireCredentials();
    await vi.advanceTimersByTimeAsync(CHECK_MS * 2);
    await flush();

    expect(count(messages(h, 'log'), 'the proxy is down')).toBe(0);
  });

  it('accepts the original color serving again during recovery and re-attaches its log', async () => {
    const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
    const exit = runHostingLoop(lossConfig(h), h.deps);
    let exited = false;
    void exit.then(() => (exited = true));
    await flush();
    let blueUp = false;
    servingColors(h, (color) => color !== 'blue' || blueUp);
    h.mocks.bringUpColor.mockRejectedValue(new Error('docker is not running'));
    await vi.advanceTimersByTimeAsync(CHECK_MS * 3 + 500);
    h.mocks.startLogStream.mockClear();

    blueUp = true;
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(LIMIT_MS * 2);
    await flush();

    expect(exited).toBe(false);
    expect(h.mocks.startLogStream.mock.calls.map((c) => c[0])).toEqual(['blue']);
    expect(count(messages(h, 'log'), 'the proxy is back')).toBe(1);
  });

  it('reports no loss for an ordinary swap or for shutdown', async () => {
    const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
    const exit = runHostingLoop(lossConfig(h), h.deps);
    await flush();
    servingColors(h, () => true);
    h.creds.value = { accessToken: 'B', expiresAt: 60 * MIN };
    h.fireCredentials();
    await flush();
    await vi.advanceTimersByTimeAsync(CHECK_MS * 5);
    h.fireSigint();
    await flush();
    await vi.advanceTimersByTimeAsync(CHECK_MS * 5);

    await expect(exit).resolves.toBe(0);
    expect(count(messages(h, 'log'), 'the proxy is down')).toBe(0);
  });

  it('exits 0 promptly on Ctrl-C during recovery', async () => {
    const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
    const exit = runHostingLoop(lossConfig(h), h.deps);
    await flush();
    servingColors(h, (color) => color !== 'blue');
    h.mocks.bringUpColor.mockImplementation(() => new Promise<void>(() => {}));
    await vi.advanceTimersByTimeAsync(CHECK_MS * 4);

    h.fireSigint();
    await flush();

    await expect(exit).resolves.toBe(0);
  });

  it('restores the access log when docker restarts the container by itself', async () => {
    const h = makeHarness({ accessToken: 'A', expiresAt: 60 * MIN });
    void runHostingLoop(lossConfig(h), h.deps);
    await flush();
    h.mocks.startLogStream.mockClear();
    h.mocks.bringUpColor.mockClear();

    h.endLogStream();
    await vi.advanceTimersByTimeAsync(CHECK_MS * 2);
    await flush();

    expect(h.mocks.startLogStream.mock.calls.map((c) => c[0])).toEqual(['blue']);
    expect(h.mocks.bringUpColor).not.toHaveBeenCalled();
    h.feedLogLine(PASS_LINE);
    expect(h.mocks.log).toHaveBeenCalledWith('12:00:00  ALLOW PASS  pypi.org:443');
  });
});
