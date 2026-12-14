/**
 * Talks to the real DNS servers ("upstreams") such as 1.1.1.1 and 8.8.8.8.
 *
 *  - Racing: every question goes to the two best upstreams at the same time and the
 *    first good answer wins, so one slow server never slows us down.
 *  - Speed tracking: each upstream's average answer time is kept (a moving average);
 *    the fastest and healthiest are asked first.
 *  - Timeouts: an upstream that hasn't answered within `timeoutMs` counts as failed.
 *  - TCP fallback: answers too big for UDP come back "truncated"; we then ask over TCP.
 *  - Safety: a reply is only accepted if it comes from the server we asked, with the
 *    random id we used and the same question (protects against forged replies).
 */
import dgram from 'node:dgram';
import net from 'node:net';
import { randomInt } from 'node:crypto';
import { buildUpstreamQuery, RCODE, sameQuestion, scanResponse } from './wire.js';

export class UpstreamError extends Error {}

class UpstreamServer {
  constructor(address, port) {
    this.address = address;
    this.port = port;
    this.family = net.isIPv6(address) ? 6 : 4;
    this.avgMs = null;
    this.queries = 0;
    this.answers = 0;
    this.failures = 0;
    this.consecutiveFailures = 0;
    this.lastError = null;
  }

  /** Lower is better: average speed, plus a big penalty for recent failures. */
  score() {
    return (this.avgMs ?? 30) + this.consecutiveFailures * 1000;
  }

  recordSuccess(ms) {
    this.answers++;
    this.consecutiveFailures = 0;
    this.avgMs = this.avgMs === null ? ms : this.avgMs * 0.8 + ms * 0.2;
  }

  recordFailure(error) {
    this.failures++;
    this.consecutiveFailures++;
    this.lastError = error.message;
  }

  toJSON() {
    return {
      address: this.address,
      avgMs: this.avgMs === null ? null : Math.round(this.avgMs * 10) / 10,
      queries: this.queries,
      answers: this.answers,
      failures: this.failures,
      healthy: this.consecutiveFailures < 3,
      lastError: this.lastError,
    };
  }
}

export class Upstreams {
  #sockets = { 4: [], 6: [] };
  #pending = new Map(); // "socketIndex|family|id" -> waiting query

  constructor({ servers = ['1.1.1.1', '8.8.8.8'], port = 53, timeoutMs = 1000, race = 2, socketsPerFamily = 4 } = {}) {
    this.servers = servers.map((s) => {
      const [address, p] = parseServer(s, port);
      return new UpstreamServer(address, p);
    });
    this.timeoutMs = timeoutMs;
    this.race = race;
    this.socketsPerFamily = socketsPerFamily;
  }

