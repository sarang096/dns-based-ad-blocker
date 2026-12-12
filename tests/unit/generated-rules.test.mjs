/**
 * Checks the generated rulesets against Chrome's documented rule constraints, so a
 * bad rule is caught here instead of as a cryptic error when loading the extension.
 * Needs `npm run build:filters` to have run first.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const RULESETS = ['ads', 'trackers', 'custom'];
const RESOURCE_TYPES = new Set([
  'main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object',
  'xmlhttprequest', 'ping', 'csp_report', 'media', 'websocket', 'webtransport', 'webbundle', 'other',
]);
const DOMAIN_RE = /^[a-z0-9.-]+$/;

for (const id of RULESETS) {
  test(`rules/${id}.json follows Chrome's rule format`, async () => {
    const rules = JSON.parse(await readFile(new URL(`../../extension/rules/${id}.json`, import.meta.url), 'utf8'));
    assert.ok(Array.isArray(rules) && rules.length > 0);

    const ids = new Set();
    for (const rule of rules) {
      const where = `rule ${rule.id} in ${id}.json`;
      assert.ok(Number.isInteger(rule.id) && rule.id > 0 && !ids.has(rule.id), `${where}: bad or duplicate id`);
      ids.add(rule.id);
      assert.ok(Number.isInteger(rule.priority) && rule.priority > 0, `${where}: bad priority`);
      assert.ok(['block', 'allow', 'allowAllRequests'].includes(rule.action.type), `${where}: action`);

      const c = rule.condition;
      if (c.urlFilter !== undefined) {
        assert.match(c.urlFilter, /^[\x21-\x7e]+$/, `${where}: urlFilter must be printable ASCII`);
        assert.ok(!c.urlFilter.startsWith('||*'), `${where}: urlFilter may not start with ||*`);
      }
      for (const key of ['requestDomains', 'initiatorDomains', 'excludedInitiatorDomains']) {
        if (c[key] === undefined) continue;
        assert.ok(c[key].length > 0, `${where}: empty ${key}`);
        for (const d of c[key]) assert.match(d, DOMAIN_RE, `${where}: ${key} entry "${d}"`);
      }
      for (const key of ['resourceTypes', 'excludedResourceTypes']) {
        if (c[key] === undefined) continue;
        assert.ok(c[key].length > 0, `${where}: empty ${key}`);
        for (const t of c[key]) assert.ok(RESOURCE_TYPES.has(t), `${where}: unknown type ${t}`);
      }
      if (c.resourceTypes && c.excludedResourceTypes) assert.fail(`${where}: both type lists set`);
      if (rule.action.type === 'allowAllRequests') {
        assert.ok(c.resourceTypes?.every((t) => t === 'main_frame' || t === 'sub_frame'), `${where}: allowAllRequests types`);
      }
    }
  });
}
