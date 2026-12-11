// Plain http is sent on to https, except where that would break something.
const { test } = require('node:test');
const assert = require('node:assert');
const r = require('../lib/httpsRedirect');

test('the route answers plain http with a redirect that keeps method, host and path', () => {
  const route = r.route();
  assert.strictEqual(route['@id'], 'https-redirect');
  assert.strictEqual(route.terminal, true);
  assert.strictEqual(route.match.length, 1, 'one matcher set: every condition must hold');
  assert.strictEqual(route.match[0].protocol, 'http');
  assert.deepStrictEqual(route.handle, [{
    handler: 'static_response', status_code: 308,
    headers: { Location: ['https://{http.request.host}{http.request.uri}'] }
  }]);
});

test('it leaves alone what would break: inside peers, a proxy that ended TLS, ACME, a panel reached by address', () => {
  const not = r.route().match[0].not;
  const inside = not.find(m => m.remote_ip).remote_ip.ranges;
  for (const range of ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '::1/128']) {
    assert.ok(inside.includes(range), `${range} is inside`);
  }
  assert.deepStrictEqual(not.find(m => m.header).header, { 'X-Forwarded-Proto': ['https'] });
  assert.deepStrictEqual(not.find(m => m.path).path, ['/.well-known/acme-challenge/*']);
  const host = new RegExp(not.find(m => m.header_regexp).header_regexp.Host.pattern);
  for (const address of ['203.0.113.10', '203.0.113.10:80', 'localhost', 'localhost:8080', '[2001:db8::1]', '[2001:db8::1]:80']) {
    assert.ok(host.test(address), `${address} is an address, not a name`);
  }
  for (const name of ['panel.example.com', 'panel.example.com:80', '203.example.com', 'localhost.example.com', 'a.b']) {
    assert.ok(!host.test(name), `${name} is a name`);
  }
});

test('the route exists only on an installation with a domain, and can be switched off', () => {
  assert.strictEqual(r.wanted({ panelDomain: 'panel.example.com' }), true);
  assert.strictEqual(r.wanted({ panelDomain: 'panel.example.com', setting: '' }), true);
  assert.strictEqual(r.wanted({ panelDomain: '', setting: '' }), false, 'reached by address: there is no certificate to be sent to');
  assert.strictEqual(r.wanted({ panelDomain: null }), false);
  assert.strictEqual(r.wanted({ panelDomain: 'panel.example.com', setting: 'off' }), false);
  assert.strictEqual(r.wanted({ panelDomain: 'panel.example.com', setting: ' OFF ' }), false);
});

test('the plan keeps the route first in the list', () => {
  const agent = { '@id': 'agent-a.example.com', match: [{ host: ['a.example.com'] }] };
  assert.strictEqual(r.plan([agent], true), 'insert');
  assert.strictEqual(r.plan([], true), 'insert');
  assert.strictEqual(r.plan(null, true), 'insert');
  assert.strictEqual(r.plan([r.route(), agent], true), 'none');
  assert.strictEqual(r.plan([agent, r.route()], true), 'move', 'a guest deployed since went in ahead of it');
  const sorted = o => Array.isArray(o) ? o.map(sorted) : o && typeof o === 'object'
    ? Object.fromEntries(Object.keys(o).sort().reverse().map(k => [k, sorted(o[k])])) : o;
  assert.strictEqual(r.plan([sorted(r.route()), agent], true), 'none', 'Caddy returns the keys in another order');
  assert.strictEqual(r.plan([{ ...r.route(), terminal: false }, agent], true), 'move', 'an older shape of the route is replaced');
  assert.strictEqual(r.plan([agent, r.route()], false), 'remove');
  assert.strictEqual(r.plan([agent], false), 'none');
});

test('the route survives a round trip through JSON as Caddy stores it', () => {
  assert.deepStrictEqual(JSON.parse(JSON.stringify(r.route())), r.route());
});
