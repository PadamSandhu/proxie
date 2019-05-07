# proxie

Proxie is a reverse proxy using Hapi and `@hapi/h2o2`. It matches as much as possible of the start of the requested URL to determine where to proxy the request. All RFC 7230 hop-by-hop headers are removed from requests and responses. Any attempt to inject an authority, for example using scheme-relative URLs, will result in a 400 response. Timeouts connecting to the upstream server result in a 504, and refusals in a 502.

```text
Client Request
      |
      v
+-------------------------------------------------------------------------+
| Hapi + @hapi/h2o2 Server (src/server.js, src/routes.js)                 |
|                                                                         |
|  1. GET /healthz ---------> 200 {"status":"ok"} (no-store)              |
|  2. /{path*} -> uriMapper.js                                            |
|       |-- scheme-relative ("//") or bad prefix --------> 400 Bad Req    |
|       '-- resolveUri() longest prefix match                             |
|  3. headers.js -> strip RFC 7230 hop-by-hop headers                     |
|  4. Timeout Guard (UPSTREAM_TIMEOUT_MS)                                 |
+-------------------+---------------------------------+-------------------+
                    |                                 ^
                    v                                 | response / err
+-----------------------------------+   +---------------------------------+
| Target Upstream Pool              |   | onResponse():                   |
| UPSTREAM_URL / UPSTREAM_ROUTES    |   |  - 2xx..4xx: sanitize headers   |
| (HTTPS check if required)         |   |  - ETIMEDOUT -> 504 JSON        |
+-----------------------------------+   |  - Upstream down -> 502 JSON    |
                                        +---------------------------------+
```

## Prefix routing & configuration

Upstreams can all be directed to one server via the `UPSTREAM_URL` environment variable (defaulting to `http://127.0.0.1:9000`, with `proxie` listening on `PORT=8080`), or to various servers using `UPSTREAM_ROUTES`. This can be a comma-separated list of `/prefix=url`, or a JSON object. `/healthz` is always reserved. Any `user:pass@` in URLs in `UPSTREAM_ROUTES` will cause the server to fail to start.

```bash
npm install
UPSTREAM_ROUTES="/users=http://127.0.0.1:9001,/orders=http://127.0.0.1:9002" npm start
```

It is recommended to set `REQUIRE_HTTPS_UPSTREAM=true` when running in production (`UPSTREAM_TIMEOUT_MS`, `TRUST_PROXY`, and `SHUTDOWN_TIMEOUT_MS` are also configurable in `.env`).

Tests are run via `npm test`.
