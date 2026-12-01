'use strict';

require('dotenv').config();

const path = require('node:path');
const express = require('express');
const billingRouter = require('./routes/billing.cjs');

const app = express();
const PORT = Number.parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';

app.disable('x-powered-by');

if (process.env.TRUST_PROXY) {
  const configured = process.env.TRUST_PROXY.trim().toLowerCase();
  if (['false', '0', 'no', 'off', ''].includes(configured)) {
    app.set('trust proxy', false);
  } else if (configured === 'true') {
    app.set('trust proxy', 1);
  } else if (/^\d+$/.test(configured)) {
    app.set('trust proxy', Number.parseInt(configured, 10));
  } else {
    app.set('trust proxy', process.env.TRUST_PROXY.trim());
  }
} else if (process.env.VERCEL === '1') {
  app.set('trust proxy', 1);
}

app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

app.use(express.json({ limit: '32kb', strict: true }));

app.get('/healthz', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    status: 'ok',
    service: 'vopos-billing',
    node: process.version
  });
});

app.use('/api/public/billing', billingRouter);

app.get('/robots.txt', (req, res) => {
  res.type('text/plain').sendFile(path.join(__dirname, 'robots.txt'));
});

app.get('/sitemap.xml', (req, res) => {
  res.type('application/xml').sendFile(path.join(__dirname, 'sitemap.xml'));
});

app.get('/bakong-logo.png', (req, res) => {
  res.set('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(__dirname, 'bakong-logo.png'));
});

const PUBLIC_BRAND_ASSETS = new Map([
  ['/favicon.ico', { file: 'favicon.ico', type: 'image/x-icon' }],
  ['/favicon.svg', { file: 'favicon.svg', type: 'image/svg+xml' }],
  ['/favicon-48x48.png', { file: 'favicon-48x48.png', type: 'image/png' }],
  ['/favicon-96x96.png', { file: 'favicon-96x96.png', type: 'image/png' }],
  ['/apple-touch-icon.png', { file: 'apple-touch-icon.png', type: 'image/png' }],
  ['/icon-192.png', { file: 'icon-192.png', type: 'image/png' }],
  ['/icon-512.png', { file: 'icon-512.png', type: 'image/png' }],
  ['/og-image.png', { file: 'og-image.png', type: 'image/png' }],
  ['/vopos-hardware-bundle.jpg', { file: 'vopos-hardware-bundle.jpg', type: 'image/jpeg' }],
  ['/site.webmanifest', { file: 'site.webmanifest', type: 'application/manifest+json' }]
]);

for (const [routePath, asset] of PUBLIC_BRAND_ASSETS.entries()) {
  app.get(routePath, (req, res, next) => {
    res.set('Cache-Control', 'public, max-age=86400');
    res.type(asset.type).sendFile(path.join(__dirname, asset.file), (error) => {
      if (error) next(error);
    });
  });
}

// The landing page is served from the same origin so the relative
// /api/public/billing/* endpoints configured in index.html just work.
app.get(['/', '/index.html', '/km'], (req, res, next) => {
  res.set('Cache-Control', 'no-store, max-age=0');
  res.sendFile(path.join(__dirname, 'index.html'), (error) => {
    if (error) next(error);
  });
});

app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({
      success: false,
      error: 'NOT_FOUND',
      message: 'The requested billing endpoint does not exist.'
    });
  }
  return res.status(404).type('text/plain').send('Not found');
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error.type === 'entity.parse.failed') {
    return res.status(400).json({
      success: false,
      error: 'INVALID_JSON',
      message: 'The request body is not valid JSON.'
    });
  }
  if (error.type === 'entity.too.large') {
    return res.status(413).json({
      success: false,
      error: 'PAYLOAD_TOO_LARGE',
      message: 'The request body is too large.'
    });
  }
  console.error('[server] Unhandled request error:', error.message);
  return res.status(500).json({
    success: false,
    error: 'INTERNAL_ERROR',
    message: 'Unable to process the request.'
  });
});

let server = null;

if (require.main === module) {
  server = app.listen(PORT, HOST, () => {
    console.info(`VoPOS server listening on http://${HOST}:${PORT}`);
    console.info(`Bakong production enabled: ${process.env.BAKONG_PRODUCTION_ENABLED === 'true'}`);
  });

  const shutdown = (signal) => {
    console.info(`Received ${signal}; shutting down.`);
    if (!server) process.exit(0);
    server.close(async () => {
      await billingRouter.shutdown?.();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

module.exports = app;
