import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'yaml';
import { writeFileAtomic } from './writeFileAtomic';

export interface TransformEntry {
  transform: string;
  linux?: string;
  windows?: string;
}

// The transforms folder is authored by the user and trusted, so validation only
// catches honest mistakes (missing file, no target) — no path-traversal hardening.
function validateEntry(entry: unknown, index: number, dir: string): TransformEntry {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    throw new Error(`manifest entry ${index}: must be a mapping`);
  }
  const e = entry as Record<string, unknown>;
  const transform = e.transform;
  if (typeof transform !== 'string' || transform.length === 0) {
    throw new Error(`manifest entry ${index}: 'transform' is required`);
  }
  if (!existsSync(join(dir, transform))) {
    throw new Error(`manifest entry ${index}: transform file not found: ${transform}`);
  }
  const linux = e.linux;
  const windows = e.windows;
  if (linux !== undefined && typeof linux !== 'string') {
    throw new Error(`manifest entry ${index}: 'linux' must be a string`);
  }
  if (windows !== undefined && typeof windows !== 'string') {
    throw new Error(`manifest entry ${index}: 'windows' must be a string`);
  }
  if (linux === undefined && windows === undefined) {
    throw new Error(`manifest entry ${index}: at least one of 'linux'/'windows' is required`);
  }
  return { transform, linux, windows };
}

export function resolveTarget(target: string, env: NodeJS.ProcessEnv, home: string): string {
  let t = target.replace(/%([^%]+)%/g, (_, name: string) => {
    const value = env[name];
    if (value === undefined) {
      throw new Error(`environment variable %${name}% is not set`);
    }
    return value;
  });
  if (t === '~' || t.startsWith('~/') || t.startsWith('~\\')) {
    t = home + t.slice(1);
  } else if (t.startsWith('~')) {
    throw new Error(`unsupported '~name' path (only ~ / ~/ expand): ${target}`);
  }
  return t;
}

export function loadManifest(dir: string): TransformEntry[] {
  const manifestPath = join(dir, 'manifest.yaml');
  let raw: string;
  try {
    raw = readFileSync(manifestPath, 'utf8');
  } catch {
    throw new Error(`could not read manifest at ${manifestPath}`);
  }
  let parsed: unknown;
  try {
    parsed = parse(raw);
  } catch (error) {
    throw new Error(`manifest.yaml is not valid YAML: ${(error as Error).message}`, {
      cause: error,
    });
  }
  if (!Array.isArray(parsed)) {
    throw new Error('manifest.yaml must be a top-level list of entries');
  }
  return parsed.map((entry, i) => validateEntry(entry, i, dir));
}

export type Platform = 'linux' | 'windows';

export interface JqRunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type JqRunner = (transformPath: string, input: string) => JqRunResult;

