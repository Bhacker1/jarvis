// JARVIS service worker — Web Push + notification deep-links.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: "JARVIS", body: event.data ? event.data.text() : "" };
  }
  const title = data.title || "JARVIS";
  const isCall = data.tag === "call";
  const options = {
    body: data.body || "",
    tag: data.tag,
    data: { url: data.url || "/" },
    icon: "/icon.svg",
    badge: "/icon.svg",
  };
  // Incoming calls stay on screen until acted on and re-alert even when a
  // previous "call" notification is still showing.
  if (data.requireInteraction || isCall) options.requireInteraction = true;
  if (isCall) {
    options.renotify = true;
    options.vibrate = [400, 200, 400, 200, 400];
  }
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/";
  const target = new URL(url, self.location.origin);
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (list) => {
      // Prefer a window already on the target path (e.g. the JARVIS page is
      // open and already showing the call sheet from the WS event).
      const sameOrigin = list.filter((c) => {
        try {
          return new URL(c.url).origin === target.origin;
        } catch {
          return false;
        }
      });
      const onPage = sameOrigin.find((c) => {
        try {
          return new URL(c.url).pathname === target.pathname;
        } catch {
          return false;
        }
      });
      const client = onPage || sameOrigin[0] || list[0];
      if (client) {
        try {
          if ("navigate" in client && client.url !== target.href) await client.navigate(target.href);
        } catch {
          /* uncontrolled client — focus anyway */
        }
        if ("focus" in client) return client.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow(target.href);
    }),
  );
});
