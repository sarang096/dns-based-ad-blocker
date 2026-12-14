/**
 * Downloads the latest EasyList / EasyPrivacy (and the AdGuard DNS filter for the DNS
 * blocker) into filters/raw/.
 * Run: npm run fetch-lists   (then npm run build:filters / npm run dns:build)
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DNS_LISTS, LISTS } from './lib/lists.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Downloads a text file, trying again (up to 3 times) if the connection drops. */
async function download(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
      return await response.text();
    } catch (error) {
      if (attempt === 3) throw error;
      process.stdout.write(`(${error.message}, retrying) `);
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
  }
}

for (const list of [...LISTS, ...DNS_LISTS].filter((l) => l.url)) {
  const target = path.join(ROOT, list.file);
  process.stdout.write(`Downloading ${list.name} ... `);
  const text = await download(list.url);
  if (!list.looksLike.test(text)) throw new Error(`${list.url} does not look like a filter list`);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, text);
  console.log(`${(text.length / 1024 / 1024).toFixed(1)} MB -> ${list.file}`);
}
