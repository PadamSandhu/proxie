# proxie

Hapi reverse proxy forwarding to one or more destinations depending on URL prefix. Removes hop-by-hop headers as specified in RFC 7230, and checks various aspects of the destination URL. Requests with scheme-relative or double-slash URLs result in a 400 response. Error conditions at the destination result in appropriate 502 or 504 responses.

## Quick Start

```bash
npm install
npm test
UPSTREAM_URL=http://127.0.0.1:9000 npm start
```

## Scripts

| Script | Command |
| --- | --- |
| `npm start` | `node index.js` |
| `npm run start:dev` | `nodemon index.js` |
| `npm test` | `node test/proxy.test.js` |

## Environment

```ini
HOST=127.0.0.1
PORT=8080
UPSTREAM_URL=http://127.0.0.1:9000
UPSTREAM_ROUTES=
UPSTREAM_TIMEOUT_MS=15000
REQUIRE_HTTPS_UPSTREAM=false
TRUST_PROXY=false
SHUTDOWN_TIMEOUT_MS=10000
```

## License

MIT
