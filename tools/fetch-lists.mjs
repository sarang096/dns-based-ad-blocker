/**
 * Downloads the latest EasyList / EasyPrivacy into filters/raw/.
 * Run: npm run fetch-lists   (then npm run build:filters)
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LISTS } from './lib/lists.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

for (const list of LISTS.filter((l) => l.url)) {
  const target = path.join(ROOT, list.file);
  process.stdout.write(`Downloading ${list.name} ... `);
  const response = await fetch(list.url);
  if (!response.ok) throw new Error(`${list.url} answered HTTP ${response.status}`);
  const text = await response.text();
  if (!text.startsWith('[Adblock Plus')) throw new Error(`${list.url} does not look like a filter list`);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, text);
  console.log(`${(text.length / 1024 / 1024).toFixed(1)} MB -> ${list.file}`);
}
