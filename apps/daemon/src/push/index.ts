import webpush from "web-push";
import { getSecret, setSecret } from "../secrets";
import {
  getSetting,
  setSetting,
  listPushSubscriptions,
  removePushSubscription,
} from "../db/repo";
import { warn, log } from "../util/log";

// VAPID subject must be a mailto: or https URL (iOS requirement).
const VAPID_SUBJECT =
  process.env.JARVIS_VAPID_SUBJECT || "mailto:sektordesignalpha@gmail.com";

let publicKey = "";

export function ensureVapid() {
  let pub = getSetting<string>("vapid_public", "");
  let priv = getSecret("vapid_private");
  if (!pub || !priv) {
    const keys = webpush.generateVAPIDKeys();
    pub = keys.publicKey;
    priv = keys.privateKey;
    setSetting("vapid_public", pub);
    setSecret("vapid_private", priv);
    log("generated new VAPID keypair");
  }
  publicKey = pub;
  webpush.setVapidDetails(VAPID_SUBJECT, pub, priv);
}

export function getVapidPublicKey(): string {
  return publicKey;
}

export interface PushPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
  /** Keep the notification on screen until the user acts on it (incoming calls). */
  requireInteraction?: boolean;
  /** Sound hint for the service worker ("default" | "ring"); platforms may ignore it. */
  sound?: string;
}

export async function sendPushToAll(payload: PushPayload) {
  const subs = listPushSubscriptions();
  if (!subs.length) return;
  const data = JSON.stringify(payload);
  await Promise.all(
    subs.map(async (s) => {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          data,
        );
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) removePushSubscription(s.endpoint);
        else warn("push failed", code, (e as Error).message);
      }
    }),
  );
}
