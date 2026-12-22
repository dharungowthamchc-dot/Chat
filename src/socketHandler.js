import crypto from 'node:crypto';
import { BOT_USER_ID, getConversationId } from './store.js';
import { generateBotReply } from './botService.js';

const ALLOWED_IMAGE_RE = /^data:image\/(png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=]+$/;
const ALLOWED_AUDIO_RE =
  /^data:audio\/(webm|ogg|mp4|mpeg|wav|aac|x-m4a)(?:;codecs=[a-zA-Z0-9._-]+)?;base64,[A-Za-z0-9+/=]+$/;
const MAX_ATTACHMENT_BYTES = 3 * 1024 * 1024; // 3 MB base64 cap
const MAX_ENCRYPTED_CIPHERTEXT_BYTES = 5.5 * 1024 * 1024; // 5.5 MB ciphertext cap for encrypted media

function validateEncryptedEnvelope(env) {
  if (!env || typeof env !== 'object') return null;
  const ciphertext = String(env.ciphertext || '');
  const iv = String(env.iv || '');
  const epk = env.epk;
  const wrappedKeys = env.wrappedKeys;
  if (!ciphertext || ciphertext.length > MAX_ENCRYPTED_CIPHERTEXT_BYTES || !iv || !epk || !wrappedKeys) {
    throw new Error('Malformed end-to-end encrypted payload.');
  }
  return {
    v: Number(env.v || 2),
    alg: String(env.alg || 'ECDH-P256+HKDF-SHA256+AES-256-GCM+ECDSA-P256').slice(0, 80),
    epk,
    iv,
    ciphertext,
    wrappedKeys,
    senderFingerprint: env.senderFingerprint ? String(env.senderFingerprint).slice(0, 128) : null,
    sig: env.sig ? String(env.sig).slice(0, 512) : null,
  };
}

function validateAttachment(attachment) {
  if (!attachment) return null;
  const dataUrl = String(attachment.dataUrl || '');
  const isImage = ALLOWED_IMAGE_RE.test(dataUrl);
  const isAudio = !isImage && ALLOWED_AUDIO_RE.test(dataUrl);
  if ((!isImage && !isAudio) || dataUrl.length > MAX_ATTACHMENT_BYTES) {
    throw new Error(
      'Only PNG/JPEG/GIF/WebP images or WebM/OGG/MP3/WAV/M4A audio under 3 MB are supported.'
    );
  }
  const defaultName = isAudio ? 'voice-message.webm' : 'image';
  const name = String(attachment.name || defaultName).slice(0, 80);
  const mimeType = dataUrl.slice(5, dataUrl.indexOf(';base64,'));
  const result = {
    name,
    dataUrl,
    mimeType,
    kind: isAudio ? 'audio' : 'image',
  };
  if (isAudio && Number.isFinite(Number(attachment.durationSeconds))) {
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

  function notifyCallPushIfHidden(targetUserId, payload) {
    if (!pushService) return;
    io.in(`user:${targetUserId}`)
      .fetchSockets()
      .then((peerSockets) => {
        const hasVisibleClient = peerSockets.some((s) => s.data.visible !== false);
        if (!hasVisibleClient) {
          return pushService.sendToUser(targetUserId, payload);
        }
        return 0;
      })
      .catch(() => undefined);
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
      notifyCallPushIfHidden(call.calleeId, {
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

    setTimeout(() => {
      try {
        const replyText = generateBotReply({ text, attachment, senderId, senderName, store });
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
        console.error('Bot reply failed:', err);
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

        socket.data.userId = user.id;
        socket.data.visible = payload.visible !== false;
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

        const contacts = store.listContactsForUser(user.id);
        broadcastUsersList();

        if (typeof callback === 'function') {
          callback({
            ok: true,
            user: store.getUser(user.id),
            contacts,
            sessionToken,
            e2eeKeyBackup: store.getUserE2eeBackup(user.id),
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
        const allowedMsgTypes = ['text', 'image', 'audio'];
        const requestedType = allowedMsgTypes.includes(payload.type) ? payload.type : 'text';

        if (!recipientId) {
          throw new Error('Recipient is required.');
        }
        if (encryptedPayload && recipientId === BOT_USER_ID) {
          throw new Error('WhatsBot AI cannot decrypt end-to-end encrypted messages.');
        }
        if (!encryptedPayload && !text && !attachment) {
          throw new Error('Message text or attachment is required.');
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
          io.in(`user:${recipientId}`)
            .fetchSockets()
            .then((peerSockets) => {
              const hasVisibleClient = peerSockets.some((s) => s.data.visible !== false);
              if (!hasVisibleClient) {
                let body;
                if (message.encrypted) {
                  body =
                    message.type === 'audio'
                      ? '🔒 Encrypted voice message'
                      : message.type === 'image'
                        ? '🔒 Encrypted photo'
                        : '🔒 New encrypted message';
                } else {
                  body =
                    message.attachment && !message.text
                      ? message.type === 'audio'
                        ? '🎤 Voice message'
                        : '📷 Photo'
                      : message.text;
                }
                return pushService.sendToUser(recipientId, {
                  title: message.senderName || 'New message',
                  body,
                  tag: `msg:${message.conversationId}`,
                  peerId: senderId,
                  kind: 'message',
                });
              }
              return 0;
            })
            .catch(() => undefined);
        }

        const isDirectBot = recipientId === BOT_USER_ID;
        const isInlineBotMention = /^@bot\b/i.test(text);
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
          callback({ ok: false, error: 'WhatsBot AI supports text chat only.' });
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

      notifyCallPushIfHidden(targetUserId, {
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
      socket.to(`user:${userId}`).emit('call:sync-close', { callId });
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
