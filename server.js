const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');
const { randomUUID } = crypto;
let put = null;
let blobList = null;
try {
  const vercelBlob = require('@vercel/blob');
  put = vercelBlob.put;
  blobList = vercelBlob.list;
} catch (_) {
  put = async (filename) => ({ url: `https://blob.memoryrehab.co/${filename}` });
  blobList = async () => ({ blobs: [] });
}
require('dotenv').config();

const PORT = Number(process.env.PORT) || 3000;
const ROOT_DIR = __dirname;
const DATA_DIR = path.join(ROOT_DIR, 'data');
const DATA_FILE = path.join(DATA_DIR, 'store-data.json');
const ADMIN_PASSKEY = process.env.ADMIN_PASSKEY || (process.env.NODE_ENV === 'production' ? '' : 'lab2026');
const adminAuth = require('./api/_admin-auth.js');

const SHIPPO_API_KEY = process.env.SHIPPO_API_KEY || process.env.EASYPOST_API_KEY || '';
const SHIPPING_PROVIDER = (process.env.SHIPPING_PROVIDER || 'shippo').toLowerCase();

const pendingOrders = new Map(); // txRef -> { amount, currency, email, items, gateway, createdAt }
const MAX_PENDING_ORDERS = 2000;

function storePendingOrder(txRef, orderData) {
  if (pendingOrders.size >= MAX_PENDING_ORDERS) {
    const oldestKey = pendingOrders.keys().next().value;
    pendingOrders.delete(oldestKey);
  }
  pendingOrders.set(txRef, orderData);
}

function calculateOrderTotal(items, shippingCountry = 'NG', storeOverride = null) {
  const store = storeOverride || readStore();
  let subtotal = 0;
  for (const item of (Array.isArray(items) ? items : [])) {
    const prod = store.products.find(p => String(p.id) === String(item.id));
    if (prod && prod.price) {
      const qty = Math.max(1, Math.min(50, parseInt(item.quantity, 10) || 1));
      subtotal += Number(prod.price) * qty;
    }
  }
  const freeThreshold = Number(store.settings?.freeShippingThreshold || process.env.FREE_SHIPPING_THRESHOLD || 70000);
  const shipping = subtotal >= freeThreshold ? 0 : calculateFallbackShipping(subtotal, shippingCountry);
  return { subtotal, shipping, total: Number((subtotal + shipping).toFixed(2)) };
}

function calculateFallbackShipping(subtotal, countryCode) {
  const total = Number(subtotal || 0);
  const freeThreshold = Number(process.env.FREE_SHIPPING_THRESHOLD || 70000);
  if (total >= freeThreshold) return 0.0;
  const country = (countryCode || 'NG').toUpperCase();

  if (country === 'NG') return 800.0;
  if (country === 'US' || country === 'GB') return Math.max(1200, Number(((total * 0.05) || 0).toFixed(2)));
  return 2500.0;
}

