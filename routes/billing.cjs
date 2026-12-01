'use strict';

const path = require('node:path');
const express = require('express');
const crypto = require('node:crypto');
const QRCode = require('qrcode');
const { BakongKHQR, khqrData, IndividualInfo } = require('bakong-khqr');
const { Pool } = require('pg');

require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const router = express.Router();

/* -------------------------------------------------------------------------
   Configuration
   ------------------------------------------------------------------------- */
const ALLOWED_BAKONG_STATUSES = new Set(['PAID', 'PENDING', 'EXPIRED', 'NOT_FOUND']);
const MAX_AMOUNT_CENTS = 10_000_000; // USD 100,000.00
const MAX_MODULES = 30;

const PRICING = Object.freeze({
  simpleBaseCents: 500,
  monthlyBaseCents: 1_500,
  yearlyAllInCents: 49_900,
  addOns: {
    qr: 1_000,
    menu: 500,
    cost: 1_000,
    postPerUser: 500
  }
});

function envString(name, fallback = '') {
  const value = process.env[name];
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function envInt(name, fallback, min, max) {
  const parsed = Number.parseInt(envString(name, ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function envBool(name, fallback = false) {
  const value = envString(name, '').toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  return fallback;
}

const config = Object.freeze({
  accountName: envString('BAKONG_ACCOUNT_NAME', 'samnang sokhorn').slice(0, 25),
  accountNumber: envString('BAKONG_ACCOUNT_NUMBER', '855718086510').replace(/[^\d+]/g, ''),
  accountUsername: envString('BAKONG_ACCOUNT_USERNAME', 'samnang_sokhorn@trmc'),
  token: envString('BAKONG_TOKEN', ''),
  devBaseUrl: envString('BAKONG_DEV_BASE_API_URL', 'https://sit-api-bakong.nbc.gov.kh').replace(/\/+$/, ''),
  prodBaseUrl: envString('BAKONG_PROD_BASE_API_URL', 'https://api-bakong.nbc.gov.kh').replace(/\/+$/, ''),
  bakongEnv: envString('BAKONG_ENV', 'sandbox').toLowerCase(),
  productionEnabled: envBool('BAKONG_PRODUCTION_ENABLED', false) && envString('BAKONG_ENV', 'sandbox').toLowerCase() === 'production',
  merchantCity: envString('BAKONG_MERCHANT_CITY', 'Phnom Penh').slice(0, 15),
  sessionTtlMs: envInt('BILLING_SESSION_TTL_MS', 15 * 60 * 1000, 60 * 1000, 24 * 60 * 60 * 1000),
  statusTimeoutMs: envInt('BAKONG_STATUS_TIMEOUT_MS', 8_000, 1_000, 30_000),
  khqrRateWindowMs: envInt('KHQR_RATE_LIMIT_WINDOW_MS', 15 * 60 * 1000, 10_000, 24 * 60 * 60 * 1000),
  khqrRateMax: envInt('KHQR_RATE_LIMIT_MAX', 60, 1, 10_000),
  leadRateWindowMs: envInt('LEAD_RATE_LIMIT_WINDOW_MS', 15 * 60 * 1000, 10_000, 24 * 60 * 60 * 1000),
  leadRateMax: envInt('LEAD_RATE_LIMIT_MAX', 30, 1, 10_000),
  databaseUrl: envString('DATABASE_URL', ''),
  databaseSsl: envBool('DATABASE_SSL', false),
  databaseSslRejectUnauthorized: envBool('DATABASE_SSL_REJECT_UNAUTHORIZED', true),
  telegramBotToken: envString('TELEGRAM_BOT_TOKEN', ''),
  telegramChatId: envString('TELEGRAM_CHAT_ID', ''),
  crmWebhookUrl: envString('CRM_WEBHOOK_URL', ''),
  crmWebhookSecret: envString('CRM_WEBHOOK_SECRET', ''),
  simulatedStatus: (() => {
    const value = envString('BAKONG_SIMULATED_STATUS', 'PENDING').toUpperCase();
    return ALLOWED_BAKONG_STATUSES.has(value) ? value : 'PENDING';
  })()
});

// With the production flag off, never use the live Bakong base URL.
const gatewayBaseUrl = config.productionEnabled ? config.prodBaseUrl : config.devBaseUrl;
const gatewayEnabled = Boolean(config.token && gatewayBaseUrl);

/* -------------------------------------------------------------------------
   Errors and response helpers
   ------------------------------------------------------------------------- */
class PublicApiError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.name = 'PublicApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function centsToUsd(cents) {
  return Math.round(cents) / 100;
}

function cleanString(value, maxLength = 200) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLength);
}

function readInteger(value, min, max) {
  if (typeof value === 'string' && !/^-?\d+$/.test(value.trim())) return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

function parseCents(value) {
  const numeric = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  if (!Number.isFinite(numeric) || numeric <= 0) {
    throw new PublicApiError(400, 'INVALID_AMOUNT', 'totalUsd must be a positive number.');
  }
  const exactCents = numeric * 100;
  const cents = Math.round(exactCents);
  if (Math.abs(exactCents - cents) > 1e-7) {
    throw new PublicApiError(400, 'INVALID_AMOUNT_PRECISION', 'totalUsd may have at most two decimal places.');
  }
  if (cents <= 0 || cents > MAX_AMOUNT_CENTS) {
    throw new PublicApiError(400, 'INVALID_AMOUNT', 'totalUsd is outside the supported range.');
  }
  return cents;
}

function normalizeModules(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new PublicApiError(400, 'INVALID_MODULES', 'modules must be an array of strings.');
  }
  if (value.length > MAX_MODULES) {
    throw new PublicApiError(400, 'INVALID_MODULES', `No more than ${MAX_MODULES} modules may be submitted.`);
  }
  const modules = value.map((moduleName) => {
    if (typeof moduleName !== 'string') {
      throw new PublicApiError(400, 'INVALID_MODULES', 'Each module must be a string.');
    }
    const cleaned = moduleName.trim().slice(0, 80);
    if (!cleaned) {
      throw new PublicApiError(400, 'INVALID_MODULES', 'Module names cannot be empty.');
    }
    return cleaned;
  });
  return Array.from(new Set(modules));
}

function expectedMonthlyCents(outlets, users, modules) {
  const haystack = modules.join(' ').toLowerCase();
  let cents = PRICING.monthlyBaseCents * outlets;
  if (/qr\s*code\s*payment|\bqr\b/.test(haystack)) cents += PRICING.addOns.qr;
  if (/e-?menu/.test(haystack)) cents += PRICING.addOns.menu;
  if (/cost\s*management/.test(haystack)) cents += PRICING.addOns.cost;
  if (/post\s*of\s*order/.test(haystack) && users > 0) cents += PRICING.addOns.postPerUser * users;
  return cents;
}

function validateOrderPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new PublicApiError(400, 'INVALID_BODY', 'A JSON object is required.');
  }
  const plan = cleanString(body.plan, 80);
  if (!plan) throw new PublicApiError(400, 'INVALID_PLAN', 'plan must be a non-empty string.');
  const planType = /simple/i.test(plan)
    ? 'simple'
    : /yearly/i.test(plan)
      ? 'yearly'
      : /monthly/i.test(plan)
        ? 'monthly'
        : null;
  if (!planType) throw new PublicApiError(400, 'INVALID_PLAN', 'plan must identify a Simple, Monthly, or Yearly plan.');

  const outlets = readInteger(body.outlets, 1, 50);
  if (outlets === null) {
    throw new PublicApiError(400, 'INVALID_OUTLETS', 'outlets must be an integer from 1 to 50.');
  }

  let users = 0;
  if (body.users !== undefined && body.users !== null && body.users !== '') {
    const parsedUsers = readInteger(body.users, 0, 20);
    if (parsedUsers === null) {
      throw new PublicApiError(400, 'INVALID_USERS', 'users must be an integer from 0 to 20.');
    }
    users = parsedUsers;
  }

  const modules = normalizeModules(body.modules);
  const clientCents = parseCents(body.totalUsd);
  const expectedCents = planType === 'simple'
    ? PRICING.simpleBaseCents * outlets
    : planType === 'yearly'
      ? PRICING.yearlyAllInCents * outlets
      : expectedMonthlyCents(outlets, users, modules);

  if (clientCents !== expectedCents) {
    throw new PublicApiError(400, 'PRICE_MISMATCH', 'The submitted total does not match the current VoPOS price book.', {
      expectedTotalUsd: centsToUsd(expectedCents)
    });
  }

  return {
    plan,
    planType,
    outlets,
    users: planType === 'monthly' ? users : null,
    modules,
    totalCents: expectedCents,
    totalUsd: centsToUsd(expectedCents)
  };
}

function isLikelyEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value);
}

function normalizeLeadOutlets(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (['1', '2-5', '6+'].includes(trimmed)) return trimmed;
  }
  const numeric = readInteger(value, 1, 50);
  return numeric === null ? null : numeric;
}

function hasHoneypotValue(body) {
  const fields = ['company_website', 'bakong_website', 'website', 'honeypot', '_gotcha'];
  return fields.some((field) => {
    const value = body[field];
    if (value === undefined || value === null) return false;
    return typeof value === 'string' ? value.trim().length > 0 : Boolean(value);
  });
}

function validateLeadPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new PublicApiError(400, 'INVALID_BODY', 'A JSON object is required.');
  }
  if (hasHoneypotValue(body)) {
    throw new PublicApiError(400, 'HONEYPOT_TRIGGERED', 'The request was rejected.');
  }

  const explicitType = cleanString(body.type, 40);
  if (explicitType && !['bakong_payment_confirmation', 'demo_request'].includes(explicitType)) {
    throw new PublicApiError(400, 'INVALID_LEAD_TYPE', 'Unknown lead type.');
  }
  const type = explicitType || (cleanString(body.reference, 80) ? 'bakong_payment_confirmation' : 'demo_request');

  const business = cleanString(body.business, 120);
  if (business.length < 2) throw new PublicApiError(400, 'INVALID_BUSINESS', 'business is required.');
  const contact = cleanString(body.contact, 160);
  if (contact.length < 2) throw new PublicApiError(400, 'INVALID_CONTACT', 'contact is required.');
  const email = cleanString(body.email, 254).toLowerCase();
  if (!isLikelyEmail(email)) throw new PublicApiError(400, 'INVALID_EMAIL', 'A valid email is required.');

  const plan = cleanString(body.plan, 80) || null;
  let outlets = null;
  if (body.outlets !== undefined && body.outlets !== null && body.outlets !== '') {
    outlets = normalizeLeadOutlets(body.outlets);
    if (outlets === null) throw new PublicApiError(400, 'INVALID_OUTLETS', 'outlets is invalid.');
  }

  let users = null;
  if (body.users !== undefined && body.users !== null && body.users !== '') {
    users = readInteger(body.users, 0, 20);
    if (users === null) throw new PublicApiError(400, 'INVALID_USERS', 'users is invalid.');
  }

  const modules = normalizeModules(body.modules);
  let totalCents = null;
  if (body.totalUsd !== undefined && body.totalUsd !== null && body.totalUsd !== '') {
    totalCents = parseCents(body.totalUsd);
  }

  const reference = cleanString(body.reference, 80);
  if (type === 'bakong_payment_confirmation') {
    if (!reference) throw new PublicApiError(400, 'INVALID_REFERENCE', 'reference is required for a payment confirmation.');
    if (totalCents === null) throw new PublicApiError(400, 'INVALID_AMOUNT', 'totalUsd is required for a payment confirmation.');
  }

  const submittedAtRaw = cleanString(body.submittedAt, 60);
  const submittedAt = submittedAtRaw && !Number.isNaN(Date.parse(submittedAtRaw))
    ? new Date(submittedAtRaw).toISOString()
    : new Date().toISOString();

  return {
    type,
    plan,
    outlets,
    users,
    modules,
    totalCents,
    totalUsd: totalCents === null ? null : centsToUsd(totalCents),
    business,
    owner: cleanString(body.owner, 120) || null,
    contact,
    email,
    reference: reference || null,
    paymentMethod: cleanString(body.paymentMethod, 80) || (type === 'bakong_payment_confirmation' ? 'Bakong KHQR' : null),
    page: cleanString(body.page, 2048) || null,
    message: cleanString(body.message, 2000) || null,
    submittedAt
  };
}

