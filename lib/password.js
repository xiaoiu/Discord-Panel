'use strict';
const crypto = require('node:crypto');

function scryptHash(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16);
    crypto.scrypt(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (err, derived) => {
      if (err) return reject(err);
      resolve(`scrypt$32768$8$1$${salt.toString('base64url')}$${derived.toString('base64url')}`);
    });
  });
}

async function checkPassword(password, encoded) {
  const parts = String(encoded || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltText, hashText] = parts;
  if (n !== '32768' || r !== '8' || p !== '1') return false;
  const expected = Buffer.from(hashText, 'base64url');
  if (expected.length !== 64) return false;
  const actual = await new Promise((resolve, reject) => {
    crypto.scrypt(
      password,
      Buffer.from(saltText, 'base64url'),
      64,
      { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
      (err, key) => (err ? reject(err) : resolve(key)),
    );
  });
  return crypto.timingSafeEqual(actual, expected);
}

module.exports = {
  scryptHash,
  checkPassword,
};