  /** Opens a few UDP sockets on random ports (random ports make forged replies harder). */
  async start() {
    for (const family of [4, 6]) {
      if (!this.servers.some((s) => s.family === family)) continue;
      for (let i = 0; i < this.socketsPerFamily; i++) {
        const socket = dgram.createSocket(family === 6 ? 'udp6' : 'udp4');
        const index = i;
        socket.on('message', (msg, rinfo) => this.#onMessage(family, index, msg, rinfo));
        socket.on('error', () => {});
        await new Promise((resolve) => socket.bind(0, resolve));
        this.#sockets[family].push(socket);
      }
    }
  }

  close() {
    for (const socket of [...this.#sockets[4], ...this.#sockets[6]]) socket.close();
    this.#sockets = { 4: [], 6: [] };
    for (const waiting of this.#pending.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(new UpstreamError('closing'));
    }
    this.#pending.clear();
  }

  ranked() {
    return [...this.servers].sort((a, b) => a.score() - b.score());
  }

  stats() {
    return this.ranked().map((s) => s.toJSON());
  }

  /** Asks the best upstreams at once; resolves with the first good answer. */
  query(question, { dnssecOk = false } = {}) {
    // Built once here; each server gets a copy with its own random id. A name that can't
    // be sent (a device's mistake) fails here, before any server is asked or blamed.
    let template;
    try {
      template = buildUpstreamQuery(0, question, dnssecOk);
    } catch (error) {
      return Promise.reject(error);
    }
    const chosen = this.ranked().slice(0, this.race);
    return new Promise((resolve, reject) => {
      let settled = false;
      let failed = 0;
      for (const server of chosen) {
        this.#ask(server, question, template).then(
          (result) => {
            if (!settled) {
              settled = true;
              resolve(result);
            }
          },
          (error) => {
            if (++failed === chosen.length && !settled) {
              settled = true;
              reject(error);
            }
          },
        );
      }
    });
  }

  async #ask(server, question, template) {
    const started = performance.now();
    server.queries++;
    try {
      let reply = await this.#udp(server, question, template);
      if (reply.scan.truncated) reply = await this.#tcp(server, question, template);
      if (reply.scan.rcode === RCODE.SERVFAIL || reply.scan.rcode === RCODE.REFUSED) {
        throw new UpstreamError(`${server.address} answered ${reply.scan.rcode === RCODE.SERVFAIL ? 'SERVFAIL' : 'REFUSED'}`);
      }
      const ms = performance.now() - started;
      server.recordSuccess(ms);
      return { ...reply, server: server.address, ms };
    } catch (error) {
      server.recordFailure(error);
      throw error;
    }
  }

  #udp(server, question, template) {
    const sockets = this.#sockets[server.family];
    if (sockets.length === 0) return Promise.reject(new UpstreamError('not started'));
    const index = randomInt(sockets.length);
    let id;
    do id = randomInt(65536);
    while (this.#pending.has(`${index}|${server.family}|${id}`));
    const key = `${index}|${server.family}|${id}`;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(key);
        reject(new UpstreamError(`${server.address} timed out`));
      }, this.timeoutMs);
      this.#pending.set(key, { server, question, resolve, reject, timer });
      sockets[index].send(withId(template, id), server.port, server.address, (error) => {
        if (error) {
          clearTimeout(timer);
          this.#pending.delete(key);
          reject(new UpstreamError(`${server.address}: ${error.code ?? error.message}`));
        }
      });
    });
  }

  #onMessage(family, index, msg, rinfo) {
    if (msg.length < 12) return;
    const key = `${index}|${family}|${msg.readUInt16BE(0)}`;
    const waiting = this.#pending.get(key);
    if (!waiting || rinfo.address !== waiting.server.address || rinfo.port !== waiting.server.port) return;
    let scan;
    try {
      scan = scanResponse(msg);
    } catch {
      return; // malformed: keep waiting for a proper reply (or the timeout)
    }
    if (!sameQuestion(scan.question, waiting.question)) return;
    clearTimeout(waiting.timer);
    this.#pending.delete(key);
    waiting.resolve({ buf: msg, scan });
  }

  #tcp(server, question, template) {
    return new Promise((resolve, reject) => {
      const id = randomInt(65536);
      const query = withId(template, id);
      const frame = Buffer.alloc(2 + query.length);
      frame.writeUInt16BE(query.length, 0);
      query.copy(frame, 2);

      const socket = net.connect({ host: server.address, port: server.port });
      let received = Buffer.alloc(0);
      const fail = (message) => {
        socket.destroy();
        reject(new UpstreamError(`${server.address} (TCP): ${message}`));
      };
      socket.setTimeout(this.timeoutMs * 2, () => fail('timed out'));
      socket.on('error', (error) => fail(error.code ?? error.message));
      socket.on('connect', () => socket.write(frame));
      socket.on('data', (chunk) => {
        received = Buffer.concat([received, chunk]);
        if (received.length < 2) return;
        const length = received.readUInt16BE(0);
        if (received.length < 2 + length) return;
        socket.destroy();
        const msg = received.subarray(2, 2 + length);
        try {
          const scan = scanResponse(msg);
          if (scan.id !== id || !sameQuestion(scan.question, question)) return fail('mismatched reply');
          resolve({ buf: msg, scan });
        } catch (error) {
          fail(error.message);
        }
      });
    });
  }
}

function withId(template, id) {
  const packet = Buffer.from(template);
  packet.writeUInt16BE(id, 0);
  return packet;
}

/** "1.1.1.1", "1.1.1.1:5300", "[2606:4700::1111]:53" -> [address, port] */
function parseServer(text, defaultPort) {
  const v6 = /^\[(.+)\](?::(\d+))?$/.exec(text);
  if (v6) return [v6[1], Number(v6[2] ?? defaultPort)];
  if (net.isIPv6(text)) return [text, defaultPort];
  const [address, port] = text.split(':');
  return [address, Number(port ?? defaultPort)];
}