/* -------------------------------------------------------------------------
   In-memory + optional PostgreSQL storage
   ------------------------------------------------------------------------- */
const memorySessions = new Map();
let pool = null;
let schemaPromise = null;

if (config.databaseUrl) {
  pool = new Pool({
    connectionString: config.databaseUrl,
    max: 5,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    ssl: config.databaseSsl
      ? { rejectUnauthorized: config.databaseSslRejectUnauthorized }
      : undefined
  });
  pool.on('error', (error) => {
    console.error('[billing] PostgreSQL pool error:', error.message);
  });
}

async function ensureSchema() {
  if (!pool) return false;
  if (!schemaPromise) {
    schemaPromise = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS vopos_billing_sessions (
          reference_id VARCHAR(40) PRIMARY KEY,
          md5 CHAR(32) NOT NULL,
          total_cents INTEGER NOT NULL,
          currency CHAR(3) NOT NULL DEFAULT 'USD',
          status VARCHAR(24) NOT NULL DEFAULT 'PENDING',
          order_payload JSONB NOT NULL,
          qr_payload TEXT NOT NULL,
          expires_at TIMESTAMPTZ NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          paid_at TIMESTAMPTZ
        )
      `);
      await pool.query('CREATE INDEX IF NOT EXISTS vopos_billing_sessions_md5_idx ON vopos_billing_sessions (md5)');
      await pool.query('CREATE INDEX IF NOT EXISTS vopos_billing_sessions_expiry_idx ON vopos_billing_sessions (expires_at)');
      await pool.query(`
        CREATE TABLE IF NOT EXISTS vopos_leads (
          id UUID PRIMARY KEY,
          type VARCHAR(40) NOT NULL,
          business VARCHAR(120) NOT NULL,
          email VARCHAR(254) NOT NULL,
          reference_id VARCHAR(80),
          payload JSONB NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      await pool.query('CREATE INDEX IF NOT EXISTS vopos_leads_created_idx ON vopos_leads (created_at DESC)');
      return true;
    })().catch((error) => {
      console.error('[billing] PostgreSQL schema initialization failed:', error.message);
      // Retry after a minute without crashing billing requests.
      const retry = setTimeout(() => { schemaPromise = null; }, 60_000);
      retry.unref?.();
      return false;
    });
  }
  return schemaPromise;
}

