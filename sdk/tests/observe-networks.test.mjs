import assert from 'node:assert/strict';
import test from 'node:test';
import { createNetworks } from '../observe-networks.mjs';
import { classify, feeds } from '../observe-signals.mjs';

const url = 'https://example.com/feed';

async function load(t, body, { format, service = 'Svc', headers, now = () => 0 } = {}) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (target, options) => {
    calls.push([String(target), options.body, options.headers]);
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { headers });
  });
  const networks = createNetworks({ [service]: { url, format } }, now);
  t.after(() => networks.close());
  await networks.refresh();
  return { check: ip => networks.check(service, ip), state: () => networks.status()[service].state, calls };
}

const jafar = prefixes => ({ creationTime: '2026-12-01T00:00:00Z', prefixes });

test('JAFAR compiles both address families, ignores ambiguous entries and keeps the legacy shape', async t => {
  const { check, state, calls } = await load(t, jafar([
    { ipv4Prefix: '192.0.2.0/24' }, { ipv6Prefix: '2001:db8:1::/48', notes: 'ignored' },
    { ipv4Prefix: '198.51.100.0/24', ipv6Prefix: '2001:db8:2::/48' }, { notes: 'neither' }, { synctoken: 'x' }
  ]));
  assert.equal(state(), 'ready');
  assert.deepEqual(['192.0.2.9', '::ffff:192.0.2.9', '2001:db8:1:ffff::1', '2001:db8:2::1', '198.51.100.1', 'fe80::1%eth0', 'nope']
    .map(check), ['matched', 'matched', 'matched', 'mismatch', 'mismatch', 'no_address', 'no_address']);
  for (let i = 0; i < 4; i++) check('192.0.2.9');
  assert.deepEqual(calls, [[url, undefined, undefined]]);
});

test('invalid masks, host bits, special IPv6 space and bounds reject the whole list', async t => {
  for (const prefix of [{ ipv4Prefix: '10.0.0.0/8' }, { ipv4Prefix: '192.0.2.1/24' }, { ipv6Prefix: '2001:db8::/16' },
    { ipv6Prefix: '2001:db8::1/64' }, { ipv6Prefix: '::ffff:192.0.2.0/120' }, { ipv6Prefix: '2001:db8::/129' },
    { ipv6Prefix: '192.0.2.0/24' }, { ipv4Prefix: '2001:db8::/48' }, { ipv4Prefix: '192.0.2.0/24', services: [] },
    { ipv4Prefix: '192.0.2.0/24', services: 'Svc' }]) {
    const { state, check } = await load(t, jafar([{ ipv4Prefix: '198.51.100.0/24' }, prefix]));
    assert.equal(state(), 'unavailable', JSON.stringify(prefix));
    assert.equal(check('198.51.100.1'), 'unavailable');
    t.mock.restoreAll();
  }
  const many = Array.from({ length: 2049 }, (_, i) => ({ ipv6Prefix: `2001:db8:${i.toString(16)}::/48` }));
  assert.equal((await load(t, jafar(many))).state(), 'unavailable');
  t.mock.restoreAll();
  assert.equal((await load(t, jafar(many.slice(0, 2048)))).state(), 'ready');
  t.mock.restoreAll();
  const padded = { ...jafar([{ ipv4Prefix: '192.0.2.0/24' }]), notes: 'x'.repeat(128 * 1024) };
  assert.equal((await load(t, padded)).state(), 'unavailable');
});

