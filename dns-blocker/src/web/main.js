/**
 * Entry point of the dashboard process (started by bin/demo.js).
 */
import { openDatabase } from '../db/database.js';
import { createRpc } from '../shared/rpc.js';
import { createApp } from './app.js';

const config = JSON.parse(process.env.DNS_BLOCKER_CONFIG);
const rpc = createRpc('web');
process.on('SIGINT', () => {}); // the launcher decides when to stop (see src/dns/main.js)

const db = openDatabase(config.dbFile);
const app = createApp({ db, rpc, config });

const server = app.listen(config.dashboardPort, '127.0.0.1', () => {
  process.send({ to: 'launcher', from: 'web', type: 'ready', payload: { url: `http://127.0.0.1:${config.dashboardPort}` } });
});
server.on('error', (error) => {
  process.send({ to: 'launcher', from: 'web', type: 'failed', payload: { message: error.message, code: error.code } });
  process.exit(1);
});

function shutdown() {
  server.close();
  server.closeAllConnections?.();
  db.close();
  setTimeout(() => process.exit(0), 50);
}

rpc.on('stop', () => {
  setTimeout(shutdown, 10); // answer first, then stop
  return { ok: true };
});
process.on('disconnect', shutdown);
