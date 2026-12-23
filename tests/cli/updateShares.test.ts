import { describe, it, expect } from 'vitest';
import { execa } from 'execa';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const cliPath = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const credentialsFixture = fileURLToPath(new URL('../fixtures/credentials.json', import.meta.url));
const authFixture = fileURLToPath(new URL('../fixtures/auth.json', import.meta.url));
const hasJq = spawnSync('jq', ['--version']).status === 0;

async function initEnv(dir: string) {
  await execa(
    'node',
    [cliPath, 'init', '--credentials', credentialsFixture, '--codex-credentials', authFixture],
    { cwd: dir },
  );
}

// Replaces the environment's transforms with the given manifest entries.
function writeTransforms(
  dir: string,
  entries: { transform: string; program: string; linux?: string; windows?: string }[],
) {
  const transforms = join(dir, '.susentorno', 'home-jq-transforms');
  for (const { transform, program } of entries) {
    writeFileSync(join(transforms, transform), program);
  }
  writeFileSync(
    join(transforms, 'manifest.yaml'),
    JSON.stringify(entries.map(({ transform, linux, windows }) => ({ transform, linux, windows }))),
  );
}

describe.skipIf(!hasJq)('susentorno update-shares', () => {
  it('previews transforms and refreshes both share copies', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'update-shares-'));
    try {
      await initEnv(dir);
      // Delete a share copy to prove update-shares restores it.
      const winCopy = join(
        dir,
        '.susentorno',
        'vm-shared-windows',
        'home-jq-transforms',
        'manifest.yaml',
      );
      rmSync(join(dir, '.susentorno', 'vm-shared-windows', 'home-jq-transforms'), {
        recursive: true,
        force: true,
      });
      const { exitCode, stdout } = await execa('node', [cliPath, 'update-shares'], { cwd: dir });
      expect(exitCode).toBe(0);
      expect(stdout).toContain('pi-openai-codex-auth.jq');
      expect(stdout).toContain('hasCompletedOnboarding'); // {} preview output
      expect(existsSync(winCopy)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('dry-run previews without copying', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'update-shares-'));
    try {
      await initEnv(dir);
      rmSync(join(dir, '.susentorno', 'vm-shared-windows', 'home-jq-transforms'), {
        recursive: true,
        force: true,
      });
      const { exitCode } = await execa('node', [cliPath, 'update-shares', '--dry-run'], {
        cwd: dir,
      });
      expect(exitCode).toBe(0);
      expect(existsSync(join(dir, '.susentorno', 'vm-shared-windows', 'home-jq-transforms'))).toBe(
        false,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('blocks the copy when a transform fails its {} preview', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'update-shares-'));
    try {
      await initEnv(dir);
      const src = join(dir, '.susentorno', 'home-jq-transforms', 'pi-openai-codex-auth.jq');
      writeFileSync(src, '.["x"] = (1 / 0 broken'); // invalid jq
      rmSync(join(dir, '.susentorno', 'vm-shared-linux', 'home-jq-transforms'), {
        recursive: true,
        force: true,
      });
      const { exitCode, stderr } = await execa('node', [cliPath, 'update-shares'], {
        cwd: dir,
        reject: false,
      });
      expect(exitCode).toBe(1);
      expect(stderr).toContain('not copying');
      expect(existsSync(join(dir, '.susentorno', 'vm-shared-linux', 'home-jq-transforms'))).toBe(
        false,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reweaves pre/post scripts, adding a custom step and dropping deleted ones', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'update-shares-'));
    try {
      await initEnv(dir);
      const preSrc = join(dir, '.susentorno', 'pre-scripts');
      writeFileSync(join(preSrc, '01-docker.sh'), 'echo docker\n');
      await execa('node', [cliPath, 'update-shares'], { cwd: dir });
      const wovenPre = join(dir, '.susentorno', 'vm-shared-linux', 'pre-scripts');
      expect(existsSync(join(wovenPre, '04-docker.sh'))).toBe(true);
      expect(existsSync(join(wovenPre, '05-configure-network.sh'))).toBe(true);
      rmSync(join(preSrc, '01-docker.sh'));
      await execa('node', [cliPath, 'update-shares'], { cwd: dir });
      expect(existsSync(join(wovenPre, '04-docker.sh'))).toBe(false);
      expect(existsSync(join(wovenPre, '04-configure-network.sh'))).toBe(true);
      const wovenPreWin = join(dir, '.susentorno', 'vm-shared-windows', 'pre-scripts');
      expect(existsSync(join(wovenPreWin, '04-configure-network.ps1'))).toBe(true);
      expect(existsSync(join(wovenPreWin, '05-configure-network.ps1'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('aborts the whole run on an invalid custom script name', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'update-shares-'));
    try {
      await initEnv(dir);
      writeFileSync(join(dir, '.susentorno', 'post-scripts', 'bad.sh'), 'oops\n');
      const existing = join(
        dir,
        '.susentorno',
        'vm-shared-linux',
        'post-scripts',
        '02-apply-home-jq-transforms.sh',
      );
      const { exitCode, stderr } = await execa('node', [cliPath, 'update-shares'], {
        cwd: dir,
        reject: false,
      });
      expect(exitCode).toBe(1);
      expect(stderr).toContain('bad.sh');
      expect(existsSync(existing)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('generates a re-runnable MCP registration post-script when mcp-servers.yaml declares servers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'update-shares-'));
    try {
      await initEnv(dir);
      writeFileSync(
        join(dir, '.susentorno', 'mcp-servers.yaml'),
        [
          'servers:',
          '  - name: filesystem',
          '    hostname: filesystem.internal',
          '    command: run-fs',
          '',
        ].join('\n'),
      );

      await execa('node', [cliPath, 'update-shares'], { cwd: dir });

      const shDir = join(dir, '.susentorno', 'vm-shared-linux', 'post-scripts');
      const generatedName = readdirSync(shDir).find((f) => f.includes('mcp-servers'));
      expect(generatedName).toBeDefined();
      const content = readFileSync(join(shDir, generatedName!), 'utf8');
      expect(content).toContain(
        'claude mcp add --scope user --transport http filesystem https://filesystem.internal',
      );

      const ps1Dir = join(dir, '.susentorno', 'vm-shared-windows', 'post-scripts');
      const generatedPs1Name = readdirSync(ps1Dir).find((f) => f.includes('mcp-servers'));
      expect(generatedPs1Name).toBeDefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('emits no MCP post-script when mcp-servers.yaml is absent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'update-shares-'));
    try {
      await initEnv(dir);
      await execa('node', [cliPath, 'update-shares'], { cwd: dir });
      const shDir = join(dir, '.susentorno', 'vm-shared-linux', 'post-scripts');
      expect(readdirSync(shDir).some((f) => f.includes('mcp-servers'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    { run: 'update-shares', flags: [] },
    { run: 'update-shares --dry-run', flags: ['--dry-run'] },
  ])('$run warns about a transform that appends on every run', async ({ flags }) => {
    const dir = mkdtempSync(join(tmpdir(), 'update-shares-'));
    try {
      await initEnv(dir);
      writeTransforms(dir, [
        {
          transform: 'append.jq',
          program: '.plugins += ["x"]',
          linux: '~/a.json',
          windows: '~/a.json',
        },
      ]);
      const share = join(dir, '.susentorno', 'vm-shared-linux', 'home-jq-transforms');

      const { exitCode, stdout, stderr } = await execa(
        'node',
        [cliPath, 'update-shares', ...flags],
        { cwd: dir },
      );

      expect(exitCode).toBe(0);
      expect(stdout).toContain('{} -> {');
      expect(stderr).toContain('not idempotent');
      expect(stderr).toContain('~/a.json (linux, windows)');
      expect(stderr).toContain('append.jq');
      expect(stderr).toContain('Replay will apply them again');
      // One warning for a problem both platforms share.
      expect(stderr.match(/not idempotent/g)).toHaveLength(1);
      expect(existsSync(join(share, 'append.jq'))).toBe(flags.length === 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Runs update-shares in a fresh environment, with its transforms replaced if given.
  async function updateShares(entries?: Parameters<typeof writeTransforms>[1]) {
    const dir = mkdtempSync(join(tmpdir(), 'update-shares-'));
    try {
      await initEnv(dir);
      if (entries) writeTransforms(dir, entries);
      return await execa('node', [cliPath, 'update-shares'], { cwd: dir, reject: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('does not warn about the shipped transforms, or claim they are idempotent', async () => {
    const { exitCode, stdout, stderr } = await updateShares();
    expect(exitCode).toBe(0);
    expect(stderr).toBe('');
    expect(stdout).not.toContain('idempotent');
  });

  it('checks a chain together, in manifest order', async () => {
    const { exitCode, stderr } = await updateShares([
      { transform: 'copy.jq', program: '.y = .x', linux: '~/a.json' },
      { transform: 'set.jq', program: '.x = 1', linux: '~/a.json' },
    ]);
    expect(exitCode).toBe(0);
    expect(stderr).toContain('not idempotent for ~/a.json (linux): copy.jq, set.jq.');
  });

  it('reports once an entry whose target is spelled differently per platform', async () => {
    const { stderr } = await updateShares([
      {
        transform: 'append.jq',
        program: '.plugins += ["x"]',
        linux: '~/.config/a.json',
        windows: '%APPDATA%/a.json',
      },
    ]);
    expect(stderr).toContain(
      'for ~/.config/a.json (linux), %APPDATA%/a.json (windows): append.jq.',
    );
    expect(stderr.match(/not idempotent/g)).toHaveLength(1);
  });

  it('judges each platform only by the transforms that run on it', async () => {
    const { stderr } = await updateShares([
      { transform: 'copy.jq', program: '.y = .x', linux: '~/a.json' },
      { transform: 'set.jq', program: '.x = 1', windows: '~/a.json' },
    ]);
    expect(stderr).toBe('');
  });

  it('ignores a difference in key order', async () => {
    const { stderr } = await updateShares([
      {
        transform: 'reorder.jq',
        program: 'if has("a") then {b, a} else {a: 1, b: 2} end',
        linux: '~/a.json',
      },
    ]);
    expect(stderr).toBe('');
  });

  it('warns when only the second application fails', async () => {
    const { exitCode, stderr } = await updateShares([
      {
        transform: 'once.jq',
        program: 'if .done then error("already done") else .done = true end',
        linux: '~/a.json',
      },
    ]);
    expect(exitCode).toBe(0);
    expect(stderr).toContain('the second application failed for ~/a.json (linux): once.jq');
    expect(stderr).toContain('Replay will apply them again');
    expect(stderr).toContain('already done');
  });

  it('does not check a target whose transform fails its preview', async () => {
    const { exitCode, stderr } = await updateShares([
      { transform: 'append.jq', program: '.plugins += ["x"]', linux: '~/a.json' },
      {
        transform: 'needs-x.jq',
        program: 'if .plugins then . else error("no") end',
        linux: '~/a.json',
      },
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain('not copying');
    expect(stderr).not.toContain('idempotent');
  });

  it('reads output that is not one JSON value as {} between transforms, as a replay does', async () => {
    const { stderr } = await updateShares([
      { transform: 'twice.jq', program: '., .', linux: '~/a.json' },
      { transform: 'set.jq', program: '.x = 1', linux: '~/a.json' },
    ]);
    expect(stderr).toBe('');
  });

  it('warns, and still copies, when jq cannot be run to the end a second time', async () => {
    // The second result is too large for the runner to capture, so it throws.
    const { exitCode, stdout, stderr } = await updateShares([
      {
        transform: 'grows.jq',
        program: 'if .done then .big = ("a" * 2000000) else .done = true end',
        linux: '~/a.json',
      },
    ]);
    expect(exitCode).toBe(0);
    expect(stderr).toContain('the second application failed for ~/a.json (linux): grows.jq.');
    expect(stdout).toContain('refreshed home-jq-transforms');
  });
});
