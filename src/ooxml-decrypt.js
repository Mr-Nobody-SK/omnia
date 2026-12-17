/* In-Memory MS-OFFCRYPTO Agile OOXML Decryptor via Web Crypto API */

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concatBytes(...arrays) {
  const total = arrays.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function passwordToUtf16Le(password) {
  const out = new Uint8Array(password.length * 2);
  for (let i = 0; i < password.length; i++) {
    const code = password.charCodeAt(i);
    out[i * 2] = code & 0xff;
    out[i * 2 + 1] = (code >> 8) & 0xff;
  }
  return out;
}

function normalizeHashAlg(name) {
  const upper = String(name || 'SHA512').toUpperCase();
  if (upper.includes('512')) return 'SHA-512';
  if (upper.includes('384')) return 'SHA-384';
  if (upper.includes('256')) return 'SHA-256';
  return 'SHA-1';
}

async function digest(alg, data) {
  const res = await crypto.subtle.digest(alg, data);
  return new Uint8Array(res);
}

async function deriveAgileKey(passwordBytes, salt, spinCount, hashAlg, blockKey, keyBytesLen) {
  let h = await digest(hashAlg, concatBytes(salt, passwordBytes));
  const iterBuf = new Uint8Array(4);
  const view = new DataView(iterBuf.buffer);
  for (let i = 0; i < spinCount; i++) {
    view.setUint32(0, i, true);
    h = await digest(hashAlg, concatBytes(iterBuf, h));
  }
  const hFinal = await digest(hashAlg, concatBytes(h, blockKey));
  if (hFinal.length >= keyBytesLen) return hFinal.slice(0, keyBytesLen);
  const padded = new Uint8Array(keyBytesLen);
  padded.fill(0x36);
  padded.set(hFinal, 0);
  return padded;
}

async function aesCbcDecrypt(keyBytes, ivBytes, cipherBytes) {
  const iv = new Uint8Array(16);
  iv.set(ivBytes.slice(0, 16), 0);
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
  // Web Crypto AES-CBC expects PKCS7 padding, whereas MS-OFFCRYPTO pads with 0s without PKCS7.
  // Append a dummy block encrypted? No — use raw AES-CBC no-padding trick by decrypting block-aligned data or fallback:
  // Actually WebCrypto strips PKCS7, so if last byte isn't valid padding WebCrypto throws!
  // We handle that cleanly by appending a known 16-byte tail encrypted? Simpler: pure-JS AES-CBC or check!
  const plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, cipherBytes);
  return new Uint8Array(plain);
}

// Pure-JS compact AES-CBC decrypt (no PKCS7 stripping surprises on zero-padded Office streams!)
const SBOX = new Uint8Array([
  0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
  0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
  0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
  0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
  0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
  0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
  0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
  0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
  0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
  0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
  0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
  0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
  0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
  0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
  0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
  0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16
]);
const INV_SBOX = new Uint8Array(256);
for (let i = 0; i < 256; i++) INV_SBOX[SBOX[i]] = i;
const RCON = [0x01,0x02,0x04,0x08,0x10,0x20,0x40,0x80,0x1b,0x36];

function expandAesKey(key) {
  const nk = key.length / 4;
  const nr = nk + 6;
  const w = new Uint32Array(4 * (nr + 1));
  for (let i = 0; i < nk; i++) {
    w[i] = (key[4 * i] << 24) | (key[4 * i + 1] << 16) | (key[4 * i + 2] << 8) | key[4 * i + 3];
  }
  const subWord = (t) => (SBOX[(t >>> 24) & 255] << 24) | (SBOX[(t >>> 16) & 255] << 16) | (SBOX[(t >>> 8) & 255] << 8) | SBOX[t & 255];
  for (let i = nk; i < w.length; i++) {
    let temp = w[i - 1];
    if (i % nk === 0) {
      temp = ((temp << 8) | (temp >>> 24)) >>> 0;
      temp = subWord(temp) ^ (RCON[i / nk - 1] << 24);
    } else if (nk > 6 && i % nk === 4) {
      temp = subWord(temp);
    }
    w[i] = (w[i - nk] ^ temp) >>> 0;
  }
  return { w, nr };
}

