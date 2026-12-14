/**
 * Entry point of the DNS process (started by bin/demo.js). It runs the DNS service and
 * answers the launcher's messages: status, reload, clear-cache, stop.
 */
import { createDnsService } from './service.js';
import { createRpc } from '../shared/rpc.js';

const config = JSON.parse(process.env.DNS_BLOCKER_CONFIG);
const rpc = createRpc('dns');

// Ctrl+C reaches every process in the terminal. Only the launcher reacts to it; it then
// asks us to stop properly (save the cache, write the last logs).
process.on('SIGINT', () => {});

let service;
try {
  service = await createDnsService(config);
} catch (error) {
  process.send({ to: 'launcher', from: 'dns', type: 'failed', payload: { message: error.message, code: error.code } });
  process.exit(1);
}

rpc.on('status', () => service.status());
rpc.on('reload', () => service.reload());
rpc.on('clear-cache', () => service.clearCache());
rpc.on('stop', async () => {
  const result = await service.stop();
  setTimeout(() => process.exit(0), 50);
  return result;
});

// If the launcher disappears (closed by force), stop cleanly on our own.
process.on('disconnect', async () => {
  await service.stop().catch(() => {});
  process.exit(0);
});

process.send({ to: 'launcher', from: 'dns', type: 'ready', payload: { bound: service.bound } });