function trimMemorySessions() {
  if (memorySessions.size <= 5_000) return;
  const entries = Array.from(memorySessions.entries()).sort(
    (a, b) => new Date(a[1].createdAt).getTime() - new Date(b[1].createdAt).getTime()
  );
  for (const [referenceId] of entries.slice(0, memorySessions.size - 4_000)) {
    memorySessions.delete(referenceId);
  }
}

function sessionFromRow(row) {
  return {
    referenceId: row.reference_id,
    md5: row.md5,
    totalCents: Number(row.total_cents),
    currency: row.currency,
    status: row.status,
    order: row.order_payload,
    qrPayload: row.qr_payload,
    expiresAt: new Date(row.expires_at),
    createdAt: new Date(row.created_at),
    paidAt: row.paid_at ? new Date(row.paid_at) : null
  };
}

async function saveSession(session) {
  memorySessions.set(session.referenceId, session);
  trimMemorySessions();
  if (!pool || !(await ensureSchema())) return;
  try {
    await pool.query(
      `INSERT INTO vopos_billing_sessions
        (reference_id, md5, total_cents, currency, status, order_payload, qr_payload, expires_at, created_at, updated_at, paid_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, NOW(), $10)
       ON CONFLICT (reference_id) DO UPDATE SET
         md5 = EXCLUDED.md5,
         total_cents = EXCLUDED.total_cents,
         currency = EXCLUDED.currency,
         status = EXCLUDED.status,
         order_payload = EXCLUDED.order_payload,
         qr_payload = EXCLUDED.qr_payload,
         expires_at = EXCLUDED.expires_at,
         updated_at = NOW(),
         paid_at = EXCLUDED.paid_at`,
      [
        session.referenceId,
        session.md5,
        session.totalCents,
        session.currency,
        session.status,
        JSON.stringify(session.order),
        session.qrPayload,
        session.expiresAt,
        session.createdAt,
        session.paidAt || null
      ]
    );
  } catch (error) {
    console.error('[billing] Could not persist billing session:', error.message);
  }
}

