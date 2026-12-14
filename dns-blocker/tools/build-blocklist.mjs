/**
 * Builds dns-blocker/data/blocklist.json from the filter lists in filters/.
 * Run: npm run dns:build   (after npm run fetch-lists to get the newest lists)
 *
 * Safety check: if the result has fewer than MIN_DOMAINS domains (a broken or empty
 * download), the old file is kept and the build fails.
 */
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DNS_LISTS, LISTS } from '../../tools/lib/lists.mjs';
import { collectDomains, createCollector, finalizeList } from './lib/dns-list.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUTPUT = path.join(ROOT, 'dns-blocker', 'data', 'blocklist.json');
const MIN_DOMAINS = 10_000;

const collector = createCollector();
const sources = [];
for (const list of [...LISTS, ...DNS_LISTS]) {
  const text = await readFile(path.join(ROOT, list.file), 'utf8').catch(() => {
    throw new Error(`${list.file} is missing. Run "npm run fetch-lists" first.`);
  });
  const before = collector.blocked.size;
  collectDomains(text, collector);
  const version = /^! Version: *(.+)$/m.exec(text)?.[1].trim() ?? null;
  sources.push({ name: list.name, version, domains: collector.blocked.size - before });
}

const { blocked, exceptions, redundant } = finalizeList(collector);
const n = (x) => x.toLocaleString('en-US');

console.log('DNS block list');
console.log('==============');
for (const s of sources) console.log(`  ${s.name.padEnd(22)} ${n(s.domains).padStart(7)} new domains`);
console.log(`  skipped (have options like $third-party): ${n(collector.counts.withOptions)}`);
console.log(`  dropped (parent domain already blocked):  ${n(redundant)}`);
console.log(`  exceptions kept:                          ${n(exceptions.length)}`);
console.log(`  => ${n(blocked.length)} blocked domains`);

if (blocked.length < MIN_DOMAINS) {
  console.error(`\nERROR: only ${blocked.length} domains (expected at least ${MIN_DOMAINS}). Keeping the old list.`);
  process.exit(1);
}

await mkdir(path.dirname(OUTPUT), { recursive: true });
const temp = `${OUTPUT}.tmp`;
await writeFile(temp, JSON.stringify({ builtAt: new Date().toISOString(), sources, blocked, exceptions }));
await rename(temp, OUTPUT); // replace in one step, so a half-written file is never used
console.log(`\nWritten to ${path.relative(ROOT, OUTPUT)}`);
