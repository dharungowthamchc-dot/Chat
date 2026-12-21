import crypto from 'node:crypto';

/**
 * Minimal deterministic CBOR decoder covering WebAuthn attestationObject and COSE public keys.
 * @param {Buffer} buf
 * @returns {any}
 */
export function decodeCbor(buf) {
  let offset = 0;

  function readUint(lenBytes) {
    let val = 0;
    for (let i = 0; i < lenBytes; i += 1) {
      val = val * 256 + buf[offset + i];
    }
    offset += lenBytes;
    return val;
  }

  function readLength(addInfo) {
    if (addInfo < 24) return addInfo;
    if (addInfo === 24) return readUint(1);
    if (addInfo === 25) return readUint(2);
    if (addInfo === 26) return readUint(4);
    if (addInfo === 27) {
      const hi = readUint(4);
      const lo = readUint(4);
      return hi * 2 ** 32 + lo;
    }
    throw new Error(`Unsupported CBOR additional info: ${addInfo}`);
  }

  function readItem() {
    if (offset >= buf.length) throw new Error('Unexpected end of CBOR input');
    const initial = buf[offset];
    offset += 1;
    const major = initial >> 5;
    const addInfo = initial & 0x1f;

    if (major === 0) return readLength(addInfo);
    if (major === 1) return -1 - readLength(addInfo);
    if (major === 2) {
      const len = readLength(addInfo);
      const slice = buf.subarray(offset, offset + len);
      offset += len;
      return Buffer.from(slice);
    }
    if (major === 3) {
      const len = readLength(addInfo);
      const str = buf.subarray(offset, offset + len).toString('utf8');
      offset += len;
      return str;
    }
    if (major === 4) {
      const len = readLength(addInfo);
      const arr = [];
      for (let i = 0; i < len; i += 1) arr.push(readItem());
      return arr;
    }
    if (major === 5) {
      const len = readLength(addInfo);
      const obj = new Map();
      for (let i = 0; i < len; i += 1) {
        const k = readItem();
        const v = readItem();
        obj.set(k, v);
      }
      return obj;
    }
    if (major === 7) {
      if (addInfo === 20) return false;
      if (addInfo === 21) return true;
      if (addInfo === 22) return null;
    }
    throw new Error(`Unsupported CBOR major type ${major}`);
  }

  return readItem();
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest();
}

export function toBase64Url(buf) {
  return Buffer.from(buf).toString('base64url');
}

export function fromBase64Url(str) {
  return Buffer.from(String(str || ''), 'base64url');
}

/**
 * Converts a COSE key Map into a Node.js crypto KeyObject (supports ES256 P-256 and RS256).
 * @param {Map<any, any>} coseMap
 * @returns {{ keyObject: crypto.KeyObject, alg: number }}
 */
export function coseKeyToKeyObject(coseMap) {
  const kty = coseMap.get(1);
  const alg = coseMap.get(3);

  if (kty === 2) {
    // EC2 key (P-256 / ES256)
    const crv = coseMap.get(-1);
    const x = coseMap.get(-2);
    const y = coseMap.get(-3);
    if (crv !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y)) {
      throw new Error('Only EC P-256 (ES256) elliptic curve credentials are supported.');
    }
    const keyObject = crypto.createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: toBase64Url(x),
        y: toBase64Url(y),
      },
      format: 'jwk',
    });
    return { keyObject, alg: typeof alg === 'number' ? alg : -7 };
  }

  if (kty === 3) {
    // RSA key (RS256)
    const n = coseMap.get(-1);
    const e = coseMap.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e)) {
      throw new Error('Invalid RSA COSE public key.');
    }
    const keyObject = crypto.createPublicKey({
      key: {
        kty: 'RSA',
        n: toBase64Url(n),
        e: toBase64Url(e),
      },
      format: 'jwk',
    });
    return { keyObject, alg: typeof alg === 'number' ? alg : -257 };
  }

  throw new Error(`Unsupported COSE key type: ${kty}`);
}

export function parseAuthenticatorData(authDataBuf) {
  if (!Buffer.isBuffer(authDataBuf) || authDataBuf.length < 37) {
    throw new Error('Invalid WebAuthn authenticatorData.');
  }
  const rpIdHash = authDataBuf.subarray(0, 32);
  const flags = authDataBuf[32];
  const userPresent = Boolean(flags & 0x01);
  const userVerified = Boolean(flags & 0x04);
  const hasAttestedCredential = Boolean(flags & 0x40);
  const signCount = authDataBuf.readUInt32BE(33);

  let credentialId = null;
  let coseKey = null;
  if (hasAttestedCredential) {
    if (authDataBuf.length < 55) {
      throw new Error('Truncated attested credential data.');
    }
    const credIdLen = authDataBuf.readUInt16BE(53);
    const credStart = 55;
    const credEnd = credStart + credIdLen;
    if (authDataBuf.length < credEnd) {
      throw new Error('Truncated WebAuthn credentialId.');
    }
    credentialId = authDataBuf.subarray(credStart, credEnd);
    if (authDataBuf.length > credEnd) {
      coseKey = decodeCbor(authDataBuf.subarray(credEnd));
    }
  }

  return {
    rpIdHash,
    flags,
    userPresent,
    userVerified,
    signCount,
    credentialId,
    coseKey,
  };
}

