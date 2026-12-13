'use strict';
/**
 * Browser-side challenge-response login (PAKE-lite).
 * Enforces CSPRNG (`crypto.getRandomValues`), minimum PBKDF2 iteration floor (250,000),
 * strict legacy-upgrade gating (`needsUpgrade === true` only), and cross-salt password history proofs.
 */
(() => {
  const MIN_ITERATIONS = 250000;
  const MAX_ITERATIONS = 2000000;
  const enc = new TextEncoder();

  function b64urlToBytes(s) {
    const t = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
    const pad = t.length % 4 ? '===='.slice(t.length % 4) : '';
    const bin = atob(t + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }

  function bytesToB64url(bytes) {
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  function utf8Bytes(str) {
    return enc.encode(str);
  }

  function concatBytes(a, b) {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  function rotr(x, n) {
    return (x >>> n) | (x << (32 - n));
  }

  function sha256(message) {
    const msg = message instanceof Uint8Array ? message : utf8Bytes(String(message));
    const bitLen = msg.length * 8;
    const withPad = new Uint8Array((((msg.length + 9) >> 6) + 1) << 6);
    withPad.set(msg);
    withPad[msg.length] = 0x80;
    const dv = new DataView(withPad.buffer);
    dv.setUint32(withPad.length - 4, bitLen >>> 0, false);
    dv.setUint32(withPad.length - 8, Math.floor(bitLen / 0x100000000), false);

    const H = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    const w = new Uint32Array(64);
    for (let i = 0; i < withPad.length; i += 64) {
      for (let t = 0; t < 16; t += 1) w[t] = dv.getUint32(i + t * 4, false);
      for (let t = 16; t < 64; t += 1) {
        const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
        const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
        w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
      }
      let [a, b, c, d, e, f, g, h] = H;
      for (let t = 0; t < 64; t += 1) {
        const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        const ch = (e & f) ^ (~e & g);
        const temp1 = (h + S1 + ch + K[t] + w[t]) >>> 0;
        const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const temp2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e;
        e = (d + temp1) >>> 0;
        d = c; c = b; b = a;
        a = (temp1 + temp2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0;
      H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0;
      H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    const out = new Uint8Array(32);
    new DataView(out.buffer).setUint32(0, H[0], false);
    new DataView(out.buffer).setUint32(4, H[1], false);
    new DataView(out.buffer).setUint32(8, H[2], false);
    new DataView(out.buffer).setUint32(12, H[3], false);
    new DataView(out.buffer).setUint32(16, H[4], false);
    new DataView(out.buffer).setUint32(20, H[5], false);
    new DataView(out.buffer).setUint32(24, H[6], false);
    new DataView(out.buffer).setUint32(28, H[7], false);
    return out;
  }

  function hmacSha256(keyBytes, message) {
    let key = keyBytes instanceof Uint8Array ? keyBytes : utf8Bytes(String(keyBytes));
    if (key.length > 64) key = sha256(key);
    const pad = new Uint8Array(64);
    pad.set(key);
    const innerPad = new Uint8Array(64);
    const outerPad = new Uint8Array(64);
    for (let i = 0; i < 64; i += 1) {
      innerPad[i] = pad[i] ^ 0x36;
      outerPad[i] = pad[i] ^ 0x5c;
    }
    return sha256(concatBytes(outerPad, sha256(concatBytes(innerPad, message))));
  }

  function pbkdf2Js(passwordBytes, saltBytes, iterations, dkLen) {
    const hashLen = 32;
    const blocks = Math.ceil(dkLen / hashLen);
    const out = new Uint8Array(blocks * hashLen);
    const saltBlock = new Uint8Array(saltBytes.length + 4);
    saltBlock.set(saltBytes);
    for (let i = 1; i <= blocks; i += 1) {
      saltBlock[saltBytes.length] = (i >>> 24) & 0xff;
      saltBlock[saltBytes.length + 1] = (i >>> 16) & 0xff;
      saltBlock[saltBytes.length + 2] = (i >>> 8) & 0xff;
      saltBlock[saltBytes.length + 3] = i & 0xff;
      let u = hmacSha256(passwordBytes, saltBlock);
      const t = new Uint8Array(u);
      for (let n = 1; n < iterations; n += 1) {
        u = hmacSha256(passwordBytes, u);
        for (let j = 0; j < hashLen; j += 1) t[j] ^= u[j];
      }
      out.set(t, (i - 1) * hashLen);
    }
    return out.slice(0, dkLen);
  }

  const subtle = (
    typeof window !== 'undefined'
    && window.isSecureContext
    && typeof crypto !== 'undefined'
    && crypto.subtle
  ) ? crypto.subtle : null;

  function normalizeIterations(iterations) {
    const iter = Number(iterations || MIN_ITERATIONS);
    if (!Number.isInteger(iter) || iter < MIN_ITERATIONS || iter > MAX_ITERATIONS) {
      throw new Error('安全校验失败，请刷新后重试');
    }
    return iter;
  }

  async function deriveVerifier(password, saltB64, iterations = MIN_ITERATIONS) {
    const salt = b64urlToBytes(saltB64);
    if (salt.length < 16 || salt.length > 64) {
      throw new Error('登录证明材料格式无效');
    }
    const iter = normalizeIterations(iterations);
    if (subtle) {
      try {
        const key = await subtle.importKey(
          'raw', enc.encode(password), 'PBKDF2', false, ['deriveBits'],
        );
        const bits = await subtle.deriveBits(
          { name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' },
          key,
          256,
        );
        return new Uint8Array(bits);
      } catch {
        /* fall through to pure-JS PBKDF2 */
      }
    }
    return pbkdf2Js(enc.encode(password), salt, iter, 32);
  }

  async function hmacProof(verifierBytes, challengeB64) {
    const challenge = b64urlToBytes(challengeB64);
    if (subtle) {
      try {
        const key = await subtle.importKey(
          'raw', verifierBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
        );
        const sig = await subtle.sign('HMAC', key, challenge);
        return new Uint8Array(sig);
      } catch {
        /* fall through */
      }
    }
    return hmacSha256(verifierBytes, challenge);
  }

  // SEC-26: Require genuine Web Crypto CSPRNG; never silently fall back to Math.random()
  function randomBytes(n) {
    if (typeof crypto === 'undefined' || typeof crypto.getRandomValues !== 'function') {
      throw new Error('当前浏览器缺少加密安全随机数支持');
    }
    const out = new Uint8Array(n);
    crypto.getRandomValues(out);
    return out;
  }

  async function performLogin(username, password, api) {
    const ch = await api('/api/auth/challenge', {
      method: 'POST',
      body: JSON.stringify({ username }),
      allow401: true,
    });
    // SEC-06: Only use one-time legacy upgrade when server explicitly flags a genuinely unmigrated scrypt account
    if (ch.needsUpgrade === true) {
      return api('/api/login', {
        method: 'POST',
        body: JSON.stringify({ username, password }),
        allow401: true,
      });
    }
    const salt = ch.salt || bytesToB64url(randomBytes(16));
    const verifier = await deriveVerifier(password, salt, ch.iterations);
    const proof = await hmacProof(verifier, ch.challenge);
    return api('/api/login', {
      method: 'POST',
      body: JSON.stringify({
        username,
        challengeId: ch.challengeId,
        proof: bytesToB64url(proof),
      }),
      allow401: true,
    });
  }

  async function makeLoginMaterial(password) {
    const salt = randomBytes(16);
    const saltB64 = bytesToB64url(salt);
    const verifier = await deriveVerifier(password, saltB64, MIN_ITERATIONS);
    return {
      loginSalt: saltB64,
      loginVerifier: bytesToB64url(verifier),
      iterations: MIN_ITERATIONS,
    };
  }

  async function derivePriorVerifiers(password, salts = [], iterations = MIN_ITERATIONS) {
    const list = Array.isArray(salts) ? salts : [];
    const out = [];
    for (const saltB64 of list) {
      if (typeof saltB64 !== 'string' || !saltB64) continue;
      const v = await deriveVerifier(password, saltB64, iterations);
      out.push({ salt: saltB64, verifier: bytesToB64url(v) });
    }
    return out;
  }

  async function provePassword(username, password, api) {
    const ch = await api('/api/auth/challenge', {
      method: 'POST',
      body: JSON.stringify({ username }),
      allow401: true,
    });
    if (ch.needsUpgrade === true) {
      return { legacy: true, password };
    }
    const salt = ch.salt || bytesToB64url(randomBytes(16));
    const verifier = await deriveVerifier(password, salt, ch.iterations);
    const proof = await hmacProof(verifier, ch.challenge);
    return {
      challengeId: ch.challengeId,
      proof: bytesToB64url(proof),
      verifierB64: bytesToB64url(verifier),
    };
  }

  window.loginCrypto = {
    deriveVerifier,
    hmacProof,
    performLogin,
    makeLoginMaterial,
    derivePriorVerifiers,
    provePassword,
    bytesToB64url,
    b64urlToBytes,
    _pureJs: { sha256, hmacSha256, pbkdf2Js },
  };
})();
