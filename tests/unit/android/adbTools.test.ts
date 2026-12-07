import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adbImageName, prepareAdbTools } from '../../../src/android/adbTools';
import { AdbToolsError } from '../../../src/android/adbToolsError';
import type { DockerResult } from '../../../src/android/dockerCli';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const RELEASE = {
  version: '1.2.3',
  windows: { url: 'https://example.test/tools-win.zip', sha256: sha256('windows tools') },
  linux: { url: 'https://example.test/tools-linux.zip', sha256: sha256('linux tools') },
};

let homedir: string;
beforeEach(() => {
  homedir = mkdtempSync(join(tmpdir(), 'susentorno-adb-tools-'));
});
afterEach(() => rmSync(homedir, { recursive: true, force: true }));

/** A host with Docker and a download server, both plain state. */
function fakeHost() {
  const ok: DockerResult = { exitCode: 0, stdout: 'linux\n', stderr: '' };
  const host = {
    served: {
      [RELEASE.windows.url]: 'windows tools',
      [RELEASE.linux.url]: 'linux tools',
    } as Record<string, string>,
    version: ok,
    build: ok,
    /** Everything the operator or the network would see, in order. */
    events: [] as string[],
    /** The archive each build extracted from, as it was read. */
    builtFrom: [] as string[],
    downloads: () => host.events.filter((event) => event.startsWith('GET ')),
    prepare: () =>
      prepareAdbTools({
        homedir,
        release: RELEASE,
        notify: (line) => host.events.push(line),
        docker: async (args) => (args[0] === 'version' ? host.version : host.build),
        download: async (url) => {
          host.events.push(`GET ${url}`);
          if (host.served[url] === undefined) throw new Error('HTTP 403');
          return Buffer.from(host.served[url]);
        },
        extract: async (archive) => {
          host.builtFrom.push(readFileSync(archive, 'utf8'));
        },
      }),
  };
  return host;
}

describe('preparing the ADB tools', () => {
  it('names the license before downloading, then builds from the verified archive', async () => {
    const host = fakeHost();
    const tools = await host.prepare();
    expect(host.events[0]).toContain('https://developer.android.com/studio/terms');
    expect(host.downloads()).toEqual([`GET ${RELEASE.windows.url}`, `GET ${RELEASE.linux.url}`]);
    expect(readFileSync(tools.archives.windows, 'utf8')).toBe('windows tools');
    expect(host.builtFrom).toEqual(['linux tools']);
    expect(tools.image).toMatch(/^susentorno-adb:1\.2\.3-[0-9a-f]{12}$/);
  });

  it('reuses verified archives', async () => {
    const host = fakeHost();
    const first = await host.prepare();
    expect(await host.prepare()).toEqual(first);
    expect(host.downloads()).toHaveLength(2);
  });

  it('downloads a cached archive again when it no longer matches', async () => {
    const host = fakeHost();
    const { archives } = await host.prepare();
    writeFileSync(archives.linux, 'altered on disk');
    await host.prepare();
    expect(host.downloads()).toHaveLength(3);
    expect(host.builtFrom).toEqual(['linux tools', 'linux tools']);
  });

  it.each(['windows', 'linux'] as const)(
    'refuses a %s download that does not match and caches nothing from it',
    async (platform) => {
      const host = fakeHost();
      host.served[RELEASE[platform].url] = 'tampered';
      const failure = await host.prepare().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(AdbToolsError);
      expect(String(failure)).toContain('does not match its pinned SHA-256');
      expect(String(failure)).toContain('then rerun');
      expect(host.builtFrom).toEqual([]);
      const cache = join(homedir, '.susentorno-host', 'platform-tools');
      const cached = existsSync(cache) ? readdirSync(cache) : [];
      expect(cached).not.toContain(RELEASE[platform].url.split('/').pop());
    },
  );

  it('names a failed download and its fix', async () => {
    const host = fakeHost();
    delete host.served[RELEASE.linux.url];
    await expect(host.prepare()).rejects.toThrow(/could not download .*HTTP 403.*then rerun/);
  });

  it.each<[string, DockerResult, string]>([
    ['not running', { exitCode: 1, stdout: '', stderr: 'no daemon' }, 'start it, then rerun'],
    ['on Windows containers', { exitCode: 0, stdout: 'windows', stderr: '' }, 'Linux containers'],
  ])('names the fix when Docker is %s, before downloading', async (_name, version, expected) => {
    const host = fakeHost();
    host.version = version;
    const failure = await host.prepare().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AdbToolsError);
    expect(String(failure)).toContain(expected);
    expect(host.events).toEqual([]);
  });

  it('reports a failed build with its output', async () => {
    const host = fakeHost();
    host.build = { exitCode: 1, stdout: '', stderr: 'base image refused' };
    await expect(host.prepare()).rejects.toThrow('base image refused');
  });

  it('gives another release another image', () => {
    const other = { ...RELEASE, linux: { ...RELEASE.linux, sha256: sha256('newer') } };
    expect(adbImageName(other)).not.toBe(adbImageName(RELEASE));
  });
});
