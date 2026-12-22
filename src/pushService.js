import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const webpush = require('web-push');

/**
 * Manages VAPID keys and sends Web Push notifications to subscribed user devices.
 * Automatically removes expired/invalid push endpoints (404/410).
 * @param {ReturnType<import('./store.js').createChatStore>} store
 * @param {{ sendFn?: (sub: any, payload: string) => Promise<any> }} [options]
 */
export function createPushService(store, options = {}) {
  const envPublic = process.env.VAPID_PUBLIC_KEY;
  const envPrivate = process.env.VAPID_PRIVATE_KEY;
  const subject = process.env.VAPID_SUBJECT || 'mailto:admin@whatschat.local';

  const keys =
    envPublic && envPrivate
      ? { publicKey: envPublic, privateKey: envPrivate }
      : store.getOrCreateVapidKeys(() => webpush.generateVAPIDKeys());

  webpush.setVapidDetails(subject, keys.publicKey, keys.privateKey);
  const deliver =
    options.sendFn ||
    ((sub, body, pushOptions) => webpush.sendNotification(sub, body, pushOptions));

  function getPublicKey() {
    return keys.publicKey;
  }

  async function sendToUser(userId, payload) {
    const subs = store.getPushSubscriptions(userId);
    if (!subs || subs.length === 0) return 0;

    const encoded = JSON.stringify(payload);
    const pushOptions = {
      urgency: 'high',
      TTL: payload?.kind === 'call' ? 60 : 86400,
    };
    let sent = 0;

    await Promise.allSettled(
      subs.map(async (sub) => {
        try {
          await deliver(sub, encoded, pushOptions);
          sent += 1;
        } catch (err) {
          const status = err?.statusCode;
          if (status === 404 || status === 410) {
            store.removePushSubscription(userId, sub.endpoint);
          }
        }
      })
    );

    return sent;
  }

  return {
    getPublicKey,
    sendToUser,
  };
}
