import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cors from 'cors';
import { Server } from 'socket.io';
import { createChatStore } from './store.js';
import { registerSocketHandlers } from './socketHandler.js';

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
    maxHttpBufferSize: 4 * 1024 * 1024,
  });

  const store = createChatStore(options.dataDir);
  registerSocketHandlers(io, store, { botDelayMs: options.botDelayMs });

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

  app.get('/api/users', (req, res) => {
    const currentUserId = req.query.currentUserId ? String(req.query.currentUserId) : null;
    res.json({
      users: store.listContactsForUser(currentUserId),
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
      const user = store.upsertUser(req.body || {});
      res.json({
        ok: true,
        user,
        contacts: store.listContactsForUser(user.id),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message || 'Invalid user payload' });
    }
  });

  app.get('/api/messages/:userId/:peerId', (req, res) => {
    const { userId, peerId } = req.params;
    const messages = store.getMessages(userId, peerId);
    res.json({ messages });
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
