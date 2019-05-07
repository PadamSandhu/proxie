'use strict';

const assert = require('assert');
const http = require('http');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { createServer, loadConfig } = require('../src/server');
const { validateUpstreamUrl } = require('../src/uriMapper');

function listenServer(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function sendHttpRequest(options) {
  return new Promise((resolve, reject) => {
    const bodyBuffer =
      options.body !== undefined && options.body !== null
        ? Buffer.from(options.body)
        : null;
    const headers = Object.assign({}, options.headers || {});
    if (bodyBuffer && headers['content-length'] === undefined && headers['Content-Length'] === undefined) {
      headers['Content-Length'] = bodyBuffer.length;
    }

    const req = http.request(
      {
        host: options.host || '127.0.0.1',
        port: options.port,
        method: options.method || 'GET',
        path: options.path || '/',
        headers,
        agent: false
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch (err) {
            json = null;
          }
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            text,
            json
          });
        });
      }
    );

    req.on('error', reject);
    if (bodyBuffer) {
      req.write(bodyBuffer);
    }
    req.end();
  });
}

function sendRawSocketRequest(port, rawRequest) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(rawRequest);
    });
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('error', reject);
    socket.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

async function runSuite() {
  const results = [];

  async function test(name, fn) {
    try {
      await fn();
      results.push({ name, ok: true });
      process.stdout.write(`PASS ${name}\n`);
    } catch (err) {
      results.push({ name, ok: false, err });
      process.stderr.write(`FAIL ${name}: ${err.stack || err.message}\n`);
    }
  }

  let primaryHits = 0;
  let secondaryHits = 0;
  const activeTimers = new Set();

  const primaryUpstream = http.createServer((req, res) => {
    primaryHits += 1;

    if (req.url === '/drop-socket') {
      req.socket.destroy();
      return;
    }

    if (req.url === '/slow-endpoint') {
      const timer = setTimeout(() => {
        activeTimers.delete(timer);
        if (!res.finished) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ delayed: true }));
        }
      }, 450);
      activeTimers.add(timer);
      return;
    }

    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('X-Upstream-Service', 'primary');
      res.setHeader('Set-Cookie', ['sid=abc123; Path=/; HttpOnly', 'theme=dark; Path=/']);
      res.setHeader('Proxy-Authenticate', 'Basic realm="upstream-internal"');
      res.setHeader('Trailer', 'X-Upstream-Checksum');
      res.setHeader('Connection', 'close, x-upstream-hop');
      res.setHeader('X-Upstream-Hop', 'should-not-leak');
      res.writeHead(req.method === 'POST' ? 201 : 200);
      res.end(
        JSON.stringify({
          service: 'primary',
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: rawBody
        })
      );
    });
  });

  const secondaryUpstream = http.createServer((req, res) => {
    secondaryHits += 1;
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          service: 'secondary',
          method: req.method,
          url: req.url,
          body: Buffer.concat(chunks).toString('utf8')
        })
      );
    });
  });

  const primaryPort = await listenServer(primaryUpstream);
  const secondaryPort = await listenServer(secondaryUpstream);

  const proxyServer = await createServer({
    host: '127.0.0.1',
    port: 0,
    upstreamUrl: `http://127.0.0.1:${primaryPort}`,
    upstreamRoutes: {
      '/api': `http://127.0.0.1:${secondaryPort}/v1`
    },
    upstreamTimeoutMs: 140,
    trustProxy: false
  });
  await proxyServer.start();
  const proxyPort = proxyServer.info.port;

  try {
    await test('GET /healthz returns readiness status without contacting upstream', async () => {
      const beforeHits = primaryHits;
      const res = await sendHttpRequest({
        port: proxyPort,
        method: 'GET',
        path: '/healthz'
      });

      assert.strictEqual(res.statusCode, 200);
      assert.deepStrictEqual(res.json, { status: 'ok' });
      assert.strictEqual(res.headers['cache-control'], 'no-store');
      assert.strictEqual(primaryHits, beforeHits);

      const disallowed = await sendHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/healthz',
        body: '{}'
      });
      assert.strictEqual(disallowed.statusCode, 405);
      assert.strictEqual(primaryHits, beforeHits);
    });

    await test('forwards GET query parameters, custom headers, and multi-value Set-Cookie', async () => {
      const res = await sendHttpRequest({
        port: proxyPort,
        method: 'GET',
        path: '/catalog/search?q=hello%20world&tag=alpha&tag=beta',
        headers: {
          'X-Correlation-Id': 'corr-1001'
        }
      });

      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.headers['x-upstream-service'], 'primary');
      assert.deepStrictEqual(res.headers['set-cookie'], [
        'sid=abc123; Path=/; HttpOnly',
        'theme=dark; Path=/'
      ]);
      assert.strictEqual(res.json.service, 'primary');
      assert.strictEqual(res.json.method, 'GET');
      assert.strictEqual(
        res.json.url,
        '/catalog/search?q=hello%20world&tag=alpha&tag=beta'
      );
      assert.strictEqual(res.json.headers['x-correlation-id'], 'corr-1001');
    });

    await test('forwards POST payload body, content-type, and upstream status code', async () => {
      const payload = JSON.stringify({ sku: 'PROXY-42', quantity: 3 });
      const res = await sendHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/orders?priority=express',
        headers: {
          'Content-Type': 'application/json'
        },
        body: payload
      });

      assert.strictEqual(res.statusCode, 201);
      assert.strictEqual(res.json.method, 'POST');
      assert.strictEqual(res.json.url, '/orders?priority=express');
      assert.strictEqual(res.json.headers['content-type'], 'application/json');
      assert.strictEqual(res.json.body, payload);
    });

    await test('routes prefix-matched requests via target table on strict segment boundaries', async () => {
      const apiRes = await sendHttpRequest({
        port: proxyPort,
        method: 'GET',
        path: '/api/users/99?expand=roles'
      });
      assert.strictEqual(apiRes.statusCode, 200);
      assert.strictEqual(apiRes.json.service, 'secondary');
      assert.strictEqual(apiRes.json.url, '/v1/users/99?expand=roles');

      const exactPrefixRes = await sendHttpRequest({
        port: proxyPort,
        method: 'GET',
        path: '/api?health=1'
      });
      assert.strictEqual(exactPrefixRes.statusCode, 200);
      assert.strictEqual(exactPrefixRes.json.service, 'secondary');
      assert.strictEqual(exactPrefixRes.json.url, '/v1?health=1');

      const nonBoundaryRes = await sendHttpRequest({
        port: proxyPort,
        method: 'GET',
        path: '/apikeys/list'
      });
      assert.strictEqual(nonBoundaryRes.statusCode, 200);
      assert.strictEqual(nonBoundaryRes.json.service, 'primary');
      assert.strictEqual(nonBoundaryRes.json.url, '/apikeys/list');
    });

    await test('blocks //evil.com, backslash, prefix-stripped, and absolute-form authority injection', async () => {
      const beforePrimary = primaryHits;
      const beforeSecondary = secondaryHits;

      for (const maliciousPath of [
        '//evil.com/pwn',
        '///evil.com/pwn',
        '/\\evil.com/pwn',
        '/api//evil.com/pwn',
        '/items/\\evil.com'
      ]) {
        const res = await sendHttpRequest({
          port: proxyPort,
          method: 'GET',
          path: maliciousPath
        });
        assert.strictEqual(res.statusCode, 400, `Expected 400 for ${maliciousPath}`);
        assert.strictEqual(res.json.error, 'Bad Request');
      }

      const rawResponse = await sendRawSocketRequest(
        proxyPort,
        'GET http://evil.com/pwn HTTP/1.1\r\nHost: evil.com\r\nConnection: close\r\n\r\n'
      );
      assert.ok(
        rawResponse.indexOf('HTTP/1.1 400') === 0,
        `Expected HTTP 400 for absolute-form target, received: ${rawResponse.split('\r\n')[0]}`
      );

      assert.strictEqual(primaryHits, beforePrimary);
      assert.strictEqual(secondaryHits, beforeSecondary);
    });

    await test('validates upstream URLs against non-HTTP schemes, credentials, and HTTPS downgrade', async () => {
      assert.throws(() => validateUpstreamUrl(''), /non-empty string/);
      assert.throws(() => validateUpstreamUrl('//attacker.com'), /explicit http or https/);
      assert.throws(() => validateUpstreamUrl('file:///etc/passwd'), /Unsupported upstream protocol/);
      assert.throws(() => validateUpstreamUrl('gopher://127.0.0.1:70'), /Unsupported upstream protocol/);
      assert.throws(
        () => validateUpstreamUrl('http://admin:secret@127.0.0.1:9000'),
        /embedded credentials/
      );
      assert.throws(
        () => validateUpstreamUrl('http://127.0.0.1:9000', { requireHttps: true }),
        /Insecure HTTP upstream URL rejected/
      );

      const validHttps = validateUpstreamUrl('https://upstream.example.com/v2/', {
        requireHttps: true
      });
      assert.strictEqual(validHttps.origin, 'https://upstream.example.com');
      assert.strictEqual(validHttps.basePath, '/v2');
    });

    await test('strips RFC 7230 hop-by-hop headers and sets sanitized X-Forwarded-* headers', async () => {
      const res = await sendHttpRequest({
        port: proxyPort,
        method: 'GET',
        path: '/inspect-headers',
        headers: {
          Connection: 'keep-alive, x-client-hop',
          'Keep-Alive': 'timeout=30',
          'Proxy-Authorization': 'Basic dXNlcjpwYXNz',
          TE: 'trailers',
          Upgrade: 'h2c',
          'X-Client-Hop': 'drop-me',
          'X-App-Token': 'retain-me',
          'X-Forwarded-For': '198.51.100.99',
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'spoofed.attacker.invalid'
        }
      });

      assert.strictEqual(res.statusCode, 200);
      const upstreamHeaders = res.json.headers;
      assert.strictEqual(upstreamHeaders['proxy-authorization'], undefined);
      assert.strictEqual(upstreamHeaders['keep-alive'], undefined);
      assert.strictEqual(upstreamHeaders.te, undefined);
      assert.strictEqual(upstreamHeaders.upgrade, undefined);
      assert.strictEqual(upstreamHeaders['x-client-hop'], undefined);
      assert.strictEqual(upstreamHeaders['x-app-token'], 'retain-me');
      assert.strictEqual(upstreamHeaders.host, `127.0.0.1:${primaryPort}`);
      assert.strictEqual(upstreamHeaders['x-forwarded-for'], '127.0.0.1');
      assert.strictEqual(upstreamHeaders['x-forwarded-proto'], 'http');
      assert.strictEqual(upstreamHeaders['x-forwarded-host'], `127.0.0.1:${proxyPort}`);

      assert.strictEqual(res.headers['proxy-authenticate'], undefined);
      assert.strictEqual(res.headers.trailer, undefined);
      assert.strictEqual(res.headers['x-upstream-hop'], undefined);

      const trustedProxy = await createServer({
        host: '127.0.0.1',
        port: 0,
        upstreamUrl: `http://127.0.0.1:${primaryPort}`,
        trustProxy: true
      });
      await trustedProxy.start();
      try {
        const chainedRes = await sendHttpRequest({
          port: trustedProxy.info.port,
          method: 'GET',
          path: '/inspect-chained',
          headers: {
            'X-Forwarded-For': '203.0.113.50',
            'X-Forwarded-Proto': 'https',
            'X-Forwarded-Host': 'gateway.example.com'
          }
        });
        assert.strictEqual(chainedRes.statusCode, 200);
        assert.strictEqual(
          chainedRes.json.headers['x-forwarded-for'],
          '203.0.113.50, 127.0.0.1'
        );
        assert.strictEqual(chainedRes.json.headers['x-forwarded-proto'], 'https');
        assert.strictEqual(
          chainedRes.json.headers['x-forwarded-host'],
          'gateway.example.com'
        );
      } finally {
        await trustedProxy.stop();
      }
    });

    await test('returns structured 502 Bad Gateway on upstream disconnect and connection refusal', async () => {
      const dropRes = await sendHttpRequest({
        port: proxyPort,
        method: 'GET',
        path: '/drop-socket'
      });
      assert.strictEqual(dropRes.statusCode, 502);
      assert.deepStrictEqual(dropRes.json, {
        statusCode: 502,
        error: 'Bad Gateway',
        message: 'Upstream server unavailable'
      });

      const ephemeral = http.createServer();
      const closedPort = await listenServer(ephemeral);
      await closeServer(ephemeral);

      const deadUpstreamProxy = await createServer({
        host: '127.0.0.1',
        port: 0,
        upstreamUrl: `http://127.0.0.1:${closedPort}`
      });
      await deadUpstreamProxy.start();
      try {
        const refusedRes = await sendHttpRequest({
          port: deadUpstreamProxy.info.port,
          method: 'GET',
          path: '/unreachable'
        });
        assert.strictEqual(refusedRes.statusCode, 502);
        assert.strictEqual(refusedRes.json.error, 'Bad Gateway');
      } finally {
        await deadUpstreamProxy.stop();
      }
    });

    await test('returns structured 504 Gateway Timeout when upstream exceeds timeout and recovers cleanly', async () => {
      const timeoutRes = await sendHttpRequest({
        port: proxyPort,
        method: 'GET',
        path: '/slow-endpoint'
      });
      assert.strictEqual(timeoutRes.statusCode, 504);
      assert.deepStrictEqual(timeoutRes.json, {
        statusCode: 504,
        error: 'Gateway Timeout',
        message: 'Upstream server timed out'
      });

      const recoveryRes = await sendHttpRequest({
        port: proxyPort,
        method: 'GET',
        path: '/healthy-after-timeout'
      });
      assert.strictEqual(recoveryRes.statusCode, 200);
      assert.strictEqual(recoveryRes.json.url, '/healthy-after-timeout');
    });

    await test('loads env configuration and shuts down cleanly on SIGTERM', async () => {
      const parsedConfig = loadConfig({
        HOST: '127.0.0.1',
        PORT: '0',
        UPSTREAM_URL: `http://127.0.0.1:${primaryPort}`,
        UPSTREAM_ROUTES: `/api=http://127.0.0.1:${secondaryPort}/v1`,
        UPSTREAM_TIMEOUT_MS: '5000',
        REQUIRE_HTTPS_UPSTREAM: 'false',
        TRUST_PROXY: 'true',
        SHUTDOWN_TIMEOUT_MS: '3000'
      });
      assert.strictEqual(parsedConfig.port, 0);
      assert.strictEqual(parsedConfig.trustProxy, true);
      assert.strictEqual(parsedConfig.upstreamTimeoutMs, 5000);

      const entryPath = path.join(__dirname, '..', 'index.js');
      const child = spawn(process.execPath, [entryPath], {
        env: Object.assign({}, process.env, {
          HOST: '127.0.0.1',
          PORT: '0',
          UPSTREAM_URL: `http://127.0.0.1:${primaryPort}`,
          SHUTDOWN_TIMEOUT_MS: '2000'
        }),
        stdio: ['ignore', 'pipe', 'pipe']
      });

      const listeningUri = await new Promise((resolve, reject) => {
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for child startup. stderr: ${stderr}`));
        }, 4000);

        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString('utf8');
          const match = stdout.match(/Proxy listening on (http:\/\/127\.0\.0\.1:(\d+))/);
          if (match) {
            clearTimeout(timer);
            resolve({ uri: match[1], port: Number(match[2]) });
          }
        });

        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString('utf8');
        });

        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Child exited prematurely with code ${code}: ${stderr}`));
        });
      });

      const healthRes = await sendHttpRequest({
        port: listeningUri.port,
        method: 'GET',
        path: '/healthz'
      });
      assert.strictEqual(healthRes.statusCode, 200);

      const exitCode = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error('Child did not exit on SIGTERM'));
        }, 4000);

        child.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });

        child.kill('SIGTERM');
      });

      assert.strictEqual(exitCode, 0);
    });
  } finally {
    for (const timer of activeTimers) {
      clearTimeout(timer);
    }
    activeTimers.clear();
    await proxyServer.stop();
    await closeServer(primaryUpstream);
    await closeServer(secondaryUpstream);
  }

  const failed = results.filter((item) => !item.ok);
  process.stdout.write(
    `\nExecuted ${results.length} tests: ${results.length - failed.length} passed, ${failed.length} failed\n`
  );

  if (failed.length > 0) {
    process.exit(1);
  }
}

runSuite().catch((err) => {
  process.stderr.write(`Fatal test runner error: ${err.stack || err.message}\n`);
  process.exit(1);
});
