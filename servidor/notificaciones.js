// Notificaciones al celular desde la app de pedidos (Web Push estándar: RFC 8030, 8291 y 8292).
// Cada aviso que sale por Telegram (Talía te pasa un chat, pagos, carritos, llamadas…) llega también como notificación
// a los celulares o computadores donde activaste las notificaciones en la app de pedidos.
//
// - Las claves VAPID (para firmar los envíos) se crean solas la primera vez y se guardan en KV (push:vapid).
// - Los dispositivos suscritos se guardan en KV (push:subs), máximo 10. Si un dispositivo ya no existe (404/410), se borra.
// - El contenido viaja cifrado (aes128gcm): el servicio de notificaciones (Google, Apple, Mozilla) no lo puede leer.

const KV_VAPID = "push:vapid", KV_SUBS = "push:subs", MAX_SUBS = 10;
const CONTACTO = "mailto:ingenieroespuelistico@gmail.com";
// Servicios de notificaciones de los navegadores (Chrome/Android, Firefox, Safari/iPhone, Edge)
const SERVICIOS = /^https:\/\/([a-z0-9-]+\.)*(fcm\.googleapis\.com|push\.services\.mozilla\.com|push\.apple\.com|notify\.windows\.com)(\/|$)/i;

const te = new TextEncoder();
export const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const deB64u = (s) => Uint8Array.from(atob(String(s).replace(/-/g, "+").replace(/_/g, "/") + "===".slice((String(s).length + 3) % 4)), (c) => c.charCodeAt(0));
const unir = (...partes) => { const n = partes.reduce((s, p) => s + p.length, 0), r = new Uint8Array(n); let i = 0; for (const p of partes) { r.set(p, i); i += p.length; } return r; };
// KV: se lee como texto y se convierte aquí (igual en Cloudflare y en las pruebas)
const leerJSON = async (env, k) => { try { const t = await env.PEDIDOS.get(k); return t ? JSON.parse(t) : null; } catch (e) { return null; } };
const hmac = async (clave, datos) => new Uint8Array(await crypto.subtle.sign("HMAC", await crypto.subtle.importKey("raw", clave, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), datos));