export function signAuthToken(payload, secret, ttlSeconds) {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const body = toBase64Url(Buffer.from(JSON.stringify({ ...payload, exp }), 'utf8'));
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyAuthToken(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(fromBase64Url(body).toString('utf8'));
    if (!parsed || typeof parsed.exp !== 'number' || parsed.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function createChallengeStore() {
  /** @type {Map<string, { challenge: string, userId: string, rpId: string, purpose: 'register' | 'login', expiresAt: number }>} */
  const pending = new Map();

  function issue({ userId, rpId, purpose }) {
    const challenge = toBase64Url(crypto.randomBytes(32));
    const expiresAt = Date.now() + 5 * 60 * 1000;
    pending.set(challenge, { challenge, userId, rpId, purpose, expiresAt });

    // Prune expired challenges
    const now = Date.now();
    for (const [key, item] of pending.entries()) {
      if (item.expiresAt < now) pending.delete(key);
    }
    return challenge;
  }

  function consume(challenge, expectedPurpose, expectedUserId) {
    const key = String(challenge || '');
    const record = pending.get(key);
    pending.delete(key);
    if (!record || record.expiresAt < Date.now()) {
      throw new Error('Biometric verification challenge expired. Please try again.');
    }
    if (record.purpose !== expectedPurpose || record.userId !== expectedUserId) {
      throw new Error('Biometric challenge mismatch.');
    }
    return record;
  }

  return { issue, consume };
}

function assertValidClientData(clientDataB64, expectedType, expectedChallenge, requestOrigin, expectedRpId) {
  const clientDataBuf = fromBase64Url(clientDataB64);
  const clientData = JSON.parse(clientDataBuf.toString('utf8'));
  if (clientData.type !== expectedType) {
    throw new Error('Unexpected WebAuthn ceremony type.');
  }
  if (clientData.challenge !== expectedChallenge) {
    throw new Error('WebAuthn challenge mismatch.');
  }
  if (requestOrigin && clientData.origin !== requestOrigin) {
    throw new Error('WebAuthn origin mismatch.');
  }
  try {
    const originHost = new URL(clientData.origin).hostname;
    if (originHost !== expectedRpId && !originHost.endsWith(`.${expectedRpId}`)) {
      throw new Error('WebAuthn RP ID does not match origin.');
    }
  } catch (err) {
    throw new Error(err?.message || 'Invalid WebAuthn origin.');
  }
  return clientDataBuf;
}

export function verifyWebAuthnRegistration({
  challengeRecord,
  requestOrigin,
  credential,
}) {
  const response = credential?.response || {};
  assertValidClientData(
    response.clientDataJSON,
    'webauthn.create',
    challengeRecord.challenge,
    requestOrigin,
    challengeRecord.rpId
  );

  const attestationBuf = fromBase64Url(response.attestationObject);
  const attestation = decodeCbor(attestationBuf);
  const authDataBuf = attestation.get('authData');
  const parsed = parseAuthenticatorData(authDataBuf);

  const expectedRpHash = sha256(Buffer.from(challengeRecord.rpId, 'utf8'));
  if (!crypto.timingSafeEqual(parsed.rpIdHash, expectedRpHash)) {
    throw new Error('WebAuthn RP ID hash mismatch.');
  }
  if (!parsed.userPresent || !parsed.userVerified) {
    throw new Error('Biometric or device PIN verification was not completed.');
  }

  let keyObject;
  let alg = -7;
  if (response.publicKeySpki) {
    keyObject = crypto.createPublicKey({
      key: fromBase64Url(response.publicKeySpki),
      format: 'der',
      type: 'spki',
    });
    if (typeof response.publicKeyAlgorithm === 'number') {
      alg = response.publicKeyAlgorithm;
    }
  } else if (parsed.coseKey) {
    ({ keyObject, alg } = coseKeyToKeyObject(parsed.coseKey));
  } else {
    throw new Error('Public key missing from WebAuthn registration.');
  }

  const credId = parsed.credentialId ? toBase64Url(parsed.credentialId) : String(credential.id || '');
  if (!credId) {
    throw new Error('Missing WebAuthn credential ID.');
  }

  return {
    id: credId,
    publicKeyPem: keyObject.export({ type: 'spki', format: 'pem' }).toString(),
    alg,
    signCount: parsed.signCount,
    label: String(credential.label || 'Biometric Passkey').slice(0, 48),
    createdAt: new Date().toISOString(),
  };
}

export function verifyWebAuthnAssertion({
  challengeRecord,
  requestOrigin,
  storedCredential,
  credential,
}) {
  const response = credential?.response || {};
  const clientDataBuf = assertValidClientData(
    response.clientDataJSON,
    'webauthn.get',
    challengeRecord.challenge,
    requestOrigin,
    challengeRecord.rpId
  );

  const authDataBuf = fromBase64Url(response.authenticatorData);
  const parsed = parseAuthenticatorData(authDataBuf);

  const expectedRpHash = sha256(Buffer.from(challengeRecord.rpId, 'utf8'));
  if (!crypto.timingSafeEqual(parsed.rpIdHash, expectedRpHash)) {
    throw new Error('WebAuthn RP ID hash mismatch.');
  }
  if (!parsed.userPresent || !parsed.userVerified) {
    throw new Error('Biometric verification flag was not confirmed.');
  }

  const signedPayload = Buffer.concat([authDataBuf, sha256(clientDataBuf)]);
  const signatureBuf = fromBase64Url(response.signature);
  const pubKeyObj = crypto.createPublicKey(storedCredential.publicKeyPem);

  const verified = crypto.verify('sha256', signedPayload, pubKeyObj, signatureBuf);
  if (!verified) {
    throw new Error('Biometric cryptographic signature verification failed.');
  }

  if (parsed.signCount > 0 && storedCredential.signCount > 0 && parsed.signCount <= storedCredential.signCount) {
    throw new Error('WebAuthn authenticator signCount anomaly detected.');
  }

  return parsed.signCount;
}
