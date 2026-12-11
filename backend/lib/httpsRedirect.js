// Plain http is sent on to https.
//
// srv0 listens on :80 and :443 with one list of routes, and a Caddy server
// that listens on the http port itself gets no automatic redirects: every
// route answered over plain http as well. A guest behind Cloudflare's proxy
// can be covered there ("Always Use HTTPS"), but a hostname that points
// straight at the server (a wildcard guest's sites, a project domain) was
// served in clear to anyone who left out the s, keys in an MCP call included
// (found 2026-12-11).
//
// One route, first in the list, answers such a request with a redirect. What
// it must leave alone decides its matcher:
//
//   - a panel with no domain yet is reached by IP address over http, and has
//     no certificate to be sent to. The route exists only while the panel has
//     a domain, and never matches a host that is an address or localhost.
//   - cloudflared, NetBird's proxy and guests on the Docker network reach
//     Caddy over http from private addresses, with TLS ended before them.
//   - a proxy in front that ended TLS says so in X-Forwarded-Proto. Sending
//     its requests back to https would loop.
//   - an ACME HTTP-01 challenge is asked for over http.
//
// The redirect keeps method and body (308), as Caddy's own redirects do.

const { isDeepStrictEqual } = require('node:util');

const ID = 'https-redirect';

// Loopback, the private ranges Docker and LANs use, and CGNAT, where NetBird's
// mesh lives.
const INSIDE = ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '::1/128', 'fc00::/7', 'fe80::/10'];

// A host that is an IPv4 address, a bracketed IPv6 address or localhost, with
// or without a port.
const ADDRESS_HOST = '^(\\d{1,3}(\\.\\d{1,3}){3}|\\[[0-9a-fA-F:.]+\\]|localhost)(:\\d+)?$';

function route() {
  return {
    '@id': ID,
    match: [{
      protocol: 'http',
      not: [
        { remote_ip: { ranges: INSIDE } },
        { header: { 'X-Forwarded-Proto': ['https'] } },
        { path: ['/.well-known/acme-challenge/*'] },
        { header_regexp: { Host: { pattern: ADDRESS_HOST } } }
      ]
    }],
    handle: [{
      handler: 'static_response',
      status_code: 308,
      headers: { Location: ['https://{http.request.host}{http.request.uri}'] }
    }],
    terminal: true
  };
}

// Should the route exist? Only on an installation that has a domain, and not
// when the operator switched it off (setting https_redirect = off).
function wanted({ panelDomain, setting }) {
  return !!String(panelDomain || '').trim() && String(setting || '').trim().toLowerCase() !== 'off';
}

// What to do given Caddy's route list: nothing, remove the route, or put it
// first. Agent routes are inserted at the front, so the route drifts down the
// list and is moved back; 'move' is remove, then insert.
function plan(routes, want) {
  const at = (routes || []).findIndex(r => r && r['@id'] === ID);
  if (!want) return at === -1 ? 'none' : 'remove';
  // Caddy hands its config back with the keys in its own order.
  if (at === 0 && isDeepStrictEqual(routes[0], route())) return 'none';
  return at === -1 ? 'insert' : 'move';
}

module.exports = { ID, INSIDE, ADDRESS_HOST, route, wanted, plan };
