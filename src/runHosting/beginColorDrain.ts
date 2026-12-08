import { request } from 'node:http';

/**
 * Put a retired color's Envoy into draining through its admin API: from then on it
 * answers HTTP/1.1 requests with `Connection: close`, so a client holding a kept-alive
 * connection reconnects (to the active color) after its next response instead of staying
 * until the gateway force-closes it. Responses in flight are not cut. Best effort: false
 * when Envoy did not confirm, never rejects.
 */
export function beginColorDrain(adminPort: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: adminPort,
        path: '/healthcheck/fail',
        method: 'POST',
        timeout: 1000,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}
