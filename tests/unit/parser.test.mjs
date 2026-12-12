import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeDomain, parseDomainList, parseFilter } from '../../tools/lib/abp-parser.mjs';

test('comments, headers and blank lines are ignored', () => {
  for (const line of ['! Title: EasyList', '[Adblock Plus 2.0]', '', '   ']) {
    assert.equal(parseFilter(line).kind, 'comment');
  }
});

test('generic element hiding filter', () => {
  assert.deepEqual(parseFilter('##.ad-banner'), {
    kind: 'cosmetic', exception: false, selector: '.ad-banner', includeDomains: [], excludeDomains: [],
  });
});

test('site-specific hiding filter with an excluded subdomain', () => {
  const f = parseFilter('news.com,~blog.news.com##div[id^="ad-"]');
  assert.equal(f.kind, 'cosmetic');
  assert.equal(f.selector, 'div[id^="ad-"]');
  assert.deepEqual(f.includeDomains, ['news.com']);
  assert.deepEqual(f.excludeDomains, ['blog.news.com']);
});

test('element hiding exception', () => {
  const f = parseFilter('example.com#@#.ad-banner');
  assert.equal(f.exception, true);
  assert.deepEqual(f.includeDomains, ['example.com']);
});

test('extended / scriptlet cosmetic syntax is reported as unsupported', () => {
  assert.equal(parseFilter('example.com#?#div:-abp-has(.ad)').kind, 'unsupported');
  assert.equal(parseFilter('example.com#$#abort-on-property-read foo').kind, 'unsupported');
  assert.equal(parseFilter('example.com##+js(set-constant, foo, 1)').kind, 'unsupported');
});

test('wildcard domains are dropped, other domains kept', () => {
  const f = parseFilter('amazon.*,amazon.com##.sponsored');
  assert.deepEqual(f.includeDomains, ['amazon.com']);
  assert.equal(parseFilter('amazon.*##.sponsored').kind, 'unsupported');
});

test('network filter with options', () => {
  const f = parseFilter('||ads.example.com^$third-party,script,domain=a.com|~b.a.com');
  assert.equal(f.kind, 'network');
  assert.equal(f.exception, false);
  assert.equal(f.pattern, '||ads.example.com^');
  assert.deepEqual(f.options.map((o) => o.name), ['third-party', 'script', 'domain']);
  assert.equal(f.options[2].value, 'a.com|~b.a.com');
});

test('exception filter and negated option', () => {
  const f = parseFilter('@@||example.com/ads.js$~third-party');
  assert.equal(f.exception, true);
  assert.equal(f.pattern, '||example.com/ads.js');
  assert.deepEqual(f.options, [{ name: 'third-party', negated: true, value: null }]);
});

test('regular expression filters are recognised, including a "$" inside the regex', () => {
  const f = parseFilter('/banner\\d+$/$image');
  assert.equal(f.isRegex, true);
  assert.equal(f.pattern, '/banner\\d+$/');
  assert.deepEqual(f.options.map((o) => o.name), ['image']);
});

test('a path pattern starting with "/" is not a regex', () => {
  assert.equal(parseFilter('/ads/banner.').isRegex, false);
});

test('domain normalisation: lower case, punycode, rejects wildcards', () => {
  assert.equal(normalizeDomain('Example.COM'), 'example.com');
  assert.equal(normalizeDomain('bücher.de'), 'xn--bcher-kva.de');
  assert.equal(normalizeDomain('google.*'), null);
  assert.deepEqual(parseDomainList('a.com|~[::1]', '|').problem, 'unusable ~excluded domain');
});
