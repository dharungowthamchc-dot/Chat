import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { Server } from 'socket.io';
import { createChatStore, normalizeUserId } from './store.js';
import { registerSocketHandlers } from './socketHandler.js';
import { createPushService } from './pushService.js';
import { generateBotReply, getJarvisCapabilities } from './botService.js';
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
    maxHttpBufferSize: 6 * 1024 * 1024,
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

  app.use(cors({ origin: corsOrigin, credentials: true }));
  app.use(express.json({ limit: '3mb' }));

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

  app.get('/api/users', (req, res) => {
    const currentUserId = req.query.currentUserId ? String(req.query.currentUserId) : null;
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

  app.post('/api/auth/join', (req, res) => {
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

  app.post('/api/auth/webauthn/login-verify', (req, res) => {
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
