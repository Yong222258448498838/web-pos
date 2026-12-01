#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const QRCode = require('qrcode');
const { BakongKHQR, khqrData, IndividualInfo } = require('bakong-khqr');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const HTML_PATH = path.resolve(__dirname, '..', 'index.html');
const FORM_ENDPOINT = '/api/public/billing/leads';
const KHQR_ENDPOINT = '/api/public/billing/khqr';

function envString(name, fallback = '') {
  const value = process.env[name];
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

const accountId = envString('BAKONG_ACCOUNT_USERNAME', 'samnang_sokhorn@trmc');
const accountName = envString('BAKONG_ACCOUNT_NAME', 'samnang sokhorn');
const accountNumber = envString('BAKONG_ACCOUNT_NUMBER', '855718086510').replace(/[^\d+]/g, '');
const merchantCity = envString('BAKONG_MERCHANT_CITY', 'Phnom Penh');
const phone = envString('APPLY_PHONE', '+855 71 808 6510');
const whatsapp = envString('APPLY_WHATSAPP_NUMBER', '855718086510');
const telegram = envString('APPLY_TELEGRAM_HANDLE', 'samnang_sokhorn');

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function generateStaticQrSvg() {
  const info = new IndividualInfo(accountId, accountName, merchantCity, {
    currency: khqrData.currency.usd,
    mobileNumber: accountNumber || undefined,
    storeLabel: 'VoPOS',
    terminalLabel: 'Web',
    merchantCategoryCode: '5999'
  });
  const generated = new BakongKHQR().generateIndividual(info);

  if (!generated || generated.status?.code !== 0 || !generated.data?.qr || !generated.data?.md5) {
    const detail = generated?.status?.message || 'Unknown bakong-khqr error';
    throw new Error(`Unable to generate the static Bakong KHQR: ${detail}`);
  }

  const verification = BakongKHQR.verify(generated.data.qr);
  if (!verification.isValid) {
    throw new Error('The generated static Bakong KHQR failed CRC verification.');
  }

  const rawSvg = await QRCode.toString(generated.data.qr, {
    type: 'svg',
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 320,
    color: { dark: '#0F172A', light: '#FFFFFF' }
  });

  return {
    svg: rawSvg.replace(/^<\?xml[^>]*\?>\s*/i, '').trim(),
    qr: generated.data.qr,
    md5: generated.data.md5
  };
}

function replaceMetaContent(html, name, value) {
  const pattern = new RegExp(`<meta\\s+name="${name}"\\s+content="[^"]*"\\s*>`, 'i');
  if (!pattern.test(html)) {
    throw new Error(`Could not find the ${name} meta tag in index.html.`);
  }
  return html.replace(pattern, `<meta name="${name}" content="${value}">`);
}

async function main() {
  if (!fs.existsSync(HTML_PATH)) {
    throw new Error(`index.html was not found at ${HTML_PATH}`);
  }

  let html = fs.readFileSync(HTML_PATH, 'utf8');
  const original = html;
  const replacements = {
    '[YOUR_PHONE]': phone,
    '[YOUR_WHATSAPP_NUMBER]': whatsapp,
    '[YOUR_TELEGRAM_HANDLE]': telegram,
    '[YOUR_BAKONG_ACCOUNT_ID]': accountId
  };

  for (const [from, to] of Object.entries(replacements)) {
    html = html.split(from).join(to);
  }

  const qr = await generateStaticQrSvg();
  const staticQrMarkup = [
    '<!-- BAKONG_STATIC_QR_START -->',
    `            <div class="bakong-qr-placeholder" role="img" aria-label="Bakong KHQR code for ${escapeHtml(accountId)}">`,
    `              ${qr.svg}`,
    '            </div>',
    '            <!-- BAKONG_STATIC_QR_END -->'
  ].join('\n');

  const markerPattern = /<!-- BAKONG_STATIC_QR_START -->[\s\S]*?<!-- BAKONG_STATIC_QR_END -->/;
  if (markerPattern.test(html)) {
    html = html.replace(markerPattern, staticQrMarkup);
  } else {
    html = html.split('[INSERT_YOUR_BAKONG_KHQR_IMAGE_OR_SVG]').join(qr.svg);
  }

  html = replaceMetaContent(html, 'form-endpoint', FORM_ENDPOINT);
  html = replaceMetaContent(html, 'khqr-endpoint', KHQR_ENDPOINT);

  const htmlOutsideComments = html.replace(/<!--[\s\S]*?-->/g, '');
  const remaining = [
    '[YOUR_PHONE]',
    '[YOUR_WHATSAPP_NUMBER]',
    '[YOUR_TELEGRAM_HANDLE]',
    '[YOUR_BAKONG_ACCOUNT_ID]',
    '[INSERT_YOUR_BAKONG_KHQR_IMAGE_OR_SVG]'
  ].filter((token) => htmlOutsideComments.includes(token));

  if (remaining.length) {
    throw new Error(`Placeholder replacement incomplete: ${remaining.join(', ')}`);
  }

  if (html === original) {
    console.log('No changes were necessary; index.html is already up to date.');
    return;
  }

  const tempPath = `${HTML_PATH}.tmp-${process.pid}`;
  fs.writeFileSync(tempPath, html, 'utf8');
  try {
    fs.renameSync(tempPath, HTML_PATH);
  } catch {
    fs.copyFileSync(tempPath, HTML_PATH);
    fs.rmSync(tempPath, { force: true });
  }

  console.log('VoPOS placeholders applied.');
  console.log(`  Form endpoint: ${FORM_ENDPOINT}`);
  console.log(`  KHQR endpoint: ${KHQR_ENDPOINT}`);
  console.log(`  Phone: ${phone}`);
  console.log(`  WhatsApp: ${whatsapp}`);
  console.log(`  Telegram: ${telegram}`);
  console.log(`  Bakong account: ${accountId}`);
  console.log(`  Static QR MD5: ${qr.md5}`);
  console.log(`  Updated: ${HTML_PATH}`);
}

main().catch((error) => {
  console.error(`[apply-vopos-placeholders] ${error.message}`);
  process.exitCode = 1;
});
