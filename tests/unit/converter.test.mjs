import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFilter } from '../../tools/lib/abp-parser.mjs';
import { assignIds, convertNetworkFilter, mergeRules, PRIORITY } from '../../tools/lib/to-dnr.mjs';
import { CosmeticCollector, isPlainCssSelector, toCss } from '../../tools/lib/cosmetic-collector.mjs';

const convert = (line) => convertNetworkFilter(parseFilter(line));

test('||domain^ becomes requestDomains (so it can be merged later)', () => {
  const { rules } = convert('||ads.example.com^$third-party');
  assert.deepEqual(rules, [{
    priority: PRIORITY.block,
    action: { type: 'block' },
    condition: { requestDomains: ['ads.example.com'], domainType: 'thirdParty' },
  }]);
});

test('path patterns stay as urlFilter, lower-cased', () => {
  const { rules } = convert('/Ads/Banner.$image');
  assert.equal(rules[0].condition.urlFilter, '/ads/banner.');
  assert.deepEqual(rules[0].condition.resourceTypes, ['image']);
});

test('$match-case keeps the case and marks the rule case-sensitive', () => {
  const { rules } = convert('/Ads/Banner.$match-case');
  assert.equal(rules[0].condition.urlFilter, '/Ads/Banner.');
  assert.equal(rules[0].condition.isUrlFilterCaseSensitive, true);
});

test('$domain maps to initiatorDomains / excludedInitiatorDomains', () => {
  const { rules } = convert('/sponsor.js$script,domain=news.com|~video.news.com');
  assert.deepEqual(rules[0].condition.initiatorDomains, ['news.com']);
  assert.deepEqual(rules[0].condition.excludedInitiatorDomains, ['video.news.com']);
});

test('negated types become excludedResourceTypes', () => {
  const { rules } = convert('/adframe.$~script,~stylesheet');
  assert.deepEqual(rules[0].condition.excludedResourceTypes, ['script', 'stylesheet']);
  assert.equal(rules[0].condition.resourceTypes, undefined);
});

test('exceptions become allow rules with a higher priority than blocks', () => {
  const { rules } = convert('@@||example.com/ads.js');
  assert.equal(rules[0].action.type, 'allow');
  assert.ok(rules[0].priority > PRIORITY.block);
});

test('@@...$document allows a whole page (allowAllRequests)', () => {
  const { rules } = convert('@@||example.com^$document');
  assert.equal(rules.length, 1);
  assert.equal(rules[0].action.type, 'allowAllRequests');
  assert.deepEqual(rules[0].condition.resourceTypes, ['main_frame', 'sub_frame']);
});

test('$important outranks exceptions', () => {
  const { rules } = convert('||tracker.example^$important');
  assert.ok(rules[0].priority > PRIORITY.exception);
});

test('$generichide produces an element-hiding exception, not a network rule', () => {
  const result = convert('@@||bing.com/search?$generichide');
  assert.deepEqual(result.rules, []);
  assert.deepEqual(result.cosmeticExceptions, [{ type: 'generichide', domains: ['bing.com'] }]);
});

test('unsupported filters are skipped with a reason', () => {
  assert.match(convert('||popads.example^$popup').skip, /pop-up/);
  assert.match(convert('/banner\\d+/').skip, /regular-expression/);
  assert.match(convert('||example.com^$csp=script-src none').skip, /\$csp/);
  assert.match(convert('$third-party').skip, /every request/);
});

test('mergeRules packs same-condition domains into one rule', () => {
  const rules = ['||a.com^', '||b.com^', '||c.com^$third-party', '||d.com^$third-party', '/ad.js']
    .flatMap((line) => convert(line).rules);
  const merged = mergeRules(rules);
  assert.equal(merged.length, 3);
  assert.deepEqual(merged[0].condition.requestDomains, ['a.com', 'b.com']);
  assert.deepEqual(merged[1].condition.requestDomains, ['c.com', 'd.com']);
  assert.deepEqual(assignIds(merged).map((r) => r.id), [1, 2, 3]);
});

test('cosmetic collector: static generic vs per-site', () => {
  const c = new CosmeticCollector();
  for (const line of ['##.ad', '##.banner', 'news.com##.promo', 'shop.com#@#.banner', '##.x:has-text(Ad)']) {
    c.addFilter(parseFilter(line));
  }
  const { genericCss, specific, stats } = c.build();
  assert.match(genericCss, /^\.ad \{ display: none !important; \}$/);
  assert.equal(stats.genericStatic, 1);
  // .banner is un-hidden on shop.com, so it must be injected per page instead of statically.
  assert.equal(stats.genericDynamic, 1);
  assert.deepEqual(specific.genericDynamic.map((i) => specific.selectors[i]), ['.banner']);
  assert.deepEqual(specific.hide['news.com'].map((i) => specific.selectors[i]), ['.promo']);
  assert.deepEqual(specific.unhide['shop.com'].map((i) => specific.selectors[i]), ['.banner']);
});

test('nested :has() is rejected, sibling :has() is fine', () => {
  assert.equal(isPlainCssSelector('div:has(a:has(img))'), false);
  assert.equal(isPlainCssSelector('div > [style]:has([style]:has([href*="&utm"]))'), false);
  assert.equal(isPlainCssSelector('div:has(.ad), p:has(.sponsor)'), true);
  assert.equal(isPlainCssSelector('div:has(a[title="x:has(y)"])'), true);
  assert.equal(isPlainCssSelector('div:not(:has(.ad))'), true);
});

test('toCss groups selectors so one bad selector cannot disable everything', () => {
  const css = toCss(Array.from({ length: 45 }, (_, i) => `.ad-${i}`));
  assert.equal(css.split('\n').filter((l) => l.includes('{')).length, 3);
});
