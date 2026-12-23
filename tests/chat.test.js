import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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
    const aliceConn = await loginSocket(url, { username: 'alice', displayName: 'Alice', password: 'secret123' });
    aliceClient = aliceConn.client;
    assert.equal(aliceConn.auth.user.id, 'alice');
    assert.equal(aliceConn.auth.user.hasPassword, true);
    assert.equal(aliceConn.auth.user.passwordHash, undefined);

    // 2. Alice sends an offline message to Bob -> status should be 'sent'
    const sentAck = await new Promise((resolve) => {
      aliceClient.emit('message:send', { recipientId: 'bob', text: 'Hey Bob, are you there?' }, resolve);
    });
    assert.equal(sentAck.ok, true);
    assert.equal(sentAck.message.status, 'sent');

    // 3. Bob comes online -> Alice should receive delivery receipt upgrade
    const deliveredPromise = waitForEvent(aliceClient, 'messages:status-bulk');
    const bobConn = await loginSocket(url, { username: 'bob', displayName: 'Bob', password: 'bobpass' });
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
        { username: 'priya', displayName: 'Priya Sharma', about: 'New here!', password: 'priyapass' },
        resolve
      );
    });
    assert.equal(createRes.ok, true);
    assert.equal(createRes.user.id, 'priya');
    assert.equal(createRes.user.hasPassword, true);

    const updatedUsers = await bobUsersPromise;
    assert.ok(updatedUsers.some((u) => u.id === 'priya' && u.displayName === 'Priya Sharma'));

    // Duplicate user creation is rejected gracefully
    const dupRes = await new Promise((resolve) => {
      aliceClient.emit('user:create', { username: 'priya', displayName: 'Duplicate', password: 'other' }, resolve);
    });
    assert.equal(dupRes.ok, false);
    assert.equal(dupRes.existingUser.id, 'priya');

    // Newly added user can sign in with password and chat immediately with Alice
    const priyaConn = await loginSocket(url, { username: 'priya', password: 'priyapass' });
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
        sslClient.emit(
          'auth:login',
          { username: 'ssl_tester', displayName: 'SSL Tester', password: 'sslpassword' },
          (res) => {
            assert.equal(res.ok, true);
            assert.equal(res.user.id, 'ssl_tester');
            resolve();
          }
        );
      });
    });
  } finally {
    sslClient?.disconnect();
    await new Promise((resolve) => io.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

function buildMinimalCborAttestation(authDataBuf) {
  // CBOR map(1): text(8) "authData" -> bytes(len) authDataBuf
  const header = Buffer.from([0xa1, 0x68, ...Buffer.from('authData', 'utf8')]);
  let bytesHeader;
  if (authDataBuf.length < 24) {
    bytesHeader = Buffer.from([0x40 + authDataBuf.length]);
  } else if (authDataBuf.length < 256) {
    bytesHeader = Buffer.from([0x58, authDataBuf.length]);
  } else {
    bytesHeader = Buffer.alloc(3);
    bytesHeader[0] = 0x59;
    bytesHeader.writeUInt16BE(authDataBuf.length, 1);
  }
  return Buffer.concat([header, bytesHeader, authDataBuf]);
}

test('Password enforcement, password change, and cryptographic WebAuthn biometric login & 2FA', async () => {
  const dataDir = createTempDir();
  const { server, io } = createChatApp({ dataDir, corsOrigin: '*' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  let socketClient;
  try {
    // 1. Register user with password
    const join1 = await fetch(`${baseUrl}/api/auth/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'secure_user', displayName: 'Secure User', password: 'myPassword1!' }),
    }).then((r) => r.json());
    assert.equal(join1.ok, true);
    assert.ok(join1.sessionToken);
    assert.equal(join1.user.hasPassword, true);
    assert.equal(join1.user.passwordHash, undefined);

    // 2. Wrong password is rejected
    const badJoin = await fetch(`${baseUrl}/api/auth/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'secure_user', password: 'wrong' }),
    }).then((r) => r.json());
    assert.equal(badJoin.ok, false);

    // 3. Simulated WebAuthn biometric registration using ES256 P-256 keypair
    const regOptsRes = await fetch(`${baseUrl}/api/auth/webauthn/register-options`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' },
      body: JSON.stringify({ userId: 'secure_user', sessionToken: join1.sessionToken, rpId: 'localhost' }),
    }).then((r) => r.json());
    assert.equal(regOptsRes.ok, true);

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    const xBuf = Buffer.from(jwk.x, 'base64url');
    const yBuf = Buffer.from(jwk.y, 'base64url');
    // Minimal CBOR COSE EC2 P-256 key map: {1: 2, 3: -7, -1: 1, -2: x(32), -3: y(32)}
    const coseBuf = Buffer.concat([
      Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]),
      xBuf,
      Buffer.from([0x22, 0x58, 0x20]),
      yBuf,
    ]);
    const credId = crypto.randomBytes(16);
    const rpIdHash = crypto.createHash('sha256').update('localhost').digest();
    const regAuthData = Buffer.alloc(55 + credId.length + coseBuf.length);
    rpIdHash.copy(regAuthData, 0);
    regAuthData[32] = 0x45; // UP + UV + AT
    regAuthData.writeUInt32BE(1, 33);
    regAuthData.writeUInt16BE(credId.length, 53);
    credId.copy(regAuthData, 55);
    coseBuf.copy(regAuthData, 55 + credId.length);

    const regClientData = Buffer.from(
      JSON.stringify({
        type: 'webauthn.create',
        challenge: regOptsRes.options.challenge,
        origin: 'http://localhost',
      })
    );

    const regVerifyRes = await fetch(`${baseUrl}/api/auth/webauthn/register-verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' },
      body: JSON.stringify({
        userId: 'secure_user',
        sessionToken: join1.sessionToken,
        challenge: regOptsRes.options.challenge,
        credential: {
          id: credId.toString('base64url'),
          label: 'Test Fingerprint',
          response: {
            clientDataJSON: regClientData.toString('base64url'),
            attestationObject: buildMinimalCborAttestation(regAuthData).toString('base64url'),
          },
        },
      }),
    }).then((r) => r.json());
    assert.equal(regVerifyRes.ok, true);
    assert.equal(regVerifyRes.user.hasBiometric, true);

    // 4. Enable 2FA requireBiometric over Socket.IO and verify password-only login asks for biometrics
    const conn = await loginSocket(baseUrl, { username: 'secure_user', sessionToken: join1.sessionToken });
    socketClient = conn.client;
    const twoFaRes = await new Promise((resolve) => {
      socketClient.emit('user:set-biometric-required', { enabled: true }, resolve);
    });
    assert.equal(twoFaRes.ok, true);
    assert.equal(twoFaRes.user.requireBiometric, true);

    const pwdOnlyWith2Fa = await fetch(`${baseUrl}/api/auth/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'secure_user', password: 'myPassword1!' }),
    }).then((r) => r.json());
    assert.equal(pwdOnlyWith2Fa.ok, false);
    assert.equal(pwdOnlyWith2Fa.requireBiometric, true);

    // 5. Perform cryptographic WebAuthn login assertion
    const loginOptsRes = await fetch(`${baseUrl}/api/auth/webauthn/login-options`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' },
      body: JSON.stringify({ username: 'secure_user', rpId: 'localhost' }),
    }).then((r) => r.json());
    assert.equal(loginOptsRes.ok, true);

    const assertAuthData = Buffer.alloc(37);
    rpIdHash.copy(assertAuthData, 0);
    assertAuthData[32] = 0x05; // UP + UV
    assertAuthData.writeUInt32BE(2, 33);

    const assertClientData = Buffer.from(
      JSON.stringify({
        type: 'webauthn.get',
        challenge: loginOptsRes.options.challenge,
        origin: 'http://localhost',
      })
    );
    const clientDataHash = crypto.createHash('sha256').update(assertClientData).digest();
    const signature = crypto.sign('sha256', Buffer.concat([assertAuthData, clientDataHash]), privateKey);

    const loginVerifyRes = await fetch(`${baseUrl}/api/auth/webauthn/login-verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://localhost' },
      body: JSON.stringify({
        username: 'secure_user',
        challenge: loginOptsRes.options.challenge,
        credential: {
          id: credId.toString('base64url'),
          response: {
            clientDataJSON: assertClientData.toString('base64url'),
            authenticatorData: assertAuthData.toString('base64url'),
            signature: signature.toString('base64url'),
          },
        },
      }),
    }).then((r) => r.json());
    assert.equal(loginVerifyRes.ok, true);
    assert.ok(loginVerifyRes.biometricToken);

    // Complete socket auth with biometricToken
    const bioSocketConn = await loginSocket(baseUrl, {
      username: 'secure_user',
      biometricToken: loginVerifyRes.biometricToken,
    });
    assert.equal(bioSocketConn.auth.user.id, 'secure_user');
    bioSocketConn.client.disconnect();
  } finally {
    socketClient?.disconnect();
    await new Promise((resolve) => io.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Web Push subscription, background message trigger, and stale endpoint pruning', async () => {
  const dataDir = createTempDir();
  const delivered = [];
  const { server, io, store } = createChatApp({
    dataDir,
    corsOrigin: '*',
    pushSendFn: async (sub, payload) => {
      if (sub.endpoint.includes('expired')) {
        const err = new Error('Gone');
        err.statusCode = 410;
        throw err;
      }
      delivered.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  let aliceClient;
  let bobClient;
  try {
    const keyRes = await fetch(`${baseUrl}/api/push/vapid-public-key`).then((r) => r.json());
    assert.equal(keyRes.ok, true);
    assert.ok(keyRes.publicKey.length > 20);

    const aliceConn = await loginSocket(baseUrl, { username: 'alice', displayName: 'Alice', password: 'password1' });
    const bobConn = await loginSocket(baseUrl, { username: 'bob', displayName: 'Bob', password: 'password2' });
    aliceClient = aliceConn.client;
    bobClient = bobConn.client;

    // Subscribe Bob with one valid endpoint and one expired endpoint
    for (const endpoint of ['https://push.example/valid', 'https://push.example/expired']) {
      const subRes = await fetch(`${baseUrl}/api/push/subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: 'bob',
          sessionToken: bobConn.auth.sessionToken,
          subscription: {
            endpoint,
            keys: { p256dh: 'test-p256dh', auth: 'test-auth' },
          },
        }),
      }).then((r) => r.json());
      assert.equal(subRes.ok, true);
    }

    // Bob minimizes tab -> visible = false
    bobClient.emit('user:visibility', { visible: false });
    await new Promise((r) => setTimeout(r, 30));

    // Alice sends message -> triggers Web Push to Bob and prunes expired 410 endpoint
    await new Promise((resolve) => {
      aliceClient.emit('message:send', { recipientId: 'bob', text: 'Push ping!' }, resolve);
    });
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].endpoint, 'https://push.example/valid');
    assert.equal(delivered[0].payload.body, 'Push ping!');
    assert.equal(delivered[0].payload.peerId, 'alice');
    assert.equal(store.getPushSubscriptions('bob').length, 1);
  } finally {
    aliceClient?.disconnect();
    bobClient?.disconnect();
    await new Promise((resolve) => io.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('WhatsApp-style background call via Web Push, reconnect incoming delivery, and background decline', async () => {
  const dataDir = createTempDir();
  const delivered = [];
  const { server, io } = createChatApp({
    dataDir,
    corsOrigin: '*',
    pushSendFn: async (sub, payload) => {
      delivered.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  let aliceClient;
  let bobClient;
  let bobReconnected;
  try {
    const aliceConn = await loginSocket(baseUrl, {
      username: 'alice',
      displayName: 'Alice',
      password: 'password1',
    });
    const bobConn = await loginSocket(baseUrl, {
      username: 'bob',
      displayName: 'Bob',
      password: 'password2',
    });
    aliceClient = aliceConn.client;
    bobClient = bobConn.client;

    const subRes = await fetch(`${baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: 'bob',
        sessionToken: bobConn.auth.sessionToken,
        subscription: {
          endpoint: 'https://push.example/bob-phone',
          keys: { p256dh: 'test-p256dh', auth: 'test-auth' },
        },
      }),
    }).then((r) => r.json());
    assert.equal(subRes.ok, true);

    // Bob's browser tab closes / goes offline while keeping Web Push active
    bobClient.disconnect();
    await new Promise((r) => setTimeout(r, 40));

    // Alice invites offline push-subscribed Bob
    const inviteRes = await new Promise((resolve) => {
      aliceClient.emit('call:invite', { targetUserId: 'bob', callType: 'video' }, resolve);
    });
    assert.equal(inviteRes.ok, true);
    assert.equal(inviteRes.ringingViaPush, true);
    assert.ok(inviteRes.callId);

    await new Promise((r) => setTimeout(r, 50));
    const callPush = delivered.find(
      (d) => d.payload.kind === 'call' && d.payload.callId === inviteRes.callId
    );
    assert.ok(callPush);
    assert.equal(callPush.payload.peerId, 'alice');
    assert.equal(callPush.payload.callType, 'video');

    // Bob taps notification, opens socket, and re-authenticates -> immediately receives call:incoming
    const incomingPromise = new Promise((resolve) => {
      bobReconnected = createClient(baseUrl, { transports: ['websocket'], forceNew: true });
      bobReconnected.on('call:incoming', resolve);
      bobReconnected.on('connect', () => {
        bobReconnected.emit(
          'auth:login',
          { username: 'bob', sessionToken: bobConn.auth.sessionToken },
          () => undefined
        );
      });
    });

    const incoming = await incomingPromise;
    assert.equal(incoming.callId, inviteRes.callId);
    assert.equal(incoming.fromUser.id, 'alice');

    const acceptedPromise = new Promise((resolve) => {
      aliceClient.once('call:accepted', resolve);
    });
    const acceptAck = await new Promise((resolve) => {
      bobReconnected.emit('call:accept', { callId: inviteRes.callId }, resolve);
    });
    assert.equal(acceptAck.ok, true);
    const accepted = await acceptedPromise;
    assert.equal(accepted.callId, inviteRes.callId);

    // End call cleanly, then disconnect Bob to test background REST decline from SW
    const ended1Promise = new Promise((resolve) => aliceClient.once('call:ended', resolve));
    aliceClient.emit('call:end', { callId: inviteRes.callId, reason: 'ended' });
    await ended1Promise;

    bobReconnected.disconnect();
    await new Promise((r) => setTimeout(r, 40));

    const invite2Res = await new Promise((resolve) => {
      aliceClient.emit('call:invite', { targetUserId: 'bob', callType: 'audio' }, resolve);
    });
    assert.equal(invite2Res.ok, true);

    const declinedPromise = new Promise((resolve) => {
      aliceClient.once('call:ended', resolve);
    });
    const declineRes = await fetch(`${baseUrl}/api/call/decline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        callId: invite2Res.callId,
        userId: 'bob',
        sessionToken: bobConn.auth.sessionToken,
      }),
    }).then((r) => r.json());
    assert.equal(declineRes.ok, true);

    const declinedEvent = await declinedPromise;
    assert.equal(declinedEvent.callId, invite2Res.callId);
    assert.equal(declinedEvent.reason, 'declined');
    assert.equal(declinedEvent.endedBy, 'bob');
  } finally {
    aliceClient?.disconnect();
    bobClient?.disconnect();
    bobReconnected?.disconnect();
    await new Promise((resolve) => io.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('E2EE public key exchange, zero-plaintext persistence, push privacy masking, and encrypted call signal relay', async () => {
  const dataDir = createTempDir();
  const delivered = [];
  const { server, io, store } = createChatApp({
    dataDir,
    corsOrigin: '*',
    pushSendFn: async (sub, payload) => {
      delivered.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  let aliceClient;
  let bobClient;
  try {
    const aliceConn = await loginSocket(baseUrl, {
      username: 'alice',
      displayName: 'Alice',
      password: 'password1',
    });
    const bobConn = await loginSocket(baseUrl, {
      username: 'bob',
      displayName: 'Bob',
      password: 'password2',
    });
    aliceClient = aliceConn.client;
    bobClient = bobConn.client;

    const fakePub = {
      v: 2,
      alg: 'ECDH-P256+ECDSA-P256',
      encJwk: { kty: 'EC', crv: 'P-256', x: 'aliceX', y: 'aliceY' },
      signJwk: { kty: 'EC', crv: 'P-256', x: 'aliceSX', y: 'aliceSY' },
      fingerprint: 'AABBCCDD11223344',
    };
    const fakeBackup = {
      v: 2,
      kdf: 'PBKDF2-SHA-256',
      iterations: 310000,
      salt: 'c2FsdA==',
      iv: 'aXY=',
      ciphertext: 'Y2lwaGVydGV4dA==',
      fingerprint: 'AABBCCDD11223344',
    };

    const keyAck = await new Promise((resolve) => {
      aliceClient.emit(
        'user:set-e2ee-keys',
        { publicKey: fakePub, encryptedBackup: fakeBackup },
        resolve
      );
    });
    assert.equal(keyAck.ok, true);
    assert.equal(keyAck.user.e2eePublicKey.fingerprint, 'AABBCCDD11223344');
    assert.equal(keyAck.user.hasE2eeBackup, true);

    // Owner can retrieve encrypted backup with valid sessionToken; other user is rejected
    const unauthorizedRes = await fetch(`${baseUrl}/api/e2ee/backup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'alice', sessionToken: bobConn.auth.sessionToken }),
    });
    assert.equal(unauthorizedRes.status, 401);

    const ownerBackupRes = await fetch(`${baseUrl}/api/e2ee/backup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'alice', sessionToken: aliceConn.auth.sessionToken }),
    }).then((r) => r.json());
    assert.equal(ownerBackupRes.ok, true);
    assert.equal(ownerBackupRes.backup.ciphertext, fakeBackup.ciphertext);

    // Subscribe Bob for Web Push & mark hidden so push triggers without leaking plaintext
    await fetch(`${baseUrl}/api/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: 'bob',
        sessionToken: bobConn.auth.sessionToken,
        subscription: {
          endpoint: 'https://push.example/bob-e2ee',
          keys: { p256dh: 'p256', auth: 'auth' },
        },
      }),
    });
    bobClient.emit('user:visibility', { visible: false });
    await new Promise((r) => setTimeout(r, 30));

    // Send E2EE envelope (server receives zero plaintext)
    const msgAck = await new Promise((resolve) => {
      aliceClient.emit(
        'message:send',
        {
          recipientId: 'bob',
          type: 'text',
          encryptedPayload: {
            v: 2,
            alg: 'ECDH-P256+HKDF-SHA256+AES-256-GCM+ECDSA-P256',
            epk: { kty: 'EC', crv: 'P-256', x: 'epkX', y: 'epkY' },
            iv: 'MTIzNDU2Nzg5MDEy',
            ciphertext: 'b3BhcXVlLWNpcGhlcnRleHQ=',
            wrappedKeys: { alice: { iv: 'aQ==', ct: 'Yw==' }, bob: { iv: 'aQ==', ct: 'Yw==' } },
            senderFingerprint: 'AABBCCDD11223344',
            sig: 'c2ln',
          },
        },
        resolve
      );
    });
    assert.equal(msgAck.ok, true);
    assert.equal(msgAck.message.text, '');
    assert.equal(msgAck.message.attachment, null);
    assert.equal(msgAck.message.encrypted.ciphertext, 'b3BhcXVlLWNpcGhlcnRleHQ=');

    await new Promise((r) => setTimeout(r, 60));
    const pushItem = delivered.find((d) => d.payload.kind === 'message');
    assert.ok(pushItem);
    assert.equal(pushItem.payload.body, '🔒 New encrypted message');

    // Stored messages on disk contain zero plaintext
    const storedMsgs = store.getMessages('alice', 'bob');
    assert.equal(storedMsgs.length, 1);
    assert.equal(storedMsgs[0].text, '');
    assert.ok(storedMsgs[0].encrypted.sig);

    // Encrypted call signal passthrough
    const callInvite = await new Promise((resolve) => {
      aliceClient.emit('call:invite', { targetUserId: 'bob', callType: 'video' }, resolve);
    });
    assert.equal(callInvite.ok, true);

    const encryptedOfferPromise = new Promise((resolve) => bobClient.once('call:offer', resolve));
    aliceClient.emit('call:offer', {
      callId: callInvite.callId,
      encryptedSignal: {
        v: 2,
        alg: 'ECDH-P256+HKDF-SHA256+AES-256-GCM+ECDSA-P256',
        epk: { kty: 'EC' },
        iv: 'aXY=',
        ciphertext: 'c2RwLWNpcGhlcnRleHQ=',
        wrappedKeys: {},
      },
    });
    const relayedOffer = await encryptedOfferPromise;
    assert.equal(relayedOffer.encryptedSignal.ciphertext, 'c2RwLWNpcGhlcnRleHQ=');
    assert.equal(relayedOffer.sdp, undefined);
  } finally {
    aliceClient?.disconnect();
    bobClient?.disconnect();
    await new Promise((resolve) => io.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Message cursor pagination (latest first, load older on scroll) and user list pagination', async () => {
  const dataDir = createTempDir();
  const { server, io } = createChatApp({ dataDir, corsOrigin: '*' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  let aliceClient;
  try {
    // Create 18 extra users so total contacts exceed the initial 15-contact page
    for (let i = 1; i <= 18; i += 1) {
      const idx = String(i).padStart(2, '0');
      await fetch(`${baseUrl}/api/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: `user_${idx}`,
          displayName: `User ${idx}`,
          password: 'password1',
        }),
      });
    }

    const aliceConn = await loginSocket(baseUrl, {
      username: 'alice',
      displayName: 'Alice',
      password: 'password1',
    });
    aliceClient = aliceConn.client;

    // Initial auth:login returns first 15 contacts with hasMore = true
    assert.equal(aliceConn.auth.contacts.length, 15);
    assert.equal(aliceConn.auth.contactsHasMore, true);
    assert.ok(aliceConn.auth.contactsTotal >= 20);

    const authHeaders = { Authorization: `Bearer ${aliceConn.auth.sessionToken}` };

    // Fetch next contact page via offset (authenticated)
    const page2Users = await fetch(
      `${baseUrl}/api/users?currentUserId=alice&offset=15&limit=15`,
      { headers: authHeaders }
    ).then((r) => r.json());
    assert.ok(page2Users.users.length >= 5);
    assert.equal(page2Users.hasMore, false);
    const page1Ids = new Set(aliceConn.auth.contacts.map((u) => u.id));
    for (const u of page2Users.users) {
      assert.equal(page1Ids.has(u.id), false);
    }

    // Search server-side finds user beyond page 1
    const searchRes = await fetch(
      `${baseUrl}/api/users?currentUserId=alice&offset=0&limit=10&search=user_18`,
      { headers: authHeaders }
    ).then((r) => r.json());
    assert.equal(searchRes.users.length, 1);
    assert.equal(searchRes.users[0].id, 'user_18');

    // Send 30 ordered messages and paginate backwards via beforeId
    for (let i = 1; i <= 30; i += 1) {
      await new Promise((resolve) => {
        aliceClient.emit('message:send', { recipientId: 'bob', text: `Msg ${i}` }, resolve);
      });
    }

    const latestPage = await fetch(`${baseUrl}/api/messages/alice/bob?limit=10`, {
      headers: authHeaders,
    }).then((r) => r.json());
    assert.equal(latestPage.messages.length, 10);
    assert.equal(latestPage.hasMore, true);
    assert.equal(latestPage.totalCount, 30);
    assert.equal(latestPage.messages[0].text, 'Msg 21');
    assert.equal(latestPage.messages[9].text, 'Msg 30');

    const prevPage1 = await fetch(
      `${baseUrl}/api/messages/alice/bob?limit=10&beforeId=${encodeURIComponent(latestPage.oldestId)}`,
      { headers: authHeaders }
    ).then((r) => r.json());
    assert.equal(prevPage1.messages.length, 10);
    assert.equal(prevPage1.hasMore, true);
    assert.equal(prevPage1.messages[0].text, 'Msg 11');
    assert.equal(prevPage1.messages[9].text, 'Msg 20');

    const prevPage2 = await fetch(
      `${baseUrl}/api/messages/alice/bob?limit=10&beforeId=${encodeURIComponent(prevPage1.oldestId)}`,
      { headers: authHeaders }
    ).then((r) => r.json());
    assert.equal(prevPage2.messages.length, 10);
    assert.equal(prevPage2.hasMore, false);
    assert.equal(prevPage2.messages[0].text, 'Msg 1');
    assert.equal(prevPage2.messages[9].text, 'Msg 10');
  } finally {
    aliceClient?.disconnect();
    await new Promise((resolve) => io.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('J.A.R.V.I.S. AI identity, @jarvis inline trigger, REST ask endpoint, and Gemini LLM integration', async () => {
  const dataDir = createTempDir();
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-gemini-key';

  const llmRequests = [];
  const { server, io } = createChatApp({
    dataDir,
    corsOrigin: '*',
    botDelayMs: 25,
    llmFetch: async (url, init) => {
      llmRequests.push({ url: String(url), body: JSON.parse(init.body) });
      return {
        ok: true,
        async json() {
          return {
            candidates: [
              {
                content: {
                  parts: [{ text: 'Systems online, Alice. Quantum bits use superposition cleanly.' }],
                },
              },
            ],
          };
        },
      };
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  let aliceClient;
  let bobClient;
  try {
    const statusRes = await fetch(`${baseUrl}/api/jarvis/status`).then((r) => r.json());
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.name, 'J.A.R.V.I.S.');
    assert.equal(statusRes.handle, '@jarvis');
    assert.equal(statusRes.llmConfigured, true);
    assert.equal(statusRes.provider, 'gemini');

    const aliceConn = await loginSocket(baseUrl, {
      username: 'alice',
      displayName: 'Alice',
      password: 'password1',
    });
    const bobConn = await loginSocket(baseUrl, {
      username: 'bob',
      displayName: 'Bob',
      password: 'password2',
    });
    aliceClient = aliceConn.client;
    bobClient = bobConn.client;

    const jarvisContact = aliceConn.auth.contacts.find((c) => c.isBot);
    assert.ok(jarvisContact);
    assert.equal(jarvisContact.displayName, 'J.A.R.V.I.S.');
    assert.equal(jarvisContact.username, 'jarvis');

    // Direct open-ended prompt routes through Gemini LLM and replies as J.A.R.V.I.S.
    const directReplyPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('J.A.R.V.I.S. direct timeout')), 3000);
      const handler = (msg) => {
        if (msg.isBotReply && msg.conversationId.includes('whatsbot')) {
          clearTimeout(timer);
          aliceClient.off('message:new', handler);
          resolve(msg);
        }
      };
      aliceClient.on('message:new', handler);
    });
    aliceClient.emit('message:send', {
      recipientId: BOT_USER_ID,
      text: 'Explain qubits in one sentence',
    });
    const directReply = await directReplyPromise;
    assert.equal(directReply.senderName, 'J.A.R.V.I.S.');
    assert.match(directReply.text, /superposition cleanly/);
    assert.equal(llmRequests.length, 1);
    assert.match(llmRequests[0].url, /generativelanguage\.googleapis\.com/);

    // Inline @jarvis command inside P2P chat delivers tool reply to both peers
    const bobInlinePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Inline @jarvis timeout')), 3000);
      const handler = (msg) => {
        if (msg.isBotReply && msg.conversationId === 'alice:bob') {
          clearTimeout(timer);
          bobClient.off('message:new', handler);
          resolve(msg);
        }
      };
      bobClient.on('message:new', handler);
    });
    aliceClient.emit('message:send', { recipientId: 'bob', text: '@jarvis 15 * 4' });
    const inlineReply = await bobInlinePromise;
    assert.equal(inlineReply.senderName, 'J.A.R.V.I.S.');
    assert.match(inlineReply.text, /60/);

    // REST /api/jarvis/ask endpoint responds synchronously
    const askRes = await fetch(`${baseUrl}/api/jarvis/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'alice', prompt: 'calc 9 + 1' }),
    }).then((r) => r.json());
    assert.equal(askRes.ok, true);
    assert.match(askRes.reply, /10/);
  } finally {
    if (prevGeminiKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = prevGeminiKey;
    }
    aliceClient?.disconnect();
    bobClient?.disconnect();
    await new Promise((resolve) => io.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Strict API session enforcement, E2EE plaintext blocking, TURN HMAC ICE config, and auth rate limiting', async () => {
  const dataDir = createTempDir();
  const { server, io } = createChatApp({
    dataDir,
    corsOrigin: '*',
    authRateLimitMax: 3,
    turnConfig: {
      urls: 'turn:relay.example.com:3478?transport=udp',
      secret: 'turn-shared-secret-key',
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  let aliceClient;
  let bobClient;
  try {
    const aliceConn = await loginSocket(baseUrl, {
      username: 'alice',
      displayName: 'Alice',
      password: 'password1',
    });
    const bobConn = await loginSocket(baseUrl, {
      username: 'bob',
      displayName: 'Bob',
      password: 'password2',
    });
    aliceClient = aliceConn.client;
    bobClient = bobConn.client;

    // 1. Unauthenticated private REST calls return 401; wrong user returns 403
    const unauthMsg = await fetch(`${baseUrl}/api/messages/alice/bob`);
    assert.equal(unauthMsg.status, 401);

    const wrongUserMsg = await fetch(`${baseUrl}/api/messages/alice/bob`, {
      headers: { Authorization: `Bearer ${bobConn.auth.sessionToken}` },
    });
    assert.equal(wrongUserMsg.status, 403);

    const unauthDelete = await fetch(`${baseUrl}/api/messages/alice/bob`, { method: 'DELETE' });
    assert.equal(unauthDelete.status, 401);

    const unauthContacts = await fetch(`${baseUrl}/api/users?currentUserId=alice`);
    assert.equal(unauthContacts.status, 401);

    // 2. Authenticated TURN HMAC config endpoint generates temporary credentials
    const iceUnauth = await fetch(`${baseUrl}/api/call/ice-config`);
    assert.equal(iceUnauth.status, 401);

    const iceRes = await fetch(`${baseUrl}/api/call/ice-config`, {
      headers: { Authorization: `Bearer ${aliceConn.auth.sessionToken}` },
    }).then((r) => r.json());
    assert.equal(iceRes.ok, true);
    assert.equal(iceRes.hasTurnRelay, true);
    const turnEntry = iceRes.iceServers.find((s) => JSON.stringify(s.urls).includes('turn:'));
    assert.ok(turnEntry);
    assert.match(turnEntry.username, /^\d+:alice$/);
    assert.ok(turnEntry.credential);

    // 3. Once both peers publish E2EE public keys + signedPreKey, plaintext P2P send is rejected
    const mkPub = (fp) => ({
      v: 3,
      alg: 'X3DH+ECDH-P256+ECDSA-P256',
      encJwk: { kty: 'EC', crv: 'P-256', x: `x-${fp}`, y: `y-${fp}` },
      signJwk: { kty: 'EC', crv: 'P-256', x: `sx-${fp}`, y: `sy-${fp}` },
      fingerprint: fp,
      signedPreKey: {
        keyId: `spk-${fp}`,
        encJwk: { kty: 'EC', crv: 'P-256', x: `px-${fp}`, y: `py-${fp}` },
        sig: 'sig',
      },
    });
    await new Promise((r) => aliceClient.emit('user:set-e2ee-keys', { publicKey: mkPub('ALICEFP') }, r));
    await new Promise((r) => bobClient.emit('user:set-e2ee-keys', { publicKey: mkPub('BOBFP') }, r));

    const plainBlocked = await new Promise((resolve) => {
      aliceClient.emit('message:send', { recipientId: 'bob', text: 'unencrypted attempt' }, resolve);
    });
    assert.equal(plainBlocked.ok, false);
    assert.match(plainBlocked.error, /Plaintext messages are blocked/i);

    // v3 Ratchet envelope succeeds cleanly
    const v3Ok = await new Promise((resolve) => {
      aliceClient.emit(
        'message:send',
        {
          recipientId: 'bob',
          type: 'text',
          encryptedPayload: {
            v: 3,
            alg: 'X3DH+DH-Ratchet+HKDF-SHA256+AES-256-GCM+ECDSA-P256',
            dhPub: { kty: 'EC', crv: 'P-256', x: 'dhX', y: 'dhY' },
            ekPub: { kty: 'EC', crv: 'P-256', x: 'ekX', y: 'ekY' },
            spkId: 'spk-BOBFP',
            n: 0,
            pn: 0,
            iv: 'aXY=',
            ciphertext: 'Y2lwaGVydGV4dA==',
            senderFingerprint: 'ALICEFP',
            sig: 'c2ln',
          },
        },
        resolve
      );
    });
    assert.equal(v3Ok.ok, true);
    assert.equal(v3Ok.message.encrypted.v, 3);

    // 4. Rate limit kicks in after authRateLimitMax (3) calls to /api/auth/join
    for (let i = 0; i < 3; i += 1) {
      await fetch(`${baseUrl}/api/auth/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: 'wrong' }),
      });
    }
    const rateLimited = await fetch(`${baseUrl}/api/auth/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'wrong' }),
    });
    assert.equal(rateLimited.status, 429);
  } finally {
    aliceClient?.disconnect();
    bobClient?.disconnect();
    await new Promise((resolve) => io.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Parallel multi-socket keeps call and messaging alive when primary socket disconnects', async () => {
  const dataDir = createTempDir();
  const { server, io, store } = createChatApp({ dataDir, corsOrigin: '*', botDelayMs: 20 });

  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;

  let alicePrimary;
  let aliceStandby;
  let bobClient;

  try {
    const primaryConn = await loginSocket(url, {
      username: 'alice',
      displayName: 'Alice',
      password: 'alice-secret',
      clientInstanceId: 'tab-alice-1',
    });
    alicePrimary = primaryConn.client;
    assert.ok(Array.isArray(primaryConn.auth.contacts));

    const standbyConn = await loginSocket(url, {
      username: 'alice',
      sessionToken: primaryConn.auth.sessionToken,
      clientInstanceId: 'tab-alice-1',
      standby: true,
    });
    aliceStandby = standbyConn.client;
    assert.equal(standbyConn.auth.contacts, undefined);
    assert.equal(standbyConn.auth.e2eeKeyBackup, undefined);
    assert.equal(store.isUserOnline('alice'), true);

    const bobConn = await loginSocket(url, {
      username: 'bob',
      displayName: 'Bob',
      password: 'bob-secret',
    });
    bobClient = bobConn.client;

    // Bob calls Alice -> both parallel sockets get call:incoming; primary accepts -> standby gets same-tab sync-close
    const primaryIncomingPromise = waitForEvent(alicePrimary, 'call:incoming');
    const standbyIncomingPromise = waitForEvent(aliceStandby, 'call:incoming');
    const inviteRes = await new Promise((resolve) => {
      bobClient.emit('call:invite', { targetUserId: 'alice', callType: 'audio' }, resolve);
    });
    assert.equal(inviteRes.ok, true);
    await primaryIncomingPromise;
    await standbyIncomingPromise;

    const syncClosePromise = waitForEvent(aliceStandby, 'call:sync-close');
    const acceptRes = await new Promise((resolve) => {
      alicePrimary.emit('call:accept', { callId: inviteRes.callId }, resolve);
    });
    assert.equal(acceptRes.ok, true);
    const syncClose = await syncClosePromise;
    assert.equal(syncClose.callId, inviteRes.callId);
    assert.equal(syncClose.byClientInstanceId, 'tab-alice-1');

    // Watch Bob for unexpected call:ended while dropping Alice's primary socket
    let callEndedUnexpectedly = false;
    bobClient.once('call:ended', () => {
      callEndedUnexpectedly = true;
    });

    alicePrimary.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(store.isUserOnline('alice'), true);
    assert.equal(callEndedUnexpectedly, false);

    // Messaging continues seamlessly over Alice's parallel standby socket
    const standbyMsgPromise = waitForEvent(aliceStandby, 'message:new');
    const bobSendAck = await new Promise((resolve) => {
      bobClient.emit('message:send', { recipientId: 'alice', text: 'Failover intact' }, resolve);
    });
    assert.equal(bobSendAck.ok, true);
    const standbyMsg = await standbyMsgPromise;
    assert.equal(standbyMsg.text, 'Failover intact');

    // Only when the last parallel socket disconnects should the active call end as disconnected
    const finalCallEndedPromise = waitForEvent(bobClient, 'call:ended');
    aliceStandby.disconnect();
    const finalEnded = await finalCallEndedPromise;
    assert.equal(finalEnded.callId, inviteRes.callId);
    assert.equal(finalEnded.reason, 'disconnected');
  } finally {
    alicePrimary?.disconnect();
    aliceStandby?.disconnect();
    bobClient?.disconnect();
    await new Promise((resolve) => io.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('All file formats (PDF, ZIP/binary, video) can be sent, received, and size-enforced', async () => {
  const dataDir = createTempDir();
  const { server, io } = createChatApp({ dataDir, corsOrigin: '*', botDelayMs: 20 });

  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;

  let aliceClient;
  let bobClient;

  try {
    aliceClient = (await loginSocket(url, { username: 'alice', displayName: 'Alice', password: 'alice-pass' })).client;
    bobClient = (await loginSocket(url, { username: 'bob', displayName: 'Bob', password: 'bob-pass' })).client;

    // 1. PDF document
    const bobPdfPromise = waitForEvent(bobClient, 'message:new');
    const pdfB64 = Buffer.from('%PDF-1.4 sample').toString('base64');
    const pdfAck = await new Promise((resolve) => {
      aliceClient.emit(
        'message:send',
        {
          recipientId: 'bob',
          attachment: {
            name: 'invoice.pdf',
            mimeType: 'application/pdf',
            dataUrl: `data:application/pdf;base64,${pdfB64}`,
            sizeBytes: 15,
          },
        },
        resolve
      );
    });
    assert.equal(pdfAck.ok, true);
    const bobPdfMsg = await bobPdfPromise;
    assert.equal(bobPdfMsg.type, 'file');
    assert.equal(bobPdfMsg.attachment.kind, 'file');
    assert.equal(bobPdfMsg.attachment.name, 'invoice.pdf');
    assert.equal(bobPdfMsg.attachment.mimeType, 'application/pdf');
    assert.equal(bobPdfMsg.attachment.sizeBytes, 15);

    // 2. Binary/empty-MIME fallback (e.g. .apk / .zip / unknown binary normalized cleanly)
    const bobBinPromise = waitForEvent(bobClient, 'message:new');
    const binB64 = Buffer.from('PK\x03\x04zipdata').toString('base64');
    const binAck = await new Promise((resolve) => {
      aliceClient.emit(
        'message:send',
        {
          recipientId: 'bob',
          attachment: {
            name: 'archive.zip',
            mimeType: '',
            dataUrl: `data:;base64,${binB64}`,
          },
        },
        resolve
      );
    });
    assert.equal(binAck.ok, true);
    const bobBinMsg = await bobBinPromise;
    assert.equal(bobBinMsg.type, 'file');
    assert.equal(bobBinMsg.attachment.mimeType, 'application/octet-stream');

    // 3. Video attachment
    const bobVidPromise = waitForEvent(bobClient, 'message:new');
    const vidAck = await new Promise((resolve) => {
      aliceClient.emit(
        'message:send',
        {
          recipientId: 'bob',
          attachment: {
            name: 'demo.mp4',
            mimeType: 'video/mp4',
            dataUrl: `data:video/mp4;base64,${Buffer.from('mp4bytes').toString('base64')}`,
          },
        },
        resolve
      );
    });
    assert.equal(vidAck.ok, true);
    const bobVidMsg = await bobVidPromise;
    assert.equal(bobVidMsg.type, 'video');
    assert.equal(bobVidMsg.attachment.kind, 'video');

    // 4. Reject attachments exceeding the encoded cap
    const huge = 'A'.repeat(6 * 1024 * 1024 + 50);
    const hugeAck = await new Promise((resolve) => {
      aliceClient.emit(
        'message:send',
        {
          recipientId: 'bob',
          attachment: {
            name: 'huge.bin',
            dataUrl: `data:application/octet-stream;base64,${huge}`,
          },
        },
        resolve
      );
    });
    assert.equal(hugeAck.ok, false);
  } finally {
    aliceClient?.disconnect();
    bobClient?.disconnect();
    await new Promise((resolve) => io.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Live call translation API enforces auth, translates text, and relays call:translate-pref & call:caption', async () => {
  const dataDir = createTempDir();
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = '';
  const mockTranslateFetch = async (targetUrl) => {
    const urlStr = String(targetUrl);
    if (urlStr.includes('generativelanguage.googleapis.com')) {
      return {
        ok: true,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: '{"originalText":"How are you","translatedText":"நீங்கள் எப்படி இருக்கிறீர்கள்"}',
                  },
                ],
              },
            },
          ],
        }),
      };
    }
    if (urlStr.includes('translate_tts')) {
      return {
        ok: true,
        arrayBuffer: async () => Uint8Array.from([0x49, 0x44, 0x33, 0x03]).buffer,
      };
    }
    assert.match(urlStr, /translate\.googleapis\.com/);
    return {
      ok: true,
      json: async () => [[['வணக்கம் நண்பரே', 'Hello friend', null, null, 10]], null, 'en'],
    };
  };
  const { server, io } = createChatApp({
    dataDir,
    corsOrigin: '*',
    botDelayMs: 20,
    translateFetch: mockTranslateFetch,
  });

  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  let aliceClient;
  let bobClient;

  try {
    const aliceConn = await loginSocket(baseUrl, {
      username: 'alice',
      displayName: 'Alice',
      password: 'alice-secret',
    });
    aliceClient = aliceConn.client;
    const bobConn = await loginSocket(baseUrl, {
      username: 'bob',
      displayName: 'Bob',
      password: 'bob-secret',
    });
    bobClient = bobConn.client;

    const unauth = await fetch(`${baseUrl}/api/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Hello', sourceLang: 'en-US', targetLang: 'ta-IN' }),
    });
    assert.equal(unauth.status, 401);

    const trRes = await fetch(`${baseUrl}/api/translate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${aliceConn.auth.sessionToken}`,
      },
      body: JSON.stringify({ text: 'Hello friend', sourceLang: 'en-US', targetLang: 'ta-IN' }),
    }).then((r) => r.json());

    assert.equal(trRes.ok, true);
    assert.equal(trRes.translatedText, 'வணக்கம் நண்பரே');
    assert.equal(trRes.sourceLang, 'en');
    assert.equal(trRes.targetLang, 'ta');

    // Audio clip speech-translation endpoint when Gemini key is configured
    process.env.GEMINI_API_KEY = 'mock-gemini-key';
    const audioTrRes = await fetch(`${baseUrl}/api/translate-audio`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${aliceConn.auth.sessionToken}`,
      },
      body: JSON.stringify({
        audioBase64: Buffer.from('fake-webm-audio').toString('base64'),
        mimeType: 'audio/webm',
        sourceLang: 'en-US',
        targetLang: 'ta-IN',
      }),
    }).then((r) => r.json());
    assert.equal(audioTrRes.ok, true);
    assert.equal(audioTrRes.originalText, 'How are you');
    assert.equal(audioTrRes.translatedText, 'நீங்கள் எப்படி இருக்கிறீர்கள்');
    assert.equal(audioTrRes.provider, 'gemini-audio');
    process.env.GEMINI_API_KEY = '';

    // MP3 TTS endpoint requires auth and returns base64 audio/mpeg dataUrl for any language
    const unauthTts = await fetch(`${baseUrl}/api/tts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'வணக்கம்', lang: 'ta-IN' }),
    });
    assert.equal(unauthTts.status, 401);

    const ttsRes = await fetch(`${baseUrl}/api/tts`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${aliceConn.auth.sessionToken}`,
      },
      body: JSON.stringify({ text: 'வணக்கம்', lang: 'ta-IN' }),
    }).then((r) => r.json());
    assert.equal(ttsRes.ok, true);
    assert.equal(ttsRes.mimeType, 'audio/mpeg');
    assert.equal(ttsRes.lang, 'ta');
    assert.match(ttsRes.audioDataUrl, /^data:audio\/mpeg;base64,/);

    // Start an audio call and verify bidirectional call:translate-pref & call:caption relay
    const bobIncoming = waitForEvent(bobClient, 'call:incoming');
    const inviteRes = await new Promise((resolve) => {
      aliceClient.emit('call:invite', { targetUserId: 'bob', callType: 'audio' }, resolve);
    });
    assert.equal(inviteRes.ok, true);
    await bobIncoming;
    await new Promise((resolve) => {
      bobClient.emit('call:accept', { callId: inviteRes.callId }, resolve);
    });

    const bobPrefPromise = waitForEvent(bobClient, 'call:translate-pref');
    aliceClient.emit('call:translate-pref', {
      callId: inviteRes.callId,
      prefId: 'p1',
      enabled: true,
      spokenLang: 'en-US',
      targetLang: 'ta-IN',
      mutualSync: true,
    });
    const bobPref = await bobPrefPromise;
    assert.equal(bobPref.enabled, true);
    assert.equal(bobPref.spokenLang, 'en-US');
    assert.equal(bobPref.targetLang, 'ta-IN');

    const aliceCapPromise = waitForEvent(aliceClient, 'call:caption');
    bobClient.emit('call:caption', {
      callId: inviteRes.callId,
      captionId: 'c1',
      speakerName: 'Bob',
      originalText: 'நான் நலமாக இருக்கிறேன்',
      translatedText: 'I am doing fine',
      sourceLang: 'ta-IN',
      targetLang: 'en-US',
    });
    const aliceCap = await aliceCapPromise;
    assert.equal(aliceCap.translatedText, 'I am doing fine');
    assert.equal(aliceCap.captionId, 'c1');
  } finally {
    if (prevGeminiKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = prevGeminiKey;
    }
    aliceClient?.disconnect();
    bobClient?.disconnect();
    await new Promise((resolve) => io.close(resolve));
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