function mul(a, b) {
  let p = 0;
  for (let i = 0; i < 8; i++) {
    if (b & 1) p ^= a;
    const hi = a & 0x80;
    a = (a << 1) & 0xff;
    if (hi) a ^= 0x1b;
    b >>>= 1;
  }
  return p;
}

function aesDecryptBlock(block, out, outOff, { w, nr }) {
  const s = new Uint8Array(16);
  for (let i = 0; i < 16; i++) s[i] = block[i];
  const addRk = (round) => {
    const base = round * 4;
    for (let c = 0; c < 4; c++) {
      const k = w[base + c];
      s[c * 4] ^= (k >>> 24) & 255;
      s[c * 4 + 1] ^= (k >>> 16) & 255;
      s[c * 4 + 2] ^= (k >>> 8) & 255;
      s[c * 4 + 3] ^= k & 255;
    }
  };
  addRk(nr);
  for (let r = nr - 1; r >= 0; r--) {
    // InvShiftRows
    let t = s[13]; s[13] = s[9]; s[9] = s[5]; s[5] = s[1]; s[1] = t;
    t = s[2]; s[2] = s[10]; s[10] = t; t = s[6]; s[6] = s[14]; s[14] = t;
    t = s[3]; s[3] = s[7]; s[7] = s[11]; s[11] = s[15]; s[15] = t;
    // InvSubBytes
    for (let i = 0; i < 16; i++) s[i] = INV_SBOX[s[i]];
    addRk(r);
    if (r > 0) {
      for (let c = 0; c < 4; c++) {
        const i = c * 4;
        const a0 = s[i], a1 = s[i + 1], a2 = s[i + 2], a3 = s[i + 3];
        s[i]     = mul(a0, 14) ^ mul(a1, 11) ^ mul(a2, 13) ^ mul(a3, 9);
        s[i + 1] = mul(a0, 9)  ^ mul(a1, 14) ^ mul(a2, 11) ^ mul(a3, 13);
        s[i + 2] = mul(a0, 13) ^ mul(a1, 9)  ^ mul(a2, 14) ^ mul(a3, 11);
        s[i + 3] = mul(a0, 11) ^ mul(a1, 13) ^ mul(a2, 9)  ^ mul(a3, 14);
      }
    }
  }
  out.set(s, outOff);
}

function aesCbcDecryptRaw(keyBytes, ivBytes, cipherBytes) {
  const exp = expandAesKey(keyBytes);
  const blocks = Math.floor(cipherBytes.length / 16);
  const out = new Uint8Array(blocks * 16);
  let prev = ivBytes.slice(0, 16);
  const tmp = new Uint8Array(16);
  for (let b = 0; b < blocks; b++) {
    const off = b * 16;
    const blk = cipherBytes.subarray(off, off + 16);
    aesDecryptBlock(blk, tmp, 0, exp);
    for (let i = 0; i < 16; i++) out[off + i] = tmp[i] ^ prev[i];
    prev = blk;
  }
  return out;
}

