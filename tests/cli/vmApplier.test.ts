import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execa } from 'execa';
import { fileURLToPath } from 'node:url';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir, platform } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { loadManifest, previewTransforms } from '../../src/homeJqTransforms';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const applierUbuntu = join(
  repoRoot,
  'templates',
  'vm-shared-linux',
  'post-scripts',
  'apply-home-jq-transforms.mjs',
);
const applierWindows = join(
  repoRoot,
  'templates',
  'vm-shared-windows',
  'post-scripts',
  'apply-home-jq-transforms.mjs',
);
const seedDir = join(repoRoot, 'templates', 'home-jq-transforms');

// jq is an external prerequisite; skip the tests that need it when absent rather
// than failing on a machine that lacks it. (The bash-wrapper test, which also
// needs bash, lives in Task 10 alongside the 07-*.sh wrapper it exercises.)
const hasJq = spawnSync('jq', ['--version']).status === 0;
const hasBash = spawnSync('bash', ['--version']).status === 0;

describe('vm applier bundle', () => {
  it('is built into both shares', () => {
    expect(existsSync(applierUbuntu)).toBe(true);
    expect(existsSync(applierWindows)).toBe(true);
  });

  it('is listed in the npm package', async () => {
    const { stdout } = await execa(
      'pnpm',
      ['pack', '--dry-run', '--json', '--config.ignore-scripts=true'],
      { cwd: repoRoot },
    );
    const files: string[] = JSON.parse(stdout).files.map((f: { path: string }) => f.path);
    expect(files).toContain('templates/vm-shared-linux/post-scripts/apply-home-jq-transforms.mjs');
    expect(files).toContain(
      'templates/vm-shared-windows/post-scripts/apply-home-jq-transforms.mjs',
    );
  });

  it.skipIf(!hasJq)('applies a transform to its target on this platform (real jq)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'applier-'));
    try {
      const out = join(dir, 'out.json');
      writeFileSync(join(dir, 't.jq'), '.applied = true');
      const key = platform() === 'win32' ? 'windows' : 'linux';
      writeFileSync(
        join(dir, 'manifest.yaml'),
        `- transform: t.jq\n  ${key}: ${out.replace(/\\/g, '/')}\n`,
      );
      const { exitCode } = await execa('node', [applierUbuntu, dir]);
      expect(exitCode).toBe(0);
      expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual({ applied: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!hasJq)('every seed transform is valid jq that produces a JSON object', () => {
    // previewTransforms loads manifest.yaml and runs each transform through real
    // jq with '{}' input, returning { output } on success or { error } on failure.
    const results = previewTransforms({ dir: seedDir });
    // Guard against a vacuous pass on an emptied manifest.
    expect(results.length).toBeGreaterThan(0);
    for (const result of results) {
      // jq exited 0 and produced output (no error path).
      expect(result.error).toBeUndefined();
      // output is typed `string | undefined`; assert it to both guard the
      // success case and satisfy the JSON.parse below.
      expect(result.output).toBeDefined();
      const parsed = JSON.parse(result.output!);
      // A settings file must be a JSON object. Reject null and arrays (both
      // report typeof 'object'), then reject scalars. No-op `.` and `{}` yield
      // the empty object and intentionally pass; no assertion on keys/values.
      expect(parsed).not.toBeNull();
      expect(Array.isArray(parsed)).toBe(false);
      expect(typeof parsed).toBe('object');
    }
  });

  it.skipIf(!hasJq)(
    'every shipped transform chain gives the same result when applied twice (real jq)',
    async () => {
      // A chain is every entry for one target on one platform, in manifest order.
      const entries = loadManifest(seedDir);
      const chains = (['linux', 'windows'] as const).flatMap((guest) =>
        [...new Set(entries.flatMap((e) => e[guest] ?? []))].map((target) => ({
          name: `${guest} ${target}`,
          transforms: entries.filter((e) => e[guest] === target).map((e) => e.transform),
        })),
      );
      // Guard against a vacuous pass on an emptied manifest.
      expect(chains.length).toBeGreaterThan(0);

      // Existing values at the keys the shipped transforms touch, plus unrelated keys.
      const populated = {
        hasCompletedOnboarding: false,
        'openai-codex': { type: 'api_key', access: 'old', refresh: 'old', expires: 1, extra: 'x' },
        theme: 'dark',
        projects: { '/work': { allowedTools: ['Bash'] } },
      };
      // `undefined` leaves the target missing, which the applier reads as `{}`.
      const starts = [undefined, populated];

      const dir = mkdtempSync(join(tmpdir(), 'applier-'));
      try {
        cpSync(seedDir, dir, { recursive: true });
        const out = join(dir, 'out.json');
        // The applier runs the host's platform only, so each chain is written
        // under that key, with a throwaway target in place of the home file.
        const key = platform() === 'win32' ? 'windows' : 'linux';
        for (const { name, transforms } of chains) {
          writeFileSync(
            join(dir, 'manifest.yaml'),
            JSON.stringify(transforms.map((transform) => ({ transform, [key]: out }))),
          );
          for (const start of starts) {
            rmSync(out, { force: true });
            if (start) writeFileSync(out, JSON.stringify(start));
            const apply = async (): Promise<unknown> => {
              await execa('node', [applierUbuntu, dir]);
              return JSON.parse(readFileSync(out, 'utf8'));
            };
            const first = await apply();
            const second = await apply();
            expect(second, `${name} from ${start ? 'populated settings' : '{}'}`).toEqual(first);
          }
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  describe.skipIf(!hasJq)('warning about transforms that are not idempotent (real jq)', () => {
    const key = platform() === 'win32' ? 'windows' : 'linux';
    let dir: string;
    let out: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'applier-'));
      out = join(dir, 'out.json').replace(/\\/g, '/');
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    // Each program becomes one manifest entry, in order, for the target given.
    const runApplier = (entries: [name: string, program: string, target?: string][]) => {
      for (const [name, program] of entries) writeFileSync(join(dir, name), program);
      writeFileSync(
        join(dir, 'manifest.yaml'),
        JSON.stringify(
          entries.map(([name, , target]) => ({ transform: name, [key]: target ?? out })),
        ),
      );
      return execa('node', [applierUbuntu, dir], { reject: false });
    };
    const settings = (): unknown => JSON.parse(readFileSync(out, 'utf8'));

    it('warns when the real settings change on a second application, writing only one', async () => {
      writeFileSync(out, JSON.stringify({ permissions: { allow: [] } }));

      const { exitCode, stderr } = await runApplier([
        ['add.jq', 'if .permissions then .permissions.allow += ["x"] else . end'],
      ]);

      expect(exitCode).toBe(0);
      expect(stderr).toContain(`not idempotent for ${out}: add.jq.`);
      expect(stderr).toContain('Replay will apply them again');
      expect(settings()).toEqual({ permissions: { allow: ['x'] } });
    });

    it('prints nothing about idempotence for an idempotent transform', async () => {
      const { exitCode, stdout, stderr } = await runApplier([['set.jq', '.x = 1']]);

      expect(exitCode).toBe(0);
      expect(stderr).toBe('');
      expect(stdout).not.toContain('idempotent');
    });

    it('reports a failure that only the second application hits, with the jq message', async () => {
      const { exitCode, stderr } = await runApplier([
        ['once.jq', 'if .done then error("already done") else .done = true end'],
      ]);

      expect(exitCode).toBe(0);
      expect(stderr).toContain(`the second application failed for ${out}: once.jq.`);
      expect(stderr).toContain('already done');
      expect(settings()).toEqual({ done: true });
    });

    it('does not check a target with a transform that fails, but checks the others', async () => {
      const other = join(dir, 'other.json').replace(/\\/g, '/');

      const { exitCode, stderr } = await runApplier([
        ['append.jq', '.a += ["x"]'],
        ['broken.jq', 'error("boom")'],
        ['other.jq', '.b += ["x"]', other],
      ]);

      expect(exitCode).toBe(1);
      expect(stderr).not.toContain('append.jq');
      expect(stderr).toContain(`not idempotent for ${other}: other.jq.`);
    });

    it('checks two spellings of one target together, in manifest order', async () => {
      // Each is idempotent alone: only the pair changes on a second application.
      const { stderr } = await runApplier([
        ['copy.jq', '.y = .x'],
        ['set.jq', '.x = 1', `${dir.replace(/\\/g, '/')}/./out.json`],
      ]);

      expect(stderr).toContain(`not idempotent for ${out}: copy.jq, set.jq.`);
      expect(stderr.match(/not idempotent/g)).toHaveLength(1);
    });
  });

  // Proves the bash wrapper resolves paths from the script dir, not the caller's
  // cwd. Windows-path handling under Git Bash is finicky, so this runs on
  // POSIX only; CI/Linux covers the wrapper contract. Requires the applier
  // bundle from Task 6 (build before running).
  it.skipIf(!hasBash || !hasJq || process.platform === 'win32')(
    'bash wrapper resolves its sibling mjs and transforms regardless of cwd',
    async () => {
      const share = mkdtempSync(join(tmpdir(), 'share-'));
      try {
        const out = join(share, 'out.json');
        mkdirSync(join(share, 'post-scripts'));
        copyFileSync(applierUbuntu, join(share, 'post-scripts', 'apply-home-jq-transforms.mjs'));
        copyFileSync(
          join(
            repoRoot,
            'templates',
            'vm-shared-linux',
            'post-scripts',
            '02-apply-home-jq-transforms.sh',
          ),
          join(share, 'post-scripts', '02-apply-home-jq-transforms.sh'),
        );
        mkdirSync(join(share, 'home-jq-transforms'));
        writeFileSync(join(share, 'home-jq-transforms', 't.jq'), '.applied = true');
        writeFileSync(
          join(share, 'home-jq-transforms', 'manifest.yaml'),
          `- transform: t.jq\n  linux: ${out}\n`,
        );
        await execa('bash', [join(share, 'post-scripts', '02-apply-home-jq-transforms.sh')], {
          cwd: tmpdir(),
        });
        expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual({ applied: true });
      } finally {
        rmSync(share, { recursive: true, force: true });
      }
    },
  );
});
