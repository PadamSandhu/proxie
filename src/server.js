'use strict';

const Hapi = require('@hapi/hapi');
const H2o2 = require('@hapi/h2o2');
const { createUriMapper, extractRawPathAndSearch } = require('./uriMapper');
const { createRoutes } = require('./routes');

function parseBooleanFlag(value, defaultValue) {
  if (value === undefined || value === null || value === '') {
    return defaultValue;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') {
    return true;
  }
  if (normalized === 'false' || normalized === '0') {
    return false;
  }
  throw new Error(`Invalid boolean configuration value: ${value}`);
}

function parsePositiveInt(value, defaultValue, label) {
  if (value === undefined || value === null || value === '') {
    return defaultValue;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return parsed;
}

function parsePort(value, defaultValue) {
  if (value === undefined || value === null || value === '') {
    return defaultValue;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error('PORT must be an integer between 0 and 65535');
  }
  return parsed;
}

function loadConfig(env) {
  const source = env || process.env;
  return {
    host: (source.HOST && String(source.HOST).trim()) || '127.0.0.1',
    port: parsePort(source.PORT, 8080),
    upstreamUrl: source.UPSTREAM_URL,
    upstreamRoutes: source.UPSTREAM_ROUTES || '',
    upstreamTimeoutMs: parsePositiveInt(
      source.UPSTREAM_TIMEOUT_MS,
      15000,
      'UPSTREAM_TIMEOUT_MS'
    ),
    requireHttps: parseBooleanFlag(source.REQUIRE_HTTPS_UPSTREAM, false),
    trustProxy: parseBooleanFlag(source.TRUST_PROXY, false),
    shutdownTimeoutMs: parsePositiveInt(
      source.SHUTDOWN_TIMEOUT_MS,
      10000,
      'SHUTDOWN_TIMEOUT_MS'
    )
  };
}

async function createServer(options) {
  const settings = options || {};
  const host = (settings.host && String(settings.host).trim()) || '127.0.0.1';
  const port = parsePort(settings.port, 8080);
  const upstreamTimeoutMs = parsePositiveInt(
    settings.upstreamTimeoutMs,
    15000,
    'upstreamTimeoutMs'
  );
  const requireHttps = parseBooleanFlag(settings.requireHttps, false);
  const trustProxy = parseBooleanFlag(settings.trustProxy, false);

  const uriMapper = createUriMapper({
    upstreamUrl: settings.upstreamUrl,
    upstreamRoutes: settings.upstreamRoutes,
    requireHttps
  });

  const server = Hapi.server({
    host,
    port,
    router: {
      stripTrailingSlash: false
    }
  });

  await server.register(H2o2);

  server.ext('onRequest', (request, h) => {
    if (request.raw && request.raw.req && request.raw.req._readableState) {
      request.raw.req._readableState.autoDestroy = false;
    }

    try {
      extractRawPathAndSearch(request);
    } catch (err) {
      return h
        .response({
          statusCode: 400,
          error: 'Bad Request',
          message: 'Invalid request target'
        })
        .type('application/json')
        .code(400)
        .takeover();
    }

    return h.continue;
  });

  server.ext('onPostStop', () => {
    const agents = server.plugins.h2o2 && server.plugins.h2o2._agents;
    if (agents) {
      for (const pool of agents.values()) {
        for (const agent of Object.values(pool)) {
          if (agent && typeof agent.destroy === 'function') {
            agent.destroy();
          }
        }
      }
      agents.clear();
    }
  });

  server.app.uriMapper = uriMapper;
  server.route(
    createRoutes({
      uriMapper,
      upstreamTimeoutMs,
      trustProxy
    })
  );

  return server;
}

module.exports = {
  loadConfig,
  createServer
};
