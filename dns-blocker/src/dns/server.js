/**
 * The network side: listens for DNS questions over UDP (normal) and TCP (for big answers)
 * on the given addresses, and sends back whatever `handler` returns.
 *
 * Each packet is handled on its own and every error is caught, so one bad packet can
 * never crash the server (plan §6.1).
 */
import { randomInt } from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';

const MAX_TCP_BUFFER = 2 * 65_537;

export async function listen({ addresses, port, handler, onError = () => {} }) {
  const udpSockets = [];
  const tcpServers = [];
  const bound = [];

  const close = () => {
    for (const s of udpSockets) s.close();
    for (const s of tcpServers) s.close();
  };

  try {
    for (const address of addresses) {
      const { udp, tcp } = await bindPair(address, port);
      udp.on('message', (msg, rinfo) => {
        handler(msg, rinfo.address, 'udp')
          .then((reply) => reply && udp.send(reply, rinfo.port, rinfo.address))
          .catch(onError);
      });
      udp.on('error', onError);
      tcp.on('connection', (socket) => serveTcp(socket, handler, onError));
      tcp.on('error', onError);
      udpSockets.push(udp);
      tcpServers.push(tcp);
      bound.push({ address, port: udp.address().port });
    }
  } catch (error) {
    close(); // don't leave half of the listeners open
    throw error;
  }

  return { bound, close };
}

/**
 * A UDP socket and a TCP server on the same address and port.
 *
 * Port 0 means "any free port" (tests and the benchmark). A port that is free for TCP may
 * still be refused for UDP or the other way round: Windows reserves blocks of 100 ports
 * per protocol (`netsh int ipv4 show excludedportrange protocol=udp`). Then we try another
 * port, picked at random by us: Windows hands out its "random" ports almost in sequence,
 * so asking it again would walk through the same reserved block.
 */
export async function bindPair(address, port) {
  const v6 = net.isIPv6(address);
  for (let attempt = 1; ; attempt++) {
    const tryPort = port !== 0 || attempt === 1 ? port : randomInt(20_000, 65_000);
    const tcp = net.createServer();
    const udp = dgram.createSocket({ type: v6 ? 'udp6' : 'udp4', ipv6Only: v6 });
    try {
      await new Promise((resolve, reject) => {
        tcp.once('error', reject);
        tcp.listen({ host: address, port: tryPort, ipv6Only: v6 }, () => {
          tcp.off('error', reject);
          resolve();
        });
      });
      await new Promise((resolve, reject) => {
        udp.once('error', reject);
        udp.bind({ address, port: tcp.address().port, exclusive: true }, () => {
          udp.off('error', reject);
          resolve();
        });
      });
      return { udp, tcp };
    } catch (error) {
      tcp.close();
      try {
        udp.close();
      } catch {
        // never bound: nothing to close
      }
      if (port !== 0 || attempt === 50) throw error;
    }
  }
}

/** Over TCP every message is preceded by its length (2 bytes). */
function serveTcp(socket, handler, onError) {
  let pending = Buffer.alloc(0);
  socket.setTimeout(10_000, () => socket.destroy());
  socket.on('error', () => {});
  socket.on('data', (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    if (pending.length > MAX_TCP_BUFFER) return socket.destroy();
    while (pending.length >= 2) {
      const length = pending.readUInt16BE(0);
      if (pending.length < 2 + length) break;
      const msg = pending.subarray(2, 2 + length);
      pending = pending.subarray(2 + length);
      handler(msg, socket.remoteAddress, 'tcp')
        .then((reply) => {
          if (!reply || socket.destroyed) return;
          const frame = Buffer.alloc(2 + reply.length);
          frame.writeUInt16BE(reply.length, 0);
          reply.copy(frame, 2);
          socket.write(frame);
        })
        .catch(onError);
    }
  });
}
