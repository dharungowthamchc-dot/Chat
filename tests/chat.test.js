import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { io as createClient } from 'socket.io-client';
import { createChatApp } from '../src/app.js';
import { evaluateMathExpression } from '../src/botService.js';
import { BOT_USER_ID, getConversationId } from '../src/store.js';

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'whatschat-test-'));
}

function waitForEvent(socket, eventName, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for event "${eventName}"`));
    }, timeoutMs);
    socket.once(eventName, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

function loginSocket(url, userPayload) {
  return new Promise((resolve, reject) => {
    const client = createClient(url, { transports: ['websocket'], forceNew: true });
    client.on('connect_error', reject);
    client.on('connect', () => {
      client.emit('auth:login', userPayload, (res) => {
        if (res?.ok) resolve({ client, auth: res });
        else reject(new Error(res?.error || 'Login failed'));
      });
    });
  });
}

test('evaluateMathExpression calculates safely without eval', () => {
  assert.equal(evaluateMathExpression('2 + 3 * 4'), 14);
  assert.equal(evaluateMathExpression('(10 + 5) / 3'), 5);
  assert.equal(evaluateMathExpression('10 / 0'), null);
  assert.equal(evaluateMathExpression('process.exit(1)'), null);
});

test('getConversationId builds deterministic canonical id', () => {
  assert.equal(getConversationId('alice', 'bob'), 'alice:bob');
  assert.equal(getConversationId('bob', 'alice'), 'alice:bob');
});

test('End-to-end Socket.IO person-to-person messaging, receipts, typing, reactions, and bot', async () => {
  const dataDir = createTempDir();
  const { server, io } = createChatApp({ dataDir, corsOrigin: '*', botDelayMs: 20 });

  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;

  let aliceClient;
  let bobClient;

  try {
    // 1. Alice signs in while Bob is offline
    const aliceConn = await loginSocket(url, { username: 'alice', displayName: 'Alice' });
    aliceClient = aliceConn.client;
    assert.equal(aliceConn.auth.user.id, 'alice');

    // 2. Alice sends an offline message to Bob -> status should be 'sent'
    const sentAck = await new Promise((resolve) => {
      aliceClient.emit('message:send', { recipientId: 'bob', text: 'Hey Bob, are you there?' }, resolve);
    });
    assert.equal(sentAck.ok, true);
    assert.equal(sentAck.message.status, 'sent');

    // 3. Bob comes online -> Alice should receive delivery receipt upgrade
    const deliveredPromise = waitForEvent(aliceClient, 'messages:status-bulk');
    const bobConn = await loginSocket(url, { username: 'bob', displayName: 'Bob' });
    bobClient = bobConn.client;

    const deliveredEvent = await deliveredPromise;
    assert.equal(deliveredEvent.status, 'delivered');
    assert.ok(deliveredEvent.messageIds.includes(sentAck.message.id));

    // 4. Bob reads conversation -> Alice gets read receipt (blue ticks)
    const readPromise = waitForEvent(aliceClient, 'messages:status-bulk');
    bobClient.emit('messages:read', { peerId: 'alice' });
    const readEvent = await readPromise;
    assert.equal(readEvent.status, 'read');
    assert.equal(readEvent.readBy, 'bob');

    // 5. Bob types to Alice -> Alice receives typing update
    const typingStartPromise = waitForEvent(aliceClient, 'typing:update');
    bobClient.emit('typing:start', { recipientId: 'alice' });
    const typingEvent = await typingStartPromise;
    assert.equal(typingEvent.userId, 'bob');
    assert.equal(typingEvent.isTyping, true);

    // 6. Bob replies to Alice in real time -> status is immediately 'delivered'
    const aliceMsgPromise = waitForEvent(aliceClient, 'message:new');
    const replyAck = await new Promise((resolve) => {
      bobClient.emit(
        'message:send',
        {
          recipientId: 'alice',
          text: 'Yes Alice! Loud and clear.',
          replyTo: {
            id: sentAck.message.id,
            senderId: 'alice',
            senderName: 'Alice',
            text: sentAck.message.text,
          },
        },
        resolve
      );
    });
    assert.equal(replyAck.ok, true);
    assert.equal(replyAck.message.status, 'delivered');
    const receivedByAlice = await aliceMsgPromise;
    assert.equal(receivedByAlice.text, 'Yes Alice! Loud and clear.');
    assert.equal(receivedByAlice.replyTo.id, sentAck.message.id);

    // 7. Alice reacts to Bob's message -> Bob sees reaction update
    const reactionPromise = waitForEvent(bobClient, 'message:updated');
    aliceClient.emit('message:react', { messageId: replyAck.message.id, emoji: '❤️' });
    const reacted = await reactionPromise;
    assert.deepEqual(reacted.reactions, [{ userId: 'alice', emoji: '❤️' }]);

    // 8. Bob deletes his message for everyone -> Alice sees deleted state
    const deletePromise = waitForEvent(aliceClient, 'message:updated');
    bobClient.emit('message:delete', { messageId: replyAck.message.id });
    const deleted = await deletePromise;
    assert.equal(deleted.deletedForEveryone, true);
    assert.equal(deleted.text, 'This message was deleted');

    // 9. Alice messages WhatsBot AI directly and gets smart response
    const botReplyPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Bot reply timeout')), 3000);
      const handler = (msg) => {
        if (msg.senderId === BOT_USER_ID) {
          clearTimeout(timer);
          aliceClient.off('message:new', handler);
          resolve(msg);
        }
      };
      aliceClient.on('message:new', handler);
    });
    aliceClient.emit('message:send', { recipientId: BOT_USER_ID, text: 'calc 12 * 12' });
    const botMsg = await botReplyPromise;
    assert.match(botMsg.text, /144/);

    // 10. Alice uses @bot inside her P2P chat with Bob -> both receive bot reply in conversation
    const bobSeesBotPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Inline @bot timeout')), 3000);
      const handler = (msg) => {
        if (msg.isBotReply) {
          clearTimeout(timer);
          bobClient.off('message:new', handler);
          resolve(msg);
        }
      };
      bobClient.on('message:new', handler);
    });
    aliceClient.emit('message:send', { recipientId: 'bob', text: '@bot 25 + 75' });
    const inlineBotMsg = await bobSeesBotPromise;
    assert.equal(inlineBotMsg.conversationId, 'alice:bob');
    assert.match(inlineBotMsg.text, /100/);

    // 11. Alice adds a new user "Priya" via user:create -> Bob receives users:updated broadcast
    const bobUsersPromise = waitForEvent(bobClient, 'users:updated');
    const createRes = await new Promise((resolve) => {
      aliceClient.emit(
        'user:create',
        { username: 'priya', displayName: 'Priya Sharma', about: 'New here!' },
        resolve
      );
    });
    assert.equal(createRes.ok, true);
    assert.equal(createRes.user.id, 'priya');

    const updatedUsers = await bobUsersPromise;
    assert.ok(updatedUsers.some((u) => u.id === 'priya' && u.displayName === 'Priya Sharma'));

    // Duplicate user creation is rejected gracefully
    const dupRes = await new Promise((resolve) => {
      aliceClient.emit('user:create', { username: 'priya', displayName: 'Duplicate' }, resolve);
    });
    assert.equal(dupRes.ok, false);
    assert.equal(dupRes.existingUser.id, 'priya');

    // Newly added user can sign in and chat immediately with Alice
    const priyaConn = await loginSocket(url, { username: 'priya' });
    const aliceGetsPriyaMsg = waitForEvent(aliceClient, 'message:new');
    priyaConn.client.emit('message:send', { recipientId: 'alice', text: 'Hi Alice, I just joined!' });
    const priyaMsg = await aliceGetsPriyaMsg;
    assert.equal(priyaMsg.senderId, 'priya');
    assert.equal(priyaMsg.text, 'Hi Alice, I just joined!');
    priyaConn.client.disconnect();

    // 12. WebRTC video call signaling (invite -> accept -> offer -> answer -> ice -> end + call log)
    const bobIncomingPromise = waitForEvent(bobClient, 'call:incoming');
    const inviteRes = await new Promise((resolve) => {
      aliceClient.emit('call:invite', { targetUserId: 'bob', callType: 'video' }, resolve);
    });
    assert.equal(inviteRes.ok, true);
    const incoming = await bobIncomingPromise;
    assert.equal(incoming.callId, inviteRes.callId);
    assert.equal(incoming.callType, 'video');
    assert.equal(incoming.fromUser.id, 'alice');

    const aliceAcceptedPromise = waitForEvent(aliceClient, 'call:accepted');
    const acceptRes = await new Promise((resolve) => {
      bobClient.emit('call:accept', { callId: inviteRes.callId }, resolve);
    });
    assert.equal(acceptRes.ok, true);
    const accepted = await aliceAcceptedPromise;
    assert.equal(accepted.callId, inviteRes.callId);

    const bobOfferPromise = waitForEvent(bobClient, 'call:offer');
    aliceClient.emit('call:offer', { callId: inviteRes.callId, sdp: { type: 'offer', sdp: 'v=0' } });
    const relayedOffer = await bobOfferPromise;
    assert.equal(relayedOffer.sdp.type, 'offer');

    const aliceAnswerPromise = waitForEvent(aliceClient, 'call:answer');
    bobClient.emit('call:answer', { callId: inviteRes.callId, sdp: { type: 'answer', sdp: 'v=0' } });
    const relayedAnswer = await aliceAnswerPromise;
    assert.equal(relayedAnswer.sdp.type, 'answer');

    const bobIcePromise = waitForEvent(bobClient, 'call:ice-candidate');
    aliceClient.emit('call:ice-candidate', { callId: inviteRes.callId, candidate: { candidate: 'abc' } });
    const relayedIce = await bobIcePromise;
    assert.equal(relayedIce.candidate.candidate, 'abc');

    const callEndedPromise = waitForEvent(bobClient, 'call:ended');
    const callLogPromise = waitForEvent(aliceClient, 'message:new');
    aliceClient.emit('call:end', { callId: inviteRes.callId, reason: 'ended' });
    const ended = await callEndedPromise;
    const callLog = await callLogPromise;
    assert.equal(ended.reason, 'ended');
    assert.equal(callLog.type, 'system');
    assert.match(callLog.text, /Video call/);

    // 13. Alice sends a recorded voice message to Bob
    const bobVoicePromise = waitForEvent(bobClient, 'message:new');
    const voiceAck = await new Promise((resolve) => {
      aliceClient.emit(
        'message:send',
        {
          recipientId: 'bob',
          text: '',
          attachment: {
            name: 'voice-message.webm',
            dataUrl: 'data:audio/webm;codecs=opus;base64,GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibQ==',
            mimeType: 'audio/webm;codecs=opus',
            kind: 'audio',
            durationSeconds: 5,
          },
        },
        resolve
      );
    });
    assert.equal(voiceAck.ok, true);
    assert.equal(voiceAck.message.type, 'audio');
    assert.equal(voiceAck.message.attachment.kind, 'audio');
    assert.equal(voiceAck.message.attachment.durationSeconds, 5);
    const bobVoiceMsg = await bobVoicePromise;
    assert.equal(bobVoiceMsg.type, 'audio');
  } finally {
    aliceClient?.disconnect();
    bobClient?.disconnect();
    await new Promise((resolve) => io.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('HTTPS + WSS Socket.IO server serves health endpoint and connects with local SSL', async () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const certsDir = path.resolve(__dirname, '../../certs');
  const keyPath = path.join(certsDir, 'localhost.key');
  const crtPath = path.join(certsDir, 'localhost.crt');
  assert.equal(fs.existsSync(keyPath), true);
  assert.equal(fs.existsSync(crtPath), true);

  const dataDir = createTempDir();
  const { server, io, isHttps } = createChatApp({
    dataDir,
    corsOrigin: '*',
    httpsOptions: {
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(crtPath),
    },
  });
  assert.equal(isHttps, true);

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  let sslClient;
  try {
    const health = await new Promise((resolve, reject) => {
      const req = https.get(
        `https://127.0.0.1:${port}/api/health`,
        { rejectUnauthorized: false },
        (res) => {
          let body = '';
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => resolve(JSON.parse(body)));
        }
      );
      req.on('error', reject);
    });
    assert.equal(health.status, 'ok');
    assert.equal(health.protocol, 'https');

    const caPem = await new Promise((resolve, reject) => {
      const req = https.get(
        `https://127.0.0.1:${port}/api/ssl-ca`,
        { rejectUnauthorized: false },
        (res) => {
          assert.equal(res.statusCode, 200);
          let body = '';
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => resolve(body));
        }
      );
      req.on('error', reject);
    });
    assert.match(caPem, /BEGIN CERTIFICATE/);

    sslClient = createClient(`https://127.0.0.1:${port}`, {
      transports: ['websocket'],
      forceNew: true,
      rejectUnauthorized: false,
    });
    await new Promise((resolve, reject) => {
      sslClient.on('connect_error', reject);
      sslClient.on('connect', () => {
        sslClient.emit('auth:login', { username: 'ssl_tester', displayName: 'SSL Tester' }, (res) => {
          assert.equal(res.ok, true);
          assert.equal(res.user.id, 'ssl_tester');
          resolve();
        });
      });
    });
  } finally {
    sslClient?.disconnect();
    await new Promise((resolve) => io.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
