// App de pedidos: recibe las notificaciones (Web Push) y abre la app en el lugar del aviso al tocarlas.
// Sin caché propia: la app siempre pide la versión más nueva al servidor.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { titulo: e.data ? e.data.text() : "" }; }
  const opciones = {
    body: d.cuerpo || "",
    icon: "/admin/icono-192.png",
    badge: "/admin/icono-192.png",
    data: { url: d.url || "/admin/" },
    silent: Boolean(d.silencioso),
  };
  if (d.etiqueta) { opciones.tag = d.etiqueta; opciones.renotify = true; }
  e.waitUntil(self.registration.showNotification(d.titulo || "Ingeniero Espuelístico", opciones));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const destino = new URL((e.notification.data && e.notification.data.url) || "/admin/", self.location.origin).href;
  e.waitUntil((async () => {
    const ventanas = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const v of ventanas) {
      if (new URL(v.url).pathname.startsWith("/admin/")) {
        await v.focus();
        v.postMessage({ tipo: "abrir", url: destino });
        return;
      }
    }
    await self.clients.openWindow(destino);
  })());
});
