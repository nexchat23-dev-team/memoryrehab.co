const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config();

const DATA_FILE = path.join(__dirname, '..', 'data', 'store-data.json');

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function getEnvPasskey() {
  return process.env.ADMIN_PASSKEY || (process.env.NODE_ENV === 'production' ? '' : 'lab2026');
}

function readRawStoreFile() {
  try {
    if (!fs.existsSync(DATA_FILE)) return {};
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    return JSON.parse(raw) || {};
  } catch (_) {
    return {};
  }
}

function readStoredPasskeyHash() {
  const parsed = readRawStoreFile();
  const hash = parsed?.adminAuth?.passkeyHash;
  return typeof hash === 'string' && hash.startsWith('scrypt$') ? hash : '';
}

function hashPasskey(plain) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(plain), salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyScryptHash(candidate, storedHash) {
  try {
    const parts = String(storedHash).split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const [, salt, hashHex] = parts;
    const expected = Buffer.from(hashHex, 'hex');
    const actual = crypto.scryptSync(String(candidate), salt, 64);
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  } catch (_) {
    return false;
  }
}

function verifyPasskeyCandidate(candidate) {
  const clean = String(candidate || '').trim();
  if (!clean) return false;

  const storedHash = readStoredPasskeyHash();
  if (storedHash) {
    return verifyScryptHash(clean, storedHash);
  }

  const envPasskey = getEnvPasskey();
  if (!envPasskey) return false;
  return constantTimeEqual(clean, envPasskey);
}

function getSigningSecret() {
  return process.env.ADMIN_SESSION_SECRET || readStoredPasskeyHash() || getEnvPasskey();
}

function issueAdminToken(ttlSeconds = 3600) {
  const secret = getSigningSecret();
  if (!secret) return '';
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    sub: 'admin',
    iat: now,
    exp: now + ttlSeconds,
    nonce: crypto.randomBytes(16).toString('hex')
  };
  const tokenData = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const tokenSig = crypto.createHmac('sha256', secret).update(tokenData).digest('base64url');
  return `mr_adm.${tokenData}.${tokenSig}`;
}

function checkAdminAuth(req) {
  const adminKey = req.headers['x-admin-key'] || req.headers['x-vault-key'] || req.headers['authorization'] || '';
  const clean = String(adminKey || '').replace(/^Bearer\s+/i, '').trim();
  if (!clean) return false;

  if (clean.startsWith('mr_adm.')) {
    const parts = clean.split('.');
    const secret = getSigningSecret();
    if (parts.length === 3 && secret) {
      const expectedSig = crypto.createHmac('sha256', secret).update(parts[1]).digest('base64url');
      if (constantTimeEqual(parts[2], expectedSig)) {
        try {
          const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
          if (payload.exp && payload.exp > Math.floor(Date.now() / 1000) && payload.sub === 'admin') {
            return true;
          }
        } catch (_) {}
      }
    }
    return false;
  }

  return verifyPasskeyCandidate(clean);
}

function updateStoredPasskey(newPassword) {
  const dir = path.dirname(DATA_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const existing = readRawStoreFile();
  const next = {
    ...existing,
    adminAuth: {
      passkeyHash: hashPasskey(newPassword),
      updatedAt: new Date().toISOString()
    }
  };
  fs.writeFileSync(DATA_FILE, JSON.stringify(next, null, 2));
}

module.exports = {
  constantTimeEqual,
  getEnvPasskey,
  readStoredPasskeyHash,
  hashPasskey,
  verifyPasskeyCandidate,
  getSigningSecret,
  issueAdminToken,
  checkAdminAuth,
  updateStoredPasskey
};