async function getSession(referenceId) {
  if (memorySessions.has(referenceId)) return memorySessions.get(referenceId);
  if (!pool || !(await ensureSchema())) return null;
  try {
    const result = await pool.query('SELECT * FROM vopos_billing_sessions WHERE reference_id = $1', [referenceId]);
    if (!result.rows.length) return null;
    const session = sessionFromRow(result.rows[0]);
    memorySessions.set(referenceId, session);
    return session;
  } catch (error) {
    console.error('[billing] Could not read billing session:', error.message);
    return null;
  }
}

async function updateSessionStatus(referenceId, status) {
  const session = memorySessions.get(referenceId) || (await getSession(referenceId));
  if (!session) return null;
  session.status = status;
  session.updatedAt = new Date();
  if (status === 'PAID') session.paidAt = new Date();
  memorySessions.set(referenceId, session);
  if (pool && (await ensureSchema())) {
    try {
      await pool.query(
        'UPDATE vopos_billing_sessions SET status = $1, updated_at = NOW(), paid_at = CASE WHEN $1 = \'PAID\' THEN NOW() ELSE paid_at END WHERE reference_id = $2',
        [status, referenceId]
      );
    } catch (error) {
      console.error('[billing] Could not update billing session:', error.message);
    }
  }
  return session;
}

