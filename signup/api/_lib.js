import crypto from 'crypto';
import { neon } from '@neondatabase/serverless';

const dbUrl = process.env.DATABASE_URL || process.env.POSTGRES_URL;
export const sql = dbUrl ? neon(dbUrl) : null;

const memoryBuckets = new Map();
const memoryOtps = new Map();
const signupCooldownSeconds = 5 * 60;

export function json(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

export function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '');
  return forwarded.split(',')[0].trim() || String(req.socket?.remoteAddress || 'unknown');
}

export function hashKey(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex');
}

function otpHash(token, code, email, phone) {
  return hashKey(`${token}:${code}:${normalizeEmail(email)}:${String(phone || '').trim()}`);
}

function otpEncryptionKey() {
  const secret = process.env.SIGNUP_OTP_SECRET
    || process.env.SOFY_SIGNUP_TOKEN
    || process.env.SIGNUP_HOTLEAD_TOKEN
    || 'signup-otp-local-dev';
  return crypto.createHash('sha256').update(String(secret)).digest();
}

function encryptOtpCode(token, code) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', otpEncryptionKey(), iv);
  cipher.setAAD(Buffer.from(String(token)));
  const encrypted = Buffer.concat([cipher.update(String(code), 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map(value => value.toString('base64url')).join('.');
}

function decryptOtpCode(token, encryptedCode) {
  try {
    const [iv, tag, encrypted] = String(encryptedCode || '').split('.').map(value => Buffer.from(value, 'base64url'));
    if (!iv?.length || !tag?.length || !encrypted?.length) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', otpEncryptionKey(), iv);
    decipher.setAAD(Buffer.from(String(token)));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
  } catch (_) {
    return null;
  }
}

export function newOtpCode() {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
}

export function newOtpToken() {
  return crypto.randomBytes(24).toString('base64url');
}

export function normalizeEmail(email) {
  return String(email || '').toLowerCase().trim();
}

export async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') return JSON.parse(req.body || '{}');
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function rateLimitInMemory(bucket, limit, windowSeconds) {
  const now = Date.now();
  const current = memoryBuckets.get(bucket);
  if (!current || current.resetAt <= now) {
    memoryBuckets.set(bucket, { count: 1, resetAt: now + windowSeconds * 1000 });
    return { ok: true, remaining: limit - 1 };
  }
  current.count += 1;
  return {
    ok: current.count <= limit,
    remaining: Math.max(0, limit - current.count),
    retryAfter: Math.ceil((current.resetAt - now) / 1000)
  };
}

async function ensureRateLimitSchema() {
  await sql`CREATE TABLE IF NOT EXISTS signup_rate_limits (
    key TEXT PRIMARY KEY,
    count INTEGER NOT NULL DEFAULT 0,
    reset_at TIMESTAMPTZ NOT NULL
  )`;
}

export async function rateLimit(key, limit, windowSeconds) {
  const bucket = hashKey(key);
  if (!sql) return rateLimitInMemory(bucket, limit, windowSeconds);

  await ensureRateLimitSchema();
  const rows = await sql`
    INSERT INTO signup_rate_limits (key, count, reset_at)
    VALUES (${bucket}, 1, NOW() + (${windowSeconds}::int * INTERVAL '1 second'))
    ON CONFLICT (key) DO UPDATE SET
      count = CASE
        WHEN signup_rate_limits.reset_at <= NOW() THEN 1
        ELSE signup_rate_limits.count + 1
      END,
      reset_at = CASE
        WHEN signup_rate_limits.reset_at <= NOW() THEN NOW() + (${windowSeconds}::int * INTERVAL '1 second')
        ELSE signup_rate_limits.reset_at
      END
    RETURNING count, EXTRACT(EPOCH FROM (reset_at - NOW()))::int AS retry_after
  `;

  const row = rows[0] || {};
  const count = Number(row.count || 0);
  return {
    ok: count <= limit,
    remaining: Math.max(0, limit - count),
    retryAfter: Number(row.retry_after || windowSeconds)
  };
}

async function ensureOtpSchema() {
  if (!sql) return;
  await sql`CREATE TABLE IF NOT EXISTS signup_otps (
    token TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL,
    code_encrypted TEXT,
    turnstile_verified BOOLEAN NOT NULL DEFAULT FALSE,
    email TEXT NOT NULL,
    phone TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ DEFAULT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`;
  await sql`ALTER TABLE signup_otps
    ADD COLUMN IF NOT EXISTS code_encrypted TEXT,
    ADD COLUMN IF NOT EXISTS turnstile_verified BOOLEAN NOT NULL DEFAULT FALSE
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_signup_otps_expires ON signup_otps (expires_at)`;
}

export async function storeOtp({ token, code, email, phone, turnstileVerified = false, ttlSeconds = 600 }) {
  const normalizedEmail = normalizeEmail(email);
  const normalizedPhone = String(phone || '').trim();
  const codeHash = otpHash(token, code, normalizedEmail, normalizedPhone);
  const codeEncrypted = encryptOtpCode(token, code);

  if (!sql) {
    memoryOtps.set(token, {
      codeHash,
      code: String(code),
      email: normalizedEmail,
      phone: normalizedPhone,
      turnstileVerified,
      attempts: 0,
      expiresAt: Date.now() + ttlSeconds * 1000,
      consumed: false
    });
    return;
  }

  await ensureOtpSchema();
  await sql`DELETE FROM signup_otps WHERE expires_at <= NOW() - INTERVAL '1 hour' OR consumed_at IS NOT NULL`;
  await sql`
    INSERT INTO signup_otps (token, code_hash, code_encrypted, email, phone, turnstile_verified, expires_at)
    VALUES (${token}, ${codeHash}, ${codeEncrypted}, ${normalizedEmail}, ${normalizedPhone}, ${turnstileVerified}, NOW() + (${ttlSeconds}::int * INTERVAL '1 second'))
  `;
}

// Resend the current code so the same verified signup session can only be consumed once.
export async function refreshSignupOtp({ token, email, phone, ttlSeconds = 600 }) {
  const normalizedEmail = normalizeEmail(email);
  const normalizedPhone = String(phone || '').trim();
  if (!sql) {
    const current = memoryOtps.get(token);
    const now = Date.now();
    if (!current?.turnstileVerified || current.consumed || current.expiresAt <= now
      || current.email !== normalizedEmail || current.phone !== normalizedPhone) return null;
    current.expiresAt = Math.max(current.expiresAt, now + ttlSeconds * 1000);
    return current.code;
  }

  await ensureOtpSchema();
  const [current] = await sql`
    UPDATE signup_otps SET expires_at = GREATEST(expires_at, NOW() + (${ttlSeconds}::int * INTERVAL '1 second'))
    WHERE token = ${token}
      AND email = ${normalizedEmail}
      AND phone = ${normalizedPhone}
      AND turnstile_verified
      AND consumed_at IS NULL
      AND expires_at > NOW()
    RETURNING code_encrypted
  `;
  return decryptOtpCode(token, current?.code_encrypted);
}

export async function consumeSignupOtp({ token, code, email, phone, ip, manualReview }) {
  const normalizedToken = String(token || '').trim();
  const normalizedCode = String(code || '').replace(/\s/g, '');
  const normalizedEmail = normalizeEmail(email);
  const normalizedPhone = String(phone || '').trim();
  const expiredError = 'Code expiré. Demandez un nouveau code.';
  if (manualReview && !normalizedToken) {
    return { ok: false, error: 'Demandez un nouveau code avant de signaler ce problème.' };
  }
  if (!manualReview && (!/^[0-9]{6}$/.test(normalizedCode) || !normalizedToken)) {
    return { ok: false, error: 'Code de validation invalide.' };
  }

  const bucket = hashKey(`signup:ip:${ip}`);
  const codeHash = manualReview ? null : otpHash(normalizedToken, normalizedCode, normalizedEmail, normalizedPhone);
  if (!sql) {
    const current = memoryOtps.get(normalizedToken);
    if (!current?.turnstileVerified || current.consumed || current.expiresAt <= Date.now()) {
      return { ok: false, error: expiredError };
    }
    if (current.email !== normalizedEmail || current.phone !== normalizedPhone) {
      return { ok: false, error: manualReview ? expiredError : 'Code de validation invalide.' };
    }
    if (!manualReview && current.codeHash !== codeHash) {
      return { ok: false, error: 'Code de validation incorrect.' };
    }
    const limit = rateLimitInMemory(bucket, 1, signupCooldownSeconds);
    if (!limit.ok) return limit;

    current.consumed = true;
    memoryOtps.delete(normalizedToken);
    return { ok: true, code: manualReview ? current.code : null };
  }

  await ensureOtpSchema();
  await ensureRateLimitSchema();

  // Lock the OTP and claim the IP slot in one statement so concurrent requests
  // share the cooldown and a rate-limited request can retry with the same OTP.
  const [claim] = await sql`
    WITH eligible_otp AS (
      SELECT token FROM signup_otps
      WHERE token = ${normalizedToken}
        AND email = ${normalizedEmail}
        AND phone = ${normalizedPhone}
        AND turnstile_verified
        AND (${manualReview}::boolean OR code_hash = ${codeHash})
        AND consumed_at IS NULL
        AND expires_at > NOW()
      FOR UPDATE
    ), ip_slot AS (
      INSERT INTO signup_rate_limits (key, count, reset_at)
      SELECT ${bucket}, 1, NOW() + (${signupCooldownSeconds}::int * INTERVAL '1 second') FROM eligible_otp
      ON CONFLICT (key) DO UPDATE SET
        count = CASE WHEN signup_rate_limits.reset_at <= NOW() THEN 1 ELSE 2 END,
        reset_at = CASE WHEN signup_rate_limits.reset_at <= NOW() THEN EXCLUDED.reset_at ELSE signup_rate_limits.reset_at END
      RETURNING count, CEIL(EXTRACT(EPOCH FROM (reset_at - NOW())))::int AS retry_after
    ), claimed_otp AS (
      UPDATE signup_otps
      SET consumed_at = NOW()
      FROM eligible_otp, ip_slot
      WHERE signup_otps.token = eligible_otp.token AND ip_slot.count = 1
      RETURNING signup_otps.code_encrypted
    )
    SELECT ip_slot.count = 1 AS ok, ip_slot.retry_after, claimed_otp.code_encrypted
    FROM ip_slot LEFT JOIN claimed_otp ON true
  `;
  if (claim?.ok) return { ok: true, code: manualReview ? decryptOtpCode(claim.code_encrypted) : null };
  if (claim) return { ok: false, retryAfter: claim.retry_after };
  if (manualReview) return { ok: false, error: expiredError };

  const active = await sql`
    SELECT token FROM signup_otps
    WHERE token = ${normalizedToken}
      AND email = ${normalizedEmail}
      AND phone = ${normalizedPhone}
      AND turnstile_verified
      AND consumed_at IS NULL
      AND expires_at > NOW()
  `;
  return active.length
    ? { ok: false, error: 'Code de validation incorrect.' }
    : { ok: false, error: expiredError };
}

export function requireEnv(name) {
  const value = String(process.env[name] || '').trim();
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}

export function isFrenchCountry(code) {
  return new Set(['FR', 'GP', 'MQ', 'RE', 'GF', 'YT', 'PM', 'BL', 'MF', 'WF', 'PF', 'NC', 'TF'])
    .has(String(code || '').toUpperCase());
}
