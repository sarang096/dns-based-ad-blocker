/**
 * Messages between the three processes (launcher, DNS, dashboard).
 *
 * The launcher starts the other two with child_process.fork(), which gives each one a
 * private message channel to the launcher. Messages carry a `to` field; the launcher
 * passes messages for "dns" or "web" on. No network port is opened for this, so nothing
 * else on the computer (or a web page) can send these messages.
 */
export function createRpc(name, channel = process) {
  const handlers = new Map();
  const pending = new Map();
  let nextId = 1;

  channel.on('message', async (msg) => {
    if (!msg || msg.to !== name) return;
    if (msg.replyTo) {
      const waiting = pending.get(msg.replyTo);
      if (!waiting) return;
      pending.delete(msg.replyTo);
      if (msg.error) waiting.reject(new Error(msg.error));
      else waiting.resolve(msg.result);
      return;
    }
    const handler = handlers.get(msg.type);
    try {
      if (!handler) throw new Error(`${name} has no handler for "${msg.type}"`);
      const result = await handler(msg.payload);
      if (msg.id) channel.send({ to: msg.from, from: name, replyTo: msg.id, result });
    } catch (error) {
      if (msg.id) channel.send({ to: msg.from, from: name, replyTo: msg.id, error: error.message });
    }
  });

  return {
    on(type, handler) {
      handlers.set(type, handler);
    },
    call(to, type, payload, timeoutMs = 5000) {
      const id = `${name}-${nextId++}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`"${to}" did not answer "${type}"`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        channel.send({ to, from: name, id, type, payload });
      });
    },
  };
}
