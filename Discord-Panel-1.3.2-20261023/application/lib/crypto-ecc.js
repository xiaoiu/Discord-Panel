'use strict';
/**
 * Hybrid encryption for root credentials, modeled on the Apple Platform
 * Security "Secure Enclave" idea (P-256 ECDH + AES-256-GCM):
 *
 *   DEK = HKDF(scrypt(adminPassword) || ECDH(ephemeralPriv, serverPub))
 *   ciphertext = AES-256-GCM(DEK, credential)
 *
 * Requires BOTH the admin password and the server's long-term P-256 private
 * key (the "device factor") to decrypt — neither alone is sufficient.
 */
const crypto = require('node:crypto');

const CURVE = 'prime256v1'; // NIST P-256
const INFO = Buffer.from('discord-panel/root-cred/v2');
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function generateServerKeyPair() {
  return crypto.generateKeyPairSync('ec', {
    namedCurve: CURVE,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

function scryptKey(knowledge, salt) {
  return crypto.scryptSync(knowledge, salt, 32, SCRYPT);
}

function hkdf(ikm, salt) {
  return Buffer.from(crypto.hkdfSync('sha256', ikm, salt, INFO, 32));
}

function deriveDek(knowledge, salt, ecdhSecret) {
  const passKey = scryptKey(knowledge, salt);
  const ikm = Buffer.concat([passKey, ecdhSecret]);
  return hkdf(ikm, salt);
}

/**
 * Encrypt a credential object.
 * @param {object} credential      JSON-serializable secret payload
 * @param {Buffer|string} knowledge  login verifier (PBKDF2 of the password) — never the password itself
 * @param {string} serverPrivateKeyPem  long-term P-256 private key (device factor)
 */
function encryptCredential(credential, knowledge, serverPrivateKeyPem) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const ephemeral = crypto.generateKeyPairSync('ec', {
    namedCurve: CURVE,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const serverPublic = crypto.createPublicKey(serverPrivateKeyPem);
  const ecdhSecret = crypto.diffieHellman({
    privateKey: crypto.createPrivateKey(ephemeral.privateKey),
    publicKey: serverPublic,
  });
  const dek = deriveDek(knowledge, salt, ecdhSecret);
  const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv);
  const plaintext = Buffer.from(JSON.stringify(credential), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    version: 3,
    curve: 'P-256',
    kdf: { name: 'hkdf+scrypt-or-pbkdf2', note: 'knowledge=login verifier' },
    cipher: 'aes-256-gcm',
    salt: salt.toString('base64url'),
    iv: iv.toString('base64url'),
    ephemeralPublicKey: ephemeral.publicKey,
    authTag: authTag.toString('base64url'),
    ciphertext: ciphertext.toString('base64url'),
    createdAt: new Date().toISOString(),
  };
}

function decryptCredential(envelope, knowledge, serverPrivateKeyPem) {
  if (!envelope || (envelope.version !== 2 && envelope.version !== 3) || envelope.cipher !== 'aes-256-gcm') {
    throw new Error('invalid_envelope');
  }
  const salt = Buffer.from(envelope.salt || '', 'base64url');
  const iv = Buffer.from(envelope.iv || '', 'base64url');
  const authTag = Buffer.from(envelope.authTag || '', 'base64url');
  const ciphertext = Buffer.from(envelope.ciphertext || '', 'base64url');
  if (salt.length !== 16 || iv.length !== 12 || authTag.length !== 16 || !ciphertext.length) {
    throw new Error('invalid_envelope');
  }
  const ecdhSecret = crypto.diffieHellman({
    privateKey: crypto.createPrivateKey(serverPrivateKeyPem),
    publicKey: crypto.createPublicKey(envelope.ephemeralPublicKey),
  });
  const dek = deriveDek(knowledge, salt, ecdhSecret);
  const decipher = crypto.createDecipheriv('aes-256-gcm', dek, iv);
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  return JSON.parse(plaintext);
}

function fingerprint(publicKeyPem) {
  return crypto
    .createHash('sha256')
    .update(String(publicKeyPem))
    .digest('base64url')
    .slice(0, 16);
}

module.exports = {
  CURVE,
  generateServerKeyPair,
  encryptCredential,
  decryptCredential,
  fingerprint,
};