test('JAFAR labels narrow scope but cannot assert exclusivity, even for one named service', async t => {
  const { check } = await load(t, jafar([
    { ipv4Prefix: '192.0.2.0/24', services: ['Svc'] },
    { ipv4Prefix: '192.0.2.16/28', services: ['Other'] },
    { ipv4Prefix: '198.51.100.0/24', services: ['svc'] },
    { ipv6Prefix: '2001:db8::/48', services: ['Svc', 'Other'] },
    { ipv6Prefix: '2001:db8:5::/48' }, { ipv6Prefix: '2001:db8:5::/48', services: ['Other'] }
  ]));
  assert.deepEqual(['192.0.2.1', '192.0.2.17', '198.51.100.1', '2001:db8::1', '2001:db8:5::1', '203.0.113.1'].map(check),
    ['shared', 'mismatch', 'mismatch', 'shared', 'shared', 'mismatch']);
  t.mock.restoreAll();
  const labelled = { ipv4Prefix: '192.0.2.0/24', services: ['ChatGPT-User'] };
  const legacy = { ipv4Prefix: '192.0.2.0/24' };
  for (const prefixes of [[labelled, legacy], [legacy, labelled]]) {
    const merged = await load(t, jafar([...prefixes, { ipv4Prefix: '198.51.100.0/24' }]), { service: 'ChatGPT-User' });
    assert.deepEqual(['192.0.2.1', '198.51.100.1'].map(merged.check), ['shared', 'matched'], JSON.stringify(prefixes));
    t.mock.restoreAll();
  }
});

test('JAFAR rejects invalid creation times while accepting legacy UTC without a suffix', async t => {
  for (const [creationTime, expected] of [['not a date', 'unavailable'], ['2026-12-01T00:00:00', 'ready']]) {
    const { state } = await load(t, { creationTime, prefixes: [{ ipv4Prefix: '192.0.2.0/24' }] });
    assert.equal(state(), expected);
    t.mock.restoreAll();
  }
});

const sail = (services, sets, root = 'expires_after = 3600') => `# subset of SAIL -00
schema = "draft-kelley-webbotauth-sail-00"
modified = 2026-12-01T00:00:00Z
${root}
${sets}
${services}`;

const agentSets = `[[prefix_sets]]
name = "Agent-Only"
exclusive = true
ipv4_prefixes = ["192.0.2.0/24", "198.51.100.7"]
ipv6_prefixes = ["2001:db8:a::/48",]
[[prefix_sets]]
name = "both"
exclusive = true
ipv4_prefixes = ["203.0.113.0/26"]
[[prefix_sets]]
name = "agent-pool"
ipv4_prefixes = ["203.0.113.64/26", "198.51.100.8/32"]
[[prefix_sets]]
name = "fetch-only"
exclusive = true
ipv4_prefixes = ["192.0.2.128/25", "198.51.100.8/32"]
[[prefix_sets]]
name = "fetch-pool"
ipv4_prefixes = ["203.0.113.128/26"]
[[prefix_sets]]
name = "unused"
exclusive = true
ipv6_prefixes = ["2001:db8:f::/48"]`;

const agentServices = exhaustive => `[[services]]
name = "claude-agent"
${exhaustive === undefined ? '' : `exhaustive = ${exhaustive}`}
prefix_sets = ["agent-only", "BOTH", "agent-pool"]
[[services]]
name = "Claude-User"
prefix_sets = ["both", "fetch-only", "fetch-pool"]`;

test('multi-service SAIL resolves each service to its own sets, shared use and exclusivity', async t => {
  const addresses = ['192.0.2.1', '198.51.100.7', '2001:db8:a::1', '203.0.113.1', '203.0.113.65', '198.51.100.8',
    '192.0.2.129', '203.0.113.129', '2001:db8:f::1', '2001:db8:e::1'];
  for (const [exhaustive, outside] of [[true, 'mismatch'], [false, 'unlisted'], [undefined, 'unlisted']]) {
    const { check, state } = await load(t, sail(agentServices(exhaustive), agentSets),
      { format: 'sail', service: 'Claude-Agent' });
    assert.equal(state(), 'ready');
    assert.deepEqual(addresses.map(check), ['matched', 'matched', 'matched', 'shared', 'shared', 'shared',
      'mismatch', outside, 'mismatch', outside], String(exhaustive));
    t.mock.restoreAll();
  }
});

