'use strict';
/**
 * Hybrid encryption for root credentials (P-256 ECDH + HKDF + scrypt + AES-256-GCM).
 * Requires BOTH the initial admin's verifier and the server's P-256 private key.
 */
const crypto = require('node:crypto');

const CURVE = 'prime256v1'; // NIST P-256
const INFO = Buffer.from('discord-panel/root-cred/v2');
const AAD_V4 = Buffer.from('discord-panel/root-cred/aad-v4', 'utf8');
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function assertP256Key(keyObj) {
  if (
    !keyObj
    || keyObj.asymmetricKeyType !== 'ec'
    || keyObj.asymmetricKeyDetails?.namedCurve !== CURVE
  ) {
    throw new Error('invalid_ec_curve');
  }
}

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

function encryptCredential(credential, knowledge, serverPrivateKeyPem) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const ephemeral = crypto.generateKeyPairSync('ec', {
    namedCurve: CURVE,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const serverPublic = crypto.createPublicKey(serverPrivateKeyPem);
  assertP256Key(serverPublic);
  const ephemeralPriv = crypto.createPrivateKey(ephemeral.privateKey);
  assertP256Key(ephemeralPriv);

  const ecdhSecret = crypto.diffieHellman({
    privateKey: ephemeralPriv,
    publicKey: serverPublic,
  });
  const dek = deriveDek(knowledge, salt, ecdhSecret);
  const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv, { authTagLength: 16 });
  cipher.setAAD(AAD_V4);
  const plaintext = Buffer.from(JSON.stringify(credential), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    version: 4,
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
  if (
    !envelope
    || (envelope.version !== 2 && envelope.version !== 3 && envelope.version !== 4)
    || envelope.cipher !== 'aes-256-gcm'
  ) {
    throw new Error('invalid_envelope');
  }
  const salt = Buffer.from(envelope.salt || '', 'base64url');
  const iv = Buffer.from(envelope.iv || '', 'base64url');
  const authTag = Buffer.from(envelope.authTag || '', 'base64url');
  const ciphertext = Buffer.from(envelope.ciphertext || '', 'base64url');
  if (salt.length !== 16 || iv.length !== 12 || authTag.length !== 16 || !ciphertext.length) {
    throw new Error('invalid_envelope');
  }
  const serverPriv = crypto.createPrivateKey(serverPrivateKeyPem);
  const ephemeralPub = crypto.createPublicKey(envelope.ephemeralPublicKey);
  assertP256Key(serverPriv);
  assertP256Key(ephemeralPub);

  const ecdhSecret = crypto.diffieHellman({
    privateKey: serverPriv,
    publicKey: ephemeralPub,
  });
  const dek = deriveDek(knowledge, salt, ecdhSecret);
  const decipher = crypto.createDecipheriv('aes-256-gcm', dek, iv, { authTagLength: 16 });
  if (envelope.version === 4) {
    decipher.setAAD(AAD_V4);
  }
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