export const defaultJqRunner: JqRunner = (transformPath, input) => {
  const r = spawnSync('jq', ['-f', transformPath], { input, encoding: 'utf8' });
  if (r.error) {
    throw new Error(
      `could not run jq — is it installed and on PATH? (${(r.error as Error).message})`,
    );
  }
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

export interface ApplyResult {
  transform: string;
  target: string;
  created: boolean;
  ok: boolean;
  // What was written to the target, when ok.
  output?: string;
  error?: string;
}

// A transform reads a target that is not one JSON value as `{}`.
function transformInput(current: string): string {
  try {
    JSON.parse(current);
    return current;
  } catch {
    return '{}';
  }
}

export function applyTransforms(opts: {
  dir: string;
  platform: Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  runJq?: JqRunner;
}): ApplyResult[] {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const runJq = opts.runJq ?? defaultJqRunner;
  const results: ApplyResult[] = [];
  for (const entry of loadManifest(opts.dir)) {
    const rel = opts.platform === 'windows' ? entry.windows : entry.linux;
    if (rel === undefined) continue;
    const target = resolveTarget(rel, env, home);
    const transformPath = join(opts.dir, entry.transform);

    let input: string;
    let created: boolean;
    if (!existsSync(target)) {
      input = '{}';
      created = true;
    } else {
      input = transformInput(readFileSync(target, 'utf8'));
      created = false;
    }

    const r = runJq(transformPath, input);
    if (r.code !== 0) {
      results.push({
        transform: entry.transform,
        target,
        created,
        ok: false,
        error: r.stderr.trim() || `jq exited ${r.code}`,
      });
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    try {
      writeFileAtomic(target, r.stdout);
    } catch (writeError) {
      results.push({
        transform: entry.transform,
        target,
        created,
        ok: false,
        error: (writeError as Error).message,
      });
      continue;
    }
    results.push({ transform: entry.transform, target, created, ok: true, output: r.stdout });
  }
  return results;
}

export interface PreviewResult {
  transform: string;
  linuxTarget: string | null;
  windowsTarget: string | null;
  output?: string;
  error?: string;
}

export function previewTransforms(opts: { dir: string; runJq?: JqRunner }): PreviewResult[] {
  const runJq = opts.runJq ?? defaultJqRunner;
  return loadManifest(opts.dir).map((entry) => {
    const r = runJq(join(opts.dir, entry.transform), '{}');
    const base = {
      transform: entry.transform,
      linuxTarget: entry.linux ?? null,
      windowsTarget: entry.windows ?? null,
    };
    if (r.code !== 0) {
      return { ...base, error: r.stderr.trim() || `jq exited ${r.code}` };
    }
    return { ...base, output: r.stdout.trim() };
  });
}

export type IdempotenceResult =
  // `unchanged` shows nothing was found, not that the transforms are idempotent.
  | { status: 'unchanged' }
  | { status: 'changed' }
  | { status: 'first-application-failed' }
  | { status: 'second-application-failed'; error: string };

function applyChain(
  transformPaths: string[],
  input: string,
  runJq: JqRunner,
): { output: string } | { error: string } {
  let output = input;
  for (const transformPath of transformPaths) {
    // Each transform reads what the applier would read back from the target.
    // A runner that throws is reported too: the check must never abort its caller.
    let r: JqRunResult;
    try {
      r = runJq(transformPath, transformInput(output));
    } catch (error) {
      return { error: (error as Error).message };
    }
    if (r.code !== 0) return { error: r.stderr.trim() || `jq exited ${r.code}` };
    output = r.stdout;
  }
  return { output };
}

/**
 * Applies a chain of transforms again to `firstResult`, the result it already
 * gave, entirely in memory, and compares the two results as parsed JSON.
 */
export function checkSecondApplication(opts: {
  transformPaths: string[];
  firstResult: string;
  runJq?: JqRunner;
}): Exclude<IdempotenceResult, { status: 'first-application-failed' }> {
  const runJq = opts.runJq ?? defaultJqRunner;
  const second = applyChain(opts.transformPaths, opts.firstResult, runJq);
  if ('error' in second) return { status: 'second-application-failed', error: second.error };
  return { status: sameJson(opts.firstResult, second.output) ? 'unchanged' : 'changed' };
}

/**
 * Applies a chain of transforms to `input`, then checks that result with
 * `checkSecondApplication`.
 */
export function checkIdempotence(opts: {
  transformPaths: string[];
  input: string;
  runJq?: JqRunner;
}): IdempotenceResult {
  const runJq = opts.runJq ?? defaultJqRunner;
  const first = applyChain(opts.transformPaths, opts.input, runJq);
  if ('error' in first) return { status: 'first-application-failed' };
  return checkSecondApplication({
    transformPaths: opts.transformPaths,
    firstResult: first.output,
    runJq,
  });
}

// Key order and formatting are ignored. Output that is not a single JSON value
// (a transform can emit none, or several) is compared as text.
function sameJson(a: string, b: string): boolean {
  try {
    return isDeepStrictEqual(JSON.parse(a), JSON.parse(b));
  } catch {
    return a === b;
  }
}

export interface IdempotenceWarning {
  targets: { target: string; platforms: Platform[] }[];
  transforms: string[];
  // Set when the second application failed rather than changed the result.
  error?: string;
}

// The wording shared by the host and guest warnings.
export function describeIdempotenceWarning(
  where: string,
  transforms: string[],
  error: string | undefined,
): string {
  const chain = transforms.join(', ');
  return error === undefined
    ? `home settings transforms are not idempotent for ${where}: ${chain}. ` +
        'Replay will apply them again and change the result.'
    : `the second application failed for ${where}: ${chain}. ` +
        `Replay will apply them again. jq: ${error}`;
}

/**
 * Checks every chain in the manifest starting from `{}`. A chain is every entry
 * for one target string on one platform, in manifest order. A target holding a
 * transform in `skipTransforms` is not checked.
 */
export function checkManifestIdempotence(opts: {
  dir: string;
  skipTransforms?: Set<string>;
  runJq?: JqRunner;
}): IdempotenceWarning[] {
  const entries = loadManifest(opts.dir);
  const found: (IdempotenceWarning & { chain: string })[] = [];
  for (const platform of ['linux', 'windows'] as const) {
    for (const target of new Set(entries.flatMap((e) => e[platform] ?? []))) {
      const chain = entries.filter((e) => e[platform] === target);
      const transforms = chain.map((e) => e.transform);
      if (transforms.some((t) => opts.skipTransforms?.has(t))) continue;
      const result = checkIdempotence({
        transformPaths: transforms.map((t) => join(opts.dir, t)),
        input: '{}',
        runJq: opts.runJq,
      });
      if (result.status !== 'changed' && result.status !== 'second-application-failed') continue;

      // Linux and Windows share a problem when the same transforms go wrong in
      // the same way, and either the target string or the manifest entries match.
      const error = result.status === 'second-application-failed' ? result.error : undefined;
      const chainId = chain.map((e) => entries.indexOf(e)).join(',');
      const shared = found.find(
        (w) =>
          w.error === error &&
          w.transforms.join('\n') === transforms.join('\n') &&
          (w.chain === chainId || w.targets.some((t) => t.target === target)),
      );
      if (!shared) {
        found.push({
          chain: chainId,
          targets: [{ target, platforms: [platform] }],
          transforms,
          ...(error !== undefined && { error }),
        });
        continue;
      }
      const sameTarget = shared.targets.find((t) => t.target === target);
      if (sameTarget) sameTarget.platforms.push(platform);
      else shared.targets.push({ target, platforms: [platform] });
    }
  }
  return found.map(({ targets, transforms, error }) => ({ targets, transforms, error }));
}

export interface AppliedIdempotenceWarning {
  target: string;
  transforms: string[];
  // Set when the second application failed rather than changed the result.
  error?: string;
}

/**
 * Checks each target that `applyTransforms` wrote, against what it wrote. A
 * chain is every result for one resolved target path, in manifest order. A
 * target with a failed transform is not checked.
 */
export function checkAppliedIdempotence(opts: {
  dir: string;
  platform: Platform;
  results: ApplyResult[];
  runJq?: JqRunner;
}): AppliedIdempotenceWarning[] {
  const chains = new Map<string, ApplyResult[]>();
  for (const result of opts.results) {
    // Windows paths are case-insensitive.
    const path = resolve(result.target);
    const key = opts.platform === 'windows' ? path.toLowerCase() : path;
    chains.set(key, [...(chains.get(key) ?? []), result]);
  }

  const warnings: AppliedIdempotenceWarning[] = [];
  for (const chain of chains.values()) {
    if (chain.some((r) => !r.ok)) continue;
    const transforms = chain.map((r) => r.transform);
    const result = checkSecondApplication({
      transformPaths: transforms.map((t) => join(opts.dir, t)),
      firstResult: chain[chain.length - 1].output!,
      runJq: opts.runJq,
    });
    if (result.status === 'unchanged') continue;
    warnings.push({
      target: chain[0].target,
      transforms,
      ...(result.status === 'second-application-failed' && { error: result.error }),
    });
  }
  return warnings;
}
