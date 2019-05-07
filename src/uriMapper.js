'use strict';

const { URL } = require('url');
const Boom = require('@hapi/boom');

function validateUpstreamUrl(rawUrl, options) {
  const settings = options || {};
  const requireHttps = Boolean(settings.requireHttps);

  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new TypeError('Upstream URL must be a non-empty string');
  }

  const trimmed = rawUrl.trim();
  if (trimmed.indexOf('//') === 0) {
    throw new Error('Upstream URL must include an explicit http or https scheme');
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    throw new Error(`Invalid upstream URL: ${trimmed}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported upstream protocol: ${parsed.protocol}`);
  }

  if (requireHttps && parsed.protocol !== 'https:') {
    throw new Error('Insecure HTTP upstream URL rejected when HTTPS is required');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Upstream URL must not contain embedded credentials');
  }

  if (parsed.search || parsed.hash) {
    throw new Error('Upstream base URL must not contain query parameters or fragments');
  }

  const basePath =
    parsed.pathname === '/' ? '/' : parsed.pathname.replace(/\/+$/, '');

  return Object.freeze({
    origin: parsed.origin,
    protocol: parsed.protocol,
    host: parsed.host,
    basePath,
    href: parsed.origin + (basePath === '/' ? '' : basePath)
  });
}

function normalizeRoutePrefix(rawPrefix) {
  if (typeof rawPrefix !== 'string' || rawPrefix.trim().length === 0) {
    throw new Error('Route prefix must be a non-empty string');
  }

  const trimmed = rawPrefix.trim();
  if (
    trimmed[0] !== '/' ||
    trimmed[1] === '/' ||
    trimmed.indexOf('\\') !== -1 ||
    trimmed.indexOf('?') !== -1 ||
    trimmed.indexOf('#') !== -1 ||
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new Error(`Invalid route prefix: ${trimmed}`);
  }

  const normalized =
    trimmed === '/' ? '/' : trimmed.replace(/\/+$/, '');

  if (normalized === '/healthz') {
    throw new Error('Route prefix /healthz is reserved');
  }

  return normalized;
}

function parseRawRouteEntries(input) {
  if (input === undefined || input === null || input === '') {
    return [];
  }

  if (typeof input === 'object' && !Array.isArray(input)) {
    return Object.entries(input);
  }

  if (typeof input !== 'string') {
    throw new TypeError('Upstream route table must be an object or string');
  }

  const trimmed = input.trim();
  if (!trimmed) {
    return [];
  }

  if (trimmed[0] === '{') {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error('Invalid JSON in UPSTREAM_ROUTES');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('UPSTREAM_ROUTES JSON must represent an object map');
    }
    return Object.entries(parsed);
  }

  return trimmed.split(',').map((segment) => {
    const pair = segment.trim();
    const eqIndex = pair.indexOf('=');
    if (eqIndex <= 0 || eqIndex === pair.length - 1) {
      throw new Error(`Invalid UPSTREAM_ROUTES entry: ${pair}`);
    }
    return [pair.slice(0, eqIndex).trim(), pair.slice(eqIndex + 1).trim()];
  });
}

function parseRouteTable(input, options) {
  const entries = parseRawRouteEntries(input);
  const seen = new Set();
  const table = [];

  for (const [rawPrefix, rawTarget] of entries) {
    const prefix = normalizeRoutePrefix(rawPrefix);
    if (seen.has(prefix)) {
      throw new Error(`Duplicate route prefix: ${prefix}`);
    }
    seen.add(prefix);

    const target = validateUpstreamUrl(rawTarget, options);
    table.push(Object.freeze({ prefix, target }));
  }

  table.sort((a, b) => b.prefix.length - a.prefix.length);
  return Object.freeze(table);
}

function isUnsafeRequestPath(rawPath) {
  return (
    typeof rawPath !== 'string' ||
    rawPath.length === 0 ||
    rawPath[0] !== '/' ||
    rawPath[1] === '/' ||
    rawPath[1] === '\\' ||
    rawPath.indexOf('\\') !== -1 ||
    /[\x00-\x1f\x7f]/.test(rawPath) ||
    /%00/i.test(rawPath)
  );
}

function extractRawPathAndSearch(request) {
  let rawUrl = '';
  if (request && request.raw && request.raw.req && typeof request.raw.req.url === 'string') {
    rawUrl = request.raw.req.url;
  } else if (request && typeof request.path === 'string') {
    const fallbackSearch =
      request.url && typeof request.url.search === 'string'
        ? request.url.search
        : '';
    rawUrl = request.path + fallbackSearch;
  }

  const hashIndex = rawUrl.indexOf('#');
  const withoutHash = hashIndex === -1 ? rawUrl : rawUrl.slice(0, hashIndex);
  const queryIndex = withoutHash.indexOf('?');
  const rawPath = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
  const rawSearch = queryIndex === -1 ? '' : withoutHash.slice(queryIndex);

  if (isUnsafeRequestPath(rawPath)) {
    throw Boom.badRequest('Invalid request target');
  }

  return { rawPath, rawSearch };
}

function joinUpstreamPath(basePath, subPath) {
  const cleanBase = basePath === '/' ? '' : basePath.replace(/\/+$/, '');
  if (!subPath) {
    return cleanBase || '/';
  }
  const cleanSub = subPath.replace(/^[/\\]+/, '');
  return `${cleanBase}/${cleanSub}`;
}

function createUriMapper(config) {
  const settings = config || {};
  const policy = { requireHttps: Boolean(settings.requireHttps) };
  const defaultTarget = validateUpstreamUrl(settings.upstreamUrl, policy);
  const routeTable = parseRouteTable(settings.upstreamRoutes, policy);

  function resolveUri(request) {
    const { rawPath, rawSearch } = extractRawPathAndSearch(request);

    let target = defaultTarget;
    let subPath = rawPath;

    for (const entry of routeTable) {
      if (entry.prefix === '/') {
        target = entry.target;
        subPath = rawPath;
        break;
      }
      if (rawPath === entry.prefix || rawPath.indexOf(`${entry.prefix}/`) === 0) {
        target = entry.target;
        subPath = rawPath.slice(entry.prefix.length);
        break;
      }
    }

    if (subPath.indexOf('//') === 0 || subPath.indexOf('/\\') === 0) {
      throw Boom.badRequest('Invalid request target');
    }

    const joinedPath = joinUpstreamPath(target.basePath, subPath);
    const resolved = new URL(`${target.origin}${joinedPath}${rawSearch}`);

    if (
      resolved.origin !== target.origin ||
      resolved.protocol !== target.protocol ||
      resolved.username ||
      resolved.password
    ) {
      throw Boom.badRequest('Upstream origin mismatch');
    }

    return resolved.href;
  }

  return Object.freeze({
    defaultTarget,
    routeTable,
    resolveUri
  });
}

module.exports = {
  validateUpstreamUrl,
  parseRouteTable,
  isUnsafeRequestPath,
  extractRawPathAndSearch,
  createUriMapper
};
