const net = require('net');
const config = require('../config');

/**
 * Lightweight, zero-dependency RESP2 Redis client with fail-open behavior.
 * If Redis is unreachable, commands reject quickly (or return null via safe helpers)
 * and a short cooldown prevents stalling API requests on repeated TCP timeouts.
 */
class RedisClient {
  constructor(urlStr = config.redisUrl) {
    const parsed = new URL(urlStr);
    this.host = parsed.hostname || '127.0.0.1';
    this.port = Number(parsed.port || 6379);
    this.password = parsed.password ? decodeURIComponent(parsed.password) : null;
    this.db = parsed.pathname && parsed.pathname.length > 1 ? Number(parsed.pathname.slice(1)) : 0;

    this.socket = null;
    this.connecting = null;
    this.buffer = Buffer.alloc(0);
    this.queue = [];
    this.downUntil = 0;
    this.cooldownMs = 5000;
    this.closed = false;
  }

  _reset(err) {
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
    this.buffer = Buffer.alloc(0);
    while (this.queue.length > 0) {
      const waiter = this.queue.shift();
      clearTimeout(waiter.timer);
      waiter.reject(err || new Error('Redis connection closed'));
    }
  }

  async connect() {
    if (this.closed) throw new Error('Redis client closed');
    if (this.socket && !this.socket.destroyed) return;
    if (Date.now() < this.downUntil) throw new Error('Redis temporarily unavailable');
    if (this.connecting) return this.connecting;

    this.connecting = new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.downUntil = Date.now() + this.cooldownMs;
          sock.destroy();
          reject(new Error('Redis connect timeout'));
        }
      }, 400);

      sock.once('connect', async () => {
        clearTimeout(timer);
        this.socket = sock;
        sock.setNoDelay(true);

        sock.on('data', (chunk) => {
          this.buffer = Buffer.concat([this.buffer, chunk]);
          this._drain();
        });
        sock.on('error', (err) => {
          this.downUntil = Date.now() + this.cooldownMs;
          this._reset(err);
        });
        sock.on('close', () => {
          this._reset(new Error('Redis socket closed'));
        });

        try {
          if (this.password) await this._sendRaw(['AUTH', this.password]);
          if (this.db > 0) await this._sendRaw(['SELECT', String(this.db)]);
          if (!settled) {
            settled = true;
            this.downUntil = 0;
            resolve();
          }
        } catch (err) {
          if (!settled) {
            settled = true;
            this.downUntil = Date.now() + this.cooldownMs;
            this._reset(err);
            reject(err);
          }
        }
      });

      sock.once('error', (err) => {
        clearTimeout(timer);
        this.downUntil = Date.now() + this.cooldownMs;
        if (!settled) {
          settled = true;
          sock.destroy();
          reject(err);
        }
      });
    }).finally(() => {
      this.connecting = null;
    });

    return this.connecting;
  }

  _encode(args) {
    const parts = [`*${args.length}\r\n`];
    for (const a of args) {
      const s = String(a);
      parts.push(`$${Buffer.byteLength(s, 'utf8')}\r\n${s}\r\n`);
    }
    return Buffer.from(parts.join(''), 'utf8');
  }

  _parseOne(offset) {
    if (offset >= this.buffer.length) return null;
    const prefix = String.fromCharCode(this.buffer[offset]);
    const crlf = this.buffer.indexOf('\r\n', offset);
    if (crlf === -1) return null;

    const line = this.buffer.toString('utf8', offset + 1, crlf);
    if (prefix === '+') return { value: line, next: crlf + 2 };
    if (prefix === '-') return { error: new Error(line), next: crlf + 2 };
    if (prefix === ':') return { value: Number(line), next: crlf + 2 };

    if (prefix === '$') {
      const len = Number(line);
      if (len === -1) return { value: null, next: crlf + 2 };
      const start = crlf + 2;
      const end = start + len;
      if (end + 2 > this.buffer.length) return null;
      return { value: this.buffer.toString('utf8', start, end), next: end + 2 };
    }

    if (prefix === '*') {
      const count = Number(line);
      if (count === -1) return { value: null, next: crlf + 2 };
      let pos = crlf + 2;
      const arr = [];
      for (let i = 0; i < count; i++) {
        const item = this._parseOne(pos);
        if (!item) return null;
        if (item.error) return item;
        arr.push(item.value);
        pos = item.next;
      }
      return { value: arr, next: pos };
    }

    return { error: new Error(`Unexpected RESP prefix: ${prefix}`), next: crlf + 2 };
  }

  _drain() {
    while (this.queue.length > 0) {
      const parsed = this._parseOne(0);
      if (!parsed) break;
      this.buffer = this.buffer.subarray(parsed.next);
      const waiter = this.queue.shift();
      clearTimeout(waiter.timer);
      if (parsed.error) waiter.reject(parsed.error);
      else waiter.resolve(parsed.value);
    }
  }

  _sendRaw(args) {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) {
        return reject(new Error('Redis not connected'));
      }
      const timer = setTimeout(() => {
        const idx = this.queue.indexOf(waiter);
        if (idx !== -1) this.queue.splice(idx, 1);
        this._reset(new Error('Redis command timeout'));
        reject(new Error('Redis command timeout'));
      }, 500);

      const waiter = { resolve, reject, timer };
      this.queue.push(waiter);
      this.socket.write(this._encode(args));
    });
  }

  async command(...args) {
    await this.connect();
    return this._sendRaw(args);
  }

  async safeCommand(...args) {
    try {
      return await this.command(...args);
    } catch {
      return null;
    }
  }

  isAvailable() {
    return !this.closed && Date.now() >= this.downUntil;
  }

  async close() {
    this.closed = true;
    if (this.socket && !this.socket.destroyed) {
      try {
        await Promise.race([
          this._sendRaw(['QUIT']),
          new Promise((r) => setTimeout(r, 200)),
        ]);
      } catch {
        // ignore close errors
      }
    }
    this._reset(new Error('Redis client closed'));
  }
}

const redisClient = new RedisClient();

module.exports = { RedisClient, redisClient };
