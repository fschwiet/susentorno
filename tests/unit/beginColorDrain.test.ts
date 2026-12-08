import { describe, it, expect, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { beginColorDrain } from '../../src/runHosting/beginColorDrain';

let server: Server | undefined;

afterEach(async () => {
  if (server?.listening) await new Promise<void>((r) => server!.close(() => r()));
  server = undefined;
});

async function listen(status: number, seen: string[] = []): Promise<number> {
  server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.statusCode = status;
    res.end();
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
  return (server.address() as AddressInfo).port;
}

describe('starting a color drain', () => {
  it("posts to Envoy's healthcheck/fail admin endpoint and reports confirmation", async () => {
    const seen: string[] = [];
    expect(await beginColorDrain(await listen(200, seen))).toBe(true);
    expect(seen).toEqual(['POST /healthcheck/fail']);
  });

  it('resolves false rather than rejecting when refused or unreachable', async () => {
    const port = await listen(500);
    expect(await beginColorDrain(port)).toBe(false);
    await new Promise<void>((r) => server!.close(() => r()));
    expect(await beginColorDrain(port)).toBe(false);
  });
});
