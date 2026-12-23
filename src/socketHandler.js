import crypto from 'node:crypto';
import { BOT_USER_ID, getConversationId } from './store.js';
import { generateBotReply } from './botService.js';

const DATA_URL_RE =
  /^data:([a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+)?(?:;[a-zA-Z0-9=._-]+)*;base64,([A-Za-z0-9+/=]+)$/;
const MAX_ATTACHMENT_BYTES = 6 * 1024 * 1024; // 6 MB base64 cap (~4.2 MB raw file)
const MAX_ENCRYPTED_CIPHERTEXT_BYTES = 7.5 * 1024 * 1024; // 7.5 MB ciphertext cap for encrypted media

function validateEncryptedEnvelope(env) {
  if (!env || typeof env !== 'object') return null;
  const ciphertext = String(env.ciphertext || '');
  const iv = String(env.iv || '');
  const version = Number(env.v || 2);
  const hasV2 = Boolean(env.epk && env.wrappedKeys);
  const hasV3 = Boolean(version >= 3 && env.dhPub);
  if (!ciphertext || ciphertext.length > MAX_ENCRYPTED_CIPHERTEXT_BYTES || !iv || (!hasV2 && !hasV3)) {
    throw new Error('Malformed end-to-end encrypted payload.');
  }
  const clean = {
    v: version,
    alg: String(env.alg || 'ECDH-P256+HKDF-SHA256+AES-256-GCM+ECDSA-P256').slice(0, 96),
    iv,
    ciphertext,
    senderFingerprint: env.senderFingerprint ? String(env.senderFingerprint).slice(0, 128) : null,
    sig: env.sig ? String(env.sig).slice(0, 512) : null,
  };
  if (hasV2) {
    clean.epk = env.epk;
    clean.wrappedKeys = env.wrappedKeys;
  }
  if (hasV3) {
    clean.dhPub = env.dhPub;
    clean.n = Math.max(0, Number(env.n || 0));
    clean.pn = Math.max(0, Number(env.pn || 0));
    if (env.ekPub) clean.ekPub = env.ekPub;
    if (env.spkId) clean.spkId = String(env.spkId).slice(0, 64);
  }
  return clean;
}

function classifyAttachmentKind(mimeType) {
  if (/^image\/(png|jpeg|jpg|gif|webp|bmp|avif)$/.test(mimeType)) return 'image';
  if (mimeType.startsWith('audio/')) return 'audio';
  if (/^video\/(mp4|webm|ogg|quicktime)$/.test(mimeType)) return 'video';
  return 'file';
}

function validateAttachment(attachment) {
  if (!attachment) return null;
  const rawDataUrl = String(attachment.dataUrl || '').trim();
  const match = DATA_URL_RE.exec(rawDataUrl);
  if (!match || rawDataUrl.length > MAX_ATTACHMENT_BYTES) {
    throw new Error('Attachment must be a valid encoded file under 4 MB.');
  }
  const mimeType = match[1] ? match[1].toLowerCase() : 'application/octet-stream';
  const base64Body = match[2];
  const dataUrl = match[1] ? rawDataUrl : `data:${mimeType};base64,${base64Body}`;
  const kind = classifyAttachmentKind(mimeType);
  const defaultName =
    kind === 'audio' ? 'voice-message.webm' : kind === 'image' ? 'image' : kind === 'video' ? 'video.mp4' : 'attachment';
  const name = String(attachment.name || defaultName)
    .replace(/[\r\n]/g, '')
    .slice(0, 120);
  const computedBytes = Math.floor((base64Body.replace(/=+$/, '').length * 3) / 4);
  const sizeBytes = Number.isFinite(Number(attachment.sizeBytes))
    ? Math.max(0, Math.round(Number(attachment.sizeBytes)))
    : computedBytes;

  const result = {
    name,
    dataUrl,
    mimeType,
    kind,
    sizeBytes,
  };
  if (kind === 'audio' && Number.isFinite(Number(attachment.durationSeconds))) {
    result.durationSeconds = Math.max(0, Math.min(3600, Math.round(Number(attachment.durationSeconds))));
  }
  return result;
}

function emitToParticipants(io, conversationId, event, payload) {
  const participants = String(conversationId || '').split(':').filter(Boolean);
  for (const participantId of participants) {
    io.to(`user:${participantId}`).emit(event, payload);
  }
}

/**
 * Registers all Socket.IO real-time messaging, presence, typing, and bot handlers.
 * @param {import('socket.io').Server} io
 * @param {ReturnType<import('./store.js').createChatStore>} store
 * @param {{ botDelayMs?: number }} [options]
 */
export function registerSocketHandlers(io, store, options = {}) {
  const botDelayMs = typeof options.botDelayMs === 'number' ? options.botDelayMs : 450;
  const pushService = options.pushService || null;
  const llmFetch = options.llmFetch || null;
  /** @type {Map<string, { callId: string, callerId: string, calleeId: string, callType: 'video' | 'audio', status: 'ringing' | 'active', startedAt: number, connectedAt: number | null }>} */
  const activeCalls = new Map();

  function formatCallDuration(ms) {
    const totalSec = Math.max(0, Math.round(ms / 1000));
    const mins = String(Math.floor(totalSec / 60)).padStart(2, '0');
    const secs = String(totalSec % 60).padStart(2, '0');
    return `${mins}:${secs}`;
  }

  function relayCallSignal(socket, payload, eventName, extraFields) {
    const userId = socket.data.userId;
    const call = activeCalls.get(String(payload?.callId || ''));
    if (!userId || !call) return;
    const otherId =
      call.callerId === userId ? call.calleeId : call.calleeId === userId ? call.callerId : null;
    if (!otherId) return;
    io.to(`user:${otherId}`).emit(eventName, {
      callId: call.callId,
      fromUserId: userId,
      ...extraFields(payload),
    });
  }

  function findCallForUser(userId) {
    for (const call of activeCalls.values()) {
      if (call.callerId === userId || call.calleeId === userId) {
        return call;
      }
    }
    return null;
  }

  function clearCallTimer(call) {
    if (call?.ringTimer) {
      clearTimeout(call.ringTimer);
      call.ringTimer = null;
    }
  }

  function dispatchUserPush(targetUserId, payload) {
    if (!pushService) return;
    pushService.sendToUser(targetUserId, payload).catch(() => undefined);
  }

  function finalizeCall(callId, endedBy, reason = 'ended') {
    const call = activeCalls.get(callId);
    if (!call) return;
    clearCallTimer(call);
    activeCalls.delete(callId);

    const conversationId = getConversationId(call.callerId, call.calleeId);
    emitToParticipants(io, conversationId, 'call:ended', {
      callId,
      endedBy,
      reason,
    });

    if (!call.connectedAt) {
      const caller = store.getUser(call.callerId);
      const callLabel = call.callType === 'video' ? 'video call' : 'voice call';
      dispatchUserPush(call.calleeId, {
        title: reason === 'declined' ? 'Call declined' : `Missed ${callLabel}`,
        body: caller?.displayName ? `From ${caller.displayName}` : 'WhatsChat call ended',
        tag: `call:${callId}`,
        peerId: call.callerId,
        callerName: caller?.displayName || null,
        callId,
        callType: call.callType,
        reason,
        kind: 'call-ended',
      });
    }

    const isVideo = call.callType === 'video';
    const label = isVideo ? 'Video call' : 'Voice call';
    const icon = isVideo ? '📹' : '📞';

    let summaryText;
    if (call.connectedAt) {
      summaryText = `${icon} ${label} • ${formatCallDuration(Date.now() - call.connectedAt)}`;
    } else if (reason === 'declined') {
      summaryText = `📵 ${label} declined`;
    } else if (reason === 'busy') {
      summaryText = `📵 ${label} busy`;
    } else {
      summaryText = `📵 Missed ${label.toLowerCase()}`;
    }

    try {
      const logMsg = store.addMessage({
        senderId: call.callerId,
        recipientId: call.calleeId,
        text: summaryText,
        type: 'system',
        conversationId,
      });
      emitToParticipants(io, conversationId, 'message:new', logMsg);
    } catch (err) {
      console.error('Failed to log call message:', err);
    }
  }

  function broadcastUsersList() {
    io.emit('users:updated', store.listContactsForUser(null));
  }

  function scheduleBotReply({ senderId, senderName, recipientId, text, attachment, replyToMessage }) {
    const isDirectBotChat = recipientId === BOT_USER_ID;
    const conversationId = getConversationId(senderId, recipientId);

    const typingPayload = isDirectBotChat
      ? { userId: BOT_USER_ID, peerId: senderId, isTyping: true }
      : { userId: BOT_USER_ID, peerId: recipientId, conversationId, isTyping: true };

    emitToParticipants(io, conversationId, 'typing:update', typingPayload);

    setTimeout(async () => {
      try {
        const replyText = await generateBotReply({
          text,
          attachment,
          senderId,
          senderName,
          store,
          conversationId,
          llmFetch,
        });
        const botMessage = store.addMessage({
          senderId: BOT_USER_ID,
          recipientId: isDirectBotChat ? senderId : recipientId,
          text: replyText,
          type: 'text',
          isBotReply: true,
          conversationId,
          replyTo: !isDirectBotChat && replyToMessage
            ? {
                id: replyToMessage.id,
                senderId: replyToMessage.senderId,
                senderName: replyToMessage.senderName,
                text: replyToMessage.text,
              }
            : null,
        });

        emitToParticipants(io, conversationId, 'typing:update', {
          ...typingPayload,
          isTyping: false,
        });
        emitToParticipants(io, conversationId, 'message:new', botMessage);
      } catch (err) {
        emitToParticipants(io, conversationId, 'typing:update', {
          ...typingPayload,
          isTyping: false,
        });
        console.error('J.A.R.V.I.S. reply failed:', err);
      }
    }, botDelayMs);
  }

  io.on('connection', (socket) => {
    socket.on('auth:login', (payload = {}, callback) => {
      try {
        const { user, sessionToken } = store.authenticateUser({
          username: payload.username,
          displayName: payload.displayName,
          phone: payload.phone,
          about: payload.about,
          password: payload.password,
          sessionToken: payload.sessionToken,
          biometricToken: payload.biometricToken,
        });

        // Clean up prior user binding if this socket switches identity
        const previousUserId = socket.data.userId;
        if (previousUserId && previousUserId !== user.id) {
          socket.leave(`user:${previousUserId}`);
          store.unregisterSocket(previousUserId, socket.id);
        }

        const wasOnlineBefore = store.isUserOnline(user.id);
        socket.data.userId = user.id;
        socket.data.visible = payload.visible !== false;
        socket.data.clientInstanceId = payload.clientInstanceId
          ? String(payload.clientInstanceId).slice(0, 64)
          : null;
        socket.join(`user:${user.id}`);
        store.registerSocket(user.id, socket.id);

        // Mark offline messages addressed to this user as delivered
        const deliveredBySender = store.markPendingDeliveredForUser(user.id);
        for (const [senderId, items] of deliveredBySender.entries()) {
          const byConversation = new Map();
          for (const item of items) {
            if (!byConversation.has(item.conversationId)) {
              byConversation.set(item.conversationId, []);
            }
            byConversation.get(item.conversationId).push(item.id);
          }
          for (const [conversationId, messageIds] of byConversation.entries()) {
            io.to(`user:${senderId}`).emit('messages:status-bulk', {
              conversationId,
              messageIds,
              status: 'delivered',
            });
          }
        }

        const contactsPage = payload.standby
          ? null
          : store.listContactsPage(user.id, { offset: 0, limit: 15 });
        if (!wasOnlineBefore || !payload.standby) {
          broadcastUsersList();
        }

        if (typeof callback === 'function') {
          callback({
            ok: true,
            user: store.getUser(user.id),
            contacts: contactsPage ? contactsPage.users : undefined,
            contactsHasMore: contactsPage ? contactsPage.hasMore : undefined,
            contactsTotal: contactsPage ? contactsPage.total : undefined,
            sessionToken,
            e2eeKeyBackup: payload.standby ? undefined : store.getUserE2eeBackup(user.id),
          });
        }

        const pendingCall = findCallForUser(user.id);
        if (pendingCall && pendingCall.status === 'ringing' && pendingCall.calleeId === user.id) {
          const caller = store.getUser(pendingCall.callerId);
          if (caller) {
            socket.emit('call:incoming', {
              callId: pendingCall.callId,
              callType: pendingCall.callType,
              fromUser: caller,
            });
          }
        }
      } catch (err) {
        if (typeof callback === 'function') {
          callback({
            ok: false,
            error: err.message || 'Authentication failed',
            requireBiometric: err.code === 'BIOMETRIC_REQUIRED',
            user: err.user || null,
          });
        }
      }
    });

    socket.on('message:send', (payload = {}, callback) => {
      const senderId = socket.data.userId;
      if (!senderId) {
        if (typeof callback === 'function') callback({ ok: false, error: 'Not signed in' });
        return;
      }

      try {
        const recipientId = String(payload.recipientId || '').trim();
        const encryptedPayload = validateEncryptedEnvelope(payload.encryptedPayload);
        const text = encryptedPayload ? '' : String(payload.text || '').trim();
        const attachment = encryptedPayload ? null : validateAttachment(payload.attachment);
        const allowedMsgTypes = ['text', 'image', 'audio', 'video', 'file'];
        const requestedType = allowedMsgTypes.includes(payload.type) ? payload.type : 'text';

        if (!recipientId) {
          throw new Error('Recipient is required.');
        }
        if (encryptedPayload && recipientId === BOT_USER_ID) {
          throw new Error('J.A.R.V.I.S. AI requires readable prompt text.');
        }
        if (!encryptedPayload && !text && !attachment) {
          throw new Error('Message text or attachment is required.');
        }

        const isInlineBotCommand = /^@(?:jarvis|bot)\b/i.test(text);
        const senderRec = store.getUser(senderId);
        const recipientRec = store.getUser(recipientId);
        if (
          !encryptedPayload &&
          recipientId !== BOT_USER_ID &&
          !isInlineBotCommand &&
          senderRec?.e2eePublicKey?.encJwk &&
          recipientRec?.e2eePublicKey?.encJwk
        ) {
          throw new Error('Plaintext messages are blocked between E2EE-enabled users.');
        }

        const message = store.addMessage({
          senderId,
          recipientId,
          text,
          type: encryptedPayload ? requestedType : attachment ? attachment.kind : 'text',
          replyTo: encryptedPayload ? null : payload.replyTo || null,
          attachment,
          encrypted: encryptedPayload,
        });

        emitToParticipants(io, message.conversationId, 'message:new', message);

        if (typeof callback === 'function') {
          callback({ ok: true, message });
        }

        if (pushService && recipientId !== senderId && recipientId !== BOT_USER_ID) {
          let body;
          if (message.encrypted) {
            body =
              message.type === 'audio'
                ? '🔒 Encrypted voice message'
                : message.type === 'image'
                  ? '🔒 Encrypted photo'
                  : message.type === 'video'
                    ? '🔒 Encrypted video'
                    : message.type === 'file'
                      ? '🔒 Encrypted file'
                      : '🔒 New encrypted message';
          } else {
            body =
              message.attachment && !message.text
                ? message.type === 'audio'
                  ? '🎤 Voice message'
                  : message.type === 'image'
                    ? '📷 Photo'
                    : message.type === 'video'
                      ? '🎬 Video'
                      : `📎 ${message.attachment.name || 'File'}`
                : message.text;
          }
          dispatchUserPush(recipientId, {
            title: message.senderName || 'New message',
            body,
            tag: `msg:${message.conversationId}`,
            peerId: senderId,
            kind: 'message',
          });
        }

        const isDirectBot = recipientId === BOT_USER_ID;
        const isInlineBotMention = /^@(?:jarvis|bot)\b/i.test(text);
        if (isDirectBot || isInlineBotMention) {
          const sender = store.getUser(senderId);
          scheduleBotReply({
            senderId,
            senderName: sender?.displayName || senderId,
            recipientId,
            text,
            attachment,
            replyToMessage: message,
          });
        }
      } catch (err) {
        if (typeof callback === 'function') {
          callback({ ok: false, error: err.message || 'Failed to send message' });
        }
      }
    });

    socket.on('typing:start', (payload = {}) => {
      const userId = socket.data.userId;
      const recipientId = String(payload.recipientId || '').trim();
      if (!userId || !recipientId || recipientId === BOT_USER_ID) return;

      io.to(`user:${recipientId}`).emit('typing:update', {
        userId,
        peerId: recipientId,
        conversationId: getConversationId(userId, recipientId),
        isTyping: true,
      });
    });

    socket.on('typing:stop', (payload = {}) => {
      const userId = socket.data.userId;
      const recipientId = String(payload.recipientId || '').trim();
      if (!userId || !recipientId || recipientId === BOT_USER_ID) return;

      io.to(`user:${recipientId}`).emit('typing:update', {
        userId,
        peerId: recipientId,
        conversationId: getConversationId(userId, recipientId),
        isTyping: false,
      });
    });

    socket.on('messages:read', (payload = {}) => {
      const readerId = socket.data.userId;
      const peerId = String(payload.peerId || '').trim();
      if (!readerId || !peerId) return;

      const { conversationId, messageIds } = store.markConversationRead(readerId, peerId);
      if (messageIds.length > 0) {
        emitToParticipants(io, conversationId, 'messages:status-bulk', {
          conversationId,
          messageIds,
          status: 'read',
          readBy: readerId,
        });
      }
    });

    socket.on('message:react', (payload = {}) => {
      const userId = socket.data.userId;
      if (!userId) return;
      const updated = store.toggleReaction(payload.messageId, userId, payload.emoji);
      if (updated) {
        emitToParticipants(io, updated.conversationId, 'message:updated', updated);
      }
    });

    socket.on('message:delete', (payload = {}) => {
      const userId = socket.data.userId;
      if (!userId) return;
      const updated = store.deleteMessageForEveryone(payload.messageId, userId);
      if (updated) {
        emitToParticipants(io, updated.conversationId, 'message:updated', updated);
      }
    });

    socket.on('chat:clear', (payload = {}, callback) => {
      const userId = socket.data.userId;
      const peerId = String(payload.peerId || '').trim();
      if (!userId || !peerId) {
        if (typeof callback === 'function') callback({ ok: false });
        return;
      }
      const conversationId = store.clearConversation(userId, peerId);
      emitToParticipants(io, conversationId, 'chat:cleared', { conversationId });
      if (typeof callback === 'function') callback({ ok: true, conversationId });
    });

    socket.on('user:create', (payload = {}, callback) => {
      if (!socket.data.userId) {
        if (typeof callback === 'function') callback({ ok: false, error: 'Not signed in' });
        return;
      }
      try {
        const user = store.createUser(payload || {});
        broadcastUsersList();
        if (typeof callback === 'function') callback({ ok: true, user });
      } catch (err) {
        if (typeof callback === 'function') {
          callback({
            ok: false,
            error: err.message || 'Could not add user',
            existingUser: err.existingUser || null,
          });
        }
      }
    });

    socket.on('user:visibility', (payload = {}) => {
      if (!socket.data.userId) return;
      socket.data.visible = Boolean(payload.visible);
    });

    socket.on('user:update-profile', (payload = {}, callback) => {
      const userId = socket.data.userId;
      if (!userId) {
        if (typeof callback === 'function') callback({ ok: false, error: 'Not signed in' });
        return;
      }
      const updated = store.updateUserProfile(userId, payload);
      if (!updated) {
        if (typeof callback === 'function') callback({ ok: false, error: 'User not found' });
        return;
      }
      broadcastUsersList();
      if (typeof callback === 'function') callback({ ok: true, user: updated });
    });

    socket.on('user:change-password', (payload = {}, callback) => {
      const userId = socket.data.userId;
      if (!userId) {
        if (typeof callback === 'function') callback({ ok: false, error: 'Not signed in' });
        return;
      }
      try {
        const updated = store.changePassword(userId, payload.currentPassword, payload.newPassword);
        broadcastUsersList();
        if (typeof callback === 'function') callback({ ok: true, user: updated });
      } catch (err) {
        if (typeof callback === 'function') callback({ ok: false, error: err.message || 'Failed to update password' });
      }
    });

    socket.on('user:set-biometric-required', (payload = {}, callback) => {
      const userId = socket.data.userId;
      if (!userId) {
        if (typeof callback === 'function') callback({ ok: false, error: 'Not signed in' });
        return;
      }
      try {
        const updated = store.setRequireBiometric(userId, Boolean(payload.enabled));
        broadcastUsersList();
        if (typeof callback === 'function') callback({ ok: true, user: updated });
      } catch (err) {
        if (typeof callback === 'function') callback({ ok: false, error: err.message });
      }
    });

    socket.on('user:clear-biometrics', (_payload = {}, callback) => {
      const userId = socket.data.userId;
      if (!userId) {
        if (typeof callback === 'function') callback({ ok: false, error: 'Not signed in' });
        return;
      }
      const updated = store.removeWebauthnCredentials(userId);
      broadcastUsersList();
      if (typeof callback === 'function') callback({ ok: true, user: updated });
    });

    socket.on('user:set-e2ee-keys', (payload = {}, callback) => {
      const userId = socket.data.userId;
      if (!userId) {
        if (typeof callback === 'function') callback({ ok: false, error: 'Not signed in' });
        return;
      }
      try {
        const updated = store.setUserE2eeKeys(userId, payload || {});
        broadcastUsersList();
        if (typeof callback === 'function') callback({ ok: true, user: updated });
      } catch (err) {
        if (typeof callback === 'function') {
          callback({ ok: false, error: err.message || 'Could not save encryption keys.' });
        }
      }
    });

    socket.on('call:invite', (payload = {}, callback) => {
      const callerId = socket.data.userId;
      const targetUserId = String(payload.targetUserId || '').trim();
      const callType = payload.callType === 'audio' ? 'audio' : 'video';

      if (!callerId) {
        if (typeof callback === 'function') callback({ ok: false, error: 'Not signed in' });
        return;
      }
      if (!targetUserId || targetUserId === callerId) {
        if (typeof callback === 'function') callback({ ok: false, error: 'Invalid call recipient' });
        return;
      }
      if (targetUserId === BOT_USER_ID) {
        if (typeof callback === 'function') {
          callback({ ok: false, error: 'Use J.A.R.V.I.S. voice commands or text chat directly.' });
        }
        return;
      }
      const callee = store.getUser(targetUserId);
      if (!callee) {
        if (typeof callback === 'function') callback({ ok: false, error: 'User not found' });
        return;
      }
      const isCalleeOnline = store.isUserOnline(targetUserId);
      const calleePushSubs = pushService ? store.getPushSubscriptions(targetUserId) : [];
      if (!isCalleeOnline && calleePushSubs.length === 0) {
        if (typeof callback === 'function') {
          callback({
            ok: false,
            reason: 'offline',
            error: `${callee.displayName} is currently offline (enable notifications on their device to ring in the background).`,
          });
        }
        return;
      }
      if (findCallForUser(callerId) || findCallForUser(targetUserId)) {
        if (typeof callback === 'function') {
          callback({ ok: false, reason: 'busy', error: `${callee.displayName} is currently on another call.` });
        }
        return;
      }

      const caller = store.getUser(callerId);
      const callId = crypto.randomUUID();
      const ringTimer = setTimeout(() => {
        const current = activeCalls.get(callId);
        if (current && current.status === 'ringing') {
          finalizeCall(callId, current.callerId, 'missed');
        }
      }, 45000);
      if (typeof ringTimer.unref === 'function') {
        ringTimer.unref();
      }

      activeCalls.set(callId, {
        callId,
        callerId,
        calleeId: targetUserId,
        callType,
        status: 'ringing',
        startedAt: Date.now(),
        connectedAt: null,
        ringTimer,
      });

      if (isCalleeOnline) {
        io.to(`user:${targetUserId}`).emit('call:incoming', {
          callId,
          callType,
          fromUser: caller,
        });
      }

      dispatchUserPush(targetUserId, {
        title: `${caller?.displayName || 'Incoming'} (${callType === 'video' ? 'Video Call' : 'Voice Call'})`,
        body: 'Incoming WhatsChat call — Answer or Decline',
        tag: `call:${callId}`,
        peerId: callerId,
        callerName: caller?.displayName || 'Incoming Call',
        callId,
        callType,
        kind: 'call',
      });

      if (typeof callback === 'function') {
        callback({ ok: true, callId, callee, ringingViaPush: !isCalleeOnline && calleePushSubs.length > 0 });
      }
    });

    socket.on('call:accept', (payload = {}, callback) => {
      const userId = socket.data.userId;
      const callId = String(payload.callId || '');
      const call = activeCalls.get(callId);
      if (!userId || !call || call.calleeId !== userId) {
        if (typeof callback === 'function') callback({ ok: false, error: 'Call is no longer active' });
        return;
      }
      clearCallTimer(call);
      call.status = 'active';
      call.connectedAt = Date.now();
      io.to(`user:${call.callerId}`).emit('call:accepted', {
        callId,
        byUserId: userId,
      });
      socket.to(`user:${userId}`).emit('call:sync-close', {
        callId,
        byClientInstanceId: socket.data.clientInstanceId || null,
      });
      if (typeof callback === 'function') callback({ ok: true });
    });

    socket.on('call:offer', (payload = {}) => {
      relayCallSignal(socket, payload, 'call:offer', (p) =>
        p.encryptedSignal ? { encryptedSignal: p.encryptedSignal } : { sdp: p.sdp }
      );
    });

    socket.on('call:answer', (payload = {}) => {
      relayCallSignal(socket, payload, 'call:answer', (p) =>
        p.encryptedSignal ? { encryptedSignal: p.encryptedSignal } : { sdp: p.sdp }
      );
    });

    socket.on('call:ice-candidate', (payload = {}) => {
      relayCallSignal(socket, payload, 'call:ice-candidate', (p) =>
        p.encryptedSignal ? { encryptedSignal: p.encryptedSignal } : { candidate: p.candidate }
      );
    });

    socket.on('call:media-state', (payload = {}) => {
      relayCallSignal(socket, payload, 'call:media-state', (p) => ({
        videoEnabled: Boolean(p.videoEnabled),
        audioEnabled: Boolean(p.audioEnabled),
      }));
    });

    socket.on('call:translate-pref', (payload = {}) => {
      relayCallSignal(socket, payload, 'call:translate-pref', (p) =>
        p.encryptedSignal
          ? { prefId: p.prefId ? String(p.prefId).slice(0, 64) : null, encryptedSignal: p.encryptedSignal }
          : {
              prefId: p.prefId ? String(p.prefId).slice(0, 64) : null,
              enabled: Boolean(p.enabled),
              spokenLang: p.spokenLang ? String(p.spokenLang).slice(0, 24) : 'en-US',
              targetLang: p.targetLang ? String(p.targetLang).slice(0, 24) : 'auto',
              mutualSync: p.mutualSync !== false,
            }
      );
    });

    socket.on('call:caption', (payload = {}) => {
      relayCallSignal(socket, payload, 'call:caption', (p) =>
        p.encryptedSignal
          ? {
              captionId: p.captionId ? String(p.captionId).slice(0, 64) : null,
              encryptedSignal: p.encryptedSignal,
            }
          : {
              captionId: p.captionId ? String(p.captionId).slice(0, 64) : null,
              speakerName: String(p.speakerName || '').slice(0, 80),
              originalText: String(p.originalText || '').slice(0, 600),
              translatedText: String(p.translatedText || '').slice(0, 600),
              sourceLang: String(p.sourceLang || '').slice(0, 24),
              targetLang: String(p.targetLang || '').slice(0, 24),
              createdAt: p.createdAt ? String(p.createdAt).slice(0, 40) : new Date().toISOString(),
            }
      );
    });

    socket.on('call:end', (payload = {}) => {
      const userId = socket.data.userId;
      const callId = String(payload.callId || '');
      const call = activeCalls.get(callId);
      if (!userId || !call) return;
      if (call.callerId !== userId && call.calleeId !== userId) return;
      finalizeCall(callId, userId, String(payload.reason || 'ended'));
    });

    socket.on('disconnect', () => {
      const userId = socket.data.userId;
      if (!userId) return;

      const wasOnline = store.isUserOnline(userId);
      store.unregisterSocket(userId, socket.id);
      const nowOnline = store.isUserOnline(userId);

      if (wasOnline && !nowOnline) {
        const activeCall = findCallForUser(userId);
        if (activeCall) {
          const keepRingingViaPush =
            activeCall.status === 'ringing' &&
            activeCall.calleeId === userId &&
            Boolean(pushService) &&
            store.getPushSubscriptions(userId).length > 0;
          if (!keepRingingViaPush) {
            finalizeCall(activeCall.callId, userId, 'disconnected');
          }
        }
        broadcastUsersList();
      }
    });
  });

  function declineCall(callId, userId) {
    const call = activeCalls.get(String(callId || ''));
    if (!call || call.calleeId !== userId || call.status !== 'ringing') {
      return false;
    }
    finalizeCall(call.callId, userId, 'declined');
    return true;
  }

  return { declineCall };
}