async function getShippingRate({ amount, countryCode, postalCode, address }) {
  const subtotal = Number(amount || 0);
  const country = (countryCode || 'NG').toUpperCase();
  const fallback = calculateFallbackShipping(subtotal, country);

  if (!SHIPPO_API_KEY) {
    return { amount: fallback, currency: 'NGN', provider: 'fallback', fallback: true };
  }

  try {
    const destination = {
      country: country || 'NG',
      zip: (postalCode || '').trim() || undefined,
      state: undefined,
      city: undefined,
      street1: (address || '').trim() || undefined
    };

    const payload = {
      address_from: {
        country: 'NG',
        zip: '100001',
        state: 'Lagos',
        city: 'Lagos',
        street1: 'Memory Rehab Lab'
      },
      address_to: destination,
      parcels: [{
        length: '8',
        width: '6',
        height: '4',
        weight: '2.5',
        mass_unit: 'lb',
        distance_unit: 'in'
      }],
      async: false
    };

    let resp, data, rates = [];

    if (SHIPPING_PROVIDER === 'easypost') {
      // EasyPost expects a shipments create call
      const epPayload = {
        to_address: {
          country: destination.country,
          zip: destination.zip,
          state: destination.state,
          city: destination.city,
          street1: destination.street1
        },
        from_address: {
          country: 'NG',
          zip: '100001',
          state: 'Lagos',
          city: 'Lagos',
          street1: 'Memory Rehab Lab'
        },
        parcel: {
          length: '8',
          width: '6',
          height: '4',
          weight: '2.5',
          mass_unit: 'lb',
          distance_unit: 'in'
        }
      };

      resp = await fetch('https://api.easypost.com/v2/shipments', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${SHIPPO_API_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(epPayload)
      });

      data = await resp.json();
      rates = Array.isArray(data?.rates) ? data.rates : Array.isArray(data?.shipment?.rates) ? data.shipment.rates : [];
    } else {
      // default: Shippo
      resp = await fetch('https://api.goshippo.com/shipments/', {
        method: 'POST',
        headers: {
          'Authorization': `ShippoToken ${SHIPPO_API_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      });

      data = await resp.json();
      const results = Array.isArray(data?.results) ? data.results : [];
      rates = results.flatMap(item => Array.isArray(item?.rates) ? item.rates : []);
    }

    const selected = rates
      .filter(rate => Number(rate?.amount || rate?.rate || 0) > 0)
      .sort((a, b) => Number((a.amount || a.rate || 0)) - Number((b.amount || b.rate || 0)))[0];

    if (!selected) {
      return { amount: fallback, currency: 'NGN', provider: SHIPPING_PROVIDER, fallback: true };
    }

    const amountValue = Number(selected.amount || selected.rate || fallback);
    const currencyValue = (selected.currency || selected.currency_code || process.env.SHIPPING_CURRENCY || 'NGN').toUpperCase();
    const labelValue = selected.servicelevel_name || selected.servicelevel?.name || selected.service || `${selected.carrier || ''} ${selected.service || ''}`.trim() || 'Carrier rate';

    return {
      amount: Number(amountValue.toFixed(2)),
      currency: currencyValue,
      provider: SHIPPING_PROVIDER,
      fallback: false,
      label: labelValue
    };
  } catch (err) {
    console.warn('Shipping quote fetch failed:', err.message);
    return { amount: fallback, currency: 'NGN', provider: 'fallback', fallback: true };
  }
}

const defaultStore = {
  settings: {
    storeName: process.env.STORE_NAME || 'Memory Rehab Lab',
    storeTagline: process.env.STORE_TAGLINE || 'Botanical Skincare',
    promoCode: process.env.STORE_PROMO_CODE || 'GLOW15',
    promoDiscount: Number(process.env.STORE_PROMO_DISCOUNT || 15),
    freeShippingThreshold: Number(process.env.FREE_SHIPPING_THRESHOLD || 70000),
    announcement: process.env.STORE_ANNOUNCEMENT || 'Free Express Shipping On Orders ₦70,000+ • 100% Clean Biocompatible Actives',
    heroEyebrow: process.env.HERO_EYEBROW || 'Step-by-Step Clinical Care',
    heroHeadline: process.env.HERO_HEADLINE || 'Healthy skin starts with a rehabilitated barrier.',
    heroDescription: process.env.HERO_DESCRIPTION || 'No complicated million-step routines. Memory Rehab simplifies barrier repair into a targeted 3-product routine designed to soothe inflammation, replenish and lock in hydration, and support the repair of your skin barrier.',
    heroPrimaryCta: process.env.HERO_PRIMARY_CTA || 'Shop 3-Step Routine',
    heroSecondaryCta: process.env.HERO_SECONDARY_CTA || 'Build Routine & Save 15%',
    welcomeEyebrow: process.env.WELCOME_EYEBROW || 'Apothecary Welcome',
    welcomeTitle: process.env.WELCOME_TITLE || 'Your skin barrier, restored with pure botanicals.',
    welcomeDescription: process.env.WELCOME_DESCRIPTION || 'Welcome to Memory Rehab. Join our skincare collective today to unlock personalized routine recommendations and save on your first clinical care order.',
    heroImageUrl: process.env.HERO_IMAGE_URL || '',
    welcomeImageUrl: process.env.WELCOME_IMAGE_URL || 'photo_2026-09-09_20-12-25.jpg',
    storeBackgroundImageUrl: process.env.STORE_BACKGROUND_IMAGE_URL || '',
    themeAccentColor: process.env.THEME_ACCENT_COLOR || '#f48bb3',
    darkTheme: process.env.DARK_THEME || 'obsidian-rose',
    defaultThemeMode: ['auto', 'light', 'dark'].includes(String(process.env.DEFAULT_THEME_MODE || '').toLowerCase())
      ? String(process.env.DEFAULT_THEME_MODE).toLowerCase()
      : 'auto',
    autoThemeEnabled: false,
    autoThemeInterval: 30,
    autoThemeMode: 'adaptive',
    autoThemeSmooth: true,
    maintenanceMode: false,
    maintenanceTitle: process.env.MAINTENANCE_TITLE || 'Laboratory Restock & Routine Formulation Update',
    maintenanceMessage: process.env.MAINTENANCE_MESSAGE || 'Our apothecary lab is currently restocking fresh botanical batches and calibrating clinical formulations. We will return shortly with freshly compounded barrier care.',
    maintenanceEstimatedReturn: process.env.MAINTENANCE_RETURN || '',
    maintenanceAllowWhatsAppOrders: true,
    maintenanceBypassKey: process.env.MAINTENANCE_BYPASS_KEY || 'lab2026'
  },
  products: [
    {
      id: '1',
      name: 'Faerie Dew™ Barrier Face Cream',
      step: 'Step 3: Hydrate & Lock',
      badge: 'Best Seller',
      price: 42000,
      originalPrice: 52000,
      image: 'photo_2026-09-09_17-33-58.jpg',
      rating: 4.9,
      reviews: 168,
      size: '30ml / 1.0 fl. oz',
      skinType: 'For: Dry / Compromised Barrier',
      summary: 'Deeply restorative lipid cream formulated with botanical ceramides, cold-pressed raspberry seed, and soothing plant sterols to rebuild compromised skin barriers.',
      ingredients: ['Ceramides NP & AP', 'Raspberry Seed Oil', 'Soothe Complex', 'Bio-Squalane'],
      inStock: true
    },
    {
      id: '2',
      name: 'For The Love Of Sun™ Vitamin C Serum',
      step: 'Step 2: Target & Treat',
      badge: 'Award Winner',
      price: 48000,
      originalPrice: 58000,
      image: 'photo_2026-09-09_17-33-54.jpg',
      rating: 4.9,
      reviews: 214,
      size: '30ml / 1.0 fl. oz',
      skinType: 'For: Dull / Uneven Skin Tone',
      summary: 'High-potency antioxidant serum blending stabilized Vitamin C, Japanese green tea extract, and low-molecular hyaluronic acid to brighten dullness and even tone.',
      ingredients: ['Vitamin C 15%', 'Green Tea Extract', 'Triple Hyaluronic', 'Ferulic Acid'],
      inStock: true
    },
    {
      id: '3',
      name: 'Exile™ Acne Fix Treatment Cream',
      step: 'Step 2: Target & Treat',
      badge: 'Clinical Grade',
      price: 39000,
      originalPrice: 49000,
      image: 'photo_2026-09-09_17-34-01.jpg',
      rating: 4.8,
      reviews: 142,
      size: '30ml / 1.0 fl. oz',
      skinType: 'For: Acne-Prone & Sensitive',
      summary: 'Targeted blemish-clearing restorative cream with Azelaic Acid, Resveratrol, and purifying botanical extracts to target stubborn breakouts without peeling.',
      ingredients: ['Azelaic Acid 10%', 'Resveratrol', 'Niacinamide 4%', 'Centella Asiatica'],
      inStock: true
    }
  ],
  users: []
};

const ONLINE_WINDOW_MS = 3 * 60 * 1000;
const MAX_PRESENCE_ENTRIES = 2000;
const MAX_REGISTERED_USERS = 5000;
const activePresenceMap = new Map();
const registeredUsersMemory = new Map();

function sanitizeRegisteredUserPayload(raw = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const email = String(raw.email || '').trim().toLowerCase().slice(0, 150);
  if (!email || !email.includes('@')) return null;
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();
  return {
    uid: String(raw.uid || '').trim().slice(0, 128),
    name: String(raw.name || email.split('@')[0] || 'Customer').trim().slice(0, 100),
    email,
    skinType: String(raw.skinType || 'Custom Routine Profile').trim().slice(0, 100),
    provider: String(raw.provider || 'email').trim().slice(0, 40),
    currentPage: String(raw.currentPage || '/').trim().slice(0, 120),
    device: String(raw.device || 'Web').trim().slice(0, 60),
    isOnline: raw.isOnline !== false,
    lastActiveMs: Number(raw.lastActiveMs) || nowMs,
    registeredAt: raw.registeredAt || nowIso,
    lastLoginAt: raw.lastLoginAt || nowIso,
    lastSeenAt: raw.lastSeenAt || nowIso
  };
}

function upsertRegisteredUserRecord(store, rawUser) {
  const clean = sanitizeRegisteredUserPayload(rawUser);
  if (!clean) return null;
  const existingUsers = Array.isArray(store?.users) ? store.users : [];
  const prevMem = registeredUsersMemory.get(clean.email);
  const prevStore = existingUsers.find(u => String(u?.email || '').toLowerCase() === clean.email);
  const prev = prevMem || prevStore || {};
  const merged = {
    ...prev,
    ...clean,
    registeredAt: prev.registeredAt || clean.registeredAt,
    uid: clean.uid || prev.uid || '',
    skinType: clean.skinType || prev.skinType || 'Custom Routine Profile',
    provider: clean.provider || prev.provider || 'email'
  };
  if (registeredUsersMemory.size >= MAX_REGISTERED_USERS && !registeredUsersMemory.has(clean.email)) {
    const oldest = registeredUsersMemory.keys().next().value;
    registeredUsersMemory.delete(oldest);
  }
  registeredUsersMemory.set(clean.email, merged);
  if (Array.isArray(store?.users)) {
    const idx = store.users.findIndex(u => String(u?.email || '').toLowerCase() === clean.email);
    if (idx !== -1) store.users[idx] = merged;
    else {
      store.users.unshift(merged);
      if (store.users.length > MAX_REGISTERED_USERS) store.users.length = MAX_REGISTERED_USERS;
    }
  }
  return merged;
}

const PUBLIC_STORE_BLOB_PATH = 'system/public-store.json';
const BLOB_CACHE_TTL_MS = 5000;
let _blobStoreCache = { data: null, fetchedAt: 0 };
let _localFsReadOnly = false;
let _blobClientOverride = null;

function ensureDataFile() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(DATA_FILE)) {
    fs.writeFileSync(DATA_FILE, JSON.stringify(defaultStore, null, 2));
  }
}

function readStore() {
  try {
    ensureDataFile();
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      settings: { ...defaultStore.settings, ...(parsed.settings || {}) },
      products: Array.isArray(parsed.products) && parsed.products.length ? parsed.products : defaultStore.products,
      users: Array.isArray(parsed.users) ? parsed.users : []
    };
  } catch (err) {
    return JSON.parse(JSON.stringify(defaultStore));
  }
}

function writeStore(store) {
  ensureDataFile();
  let existingAdminAuth;
  let existingUsers;
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    existingAdminAuth = parsed?.adminAuth;
    if (Array.isArray(parsed?.users)) existingUsers = parsed.users;
  } catch (_) {}
  const payload = { ...store };
  if (existingAdminAuth && !payload.adminAuth) {
    payload.adminAuth = existingAdminAuth;
  }
  if (!Array.isArray(payload.users)) {
    payload.users = Array.isArray(existingUsers) ? existingUsers : [];
  }
  fs.writeFileSync(DATA_FILE, JSON.stringify(payload, null, 2));
}

function sanitizePublicSettings(settings = {}) {
  if (!settings || typeof settings !== 'object') return {};
  const {
    maintenanceBypassKey,
    adminAuth: _adminAuth,
    passkeyHash: _passkeyHash,
    ...publicSettings
  } = settings;
  return publicSettings;
}

function buildPublicStoreSnapshot(store = {}) {
  return {
    settings: sanitizePublicSettings({ ...defaultStore.settings, ...(store.settings || {}) }),
    products: Array.isArray(store.products) && store.products.length ? store.products : defaultStore.products
  };
}

function mergeBlobIntoStore(localStore, publicSnap) {
  const safeRemoteSettings = sanitizePublicSettings(publicSnap?.settings || {});
  const mergedSettings = {
    ...defaultStore.settings,
    ...(localStore?.settings || {}),
    ...safeRemoteSettings
  };
  if (localStore?.settings?.maintenanceBypassKey !== undefined) {
    mergedSettings.maintenanceBypassKey = localStore.settings.maintenanceBypassKey;
  }
  const products = Array.isArray(publicSnap?.products) && publicSnap.products.length
    ? publicSnap.products
    : (Array.isArray(localStore?.products) && localStore.products.length ? localStore.products : defaultStore.products);
  return {
    settings: mergedSettings,
    products,
    users: Array.isArray(localStore?.users) ? localStore.users : []
  };
}

function isTestRuntime() {
  return process.env.NODE_ENV === 'test' || process.argv.some(arg => String(arg).includes('test-fortress-security'));
}

function isBlobPersistenceEnabled() {
  if (_blobClientOverride) return true;
  if (isTestRuntime()) return false;
  if (!process.env.BLOB_READ_WRITE_TOKEN) return false;
  return process.env.VERCEL === '1'
    || process.env.NODE_ENV === 'production'
    || process.env.MR_ENABLE_BLOB_STORE === '1'
    || _localFsReadOnly;
}

function getBlobClient() {
  if (_blobClientOverride) return _blobClientOverride;
  return { put, list: blobList, fetch };
}

function isSafeBlobFetchUrl(targetUrl, sec) {
  if (!targetUrl || typeof targetUrl !== 'string') return false;
  if (sec && typeof sec.validateSafeUrl === 'function') {
    const check = sec.validateSafeUrl(targetUrl);
    if (!check.safe) return false;
  }
  try {
    const parsed = new URL(targetUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host.endsWith('.blob.vercel-storage.com') || host === 'blob.memoryrehab.co';
  } catch (_) {
    return false;
  }
}

async function readStoreAsync() {
  const localStore = readStore();
  const isServerless = process.env.VERCEL === '1' || process.env.NODE_ENV === 'production';

  if (_blobStoreCache.data && (Date.now() - _blobStoreCache.fetchedAt) < BLOB_CACHE_TTL_MS) {
    if (isServerless || _localFsReadOnly || _blobClientOverride) {
      return mergeBlobIntoStore(localStore, _blobStoreCache.data);
    }
  }

  if (!isBlobPersistenceEnabled()) {
    return localStore;
  }

  try {
    const client = getBlobClient();
    if (typeof client.list !== 'function') return localStore;
    const listRes = await client.list({
      prefix: PUBLIC_STORE_BLOB_PATH,
      limit: 5,
      token: process.env.BLOB_READ_WRITE_TOKEN
    });
    const blobs = Array.isArray(listRes?.blobs) ? listRes.blobs : [];
    const match = blobs.find(b => b?.pathname === PUBLIC_STORE_BLOB_PATH) || blobs[0];
    if (match && match.url) {
      const sec = await loadSecurity();
      if (!isSafeBlobFetchUrl(match.url, sec)) {
        console.warn('Blocked unsafe Blob URL during store read:', match.url);
        return localStore;
      }
      const fetchFn = client.fetch || fetch;
      const resp = await fetchFn(match.url, { cache: 'no-store' });
      if (resp && resp.ok) {
        const remote = await resp.json();
        if (remote && typeof remote === 'object') {
          const publicSnap = buildPublicStoreSnapshot({
            settings: { ...defaultStore.settings, ...(remote.settings || {}) },
            products: Array.isArray(remote.products) && remote.products.length ? remote.products : localStore.products
          });
          _blobStoreCache = { data: publicSnap, fetchedAt: Date.now() };
          return mergeBlobIntoStore(localStore, publicSnap);
        }
      }
    }
  } catch (err) {
    console.warn('Blob store read fallback failed:', err.message);
  }

  return localStore;
}

async function writeStoreAsync(store) {
  let localSaved = false;
  try {
    writeStore(store);
    localSaved = true;
    _localFsReadOnly = false;
  } catch (err) {
    if (err && (err.code === 'EROFS' || err.code === 'EACCES' || err.code === 'EPERM')) {
      _localFsReadOnly = true;
      console.warn(`Local store write skipped (${err.code}); using cloud/memory fallback.`);
    } else {
      throw err;
    }
  }

  const publicSnapshot = buildPublicStoreSnapshot(store);
  _blobStoreCache = { data: publicSnapshot, fetchedAt: Date.now() };

  if (isBlobPersistenceEnabled()) {
    try {
      const client = getBlobClient();
      await client.put(PUBLIC_STORE_BLOB_PATH, JSON.stringify(publicSnapshot, null, 2), {
        access: 'public',
        allowOverwrite: true,
        contentType: 'application/json',
        token: process.env.BLOB_READ_WRITE_TOKEN
      });
      return { ok: true, localSaved, blobSaved: true };
    } catch (err) {
      console.warn('Blob store mirror failed:', err.message);
      return { ok: true, localSaved, blobSaved: false, blobError: err.message };
    }
  }

  return { ok: true, localSaved, blobSaved: false };
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf'
};

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8'
  });
  res.end(JSON.stringify(data));
}

function parseJsonBody(req) {
  if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  if (typeof req.body === 'string') {
    try {
      return Promise.resolve(req.body ? JSON.parse(req.body) : {});
    } catch (_) {
      return Promise.resolve({});
    }
  }
  return new Promise((resolve) => {
    if (!req.on) return resolve(req.body || {});
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : (req.body || {}));
      } catch (e) {
        resolve(req.body || {});
      }
    });
  });
}

let _security = null;
let _cloudDefense = null;
let _swarmOs = null;

async function loadSecurity() {
  if (!_security) {
    _security = await import('./api/_security.js');
  }
  return _security;
}

async function loadCloudDefense() {
  if (!_cloudDefense) {
    const mod = await import('./api/_cloud-defense.js');
    _cloudDefense = mod.default;
  }
  return _cloudDefense;
}

async function loadSwarmOs() {
  if (!_swarmOs) {
    const mod = await import('./api/_swarm-os.js');
    _swarmOs = mod.default;
  }
  return _swarmOs;
}

function shimHttpObjects(req, res) {
  if (!res.status) {
    res.status = function(code) {
      this.statusCode = code;
      return this;
    };
  }
  if (!res.json) {
    res.json = function(obj) {
      this.setHeader('Content-Type', 'application/json; charset=utf-8');
      this.writeHead(this.statusCode || 200);
      this.end(JSON.stringify(obj));
      return this;
    };
  }
  if (!res.send) {
    res.send = function(data) {
      this.writeHead(this.statusCode || 200);
      this.end(typeof data === 'object' ? JSON.stringify(data) : String(data));
      return this;
    };
  }
}

async function handleRequest(req, res) {
  shimHttpObjects(req, res);
  const sec = await loadSecurity();

  const checkAdminAuth = adminAuth.checkAdminAuth;

  // 1. CORS Preflight & Security Headers
  if (sec.handleCors(req, res)) return;
  sec.applySecurityHeaders(res);

  const parsedUrl = url.parse(req.url, true);
  const pathname = decodeURIComponent(parsedUrl.pathname);
  req.query = parsedUrl.query || {};

  // 2. Parse JSON body for mutation requests (except upload stream)
  if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
    if (!req.body && pathname !== '/api/upload') {
      req.body = await parseJsonBody(req);
    }
  }

  // 3. Sliding-window rate limit (higher thresholds to prevent blocking real visitors/mobile CGNAT)
  const requestRateLimit = pathname.startsWith('/api/') ? 240 : 600;
  if (!sec.enforceRateLimit(req, res, requestRateLimit)) return;

  // 4. WAF Active Defense & ASM Shellcode Trap
  if (!sec.enforceWaf(req, res)) return;

  // ── LAYER 34: CLOUD DEFENSE SENTINEL ──
  if (pathname === '/api/cloud-defense' || pathname.startsWith('/api/cloud-defense/')) {
    const cd = await loadCloudDefense();
    return cd(req, res);
  }

  // ── LAYER 35: POLYMORPHIC OS SWARM ──
  if (pathname === '/api/os-swarm' || pathname.startsWith('/api/os-swarm/')) {
    const sw = await loadSwarmOs();
    return sw(req, res);
  }


  // ── REST API ROUTES ──
  if (pathname === '/api/upload' && req.method === 'POST') {
    if (!checkAdminAuth(req)) {
      return sendJson(res, 401, { error: 'ADMIN_AUTHORIZATION_REQUIRED' });
    }
    try {
      const rawFilename = (parsedUrl.query && parsedUrl.query.filename) || req.headers['x-filename'] || 'upload.jpg';
      const baseName = path.basename(rawFilename);

      const ALLOWED_UPLOAD_EXTS = /\.(jpe?g|png|webp|mp4|mov)$/i;
      if (!ALLOWED_UPLOAD_EXTS.test(baseName)) {
        return sendJson(res, 400, { error: 'Prohibited file type. SVG and executables are disallowed.' });
      }

      const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50MB
      let totalBytes = 0;
      const chunks = [];
      for await (const chunk of req) {
        totalBytes += chunk.length;
        if (totalBytes > MAX_UPLOAD_BYTES) {
          return sendJson(res, 413, { error: 'Payload Too Large. Max allowed upload is 50MB.' });
        }
        chunks.push(chunk);
      }
      const buffer = Buffer.concat(chunks);

      if (!buffer || buffer.length === 0) {
        return sendJson(res, 400, { error: 'Empty file body' });
      }

      const isJpeg = buffer.length > 3 && buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF;
      const isPng = buffer.length > 4 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47;
      const isWebp = buffer.length > 12 && buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 && buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50;
      const isMp4 = buffer.length > 8 && buffer.slice(4, 8).toString('ascii') === 'ftyp';

      if (!isJpeg && !isPng && !isWebp && !isMp4) {
        return sendJson(res, 400, { error: 'Invalid file signature: Content does not match expected image/video format.' });
      }

      const cleanFilename = `products/${Date.now()}_${baseName.replace(/\s+/g, '_').replace(/[^a-zA-Z0-9_\-\.]/g, '')}`;
      const contentType = req.headers['content-type'] || (isJpeg ? 'image/jpeg' : isPng ? 'image/png' : isWebp ? 'image/webp' : 'video/mp4');

      const blob = await put(cleanFilename, buffer, {
        access: 'public',
        contentType: contentType,
        token: process.env.BLOB_READ_WRITE_TOKEN
      });

      return sendJson(res, 200, { ok: true, url: blob.url });
    } catch (err) {
      console.error('Blob upload error:', err);
      return sendJson(res, 500, { error: err.message });
    }
  }

  if (pathname === '/api/health' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, service: 'memory-rehab-backend', timestamp: new Date().toISOString() });
  }

function normalizeProductEntry(raw, fallbackId, existingProduct = {}) {
  const id = String(raw?.id || fallbackId || ('prod_' + Date.now())).trim();
  if (!id) return null;
  const price = raw?.price !== undefined ? Number(raw.price) : Number(existingProduct.price || 0);
  const originalPrice = raw?.originalPrice !== undefined
    ? Number(raw.originalPrice)
    : Number(existingProduct.originalPrice !== undefined ? existingProduct.originalPrice : price);

  return {
    ...existingProduct,
    ...raw,
    id,
    name: String(raw?.name ?? existingProduct.name ?? 'New Botanical Formulation').trim() || 'New Botanical Formulation',
    step: String(raw?.step ?? existingProduct.step ?? 'Step 2: Target & Treat'),
    badge: String(raw?.badge ?? existingProduct.badge ?? 'New Arrival'),
    price: Number.isFinite(price) && price >= 0 ? price : 0,
    originalPrice: Number.isFinite(originalPrice) && originalPrice >= 0 ? originalPrice : 0,
    image: String(raw?.image ?? existingProduct.image ?? 'photo_2026-09-09_17-33-58.jpg'),
    rating: Number.isFinite(Number(raw?.rating)) ? Number(raw.rating) : Number(existingProduct.rating || 5),
    reviews: Number.isFinite(Number(raw?.reviews)) ? Number(raw.reviews) : Number(existingProduct.reviews || 0),
    size: String(raw?.size ?? existingProduct.size ?? '30ml / 1.0 fl. oz'),
    skinType: String(raw?.skinType ?? existingProduct.skinType ?? 'For: All Skin Types'),
    summary: String(raw?.summary ?? existingProduct.summary ?? ''),
    ingredients: Array.isArray(raw?.ingredients)
      ? raw.ingredients
      : (Array.isArray(existingProduct.ingredients) ? existingProduct.ingredients : []),
    inStock: raw?.inStock !== undefined ? raw.inStock !== false : (existingProduct.inStock !== false),
    updatedAt: new Date().toISOString()
  };
}

function normalizeBulkProductsPayload(body, existingProducts = []) {
  const existingById = new Map((Array.isArray(existingProducts) ? existingProducts : []).map(p => [String(p.id), p]));
  const source = (body && !Array.isArray(body) && body.products && typeof body.products === 'object')
    ? body.products
    : body;

  const entries = [];
  if (Array.isArray(source)) {
    for (const item of source) {
      if (item && typeof item === 'object') {
        const key = String(item.id || '').trim();
        entries.push(normalizeProductEntry(item, key, existingById.get(key)));
      }
    }
  } else if (source && typeof source === 'object') {
    for (const [key, item] of Object.entries(source)) {
      if (item && typeof item === 'object') {
        const resolvedId = String(item.id || key).trim();
        entries.push(normalizeProductEntry(item, resolvedId, existingById.get(resolvedId)));
      }
    }
  } else {
    return null;
  }

  const deduped = new Map();
  for (const prod of entries) {
    if (prod && prod.id) {
      deduped.set(prod.id, prod);
    }
  }
  return Array.from(deduped.values());
}

  if (pathname === '/api/config' && req.method === 'GET') {
    const store = await readStoreAsync();
    return sendJson(res, 200, {
      storeName: store.settings.storeName,
      storeTagline: store.settings.storeTagline,
      promoCode: store.settings.promoCode,
      promoDiscount: store.settings.promoDiscount,
      freeShippingThreshold: store.settings.freeShippingThreshold,
      announcement: store.settings.announcement,
      heroEyebrow: store.settings.heroEyebrow,
      heroHeadline: store.settings.heroHeadline,
      heroDescription: store.settings.heroDescription,
      heroPrimaryCta: store.settings.heroPrimaryCta,
      heroSecondaryCta: store.settings.heroSecondaryCta,
      welcomeEyebrow: store.settings.welcomeEyebrow,
      welcomeTitle: store.settings.welcomeTitle,
      welcomeDescription: store.settings.welcomeDescription,
      heroImageUrl: store.settings.heroImageUrl,
      welcomeImageUrl: store.settings.welcomeImageUrl,
      storeBackgroundImageUrl: store.settings.storeBackgroundImageUrl,
      themeAccentColor: store.settings.themeAccentColor,
      darkTheme: store.settings.darkTheme,
      defaultThemeMode: store.settings.defaultThemeMode
    });
  }

  if (pathname === '/api/maintenance/verify-bypass' && req.method === 'POST') {
    const body = req.body || await parseJsonBody(req);
    const candidate = String(body?.key || body?.passkey || '').trim();
    const store = await readStoreAsync();
    const expected = String(store.settings?.maintenanceBypassKey || process.env.MAINTENANCE_BYPASS_KEY || 'lab2026').trim();
    if (!candidate || !expected || !sec.constantTimeSafeEqual(candidate, expected)) {
      return sendJson(res, 401, { ok: false, error: 'Invalid bypass key' });
    }
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/settings') {
    if (req.method === 'GET') {
      const store = await readStoreAsync();
      if (checkAdminAuth(req)) {
        const { adminAuth: _adminAuth, passkeyHash: _passkeyHash, ...adminSettings } = store.settings || {};
        return sendJson(res, 200, adminSettings);
      }
      return sendJson(res, 200, sanitizePublicSettings(store.settings));
    }
    if (req.method === 'PUT') {
      if (!checkAdminAuth(req)) {
        return sendJson(res, 401, { error: 'ADMIN_AUTHORIZATION_REQUIRED' });
      }
      const body = req.body || await parseJsonBody(req);
      const store = await readStoreAsync();
      const {
        adminAuth: _ignoreAdminAuth,
        passkeyHash: _ignorePasskeyHash,
        ...safePatch
      } = (body && typeof body === 'object' && !Array.isArray(body)) ? body : {};
      if (safePatch.defaultThemeMode !== undefined) {
        const normalizedMode = String(safePatch.defaultThemeMode || '').toLowerCase().trim();
        safePatch.defaultThemeMode = ['auto', 'light', 'dark'].includes(normalizedMode)
          ? normalizedMode
          : (store.settings?.defaultThemeMode || 'auto');
      }
      const updated = { ...store.settings, ...safePatch, updatedAt: new Date().toISOString() };
      if (safePatch.maintenanceBypassKey === undefined && store.settings?.maintenanceBypassKey !== undefined) {
        updated.maintenanceBypassKey = store.settings.maintenanceBypassKey;
      }
      await writeStoreAsync({ ...store, settings: updated });
      return sendJson(res, 200, updated);
    }
  }

  if (pathname === '/api/products') {
    if (req.method === 'GET') {
      const store = await readStoreAsync();
      return sendJson(res, 200, store.products);
    }
    if (req.method === 'PUT') {
      if (!checkAdminAuth(req)) {
        return sendJson(res, 401, { error: 'ADMIN_AUTHORIZATION_REQUIRED' });
      }
      const body = req.body || await parseJsonBody(req);
      const store = await readStoreAsync();
      const normalizedList = normalizeBulkProductsPayload(body, store.products);
      if (!normalizedList) {
        return sendJson(res, 400, { ok: false, error: 'Invalid products payload: expected array or map of products' });
      }
      if (normalizedList.length === 0) {
        return sendJson(res, 400, { ok: false, error: 'At least one valid product is required' });
      }
      await writeStoreAsync({ ...store, products: normalizedList });
      return sendJson(res, 200, { ok: true, count: normalizedList.length, products: normalizedList });
    }
    if (req.method === 'POST') {
      if (!checkAdminAuth(req)) {
        return sendJson(res, 401, { error: 'ADMIN_AUTHORIZATION_REQUIRED' });
      }
      const body = req.body || await parseJsonBody(req);
      const store = await readStoreAsync();
      const newProduct = {
        id: String(body.id || 'prod_' + Date.now()),
        name: body.name || 'New Botanical Formulation',
        step: body.step || 'Step 2: Target & Treat',
        badge: body.badge || 'New Arrival',
        price: Number(body.price || 0),
        originalPrice: Number(body.originalPrice || body.price || 0),
        image: body.image || 'photo_2026-09-09_17-33-58.jpg',
        rating: Number(body.rating || 5),
        reviews: Number(body.reviews || 0),
        size: body.size || '30ml / 1.0 fl. oz',
        skinType: body.skinType || 'For: All Skin Types',
        summary: body.summary || '',
        ingredients: Array.isArray(body.ingredients) ? body.ingredients : [],
        inStock: body.inStock !== false,
        createdAt: new Date().toISOString()
      };

      const existingIdx = store.products.findIndex(p => String(p.id) === String(newProduct.id));
      if (existingIdx !== -1) {
        store.products[existingIdx] = { ...store.products[existingIdx], ...newProduct };
      } else {
        store.products.push(newProduct);
      }

      await writeStoreAsync(store);
      return sendJson(res, 201, newProduct);
    }
  }

  if (pathname.startsWith('/api/products/')) {
    const id = pathname.replace('/api/products/', '');
    if (!id) {
      return sendJson(res, 400, { error: 'Missing product id' });
    }
    const store = await readStoreAsync();

    if (req.method === 'GET') {
      const p = store.products.find(item => String(item.id) === String(id));
      return p ? sendJson(res, 200, p) : sendJson(res, 404, { error: 'Not found' });
    }

    if (req.method === 'PUT' || req.method === 'POST') {
      if (!checkAdminAuth(req)) {
        return sendJson(res, 401, { error: 'ADMIN_AUTHORIZATION_REQUIRED' });
      }
      const body = req.body || await parseJsonBody(req);
      const existingIdx = store.products.findIndex(item => String(item.id) === String(id));
      if (existingIdx !== -1) {
        store.products[existingIdx] = { ...store.products[existingIdx], ...body, id, updatedAt: new Date().toISOString() };
      } else {
        store.products.push({ id, ...body, createdAt: new Date().toISOString() });
      }
      await writeStoreAsync(store);
      return sendJson(res, 200, { ok: true, id });
    }

    if (req.method === 'DELETE') {
      if (!checkAdminAuth(req)) {
        return sendJson(res, 401, { error: 'ADMIN_AUTHORIZATION_REQUIRED' });
      }
      store.products = store.products.filter(item => String(item.id) !== String(id));
      await writeStoreAsync(store);
      return sendJson(res, 200, { ok: true, id });
    }
  }

  if (pathname === '/api/admin/login' && req.method === 'POST') {
    const body = req.body || await parseJsonBody(req);
    const candidate = String(body?.passkey || '').trim();
    if (!candidate || !adminAuth.verifyPasskeyCandidate(candidate)) {
      return sendJson(res, 401, { ok: false, error: 'Invalid passkey' });
    }
    const sessionToken = adminAuth.issueAdminToken(3600);
    return sendJson(res, 200, { ok: true, role: 'admin', token: sessionToken, expiresIn: 3600 });
  }

  // ── Registered Users & Live Online Presence Endpoints ──
  if (pathname === '/api/users/register-sync' && req.method === 'POST') {
    const body = req.body || await parseJsonBody(req);
    const store = readStore();
    const record = upsertRegisteredUserRecord(store, {
      ...body,
      isOnline: body?.isOnline !== false,
      lastActiveMs: Date.now(),
      lastLoginAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString()
    });
    if (!record) {
      return sendJson(res, 400, { ok: false, error: 'Valid email is required.' });
    }
    try {
      await writeStoreAsync(store);
    } catch (_) {}
    return sendJson(res, 200, { ok: true, email: record.email });
  }

  if (pathname === '/api/presence/heartbeat' && req.method === 'POST') {
    const body = req.body || await parseJsonBody(req);
    const visitorId = String(body?.visitorId || '').trim().slice(0, 128);
    if (!visitorId) {
      return sendJson(res, 400, { ok: false, error: 'visitorId required' });
    }
    const now = Date.now();
    const isOnline = body?.isOnline !== false;
    const email = String(body?.email || '').trim().toLowerCase().slice(0, 150);
    const name = String(body?.name || (email ? email.split('@')[0] : 'Store Visitor')).trim().slice(0, 100);
    if (!isOnline) {
      activePresenceMap.delete(visitorId);
    } else {
      if (activePresenceMap.size >= MAX_PRESENCE_ENTRIES && !activePresenceMap.has(visitorId)) {
        const oldestKey = activePresenceMap.keys().next().value;
        activePresenceMap.delete(oldestKey);
      }
      activePresenceMap.set(visitorId, {
        visitorId,
        uid: String(body?.uid || '').trim().slice(0, 128),
        name,
        email,
        skinType: String(body?.skinType || '').trim().slice(0, 100),
        isRegistered: Boolean(email),
        isOnline: true,
        currentPage: String(body?.currentPage || '/').trim().slice(0, 120),
        device: String(body?.device || 'Web').trim().slice(0, 60),
        lastActiveMs: now,
        updatedAt: new Date(now).toISOString()
      });
    }
    if (email) {
      const store = readStore();
      upsertRegisteredUserRecord(store, {
        uid: body?.uid,
        name,
        email,
        skinType: body?.skinType,
        currentPage: body?.currentPage,
        device: body?.device,
        isOnline,
        lastActiveMs: now,
        lastSeenAt: new Date(now).toISOString()
      });
    }
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/admin/users' && req.method === 'GET') {
    if (!checkAdminAuth(req)) {
      return sendJson(res, 401, { error: 'ADMIN_AUTHORIZATION_REQUIRED' });
    }
    const now = Date.now();
    for (const [vid, rec] of activePresenceMap.entries()) {
      if (!rec || (now - (rec.lastActiveMs || 0)) > ONLINE_WINDOW_MS) {
        activePresenceMap.delete(vid);
      }
    }
    const store = readStore();
    const userByEmail = new Map();
    for (const u of (Array.isArray(store.users) ? store.users : [])) {
      const em = String(u?.email || '').toLowerCase();
      if (em) userByEmail.set(em, { ...u });
    }
    for (const [em, u] of registeredUsersMemory.entries()) {
      userByEmail.set(em, { ...(userByEmail.get(em) || {}), ...u });
    }
    const onlineEmails = new Set();
    const activeSessions = Array.from(activePresenceMap.values())
      .sort((a, b) => (b.lastActiveMs || 0) - (a.lastActiveMs || 0));
    activeSessions.forEach(s => {
      if (s.email && (now - (s.lastActiveMs || 0)) <= ONLINE_WINDOW_MS) {
        onlineEmails.add(s.email.toLowerCase());
      }
    });
    const registeredUsers = Array.from(userByEmail.values()).map(u => {
      const em = String(u.email || '').toLowerCase();
      const online = onlineEmails.has(em) || (u.isOnline === true && (now - (u.lastActiveMs || 0)) <= ONLINE_WINDOW_MS);
      return {
        uid: u.uid || '',
        name: u.name || 'Customer',
        email: em,
        skinType: u.skinType || 'Custom Routine Profile',
        provider: u.provider || 'email',
        currentPage: u.currentPage || '/',
        device: u.device || 'Web',
        registeredAt: u.registeredAt || u.lastLoginAt || '',
        lastSeenAt: u.lastSeenAt || u.lastLoginAt || '',
        lastActiveMs: u.lastActiveMs || 0,
        isOnline: online
      };
    }).sort((a, b) => (b.lastActiveMs || 0) - (a.lastActiveMs || 0));

    return sendJson(res, 200, {
      ok: true,
      registeredUsers,
      activeSessions,
      stats: {
        totalRegistered: registeredUsers.length,
        onlineRegistered: registeredUsers.filter(u => u.isOnline).length,
        activeOnlineTotal: activeSessions.length,
        windowSeconds: Math.round(ONLINE_WINDOW_MS / 1000)
      }
    });
  }

  if (pathname === '/api/admin/change-password' && req.method === 'POST') {
    const body = req.body || await parseJsonBody(req);
    const currentPassword = String(body?.currentPassword || '').trim();
    const newPassword = String(body?.newPassword || '').trim();
    const confirmPassword = String(body?.confirmPassword || '').trim();

    if (!currentPassword || !newPassword || !confirmPassword) {
      return sendJson(res, 400, { ok: false, error: 'All password fields are required.' });
    }
    if (newPassword.length < 8 || newPassword.length > 128) {
      return sendJson(res, 400, { ok: false, error: 'New password must be between 8 and 128 characters.' });
    }
    if (newPassword !== confirmPassword) {
      return sendJson(res, 400, { ok: false, error: 'New password and confirmation do not match.' });
    }
    if (currentPassword === newPassword) {
      return sendJson(res, 400, { ok: false, error: 'New password must be different from your current password.' });
    }
    if (!adminAuth.verifyPasskeyCandidate(currentPassword)) {
      return sendJson(res, 401, { ok: false, error: 'Current password is incorrect.' });
    }

    try {
      adminAuth.updateStoredPasskey(newPassword);
      const nextToken = adminAuth.issueAdminToken(3600);
      return sendJson(res, 200, {
        ok: true,
        token: nextToken,
        message: 'Admin password updated successfully.'
      });
    } catch (err) {
      if (err && (err.code === 'EROFS' || err.code === 'EACCES' || err.code === 'EPERM')) {
        return sendJson(res, 501, {
          ok: false,
          readOnlyFs: true,
          error: 'Read-only serverless filesystem: update ADMIN_PASSKEY in Vercel Project Settings -> Environment Variables and redeploy.'
        });
      }
      return sendJson(res, 500, { ok: false, error: 'Could not persist new password.' });
    }
  }

  // ── Flutterwave Payment Endpoints ──
  if (pathname === '/api/shipping/rates' && req.method === 'POST') {
    const body = await parseJsonBody(req);
    const subtotal = Number(body.amount || body.subtotal || 0);
    const country = (body.country || 'NG').toUpperCase();
    const address = body.address || '';
    const postalCode = body.postalCode || body.postal_code || '';

    const quote = await getShippingRate({
      amount: subtotal,
      countryCode: country,
      postalCode,
      address
    });

    return sendJson(res, 200, {
      ok: true,
      ...quote,
      subtotal,
      total: Number((subtotal + Number(quote.amount || 0)).toFixed(2))
    });
  }

  if (pathname === '/api/payments/flutterwave/initiate' && req.method === 'POST') {
    const body = req.body || await parseJsonBody(req);
    const email = (body.email || '').trim();

    let amount = Number(body.amount || 0);
    // Server-side calculation if items are provided
    if (Array.isArray(body.items) && body.items.length > 0) {
      const calc = calculateOrderTotal(body.items, body.country || 'NG', await readStoreAsync());
      if (calc.total > 0) {
        amount = calc.total;
      }
    }

    if (!amount || !Number.isFinite(amount) || amount < 1 || !email) {
      return sendJson(res, 400, { ok: false, error: 'Invalid payment amount or email' });
    }

    const flutterwaveSecret = process.env.FLW_SECRET_KEY || process.env.FLUTTERWAVE_SECRET_KEY;
    if (!flutterwaveSecret) return sendJson(res, 500, { ok: false, error: 'Payment gateway not configured' });

    try {
      const currency = (process.env.FLW_CURRENCY || 'NGN').toUpperCase();
      const forwardedProtocol = req.headers['x-forwarded-proto'];
      const protocol = forwardedProtocol
        ? forwardedProtocol.split(',')[0].trim()
        : ((req.headers.host || '').startsWith('localhost') ? 'http' : 'https');
      const callbackUrl = process.env.FLW_CALLBACK_URL || `${protocol}://${req.headers.host}/api/payments/flutterwave/callback`;
      const txRef = `mrl-${randomUUID()}`;

      // Save pending order for callback amount verification
      storePendingOrder(txRef, {
        amount,
        currency,
        email,
        items: body.items || [],
        gateway: 'flutterwave',
        createdAt: Date.now()
      });

      const resp = await fetch('https://api.flutterwave.com/v3/payments', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${flutterwaveSecret}`
        },
        body: JSON.stringify({
          tx_ref: txRef,
          amount,
          currency,
          redirect_url: callbackUrl,
          customer: { email },
          customizations: { title: defaultStore.settings.storeName }
        })
      });
      const data = await resp.json();
      const paymentLink = data?.data?.link;
      if (!resp.ok || data?.status !== 'success' || !paymentLink) {
        console.warn('Flutterwave init rejected:', data?.message || resp.statusText);
        return sendJson(res, 502, { ok: false, error: 'Could not start payment' });
      }
      return sendJson(res, 200, { ok: true, data: { authorization_url: paymentLink, tx_ref: txRef } });
    } catch (err) {
      console.warn('Flutterwave init error:', err.message);
      return sendJson(res, 502, { ok: false, error: 'Payment gateway error' });
    }
  }

  if (pathname === '/api/payments/flutterwave/callback' && req.method === 'GET') {
    const transactionId = parsedUrl.query.transaction_id;
    const txRef = parsedUrl.query.tx_ref;
    const status = parsedUrl.query.status;
    const flutterwaveSecret = process.env.FLW_SECRET_KEY || process.env.FLUTTERWAVE_SECRET_KEY;
    if (!transactionId || !txRef || status !== 'successful' || !flutterwaveSecret) {
      res.writeHead(302, { Location: '/?payment=failed' });
      return res.end();
    }

    try {
      const resp = await fetch(`https://api.flutterwave.com/v3/transactions/${encodeURIComponent(transactionId)}/verify`, {
        headers: { 'Authorization': `Bearer ${flutterwaveSecret}` }
      });
      const result = await resp.json();
      const transaction = result?.data;
      const currency = (process.env.FLW_CURRENCY || 'NGN').toUpperCase();

      const expectedOrder = pendingOrders.get(txRef);
      let amountValid = true;
      if (expectedOrder) {
        if (Number(transaction?.amount) !== Number(expectedOrder.amount)) {
          amountValid = false;
          console.error(`[PAYMENT FRAUD BLOCKED] tx_ref ${txRef}: expected ${expectedOrder.amount}, received ${transaction?.amount}`);
        }
      }

      const verified = resp.ok && result?.status === 'success'
        && transaction?.status === 'successful'
        && transaction?.tx_ref === txRef
        && String(transaction?.currency || '').toUpperCase() === currency
        && amountValid;

      if (verified && expectedOrder) {
        pendingOrders.delete(txRef);
      }

      const paymentStatus = verified ? 'success' : 'failed';
      const failReason = !amountValid ? '&reason=price_tampering_detected' : '';
      res.writeHead(302, { Location: `/?payment=${paymentStatus}&reference=${encodeURIComponent(txRef)}${failReason}` });
      return res.end();
    } catch (err) {
      console.warn('Flutterwave callback verify error:', err.message);
      res.writeHead(302, { Location: '/?payment=failed' });
      return res.end();
    }
  }

  if (pathname === '/api/payments/initiate' && req.method === 'POST') {
    const body = req.body || await parseJsonBody(req);
    let amount = Number(body.amount || 0);
    const email = (body.email || '').trim();

    if (Array.isArray(body.items) && body.items.length > 0) {
      const calc = calculateOrderTotal(body.items, body.country || 'NG', await readStoreAsync());
      if (calc.total > 0) {
        amount = calc.total;
      }
    }

    if (!amount || !Number.isFinite(amount) || amount < 1 || !email) {
      return sendJson(res, 400, { ok: false, error: 'Invalid amount or email' });
    }

    const paystackSecret = process.env.PAYSTACK_SECRET;
    if (!paystackSecret) return sendJson(res, 500, { ok: false, error: 'Payment gateway not configured' });

    try {
      const currency = (process.env.PAYSTACK_CURRENCY || 'NGN').toUpperCase();
      const smallestUnitAmount = Math.round(amount * 100); // cents for USD, kobo for NGN
      const reference = `mrl-ps-${randomUUID()}`;

      storePendingOrder(reference, {
        amount,
        currency,
        email,
        items: body.items || [],
        gateway: 'paystack',
        createdAt: Date.now()
      });

      const resp = await fetch('https://api.paystack.co/transaction/initialize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${paystackSecret}`
        },
        body: JSON.stringify({
          email,
          amount: smallestUnitAmount,
          currency,
          reference,
          callback_url: process.env.PAYSTACK_CALLBACK_URL || undefined
        })
      });
      const data = await resp.json();
      return sendJson(res, resp.ok ? 200 : 502, data);
    } catch (err) {
      console.warn('Paystack init error:', err.message);
      return sendJson(res, 502, { ok: false, error: 'Payment gateway error' });
    }
  }

  if (pathname === '/api/payments/verify' && req.method === 'GET') {
    const reference = parsedUrl.query.reference;
    if (!reference) return sendJson(res, 400, { ok: false, error: 'Missing reference' });
    const paystackSecret = process.env.PAYSTACK_SECRET;
    if (!paystackSecret) return sendJson(res, 500, { ok: false, error: 'Payment gateway not configured' });

    try {
      const resp = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
        method: 'GET',
        headers: { 'Authorization': `Bearer ${paystackSecret}` }
      });
      const data = await resp.json();
      const tx = data?.data;
      const expectedOrder = pendingOrders.get(reference);
      if (expectedOrder) {
        const expectedSmallest = Math.round(Number(expectedOrder.amount) * 100);
        const amountMatch = Number(tx?.amount) === expectedSmallest;
        const currencyMatch = String(tx?.currency || '').toUpperCase() === expectedOrder.currency;
        if (!amountMatch || !currencyMatch) {
          console.error(`[PAYMENT FRAUD BLOCKED] Paystack ref ${reference}: expected ${expectedSmallest} ${expectedOrder.currency}, received ${tx?.amount} ${tx?.currency}`);
          return sendJson(res, 400, { ok: false, error: 'Payment amount or currency mismatch' });
        }
        if (resp.ok && data?.status === true && tx?.status === 'success') {
          pendingOrders.delete(reference);
        }
      }
      return sendJson(res, resp.ok ? 200 : 502, data);
    } catch (err) {
      console.warn('Paystack verify error:', err.message);
      return sendJson(res, 502, { ok: false, error: 'Payment gateway error' });
    }
  }

  // Paystack redirect callback (redirects customer back here after payment)
  if (pathname === '/paystack-callback' && req.method === 'GET') {
    const reference = parsedUrl.query.reference;
    if (!reference) {
      res.writeHead(302, { Location: '/?payment=failed' });
      return res.end();
    }
    const paystackSecret = process.env.PAYSTACK_SECRET;
    if (!paystackSecret) {
      res.writeHead(302, { Location: '/?payment=failed' });
      return res.end();
    }

    try {
      const resp = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
        method: 'GET',
        headers: { 'Authorization': `Bearer ${paystackSecret}` }
      });
      const data = await resp.json();
      const tx = data?.data;
      const expectedOrder = pendingOrders.get(reference);
      let amountValid = true;
      let currencyValid = true;
      if (expectedOrder) {
        const expectedSmallest = Math.round(Number(expectedOrder.amount) * 100);
        if (Number(tx?.amount) !== expectedSmallest) {
          amountValid = false;
          console.error(`[PAYMENT FRAUD BLOCKED] Paystack callback ref ${reference}: expected ${expectedSmallest}, received ${tx?.amount}`);
        }
        if (String(tx?.currency || '').toUpperCase() !== expectedOrder.currency) {
          currencyValid = false;
        }
      }

      const verified = resp.ok && data?.status === true && tx?.status === 'success' && amountValid && currencyValid;
      if (verified && expectedOrder) {
        pendingOrders.delete(reference);
      }

      const paymentStatus = verified ? 'success' : 'failed';
      const failReason = !amountValid ? '&reason=price_tampering_detected' : '';
      res.writeHead(302, { Location: `/?payment=${paymentStatus}&reference=${encodeURIComponent(reference)}${failReason}` });
      return res.end();
    } catch (err) {
      console.warn('Paystack callback verify error:', err.message);
      res.writeHead(302, { Location: '/?payment=failed' });
      return res.end();
    }
  }

  // ── MIME TYPES DICTIONARY ──
  const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.mp4': 'video/mp4',
    '.mov': 'video/quicktime',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.ttf': 'font/ttf'
  };

  // ── STATIC FILE SERVING WITH RANGE / STREAMING (MP4 videos) ──
  let relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\//, '');

  if (relativePath === 'admin') relativePath = 'admin.html';
  if (relativePath === 'product') relativePath = 'product.html';
  if (relativePath === 'auth') relativePath = 'auth.html';
  if (relativePath === 'about') relativePath = 'about.html';

  const PUBLIC_EXTENSIONS = new Set(['.html', '.css', '.js', '.mjs', '.jpg', '.jpeg', '.png', '.webp', '.svg', '.ico', '.mp4', '.mov', '.woff', '.woff2', '.ttf']);
  const PROHIBITED_PATHS = /^\.(env|git|vercel)|(^|[\/\\])(package\.json|package-lock\.json|server\.js|firestore\.rules|backend-proof\.js|data|api|rust|asm|sandbox|test-)/i;

  if (PROHIBITED_PATHS.test(relativePath) || (!PUBLIC_EXTENSIONS.has(path.extname(relativePath).toLowerCase()) && relativePath !== '' && !['admin', 'product', 'auth', 'about'].includes(relativePath))) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Access Denied: Prohibited resource or extension');
  }

  let filePath = path.join(ROOT_DIR, relativePath);
  const resolvedPath = path.resolve(filePath);
  if (!resolvedPath.startsWith(ROOT_DIR + path.sep) && resolvedPath !== ROOT_DIR && resolvedPath !== path.join(ROOT_DIR, 'index.html')) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    return res.end('Access Denied: Path Traversal Detected');
  }

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(ROOT_DIR, 'index.html');
  }

  const stat = fs.statSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  const range = req.headers.range;
  if (ext === '.mp4' && range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
    const chunksize = end - start + 1;
    const file = fs.createReadStream(filePath, { start, end });

    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunksize,
      'Content-Type': contentType,
      'Access-Control-Allow-Origin': '*'
    });
    file.pipe(res);
    return;
  }

  res.writeHead(200, {
    'Content-Length': stat.size,
    'Content-Type': contentType,
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600'
  });

  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(handleRequest);

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Memory Rehab standalone server running at http://localhost:${PORT}`);
  });
}

handleRequest.readStore = readStore;
handleRequest.writeStore = writeStore;
handleRequest.readStoreAsync = readStoreAsync;
handleRequest.writeStoreAsync = writeStoreAsync;
handleRequest._setBlobClientForTest = (client) => {
  _blobClientOverride = client || null;
};
handleRequest._resetStoreCacheForTest = () => {
  _blobStoreCache = { data: null, fetchedAt: 0 };
  _localFsReadOnly = false;
};

module.exports = handleRequest;