async function saveLeadRecord(record) {
  if (!pool || !(await ensureSchema())) return;
  try {
    await pool.query(
      `INSERT INTO vopos_leads (id, type, business, email, reference_id, payload)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [record.id, record.type, record.business, record.email, record.reference, JSON.stringify(record)]
    );
  } catch (error) {
    console.error('[billing] Could not persist lead:', error.message);
  }
}

const sessionCleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [referenceId, session] of memorySessions.entries()) {
    if (new Date(session.expiresAt).getTime() <= now) memorySessions.delete(referenceId);
  }
}, 60_000);
sessionCleanupTimer.unref?.();

const databaseCleanupTimer = setInterval(async () => {
  if (!pool || !(await ensureSchema())) return;
  try {
    await pool.query("DELETE FROM vopos_billing_sessions WHERE expires_at < NOW() - INTERVAL '1 day'");
  } catch (error) {
    console.error('[billing] Session cleanup failed:', error.message);
  }
}, 15 * 60_000);
databaseCleanupTimer.unref?.();

/* -------------------------------------------------------------------------
   Rate limiting
   ------------------------------------------------------------------------- */
function createRateLimiter({ name, windowMs, max }) {
  const buckets = new Map();
  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of buckets.entries()) {
      if (bucket.resetAt <= now) buckets.delete(key);
    }
  }, Math.max(30_000, Math.min(windowMs, 5 * 60_000)));
  cleanup.unref?.();

  return function rateLimiter(req, res, next) {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const key = `${name}:${ip}`;
    const now = Date.now();
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;
    const remaining = Math.max(0, max - bucket.count);
    res.set('X-RateLimit-Limit', String(max));
    res.set('X-RateLimit-Remaining', String(remaining));
    res.set('X-RateLimit-Reset', String(Math.ceil(bucket.resetAt / 1000)));
    if (bucket.count > max) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((bucket.resetAt - now) / 1000))));
      return res.status(429).json({
        success: false,
        error: 'RATE_LIMITED',
        message: 'Too many requests. Please wait and try again.'
      });
    }
    next();
  };
}

const khqrRateLimiter = createRateLimiter({
  name: 'khqr',
  windowMs: config.khqrRateWindowMs,
  max: config.khqrRateMax
});
const leadRateLimiter = createRateLimiter({
  name: 'leads',
  windowMs: config.leadRateWindowMs,
  max: config.leadRateMax
});

router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  res.set('Pragma', 'no-cache');
  next();
});

/* -------------------------------------------------------------------------
   KHQR generation and status
   ------------------------------------------------------------------------- */
function makeReferenceId() {
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `VOPOS-${date}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
}

async function createUniqueReferenceId() {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const referenceId = makeReferenceId();
    if (!(await getSession(referenceId))) return referenceId;
  }
  throw new PublicApiError(500, 'REFERENCE_ERROR', 'Unable to allocate a unique payment reference.');
}

function validateBakongConfiguration() {
  if (!config.accountUsername.includes('@') || config.accountUsername.length > 32) {
    throw new PublicApiError(503, 'BAKONG_NOT_CONFIGURED', 'Bakong account configuration is incomplete.');
  }
  if (!config.accountName || config.accountName.length > 25) {
    throw new PublicApiError(503, 'BAKONG_NOT_CONFIGURED', 'Bakong merchant name configuration is invalid.');
  }
}

async function generateKhqr(order, referenceId, expiresAt) {
  validateBakongConfiguration();
  const optionalData = {
    currency: khqrData.currency.usd,
    amount: centsToUsd(order.totalCents),
    billNumber: referenceId,
    mobileNumber: config.accountNumber || undefined,
    storeLabel: 'VoPOS',
    terminalLabel: 'Web',
    purposeOfTransaction: 'VoPOS subscription',
    expirationTimestamp: expiresAt.getTime(),
    merchantCategoryCode: '5999'
  };

  let generated;
  try {
    const info = new IndividualInfo(
      config.accountUsername,
      config.accountName,
      config.merchantCity,
      optionalData
    );
    generated = new BakongKHQR().generateIndividual(info);
  } catch (error) {
    throw new PublicApiError(500, 'KHQR_GENERATION_FAILED', 'Could not generate the Bakong KHQR payload.');
  }

  if (!generated || generated.status?.code !== 0 || !generated.data?.qr || !generated.data?.md5) {
    throw new PublicApiError(500, 'KHQR_GENERATION_FAILED', 'Could not generate the Bakong KHQR payload.');
  }

  const qrPayload = generated.data.qr;
  const md5 = generated.data.md5;
  const verification = BakongKHQR.verify(qrPayload);
  if (!verification.isValid) {
    throw new PublicApiError(500, 'KHQR_GENERATION_FAILED', 'The generated KHQR payload failed validation.');
  }

  let qrSvg;
  try {
    const rawSvg = await QRCode.toString(qrPayload, {
      type: 'svg',
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 320,
      color: { dark: '#0F172A', light: '#FFFFFF' }
    });
    qrSvg = rawSvg.replace(/^<\?xml[^>]*\?>\s*/i, '').trim();
  } catch (error) {
    throw new PublicApiError(500, 'KHQR_GENERATION_FAILED', 'Could not render the Bakong KHQR image.');
  }

  return { qrPayload, md5, qrSvg };
}

function simulatedStatusResponse() {
  if (config.simulatedStatus === 'PAID') return { status: 'PAID' };
  if (config.simulatedStatus === 'EXPIRED') return { status: 'EXPIRED' };
  if (config.simulatedStatus === 'NOT_FOUND') return { status: 'NOT_FOUND' };
  return { status: 'PENDING', message: 'Sandbox verification is pending.' };
}

function extractUpstreamMessage(data) {
  if (!data || typeof data !== 'object') return '';
  return [data.responseMessage, data.message, data.errorCode, data.data?.message]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

async function queryBakongTransaction(session) {
  if (!gatewayEnabled) {
    const simulated = simulatedStatusResponse();
    if (simulated.status === 'PAID') await updateSessionStatus(session.referenceId, 'PAID');
    if (simulated.status === 'EXPIRED') await updateSessionStatus(session.referenceId, 'EXPIRED');
    return simulated;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.statusTimeoutMs);
  let response;
  try {
    response = await fetch(`${gatewayBaseUrl}/v1/check_transaction_by_md5`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({ md5: session.md5 }),
      signal: controller.signal
    });
  } catch (error) {
    console.warn('[billing] Bakong status check unavailable:', error.name === 'AbortError' ? 'timeout' : 'network error');
    return { status: 'PENDING', message: 'Verification in progress' };
  } finally {
    clearTimeout(timeout);
  }

  let data = null;
  try {
    const text = await response.text();
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }

  const upstreamMessage = extractUpstreamMessage(data);
  if (response.status === 404 || /not[\s_-]*found|could not be found/.test(upstreamMessage)) {
    return { status: 'NOT_FOUND' };
  }

  if (!response.ok) {
    console.warn('[billing] Bakong status check returned HTTP', response.status);
    return { status: 'PENDING', message: 'Verification in progress' };
  }

  if (!data || data.responseCode !== 0 || data.errorCode) {
    if (/expired/.test(upstreamMessage)) return { status: 'EXPIRED' };
    return { status: 'PENDING', message: 'Verification in progress' };
  }

  const transaction = data.data;
  if (!transaction) return { status: 'PENDING', message: 'Verification in progress' };

  const transactionCurrency = cleanString(String(transaction.currency ?? ''), 10).toUpperCase();
  if (transactionCurrency && !['USD', '840'].includes(transactionCurrency)) {
    console.warn('[billing] Ignoring Bakong transaction with unexpected currency.');
    return { status: 'PENDING', message: 'Verification in progress' };
  }

  if (transaction.amount !== undefined && transaction.amount !== null) {
    const paidCents = Math.round(Number(transaction.amount) * 100);
    if (!Number.isFinite(paidCents) || paidCents !== session.totalCents) {
      console.warn('[billing] Ignoring Bakong transaction with amount mismatch.');
      return { status: 'PENDING', message: 'Verification in progress' };
    }
  }

  await updateSessionStatus(session.referenceId, 'PAID');
  return { status: 'PAID' };
}

function handleKhqrRequest(req, res, next) {
  (async () => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new PublicApiError(400, 'INVALID_BODY', 'A JSON object is required.');
    }

    if (body.action === 'status') {
      const referenceId = cleanString(body.referenceId, 80);
      if (!referenceId) throw new PublicApiError(400, 'INVALID_REFERENCE', 'referenceId is required.');

      const session = await getSession(referenceId);
      if (!session) return res.status(200).json({ status: 'NOT_FOUND' });

      if (session.status === 'PAID') return res.status(200).json({ status: 'PAID' });
      if (new Date(session.expiresAt).getTime() <= Date.now()) {
        await updateSessionStatus(referenceId, 'EXPIRED');
        return res.status(200).json({ status: 'EXPIRED' });
      }

      const status = await queryBakongTransaction(session);
      const normalized = ALLOWED_BAKONG_STATUSES.has(String(status.status).toUpperCase())
        ? String(status.status).toUpperCase()
        : 'PENDING';
      if (normalized === 'PAID') await updateSessionStatus(referenceId, 'PAID');
      if (normalized === 'EXPIRED') await updateSessionStatus(referenceId, 'EXPIRED');
      const payload = { status: normalized };
      if (status.message) payload.message = status.message;
      return res.status(200).json(payload);
    }

    if (body.action !== undefined && body.action !== 'create') {
      throw new PublicApiError(400, 'INVALID_ACTION', 'Unsupported billing action.');
    }

    const order = validateOrderPayload(body);
    const referenceId = await createUniqueReferenceId();
    const expiresAt = new Date(Date.now() + config.sessionTtlMs);
    const khqr = await generateKhqr(order, referenceId, expiresAt);

    const session = {
      referenceId,
      md5: khqr.md5,
      totalCents: order.totalCents,
      currency: 'USD',
      status: 'PENDING',
      order,
      qrPayload: khqr.qrPayload,
      expiresAt,
      createdAt: new Date(),
      paidAt: null
    };
    await saveSession(session);

    console.info('[billing] KHQR created', {
      referenceId,
      plan: order.plan,
      outlets: order.outlets,
      totalUsd: order.totalUsd,
      expiresAt: expiresAt.toISOString()
    });

    return res.status(200).json({
      referenceId,
      qrSvg: khqr.qrSvg,
      qrPayload: khqr.qrPayload,
      md5: khqr.md5
    });
  })().catch(next);
}

