import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Blocklist, DomainSet } from '../../src/dns/blocklist.js';
import { collectDomains, createCollector, finalizeList } from '../../tools/lib/dns-list.mjs';
import { isLocalName } from '../../src/dns/special-names.js';

test('DomainSet matches the domain and its subdomains, not look-alikes', () => {
  const set = new DomainSet(['ads.example.com', 'Tracker.NET.']);
  assert.equal(set.match('ads.example.com'), 'ads.example.com');
  assert.equal(set.match('x.y.ads.example.com'), 'ads.example.com');
  assert.equal(set.match('tracker.net'), 'tracker.net');
  assert.equal(set.match('example.com'), null);
  assert.equal(set.match('notads.example.com'), null);
  assert.equal(set.match('badtracker.net'), null);
});

test('Blocklist: exceptions, never-block and user rules', () => {
  const list = new Blocklist({ blocked: ['example.com', 'gstatic.com'], exceptions: ['cdn.example.com'] });
  assert.equal(list.check('ads.example.com'), 'example.com');
  assert.equal(list.check('cdn.example.com'), null); // list exception
  assert.equal(list.check('connectivitycheck.gstatic.com'), null); // never block
  list.setUserRules({ allow: ['shop.example.com'], block: ['cdn.example.com', 'other.org'] });
  assert.equal(list.check('shop.example.com'), null); // user allow wins
  assert.equal(list.check('cdn.example.com'), 'cdn.example.com'); // user block beats list exception
  assert.equal(list.check('www.other.org'), 'other.org');
});

test('building: only whole-domain filters without options are used', () => {
  const c = createCollector();
  collectDomains([
    '||ads.example.com^',
    '||Tracker.NET^',
    '||thirdparty.com^$third-party',
    '||cdn.com/ads/banner.js',
    '/adbanner.',
    '@@||ok.ads.example.com^',
    '@@||cdn.com^$script',
    'example.com##.ad',
  ].join('\n'), c);
  assert.deepEqual([...c.blocked].sort(), ['ads.example.com', 'tracker.net']);
  assert.deepEqual([...c.exceptions], ['ok.ads.example.com']);
  assert.equal(c.counts.withOptions, 1);
});

test('building: AdGuard DNS filter syntax ($important, exceptions ending in |)', () => {
  const c = createCollector();
  collectDomains(['||doubleclick.net^', '||x.adnet.com^$important', '@@||ok.doubleclick.net^|', '@@|exact.adnet.com^|', '# https://comment'].join('\n'), c);
  assert.deepEqual([...c.blocked].sort(), ['doubleclick.net', 'x.adnet.com']);
  assert.deepEqual([...c.exceptions].sort(), ['exact.adnet.com', 'ok.doubleclick.net']);
});

test('building: redundant subdomains and useless exceptions are dropped', () => {
  const c = createCollector();
  collectDomains('||example.com^\n||ads.example.com^\n||clients3.google.com^\n@@||cdn.example.com^\n@@||unrelated.org^', c);
  const { blocked, exceptions, redundant } = finalizeList(c);
  assert.deepEqual(blocked, ['example.com']);
  assert.equal(redundant, 1);
  assert.deepEqual(exceptions, ['cdn.example.com']);
});

test('local names and private reverse lookups are recognised', () => {
  for (const name of ['printer.local', 'router.lan', 'mypc', 'localhost', '7.1.168.192.in-addr.arpa', '1.0.0.10.in-addr.arpa', '5.0.20.172.in-addr.arpa', '168.192.in-addr.arpa']) {
    assert.equal(isLocalName(name), true, name);
  }
  for (const name of ['example.com', '8.8.8.8.in-addr.arpa', '5.0.40.172.in-addr.arpa', 'google.com']) {
    assert.equal(isLocalName(name), false, name);
  }
  const v6loopback = `${'1.'}${'0.'.repeat(31)}ip6.arpa`;
  assert.equal(isLocalName(v6loopback), true);
});