// ---- Claves VAPID (se crean una vez) ----
export async function clavesVapid(env) {
  let g = await leerJSON(env, KV_VAPID);
  if (!g || !g.privada || !g.publica) {
    const par = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    g = { privada: await crypto.subtle.exportKey("jwk", par.privateKey), publica: b64u(await crypto.subtle.exportKey("raw", par.publicKey)), creada: new Date().toISOString() };
    await env.PEDIDOS.put(KV_VAPID, JSON.stringify(g));
  }
  const firma = await crypto.subtle.importKey("jwk", g.privada, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  return { firma, publica: g.publica };
}

// JWT firmado (ES256) que autoriza el envío ante el servicio de notificaciones
async function encabezadoVapid(env, endpoint) {
  const { firma, publica } = await clavesVapid(env);
  const json = (o) => b64u(te.encode(JSON.stringify(o)));
  const base = `${json({ typ: "JWT", alg: "ES256" })}.${json({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: CONTACTO })}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, firma, te.encode(base));
  return `vapid t=${base}.${b64u(sig)}, k=${publica}`;
}

// ---- Cifrado del contenido (RFC 8291, aes128gcm) ----
export async function cifrar(sub, texto) {
  const uaPublica = deB64u(sub.keys.p256dh), secreto = deB64u(sub.keys.auth);
  const efimera = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPublica = new Uint8Array(await crypto.subtle.exportKey("raw", efimera.publicKey));
  const ua = await crypto.subtle.importKey("raw", uaPublica, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const compartido = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: ua }, efimera.privateKey, 256));
  // IKM = HKDF(auth, ecdh, "WebPush: info\0" || ua_public || as_public)
  const prkClave = await hmac(secreto, compartido);
  const ikm = await hmac(prkClave, unir(te.encode("WebPush: info\0"), uaPublica, asPublica, new Uint8Array([1])));
  const sal = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(sal, ikm);
  const cek = (await hmac(prk, unir(te.encode("Content-Encoding: aes128gcm\0"), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, unir(te.encode("Content-Encoding: nonce\0"), new Uint8Array([1])))).slice(0, 12);
  const clave = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const cifrado = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, clave, unir(te.encode(texto), new Uint8Array([2]))));
  // Encabezado: sal (16) | tamaño de registro (4) | largo de la clave (1) | clave pública efímera (65)
  return unir(sal, new Uint8Array([0, 0, 16, 0]), new Uint8Array([asPublica.length]), asPublica, cifrado);
}

// ---- Dispositivos ----
const leerSubs = async (env) => { const l = await leerJSON(env, KV_SUBS); return Array.isArray(l) ? l : []; };
export function subValida(s) {
  return Boolean(s && typeof s.endpoint === "string" && SERVICIOS.test(s.endpoint) && s.endpoint.length < 1000
    && s.keys && /^[A-Za-z0-9_-]{80,100}$/.test(s.keys.p256dh || "") && /^[A-Za-z0-9_-]{16,30}$/.test(s.keys.auth || ""));
}
export async function suscribir(env, s, dispositivo = "") {
  if (!subValida(s)) return { ok: false, error: "Suscripción inválida" };
  const lista = (await leerSubs(env)).filter((x) => x.endpoint !== s.endpoint);
  lista.push({ endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth }, d: String(dispositivo || "").slice(0, 60), t: new Date().toISOString() });
  await env.PEDIDOS.put(KV_SUBS, JSON.stringify(lista.slice(-MAX_SUBS)));
  return { ok: true, dispositivos: Math.min(lista.length, MAX_SUBS) };
}
export async function quitar(env, endpoint) {
  const lista = await leerSubs(env), nueva = lista.filter((x) => x.endpoint !== endpoint);
  if (nueva.length !== lista.length) await env.PEDIDOS.put(KV_SUBS, JSON.stringify(nueva));
  return { ok: true, dispositivos: nueva.length };
}
export async function estadoPush(env, endpoint) {
  const lista = await leerSubs(env);
  return { dispositivos: lista.length, esteActivo: Boolean(endpoint && lista.some((x) => x.endpoint === endpoint)) };
}

// Envía una notificación a todos los dispositivos. { titulo, cuerpo, url, silencioso, etiqueta } → cuántos la recibieron.
export async function notificar(env, { titulo, cuerpo = "", url = "/admin/", silencioso = false, etiqueta = "" }) {
  if (!env.PEDIDOS) return 0;
  const lista = await leerSubs(env);
  if (!lista.length) return 0;
  const datos = JSON.stringify({ titulo: String(titulo || "Ingeniero Espuelístico").slice(0, 80), cuerpo: String(cuerpo).slice(0, 300), url: String(url).startsWith("/admin/") ? url : "/admin/", silencioso: Boolean(silencioso), etiqueta: String(etiqueta).slice(0, 60) });
  let enviados = 0;
  const vencidos = [];
  await Promise.all(lista.map(async (s) => {
    try {
      const r = await fetch(s.endpoint, {
        method: "POST",
        headers: { Authorization: await encabezadoVapid(env, s.endpoint), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: "86400", Urgency: silencioso ? "normal" : "high" },
        body: await cifrar(s, datos), signal: AbortSignal.timeout(6000),
      });
      if (r.status === 404 || r.status === 410) vencidos.push(s.endpoint);
      else if (r.ok) enviados++;
      else console.error("Push", r.status, (await r.text().catch(() => "")).slice(0, 200));
    } catch (e) { console.error("Push", e && e.message); }
  }));
  if (vencidos.length) await env.PEDIDOS.put(KV_SUBS, JSON.stringify(lista.filter((x) => !vencidos.includes(x.endpoint))));
  return enviados;
}

// Convierte un aviso de Telegram (HTML) en notificación: primera línea = título, el resto = texto,
// y abre el enlace de la app de pedidos que traiga el aviso (o la app, en Pendientes).
export function desdeTelegram(html) {
  const enlace = (String(html).match(/href="https?:\/\/[^"/]+(\/admin\/[^"]*)"/) || [])[1] || "/admin/";
  const texto = String(html).replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  const lineas = texto.split("\n").map((x) => x.trim()).filter(Boolean);
  return { titulo: lineas[0] || "Aviso", cuerpo: lineas.slice(1).filter((x) => !/^📲|Abrir en la app|^https?:\/\//.test(x)).join("\n"), url: enlace };
}
