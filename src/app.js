import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { Server } from 'socket.io';
import { createChatStore, normalizeUserId } from './store.js';
import { registerSocketHandlers } from './socketHandler.js';
import { createPushService } from './pushService.js';
import { generateBotReply, getJarvisCapabilities } from './botService.js';
import { synthesizeCallSpeech, translateCallText, translateSpokenAudio } from './translateService.js';
import {
  createChallengeStore,
  signAuthToken,
  toBase64Url,
  verifyAuthToken,
  verifyWebAuthnAssertion,
  verifyWebAuthnRegistration,
} from './webauthn.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Builds the Express app, HTTP/HTTPS server, and Socket.IO instance.
 * Exported as a factory so tests can spin up isolated server instances.
 * @param {{ dataDir?: string, corsOrigin?: string | string[] | boolean, botDelayMs?: number, httpsOptions?: { key: Buffer | string, cert: Buffer | string } | null }} [options]
 */
export function createChatApp(options = {}) {
  const app = express();
  app.set('trust proxy', 1);
  const isHttps = Boolean(options.httpsOptions);
  const server = options.httpsOptions
    ? https.createServer(options.httpsOptions, app)
    : http.createServer(app);
  const corsOrigin = options.corsOrigin || process.env.CORS_ORIGIN || true;

  const io = new Server(server, {
    cors: {
      origin: corsOrigin,
      methods: ['GET', 'POST', 'DELETE'],
      credentials: true,
    },
    maxHttpBufferSize: 10 * 1024 * 1024,
  });

  const store = createChatStore(options.dataDir);
  const pushService = createPushService(store, { sendFn: options.pushSendFn });
  const challenges = createChallengeStore();
  const { declineCall } = registerSocketHandlers(io, store, {
    botDelayMs: options.botDelayMs,
    pushService,
    llmFetch: options.llmFetch,
  });

  function resolveRpId(req, requestedRpId) {
    const originHeader = req.get('origin');
    let originHost = null;
    if (originHeader) {
      try {
        originHost = new URL(originHeader).hostname;
      } catch {
        originHost = null;
      }
    }
    const candidate = String(requestedRpId || originHost || req.hostname || 'localhost').trim().toLowerCase();
    if (/^(\d+\.){3}\d+$/.test(candidate) || candidate.includes(':')) {
      throw new Error('Biometric passkeys require a domain name (such as localhost or your HTTPS domain), not a raw IP.');
    }
    if (originHost && originHost !== candidate && !originHost.endsWith(`.${candidate}`)) {
      throw new Error('RP ID does not match request origin.');
    }
    return candidate;
  }

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'geolocation=(), payment=(), usb=()');
    next();
  });
  app.use(
    cors({
      origin: corsOrigin,
      methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization'],
      credentials: true,
    })
  );
  app.use(express.json({ limit: '3mb' }));

  const rateBuckets = new Map();
  function rateLimit(keyPrefix, maxRequests = 60, windowMs = 60_000) {
    return (req, res, next) => {
      const ip = req.ip || req.socket?.remoteAddress || 'unknown';
      const bucketKey = `${keyPrefix}:${ip}`;
      const now = Date.now();
      let bucket = rateBuckets.get(bucketKey);
      if (!bucket || now - bucket.start > windowMs) {
        bucket = { start: now, count: 0 };
        rateBuckets.set(bucketKey, bucket);
      }
      bucket.count += 1;
      if (bucket.count > maxRequests) {
        res.status(429).json({ ok: false, error: 'Too many requests. Please wait a moment and try again.' });
        return;
      }
      next();
    };
  }

  function extractSessionToken(req) {
    const authHeader = req.get('authorization') || '';
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      return authHeader.slice(7).trim();
    }
    return String(req.body?.sessionToken || req.query?.sessionToken || '').trim();
  }

  function requireSessionUser(req, res, expectedUserId = null) {
    const token = extractSessionToken(req);
    const tokenPayload = verifyAuthToken(token, store.getAuthSecret());
    if (!tokenPayload || tokenPayload.purpose !== 'session') {
      res.status(401).json({ ok: false, error: 'Valid session token required.' });
      return null;
    }
    if (expectedUserId) {
      const expected = normalizeUserId(expectedUserId);
      if (tokenPayload.sub !== expected) {
        res.status(403).json({ ok: false, error: 'Access denied for this user resource.' });
        return null;
      }
    }
    return tokenPayload.sub;
  }

  const authRateLimit = rateLimit('auth', options.authRateLimitMax ?? 60, 60_000);

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      protocol: isHttps ? 'https' : 'http',
      timestamp: new Date().toISOString(),
      ...store.getStats(),
    });
  });

  app.get('/api/ssl-ca', (_req, res) => {
    const caPath = path.resolve(__dirname, '../../certs/whatschat-ca.crt');
    if (!fs.existsSync(caPath)) {
      res.status(404).json({ ok: false, error: 'Local Root CA certificate not found.' });
      return;
    }
    res.setHeader('Content-Type', 'application/x-x509-ca-cert');
    res.setHeader('Content-Disposition', 'attachment; filename="whatschat-ca.crt"');
    res.sendFile(caPath);
  });

  app.get('/api/jarvis/status', (_req, res) => {
    res.json({ ok: true, ...getJarvisCapabilities() });
  });

  app.post('/api/jarvis/ask', async (req, res) => {
    try {
      const { userId, prompt } = req.body || {};
      const cleanId = normalizeUserId(userId || 'guest') || 'guest';
      const user = store.getUser(cleanId);
      const reply = await generateBotReply({
        text: String(prompt || ''),
        senderId: user ? user.id : 'alice',
        senderName: user?.displayName || cleanId,
        store,
        llmFetch: options.llmFetch,
      });
      res.json({ ok: true, reply, ...getJarvisCapabilities() });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message || 'J.A.R.V.I.S. request failed.' });
    }
  });

  app.get('/api/push/vapid-public-key', (_req, res) => {
    res.json({ ok: true, publicKey: pushService.getPublicKey() });
  });

  app.post('/api/push/subscribe', (req, res) => {
    try {
      const { userId, sessionToken, subscription } = req.body || {};
      const id = normalizeUserId(userId);
      const tokenPayload = verifyAuthToken(sessionToken, store.getAuthSecret());
      if (!tokenPayload || tokenPayload.purpose !== 'session' || tokenPayload.sub !== id) {
        res.status(401).json({ ok: false, error: 'Valid session required.' });
        return;
      }
      const count = store.savePushSubscription(id, subscription);
      res.json({ ok: true, count });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message || 'Could not save push subscription.' });
    }
  });

  app.post('/api/push/unsubscribe', (req, res) => {
    const { userId, sessionToken, endpoint } = req.body || {};
    const id = normalizeUserId(userId);
    const tokenPayload = verifyAuthToken(sessionToken, store.getAuthSecret());
    if (!tokenPayload || tokenPayload.purpose !== 'session' || tokenPayload.sub !== id) {
      res.status(401).json({ ok: false, error: 'Valid session required.' });
      return;
    }
    store.removePushSubscription(id, endpoint);
    res.json({ ok: true });
  });

  app.post('/api/call/decline', (req, res) => {
    const { callId, userId, sessionToken } = req.body || {};
    const id = normalizeUserId(userId);
    const tokenPayload = verifyAuthToken(sessionToken, store.getAuthSecret());
    if (!tokenPayload || tokenPayload.purpose !== 'session' || tokenPayload.sub !== id) {
      res.status(401).json({ ok: false, error: 'Valid session required.' });
      return;
    }
    const declined = declineCall(callId, id);
    res.json({ ok: declined });
  });

  app.post('/api/e2ee/keys', (req, res) => {
    try {
      const { userId, sessionToken, publicKey, encryptedBackup } = req.body || {};
      const id = normalizeUserId(userId);
      const tokenPayload = verifyAuthToken(sessionToken, store.getAuthSecret());
      if (!tokenPayload || tokenPayload.purpose !== 'session' || tokenPayload.sub !== id) {
        res.status(401).json({ ok: false, error: 'Valid session required.' });
        return;
      }
      const user = store.setUserE2eeKeys(id, { publicKey, encryptedBackup });
      io.emit('users:updated', store.listContactsForUser(null));
      res.json({ ok: true, user });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message || 'Could not update encryption keys.' });
    }
  });

  app.post('/api/e2ee/backup', (req, res) => {
    const { userId, sessionToken } = req.body || {};
    const id = normalizeUserId(userId);
    const tokenPayload = verifyAuthToken(sessionToken, store.getAuthSecret());
    if (!tokenPayload || tokenPayload.purpose !== 'session' || tokenPayload.sub !== id) {
      res.status(401).json({ ok: false, error: 'Valid session required.' });
      return;
    }
    res.json({ ok: true, backup: store.getUserE2eeBackup(id) });
  });

  app.get('/api/call/ice-config', (req, res) => {
    const authedUserId = requireSessionUser(req, res);
    if (!authedUserId) return;

    const iceServers = [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
    ];
    const turnCfg = options.turnConfig || {};
    const rawTurnUrls = String(turnCfg.urls ?? process.env.TURN_URLS ?? '').trim();
    const turnUrls = rawTurnUrls
      ? rawTurnUrls.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    const turnSecret = String(turnCfg.secret ?? process.env.TURN_SECRET ?? '').trim();
    const turnUsername = String(turnCfg.username ?? process.env.TURN_USERNAME ?? '').trim();
    const turnPassword = String(turnCfg.password ?? process.env.TURN_PASSWORD ?? '').trim();

    let hasTurnRelay = false;
    if (turnUrls.length > 0 && turnSecret) {
      const expiry = Math.floor(Date.now() / 1000) + 12 * 3600;
      const username = `${expiry}:${authedUserId}`;
      const credential = crypto.createHmac('sha1', turnSecret).update(username).digest('base64');
      iceServers.push({ urls: turnUrls, username, credential });
      hasTurnRelay = true;
    } else if (turnUrls.length > 0 && turnUsername && turnPassword) {
      iceServers.push({ urls: turnUrls, username: turnUsername, credential: turnPassword });
      hasTurnRelay = true;
    }

    res.json({ ok: true, iceServers, hasTurnRelay });
  });

  app.post('/api/translate', rateLimit('translate', 120, 60_000), async (req, res) => {
    const authedUserId = requireSessionUser(req, res);
    if (!authedUserId) return;
    try {
      const { text, sourceLang, targetLang } = req.body || {};
      const translated = await translateCallText({
        text,
        sourceLang,
        targetLang,
        fetchFn: options.translateFetch || globalThis.fetch,
      });
      res.json(translated);
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message || 'Translation failed.' });
    }
  });

  app.post('/api/translate-audio', rateLimit('translate-audio', 90, 60_000), async (req, res) => {
    const authedUserId = requireSessionUser(req, res);
    if (!authedUserId) return;
    try {
      const { audioBase64, mimeType, sourceLang, targetLang } = req.body || {};
      const result = await translateSpokenAudio({
        audioBase64,
        mimeType,
        sourceLang,
        targetLang,
        fetchFn: options.translateFetch || globalThis.fetch,
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message || 'Audio translation failed.' });
    }
  });

  app.post('/api/tts', rateLimit('tts', 120, 60_000), async (req, res) => {
    const authedUserId = requireSessionUser(req, res);
    if (!authedUserId) return;
    try {
      const { text, lang } = req.body || {};
      const tts = await synthesizeCallSpeech({
        text,
        lang,
        fetchFn: options.ttsFetch || options.translateFetch || globalThis.fetch,
      });
      res.json(tts);
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message || 'TTS synthesis failed.' });
    }
  });

  app.get('/api/users', (req, res) => {
    const currentUserId = req.query.currentUserId ? String(req.query.currentUserId) : null;
    if (currentUserId) {
      const authed = requireSessionUser(req, res, currentUserId);
      if (!authed) return;
    }
    const hasPaging =
      req.query.limit !== undefined ||
      req.query.offset !== undefined ||
      req.query.search !== undefined ||
      req.query.filter !== undefined;
    if (hasPaging) {
      const page = store.listContactsPage(currentUserId, {
        offset: req.query.offset,
        limit: req.query.limit,
        search: req.query.search,
        filter: req.query.filter,
      });
      res.json(page);
      return;
    }
    const users = store.listContactsForUser(currentUserId);
    res.json({
      users,
      total: users.length,
      hasMore: false,
      nextOffset: users.length,
    });
  });

  app.post('/api/users', (req, res) => {
    try {
      const user = store.createUser(req.body || {});
      io.emit('users:updated', store.listContactsForUser(null));
      res.status(201).json({ ok: true, user });
    } catch (err) {
      const status = err.code === 'USER_EXISTS' ? 409 : 400;
      res.status(status).json({
        ok: false,
        error: err.message || 'Could not add user',
        existingUser: err.existingUser || null,
      });
    }
  });

  app.post('/api/auth/join', authRateLimit, (req, res) => {
    try {
      const { user, sessionToken } = store.authenticateUser(req.body || {});
      io.emit('users:updated', store.listContactsForUser(null));
      res.json({
        ok: true,
        user,
        sessionToken,
        contacts: store.listContactsForUser(user.id),
        e2eeKeyBackup: store.getUserE2eeBackup(user.id),
      });
    } catch (err) {
      res.status(err.code === 'BIOMETRIC_REQUIRED' ? 403 : 400).json({
        ok: false,
        error: err.message || 'Invalid credentials',
        requireBiometric: err.code === 'BIOMETRIC_REQUIRED',
      });
    }
  });

  app.post('/api/auth/webauthn/register-options', (req, res) => {
    try {
      const { userId, sessionToken, rpId: rawRpId } = req.body || {};
      const id = normalizeUserId(userId);
      const tokenPayload = verifyAuthToken(sessionToken, store.getAuthSecret());
      if (!tokenPayload || tokenPayload.purpose !== 'session' || tokenPayload.sub !== id) {
        res.status(401).json({ ok: false, error: 'Valid session required to register biometrics.' });
        return;
      }
      const rawUser = store.getRawUser(id);
      if (!rawUser || rawUser.isBot) {
        res.status(404).json({ ok: false, error: 'User not found.' });
        return;
      }
      const rpId = resolveRpId(req, rawRpId);
      const challenge = challenges.issue({ userId: id, rpId, purpose: 'register' });
      const creds = Array.isArray(rawUser.webauthnCredentials) ? rawUser.webauthnCredentials : [];
      res.json({
        ok: true,
        options: {
          challenge,
          rp: { name: 'WhatsChat Messenger', id: rpId },
          user: {
            id: toBase64Url(Buffer.from(rawUser.id, 'utf8')),
            name: rawUser.username,
            displayName: rawUser.displayName,
          },
          pubKeyCredParams: [
            { type: 'public-key', alg: -7 },
            { type: 'public-key', alg: -257 },
          ],
          authenticatorSelection: {
            userVerification: 'required',
            residentKey: 'preferred',
          },
          excludeCredentials: creds.map((c) => ({ id: c.id, type: 'public-key' })),
          timeout: 60000,
        },
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message || 'Could not start biometric registration.' });
    }
  });

  app.post('/api/auth/webauthn/register-verify', (req, res) => {
    try {
      const { userId, sessionToken, challenge, credential } = req.body || {};
      const id = normalizeUserId(userId);
      const tokenPayload = verifyAuthToken(sessionToken, store.getAuthSecret());
      if (!tokenPayload || tokenPayload.purpose !== 'session' || tokenPayload.sub !== id) {
        res.status(401).json({ ok: false, error: 'Valid session required.' });
        return;
      }
      const challengeRecord = challenges.consume(challenge, 'register', id);
      const storedCred = verifyWebAuthnRegistration({
        challengeRecord,
        requestOrigin: req.get('origin') || null,
        credential,
      });
      const user = store.addWebauthnCredential(id, storedCred);
      io.emit('users:updated', store.listContactsForUser(null));
      res.json({ ok: true, user });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message || 'Biometric registration failed.' });
    }
  });

  app.post('/api/auth/webauthn/login-options', (req, res) => {
    try {
      const { username, rpId: rawRpId } = req.body || {};
      const id = normalizeUserId(username);
      const rawUser = store.getRawUser(id);
      if (!rawUser || rawUser.isBot) {
        res.status(404).json({ ok: false, error: 'User not found.' });
        return;
      }
      const creds = Array.isArray(rawUser.webauthnCredentials) ? rawUser.webauthnCredentials : [];
      if (creds.length === 0) {
        res.status(400).json({
          ok: false,
          error: `No biometric passkey enrolled yet for @${id}. Sign in with your password and enable Biometric Verification in Profile.`,
        });
        return;
      }
      const rpId = resolveRpId(req, rawRpId);
      const challenge = challenges.issue({ userId: id, rpId, purpose: 'login' });
      res.json({
        ok: true,
        options: {
          challenge,
          rpId,
          allowCredentials: creds.map((c) => ({ id: c.id, type: 'public-key' })),
          userVerification: 'required',
          timeout: 60000,
        },
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message || 'Could not start biometric verification.' });
    }
  });

  app.post('/api/auth/webauthn/login-verify', authRateLimit, (req, res) => {
    try {
      const { username, challenge, credential } = req.body || {};
      const id = normalizeUserId(username);
      const rawUser = store.getRawUser(id);
      if (!rawUser || rawUser.isBot) {
        res.status(404).json({ ok: false, error: 'User not found.' });
        return;
      }
      const challengeRecord = challenges.consume(challenge, 'login', id);
      const creds = Array.isArray(rawUser.webauthnCredentials) ? rawUser.webauthnCredentials : [];
      const storedCredential = creds.find((c) => c.id === credential?.id);
      if (!storedCredential) {
        res.status(400).json({ ok: false, error: 'Biometric credential does not match this account.' });
        return;
      }
      const nextCount = verifyWebAuthnAssertion({
        challengeRecord,
        requestOrigin: req.get('origin') || null,
        storedCredential,
        credential,
      });
      store.updateWebauthnSignCount(id, storedCredential.id, nextCount);
      const biometricToken = signAuthToken(
        { sub: id, purpose: 'biometric' },
        store.getAuthSecret(),
        120
      );
      res.json({ ok: true, biometricToken, user: store.getUser(id) });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message || 'Biometric login failed.' });
    }
  });

  app.get('/api/messages/:userId/:peerId', (req, res) => {
    const { userId, peerId } = req.params;
    const authed = requireSessionUser(req, res, userId);
    if (!authed) return;
    const hasPaging = req.query.limit !== undefined || req.query.beforeId !== undefined;
    if (hasPaging) {
      const page = store.getMessagesPage(userId, peerId, {
        limit: req.query.limit,
        beforeId: req.query.beforeId ? String(req.query.beforeId) : null,
      });
      res.json(page);
      return;
    }
    const messages = store.getMessages(userId, peerId);
    res.json({
      messages,
      hasMore: false,
      totalCount: messages.length,
      oldestId: messages[0]?.id || null,
    });
  });

  app.delete('/api/messages/:userId/:peerId', (req, res) => {
    const { userId, peerId } = req.params;
    const authed = requireSessionUser(req, res, userId);
    if (!authed) return;
    const conversationId = store.clearConversation(userId, peerId);
    io.to(`user:${userId}`).to(`user:${peerId}`).emit('chat:cleared', { conversationId });
    res.json({ ok: true, conversationId });
  });

  // Serve built Angular frontend if present
  const distDir = path.resolve(__dirname, '../../frontend/dist/frontend/browser');
  if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get(/^(?!\/api\/|\/socket\.io\/).*/, (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  return { app, server, io, store, isHttps };
}
