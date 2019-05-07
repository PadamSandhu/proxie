'use strict';

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
]);

function sanitizeHeaderValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).replace(/[\r\n]+/g, ' '));
  }
  if (typeof value === 'string') {
    return value.replace(/[\r\n]+/g, ' ');
  }
  return value;
}

function extractConnectionTokens(headers) {
  const tokens = new Set();
  if (!headers || !headers.connection) {
    return tokens;
  }

  const rawValues = Array.isArray(headers.connection)
    ? headers.connection
    : [headers.connection];

  for (const entry of rawValues) {
    if (typeof entry !== 'string') {
      continue;
    }
    const parts = entry.split(',');
    for (const part of parts) {
      const normalized = part.trim().toLowerCase();
      if (normalized) {
        tokens.add(normalized);
      }
    }
  }

  return tokens;
}

function buildUpstreamHeaders(request, options) {
  const settings = options || {};
  const trustProxy = Boolean(settings.trustProxy);
  const incoming = (request && request.headers) || {};
  const connectionScoped = extractConnectionTokens(incoming);
  const forwarded = {};

  for (const [name, rawValue] of Object.entries(incoming)) {
    if (rawValue === undefined) {
      continue;
    }

    const lower = name.toLowerCase();
    if (
      HOP_BY_HOP_HEADERS.has(lower) ||
      connectionScoped.has(lower) ||
      lower === 'host' ||
      lower === 'content-length' ||
      lower === 'x-forwarded-for' ||
      lower === 'x-forwarded-proto' ||
      lower === 'x-forwarded-host' ||
      lower === 'x-forwarded-port'
    ) {
      continue;
    }

    forwarded[lower] = sanitizeHeaderValue(rawValue);
  }

  const remoteAddress =
    request && request.info && request.info.remoteAddress
      ? sanitizeHeaderValue(String(request.info.remoteAddress)).trim()
      : '';
  const priorForwardedFor =
    typeof incoming['x-forwarded-for'] === 'string'
      ? sanitizeHeaderValue(incoming['x-forwarded-for']).trim()
      : '';

  if (trustProxy && priorForwardedFor && remoteAddress) {
    forwarded['x-forwarded-for'] = `${priorForwardedFor}, ${remoteAddress}`;
  } else if (remoteAddress) {
    forwarded['x-forwarded-for'] = remoteAddress;
  } else if (trustProxy && priorForwardedFor) {
    forwarded['x-forwarded-for'] = priorForwardedFor;
  }

  const serverProto =
    (request &&
      request.server &&
      request.server.info &&
      request.server.info.protocol) ||
    'http';
  const priorProto =
    typeof incoming['x-forwarded-proto'] === 'string'
      ? sanitizeHeaderValue(incoming['x-forwarded-proto']).trim().toLowerCase()
      : '';

  forwarded['x-forwarded-proto'] =
    trustProxy && (priorProto === 'http' || priorProto === 'https')
      ? priorProto
      : serverProto;

  const localHost = sanitizeHeaderValue(
    (request && request.info && request.info.host) || incoming.host || ''
  ).trim();
  const priorHost =
    typeof incoming['x-forwarded-host'] === 'string'
      ? sanitizeHeaderValue(incoming['x-forwarded-host']).trim()
      : '';

  if (trustProxy && priorHost) {
    forwarded['x-forwarded-host'] = priorHost;
  } else if (localHost) {
    forwarded['x-forwarded-host'] = localHost;
  }

  return forwarded;
}

function sanitizeResponseHeaders(rawHeaders) {
  const incoming = rawHeaders || {};
  const connectionScoped = extractConnectionTokens(incoming);
  const sanitized = {};

  for (const [name, rawValue] of Object.entries(incoming)) {
    if (rawValue === undefined) {
      continue;
    }

    const lower = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || connectionScoped.has(lower)) {
      continue;
    }

    sanitized[lower] = sanitizeHeaderValue(rawValue);
  }

  return sanitized;
}

module.exports = {
  HOP_BY_HOP_HEADERS,
  extractConnectionTokens,
  buildUpstreamHeaders,
  sanitizeResponseHeaders
};
