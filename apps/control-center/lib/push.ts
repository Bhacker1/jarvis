"use client";
import { api } from "./api";

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const buffer = new ArrayBuffer(raw.length);
  const arr = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
  return arr;
}

export async function registerSW() {
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    try {
      await navigator.serviceWorker.register("/sw.js");
    } catch {
      /* ignore */
    }
  }
}

/** Must be called from a user gesture (iOS requirement). */
export async function enablePush(): Promise<{ ok: boolean; message: string }> {
  if (!("serviceWorker" in navigator)) return { ok: false, message: "Service workers unsupported" };
  if (!("PushManager" in window))
    return { ok: false, message: "Push unsupported — on iPhone, add to Home Screen first" };
  const reg = await navigator.serviceWorker.register("/sw.js");
  const perm = await Notification.requestPermission();
  if (perm !== "granted") return { ok: false, message: "Permission denied" };
  const { publicKey } = await api.vapid();
  if (!publicKey) return { ok: false, message: "Server has no VAPID key" };
  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(publicKey) as BufferSource,
  });
  const json = sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } };
  await api.subscribePush({
    endpoint: json.endpoint,
    keys: json.keys,
    deviceLabel: navigator.userAgent.slice(0, 80),
  });
  return { ok: true, message: "Notifications enabled" };
}