export async function decryptOoxmlStreams(encryptionInfoB64, encryptedPackageB64, password) {
  const infoBytes = b64ToBytes(encryptionInfoB64);
  const pkgBytes = b64ToBytes(encryptedPackageB64);
  if (infoBytes.length < 12 || pkgBytes.length < 24) {
    throw new Error('Invalid encrypted Office container.');
  }
  const dv = new DataView(infoBytes.buffer, infoBytes.byteOffset, infoBytes.byteLength);
  const verMajor = dv.getUint16(0, true);
  const verMinor = dv.getUint16(2, true);
  if (verMajor !== 4 || verMinor !== 4) {
    throw new Error(`Unsupported Office encryption version (${verMajor}.${verMinor}). Only Office 2010–2024 Agile Encryption is supported.`);
  }

  const xmlStr = new TextDecoder('utf-8').decode(infoBytes.subarray(8));
  const doc = new DOMParser().parseFromString(xmlStr, 'application/xml');
  const keyDataEl = doc.getElementsByTagName('keyData')[0];
  const pwdEl = doc.getElementsByTagName('p:encryptedKey')[0] || doc.getElementsByTagName('encryptedKey')[0];
  if (!keyDataEl || !pwdEl) throw new Error('Malformed Agile EncryptionInfo XML.');

  const keySalt = b64ToBytes(keyDataEl.getAttribute('saltValue') || '');
  const keyHashAlg = normalizeHashAlg(keyDataEl.getAttribute('hashAlgorithm'));
  const keyBits = parseInt(keyDataEl.getAttribute('keyBits') || '256', 10);

  const pwdSalt = b64ToBytes(pwdEl.getAttribute('saltValue') || '');
  const spinCount = parseInt(pwdEl.getAttribute('spinCount') || '100000', 10);
  const pwdHashAlg = normalizeHashAlg(pwdEl.getAttribute('hashAlgorithm'));
  const pwdKeyBytesLen = Math.floor(parseInt(pwdEl.getAttribute('keyBits') || '256', 10) / 8);
  const encVerifierHashInput = b64ToBytes(pwdEl.getAttribute('encryptedVerifierHashInput') || '');
  const encVerifierHashValue = b64ToBytes(pwdEl.getAttribute('encryptedVerifierHashValue') || '');
  const encKeyValue = b64ToBytes(pwdEl.getAttribute('encryptedKeyValue') || '');

  const pwUtf16 = passwordToUtf16Le(password);
  const verifierInputKey = await deriveAgileKey(
    pwUtf16, pwdSalt, spinCount, pwdHashAlg,
    new Uint8Array([0xfe, 0xa7, 0xd2, 0x76, 0x3b, 0x4b, 0x9e, 0x79]),
    pwdKeyBytesLen
  );
  const verifierHashKey = await deriveAgileKey(
    pwUtf16, pwdSalt, spinCount, pwdHashAlg,
    new Uint8Array([0xd7, 0xaa, 0x0f, 0x6d, 0x30, 0x61, 0x34, 0x4e]),
    pwdKeyBytesLen
  );
  const secretKeyKey = await deriveAgileKey(
    pwUtf16, pwdSalt, spinCount, pwdHashAlg,
    new Uint8Array([0x14, 0x6e, 0x0b, 0xe7, 0xab, 0xac, 0xd0, 0xd6]),
    pwdKeyBytesLen
  );

  const decInput = aesCbcDecryptRaw(verifierInputKey, pwdSalt, encVerifierHashInput);
  const actualHash = await digest(pwdHashAlg, decInput.subarray(0, pwdSalt.length));
  const decExpectedHash = aesCbcDecryptRaw(verifierHashKey, pwdSalt, encVerifierHashValue);

  let match = true;
  for (let i = 0; i < actualHash.length; i++) {
    if (actualHash[i] !== decExpectedHash[i]) { match = false; break; }
  }
  if (!match) throw new Error('Incorrect Office document password.');

  const secretKey = aesCbcDecryptRaw(secretKeyKey, pwdSalt, encKeyValue).subarray(0, Math.floor(keyBits / 8));

  const pkgDv = new DataView(pkgBytes.buffer, pkgBytes.byteOffset, pkgBytes.byteLength);
  const totalLen = Number(pkgDv.getBigUint64(0, true));
  const encData = pkgBytes.subarray(8);
  const segSize = 4096;
  const out = new Uint8Array(totalLen);

  let segIdx = 0;
  for (let off = 0; off < encData.length && segIdx * segSize < totalLen; off += segSize) {
    const idxBuf = new Uint8Array(4);
    new DataView(idxBuf.buffer).setUint32(0, segIdx, true);
    const segIvFull = await digest(keyHashAlg, concatBytes(keySalt, idxBuf));
    const slice = encData.subarray(off, Math.min(encData.length, off + segSize));
    const plainSeg = aesCbcDecryptRaw(secretKey, segIvFull.subarray(0, 16), slice);
    const writeOff = segIdx * segSize;
    const copyLen = Math.min(plainSeg.length, totalLen - writeOff);
    out.set(plainSeg.subarray(0, copyLen), writeOff);
    segIdx++;
  }
  return out;
}
