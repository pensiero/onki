import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { getSetting, setSetting } from './db.js';
import '@fastify/cookie'; // type augmentation for request.cookies / reply.setCookie

/**
 * One password, one user.
 *
 * scrypt from node's core crypto rather than argon2id: it is memory-hard, it is
 * RFC 7914, and it needs no native module — which matters because the whole
 * point of this deployment is one small container that builds reliably. For a
 * single password behind a rate limiter, guarding a personal review app, that
 * is the right trade.
 *
 * The hash has the form  scrypt$<N>$<r>$<p>$<saltB64>$<hashB64>. It comes from
 * `npm run set-password`, which keeps it in the database, or from
 * ONKI_PASSWORD_HASH, which wins and is made by `npm run hash-password` — the
 * plaintext never leaves the laptop and never reaches the cluster.
 *
 * With neither there is no sign-in, and the server answers only the computer it
 * runs on. Setting a password is what opens it to anything else.
 */

const COOKIE = 'onki_session';
const SESSION_DAYS = 365;

export function passwordHash(): string {
  return process.env.ONKI_PASSWORD_HASH || getSetting('password_hash') || '';
}

/** A new key with it, so that a changed password signs every device out. */
export function setPassword(password: string): void {
  setSetting('password_hash', hashPassword(password));
  setSetting('session_secret', randomBytes(32).toString('base64url'));
}

/**
 * The key that signs the cookie. Made up on first need when none is given: a
 * default written in the source is one that anybody who has read it can sign
 * themselves in with.
 */
export function sessionSecret(): string {
  const given = process.env.ONKI_SESSION_SECRET || getSetting('session_secret');
  if (given) return given;
  const made = randomBytes(32).toString('base64url');
  setSetting('session_secret', made);
  return made;
}

/** What proxies and tunnels add. One that adds nothing is not told apart. */
const FORWARDED = ['x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'forwarded', 'via', 'cf-connecting-ip'];
const THIS_COMPUTER = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Whether a request comes from onki's own page, in a browser on this computer.
 *
 * Asked only when there is no password. Listening on the loopback address is not
 * enough by itself, because two things still reach it: any website open in the
 * same browser, which can post here or point its own name at 127.0.0.1, and a
 * tunnel or a proxy, which brings the whole internet in from next door.
 */
export function fromThisComputer(request: FastifyRequest): boolean {
  const { host, origin, ...headers } = request.headers;
  if (!host || !THIS_COMPUTER.has(host.replace(/:\d+$/, '').toLowerCase())) return false;
  if (FORWARDED.some((name) => headers[name])) return false;
  return !origin || origin === 'http://' + host;
}

export function hashPassword(password: string): string {
  const N = 1 << 16;
  const r = 8;
  const p = 1;
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64, { N, r, p, maxmem: 256 * 1024 * 1024 });
  return ['scrypt', N, r, p, salt.toString('base64'), hash.toString('base64')].join('$');
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, n, r, p, saltB64, hashB64] = stored.split('$');
  if (scheme !== 'scrypt' || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = scryptSync(password, Buffer.from(saltB64, 'base64'), expected.length, {
    N: Number(n), r: Number(r), p: Number(p), maxmem: 256 * 1024 * 1024,
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

export function issueSession(reply: FastifyReply, secret: string, secure: boolean): void {
  const expires = Date.now() + SESSION_DAYS * 86_400_000;
  const payload = String(expires);
  reply.setCookie(COOKIE, payload + '.' + sign(payload, secret), {
    path: '/',
    httpOnly: true,
    secure,
    sameSite: 'lax',
    maxAge: SESSION_DAYS * 86_400,
  });
}

export function clearSession(reply: FastifyReply): void {
  reply.clearCookie(COOKIE, { path: '/' });
}

export function hasValidSession(request: FastifyRequest, secret: string): boolean {
  const raw = request.cookies[COOKIE];
  if (!raw) return false;
  const dot = raw.lastIndexOf('.');
  if (dot < 0) return false;
  const payload = raw.slice(0, dot);
  const provided = Buffer.from(raw.slice(dot + 1));
  const expected = Buffer.from(sign(payload, secret));
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return false;
  return Number(payload) > Date.now();
}

/** Fixed-window limiter on the login route. One user; a Map is enough. */
const attempts = new Map<string, { count: number; resetAt: number }>();

export function loginAllowed(ip: string, limit = 10, windowMs = 15 * 60_000): boolean {
  const now = Date.now();
  const entry = attempts.get(ip);
  if (!entry || entry.resetAt < now) {
    attempts.set(ip, { count: 1, resetAt: now + windowMs });
    return true;
  }
  entry.count += 1;
  return entry.count <= limit;
}