/* -------------------------------------------------------------------------
   Lead intake + optional notifications
   ------------------------------------------------------------------------- */
function formatAlertText(lead) {
  return [
    `VoPOS ${lead.type === 'bakong_payment_confirmation' ? 'payment confirmation' : 'demo request'}`,
    `Business: ${lead.business}`,
    lead.plan ? `Plan: ${lead.plan}` : null,
    lead.totalUsd !== null ? `Total: $${lead.totalUsd.toFixed(2)} USD` : null,
    lead.reference ? `Reference: ${lead.reference}` : null,
    `Contact: ${lead.contact}`,
    `Email: ${lead.email}`,
    lead.owner ? `Owner: ${lead.owner}` : null,
    `Received: ${lead.submittedAt}`
  ].filter(Boolean).join('\n');
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 5_000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

async function sendTelegramAlert(lead) {
  if (!config.telegramBotToken || !config.telegramChatId) return;
  try {
    const response = await fetchWithTimeout(
      `https://api.telegram.org/bot${config.telegramBotToken}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: config.telegramChatId,
          text: formatAlertText(lead),
          disable_web_page_preview: true
        })
      }
    );
    if (!response.ok) console.warn('[billing] Telegram alert failed with HTTP', response.status);
  } catch (error) {
    console.warn('[billing] Telegram alert failed:', error.name === 'AbortError' ? 'timeout' : 'network error');
  }
}

async function sendCrmWebhook(lead) {
  if (!config.crmWebhookUrl) return;
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (config.crmWebhookSecret) headers.Authorization = `Bearer ${config.crmWebhookSecret}`;
    const response = await fetchWithTimeout(config.crmWebhookUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(lead)
    });
    if (!response.ok) console.warn('[billing] CRM webhook failed with HTTP', response.status);
  } catch (error) {
    console.warn('[billing] CRM webhook failed:', error.name === 'AbortError' ? 'timeout' : 'network error');
  }
}

function notifyLead(lead) {
  const tasks = [];
  if (config.telegramBotToken && config.telegramChatId) tasks.push(sendTelegramAlert(lead));
  if (config.crmWebhookUrl) tasks.push(sendCrmWebhook(lead));
  if (!tasks.length) return;
  Promise.allSettled(tasks).then((results) => {
    const rejected = results.filter((result) => result.status === 'rejected');
    if (rejected.length) console.warn('[billing] One or more lead notifications failed.');
  });
}

function handleLeadRequest(req, res, next) {
  (async () => {
    const lead = validateLeadPayload(req.body);
    const id = crypto.randomUUID();
    const record = {
      id,
      ...lead,
      ip: req.ip || null,
      receivedAt: new Date().toISOString()
    };

    console.info('[billing] lead received', {
      id,
      type: lead.type,
      plan: lead.plan,
      reference: lead.reference,
      totalUsd: lead.totalUsd,
      business: lead.business
    });

    await saveLeadRecord(record);
    notifyLead(record);

    return res.status(200).json({ success: true, message: 'Lead received' });
  })().catch(next);
}

/* -------------------------------------------------------------------------
   Routes and local error boundary
   ------------------------------------------------------------------------- */
router.post('/khqr', khqrRateLimiter, handleKhqrRequest);
router.post('/leads', leadRateLimiter, handleLeadRequest);

router.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error instanceof PublicApiError) {
    return res.status(error.status).json({
      success: false,
      error: error.code,
      message: error.message,
      ...(error.details || {})
    });
  }
  console.error('[billing] Unhandled public billing error:', error.message);
  return res.status(500).json({
    success: false,
    error: 'INTERNAL_ERROR',
    message: 'Unable to process the billing request.'
  });
});

router.shutdown = async () => {
  clearInterval(sessionCleanupTimer);
  clearInterval(databaseCleanupTimer);
  if (pool) await pool.end().catch(() => {});
};

router.pricing = PRICING;
router.runtime = Object.freeze({
  gatewayEnabled,
  productionEnabled: config.productionEnabled,
  simulatedStatus: config.simulatedStatus,
  sessionTtlMs: config.sessionTtlMs
});
router._test = {
  validateOrderPayload,
  validateLeadPayload,
  expectedMonthlyCents,
  parseCents,
  cleanString,
  centsToUsd
};

module.exports = router;
