'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const app = require('../server.js');
const billingRouter = require('../routes/billing.cjs');

const {
  validateOrderPayload,
  validateLeadPayload,
  expectedMonthlyCents
} = billingRouter._test;

function startTestServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`
      });
    });
  });
}

function stopTestServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

test('expectedMonthlyCents matches modular add-on pricing', () => {
  assert.equal(expectedMonthlyCents(1, 0, ['Point of Sale (POS)']), 1500);
  assert.equal(
    expectedMonthlyCents(1, 1, [
      'Point of Sale (POS)',
      'Inventory Management',
      'Profit & Loss',
      'QR Code Payment',
      'E-Menu',
      'Cost Management',
      'Post of Order (1 user)'
    ]),
    4500
  );
  assert.equal(expectedMonthlyCents(3, 4, ['QR Code Payment', 'Post of Order (4 users)']), 7500);
});

test('validateOrderPayload accepts valid Monthly Custom and Yearly All-In orders', () => {
  const monthly = validateOrderPayload({
    plan: 'Monthly Custom',
    outlets: 2,
    users: 3,
    modules: ['Point of Sale (POS)', 'QR Code Payment', 'Post of Order (3 users)'],
    totalUsd: 55
  });
  assert.equal(monthly.planType, 'monthly');
  assert.equal(monthly.totalCents, 5500);
  assert.equal(monthly.users, 3);

  const simple = validateOrderPayload({
    plan: 'Simple POS',
    outlets: 3,
    users: null,
    modules: ['Point of Sale (POS)', 'Daily Sales Report'],
    totalUsd: 15
  });
  assert.equal(simple.planType, 'simple');
  assert.equal(simple.totalCents, 1500);
  assert.equal(simple.users, null);

  const yearly = validateOrderPayload({
    plan: 'Yearly All-In',
    outlets: 2,
    users: null,
    modules: ['Point of Sale (POS)', 'Inventory Management'],
    totalUsd: 998
  });
  assert.equal(yearly.planType, 'yearly');
  assert.equal(yearly.totalCents, 99800);
  assert.equal(yearly.users, null);
});

test('validateOrderPayload rejects tampered prices and out-of-bounds steppers', () => {
  assert.throws(
    () => validateOrderPayload({
      plan: 'Yearly All-In',
      outlets: 1,
      modules: ['Point of Sale (POS)'],
      totalUsd: 15
    }),
    (err) => err.code === 'PRICE_MISMATCH'
  );

  assert.throws(
    () => validateOrderPayload({
      plan: 'Monthly Custom',
      outlets: 0,
      users: 1,
      modules: ['Point of Sale (POS)'],
      totalUsd: 15
    }),
    (err) => err.code === 'INVALID_OUTLETS'
  );

  assert.throws(
    () => validateOrderPayload({
      plan: 'Monthly Custom',
      outlets: 1,
      users: 21,
      modules: ['Point of Sale (POS)'],
      totalUsd: 15
    }),
    (err) => err.code === 'INVALID_USERS'
  );
});

test('validateLeadPayload validates demo requests, Bakong confirmations, and honeypot', () => {
  const demo = validateLeadPayload({
    business: 'Riverside Café',
    owner: 'Sokha Chan',
    contact: '+855 71 808 6510',
    email: 'sokha@riverside.test',
    outlets: '2-5',
    plan: 'Yearly All-In'
  });
  assert.equal(demo.type, 'demo_request');

  const confirmation = validateLeadPayload({
    type: 'bakong_payment_confirmation',
    business: 'Riverside Café',
    contact: '@sokha',
    email: 'sokha@riverside.test',
    plan: 'Monthly Custom',
    outlets: 1,
    users: 1,
    totalUsd: 45,
    reference: '628419'
  });
  assert.equal(confirmation.type, 'bakong_payment_confirmation');
  assert.equal(confirmation.totalCents, 4500);

  assert.throws(
    () => validateLeadPayload({
      business: 'Bot Shop',
      contact: '1234567',
      email: 'bot@example.com',
      bakong_website: 'https://spam.example'
    }),
    (err) => err.code === 'HONEYPOT_TRIGGERED'
  );
});

test('HTTP API: /healthz, /, /api/public/billing/khqr, and /api/public/billing/leads', async (t) => {
  const { server, baseUrl } = await startTestServer();
  t.after(async () => {
    await stopTestServer(server);
    await billingRouter.shutdown?.();
  });

  // 1. Health check
  const healthRes = await fetch(`${baseUrl}/healthz`);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.status, 'ok');

  // 2. Landing page HTML & placeholder verification
  const htmlRes = await fetch(`${baseUrl}/`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.match(html, /<meta\s+name="form-endpoint"\s+content="\/api\/public\/billing\/leads">/i);
  assert.match(html, /<meta\s+name="khqr-endpoint"\s+content="\/api\/public\/billing\/khqr">/i);
  assert.match(html, /data-lang-btn="km"/);
  assert.equal(/swiftpos/i.test(html), false);
  const htmlOutsideComments = html.replace(/<!--[\s\S]*?-->/g, '');
  for (const token of ['[YOUR_PHONE]', '[YOUR_WHATSAPP_NUMBER]', '[YOUR_TELEGRAM_HANDLE]', '[YOUR_BAKONG_ACCOUNT_ID]', '[INSERT_YOUR_BAKONG_KHQR_IMAGE_OR_SVG]']) {
    assert.equal(htmlOutsideComments.includes(token), false, `Unexpected unreplaced token: ${token}`);
  }

  // 2b. /km route serves the bilingual page
  const kmRes = await fetch(`${baseUrl}/km`);
  assert.equal(kmRes.status, 200);
  assert.match(await kmRes.text(), /ខ្មែរ/);

  // 3. Create KHQR + poll status
  const khqrRes = await fetch(`${baseUrl}/api/public/billing/khqr`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      plan: 'Monthly Custom',
      outlets: 1,
      users: 1,
      modules: [
        'Point of Sale (POS)',
        'Inventory Management',
        'Profit & Loss',
        'QR Code Payment',
        'E-Menu',
        'Cost Management',
        'Post of Order (1 user)'
      ],
      totalUsd: 45
    })
  });
  assert.equal(khqrRes.status, 200);
  const khqrJson = await khqrRes.json();
  assert.ok(khqrJson.referenceId.startsWith('VOPOS-'));
  assert.ok(khqrJson.qrSvg.includes('<svg'));
  assert.ok(khqrJson.qrPayload.length > 20);
  assert.equal(khqrJson.md5.length, 32);

  const statusRes = await fetch(`${baseUrl}/api/public/billing/khqr`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'status', referenceId: khqrJson.referenceId })
  });
  assert.equal(statusRes.status, 200);
  const statusJson = await statusRes.json();
  assert.equal(statusJson.status, 'PENDING');

  const missingStatusRes = await fetch(`${baseUrl}/api/public/billing/khqr`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'status', referenceId: 'VOPOS-DOES-NOT-EXIST' })
  });
  assert.equal(missingStatusRes.status, 200);
  assert.equal((await missingStatusRes.json()).status, 'NOT_FOUND');

  // 3b. Create KHQR for $5/mo Simple POS plan
  const simpleKhqrRes = await fetch(`${baseUrl}/api/public/billing/khqr`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      plan: 'Simple POS',
      outlets: 1,
      users: null,
      modules: ['Point of Sale (POS)', 'Receipt Printing', 'Daily Sales Report'],
      totalUsd: 5
    })
  });
  assert.equal(simpleKhqrRes.status, 200);
  const simpleKhqrJson = await simpleKhqrRes.json();
  assert.ok(simpleKhqrJson.referenceId.startsWith('VOPOS-'));
  assert.ok(simpleKhqrJson.qrSvg.includes('<svg'));
  assert.ok(simpleKhqrJson.qrPayload.length > 20);
  assert.equal(simpleKhqrJson.md5.length, 32);

  // 4. Reject tampered total
  const badPriceRes = await fetch(`${baseUrl}/api/public/billing/khqr`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      plan: 'Yearly All-In',
      outlets: 1,
      users: null,
      modules: ['Point of Sale (POS)'],
      totalUsd: 1
    })
  });
  assert.equal(badPriceRes.status, 400);
  assert.equal((await badPriceRes.json()).error, 'PRICE_MISMATCH');

  // 5. Lead submission
  const leadRes = await fetch(`${baseUrl}/api/public/billing/leads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      business: 'Riverside Café',
      owner: 'Sokha Chan',
      contact: '+855 71 808 6510',
      email: 'sokha@riverside.test',
      outlets: '1',
      plan: 'Monthly Custom'
    })
  });
  assert.equal(leadRes.status, 200);
  assert.equal((await leadRes.json()).success, true);
});
