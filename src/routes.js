'use strict';

const { buildUpstreamHeaders, sanitizeResponseHeaders } = require('./headers');

function isTimeoutError(err) {
  if (!err) {
    return false;
  }
  if (err.output && err.output.statusCode === 504) {
    return true;
  }
  return err.code === 'ETIMEDOUT' || err.code === 'ESOCKETTIMEDOUT';
}

function createRoutes(options) {
  const { uriMapper, upstreamTimeoutMs, trustProxy } = options;

  return [
    {
      method: 'GET',
      path: '/healthz',
      handler: (request, h) =>
        h
          .response({ status: 'ok' })
          .header('cache-control', 'no-store')
          .type('application/json')
          .code(200)
    },
    {
      method: ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      path: '/healthz',
      handler: (request, h) =>
        h
          .response({
            statusCode: 405,
            error: 'Method Not Allowed',
            message: 'Method not allowed'
          })
          .header('allow', 'GET, HEAD')
          .type('application/json')
          .code(405)
    },
    {
      method: '*',
      path: '/{path*}',
      handler: {
        proxy: {
          passThrough: false,
          xforward: false,
          redirects: false,
          timeout: upstreamTimeoutMs,
          mapUri: (request) => ({
            uri: uriMapper.resolveUri(request),
            headers: buildUpstreamHeaders(request, { trustProxy })
          }),
          onResponse: (err, res, request, h) => {
            if (err || !res) {
              const timedOut = isTimeoutError(err);
              const statusCode = timedOut ? 504 : 502;
              return h
                .response({
                  statusCode,
                  error: timedOut ? 'Gateway Timeout' : 'Bad Gateway',
                  message: timedOut
                    ? 'Upstream server timed out'
                    : 'Upstream server unavailable'
                })
                .type('application/json')
                .code(statusCode);
            }

            const cleanHeaders = sanitizeResponseHeaders(res.headers);
            const response = h
              .response(res)
              .code(res.statusCode || 502)
              .passThrough(false);

            for (const [name, value] of Object.entries(cleanHeaders)) {
              if (value !== undefined) {
                response.header(name, value);
              }
            }

            return response;
          }
        }
      }
    }
  ];
}

module.exports = {
  createRoutes
};
