import { createServer, type Server } from 'node:https';
import type { IncomingHttpHeaders } from 'node:http';
import forge from 'node-forge';

export interface MockUpstreamOptions {
  /** PEM key/cert to serve instead of the built-in self-signed pair. Both or neither. */
  key?: string;
  cert?: string;
}

export interface MockUpstream {
  port: number;
  server: Server;
  receivedAuthorizationHeaders: string[];
  receivedUpgradeAuthorizationHeaders: string[];
  /** Full headers object for every request, in order — for asserting on headers
   * other than Authorization (e.g. that no internal marker header ever leaks). */
  receivedHeaders: IncomingHttpHeaders[];
  /** Same as receivedHeaders, but for WebSocket upgrade requests. */
  receivedUpgradeHeaders: IncomingHttpHeaders[];
  /** Authorization values to answer with a 401, as a provider does for a revoked token. */
  rejectedAuthorizations: Set<string>;
  /**
   * TCP connections accepted, counted on the `connection` event — which fires
   * before the TLS handshake. Lets a test distinguish "Envoy dialled us and the
   * handshake was rejected" from "Envoy never reached us at all", which the
   * request counters alone cannot do.
   */
  readonly connectionCount: number;
}

function generateSelfSignedCert(): { key: string; cert: string } {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date();
  cert.validity.notAfter = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const attrs = [{ name: 'commonName', value: 'mock-upstream' }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return {
    key: forge.pki.privateKeyToPem(keys.privateKey),
    cert: forge.pki.certificateToPem(cert),
  };
}

export function startMockUpstream(options: MockUpstreamOptions = {}): Promise<MockUpstream> {
  const pems =
    options.key !== undefined && options.cert !== undefined
      ? { key: options.key, cert: options.cert }
      : generateSelfSignedCert();
  const receivedAuthorizationHeaders: string[] = [];
  const receivedHeaders: IncomingHttpHeaders[] = [];
  const rejectedAuthorizations = new Set<string>();
  const state = { connections: 0 };

  const server = createServer({ key: pems.key, cert: pems.cert }, (req, res) => {
    receivedAuthorizationHeaders.push(req.headers.authorization ?? '');
    receivedHeaders.push(req.headers);
    if (rejectedAuthorizations.has(req.headers.authorization ?? '')) {
      res.writeHead(401, { 'content-type': 'application/json', 'x-should-retry': 'false' });
      res.end('{"type":"error","error":{"type":"authentication_error"}}');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('mock upstream ok');
  });

  server.on('connection', () => {
    state.connections++;
  });

  const receivedUpgradeAuthorizationHeaders: string[] = [];
  const receivedUpgradeHeaders: IncomingHttpHeaders[] = [];
  server.on('upgrade', (req, socket) => {
    receivedUpgradeAuthorizationHeaders.push(req.headers.authorization ?? '');
    receivedUpgradeHeaders.push(req.headers);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n',
    );
    socket.end();
  });

  return new Promise((resolve) => {
    server.listen(0, '0.0.0.0', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('failed to bind mock upstream');
      }
      resolve({
        port: address.port,
        server,
        receivedAuthorizationHeaders,
        receivedUpgradeAuthorizationHeaders,
        receivedHeaders,
        receivedUpgradeHeaders,
        rejectedAuthorizations,
        get connectionCount() {
          return state.connections;
        },
      });
    });
  });
}

export function stopMockUpstream(mock: MockUpstream): Promise<void> {
  return new Promise((resolve, reject) => {
    mock.server.close((err) => (err ? reject(err) : resolve()));
  });
}
