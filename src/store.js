import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { signAuthToken, verifyAuthToken } from './webauthn.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_DATA_DIR = path.resolve(__dirname, '../data');

const AVATAR_PALETTE = [
  '#00a884',
  '#0088cc',
  '#7c5dfa',
  '#e05a47',
  '#d97706',
  '#0d9488',
  '#db2777',
  '#4f46e5',
];

export const BOT_USER_ID = 'whatsbot';

/**
 * Normalizes a username/handle into a canonical lowercase identifier.
 * @param {string} raw
 * @returns {string}
 */
export function normalizeUserId(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
}

/**
 * Builds a deterministic conversation ID for two participants.
 * @param {string} userA
 * @param {string} userB
 * @returns {string}
 */
export function getConversationId(userA, userB) {
  return [userA, userB].sort().join(':');
}

function pickAvatarColor(userId) {
  let hash = 0;
  for (let i = 0; i < userId.length; i += 1) {
    hash = (hash * 31 + userId.charCodeAt(i)) >>> 0;
  }
  return AVATAR_PALETTE[hash % AVATAR_PALETTE.length];
}

export function hashPassword(password) {
  const raw = String(password || '');
  if (raw.length < 4 || raw.length > 128) {
    throw new Error('Password must be between 4 and 128 characters.');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(raw, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password, storedHash) {
  if (!password || !storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, hex] = parts;
  if (!salt || !hex) return false;
  try {
    const derived = crypto.scryptSync(String(password), salt, 64);
    const expected = Buffer.from(hex, 'hex');
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function createSeedState() {
  const now = new Date().toISOString();
  return {
    users: {
      [BOT_USER_ID]: {
        id: BOT_USER_ID,
        username: 'jarvis',
        displayName: 'J.A.R.V.I.S.',
        phone: 'AI Core • Online',
        about: 'Just A Rather Very Intelligent System • AI & Voice (@jarvis)',
        avatarColor: '#00a884',
        isBot: true,
        lastSeen: now,
        createdAt: now,
      },
      alice: {
        id: 'alice',
        username: 'alice',
        displayName: 'Alice Johnson',
        phone: '+1 555-0101',
        about: 'Available for real-time socket chat!',
        avatarColor: '#7c5dfa',
        isBot: false,
        lastSeen: now,
        createdAt: now,
      },
      bob: {
        id: 'bob',
        username: 'bob',
        displayName: 'Bob Smith',
        phone: '+1 555-0102',
        about: 'At work 💻',
        avatarColor: '#0088cc',
        isBot: false,
        lastSeen: now,
        createdAt: now,
      },
      charlie: {
        id: 'charlie',
        username: 'charlie',
        displayName: 'Charlie Patel',
        phone: '+1 555-0103',
        about: 'Hey there! I am using WhatsApp.',
        avatarColor: '#d97706',
        isBot: false,
        lastSeen: now,
        createdAt: now,
      },
    },
    messages: [],
    notes: {},
    pushSubscriptions: {},
    vapidKeys: null,
    authSecret: crypto.randomBytes(32).toString('hex'),
  };
}

/**
 * Creates a persistent JSON-backed chat store with in-memory presence tracking.
 */
export function createChatStore(dataDir = DEFAULT_DATA_DIR) {
  const storePath = path.join(dataDir, 'store.json');
  /** @type {Map<string, Set<string>>} */
  const activeSockets = new Map();
  let state = loadState();
  let persistTimer = null;

  function loadState() {
    try {
      if (fs.existsSync(storePath)) {
        const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
        const seed = createSeedState();
        const mergedUsers = { ...seed.users, ...(parsed.users || {}), [BOT_USER_ID]: seed.users[BOT_USER_ID] };
        return {
          users: mergedUsers,
          messages: Array.isArray(parsed.messages) ? parsed.messages : [],
          notes: parsed.notes && typeof parsed.notes === 'object' ? parsed.notes : {},
          pushSubscriptions:
            parsed.pushSubscriptions && typeof parsed.pushSubscriptions === 'object'
              ? parsed.pushSubscriptions
              : {},
          vapidKeys: parsed.vapidKeys || null,
          authSecret: parsed.authSecret || seed.authSecret,
        };
      }
    } catch {
      // Fallback to fresh seed if store file is malformed
    }
    return createSeedState();
  }

  function persistNow() {
    fs.mkdirSync(dataDir, { recursive: true });
    const json = JSON.stringify(state, null, 2);
    const tempPath = `${storePath}.tmp`;
    try {
      fs.writeFileSync(tempPath, json, 'utf8');
      fs.renameSync(tempPath, storePath);
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EBUSY')) {
        // Windows editors/antivirus can briefly block rename; fall back to direct write
        try {
          fs.writeFileSync(storePath, json, 'utf8');
          fs.rmSync(tempPath, { force: true });
          return;
        } catch (fallbackErr) {
          console.error('Failed to persist store.json:', fallbackErr.message);
          return;
        }
      }
      console.error('Failed to persist store.json:', err?.message || err);
    }
  }

  function schedulePersist() {
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      persistNow();
    }, 100);
  }

  function isUserOnline(userId) {
    if (userId === BOT_USER_ID) return true;
    const sockets = activeSockets.get(userId);
    return Boolean(sockets && sockets.size > 0);
  }

  function getAuthSecret() {
    return process.env.AUTH_SECRET || state.authSecret;
  }

  function assertReservableUsername(id) {
    if (!id) {
      throw new Error('Username must contain letters or numbers.');
    }
    if (id === BOT_USER_ID || id === 'jarvis') {
      throw new Error('That username is reserved for J.A.R.V.I.S.');
    }
  }

  function upsertUser({
    username,
    displayName,
    phone,
    about,
    passwordHash,
    webauthnCredentials,
    requireBiometric,
  }) {
    const id = normalizeUserId(username);
    assertReservableUsername(id);

    const now = new Date().toISOString();
    const existing = state.users[id];
    const cleanName = String(displayName || existing?.displayName || username).trim().slice(0, 48);
    const cleanAbout =
      about !== undefined
        ? String(about).trim().slice(0, 140) || 'Hey there! I am using WhatsChat.'
        : existing?.about || 'Hey there! I am using WhatsChat.';

    const user = {
      id,
      username: id,
      displayName: cleanName || id,
      phone: String(
        phone || existing?.phone || `+1 555-${String(id.length * 137).padStart(4, '0').slice(-4)}`
      ).slice(0, 24),
      about: cleanAbout,
      avatarColor: existing?.avatarColor || pickAvatarColor(id),
      isBot: false,
      passwordHash: passwordHash ?? existing?.passwordHash ?? null,
      webauthnCredentials:
        webauthnCredentials ?? (Array.isArray(existing?.webauthnCredentials) ? existing.webauthnCredentials : []),
      requireBiometric:
        typeof requireBiometric === 'boolean' ? requireBiometric : Boolean(existing?.requireBiometric),
      lastSeen: now,
      createdAt: existing?.createdAt || now,
    };

    state.users[id] = user;
    schedulePersist();
    return serializeUser(user);
  }

  function authenticateUser({
    username,
    displayName,
    phone,
    about,
    password,
    sessionToken,
    biometricToken,
  }) {
    const id = normalizeUserId(username);
    assertReservableUsername(id);

    const secret = getAuthSecret();
    const existing = state.users[id];

    if (sessionToken) {
      const verified = verifyAuthToken(sessionToken, secret);
      if (verified && verified.purpose === 'session' && verified.sub === id && existing) {
        const user = upsertUser({ username: id });
        return { user, sessionToken };
      }
    }

    if (biometricToken) {
      const bioVerified = verifyAuthToken(biometricToken, secret);
      if (bioVerified && bioVerified.purpose === 'biometric' && bioVerified.sub === id && existing) {
        const user = upsertUser({ username: id });
        const freshSession = signAuthToken({ sub: id, purpose: 'session' }, secret, 7 * 24 * 3600);
        return { user, sessionToken: freshSession };
      }
    }

    let nextHash = existing?.passwordHash || null;
    if (existing?.passwordHash) {
      if (!verifyPassword(password, existing.passwordHash)) {
        throw new Error(`Invalid password for @${id}.`);
      }
      if (existing.requireBiometric && existing.webauthnCredentials?.length > 0) {
        const err = new Error('Biometric verification is required for this account.');
        err.code = 'BIOMETRIC_REQUIRED';
        err.user = serializeUser(existing);
        throw err;
      }
    } else {
      nextHash = hashPassword(password);
    }

    const user = upsertUser({
      username: id,
      displayName,
      phone,
      about,
      passwordHash: nextHash,
    });
    const freshSession = signAuthToken({ sub: id, purpose: 'session' }, secret, 7 * 24 * 3600);
    return { user, sessionToken: freshSession };
  }

  function createUser({ username, displayName, phone, about, password }) {
    const id = normalizeUserId(username);
    assertReservableUsername(id);
    if (state.users[id]) {
      const err = new Error(`User "@${id}" already exists.`);
      err.code = 'USER_EXISTS';
      err.existingUser = serializeUser(state.users[id]);
      throw err;
    }
    const passwordHash = hashPassword(password);
    return upsertUser({ username: id, displayName, phone, about, passwordHash });
  }

  function changePassword(userId, currentPassword, newPassword) {
    const existing = state.users[userId];
    if (!existing || existing.isBot) {
      throw new Error('User not found.');
    }
    if (existing.passwordHash && !verifyPassword(currentPassword, existing.passwordHash)) {
      throw new Error('Current password is incorrect.');
    }
    existing.passwordHash = hashPassword(newPassword);
    schedulePersist();
    return serializeUser(existing);
  }

  function addWebauthnCredential(userId, credential) {
    const existing = state.users[userId];
    if (!existing || existing.isBot) {
      throw new Error('User not found.');
    }
    if (!Array.isArray(existing.webauthnCredentials)) {
      existing.webauthnCredentials = [];
    }
    const idx = existing.webauthnCredentials.findIndex((c) => c.id === credential.id);
    if (idx >= 0) {
      existing.webauthnCredentials[idx] = credential;
    } else {
      existing.webauthnCredentials.push(credential);
    }
    schedulePersist();
    return serializeUser(existing);
  }

  function updateWebauthnSignCount(userId, credentialId, nextCount) {
    const existing = state.users[userId];
    if (!existing || !Array.isArray(existing.webauthnCredentials)) return;
    const cred = existing.webauthnCredentials.find((c) => c.id === credentialId);
    if (cred) {
      cred.signCount = nextCount;
      schedulePersist();
    }
  }

  function removeWebauthnCredentials(userId) {
    const existing = state.users[userId];
    if (!existing || existing.isBot) return null;
    existing.webauthnCredentials = [];
    existing.requireBiometric = false;
    schedulePersist();
    return serializeUser(existing);
  }

  function setRequireBiometric(userId, enabled) {
    const existing = state.users[userId];
    if (!existing || existing.isBot) return null;
    if (enabled && (!Array.isArray(existing.webauthnCredentials) || existing.webauthnCredentials.length === 0)) {
      throw new Error('Register a biometric passkey first before requiring 2FA.');
    }
    existing.requireBiometric = Boolean(enabled);
    schedulePersist();
    return serializeUser(existing);
  }

  function getRawUser(userId) {
    return state.users[normalizeUserId(userId)] || null;
  }

  function updateUserProfile(userId, { displayName, about }) {
    const existing = state.users[userId];
    if (!existing || existing.isBot) return null;

    if (displayName && String(displayName).trim()) {
      existing.displayName = String(displayName).trim().slice(0, 48);
    }
    if (about !== undefined) {
      existing.about = String(about).trim().slice(0, 140) || 'Hey there! I am using WhatsChat.';
    }
    schedulePersist();
    return serializeUser(existing);
  }

  function sanitizeE2eePublicKey(pub) {
    if (!pub || typeof pub !== 'object') return null;
    if (!pub.encJwk || !pub.signJwk || !pub.fingerprint) return null;
    const retiredSignKeys = Array.isArray(pub.retiredSignKeys)
      ? pub.retiredSignKeys
          .filter((item) => item && item.fingerprint && item.signJwk)
          .slice(0, 10)
          .map((item) => ({
            fingerprint: String(item.fingerprint).slice(0, 128),
            signJwk: item.signJwk,
          }))
      : [];
    const signedPreKey =
      pub.signedPreKey &&
      typeof pub.signedPreKey === 'object' &&
      pub.signedPreKey.encJwk &&
      pub.signedPreKey.sig
        ? {
            keyId: String(pub.signedPreKey.keyId || '').slice(0, 64),
            encJwk: pub.signedPreKey.encJwk,
            sig: String(pub.signedPreKey.sig).slice(0, 512),
          }
        : null;
    return {
      v: Number(pub.v || 3),
      alg: String(pub.alg || 'X3DH+ECDH-P256+ECDSA-P256').slice(0, 64),
      encJwk: pub.encJwk,
      signJwk: pub.signJwk,
      fingerprint: String(pub.fingerprint).slice(0, 128),
      signedPreKey,
      retiredSignKeys,
      updatedAt: String(pub.updatedAt || new Date().toISOString()),
    };
  }

  function sanitizeE2eeBackup(backup) {
    if (!backup || typeof backup !== 'object') return null;
    if (!backup.ciphertext || !backup.iv || !backup.salt) return null;
    return {
      v: Number(backup.v || 2),
      kdf: String(backup.kdf || 'PBKDF2-SHA-256').slice(0, 32),
      iterations: Math.max(100000, Math.min(2000000, Number(backup.iterations || 310000))),
      salt: String(backup.salt).slice(0, 256),
      iv: String(backup.iv).slice(0, 256),
      ciphertext: String(backup.ciphertext).slice(0, 32768),
      fingerprint: backup.fingerprint ? String(backup.fingerprint).slice(0, 128) : null,
      updatedAt: String(backup.updatedAt || new Date().toISOString()),
    };
  }

  function setUserE2eeKeys(userId, { publicKey, encryptedBackup } = {}) {
    const id = normalizeUserId(userId);
    const user = state.users[id];
    if (!user || user.isBot) {
      throw new Error('User not found.');
    }
    const cleanPub = sanitizeE2eePublicKey(publicKey);
    if (!cleanPub) {
      throw new Error('Valid E2EE public key bundle is required.');
    }
    user.e2eePublicKey = cleanPub;
    if (encryptedBackup !== undefined) {
      user.e2eeKeyBackup = encryptedBackup ? sanitizeE2eeBackup(encryptedBackup) : null;
    }
    schedulePersist();
    return serializeUser(user);
  }

  function getUserE2eeBackup(userId) {
    const id = normalizeUserId(userId);
    return state.users[id]?.e2eeKeyBackup || null;
  }

  function serializeUser(user) {
    const creds = Array.isArray(user.webauthnCredentials) ? user.webauthnCredentials : [];
    return {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      phone: user.phone,
      about: user.about,
      avatarColor: user.avatarColor,
      isBot: Boolean(user.isBot),
      online: isUserOnline(user.id),
      hasPassword: Boolean(user.passwordHash),
      hasBiometric: creds.length > 0,
      biometricCount: creds.length,
      requireBiometric: Boolean(user.requireBiometric),
      e2eePublicKey: user.e2eePublicKey || null,
      hasE2eeBackup: Boolean(user.e2eeKeyBackup?.ciphertext),
      lastSeen: user.lastSeen,
      createdAt: user.createdAt,
    };
  }

  function registerSocket(userId, socketId) {
    if (!activeSockets.has(userId)) {
      activeSockets.set(userId, new Set());
    }
    activeSockets.get(userId).add(socketId);
    if (state.users[userId]) {
      state.users[userId].lastSeen = new Date().toISOString();
      schedulePersist();
    }
  }

  function unregisterSocket(userId, socketId) {
    const sockets = activeSockets.get(userId);
    if (!sockets) return;
    sockets.delete(socketId);
    if (sockets.size === 0) {
      activeSockets.delete(userId);
      if (state.users[userId]) {
        state.users[userId].lastSeen = new Date().toISOString();
        schedulePersist();
      }
    }
  }

  function getUser(userId) {
    const user = state.users[userId];
    return user ? serializeUser(user) : null;
  }

  function listContactsForUser(currentUserId) {
    const users = Object.values(state.users);
    return users
      .filter((u) => u.id !== currentUserId)
      .map((u) => {
        const serialized = serializeUser(u);
        if (!currentUserId) return serialized;

        const convId = getConversationId(currentUserId, u.id);
        const convMessages = state.messages.filter((m) => m.conversationId === convId);
        const lastMessage = convMessages.length > 0 ? convMessages[convMessages.length - 1] : null;
        const unreadCount = convMessages.filter(
          (m) => m.recipientId === currentUserId && m.status !== 'read'
        ).length;

        return {
          ...serialized,
          lastMessage,
          unreadCount,
        };
      })
      .sort((a, b) => {
        // Keep WhatsBot pinned at the top if no newer message, otherwise sort by latest activity
        const aTime = a.lastMessage ? Date.parse(a.lastMessage.createdAt) : a.isBot ? Number.MAX_SAFE_INTEGER : 0;
        const bTime = b.lastMessage ? Date.parse(b.lastMessage.createdAt) : b.isBot ? Number.MAX_SAFE_INTEGER : 0;
        if (bTime !== aTime) return bTime - aTime;
        if (a.isBot !== b.isBot) return a.isBot ? -1 : 1;
        if (a.online !== b.online) return a.online ? -1 : 1;
        return a.displayName.localeCompare(b.displayName);
      });
  }

  function addMessage({
    senderId,
    recipientId,
    text,
    type = 'text',
    replyTo = null,
    attachment = null,
    encrypted = null,
    isBotReply = false,
    conversationId: explicitConversationId = null,
  }) {
    const sender = state.users[senderId];
    const recipient = state.users[recipientId];
    if (!sender || !recipient) {
      throw new Error('Sender or recipient not found.');
    }

    const conversationId = explicitConversationId || getConversationId(senderId, recipientId);
    const recipientOnline = isUserOnline(recipientId);
    const isEncrypted = Boolean(encrypted);

    const message = {
      id: crypto.randomUUID(),
      conversationId,
      senderId,
      senderName: isBotReply ? 'J.A.R.V.I.S.' : sender.displayName,
      recipientId,
      text: isEncrypted ? '' : String(text || '').trim().slice(0, 4000),
      type,
      replyTo: isEncrypted
        ? null
        : replyTo
          ? {
              id: String(replyTo.id),
              senderId: String(replyTo.senderId),
              senderName: String(replyTo.senderName),
              text: String(replyTo.text || '').slice(0, 140),
            }
          : null,
      attachment: isEncrypted ? null : attachment || null,
      encrypted: isEncrypted ? encrypted : null,
      reactions: [],
      status: isBotReply || recipientId === BOT_USER_ID ? 'read' : recipientOnline ? 'delivered' : 'sent',
      isBotReply,
      deletedForEveryone: false,
      createdAt: new Date().toISOString(),
    };

    state.messages.push(message);
    schedulePersist();
    return message;
  }

  function listContactsPage(
    currentUserId,
    { offset = 0, limit = 15, search = '', filter = 'all' } = {}
  ) {
    let items = listContactsForUser(currentUserId);
    const cleanFilter = String(filter || 'all').toLowerCase();
    if (cleanFilter === 'unread') {
      items = items.filter((c) => c.unreadCount && c.unreadCount > 0);
    } else if (cleanFilter === 'online') {
      items = items.filter((c) => Boolean(c.online));
    }
    const q = String(search || '').trim().toLowerCase();
    if (q) {
      items = items.filter(
        (c) =>
          c.displayName.toLowerCase().includes(q) ||
          c.username.toLowerCase().includes(q) ||
          (c.lastMessage?.text || '').toLowerCase().includes(q)
      );
    }
    const safeOffset = Math.max(0, Number(offset) || 0);
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 15));
    const page = items.slice(safeOffset, safeOffset + safeLimit);
    return {
      users: page,
      total: items.length,
      hasMore: safeOffset + page.length < items.length,
      nextOffset: safeOffset + page.length,
    };
  }

  function getMessagesPage(userId, peerId, { limit = 25, beforeId = null } = {}) {
    const all = getMessages(userId, peerId);
    let endIdx = all.length;
    if (beforeId) {
      const foundIdx = all.findIndex((m) => m.id === beforeId);
      if (foundIdx === -1) {
        return {
          messages: [],
          hasMore: false,
          totalCount: all.length,
          oldestId: null,
        };
      }
      endIdx = foundIdx;
    }
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 25));
    const startIdx = Math.max(0, endIdx - safeLimit);
    const page = all.slice(startIdx, endIdx);
    return {
      messages: page,
      hasMore: startIdx > 0,
      totalCount: all.length,
      oldestId: page[0]?.id || null,
    };
  }

  function getMessages(userId, peerId) {
    const convId = getConversationId(userId, peerId);
    return state.messages.filter((m) => m.conversationId === convId);
  }

  function clearConversation(userId, peerId) {
    const convId = getConversationId(userId, peerId);
    const before = state.messages.length;
    state.messages = state.messages.filter((m) => m.conversationId !== convId);
    if (state.messages.length !== before) {
      schedulePersist();
    }
    return convId;
  }

  function markPendingDeliveredForUser(userId) {
    const updatedBySender = new Map();
    for (const msg of state.messages) {
      if (msg.recipientId === userId && msg.status === 'sent') {
        msg.status = 'delivered';
        if (!updatedBySender.has(msg.senderId)) {
          updatedBySender.set(msg.senderId, []);
        }
        updatedBySender.get(msg.senderId).push({
          id: msg.id,
          conversationId: msg.conversationId,
        });
      }
    }
    if (updatedBySender.size > 0) {
      schedulePersist();
    }
    return updatedBySender;
  }

  function markConversationRead(readerId, peerId) {
    const convId = getConversationId(readerId, peerId);
    const messageIds = [];
    for (const msg of state.messages) {
      if (msg.conversationId === convId && msg.recipientId === readerId && msg.status !== 'read') {
        msg.status = 'read';
        messageIds.push(msg.id);
      }
    }
    if (messageIds.length > 0) {
      schedulePersist();
    }
    return { conversationId: convId, messageIds };
  }

  function toggleReaction(messageId, userId, emoji) {
    const msg = state.messages.find((m) => m.id === messageId);
    if (!msg || msg.deletedForEveryone) return null;

    const cleanEmoji = String(emoji || '').trim().slice(0, 12);
    if (!cleanEmoji) return null;

    const existingIdx = msg.reactions.findIndex((r) => r.userId === userId);
    if (existingIdx >= 0) {
      if (msg.reactions[existingIdx].emoji === cleanEmoji) {
        msg.reactions.splice(existingIdx, 1);
      } else {
        msg.reactions[existingIdx].emoji = cleanEmoji;
      }
    } else {
      msg.reactions.push({ userId, emoji: cleanEmoji });
    }
    schedulePersist();
    return msg;
  }

  function deleteMessageForEveryone(messageId, requesterId) {
    const msg = state.messages.find((m) => m.id === messageId);
    if (!msg || msg.senderId !== requesterId) return null;

    msg.deletedForEveryone = true;
    msg.text = 'This message was deleted';
    msg.attachment = null;
    msg.encrypted = null;
    msg.reactions = [];
    schedulePersist();
    return msg;
  }

  function addUserNote(userId, noteText) {
    if (!state.notes[userId]) state.notes[userId] = [];
    state.notes[userId].push({
      id: crypto.randomUUID(),
      text: noteText,
      createdAt: new Date().toISOString(),
    });
    schedulePersist();
    return state.notes[userId];
  }

  function getUserNotes(userId) {
    return state.notes[userId] || [];
  }

  function clearUserNotes(userId) {
    state.notes[userId] = [];
    schedulePersist();
  }

  function getOrCreateVapidKeys(generatorFn) {
    if (state.vapidKeys?.publicKey && state.vapidKeys?.privateKey) {
      return state.vapidKeys;
    }
    state.vapidKeys = generatorFn();
    schedulePersist();
    return state.vapidKeys;
  }

  function savePushSubscription(userId, subscription) {
    const id = normalizeUserId(userId);
    if (!id || !subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
      throw new Error('Invalid push subscription payload.');
    }
    if (!state.pushSubscriptions[id]) {
      state.pushSubscriptions[id] = [];
    }
    const cleanSub = {
      endpoint: String(subscription.endpoint),
      keys: {
        p256dh: String(subscription.keys.p256dh),
        auth: String(subscription.keys.auth),
      },
      expirationTime: subscription.expirationTime ?? null,
    };
    const idx = state.pushSubscriptions[id].findIndex((s) => s.endpoint === cleanSub.endpoint);
    if (idx >= 0) {
      state.pushSubscriptions[id][idx] = cleanSub;
    } else {
      state.pushSubscriptions[id].push(cleanSub);
    }
    schedulePersist();
    return state.pushSubscriptions[id].length;
  }

  function removePushSubscription(userId, endpoint) {
    const id = normalizeUserId(userId);
    if (!id || !Array.isArray(state.pushSubscriptions[id])) return;
    if (!endpoint) {
      state.pushSubscriptions[id] = [];
    } else {
      state.pushSubscriptions[id] = state.pushSubscriptions[id].filter((s) => s.endpoint !== endpoint);
    }
    schedulePersist();
  }

  function getPushSubscriptions(userId) {
    const id = normalizeUserId(userId);
    return Array.isArray(state.pushSubscriptions[id]) ? state.pushSubscriptions[id] : [];
  }

  function getStats() {
    let onlineUsers = 0;
    let totalSockets = 0;
    for (const sockets of activeSockets.values()) {
      if (sockets.size > 0) onlineUsers += 1;
      totalSockets += sockets.size;
    }
    return {
      totalUsers: Object.keys(state.users).length,
      onlineUsers,
      totalSockets,
      totalMessages: state.messages.length,
    };
  }

  return {
    upsertUser,
    authenticateUser,
    createUser,
    changePassword,
    addWebauthnCredential,
    updateWebauthnSignCount,
    removeWebauthnCredentials,
    setRequireBiometric,
    getAuthSecret,
    getRawUser,
    updateUserProfile,
    setUserE2eeKeys,
    getUserE2eeBackup,
    registerSocket,
    unregisterSocket,
    getUser,
    listContactsForUser,
    listContactsPage,
    addMessage,
    getMessages,
    getMessagesPage,
    clearConversation,
    markPendingDeliveredForUser,
    markConversationRead,
    toggleReaction,
    deleteMessageForEveryone,
    addUserNote,
    getUserNotes,
    clearUserNotes,
    getOrCreateVapidKeys,
    savePushSubscription,
    removePushSubscription,
    getPushSubscriptions,
    getStats,
    isUserOnline,
    persistNow,
  };
}