test('SAIL documents outside the supported subset are unavailable rather than guessed', async t => {
  const services = agentServices(true);
  for (const document of [
    sail(services.replace('"Claude-User"', '"CLAUDE-AGENT"'), agentSets),
    sail(services, agentSets.replace('"both"', '"agent-only"')),
    sail(services.replace('"agent-pool"]', '"agent-pool", "missing"]'), agentSets),
    sail(services.replace('claude-agent', 'claude-agent-v2'), agentSets),
    sail(services, agentSets, 'expires_after = 3600\nexpires = 2026-12-02T00:00:00Z'),
    sail(services, agentSets, ''),
    sail(services, agentSets).replace('-sail-00', '-sail-01'),
    sail(services, agentSets).replace('exclusive = true', 'exclusive = "yes"'),
    sail(services, agentSets) + '\nipv4_prefixes = ["192.0.2.0/24"]',
    sail(services, agentSets).replace('exclusive = true', 'exclusive = true\nexhaustive = false'),
    sail(services, agentSets).replace('name = "both"', 'name = "bo th"'),
    sail(services, agentSets).replace('name = "both"', 'name = "both\\u0041"'),
    sail(services, agentSets) + '\n[metadata]\nnote = "x"',
    sail(services, agentSets).replace('"203.0.113.0/26"', '"203.0.113.1/26"'),
    sail(services, agentSets).replace('"2001:db8:f::/48"', '"203.0.113.192/26"'),
    sail(services, agentSets).replace('modified = 2026-12-01T00:00:00Z', 'modified = yesterday')
  ]) {
    const { state } = await load(t, document, { format: 'sail', service: 'Claude-Agent' });
    assert.equal(state(), 'unavailable', document);
    t.mock.restoreAll();
  }
});

test('expiry uses the earliest of the document, Age and the local hour, measured from receipt', async t => {
  let time;
  const now = () => time;
  const services = agentServices(true);
  for (const [root, headers, life] of [
    ['expires_after = 60', undefined, 60_000],
    ['expires_after = 2592000000', undefined, 3600_000],
    ['expires_after = 3600', { age: '3000' }, 600_000],
    ['expires_after = 3600', { 'cache-control': 'max-age=120', age: '100' }, 20_000],
    ['expires_after = 3600', { 'cache-control': 'no-store' }, 0],
    ['expires = 2026-12-16T00:05:00Z', undefined, 300_000],
    ['expires = 2026-12-15T00:00:00Z', undefined, 0]
  ]) {
    time = Date.parse('2026-12-16T00:00:00Z');
    const { check, state } = await load(t, sail(services, agentSets, root), { format: 'sail', service: 'Claude-Agent', headers, now });
    if (life) {
      time += life - 1;
      assert.equal(check('192.0.2.1'), 'matched', root);
      time += 1;
    }
    assert.equal(state(), 'stale', root);
    assert.equal(check('192.0.2.1'), 'stale', root);
    t.mock.restoreAll();
  }
});

test('classification never upgrades shared or incomplete evidence and keeps the built-in shared downgrade', () => {
  const visit = (ua, result) => classify(undefined, { 'user-agent': ua }, () => result);
  const exclusive = visit('Claude-Agent/1.0', 'matched');
  assert.deepEqual([exclusive.confidence, exclusive.reason, exclusive.provider], ['verified', 'provider_network', 'Anthropic']);
  const shared = visit('Claude-Agent/1.0', 'shared');
  assert.deepEqual([shared.confidence, shared.reason, shared.provider, shared.actor, shared.feed],
    ['declared', 'shared_network', undefined, 'agent', 'Claude-Agent']);
  const unlisted = visit('Claude-Agent/1.0', 'unlisted');
  assert.deepEqual([unlisted.confidence, unlisted.reason, unlisted.provider, unlisted.evidence],
    ['declared', 'name_only', undefined, 'header']);
  const builtIn = visit('Claude-User/1.0', 'matched');
  assert.deepEqual([builtIn.confidence, builtIn.reason, feeds['Claude-User'].shared], ['declared', 'shared_network', true]);
  assert.equal(visit('Claude-Agent/1.0', 'mismatch').reason, 'network_mismatch');
});
