import { createHash, randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
export const hash = (t) => createHash('sha256').update(String(t)).digest('hex');
export const newToken = () => randomBytes(32).toString('hex');

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sans caractères qui se confondent
export const newCode = () => Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
export const cleanCode = (c) => String(c).toUpperCase().replace(/[^A-Z0-9]/g, '');
export const same = (a, b) => timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));

export async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  return { salt, key: (await derive(password, salt, 32)).toString('hex') };
}
export async function checkPassword(password, stored) {
  return timingSafeEqual(await derive(String(password), stored.salt, 32), Buffer.from(stored.key, 'hex'));
}

/** Limite les essais de mot de passe et de codes, par adresse et au total. */
export class Limiter {
  #hits = new Map();
  constructor(max = 10, total = 100, windowMs = 15 * 6e4) { Object.assign(this, { max, total, windowMs }); }
  #count(key, now) {
    const h = this.#hits.get(key);
    return h && h.until > now ? h.n : 0;
  }
  blocked(ip, now = Date.now()) { return this.#count(ip, now) >= this.max || this.#count('*', now) >= this.total; }
  fail(ip, now = Date.now()) {
    for (const k of [ip, '*']) {
      const n = this.#count(k, now);
      if (n) this.#hits.get(k).n++; else this.#hits.set(k, { n: 1, until: now + this.windowMs });
    }
    if (this.#hits.size > 1000) for (const [k, h] of this.#hits) if (h.until <= now) this.#hits.delete(k);
  }
}
