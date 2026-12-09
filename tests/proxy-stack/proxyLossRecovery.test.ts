import { request as httpsRequest } from 'node:https';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execa } from 'execa';
import {
  countProxyLines,
  HTTPS_PORT,
  startProxyStack,
  stopProxyStack,
  waitForProxyLine,
  type ProxyStack,
} from '../proxyStack';

let stack: ProxyStack;

beforeAll(async () => {
  stack = await startProxyStack();
}, 120_000);

afterAll(async () => {
  if (stack) await stopProxyStack(stack);
}, 60_000);

/** HEAD through the gateway; the HTTP status, or 0 when the connection failed. */
function probe(): Promise<number> {
  return new Promise((resolve) => {
    const req = httpsRequest(
      {
        method: 'HEAD',
        host: '127.0.0.1',
        port: HTTPS_PORT,
        servername: 'pypi.org',
        path: '/simple/',
        headers: { host: 'pypi.org' },
        timeout: 5_000,
      },
      (res) => {
        res.resume();
        req.destroy();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', () => resolve(0));
    req.on('timeout', () => {
      req.destroy();
      resolve(0);
    });
    req.end();
  });
}

describe('proxy loss recovery', () => {
  it('restores a stopped active proxy by itself and resumes the access log', async () => {
    expect(await probe()).toBeGreaterThan(0);
    await waitForProxyLine(stack, 'ALLOW PASS  pypi.org', 60_000);
    const mark = stack.stdoutLines.length;
    const passBefore = countProxyLines(stack, 'ALLOW PASS  pypi.org');

    await execa('docker', ['stop', 'susentorno-envoy-blue']);

    await waitForProxyLine(stack, 'the proxy is down', 60_000, mark);
    await waitForProxyLine(stack, 'the proxy is back', 120_000, mark);
    expect(countProxyLines(stack, 'the proxy is down')).toBe(1);

    expect(await probe()).toBeGreaterThan(0);
    await waitForProxyLine(stack, 'ALLOW PASS  pypi.org', 60_000, mark);
    expect(countProxyLines(stack, 'ALLOW PASS  pypi.org')).toBe(passBefore + 1);
  }, 300_000);
});
