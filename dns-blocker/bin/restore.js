/**
 * Puts this laptop's DNS setting back after a demo that was closed by force (or a crash),
 * using the settings saved when the demo started (data/demo-state.json).
 *
 *   npm run dns:restore            put back what the demo changed
 *   npm run dns:restore -- --reset set this laptop's DNS to Automatic, saved state or not
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { CancelledError, detectNetwork, restore } from '../src/launcher/windows.js';

const config = loadConfig();
const resultFile = path.join(config.dataDir, 'elevated-result.txt');
const reset = process.argv.includes('--reset');

let state = existsSync(config.stateFile) ? JSON.parse(readFileSync(config.stateFile, 'utf8')) : null;

if (!state && !reset) {
  console.log('Nothing to restore: no demo left settings behind.');
  console.log('(To set this laptop\'s DNS to Automatic anyway: npm run dns:restore -- --reset)');
  process.exit(0);
}

if (!state) {
  const network = await detectNetwork();
  if (!network) {
    console.log('No network connection found.');
    process.exit(1);
  }
  state = { ...network, staticDns: { v4: [], v6: [] } };
}

console.log(`Putting the DNS setting of "${state.alias}" back to ${state.staticDns.v4.length || state.staticDns.v6.length ? [...state.staticDns.v4, ...state.staticDns.v6].join(', ') : 'Automatic'}`);
console.log('and removing the demo firewall rule. Windows will ask for permission...');
try {
  await restore(state, resultFile);
  rmSync(config.stateFile, { force: true });
  console.log('Done.');
} catch (error) {
  console.log(error instanceof CancelledError ? 'Permission was not given; nothing was changed.' : `Failed: ${error.message}`);
  process.exit(1);
}
