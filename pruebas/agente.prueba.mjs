// Pruebas del agente de WhatsApp, sin internet: simula Zernio, el modelo, Envia y Telegram.
// Uso: node pruebas/agente.prueba.mjs   (desde la raíz del repo, después de node servidor/generar-catalogo.mjs)
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
const worker = await import("../servidor/index.js");
const { ConversacionWA } = worker;
const { ejecutar, paisPorNumero, agendaEnOrden, saludoSegunHora, quitarSaludo, niegaProducto, mensajeLargo, NO_SE, fechaCO, numeroConIndicativo } = await import("../servidor/agente.js");

/* ---------- simulaciones ---------- */
let llamadas = [], guion = [], historial = [], nEnv = 0, enviaFalla = false, ocupadoGoogle = [];
let stc = { n: 0, tx: new Map(), crear: null, alConsultar: null, clavesMalas: false, sinConfiguracion: false };
let privadoFalla = false; // Facebook no deja mandar el mensaje privado
let tgFalla = null, tgUpdates = []; // respuesta de error de Telegram a simular // transacciones simuladas de Sistecrédito
const calendarioGoogle = new Map(); let nCal = 0; // citas simuladas: id → { start, end, summary }
const J = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "content-type": "application/json" } });
globalThis.fetch = async (url, op = {}) => {
  url = String(url && url.url ? url.url : url);
  const metodo = (op.method || "GET").toUpperCase();
  llamadas.push({ url, metodo, cuerpo: op.body ? String(op.body) : null, crudo: op.body || null, cabeceras: op.headers || {} });
  // Servicio de notificaciones del celular (Web Push): 201 = recibida; 410 = el celular ya no existe
  if (url.startsWith("https://fcm.googleapis.com/")) return new Response(null, { status: url.includes("vencido") ? 410 : 201 });
  if (url.startsWith("https://zernio.com/api/v1/inbox/conversations/") && metodo === "GET") return J({ messages: [...historial].reverse(), pagination: { hasMore: false } });
  if (url.startsWith("https://zernio.com/api/v1/inbox/conversations/") && metodo === "POST") return J({ success: true, data: { messageId: "wamid.AG" + (++nEnv), conversationId: "conv1" } });
  if (url.startsWith("https://zernio.com/api/v1/inbox/comments/") && metodo === "POST") return url.endsWith("/private-reply") && privadoFalla ? J({ error: "ventana cerrada" }, 400) : J({ success: true, data: {} });
  if (url.startsWith("https://api.anthropic.com/")) { const r = guion.shift(); if (typeof r === "function") return J(await r()); return r ? (r.estado ? J(r.cuerpo, r.estado) : J(r)) : J({ error: "sin guion" }, 500); }
  if (url.startsWith("https://api.telegram.org/")) {
    if (url.endsWith("/getMe")) return J({ ok: true, result: { username: "espuelas_avisos_bot" } });
    if (url.includes("/getUpdates")) return J({ ok: true, result: tgUpdates });
    if (tgFalla) { const f = tgFalla; if (f.unaVez) tgFalla = null; return J(f, 400); }
    return J({ ok: true, result: { message_id: 1, chat: { id: 5551234, first_name: "Alexander", type: "private" } } });
  }
  if (url === "https://api.envia.com/locate") return J({ city: "05001000", state: "AN", name: "Medellín" });
  if (url === "https://api.envia.com/ship/rate/" && enviaFalla) return J({ meta: "error", error: { message: "Token inválido" } }, 401);
  if (url === "https://api.envia.com/ship/rate/") return J({ data: [
    { service: "ground_small", totalPrice: 15200, carrierDescription: "Interrapidísimo", serviceDescription: "Mensajería a domicilio", carrier: "interRapidisimo" },
    { service: "mensajeria_do", totalPrice: 11800, carrierDescription: "Interrapidísimo", serviceDescription: "Domicilio - Oficina", carrier: "interRapidisimo" }] });
  if (url.startsWith("https://open.er-api.com/")) return J({ rates: { COP: 4000 } });
  if (url.startsWith("https://media.prueba/foto")) { const b = new Uint8Array(3000); b.set([0xff, 0xd8, 0xff, 0xe0]); return new Response(b, { headers: { "content-type": "image/jpeg" } }); }
  if (url.startsWith("https://media.prueba/")) return new Response(new Uint8Array(4000));
  if (url === "https://oauth2.googleapis.com/token") return J({ access_token: "g1", expires_in: 3600 });
  if (url === "https://www.googleapis.com/calendar/v3/freeBusy") return J({ calendars: { "cal@prueba": { busy: [...ocupadoGoogle, ...[...calendarioGoogle.values()].map((e) => ({ start: e.start, end: e.end }))] } } });
  if (url.startsWith("https://www.googleapis.com/calendar/v3/calendars/")) {
    const idEv = decodeURIComponent((url.match(/\/events\/([^/?]+)/) || [])[1] || "");
    const b = op.body ? JSON.parse(op.body) : {};
    if (metodo === "POST") { const id = "ev" + (++nCal); calendarioGoogle.set(id, { start: b.start.dateTime, end: b.end.dateTime, summary: b.summary }); return J({ id, htmlLink: "https://calendar.prueba/" + id }); }
    if (!calendarioGoogle.has(idEv)) return J({ error: { code: 404 } }, 404);
    if (metodo === "PATCH") { Object.assign(calendarioGoogle.get(idEv), { start: b.start.dateTime, end: b.end.dateTime }); return J({ id: idEv }); }
    if (metodo === "DELETE") { calendarioGoogle.delete(idEv); return new Response(null, { status: 204 }); }
  }
  // Pasarela de Sistecrédito (api.credinet.co/pay). Responde el código de error también como estado HTTP.
  const Jstc = (obj, status) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(obj), json: async () => obj });
  if (url.startsWith("https://api.credinet.co/") && stc.sinConfiguracion) return Jstc({ errorCode: 685, message: "ImpossibleToRetrieveConfiguration error code: 601", data: null }, 685);
  if (url.startsWith("https://api.credinet.co/") && stc.clavesMalas) return J({ statusCode: 401, message: "Access denied due to invalid subscription key. Make sure to provide a valid key for an active subscription." }, 401);
  if (url === "https://api.credinet.co/pay/create" && metodo === "POST") {
    if (stc.crear) return J(stc.crear.cuerpo, stc.crear.estado);
    const b = JSON.parse(op.body), id = (++stc.n).toString(16).padStart(24, "0");
    // En modo sandbox la pasarela no va a Sistecrédito: responde el estado simulado (sin página de pago)
    const est = b.sandbox && b.sandbox.isActive ? b.sandbox.status : "PendingForPaymentMethod";
    const data = { _id: id, invoice: b.invoice, storeId: op.headers.ApplicationKey, vendorId: op.headers.ApplicationToken, description: b.description,
      transactionStatus: est, currency: "COP", value: b.value, paymentMethodResponse: { transactionId: id, statusResponse: est, codeResponse: "3" } };
    stc.tx.set(id, data);
    return J({ function: "/checkout/create/transaction", errorCode: 0, message: "Petición realizada con éxito", country: "co", data });
  }
  if (url.startsWith("https://api.credinet.co/pay/GetTransactionResponse")) {
    const id = new URL(url).searchParams.get("transactionId"), t = stc.tx.get(id);
    if (!t) return Jstc({ errorCode: 708, message: "TransactionNotFound", data: null }, 708);
    if (stc.alConsultar) stc.alConsultar(t);
    else if (t.transactionStatus === "PendingForPaymentMethod") Object.assign(t, { transactionStatus: "Pending", paymentMethodResponse: { ...t.paymentMethodResponse, statusResponse: "Pending", paymentRedirectUrl: "https://pagos.sistecredito.prueba/c/" + id } });
    return J({ function: "/checkout/transaction", errorCode: 0, message: "", country: "co", data: structuredClone(t) });
  }
  if (url.startsWith("https://lento.prueba/")) throw new TypeError("Network connection lost");
  if (url.startsWith("https://zernio.com/api/v1/whatsapp/media/medjson")) return J({ url: "https://media.prueba/c.ogg" });
  if (url.startsWith("https://zernio.com/api/v1/whatsapp/media/medogg")) { const b = new Uint8Array(8000); b.set([79, 103, 103, 83]); return new Response(b, { headers: { "content-type": "application/octet-stream" } }); }
  if (url.startsWith("https://zernio.com/api/v1/whatsapp/media/")) return (op.headers || {}).Authorization === "Bearer sk_prueba"
    ? new Response(new Uint8Array(6000), { headers: { "content-type": "audio/ogg" } }) : J({ code: "missing_credentials" }, 401);
  return J({ error: "no simulado: " + url }, 404);
};
const kv = () => { const m = new Map(), meta = new Map(); return {
  get: async (k) => (m.has(k) ? m.get(k) : null), put: async (k, v, o) => { m.set(k, v); if (o && o.metadata) meta.set(k, o.metadata); },
  delete: async (k) => { m.delete(k); meta.delete(k); },
  list: async ({ prefix = "" } = {}) => ({ keys: [...m.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name, metadata: meta.get(name) })), list_complete: true }),
  _m: m }; };
// Sesión de la app de pedidos (misma firma que servidor/admin.js)
const cookieAdmin = (clave) => { const exp = Math.floor(Date.now() / 1000) + 3600; return `ie_admin=${exp}.${createHmac("sha256", `${clave}:sesion-admin`).update(String(exp)).digest("hex")}`; };
const app = async (env, ruta, cuerpo) => {
  const r = await worker.default.fetch(new Request(`https://ingenieroespuelistico.com/api/admin/${ruta}`, cuerpo === undefined
    ? { headers: { Cookie: cookieAdmin(env.ADMIN_CLAVE) } }
    : { method: "POST", headers: { Cookie: cookieAdmin(env.ADMIN_CLAVE), "content-type": "application/json" }, body: JSON.stringify(cuerpo) }), env, ctx);
  return r.json();
};
const almacen = () => { const m = new Map(); const a = { alarma: null }; return {
  get: async (k) => (m.has(k) ? structuredClone(m.get(k)) : undefined), put: async (k, v) => { m.set(k, structuredClone(v)); },
  delete: async (k) => m.delete(k), setAlarm: async (t) => { a.alarma = t; }, deleteAlarm: async () => { a.alarma = null; }, _m: m, _a: a }; };
const espacioDO = (env) => { const inst = new Map(); return {
  idFromName: (n) => n,
  get: (id) => { if (!inst.has(id)) { const st = almacen(); inst.set(id, { obj: new ConversacionWA({ storage: st }, env), st }); }
    const { obj } = inst.get(id); return { fetch: (u, op) => obj.fetch(new Request(u, op)) }; },
  _inst: inst }; };

const SECRETO = "secreto-prueba", TEL = "573001112233", CID = "conv1";
function nuevoEnv(extra = {}) {
  const env = { ZERNIO_WEBHOOK_SECRET: SECRETO, ZERNIO_API_KEY: "sk_prueba", ANTHROPIC_API_KEY: "ak_prueba", AGENTE_ACTIVO: "si",
    PAGO_NEQUI: "Nequi 300 000 0000 a nombre de Ingeniero Espuelístico", TELEGRAM_TOKEN: "t", TELEGRAM_CHAT_ID: "1", ENVIA_TOKEN: "e",
    PEDIDOS: kv(), AI: { run: async () => ({ text: "quiero 24 pares de las amarillas de 40" }) }, ...extra };
  env.CONVERSACIONES_WA = espacioDO(env);
  return env;
}
const ctx = { waitUntil: () => {} };
let nEv = 0;
const evento = (tipo, m) => ({ id: "ev" + (++nEv), event: tipo, timestamp: new Date().toISOString(),
  message: { conversationId: CID, platform: "whatsapp", sentAt: new Date().toISOString(), ...m },
  conversation: { id: CID, participantName: "Pedro Gallero" }, account: { accountId: "cuenta1" } });
async function webhook(env, ev, firma) {
  const cuerpo = JSON.stringify(ev);
  const f = firma ?? createHmac("sha256", SECRETO).update(cuerpo).digest("hex");
  return worker.default.fetch(new Request("https://ingenieroespuelistico.com/api/whatsapp", { method: "POST", body: cuerpo, headers: { "X-Zernio-Signature": f } }), env, ctx);
}
const chat = (env) => env.CONVERSACIONES_WA._inst.get(CID);
const reiniciar = () => { llamadas = []; guion = []; historial = []; nEnv = 0; enviaFalla = false; ocupadoGoogle = []; calendarioGoogle.clear(); nCal = 0; stc = { n: 0, tx: new Map(), crear: null, alConsultar: null, clavesMalas: false, sinConfiguracion: false }; tgFalla = null; };
const usoHerramienta = (id, name, input) => ({ content: [{ type: "tool_use", id, name, input }] });
const responder = (input) => usoHerramienta("tfin", "responder", { ceder: false, avisar: false, resumen: "", ...input });
const envios = () => llamadas.filter((l) => l.url.includes("zernio.com") && l.metodo === "POST").map((l) => JSON.parse(l.cuerpo));
const alModelo = () => llamadas.filter((l) => l.url.startsWith("https://api.anthropic.com/")).map((l) => JSON.parse(l.cuerpo));
const telegrams = () => llamadas.filter((l) => l.url.includes("api.telegram.org") && l.url.endsWith("/sendMessage")).map((l) => JSON.parse(l.cuerpo).text);

let pasaron = 0;
async function prueba(nombre, fn) { reiniciar(); await fn(); pasaron++; console.log("✔", nombre); }

/* ---------- pruebas ---------- */
await prueba("firma inválida → 401; sin secreto → 503", async () => {
  assert.equal((await webhook(nuevoEnv(), evento("message.received", { text: "hola" }), "malo")).status, 401);
  assert.equal((await webhook(nuevoEnv({ ZERNIO_WEBHOOK_SECRET: "" }), evento("message.received", { text: "hola" }))).status, 503);
});

await prueba("apagado: responde 200 y no hace nada", async () => {
  const env = nuevoEnv({ AGENTE_ACTIVO: "" });
  assert.equal((await webhook(env, evento("message.received", { text: "hola", sender: { phoneNumber: "+" + TEL } }))).status, 200);
  assert.equal(env.CONVERSACIONES_WA._inst.size, 0);
});

await prueba("modo prueba: ignora a otros números y atiende el de prueba", async () => {
  const env = nuevoEnv({ AGENTE_ACTIVO: "prueba", AGENTE_NUMEROS_PRUEBA: "57 300 999 8888" });
  await webhook(env, evento("message.received", { text: "hola", sender: { phoneNumber: "+" + TEL } }));
  assert.equal(chat(env).st._a.alarma, null);
  await webhook(env, evento("message.received", { text: "hola", sender: { phoneNumber: "+573009998888" } }));
  assert.ok(chat(env).st._a.alarma > Date.now());
});

await prueba("modo prueba: reconoce el número aunque Zernio no mande phoneNumber", async () => {
  const env = nuevoEnv({ AGENTE_ACTIVO: "prueba", AGENTE_NUMEROS_PRUEBA: "+57 300-999-8888" });
  await webhook(env, evento("message.received", { text: "hola", sender: { id: "573009998888", phoneNumber: null } }));
  assert.ok(chat(env).st._a.alarma > Date.now(), "usa sender.id cuando phoneNumber viene vacío");
  const env2 = nuevoEnv({ AGENTE_ACTIVO: "prueba", AGENTE_NUMEROS_PRUEBA: "CO.123456789ABCDEF" });
  await webhook(env2, evento("message.received", { text: "hola", sender: { id: "CO.123456789ABCDEF", businessScopedUserId: "CO.123456789ABCDEF" } }));
  assert.ok(chat(env2).st._a.alarma > Date.now(), "también acepta el identificador de Meta (BSUID)");
});

await prueba("diagnóstico: pide clave y explica por qué no respondió", async () => {
  const env = nuevoEnv({ AGENTE_ACTIVO: "prueba", AGENTE_NUMEROS_PRUEBA: "573009998888", SALUD_CLAVE: "clave123" });
  await webhook(env, evento("message.received", { text: "hola", sender: { phoneNumber: "+" + TEL } }));
  await webhook(env, evento("message.received", { text: "hola" }), "firma-mala");
  const sin = await worker.default.fetch(new Request("https://ingenieroespuelistico.com/api/whatsapp/diagnostico"), env, ctx);
  assert.equal(sin.status, 401);
  const r = await (await worker.default.fetch(new Request("https://ingenieroespuelistico.com/api/whatsapp/diagnostico?clave=clave123"), env, ctx)).json();
  assert.equal(r.modo, "prueba"); assert.equal(r.configurado.ANTHROPIC_API_KEY, true); assert.deepEqual(r.numerosDePrueba, ["57300…888"]);
  assert.match(r.ultimasDecisiones[0].decision, /firma no coincide/);
  assert.match(r.ultimasDecisiones[1].decision, /no es un número de prueba/);
  assert.deepEqual(r.ultimasDecisiones[1].idsRecibidos, ["+5730…233"]);
  assert.ok(!JSON.stringify(r).includes("hola"), "el diagnóstico no guarda el texto de los mensajes");
});

await prueba("liberar chats de prueba: después de responder tú, se puede volver a probar", async () => {
  const env = nuevoEnv({ AGENTE_ACTIVO: "prueba", AGENTE_NUMEROS_PRUEBA: TEL, SALUD_CLAVE: "c1" });
  historial = [
    { id: "a1", direction: "outgoing", message: "hola, prueba", sentAt: new Date(Date.now() - 3600e3).toISOString(), metadata: { source: "whatsapp_business_app" } },
    { id: "a2", direction: "incoming", message: "precio?", sentAt: new Date(Date.now() - 1000).toISOString() }];
  await webhook(env, evento("message.received", { text: "precio?", sender: { phoneNumber: "+" + TEL }, sentAt: historial[1].sentAt }));
  await chat(env).obj.alarm();
  assert.equal(envios().length, 0, "bloqueado por el mensaje tuyo de hace una hora");
  let r = await (await worker.default.fetch(new Request("https://ingenieroespuelistico.com/api/whatsapp/diagnostico?clave=c1"), env, ctx)).json();
  assert.ok(r.ultimasDecisiones.some((e) => e.mensajeQueBloquea && e.mensajeQueBloquea.origen === "whatsapp_business_app"));
  assert.ok(r.ultimasDecisiones.every((e) => !("cid" in e)), "el diagnóstico no muestra el id completo del chat");
  r = await (await worker.default.fetch(new Request("https://ingenieroespuelistico.com/api/whatsapp/diagnostico?clave=c1&liberarPrueba=1"), env, ctx)).json();
  assert.equal(r.liberados, 1);
  historial.push({ id: "a3", direction: "incoming", message: "precio de las espuelas?", sentAt: new Date().toISOString() });
  guion = [responder({ mensaje: "Claro que sí mi amigo." })];
  await webhook(env, evento("message.received", { text: "precio de las espuelas?", sender: { phoneNumber: "+" + TEL }, sentAt: historial[2].sentAt }));
  await chat(env).obj.alarm();
  assert.equal(envios().length, 1, "después de liberar, responde");
});

await prueba("mensaje automático de la app (segundos después del cliente) no bloquea", async () => {
  const env = nuevoEnv();
  const t0 = Date.now() - 5000;
  await webhook(env, evento("message.received", { text: "hola", sender: { phoneNumber: "+" + TEL }, sentAt: new Date(t0).toISOString() }));
  await webhook(env, evento("message.sent", { id: "auto1", direction: "outgoing", text: "¡Hola! Gracias por escribirnos", source: "whatsapp_business_app", sentAt: new Date(t0 + 1500).toISOString() }));
  assert.equal(await chat(env).st.get("humanoHasta"), undefined, "por webhook");
  historial = [
    { id: "b1", direction: "incoming", message: "hola", sentAt: new Date(t0).toISOString() },
    { id: "b2", direction: "outgoing", message: "¡Hola! Gracias por escribirnos", sentAt: new Date(t0 + 1500).toISOString(), metadata: { source: "whatsapp_business_app" } },
    { id: "b3", direction: "incoming", message: "precio?", sentAt: new Date().toISOString() }];
  guion = [responder({ mensaje: "Con gusto mi amigo." })];
  await webhook(env, evento("message.received", { text: "precio?", sender: { phoneNumber: "+" + TEL }, sentAt: historial[2].sentAt }));
  await chat(env).obj.alarm();
  assert.equal(envios().length, 1, "por historial: la bienvenida automática no cuenta como Alexander");
});

await prueba("aviso repetido de Zernio se procesa una sola vez", async () => {
  const env = nuevoEnv(), ev = evento("message.received", { text: "hola", sender: { phoneNumber: "+" + TEL } });
  await webhook(env, ev); await chat(env).st.delete("pendiente");
  await webhook(env, ev);
  assert.equal(await chat(env).st.get("pendiente"), undefined);
});

await prueba("flujo completo: cotiza con precios reales, cotiza envío y responde con foto", async () => {
  const env = nuevoEnv();
  historial = [{ id: "w0", direction: "incoming", message: "Buenas, precio de 24 pares de las amarillas de 40 para Medellín", sentAt: new Date(Date.now() - 2000).toISOString(), attachments: [] }];
  const lineas = [{ producto: "acrilica", cantidad: 24, medida: 40, presentacion: "bolsa" }];
  guion = [
    usoHerramienta("t1", "cotizar_productos", { lineas }),
    usoHerramienta("t2", "cotizar_envio_colombia", { lineas, municipio: "Medellín", departamento: "Antioquia" }),
    responder({ mensaje: "Buenas noches mi amigo. Los 24 pares le salen en *$96.000* y el envío a Medellín $16.000.", fotos: ["acrilica", "inventado"], resumen: "24 pares acrílica 40 a Medellín" }),
  ];
  await webhook(env, evento("message.received", { text: historial[0].message, sender: { phoneNumber: "+" + TEL, name: "Pedro" }, sentAt: historial[0].sentAt }));
  await chat(env).obj.alarm();
  const m = alModelo();
  assert.equal(m.length, 3);
  assert.match(m[0].system, /DATOS DE LA TIENDA/);
  assert.match(m[0].system, /acrilica → Espuela acrílica amarilla.*Minorista \$4\.000/);
  assert.match(m[0].system, /Nequi del negocio: Nequi 300 000 0000/, "Talía puede dar el Nequi");
  assert.match(m[0].messages[0].content, /País por el número: Colombia/);
  const r1 = JSON.parse(m[1].messages.at(-1).content[0].content);
  assert.equal(r1.subtotal_cop, 96000); assert.equal(r1.nivel, "Minorista"); assert.equal(r1.falta_minimo, null);
  const r2 = JSON.parse(m[2].messages.at(-1).content[0].content);
  assert.equal(r2.valor_envio_cop, 16000);
  const e = envios();
  assert.equal(e.length, 2, "texto + 1 foto (el id inventado se descarta)");
  assert.match(e[0].message, /\$96\.000/); assert.equal(e[0].accountId, "cuenta1");
  assert.equal(e[1].attachmentUrl, "https://ingenieroespuelistico.com/fotos/acrilica/1.jpg");
  assert.deepEqual(await chat(env).st.get("mios"), ["wamid.AG1", "wamid.AG2"]);
  const crm = await chat(env).st.get("perfil");
  assert.equal(crm.resumen, "24 pares acrílica 40 a Medellín"); assert.equal(crm.telefono, TEL);
  assert.equal(env.PEDIDOS._m.size, 0, "el agente no escribe en KV");
});

await prueba("los mensajes del propio agente no lo silencian", async () => {
  const env = nuevoEnv();
  await webhook(env, evento("message.received", { text: "hola", sender: { phoneNumber: "+" + TEL } }));
  await chat(env).st.put("mios", ["wamid.AG9"]);
  await webhook(env, evento("message.sent", { id: "z1", platformMessageId: "wamid.AG9", direction: "outgoing", text: "Buenas", sentVia: "api" }));
  assert.equal(await chat(env).st.get("humanoHasta"), undefined);
});

await prueba("si Alexander escribe desde el celular, el agente se calla y cancela la respuesta pendiente", async () => {
  const env = nuevoEnv();
  await webhook(env, evento("message.received", { text: "hola", sender: { phoneNumber: "+" + TEL }, sentAt: new Date(Date.now() - 20000).toISOString() }));
  await webhook(env, evento("message.sent", { id: "z2", platformMessageId: "wamid.ALEX", direction: "outgoing", text: "Buenas tardes mi amigo", source: "whatsapp_business_app", sentAt: new Date(Date.now() - 5000).toISOString() }));
  const st = chat(env).st;
  assert.ok((await st.get("humanoHasta")) > Date.now());
  assert.equal(st._a.alarma, null);
  await webhook(env, evento("message.received", { text: "precio?", sender: { phoneNumber: "+" + TEL } }));
  assert.equal(await st.get("pendiente"), undefined);
});

await prueba("los mensajes automáticos (bienvenida, no soportados) no cuentan como Alexander", async () => {
  const env = nuevoEnv();
  await webhook(env, evento("message.received", { text: "hola", sender: { phoneNumber: "+" + TEL } }));
  await webhook(env, evento("message.sent", { id: "z3", direction: "outgoing", text: "[Unsupported message]", source: "whatsapp_business_app" }));
  assert.equal(await chat(env).st.get("humanoHasta"), undefined);
});

await prueba("si Alexander respondió hace poco (aunque el agente estuviera apagado), no se mete", async () => {
  const env = nuevoEnv();
  historial = [
    { id: "w1", direction: "outgoing", message: "Le manejamos estas cuatro espuelas", sentAt: new Date(Date.now() - 3600e3).toISOString(), metadata: { source: "whatsapp_business_app" } },
    { id: "w2", direction: "incoming", message: "y el envío?", sentAt: new Date(Date.now() - 1000).toISOString() }];
  await webhook(env, evento("message.received", { text: "y el envío?", sender: { phoneNumber: "+" + TEL }, sentAt: historial[1].sentAt }));
  await chat(env).obj.alarm();
  assert.equal(alModelo().length, 0); assert.equal(envios().length, 0);
  assert.ok((await chat(env).st.get("humanoHasta")) > Date.now());
});

await prueba("conversación excluida: nunca responde", async () => {
  const env = nuevoEnv({ AGENTE_EXCLUIDOS: "otra, conv1 ,x" });
  await webhook(env, evento("message.received", { text: "hola", sender: { phoneNumber: "+" + TEL } }));
  assert.equal(chat(env).st._a.alarma, null);
});

await prueba("mensajes seguidos del cliente: una sola respuesta", async () => {
  const env = nuevoEnv();
  await webhook(env, evento("message.received", { text: "hola", sender: { phoneNumber: "+" + TEL } }));
  await webhook(env, evento("message.received", { text: "precio de las espuelas?", sender: { phoneNumber: "+" + TEL } }));
  assert.equal((await chat(env).st.get("pendiente")).message.text, "precio de las espuelas?");
});

await prueba("ceder: avisa por Telegram y el agente se calla", async () => {
  const env = nuevoEnv();
  historial = [{ id: "w3", direction: "incoming", message: "ya le pagué, le mando el comprobante", sentAt: new Date().toISOString() }];
  guion = [responder({ mensaje: "Recibido mi amigo, Alexander lo verifica y le confirma.", ceder: true, motivo_cesion: "verificar pago", resumen: "Dice que pagó" })];
  await webhook(env, evento("message.received", { text: historial[0].message, sender: { phoneNumber: "+" + TEL, name: "Pedro" }, sentAt: historial[0].sentAt }));
  await chat(env).obj.alarm();
  assert.equal(envios().length, 1);
  const t = telegrams();
  assert.equal(t.length, 1); assert.match(t[0], /Te paso un cliente/); assert.match(t[0], /verificar pago/); assert.match(t[0], /wa\.me\/573001112233/);
  assert.ok((await chat(env).st.get("humanoHasta")) > Date.now());
});

await prueba("si el modelo falla, no responde nada raro y avisa a Alexander", async () => {
  const env = nuevoEnv();
  historial = [{ id: "w4", direction: "incoming", message: "hola", sentAt: new Date().toISOString() }];
  guion = [{ estado: 500, cuerpo: { error: "caído" } }];
  await webhook(env, evento("message.received", { text: "hola", sender: { phoneNumber: "+" + TEL } }));
  await chat(env).obj.alarm();
  assert.equal(envios().length, 0);
  assert.match(telegrams()[0], /no pudo responder/);
});

await prueba("audio: se transcribe y el modelo recibe el texto", async () => {
  const env = nuevoEnv();
  historial = [{ id: "w5", direction: "incoming", message: "", attachments: [{ type: "audio", url: "https://media.prueba/a.ogg" }], sentAt: new Date().toISOString() }];
  guion = [responder({ mensaje: "Claro que sí mi amigo." })];
  await webhook(env, evento("message.received", { text: "", attachments: historial[0].attachments, sender: { phoneNumber: "+" + TEL }, sentAt: historial[0].sentAt }));
  await chat(env).obj.alarm();
  assert.match(alModelo()[0].messages[0].content, /AUDIO transcrito: "quiero 24 pares de las amarillas de 40"/);
});

await prueba("audio de WhatsApp: se descarga de Zernio con su id y la clave (y la clave no sale a otros sitios)", async () => {
  const env = nuevoEnv({ SALUD_CLAVE: "c4" });
  const adj = [{ type: "voice", url: "https://lookaside.prueba/nota.ogg", payload: { id: "med1", mimeType: "audio/ogg; codecs=opus" } }];
  historial = [{ id: "v1", direction: "incoming", message: "", attachments: adj, sentAt: new Date().toISOString() }];
  guion = [responder({ mensaje: "Listo mi amigo." })];
  await webhook(env, evento("message.received", { text: "", attachments: adj, sender: { phoneNumber: "+" + TEL }, sentAt: historial[0].sentAt }));
  await chat(env).obj.alarm();
  const media = llamadas.find((l) => l.url.startsWith("https://zernio.com/api/v1/whatsapp/media/"));
  assert.equal(media.url, "https://zernio.com/api/v1/whatsapp/media/med1?accountId=cuenta1");
  assert.match(alModelo()[0].messages[0].content, /AUDIO transcrito: "quiero 24 pares/, "una nota marcada como voice también se entiende");
  assert.ok(!llamadas.some((l) => l.url.includes("lookaside.prueba")), "con la descarga de Zernio basta");
  const r = await (await worker.default.fetch(new Request("https://ingenieroespuelistico.com/api/whatsapp/diagnostico?clave=c4"), env, ctx)).json();
  assert.match(r.ultimasDecisiones.find((e) => e.herramientas).herramientas[0], /audio \(tipo=voice formato=audio\/ogg.*\): transcrito con Whisper turbo \(media 200, 6 KB/);

  // Sin id: se usa la url, y la clave de Zernio NO se manda a un sitio que no es Zernio
  reiniciar();
  const env2 = nuevoEnv();
  historial = [{ id: "v2", direction: "incoming", message: "", attachments: [{ type: "file", mimeType: "audio/mpeg", url: "https://media.prueba/b.mp3" }], sentAt: new Date().toISOString() }];
  guion = [responder({ mensaje: "Listo." })];
  await webhook(env2, evento("message.received", { text: "", attachments: historial[0].attachments, sender: { phoneNumber: "+" + TEL }, sentAt: historial[0].sentAt }));
  await chat(env2).obj.alarm();
  const ajena = llamadas.find((l) => l.url.startsWith("https://media.prueba/"));
  assert.ok(ajena && !(ajena.cabeceras || {}).Authorization, "la clave de Zernio no sale de zernio.com");
  assert.match(alModelo()[0].messages[0].content, /AUDIO transcrito/);
});

await prueba("audio que no se puede escuchar: le pasa el chat a Alexander sin preguntarle al modelo", async () => {
  const env = nuevoEnv({ SALUD_CLAVE: "c5", AI: { run: async () => { throw new Error("formato no soportado"); } } });
  const adj = [{ type: "audio", payload: { id: "med2" } }];
  historial = [{ id: "v3", direction: "incoming", message: "", attachments: adj, sentAt: new Date().toISOString() }];
  await webhook(env, evento("message.received", { text: "", attachments: adj, sender: { phoneNumber: "+" + TEL, name: "Pedro" }, sentAt: historial[0].sentAt }));
  await chat(env).obj.alarm();
  assert.equal(alModelo().length, 0, "no gasta en el modelo");
  const e = envios();
  assert.equal(e.length, 1); assert.match(e[0].message, /no logré escuchar su audio/);
  assert.ok((await chat(env).st.get("humanoHasta")) > Date.now(), "el agente se calla en ese chat");
  assert.match(telegrams()[0], /Audio que el agente no pudo escuchar/);
  const r = await (await worker.default.fetch(new Request("https://ingenieroespuelistico.com/api/whatsapp/diagnostico?clave=c5"), env, ctx)).json();
  const d = r.ultimasDecisiones.find((x) => x.herramientas);
  assert.match(d.decision, /cedió a Alexander: audio/);
  assert.match(d.herramientas[0], /no se pudo pasar a texto: turbo falló: formato no soportado; nova falló: formato no soportado; nova sin idioma falló: formato no soportado; respaldo falló: formato no soportado/);
});

await prueba("nota de voz OGG que Whisper no entiende: la transcribe Deepgram Nova-3 con el tipo de archivo", async () => {
  const usados = [];
  const AI = { run: async (modelo, ent) => { usados.push({ modelo, ent });
    if (modelo === "@cf/deepgram/nova-3") return { results: { channels: [{ alternatives: [{ transcript: "quiero 50 pares de la negra en 40" }] }] } };
    throw new Error("no se pudo decodificar"); } };
  const env = nuevoEnv({ AI, SALUD_CLAVE: "c6" });
  const adj = [{ type: "audio", payload: { id: "medogg" } }];
  historial = [{ id: "v6", direction: "incoming", message: "", attachments: [{ type: "audio" }], sentAt: new Date().toISOString() }]; // el historial llega sin id
  guion = [responder({ mensaje: "Listo don." })];
  await webhook(env, evento("message.received", { text: "", attachments: adj, sender: { phoneNumber: "+" + TEL }, sentAt: historial[0].sentAt }));
  await chat(env).obj.alarm();
  assert.ok(llamadas.some((l) => l.url.includes("/whatsapp/media/medogg")), "usa el id que trae el aviso de Zernio");
  const nova = usados.find((u) => u.modelo === "@cf/deepgram/nova-3");
  assert.equal(nova.ent.audio.contentType, "audio/ogg", "reconoce el formato por los primeros bytes");
  assert.match(alModelo()[0].messages[0].content, /AUDIO transcrito: "quiero 50 pares de la negra en 40"/);
  const r = await (await worker.default.fetch(new Request("https://ingenieroespuelistico.com/api/whatsapp/diagnostico?clave=c6"), env, ctx)).json();
  assert.match(r.ultimasDecisiones.find((e) => e.herramientas).herramientas[0], /transcrito con Nova-3 \(audio\/ogg\).*firma OggS.*antes: turbo falló/);

  // Si Zernio responde con un enlace en vez del audio, se sigue el enlace
  reiniciar();
  const env2 = nuevoEnv();
  const adj2 = [{ type: "audio", payload: { id: "medjson" } }];
  historial = [{ id: "v7", direction: "incoming", message: "", attachments: adj2, sentAt: new Date().toISOString() }];
  guion = [responder({ mensaje: "Listo." })];
  await webhook(env2, evento("message.received", { text: "", attachments: adj2, sender: { phoneNumber: "+" + TEL }, sentAt: historial[0].sentAt }));
  await chat(env2).obj.alarm();
  const enlace = llamadas.find((l) => l.url === "https://media.prueba/c.ogg");
  assert.ok(enlace && !(enlace.cabeceras || {}).Authorization);
  assert.match(alModelo()[0].messages[0].content, /AUDIO transcrito/);
});

await prueba("audio sin id con enlace incompleto (/api/v1/...): se completa con zernio.com y se descarga", async () => {
  const env = nuevoEnv({ SALUD_CLAVE: "c7" });
  const adj = [{ type: "audio", mimeType: "audio/ogg; codecs=opus", url: "/api/v1/whatsapp/media/wamidAUDIO123456?accountId=cuenta1" }];
  historial = [{ id: "v8", direction: "incoming", message: "", attachments: adj, sentAt: new Date().toISOString() }];
  guion = [responder({ mensaje: "Listo." })];
  await webhook(env, evento("message.received", { text: "", attachments: adj, sender: { phoneNumber: "+" + TEL }, sentAt: historial[0].sentAt }));
  await chat(env).obj.alarm();
  const media = llamadas.find((l) => l.url.startsWith("https://zernio.com/api/v1/whatsapp/media/"));
  assert.equal(media.url, "https://zernio.com/api/v1/whatsapp/media/wamidAUDIO123456?accountId=cuenta1", "saca el id del enlace y usa la descarga oficial");
  assert.match(alModelo()[0].messages[0].content, /AUDIO transcrito/);

  // Si el sitio del enlace no responde, el diagnóstico dice el error real y el sitio (sin el enlace completo)
  reiniciar();
  const env2 = nuevoEnv({ SALUD_CLAVE: "c8" });
  const adj2 = [{ type: "audio", url: "https://lento.prueba/notas/abcdefghijklmnopqrstuvwxyz.ogg?firma=secreta" }];
  historial = [{ id: "v9", direction: "incoming", message: "", attachments: adj2, sentAt: new Date().toISOString() }];
  await webhook(env2, evento("message.received", { text: "", attachments: adj2, sender: { phoneNumber: "+" + TEL }, sentAt: historial[0].sentAt }));
  await chat(env2).obj.alarm();
  const r = await (await worker.default.fetch(new Request("https://ingenieroespuelistico.com/api/whatsapp/diagnostico?clave=c8"), env2, ctx)).json();
  const h = r.ultimasDecisiones.find((e) => e.herramientas).herramientas[0];
  assert.match(h, /url=lento\.prueba\/notas\/….ogg/); assert.match(h, /error Network connection lost/);
  assert.ok(!h.includes("secreta"), "no guarda los parámetros del enlace");
  assert.match(envios()[0].message, /no logré escuchar su audio/, "si no se puede descargar, cede como siempre");
});

await prueba("Talía: se presenta como IA en el primer mensaje del chat (aunque el modelo lo olvide) y no en los siguientes", async () => {
  const env = nuevoEnv();
  historial = [{ id: "t1", direction: "incoming", message: "buenas, precio de las espuelas", sentAt: new Date(Date.now() - 60000).toISOString() }];
  guion = [responder({ mensaje: "Buenas tardes mi amigo, le manejamos 4 espuelas." })];
  await webhook(env, evento("message.received", { text: historial[0].message, sender: { phoneNumber: "+" + TEL }, sentAt: historial[0].sentAt }));
  await chat(env).obj.alarm();
  assert.match(alModelo()[0].system, /Te llamas Talía y eres la asistente virtual de Alexander \(una inteligencia artificial\)/);
  assert.match(alModelo()[0].messages[0].content, /Primera respuesta tuya en este chat: sí/);
  // Si el modelo olvida presentarse, el saludo (según la hora) y la presentación quedan en la primera línea
  assert.equal(envios()[0].message, `${saludoSegunHora(Date.now())} mi amigo, le habla *Talía* 👩‍💼, la asistente virtual (IA) de mi jefe Alexander.\n\nLe manejamos 4 espuelas.`);
  assert.ok(!/🤖|con inteligencia artificial/.test(envios()[0].message));
  llamadas = [];
  historial.push({ id: "t2", direction: "outgoing", message: envios.length ? "Le habla Talía..." : "", sentVia: "api", sentAt: new Date(Date.now() - 30000).toISOString() },
    { id: "t3", direction: "incoming", message: "y en caja?", sentAt: new Date().toISOString() });
  guion = [responder({ mensaje: "En caja vale un poco más." })];
  await webhook(env, evento("message.received", { text: "y en caja?", sender: { phoneNumber: "+" + TEL }, sentAt: historial[2].sentAt }));
  await chat(env).obj.alarm();
  assert.match(alModelo()[0].messages[0].content, /Primera respuesta tuya en este chat: no/);
  assert.equal(envios()[0].message, "En caja vale un poco más.");
  reiniciar();
  const env2 = nuevoEnv({ AGENTE_NOMBRE: "Luna" });
  historial = [{ id: "t4", direction: "incoming", message: "hola", sentAt: new Date().toISOString() }];
  guion = [responder({ mensaje: "Buenas, le habla Luna 👩‍💼, la asistente virtual de Alexander." })];
  await webhook(env2, evento("message.received", { text: "hola", sender: { phoneNumber: "+" + TEL }, sentAt: historial[0].sentAt }));
  await chat(env2).obj.alarm();
  assert.match(alModelo()[0].system, /Te llamas Luna/);
  assert.ok(!/Talía/.test(envios()[0].message), "si el modelo ya se presentó, no se repite");
  assert.equal(envios()[0].message, "Buenas, le habla Luna (IA) 👩‍💼, la asistente virtual de mi jefe Alexander.", "si olvidó el aviso de IA, se agrega junto al nombre");
});

await prueba("llamada sin agenda en línea: pide día y hora y le manda la solicitud a Alexander por Telegram", async () => {
  const env = nuevoEnv();
  const h = await ejecutar("horarios_llamada", {}, env, { registro: [] });
  assert.equal(h.agenda_activa, false); assert.match(h.horario_llamadas, /lunes a sábado de 9:00 a\. m\. a 8:00 p\. m\./);
  const reg = [];
  const a = await ejecutar("agendar_llamada", { nombre: "Pedro", preferencia: "mañana a las 10 a. m.", tema: "precio por mayor" }, env, { tel: TEL, paisNombre: "Colombia", registro: reg });
  assert.equal(a.ok, true); assert.equal(a.confirmada, false);
  assert.match(telegrams()[0], /SOLICITUD DE LLAMADA[\s\S]*Pedro[\s\S]*\+573001112233[\s\S]*mañana a las 10/);
  assert.match(reg[0], /solicitud enviada/);
  const sinTel = await ejecutar("agendar_llamada", { nombre: "Pedro", preferencia: "hoy" }, env, { tel: "", registro: [] });
  assert.equal(sinTel.ok, false);
});

await prueba("llamada con Google Calendar: ofrece horarios libres, agenda y la página web sigue agendando igual", async () => {
  const par = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey("pkcs8", par.privateKey)).toString("base64")}\n-----END PRIVATE KEY-----\n`;
  const env = nuevoEnv({ GOOGLE_CUENTA_SERVICIO: JSON.stringify({ client_email: "agenda@prueba.iam", private_key: pem }), GOOGLE_CALENDARIO: "cal@prueba" });
  const bloqueadoHasta = Date.now() + 30 * 3600e3;
  ocupadoGoogle = [{ start: new Date(Date.now() - 3600e3).toISOString(), end: new Date(bloqueadoHasta).toISOString() }];
  const h = await ejecutar("horarios_llamada", {}, env, { registro: [] });
  assert.equal(h.agenda_activa, true); assert.ok(h.horarios.length >= 3);
  const instante = (x) => Date.UTC(...x.dia.split("-").map((n, i) => Number(n) - (i === 1 ? 1 : 0)), 5, 0) + x.minutos * 60000;
  assert.ok(h.horarios.every((x) => instante(x) >= bloqueadoHasta), "no ofrece horas ocupadas en el calendario");
  assert.ok(h.horarios.every((x) => typeof x.texto === "string" && x.texto.length > 5));
  // Ordenados y seguidos: cada horario es el siguiente libre (no uno en la mañana y otro en la tarde)
  assert.ok(h.horarios.every((x, i) => i === 0 || instante(x) > instante(h.horarios[i - 1])), "en orden");
  assert.ok(instante(h.horarios[1]) - instante(h.horarios[0]) === 15 * 60000 || h.horarios[1].dia !== h.horarios[0].dia, "el segundo es el siguiente cuarto de hora");
  assert.ok(h.horarios.every((x) => x.minutos >= 9 * 60 && x.minutos + 15 <= 20 * 60), "entre 9:00 a. m. y 8:00 p. m.");
  const ctxA = { tel: TEL, paisNombre: "Colombia", registro: [] };
  const a = await ejecutar("agendar_llamada", { nombre: "Pedro", dia: h.horarios[0].dia, minutos: h.horarios[0].minutos, tema: "quiere ser distribuidor" }, env, ctxA);
  assert.equal(a.ok, true); assert.equal(a.confirmada, true); assert.equal(ctxA.llamada, a.cuando);
  const ev = JSON.parse(llamadas.find((l) => l.url.startsWith("https://www.googleapis.com/calendar/v3/calendars/")).cuerpo);
  assert.match(ev.summary, /Llamar a Pedro/); assert.match(ev.description, /Agendada desde WhatsApp \(agendada por Talía\)/); assert.match(ev.description, /distribuidor/);
  assert.match(telegrams().at(-1), /LLAMADA AGENDADA[\s\S]*Pedro/);
  // Máximo 2 llamadas por número al día
  await ejecutar("agendar_llamada", { nombre: "Pedro", dia: h.horarios[1].dia, minutos: h.horarios[1].minutos }, env, { tel: TEL, registro: [] });
  const tercera = await ejecutar("agendar_llamada", { nombre: "Pedro", dia: h.horarios[1].dia, minutos: h.horarios[1].minutos }, env, { tel: TEL, registro: [] });
  assert.equal(tercera.ok, false); assert.match(tercera.error, /ya tiene llamadas agendadas/);
  // La página web agenda con el mismo núcleo
  const w = await worker.default.fetch(new Request("https://ingenieroespuelistico.com/api/agenda", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ nombre: "Ana", pais: "Colombia", celular: "+573005556677", dia: h.horarios[2].dia, hora: h.horarios[2].minutos, acepto: true }) }), env, ctx);
  const wj = await w.json();
  assert.equal(w.status, 200, JSON.stringify(wj)); assert.equal(wj.ok, true);
  assert.match(telegrams().at(-1), /Agendada desde la página web/);
});

await prueba("foto citada: si el cliente responde seleccionando una foto, el modelo sabe de qué producto es", async () => {
  const env = nuevoEnv();
  const t0 = Date.now() - 120000;
  historial = [{ id: "wamid.c1", direction: "incoming", message: "que espuelas tiene", sentAt: new Date(t0).toISOString() }];
  guion = [responder({ mensaje: "Le manejamos estas.", fotos: ["acrilica", "negra-casquillo"] })];
  await webhook(env, evento("message.received", { text: historial[0].message, sender: { phoneNumber: "+" + TEL }, sentAt: historial[0].sentAt }));
  await chat(env).obj.alarm();
  const ids = envios().filter((e) => e.attachmentUrl).map((_, i) => `wamid.AG${i + 2}`); // los ids que devolvió el envío simulado (texto = AG1)
  assert.deepEqual(ids, ["wamid.AG2", "wamid.AG3"]);
  // El cliente selecciona la foto de la negra (la segunda) y escribe "esta en 40"
  llamadas = [];
  historial.push(
    { id: "wamid.AG1", direction: "outgoing", message: "Le manejamos estas.", sentVia: "api", sentAt: new Date(t0 + 9000).toISOString() },
    { id: "wamid.AG2", direction: "outgoing", message: "", attachments: [{ type: "image", url: "https://cdn.zernio.prueba/x1.jpg" }], sentVia: "api", sentAt: new Date(t0 + 10000).toISOString() },
    { id: "wamid.AG3", direction: "outgoing", message: "", attachments: [{ type: "image", url: "https://cdn.zernio.prueba/x2.jpg" }], sentVia: "api", sentAt: new Date(t0 + 11000).toISOString() },
    { id: "wamid.c2", direction: "incoming", message: "esta en 40", metadata: { quotedMessageId: "wamid.AG3" }, sentAt: new Date().toISOString() });
  guion = [responder({ mensaje: "Listo." })];
  await webhook(env, evento("message.received", { text: "esta en 40", sender: { phoneNumber: "+" + TEL }, sentAt: historial.at(-1).sentAt }));
  await chat(env).obj.alarm();
  const pedido = alModelo()[0].messages[0].content;
  assert.match(pedido, /NEGOCIO: \[FOTO enviada: Espuela acrílica amarilla\]/);
  assert.match(pedido, /NEGOCIO: \[FOTO enviada: Espuela negra reforzada\]/);
  assert.match(pedido, /CLIENTE: \(responde a esta foto: \[FOTO enviada: Espuela negra reforzada\]\) esta en 40/);
  // Una foto que mandó Alexander a mano se reconoce por su enlace de la tienda; si no, el modelo debe preguntar
  const { lineaHistorialPrueba } = await import("../servidor/agente.js").then((m) => ({ lineaHistorialPrueba: m.lineaHistorial }));
  if (lineaHistorialPrueba) {
    assert.match(lineaHistorialPrueba({ direction: "outgoing", attachments: [{ type: "image", url: "https://ingenieroespuelistico.com/fotos/blanca-enteriza/1.jpg" }], sentAt: new Date().toISOString() }), /FOTO enviada: Espuela blanca enteriza/);
    assert.match(lineaHistorialPrueba({ direction: "outgoing", attachments: [{ type: "image", url: "https://otro.prueba/a.jpg" }], sentAt: new Date().toISOString() }), /sin saber de qué producto/);
  }
});

await prueba("control de agenda: no puede decir que agendó sin agendar (corrige o le pasa la solicitud a Alexander)", async () => {
  // 1) Dice "quedó agendada" sin herramienta → se le devuelve, agenda de verdad y entonces sí se envía
  const env = nuevoEnv({ SALUD_CLAVE: "c9" });
  historial = [{ id: "a1", direction: "incoming", message: "mañana a las 10 está bien", sentAt: new Date().toISOString() }];
  guion = [
    responder({ mensaje: "Listo mi amigo, su llamada quedó agendada para mañana a las 10:00 a. m." }),
    usoHerramienta("t2", "agendar_llamada", { nombre: "Pedro", preferencia: "mañana a las 10:00 a. m." }),
    responder({ mensaje: "Listo mi amigo, ya le pasé su solicitud: Alexander lo llama mañana a las 10:00 a. m." }),
  ];
  await webhook(env, evento("message.received", { text: historial[0].message, sender: { phoneNumber: "+" + TEL }, sentAt: historial[0].sentAt }));
  await chat(env).obj.alarm();
  const m = alModelo();
  assert.equal(m.length, 3, "se le devolvió la respuesta falsa al modelo");
  const devuelto = m[1].messages.at(-1).content[0];
  assert.equal(devuelto.is_error, true); assert.match(devuelto.content, /NO ENVIADO: dices que la llamada quedó agendada/);
  assert.match(telegrams()[0], /SOLICITUD DE LLAMADA[\s\S]*mañana a las 10/);
  assert.equal(envios().length, 1); assert.match(envios()[0].message, /Alexander lo llama mañana/);
  const r = await (await worker.default.fetch(new Request("https://ingenieroespuelistico.com/api/whatsapp/diagnostico?clave=c9"), env, ctx)).json();
  assert.match(r.ultimasDecisiones.find((e) => e.herramientas).herramientas.join(" | "), /control: dijo que la llamada quedó agendada[\s\S]*agendar_llamada: solicitud enviada/);

  // 2) Si insiste sin agendar → no se envía la mentira: mensaje seguro + aviso a Alexander
  reiniciar();
  const env2 = nuevoEnv();
  historial = [{ id: "a2", direction: "incoming", message: "a las 3 me sirve", sentAt: new Date().toISOString() }];
  guion = [responder({ mensaje: "Perfecto, le agendé la llamada para hoy a las 3." }), responder({ mensaje: "Listo, quedó agendada la llamada." })];
  await webhook(env2, evento("message.received", { text: historial[0].message, sender: { phoneNumber: "+" + TEL }, sentAt: historial[0].sentAt }));
  await chat(env2).obj.alarm();
  assert.match(envios()[0].message, /ya le pasé su solicitud de llamada a mi jefe Alexander para que le confirme el día y la hora/);
  assert.match(telegrams()[0], /no quedó agendada automáticamente/);

  // 3) Ofrecer la llamada no es afirmar que se agendó
  reiniciar();
  const env3 = nuevoEnv();
  historial = [{ id: "a3", direction: "incoming", message: "quiero descuento", sentAt: new Date().toISOString() }];
  guion = [responder({ mensaje: "¿Prefiere que le pase el chat a Alexander o le agendo una llamada para que hablen por teléfono?" })];
  await webhook(env3, evento("message.received", { text: historial[0].message, sender: { phoneNumber: "+" + TEL }, sentAt: historial[0].sentAt }));
  await chat(env3).obj.alarm();
  assert.equal(alModelo().length, 1); assert.match(envios()[0].message, /le agendo una llamada/);
});

// Chat donde Talía ya había respondido hace 5 minutos (no es la primera respuesta ni toca saludar)
const yaConversando = (texto, haceMs = 300000) => [
  { id: "y1", direction: "outgoing", message: "Le manejamos 4 espuelas", sentVia: "api", sentAt: new Date(Date.now() - haceMs).toISOString() },
  { id: "y2", direction: "incoming", message: texto, sentAt: new Date().toISOString() }];
const clienteEscribe = async (env) => {
  await webhook(env, evento("message.received", { text: historial.at(-1).message, sender: { phoneNumber: "+" + TEL, name: "Pedro" }, sentAt: historial.at(-1).sentAt }));
  await chat(env).obj.alarm();
};

await prueba("saludo: solo al empezar la conversación y según la hora; nunca en medio de la charla", async () => {
  assert.equal(saludoSegunHora(Date.parse("2026-12-01T13:00:00Z")), "Buenos días");   // 8:00 a. m. en Colombia
  assert.equal(saludoSegunHora(Date.parse("2026-12-01T18:12:00Z")), "Buenas tardes"); // 1:12 p. m.
  assert.equal(saludoSegunHora(Date.parse("2026-12-01T23:30:00Z")), "Buenas noches"); // 6:30 p. m.
  assert.equal(quitarSaludo("Buenas tardes mi amigo, le manejamos 4 espuelas."), "Le manejamos 4 espuelas.");
  assert.equal(quitarSaludo("¡Hola! ¿en qué le puedo ayudar?"), "¿En qué le puedo ayudar?");
  assert.equal(quitarSaludo("Buenos días don Pedro. En caja vale *$5.000*."), "En caja vale *$5.000*.");
  assert.equal(quitarSaludo("Buenas noticias: ya salió su pedido."), "Buenas noticias: ya salió su pedido.");
  assert.equal(quitarSaludo("Listo, 24 pares."), "Listo, 24 pares.");
  // En medio de la conversación: aunque el cliente salude y el modelo también, el saludo no sale
  const env = nuevoEnv();
  historial = yaConversando("buenas tardes, y en caja?");
  guion = [responder({ mensaje: "Buenas tardes mi amigo, en caja vale *$5.000* el par." })];
  await clienteEscribe(env);
  assert.match(alModelo()[0].messages[0].content, /Saludo en esta respuesta: NO/);
  assert.equal(envios()[0].message, "En caja vale *$5.000* el par.");
  // Si el negocio no le escribe hace más de 12 horas, vuelve a saludar, con el saludo de la hora
  reiniciar();
  const env2 = nuevoEnv();
  historial = yaConversando("buenas", 20 * 3600e3);
  guion = [responder({ mensaje: "Buenas noches mi amigo, ¿en qué le puedo ayudar?" })];
  await clienteEscribe(env2);
  const saludo = saludoSegunHora(Date.now());
  assert.ok(alModelo()[0].messages[0].content.includes(`Saludo en esta respuesta: sí, una sola vez al inicio: "${saludo}"`));
  assert.equal(envios()[0].message, `${saludo} mi amigo, ¿en qué le puedo ayudar?`);
  // Las instrucciones ya no le piden saludar cuando el cliente saluda, y piden mensajes cortos
  assert.ok(!/o si el cliente saluda/.test(alModelo()[0].system));
  assert.match(alModelo()[0].system, /máximo 4 líneas/);
});

await prueba("no sabe: nunca dice que no vendemos; usa la frase de IA y le pasa el chat a Alexander", async () => {
  assert.ok(niegaProducto("No manejamos placas inteligentes, solo espuelas."));
  assert.ok(niegaProducto("Eso no lo vendemos, mi amigo."));
  assert.ok(niegaProducto("Solo manejamos espuelas y patapioja."));
  assert.ok(!niegaProducto("El pedido mínimo es de 12 pares; no vendemos menos de 12."));
  assert.ok(!niegaProducto("No hacemos envíos a Estados Unidos."));
  assert.ok(!niegaProducto("No manejamos descuentos, el precio es fijo."));
  assert.ok(!niegaProducto(NO_SE));
  assert.ok(!niegaProducto("Le manejamos 4 espuelas."));
  assert.equal(NO_SE, "Soy IA y como no tengo esta información, enseguida le paso este caso a mi jefe Alexander para que él revise su solicitud.");

  // 1) Dice que no lo vendemos → se le devuelve; corrige con la frase → se envía y el chat pasa a Alexander
  const env = nuevoEnv({ SALUD_CLAVE: "c9" });
  historial = yaConversando("tiene placas inteligentes?");
  guion = [
    responder({ mensaje: "No manejamos placas inteligentes, solo espuelas y patapioja." }),
    responder({ mensaje: NO_SE, ceder: true, motivo_cesion: "no tengo la información: placas inteligentes", resumen: "Pregunta por placas inteligentes" }),
  ];
  await clienteEscribe(env);
  assert.ok(!/comederos, tijeras, placas/i.test(alModelo()[0].system), "las instrucciones ya no dicen que las placas no se venden");
  assert.equal(alModelo().length, 2, "se le devolvió la respuesta al modelo");
  const devuelto = alModelo()[1].messages.at(-1).content[0];
  assert.equal(devuelto.is_error, true); assert.match(devuelto.content, /NO ENVIADO: le dices al cliente que no vendemos/);
  assert.equal(envios().length, 1); assert.equal(envios()[0].message, NO_SE);
  assert.match(telegrams()[0], /Te paso un cliente/); assert.match(telegrams()[0], /placas inteligentes/);
  assert.ok((await chat(env).st.get("humanoHasta")) > Date.now(), "Talía se calla en ese chat");
  const r = await (await worker.default.fetch(new Request("https://ingenieroespuelistico.com/api/whatsapp/diagnostico?clave=c9"), env, ctx)).json();
  assert.match(r.ultimasDecisiones.find((e) => e.herramientas).herramientas.join(" | "), /control: dijo que no vendemos/);

  // 2) Si insiste en negar → igual sale la frase y pasa el chat
  reiniciar();
  const env2 = nuevoEnv();
  historial = yaConversando("venden comederos?");
  guion = [responder({ mensaje: "No vendemos comederos." }), responder({ mensaje: "Eso no lo manejamos, mi amigo." })];
  await clienteEscribe(env2);
  assert.equal(envios()[0].message, NO_SE);
  assert.match(telegrams()[0], /Te paso un cliente/);

  // 3) Usa la frase pero olvida marcar ceder → igual pasa el chat
  reiniciar();
  const env3 = nuevoEnv();
  historial = yaConversando("tiene espuelas de 60 líneas?");
  guion = [responder({ mensaje: NO_SE })];
  await clienteEscribe(env3);
  assert.equal(alModelo().length, 1);
  assert.match(telegrams()[0], /Te paso un cliente/);
  assert.ok((await chat(env3).st.get("humanoHasta")) > Date.now());

  // 4) Una regla del negocio dicha en negativo no se toca
  reiniciar();
  const env4 = nuevoEnv();
  historial = yaConversando("me vende 5 pares?");
  guion = [responder({ mensaje: "El pedido mínimo es de 12 pares, no vendemos menos. ¿Le completo los 12?" })];
  await clienteEscribe(env4);
  assert.equal(alModelo().length, 1); assert.equal(telegrams().length, 0);
  assert.equal(envios()[0].message, "El pedido mínimo es de 12 pares, no vendemos menos. ¿Le completo los 12?");
});

await prueba("largo: si el mensaje es muy largo se le pide acortarlo (y si sigue largo, se envía sin cortar)", async () => {
  const largo = Array.from({ length: 12 }, (_, i) => `- línea ${i + 1} con algo de texto`).join("\n");
  assert.ok(mensajeLargo(largo));
  assert.ok(!mensajeLargo("Le manejamos 4 espuelas (precio por par):\n- a\n- b\n- c\n- d\n¿Qué medida necesita?"));
  const env = nuevoEnv();
  historial = yaConversando("y en caja?");
  guion = [responder({ mensaje: largo }), responder({ mensaje: "En caja vale *$5.000* el par." })];
  await clienteEscribe(env);
  assert.equal(alModelo().length, 2);
  assert.match(alModelo()[1].messages.at(-1).content[0].content, /NO ENVIADO: el mensaje es muy largo/);
  assert.equal(envios()[0].message, "En caja vale *$5.000* el par.");
  reiniciar();
  const env2 = nuevoEnv();
  historial = yaConversando("y en caja?");
  guion = [responder({ mensaje: largo }), responder({ mensaje: largo })];
  await clienteEscribe(env2);
  assert.equal(alModelo().length, 2); assert.equal(envios()[0].message, largo);
});

await prueba("agenda: cambiar la fecha mueve la misma cita, cancelar la borra, y dos clientes no quedan en el mismo horario", async () => {
  const par = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey("pkcs8", par.privateKey)).toString("base64")}\n-----END PRIVATE KEY-----\n`;
  const google = { GOOGLE_CUENTA_SERVICIO: JSON.stringify({ client_email: "agenda@prueba.iam", private_key: pem }), GOOGLE_CALENDARIO: "cal@prueba" };
  const env = nuevoEnv(google);
  const libres = (await ejecutar("horarios_llamada", {}, env, { registro: [] })).horarios;
  const turno = async (texto, pasos) => {
    llamadas = []; historial = [{ id: "m" + Math.random(), direction: "incoming", message: texto, sentAt: new Date().toISOString() }];
    guion = pasos;
    await webhook(env, evento("message.received", { text: texto, sender: { phoneNumber: "+" + TEL }, sentAt: historial[0].sentAt }));
    await chat(env).obj.alarm();
  };
  // 1) Agenda
  await turno("llamada, el primero", [usoHerramienta("a1", "agendar_llamada", { nombre: "Pedro", dia: libres[0].dia, minutos: libres[0].minutos }), responder({ mensaje: "Listo, quedó agendada." })]);
  assert.equal(calendarioGoogle.size, 1);
  const p1 = await chat(env).st.get("perfil");
  assert.equal(p1.llamadaEvento.id, "ev1"); assert.equal(p1.llamadaEvento.cuando, libres[0].texto);
  // 2) Cambia la fecha: se mueve la MISMA cita, no se crea otra
  await turno("mejor cámbiemela para el otro horario", [usoHerramienta("a2", "agendar_llamada", { nombre: "Pedro", dia: libres[1].dia, minutos: libres[1].minutos }), responder({ mensaje: "Listo, quedó agendada para el nuevo horario." })]);
  assert.match(alModelo()[0].messages[0].content, new RegExp("Llamada agendada con Alexander: " + libres[0].texto.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.ok(llamadas.some((l) => l.metodo === "PATCH" && l.url.endsWith("/events/ev1")), "mueve la cita ev1");
  assert.ok(!llamadas.some((l) => l.metodo === "POST" && /\/events$/.test(l.url)), "no crea otra cita");
  assert.equal(calendarioGoogle.size, 1);
  const inicio1 = Date.UTC(...libres[1].dia.split("-").map((n, i) => Number(n) - (i === 1 ? 1 : 0)), 5, 0) + libres[1].minutos * 60000;
  assert.equal(Date.parse(calendarioGoogle.get("ev1").start), inicio1);
  assert.match(telegrams().join("\n"), /LLAMADA REPROGRAMADA[\s\S]*Antes:[\s\S]*Ahora:/);
  assert.equal((await chat(env).st.get("perfil")).llamadaEvento.cuando, libres[1].texto);
  // 3) Cancela: se borra del calendario
  await turno("ya no quiero la llamada", [usoHerramienta("a3", "cancelar_llamada", { motivo: "ya compró" }), responder({ mensaje: "Listo, quedó cancelada." })]);
  assert.equal(calendarioGoogle.size, 0);
  assert.match(telegrams().join("\n"), /LLAMADA CANCELADA[\s\S]*ya compró/);
  assert.equal((await chat(env).st.get("perfil")).llamadaEvento, null);

  // 4) Dos clientes distintos piden el mismo horario al mismo tiempo: solo uno lo obtiene
  reiniciar();
  const env2 = nuevoEnv(google);
  const h = (await ejecutar("horarios_llamada", {}, env2, { registro: [] })).horarios[0];
  const [a, b] = await Promise.all([
    agendaEnOrden(env2, "reservar", { nombre: "Ana", pais: "Colombia", celular: "+573001111111", dia: h.dia, hora: h.minutos }),
    agendaEnOrden(env2, "reservar", { nombre: "Luis", pais: "Colombia", celular: "+573002222222", dia: h.dia, hora: h.minutos }),
  ]);
  assert.deepEqual([a.ok, b.ok].sort(), [false, true], "solo uno queda agendado");
  assert.equal([a, b].find((x) => !x.ok).estado, 409);
  assert.equal(calendarioGoogle.size, 1);
  // Y al otro cliente ya no se le ofrece ese horario
  const otra = await ejecutar("horarios_llamada", {}, env2, { registro: [] });
  assert.ok(!otra.horarios.some((x) => x.dia === h.dia && x.minutos === h.minutos));
});

await prueba("app central: lo que Talía cede llega a Pendientes y se puede devolver a la asistente", async () => {
  const env = nuevoEnv({ ADMIN_CLAVE: "clave-app" });
  historial = [{ id: "b1", direction: "incoming", message: "quiero que me haga precio especial", sentAt: new Date().toISOString() }];
  guion = [responder({ mensaje: "Listo mi amigo, ya le paso con Alexander.", ceder: true, motivo_cesion: "quiere negociar precio", resumen: "200 pares, pide descuento" })];
  await webhook(env, evento("message.received", { text: historial[0].message, sender: { phoneNumber: "+" + TEL }, sentAt: historial[0].sentAt }));
  await chat(env).obj.alarm();
  const ini = await app(env, "inicio");
  assert.equal(ini.asistente, "Talía");
  const it = ini.bandeja.find((x) => x.tipo === "cedido");
  assert.ok(it, "aparece en la bandeja"); assert.equal(it.motivo, "quiere negociar precio"); assert.equal(it.resumen, "200 pares, pide descuento"); assert.equal(it.tel, TEL); assert.equal(it.cid, CID);
  assert.ok((await chat(env).st.get("humanoHasta")) > Date.now());
  // Devolver a Talía: el chat vuelve a la asistente y sale de la bandeja
  const r = await app(env, "pendiente", { id: it.id, accion: "devolver" });
  assert.equal(r.ok, true);
  assert.equal(await chat(env).st.get("humanoHasta"), undefined);
  assert.equal((await app(env, "inicio")).bandeja.length, 0);
});

await prueba("app central: al despachar, la guía le llega al cliente por WhatsApp (o queda el enlace si pasaron 24 h)", async () => {
  const env = nuevoEnv({ ADMIN_CLAVE: "clave-app", AGENTE_ACTIVO: "prueba", AGENTE_NUMEROS_PRUEBA: "+57 999" }); // la asistente no le responde: solo queda el directorio
  await webhook(env, evento("message.received", { text: "buenas, ya pagué", sender: { phoneNumber: "+" + TEL } }));
  const nuevo = await app(env, "nuevo", { cliente: { nombre: "Pedro Gallero", celular: TEL, ciudad: "Ibagué" }, productos: "24 pares acrílica 40", total: 120000, etapa: "por_despachar", medio: "Nequi" });
  assert.equal(nuevo.ok, true, JSON.stringify(nuevo));
  const id = nuevo.pedido.id;
  llamadas = [];
  const d = await app(env, "pedido", { id, cambios: { etapa: "despachado", guia: "240012345", transportadoraGuia: "Interrapidísimo", avisarCliente: true } });
  assert.equal(d.ok, true); assert.equal(d.whatsapp.enviado, true, JSON.stringify(d.whatsapp));
  const msg = envios().find((e) => e.message && e.message.includes("240012345"));
  assert.ok(msg, "se envió la guía por Zernio");
  assert.match(msg.message, /^Hola Pedro, su pedido IE-.* ya fue despachado por Interrapidísimo\. Número de guía: \*240012345\*/);
  assert.match(d.pedido.historial.at(-1).texto, /Guía enviada al cliente por WhatsApp/);
  // Ese mensaje no cuenta como "Alexander tomó el chat": la asistente sigue atendiendo
  const mid = (await chat(env).st.get("mios")).at(-1);
  await webhook(env, evento("message.sent", { id: "z9", platformMessageId: mid, direction: "outgoing", text: msg.message, sentVia: "api" }));
  assert.equal(await chat(env).st.get("humanoHasta"), undefined);
  // Por voz: "ya despaché…, guía 999" también avisa
  const v = await app(env, "aplicar", { acciones: [{ tipo: "cambiar_etapa", pedido: id, etapa: "despachado", guia: "999" }] });
  assert.equal(v.resultados[0].whatsapp.enviado, true);
  // Si el cliente no escribe hace más de 24 h, no se envía sola: queda el enlace con el mensaje listo
  const centralDO = env.CONVERSACIONES_WA._inst.get("__central__");
  const dir = await centralDO.st.get("dir:" + TEL); dir.t = Date.now() - 30 * 3600e3; await centralDO.st.put("dir:" + TEL, dir);
  const d2 = await app(env, "pedido", { id, cambios: { etapa: "despachado", guia: "777", avisarCliente: true } });
  assert.equal(d2.whatsapp.enviado, false); assert.match(d2.whatsapp.motivo, /más de 24 horas/);
  assert.match(d2.whatsapp.enlace, /^https:\/\/wa\.me\/573001112233\?text=Hola%20Pedro/);
  // Cliente que nunca escribió por WhatsApp
  const otro = await app(env, "nuevo", { cliente: { nombre: "Ana", celular: "3115550000" }, productos: "12 pares", total: 60000, etapa: "por_despachar" });
  const d3 = await app(env, "pedido", { id: otro.pedido.id, cambios: { etapa: "despachado", guia: "555", avisarCliente: true } });
  assert.equal(d3.whatsapp.enviado, false); assert.match(d3.whatsapp.motivo, /no le ha escrito/);
});

await prueba("app central: Talía ve los pedidos del cliente y su guía para responder \"¿ya despacharon?\"", async () => {
  const env = nuevoEnv({ ADMIN_CLAVE: "clave-app" });
  const nuevo = await app(env, "nuevo", { cliente: { nombre: "Pedro Gallero", celular: TEL }, productos: "24 pares acrílica 40", total: 120000, etapa: "por_despachar" });
  await app(env, "pedido", { id: nuevo.pedido.id, cambios: { etapa: "despachado", guia: "240012345", transportadoraGuia: "Interrapidísimo" } });
  historial = [{ id: "c1", direction: "incoming", message: "ya despacharon mi pedido?", sentAt: new Date().toISOString() }];
  guion = [responder({ mensaje: "Sí señor, ya salió." })];
  await webhook(env, evento("message.received", { text: historial[0].message, sender: { phoneNumber: "+" + TEL }, sentAt: historial[0].sentAt }));
  await chat(env).obj.alarm();
  const pedido = alModelo()[0].messages[0].content;
  assert.match(pedido, new RegExp(`Pedidos de este cliente[\\s\\S]*${nuevo.pedido.id}[\\s\\S]*Despachado[\\s\\S]*guía 240012345 \\(Interrapidísimo\\)`));
  assert.match(alModelo()[0].system, /ESTADO DE PEDIDOS/);
});

await prueba("app central: las llamadas agendadas, cambiadas y canceladas se reflejan en Pendientes", async () => {
  const par = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey("pkcs8", par.privateKey)).toString("base64")}\n-----END PRIVATE KEY-----\n`;
  const env = nuevoEnv({ ADMIN_CLAVE: "clave-app", GOOGLE_CUENTA_SERVICIO: JSON.stringify({ client_email: "agenda@prueba.iam", private_key: pem }), GOOGLE_CALENDARIO: "cal@prueba" });
  const h = (await ejecutar("horarios_llamada", {}, env, { registro: [] })).horarios;
  const r = await agendaEnOrden(env, "reservar", { nombre: "Ana", pais: "Colombia", celular: "+573001111111", dia: h[0].dia, hora: h[0].minutos, nota: "quiere ser distribuidora" });
  let b = (await app(env, "inicio")).bandeja.filter((x) => x.tipo === "llamada");
  assert.equal(b.length, 1); assert.equal(b[0].cuando, h[0].texto); assert.equal(b[0].motivo, "quiere ser distribuidora");
  await agendaEnOrden(env, "mover", { eventoId: r.eventoId, nombre: "Ana", celular: "+573001111111", dia: h[1].dia, hora: h[1].minutos, cuandoAntes: h[0].texto });
  b = (await app(env, "inicio")).bandeja.filter((x) => x.tipo === "llamada");
  assert.equal(b.length, 1, "la misma llamada, no dos"); assert.equal(b[0].cuando, h[1].texto);
  await agendaEnOrden(env, "cancelar", { eventoId: r.eventoId, nombre: "Ana", celular: "+573001111111", cuando: h[1].texto });
  assert.equal((await app(env, "inicio")).bandeja.length, 0);
});

await prueba("herramientas: mínimo, regalo, colores, oficina, internacional y EE. UU.", async () => {
  const env = nuevoEnv();
  const poco = await ejecutar("cotizar_productos", { lineas: [{ producto: "acrilica", cantidad: 5, medida: 40 }] }, env);
  assert.match(poco.falta_minimo, /mínimo de espuelas es de 12 pares/);
  const cien = await ejecutar("cotizar_productos", { lineas: [{ producto: "negra-casquillo", cantidad: 100, medida: 38, presentacion: "caja" }] }, env);
  assert.equal(cien.regalo.opcion_A_pares_patapioja, 12); assert.equal(cien.regalo.opcion_B_pares_espuela, 4);
  assert.equal(cien.subtotal_cop, 100 * (4000 + 300));
  const roja = await ejecutar("cotizar_productos", { lineas: [{ producto: "patapioja", cantidad: 12, color: "roja" }] }, env);
  assert.equal(roja.ok, true);
  const cafe = await ejecutar("cotizar_productos", { lineas: [{ producto: "patapioja", cantidad: 12, color: "cafe" }] }, env);
  assert.equal(cafe.ok, false); assert.deepEqual(cafe.errores[0].opciones.colores, ["negra", "amarilla", "roja", "blanca"]);
  const medidaMala = await ejecutar("cotizar_productos", { lineas: [{ producto: "blanca-enteriza", cantidad: 12, medida: 38 }] }, env);
  assert.equal(medidaMala.ok, false); assert.deepEqual(medidaMala.errores[0].opciones.medidas, [40]);
  const oficina = await ejecutar("cotizar_envio_colombia", { lineas: [{ producto: "acrilica", cantidad: 24, medida: 40 }], municipio: "Medellín", departamento: "Antioquia", recoger_en_oficina: true }, env);
  assert.equal(oficina.valor_envio_cop, 12000); assert.equal(oficina.recoger_en_oficina_disponible, true);
  const ce = await ejecutar("cotizar_envio_colombia", { lineas: [{ producto: "patapioja", cantidad: 12, color: "negra" }], municipio: "Cali", departamento: "Valle", contraentrega: true }, env);
  assert.equal(ce.ok, false); assert.match(ce.error, /contraentrega es desde \$45\.000/);
  const valle = await ejecutar("cotizar_envio_colombia", { lineas: [{ producto: "acrilica", cantidad: 12, medida: 40 }], municipio: "Cali", departamento: "Valle", contraentrega: true }, env);
  assert.equal(valle.ok, true, "'Valle' se entiende como Valle del Cauca; 12 pares ya alcanzan la contraentrega");
  const ve = await ejecutar("cotizar_envio_internacional", { lineas: [{ producto: "acrilica", cantidad: 24, medida: 40 }], pais: "VE" }, env);
  assert.equal(ve.envio_propio_usd, 25);
  const us = await ejecutar("cotizar_envio_internacional", { lineas: [{ producto: "acrilica", cantidad: 24, medida: 40 }], pais: "US" }, env);
  assert.equal(us.sin_envio, true);
  const usd = await ejecutar("cotizar_productos", { lineas: [{ producto: "acrilica", cantidad: 24, medida: 40 }] }, env, { pais: "PA" });
  // Cliente internacional: tasa del día (simulada: 4.000) × 1,05, redondeado a 2 decimales
  assert.equal(usd.precio_internacional.USD.subtotal, 25.2);
  assert.equal(usd.precio_internacional.factor, 1.05);
  const cr = await ejecutar("cotizar_productos", { lineas: [{ producto: "acrilica", cantidad: 24, medida: 40 }] }, env, { pais: "CR" });
  assert.equal(cr.precio_internacional.USD.subtotal, 25.2);
  assert.equal(cr.precio_internacional.CRC.subtotal, 11360.66, "colones con la tasa de respaldo (la del día no trae CRC en la simulación)");
  const conv = await ejecutar("convertir_moneda", { monto: 96000, de: "COP", a: "PEN" }, env, { pais: "PE", registro: [] });
  assert.equal(conv.ok, true); assert.equal(conv.valor, Math.round(24 * 3.437 * 1.05 * 100) / 100);
  const envioCRC = await ejecutar("convertir_moneda", { monto: 25, de: "USD", a: "CRC" }, env, { pais: "CR", registro: [] });
  assert.equal(envioCRC.valor, Math.round(25 * 450.82 * 100) / 100, "el envío ya está en dólares: sin el ajuste");
  const col = await ejecutar("cotizar_productos", { lineas: [{ producto: "acrilica", cantidad: 24, medida: 40 }] }, env, { pais: "CO" });
  assert.equal(col.precio_internacional, undefined, "en Colombia, solo pesos");
});

await prueba("precios en bolsa y en caja, forro y preguntas frecuentes llegan al modelo", async () => {
  const env = nuevoEnv();
  historial = [{ id: "p1", direction: "incoming", message: "que espuelas maneja", sentAt: new Date().toISOString() }];
  guion = [responder({ mensaje: "Le manejamos 4 espuelas:\n- *Acrílica amarilla*: bolsa $4.000 · caja $4.300" })];
  await webhook(env, evento("message.received", { text: historial[0].message, sender: { phoneNumber: "+" + TEL }, sentAt: historial[0].sentAt }));
  await chat(env).obj.alarm();
  const sis = alModelo()[0].system;
  assert.match(sis, /acrilica → .*precio por par \(bolsa \/ caja\): Minorista \$4\.000 \/ \$4\.300/);
  assert.match(sis, /En bolsa o en caja viene forrada con plástico removible/, "la descripción del producto dice que viene forrada");
  assert.match(sis, /en bolsa \(forrada con plástico removible\), en caja \(forrada con plástico removible; \+\$300/);
  assert.match(sis, /¿Las espuelas vienen selladas\?/);
  assert.ok(!/¿Dan algún regalo\?/.test(sis), "la pregunta frecuente del regalo (solo opción A) no se manda");
  const c = await ejecutar("cotizar_productos", { lineas: [{ producto: "acrilica", cantidad: 24, medida: 40 }, { producto: "patapioja", cantidad: 12, color: "negra" }] }, env);
  assert.equal(c.lineas[0].precio_par_bolsa_cop, 4000); assert.equal(c.lineas[0].precio_par_caja_cop, 4300);
  assert.equal(c.lineas[1].precio_par_bolsa_cop, undefined, "la patapioja no tiene presentación");
  assert.equal(c.subtotal_todo_en_caja_cop - c.subtotal_todo_en_bolsa_cop, 24 * 300);
  assert.equal(c.subtotal_cop, c.subtotal_todo_en_bolsa_cop);
});

await prueba("fotos: no repite las ya enviadas, salvo que el cliente las pida", async () => {
  const env = nuevoEnv();
  const t0 = Date.now() - 60000;
  historial = [{ id: "f1", direction: "incoming", message: "precio de la amarilla", sentAt: new Date(t0).toISOString() }];
  guion = [responder({ mensaje: "Claro mi amigo.", fotos: ["acrilica"] })];
  await webhook(env, evento("message.received", { text: historial[0].message, sender: { phoneNumber: "+" + TEL }, sentAt: historial[0].sentAt }));
  await chat(env).obj.alarm();
  assert.equal(envios().filter((e) => e.attachmentUrl).length, 1);

  // Segundo turno: el modelo vuelve a pedir la acrílica y agrega la negra → solo sale la negra
  llamadas = []; nEnv = 2;
  historial.push(
    { id: "f2", direction: "outgoing", message: "Claro mi amigo.", sentVia: "api", sentAt: new Date(t0 + 9000).toISOString() },
    { id: "f3", direction: "outgoing", message: "", attachments: [{ type: "image", url: "https://ingenieroespuelistico.com/fotos/acrilica/1.jpg" }], sentVia: "api", sentAt: new Date(t0 + 10000).toISOString() },
    { id: "f4", direction: "incoming", message: "y la negra?", sentAt: new Date().toISOString() });
  guion = [responder({ mensaje: "Esta es la negra.", fotos: ["acrilica", "negra-casquillo"] })];
  await webhook(env, evento("message.received", { text: "y la negra?", sender: { phoneNumber: "+" + TEL }, sentAt: historial[3].sentAt }));
  await chat(env).obj.alarm();
  const pedido = alModelo()[0].messages[0].content;
  assert.match(pedido, /Fotos ya enviadas en este chat: Espuela acrílica amarilla \(id acrilica/);
  assert.match(pedido, /NEGOCIO: \[FOTO enviada: Espuela acrílica amarilla\]/, "sabe de qué producto es cada foto");
  assert.deepEqual(envios().filter((e) => e.attachmentUrl).map((e) => e.attachmentUrl), ["https://ingenieroespuelistico.com/fotos/negra-casquillo/1.jpg"]);

  // Tercer turno: el cliente pide otra vez la foto → reenviar_fotos la deja pasar
  llamadas = [];
  historial.push({ id: "f5", direction: "incoming", message: "mándeme otra vez la foto de la amarilla", sentAt: new Date(Date.now() + 1000).toISOString() });
  guion = [responder({ mensaje: "Con gusto.", fotos: ["acrilica"], reenviar_fotos: true })];
  await webhook(env, evento("message.received", { text: historial.at(-1).message, sender: { phoneNumber: "+" + TEL }, sentAt: historial.at(-1).sentAt }));
  await chat(env).obj.alarm();
  assert.deepEqual(envios().filter((e) => e.attachmentUrl).map((e) => e.attachmentUrl), ["https://ingenieroespuelistico.com/fotos/acrilica/1.jpg"]);
});

await prueba("envío sin pedido definido: cotiza un pedido mínimo, aunque no haya caché", async () => {
  const env = nuevoEnv(), cacheReal = globalThis.caches;
  delete globalThis.caches; // dentro del agente la caché puede no estar disponible
  try {
    const sin = await ejecutar("cotizar_envio_colombia", { municipio: "Medellín", departamento: "Antioquia" }, env);
    assert.equal(sin.ok, true); assert.equal(sin.valor_envio_cop, 16000); assert.match(sin.estimado, /pedido mínimo de 12 pares/);
    const incompleto = await ejecutar("cotizar_envio_colombia", { lineas: [{ producto: "negra-casquillo", cantidad: 50 }], municipio: "Medellín", departamento: "Antioquia" }, env);
    assert.equal(incompleto.ok, true, "sin medida igual cotiza: el peso no depende de la medida");
    const ve = await ejecutar("cotizar_envio_internacional", { pais: "VE" }, env);
    assert.equal(ve.envio_propio_usd, 25);
  } finally { globalThis.caches = cacheReal; }
});

await prueba("envío: si Envia falla, el agente no inventa y el diagnóstico muestra el motivo", async () => {
  const env = nuevoEnv({ SALUD_CLAVE: "c2" });
  enviaFalla = true;
  historial = [{ id: "e1", direction: "incoming", message: "cuanto vale el envio a medellin", sentAt: new Date().toISOString() }];
  guion = [usoHerramienta("t1", "cotizar_envio_colombia", { municipio: "Medellín", departamento: "Antioquia" }),
    responder({ mensaje: "Déjeme le confirmo el envío con Alexander.", avisar: true, motivo_aviso: "envío sin tarifa" })];
  await webhook(env, evento("message.received", { text: historial[0].message, sender: { phoneNumber: "+" + TEL }, sentAt: historial[0].sentAt }));
  await chat(env).obj.alarm();
  const res = JSON.parse(alModelo()[1].messages.at(-1).content[0].content);
  assert.equal(res.ok, false); assert.match(res.error, /NO inventes/);
  const r = await (await worker.default.fetch(new Request("https://ingenieroespuelistico.com/api/whatsapp/diagnostico?clave=c2"), env, ctx)).json();
  const h = r.ultimasDecisiones.find((e) => e.herramientas).herramientas.join(" | ");
  assert.match(h, /cotizar_envio_colombia: FALLA \(tarifa\) en Medellín, Antioquia · Envia 401/);
  const sinToken = await ejecutar("cotizar_envio_colombia", { municipio: "Medellín", departamento: "Antioquia" }, nuevoEnv({ ENVIA_TOKEN: "" }), { registro: [] });
  assert.equal(sinToken.ok, false);
  const reg = []; await ejecutar("cotizar_envio_colombia", { municipio: "Medellín", departamento: "Antioquia" }, nuevoEnv({ ENVIA_TOKEN: "" }), { registro: reg });
  assert.match(reg[0], /FALLA \(configuracion\).*Falta ENVIA_TOKEN/);
  const depto = await ejecutar("cotizar_envio_colombia", { municipio: "Cali", departamento: "Vallecito" }, env);
  assert.match(depto.error, /No reconozco el departamento "Vallecito"/);
});

await prueba("diagnóstico con revisar=1 prueba el envío desde adentro del agente", async () => {
  const env = nuevoEnv({ SALUD_CLAVE: "c3" });
  const r = await (await worker.default.fetch(new Request("https://ingenieroespuelistico.com/api/whatsapp/diagnostico?clave=c3&revisar=1"), env, ctx)).json();
  assert.equal(r.configurado.ENVIA_TOKEN, true);
  assert.match(r.pruebaEnVivo.envio.colombia, /funciona: \$16\.000 a Medellín/);
  assert.ok(Array.isArray(r.pruebaEnVivo.envio.detalle));
});

/* ---------- Sistecrédito ---------- */
const envSTC = (extra = {}) => nuevoEnv({ STC_SUSCRIPCION: "sub-prueba", STC_TIENDA: "tienda1", STC_VENDEDOR: "vend1", STC_AMBIENTE: "Production", ...extra });
const CLIENTE_STC = { nombre: "Pedro Pérez Gómez", documento: "1110222333", celular: "+573001112233", correo: "pedro@correo.co", departamento: "Antioquia", ciudad: "Medellín", direccion: "Cra 1 # 2-3" };
const pedidoSTC = (env, cambios = {}) => worker.default.fetch(new Request("https://ingenieroespuelistico.com/api/pedido", {
  method: "POST", headers: { "content-type": "application/json", Origin: "https://ingenieroespuelistico.com", "CF-Connecting-IP": "181.1.2.3" },
  body: JSON.stringify({ pedido: [{ producto: "acrilica", medida: 40, presentacion: "bolsa", cantidad: 24 }], pago: "sistecredito", acepto: true, cliente: CLIENTE_STC, ...cambios }) }), env, ctx);
const avisoSTC = (env, cuerpo) => worker.default.fetch(new Request("https://ingenieroespuelistico.com/api/sistecredito/confirmacion", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(cuerpo) }), env, ctx);
const estadoSTC = (env, id, pedido) => worker.default.fetch(new Request(`https://ingenieroespuelistico.com/api/estado?stc=${id}&pedido=${pedido}`), env, ctx);
const pedidoGuardado = async (env, id) => JSON.parse(await env.PEDIDOS.get(`pedido:${id}`));
const crearSTC = () => llamadas.find((l) => l.url === "https://api.credinet.co/pay/create");

await prueba("Sistecrédito: crea la transacción, espera el enlace y deja el pedido por pagar", async () => {
  const env = envSTC();
  const r = await (await pedidoSTC(env)).json();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(r.url, /^https:\/\/pagos\.sistecredito\.prueba\/c\//, "lleva al cliente al enlace que dio Sistecrédito");
  const c = crearSTC(), b = JSON.parse(c.cuerpo);
  assert.equal(b.invoice, r.pedido.replace(/-/g, ""), "la factura va sin guiones"); assert.equal(b.value, r.total); assert.equal(b.currency, "COP");
  assert.equal(b.description, `Pedido ${r.pedido.replace(/-/g, "")} Ingeniero Espuelistico`);
  assert.deepEqual(b.paymentMethod, { paymentMethodId: 2, bankCode: 1, userType: 0 });
  assert.equal(b.sandbox.isActive, false);
  assert.equal(b.urlConfirmation, "https://ingenieroespuelistico.com/api/sistecredito/confirmacion");
  assert.equal(b.urlResponse, "https://ingenieroespuelistico.com/gracias.html");
  assert.equal(b.methodConfirmation, "POST");
  assert.deepEqual(b.client, { docType: "CC", document: "1110222333", name: "Pedro", lastName: "Pérez Gómez", email: "pedro@correo.co", indCountry: "57",
    phone: "3001112233", country: "co", city: "Medellín", address: "Cra 1 # 2-3", ipAddress: "181.1.2.3" });
  assert.equal(c.cabeceras.SCOrigen, "Production"); assert.equal(c.cabeceras.country, "co");
  assert.equal(c.cabeceras.ApplicationKey, "tienda1"); assert.equal(c.cabeceras.ApplicationToken, "vend1"); assert.equal(c.cabeceras["Ocp-Apim-Subscription-Key"], "sub-prueba");
  const p = await pedidoGuardado(env, r.pedido);
  assert.equal(p.metodo, "sistecredito"); assert.equal(p.etapa, "por_pagar"); assert.ok(p.stcId); assert.equal(p.total, r.total);
  assert.ok(await env.PEDIDOS.get(`abierto:${r.pedido}`), "queda como carrito abierto hasta que pague");
});

await prueba("Sistecrédito: el aviso se verifica consultando la transacción; aprobado → por despachar y un aviso por Telegram", async () => {
  const env = envSTC();
  const r = await (await pedidoSTC(env)).json();
  const id = (await pedidoGuardado(env, r.pedido)).stcId;
  // Aviso que dice "Approved" pero Sistecrédito aún no lo aprueba: no se marca nada
  llamadas = [];
  let a = await avisoSTC(env, { _id: id, invoice: r.pedido, transactionStatus: "Approved", value: r.total });
  assert.equal(a.status, 200);
  assert.ok(llamadas.some((l) => l.url.includes("GetTransactionResponse")), "consulta la transacción antes de creer el aviso");
  assert.equal((await pedidoGuardado(env, r.pedido)).etapa, "por_pagar"); assert.equal(telegrams().length, 0);
  // Transacción que no existe: se ignora (sin reintentos)
  a = await avisoSTC(env, { _id: "ffffffffffffffffffffffff", invoice: r.pedido, transactionStatus: "Approved" });
  assert.equal(a.status, 200);
  // Sistecrédito aprueba
  Object.assign(stc.tx.get(id), { transactionStatus: "Approved", paymentMethodResponse: { statusResponse: "Approved", authorizationCode: "A77" } });
  a = await avisoSTC(env, { _id: id, invoice: r.pedido, transactionStatus: "Approved" });
  assert.equal(a.status, 200);
  const p = await pedidoGuardado(env, r.pedido);
  assert.equal(p.etapa, "por_despachar"); assert.equal(p.pagos[0].medio, "sistecredito"); assert.equal(p.pagos[0].estado, "approved");
  assert.match(p.historial.at(-1).texto, /^Sistecrédito: pago/);
  assert.equal(telegrams().length, 1);
  assert.match(telegrams()[0], /PAGO APROBADO · SISTECRÉDITO/); assert.match(telegrams()[0], /autorización A77/); assert.ok(!/PRUEBA/.test(telegrams()[0]));
  await avisoSTC(env, { _id: id, invoice: r.pedido, transactionStatus: "Approved" });
  assert.equal(telegrams().length, 1, "no repite el aviso");
  assert.equal(await env.PEDIDOS.get(`abierto:${r.pedido}`), null, "ya no es carrito abandonado");
});

await prueba("Sistecrédito: página de gracias, ambiente de pruebas y valor distinto", async () => {
  const env = envSTC({ STC_AMBIENTE: "Staging", SALUD_CLAVE: "c9" });
  const r = await (await pedidoSTC(env)).json();
  assert.deepEqual(JSON.parse(crearSTC().cuerpo).sandbox, { isActive: false, status: "Approved" }, "sin STC_SIMULAR, la transacción de Staging no es simulada");
  assert.equal(crearSTC().cabeceras.SCOrigen, "Staging");
  const id = (await pedidoGuardado(env, r.pedido)).stcId;
  let e = await (await estadoSTC(env, id, r.pedido)).json();
  assert.equal(e.estado, "pending", "mientras Sistecrédito no confirma");
  stc.tx.get(id).transactionStatus = "Approved";
  e = await (await estadoSTC(env, id, r.pedido)).json();
  assert.equal(e.ok, true); assert.equal(e.estado, "approved"); assert.equal(e.total, r.total); assert.equal(e.medio, "sistecredito");
  assert.ok(e.resumen.productos.length, "muestra el resumen del pedido");
  assert.match(telegrams()[0], /PRUEBA \(ambiente Staging\)/);
  assert.equal((await estadoSTC(env, id, "IE-20261201-AAAAAA")).status, 404, "otro pedido no puede ver este pago");
  const salud = await (await worker.default.fetch(new Request("https://ingenieroespuelistico.com/api/salud?clave=c9"), env, ctx)).json();
  assert.equal(salud.sistecredito, "Staging"); assert.equal(salud.secretos.STC_SUSCRIPCION, true);
  // Si Sistecrédito aprueba un valor distinto al del pedido: no se marca pagado y se avisa
  reiniciar();
  const env2 = envSTC();
  const r2 = await (await pedidoSTC(env2)).json();
  const id2 = (await pedidoGuardado(env2, r2.pedido)).stcId;
  Object.assign(stc.tx.get(id2), { transactionStatus: "Approved", value: r2.total - 1000 });
  await avisoSTC(env2, { _id: id2, invoice: r2.pedido });
  assert.equal((await pedidoGuardado(env2, r2.pedido)).etapa, "por_pagar");
  assert.match(telegrams()[0], /VALOR DISTINTO/);
});

await prueba("Sistecrédito: si no abre, el cliente ve un mensaje claro y no queda pedido", async () => {
  const env = envSTC();
  stc.crear = { estado: 400, cuerpo: { errorCode: 738, message: "738 - Ya existe una transacción activa para esta factura", data: null } };
  let res = await pedidoSTC(env), r = await res.json();
  assert.equal(res.status, 502); assert.match(r.error, /Ya hay una solicitud de pago en curso/);
  stc.crear = null;
  stc.alConsultar = (t) => Object.assign(t, { transactionStatus: "Rejected", paymentMethodResponse: { statusResponse: "Rejected", codeResponse: "802", description: "Valor menor al mínimo" } });
  res = await pedidoSTC(env); r = await res.json();
  assert.equal(res.status, 502); assert.match(r.error, /menor al mínimo que financia Sistecrédito/);
  assert.equal((await env.PEDIDOS.list({ prefix: "pedido:" })).keys.length, 0, "no se guarda pedido sin enlace de pago");
  res = await pedidoSTC(nuevoEnv());
  assert.equal(res.status, 503, "sin claves en Cloudflare no se ofrece");
  r = await (await pedidoSTC(env, { cliente: { ...CLIENTE_STC, correo: "" } })).json();
  assert.match(r.error, /escribe tu correo/);
  r = await (await pedidoSTC(env, { cliente: { ...CLIENTE_STC, documento: "CE12345" } })).json();
  assert.match(r.error, /número de cédula/);
});

await prueba("Sistecrédito: si el aviso no llega, la tarea programada lo registra; si no pagó, el aviso de carrito dice por qué", async () => {
  const programada = async (env) => { const t = []; await worker.default.scheduled({ cron: "*/20 * * * *" }, env, { waitUntil: (p) => t.push(p) }); await Promise.all(t); };
  const env = envSTC();
  const r = await (await pedidoSTC(env)).json();
  const id = (await pedidoGuardado(env, r.pedido)).stcId;
  stc.tx.get(id).transactionStatus = "Approved";
  await env.PEDIDOS.put(`abierto:${r.pedido}`, "1", { metadata: { f: new Date(Date.now() - 20 * 60000).toISOString(), c: CLIENTE_STC.celular } });
  await programada(env);
  assert.equal((await pedidoGuardado(env, r.pedido)).etapa, "por_despachar");
  assert.match(telegrams()[0], /PAGO APROBADO · SISTECRÉDITO/);
  reiniciar();
  const env2 = envSTC();
  const r2 = await (await pedidoSTC(env2)).json();
  const id2 = (await pedidoGuardado(env2, r2.pedido)).stcId;
  stc.tx.get(id2).transactionStatus = "Abandoned";
  await env2.PEDIDOS.put(`abierto:${r2.pedido}`, "1", { metadata: { f: new Date(Date.now() - 70 * 60000).toISOString(), c: CLIENTE_STC.celular } });
  await programada(env2);
  const p2 = await pedidoGuardado(env2, r2.pedido);
  assert.equal(p2.etapa, "por_pagar"); assert.equal(p2.pagos[0].detalle, "Abandoned");
  assert.match(telegrams()[0], /CARRITO SIN PAGAR/); assert.match(telegrams()[0], /Sistecrédito \(a cuotas\)/);
  assert.match(telegrams()[0], /abandonó la solicitud de crédito/);
});

await prueba("Sistecrédito: la revisión de Conexiones dice exactamente qué falla", async () => {
  const { probarSistecredito } = await import("../servidor/sistecredito.js");
  const claves = { STC_SUSCRIPCION: "0123456789abcdef0123456789abcdef", STC_TIENDA: "5e7221b6f73461000132f8ac", STC_VENDEDOR: "5e57e53d8544f80001acce22" };
  let r = await probarSistecredito({});
  assert.equal(r.ok, false); assert.match(r.error, /Faltan claves en Cloudflare/); assert.match(r.error, /falta STC_SUSCRIPCION/);
  r = await probarSistecredito({ ...claves, STC_TIENDA: '"5e7221b6f73461000132f8ac"' });
  assert.match(r.error, /STC_TIENDA tiene comillas/); assert.match(r.claves, /STC_TIENDA: 26/);
  r = await probarSistecredito({ ...claves, STC_VENDEDOR: "vendorId: 5e57e53d8544f80001acce22" });
  assert.match(r.error, /STC_VENDEDOR tiene comillas, llaves o espacios/);
  r = await probarSistecredito({ ...claves, STC_TIENDA: claves.STC_VENDEDOR });
  assert.match(r.error, /son iguales/);
  r = await probarSistecredito({ ...claves, STC_AMBIENTE: "pruebas" });
  assert.match(r.error, /debe ser Staging o Production/);
  assert.equal(llamadas.filter((l) => l.url.includes("credinet")).length, 0, "con claves mal pegadas no se llama a Sistecrédito");
  stc.clavesMalas = true;
  r = await probarSistecredito({ ...claves, STC_AMBIENTE: "Staging" });
  assert.equal(r.ok, false); assert.match(r.error, /rechazó la consulta \(HTTP 401: Access denied due to invalid subscription key/); assert.match(r.error, /Ocp-Apim-Subscription-Key del ambiente Staging/);
  stc.clavesMalas = false;
  r = await probarSistecredito({ ...claves, STC_AMBIENTE: "Staging" });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.match(r.prueba, /transacción simulada creada/);
  const b = JSON.parse(crearSTC().cuerpo);
  assert.deepEqual(b.sandbox, { isActive: true, status: "Approved" }, "en pruebas la transacción es simulada"); assert.match(b.invoice, /^PRUEBA[0-9A-Z]+$/);
  llamadas = [];
  r = await probarSistecredito({ ...claves, STC_AMBIENTE: "Production" });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.ok(!crearSTC(), "en producción no crea transacciones"); assert.match(r.prueba, /claves y tienda aceptadas/);
  // Claves de producción usadas en Staging: la pasarela no encuentra la tienda (HTTP 685)
  stc.sinConfiguracion = true;
  r = await probarSistecredito({ ...claves, STC_AMBIENTE: "Staging" });
  assert.equal(r.ok, false); assert.match(r.error, /HTTP 685: ImpossibleToRetrieveConfiguration error code: 601/);
  assert.match(r.error, /no encuentra tu tienda en el ambiente Staging/); assert.match(r.error, /STC_AMBIENTE debe ser Production/);
  stc.sinConfiguracion = false;
  // En producción, con STC_SIMULAR y la opción aún oculta, crea una transacción SIMULADA
  llamadas = [];
  r = await probarSistecredito({ ...claves, STC_AMBIENTE: "Production", STC_SIMULAR: "Approved" }, { oculto: true });
  assert.equal(r.ok, true); assert.deepEqual(JSON.parse(crearSTC().cuerpo).sandbox, { isActive: true, status: "Approved" });
  llamadas = [];
  r = await probarSistecredito({ ...claves, STC_AMBIENTE: "Production", STC_SIMULAR: "Approved" }, { oculto: false });
  assert.ok(!crearSTC(), "con la opción visible a clientes, en producción nunca simula");
  // En la tienda, el error trae una referencia para saber qué pasó
  stc.clavesMalas = true;
  const res = await pedidoSTC(envSTC()); const e = await res.json();
  assert.equal(res.status, 502); assert.match(e.error, /\(ref\. 401\)/);
});

await prueba("Sistecrédito: prueba simulada en producción mientras la opción está oculta (nunca queda por despachar)", async () => {
  const { Tienda } = await import("../servidor/catalogo.generado.js");
  const activoOriginal = Tienda.SISTECREDITO.activo;
  Tienda.SISTECREDITO.activo = false; // opción oculta: se puede simular
  try {
  const env = envSTC({ STC_SIMULAR: "Approved", SALUD_CLAVE: "c9" });
  const r = await (await pedidoSTC(env)).json();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(JSON.parse(crearSTC().cuerpo).sandbox, { isActive: true, status: "Approved" });
  const factura = r.pedido.replace(/-/g, "");
  assert.match(r.url, new RegExp(`^https://ingenieroespuelistico\\.com/gracias\\.html\\?paymentRef=[0-9a-f]{24}&transactionId=simulada&orderId=${factura}$`), "sin página de Sistecrédito, va directo a gracias");
  const p = await pedidoGuardado(env, r.pedido);
  assert.equal(p.stcSimulado, "Approved");
  const e = await (await estadoSTC(env, p.stcId, r.pedido)).json();
  assert.equal(e.estado, "approved"); assert.equal(e.simulado, true);
  const p2 = await pedidoGuardado(env, r.pedido);
  assert.equal(p2.etapa, "cancelado", "una simulación nunca queda por despachar"); assert.equal((p2.pagos || []).length, 0);
  assert.match(p2.historial.at(-1).texto, /PRUEBA SIMULADA/);
  assert.equal(telegrams().length, 1); assert.match(telegrams()[0], /PRUEBA SIMULADA · SISTECRÉDITO/); assert.match(telegrams()[0], /no despaches/);
  assert.equal(await env.PEDIDOS.get(`abierto:${r.pedido}`), null);
  await avisoSTC(env, { _id: p.stcId, invoice: factura });
  assert.equal(telegrams().length, 1, "no repite el aviso");
  // Con la opción visible a todos los clientes, STC_SIMULAR se ignora en producción
  reiniciar();
  Tienda.SISTECREDITO.activo = true;
  try {
    const r2 = await (await pedidoSTC(envSTC({ STC_SIMULAR: "Approved" }))).json();
    assert.equal(r2.ok, true); assert.equal(JSON.parse(crearSTC().cuerpo).sandbox.isActive, false);
    assert.match(r2.url, /^https:\/\/pagos\.sistecredito\.prueba\//);
  } finally { Tienda.SISTECREDITO.activo = false; }
  } finally { Tienda.SISTECREDITO.activo = activoOriginal; }
});

await prueba("Telegram: la revisión de Conexiones envía un mensaje de prueba y dice a qué chat llegó o por qué no", async () => {
  const env = nuevoEnv({ ADMIN_CLAVE: "clave-admin-larga-1234567890" });
  let c = (await app(env, "conexiones")).conexiones.telegram;
  assert.equal(c.ok, true, JSON.stringify(c)); assert.equal(c.bot, "espuelas_avisos_bot"); assert.equal(c.chat, "Alexander");
  assert.match(telegrams().at(-1), /Prueba de conexión desde la app de pedidos/);
  const prueba = JSON.parse(llamadas.filter((l) => l.url.endsWith("/sendMessage")).at(-1).cuerpo);
  assert.equal(prueba.disable_notification, true, "el mensaje de prueba no suena");
  tgFalla = { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" };
  c = (await app(env, "conexiones")).conexiones.telegram;
  assert.equal(c.ok, false); assert.match(c.error, /bot was blocked by the user/); assert.match(c.error, /toca Iniciar/);
  tgFalla = { ok: false, error_code: 400, description: "Bad Request: group chat was upgraded to a supergroup chat", parameters: { migrate_to_chat_id: -1001234567890 } };
  c = (await app(env, "conexiones")).conexiones.telegram;
  assert.match(c.error, /TELEGRAM_CHAT_ID = -1001234567890/);
  tgFalla = { ok: false, error_code: 400, description: "Bad Request: chat not found" };
  c = (await app(env, "conexiones")).conexiones.telegram;
  assert.match(c.error, /chat not found/); assert.match(c.error, /escríbele \/start/);
  tgFalla = null;
  c = (await app({ ...env, TELEGRAM_CHAT_ID: "" }, "conexiones")).conexiones.telegram;
  assert.match(c.error, /no está conectado/);
});

await prueba("Telegram: el chat conectado desde la app no se pierde al publicar y el cambio de grupo se arregla solo", async () => {
  const env = nuevoEnv({ ADMIN_CLAVE: "clave-admin-larga-1234567890", TELEGRAM_CHAT_ID: "" });
  // sin mensajes al bot: explica qué hacer
  tgUpdates = [];
  let r = await app(env, "conectar-telegram", {});
  assert.equal(r.ok, false); assert.match(r.error, /escriba \/start/);
  // el dueño le escribe /start al bot desde su chat nuevo
  tgUpdates = [{ update_id: 1, message: { text: "hola", chat: { id: 111, first_name: "Otro", type: "private" } } },
    { update_id: 2, message: { text: "/start", chat: { id: 7770001, first_name: "Alexander", type: "private" } } }];
  r = await app(env, "conectar-telegram", {});
  assert.equal(r.ok, true); assert.equal(r.id, "7770001"); assert.equal(r.chat, "Alexander");
  assert.equal(await env.PEDIDOS.get("telegram:chat"), "7770001");
  // los avisos van a ese chat aunque la variable de Cloudflare diga otro (como cuando una publicación la pisaba)
  llamadas = [];
  const env2 = { ...env, TELEGRAM_CHAT_ID: "8408950717" };
  await app(env2, "conexiones");
  assert.equal(JSON.parse(llamadas.filter((l) => l.url.endsWith("/sendMessage")).at(-1).cuerpo).chat_id, "7770001");
  // si el grupo cambia de número, se guarda el nuevo y el aviso se reintenta solo
  tgFalla = { ok: false, error_code: 400, description: "Bad Request: group chat was upgraded to a supergroup chat", parameters: { migrate_to_chat_id: -1009998887776 }, unaVez: true };
  llamadas = [];
  await env.PEDIDOS.put("telegram:chat", "-555");
  assert.equal(await worker._telegram(env2, "aviso de prueba"), true);
  const envios = llamadas.filter((l) => l.url.endsWith("/sendMessage")).map((l) => JSON.parse(l.cuerpo).chat_id);
  assert.deepEqual(envios, ["-555", "-1009998887776"]);
  assert.equal(await env.PEDIDOS.get("telegram:chat"), "-1009998887776");
  tgFalla = null; tgUpdates = [];
});

/* ---------- Productos solo por WhatsApp y notificaciones ---------- */
await prueba("Talía conoce las placas inteligentes y el combo navideño (y el combo vencido desaparece)", async () => {
  const { Tienda } = await import("../servidor/catalogo.generado.js");
  const env = nuevoEnv();
  historial = yaConversando("tiene placas inteligentes?");
  guion = [responder({ mensaje: "Placas inteligentes NFC:\n- 50 por *$210.000*\n- 100 por *$399.000*" })];
  await clienteEscribe(env);
  const sistema = alModelo()[0].system;
  assert.match(sistema, /Placas inteligentes NFC \(Placas con chip NFC; la app es totalmente gratis\): 50 por \$210\.000; 100 por \$399\.000\./);
  assert.match(sistema, /Contraentrega: el cliente solo paga el envío por adelantado/);
  assert.match(sistema, /Combo navideño: \$360\.000\. Incluye: 80 pares de espuelas en caja; 1 cera delgada; 2 docenas de patapioja sintética: 1 negra y 1 amarilla\. Condiciones: El cliente escoge la referencia de espuela que quiera \(cualquiera del catálogo\), solo en medida 40 líneas\. Envío: Gratis si paga por adelantado; si es contraentrega, el envío lo paga el cliente\. Válido hasta el 2026-12-31\./);
  assert.match(sistema, /si el cliente pide más información \(cómo funcionan, la app/i);
  assert.equal(telegrams().length, 0, "dar el precio no pasa el chat");
  // Combo con fecha vencida: Talía ya no lo ofrece
  reiniciar();
  const original = Tienda.VENTA_WHATSAPP.combos[0].hasta;
  Tienda.VENTA_WHATSAPP.combos[0].hasta = "2020-01-01";
  try {
    historial = yaConversando("precios?");
    guion = [responder({ mensaje: "Le manejamos 4 espuelas." })];
    await clienteEscribe(nuevoEnv());
    assert.ok(!/Combo navideño/.test(alModelo()[0].system));
  } finally { Tienda.VENTA_WHATSAPP.combos[0].hasta = original; }
});

// Descifra una notificación como lo hace el celular (RFC 8291), con HKDF de WebCrypto (independiente del servidor)
async function descifrarPush(cuerpo, uaPrivada, uaPublica, auth) {
  const b = new Uint8Array(cuerpo), te = new TextEncoder();
  const sal = b.slice(0, 16), rs = (b[16] << 24) | (b[17] << 16) | (b[18] << 8) | b[19], largo = b[20];
  const asPublica = b.slice(21, 21 + largo), cifrado = b.slice(21 + largo);
  const as = await crypto.subtle.importKey("raw", asPublica, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const compartido = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: as }, uaPrivada, 256));
  const hkdf = async (salt, ikm, info, n) => new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info },
    await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]), n * 8));
  const unir = (...p) => { const r = new Uint8Array(p.reduce((s, x) => s + x.length, 0)); let i = 0; for (const x of p) { r.set(x, i); i += x.length; } return r; };
  const ikm = await hkdf(auth, compartido, unir(te.encode("WebPush: info\0"), uaPublica, asPublica), 32);
  const cek = await hkdf(sal, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(sal, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const plano = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]), cifrado));
  let fin = plano.length - 1; while (plano[fin] === 0) fin--;
  assert.equal(plano[fin], 2, "delimitador del último registro");
  return { texto: new TextDecoder().decode(plano.slice(0, fin)), rs };
}

await prueba("Notificaciones: se activan en la app de pedidos y cada aviso llega cifrado y firmado al celular", async () => {
  const { b64u, deB64u } = await import("../servidor/notificaciones.js");
  const env = envSTC({ ADMIN_CLAVE: "clave-admin-larga-1234567890" });
  // Celular simulado: sus claves de suscripción
  const ua = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const uaPub = new Uint8Array(await crypto.subtle.exportKey("raw", ua.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const sub = { endpoint: "https://fcm.googleapis.com/fcm/send/celular-1", keys: { p256dh: b64u(uaPub), auth: b64u(auth) } };
  let r = await app(env, "push");
  assert.equal(r.ok, true); assert.match(r.publica, /^[A-Za-z0-9_-]{87}$/); assert.equal(r.dispositivos, 0);
  const publica = r.publica;
  assert.equal((await app(env, "push")).publica, publica, "la clave se crea una sola vez");
  r = await app(env, "push", { accion: "probar" });
  assert.equal(r.ok, false, "sin dispositivos no hay a quién enviar");
  r = await app(env, "push", { accion: "suscribir", sub: { ...sub, endpoint: "https://malo.example/x" } });
  assert.equal(r.ok, false, "solo servicios de notificaciones reales");
  r = await app(env, "push", { accion: "suscribir", sub, dispositivo: "Android" });
  assert.equal(r.ok, true);
  assert.equal((await app(env, `push?endpoint=${encodeURIComponent(sub.endpoint)}`)).esteActivo, true);

  // Notificación de prueba: firmada (VAPID) y cifrada (aes128gcm)
  llamadas = [];
  r = await app(env, "push", { accion: "probar" });
  assert.equal(r.enviados, 1);
  const envio = llamadas.find((l) => l.url === sub.endpoint);
  assert.equal(envio.cabeceras["Content-Encoding"], "aes128gcm"); assert.equal(envio.cabeceras.Urgency, "high"); assert.equal(envio.cabeceras.TTL, "86400");
  const [, jwt, k] = envio.cabeceras.Authorization.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.equal(k, publica);
  const [h, p, firma] = jwt.split(".");
  const clave = await crypto.subtle.importKey("raw", deB64u(k), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, clave, deB64u(firma), new TextEncoder().encode(`${h}.${p}`)), "firma VAPID válida");
  const reclamo = JSON.parse(new TextDecoder().decode(deB64u(p)));
  assert.equal(reclamo.aud, "https://fcm.googleapis.com"); assert.match(reclamo.sub, /^mailto:/); assert.ok(reclamo.exp > Date.now() / 1000);
  const prueba1 = await descifrarPush(envio.crudo, ua.privateKey, uaPub, auth);
  assert.equal(prueba1.rs, 4096);
  assert.match(JSON.parse(prueba1.texto).titulo, /Notificaciones activas/);

  // Un aviso real (pago aprobado) llega a Telegram y como notificación que abre el pedido en la app
  llamadas = [];
  const ped = await (await pedidoSTC(env)).json();
  const id = (await pedidoGuardado(env, ped.pedido)).stcId;
  stc.tx.get(id).transactionStatus = "Approved";
  await avisoSTC(env, { _id: id });
  assert.equal(telegrams().length, 1);
  const n = JSON.parse((await descifrarPush(llamadas.find((l) => l.url === sub.endpoint).crudo, ua.privateKey, uaPub, auth)).texto);
  assert.equal(n.titulo, "✅ PAGO APROBADO · SISTECRÉDITO (compra a cuotas)");
  assert.equal(n.url, `/admin/#pedido=${ped.pedido}`);
  assert.match(n.cuerpo, /Pagado: \$/); assert.ok(!/<b>|Abrir en la app/.test(n.cuerpo), "sin HTML ni el enlace de Telegram");

  // Un celular que ya no existe (410) se borra solo
  await app(env, "push", { accion: "suscribir", sub: { ...sub, endpoint: "https://fcm.googleapis.com/fcm/send/vencido-2" } });
  assert.equal((await app(env, "push")).dispositivos, 2);
  await app(env, "push", { accion: "probar" });
  assert.equal((await app(env, "push")).dispositivos, 1);
  // Desactivar
  await app(env, "push", { accion: "quitar", endpoint: sub.endpoint });
  assert.equal((await app(env, "push")).dispositivos, 0);
});

await prueba("Talía vende como asesora (opciones y fotos primero) y entrega a Alexander el cliente calificado cuando hace falta", async () => {
  const env = nuevoEnv({ ADMIN_CLAVE: "clave-app" });
  historial = yaConversando("cuanto vale la espuela negra?");
  guion = [responder({ mensaje: "La negra reforzada le queda en *$4.000* el par. ¿En qué medida la necesita y cuántos pares?" })];
  await clienteEscribe(env);
  const sistema = alModelo()[0].system;
  assert.match(sistema, /TU OBJETIVO: VENDER COMO UNA ASESORA DE CONFIANZA/);
  assert.match(sistema, /¿En cuál de estas \[espuelas\] está interesado\?/);
  assert.match(sistema, /Nunca la ofrezcas en el primer mensaje/);
  assert.match(sistema, /caliente[\s\S]*tibio[\s\S]*frio/);
  const herr = alModelo()[0].tools;
  const ag = herr.find((t) => t.name === "agendar_llamada");
  assert.deepEqual(ag.input_schema.required, ["nombre", "interes", "temperatura"]);
  assert.deepEqual(ag.input_schema.properties.temperatura.enum, ["caliente", "tibio", "frio"]);
  assert.ok(herr.find((t) => t.name === "responder").input_schema.properties.temperatura);
  assert.equal(telegrams().length, 0, "dar información no pasa el chat");

  // Sin agenda en línea: la solicitud llega con la calificación, lo que busca y la ciudad
  reiniciar();
  const a = await ejecutar("agendar_llamada", { nombre: "Pedro", preferencia: "hoy a las 3", interes: "negra reforzada en 40, unos 200 pares", ciudad: "Ibagué, Tolima", temperatura: "caliente" }, env, { tel: TEL, cid: CID, paisNombre: "Colombia", registro: [] });
  assert.equal(a.ok, true);
  assert.match(telegrams()[0], /SOLICITUD DE LLAMADA<\/b> \(WhatsApp\) · 🔥 Caliente[\s\S]*Busca: negra reforzada en 40, unos 200 pares[\s\S]*Ciudad: Ibagué, Tolima/);
  let it = (await app(env, "inicio")).bandeja.find((x) => x.tipo === "solicitud_llamada");
  assert.equal(it.temperatura, "caliente"); assert.match(it.resumen, /200 pares · Ciudad: Ibagué/);

  // Con Google Calendar: la calificación va en el título del evento, en el aviso y en Pendientes
  const par = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey("pkcs8", par.privateKey)).toString("base64")}\n-----END PRIVATE KEY-----\n`;
  const envC = nuevoEnv({ ADMIN_CLAVE: "clave-app", GOOGLE_CUENTA_SERVICIO: JSON.stringify({ client_email: "agenda@prueba.iam", private_key: pem }), GOOGLE_CALENDARIO: "cal@prueba" });
  ocupadoGoogle = [];
  const h = await ejecutar("horarios_llamada", {}, envC, { registro: [] });
  const b = await ejecutar("agendar_llamada", { nombre: "Luis", dia: h.horarios[0].dia, minutos: h.horarios[0].minutos, interes: "combo navideño", ciudad: "Medellín", temperatura: "Tibio" }, envC, { tel: "573004445566", cid: "conv9", paisNombre: "Colombia", registro: [] });
  assert.equal(b.confirmada, true);
  const ev = JSON.parse(llamadas.filter((l) => l.url.startsWith("https://www.googleapis.com/calendar/v3/calendars/")).at(-1).cuerpo);
  assert.match(ev.summary, /^📞🌤 Llamar a Luis/); assert.match(ev.description, /Cliente 🌤 Tibio[\s\S]*Productos de interés: combo navideño[\s\S]*Ciudad: Medellín/);
  assert.match(telegrams().at(-1), /LLAMADA AGENDADA<\/b> · 🌤 Tibio[\s\S]*Productos: combo navideño/);
  it = (await app(envC, "inicio")).bandeja.find((x) => x.tipo === "llamada");
  assert.equal(it.temperatura, "tibio");
});

await prueba("ceder con calificación: Telegram y Pendientes muestran qué tan listo está el cliente (y una calificación inventada se ignora)", async () => {
  const env = nuevoEnv({ ADMIN_CLAVE: "clave-app" });
  historial = yaConversando("no tengo tiempo de llamada, que me escriba");
  guion = [responder({ mensaje: "Listo, ya le paso el chat a Alexander para que le escriba por aquí.", ceder: true, motivo_cesion: "prefiere que le escriban", resumen: "100 pares blanca enteriza, Cali", temperatura: "caliente" })];
  await clienteEscribe(env);
  assert.match(telegrams()[0], /Te paso un cliente de WhatsApp<\/b> · 🔥 Caliente[\s\S]*prefiere que le escriban[\s\S]*100 pares blanca enteriza/);
  const it = (await app(env, "inicio")).bandeja.find((x) => x.tipo === "cedido");
  assert.equal(it.temperatura, "caliente");
  reiniciar();
  const env2 = nuevoEnv({ ADMIN_CLAVE: "clave-app" });
  historial = yaConversando("quiero hablar con alguien");
  guion = [responder({ mensaje: "Listo, ya le paso el chat a Alexander.", ceder: true, motivo_cesion: "pide hablar con Alexander", resumen: "sin detalle", temperatura: "<b>urgente</b>" })];
  await clienteEscribe(env2);
  assert.match(telegrams()[0], /Te paso un cliente de WhatsApp<\/b>\n/);
  assert.equal((await app(env2, "inicio")).bandeja.find((x) => x.tipo === "cedido").temperatura, "");
});

await prueba("Talía entiende antes de responder: pregunta si \"plásticas\" son espuelas o patapioja, y escribe en bloques limpios", async () => {
  const env = nuevoEnv({ SALUD_CLAVE: "c9" });
  historial = yaConversando("que tal las plasticas?");
  guion = [responder({ entendi: "pregunta por \"plásticas\": puede ser espuela o patapioja, hay que preguntar", mensaje: "¿Se refiere a las *espuelas* plásticas o a la *patapioja* sintética?" })];
  await clienteEscribe(env);
  const { system, tools } = alModelo()[0];
  assert.match(system, /ENTIENDE ANTES DE RESPONDER/);
  assert.match(system, /"plásticas", "de plástico", "sintéticas", "acrílicas": pueden ser las espuelas[\s\S]*patapioja sintética/);
  assert.match(system, /"las amarillas": espuela acrílica amarilla, patapioja amarilla o cera amarilla/);
  assert.match(system, /separa esos bloques con UNA línea en blanco/);
  assert.ok(!/Patapioja sintética \(plástica\)/.test(system), "la patapioja ya no se asocia sola con \"plástica\"");
  assert.match(system, /Le manejamos 4 espuelas \(precio por par\):\n\n- \*Acrílica amarilla\*/, "el ejemplo trae la línea en blanco");
  const resp = tools.find((t) => t.name === "responder").input_schema;
  assert.equal(Object.keys(resp.properties)[0], "entendi", "primero entiende, después escribe");
  assert.ok(resp.required.includes("entendi"));
  assert.equal(envios().length, 1); assert.match(envios()[0].message, /espuelas\* plásticas o a la \*patapioja/);
  const r = await (await worker.default.fetch(new Request("https://ingenieroespuelistico.com/api/whatsapp/diagnostico?clave=c9"), env, ctx)).json();
  assert.match(r.ultimasDecisiones.find((e) => e.herramientas).herramientas[0], /^entendió: pregunta por "plásticas"/);
  // Las líneas en blanco no cuentan para el límite de largo
  assert.equal(mensajeLargo("Le manejamos 4 espuelas:\n\n- a\n- b\n- c\n- d\n\nEsa es la información general.\n¿Le agendo una llamada?"), false);
});

await prueba("Talía recibe el día de la semana escrito (no lo calcula: un martes no puede decir que es domingo)", async () => {
  assert.equal(fechaCO(Date.parse("2026-12-16T02:47:00Z")), "martes 15 de diciembre de 2026, 9:47 p. m.");   // martes 9:47 p. m. en Colombia (ya es miércoles en UTC)
  assert.equal(fechaCO(Date.parse("2026-12-15T04:30:00Z")), "lunes 14 de diciembre de 2026, 11:30 p. m.");
  assert.equal(fechaCO(Date.parse("2026-12-13T17:05:00Z")), "domingo 13 de diciembre de 2026, 12:05 p. m.");
  assert.equal(fechaCO(Date.parse("2027-01-01T05:10:00Z")), "viernes 1 de enero de 2027, 12:10 a. m.");
  const env = nuevoEnv();
  historial = yaConversando("que dia despachan?");
  guion = [responder({ mensaje: "Despachamos de lunes a sábado." })];
  await clienteEscribe(env);
  const { system } = alModelo()[0];
  assert.ok(system.includes(`Hoy es ${fechaCO(Date.now())} (hora de Colombia)`));
  assert.match(system, /Mañana es (lunes|martes|miércoles|jueves|viernes|sábado|domingo) \d+ de [a-z]+\.\nPara decir qué día es hoy[\s\S]*nunca calcules tú el día de la semana/);
});

await prueba("país por número", async () => {
  assert.equal(paisPorNumero("+593 99 123 4567").iso, "EC"); assert.equal(paisPorNumero("+58 412 1234567").iso, "VE");
  assert.equal(paisPorNumero("+1 787 555 0000").iso, "PR"); assert.equal(paisPorNumero("+1 305 555 0000").iso, "");
});


/* ---------- dic 2026: Talía más humana (48 h, esperar, no repetir, idioma, jefe, fotos, monedas, seguimiento) ---------- */
const { esperaPara, pareceIncompleto, esAcuse, seParece, jefe, detectarIdioma, horaSeguimiento, horasHumano } = await import("../servidor/agente.js");

await prueba("48 h: si Alexander atendió el chat hace 30 horas, Talía no se mete; si fue hace 50, sí responde", async () => {
  assert.equal(horasHumano({}), 48); assert.equal(horasHumano({ AGENTE_HORAS_HUMANO: "24" }), 24);
  const env = nuevoEnv();
  historial = [
    { id: "h1", direction: "outgoing", message: "Listo don, ya le despacho", sentAt: new Date(Date.now() - 30 * 3600e3).toISOString(), metadata: { source: "whatsapp_business_app" } },
    { id: "h2", direction: "incoming", message: "buenas, y la guía?", sentAt: new Date().toISOString() }];
  await clienteEscribe(env);
  assert.equal(envios().length, 0, "30 h después de Alexander: no responde");
  assert.ok((await chat(env).st.get("humanoHasta")) > Date.now() + 47 * 3600e3, "queda en manos de Alexander 48 h");
  reiniciar();
  const env2 = nuevoEnv();
  historial = [
    { id: "h3", direction: "outgoing", message: "Listo don", sentAt: new Date(Date.now() - 50 * 3600e3).toISOString(), metadata: { source: "whatsapp_business_app" } },
    { id: "h4", direction: "incoming", message: "buenas, quiero más espuelas", sentAt: new Date().toISOString() }];
  guion = [responder({ mensaje: "Con gusto, ¿en cuál de estas está interesado?" })];
  await clienteEscribe(env2);
  assert.equal(envios().length, 1, "50 h después: Talía sí atiende");
  // Si Alexander escribe desde el celular, calla 48 h
  reiniciar();
  const env3 = nuevoEnv();
  await webhook(env3, evento("message.sent", { id: "m1", direction: "outgoing", text: "Hola don, ya lo atiendo", source: "whatsapp_business_app" }));
  const hasta = await chat(env3).st.get("humanoHasta");
  assert.ok(hasta > Date.now() + 47.9 * 3600e3 && hasta <= Date.now() + 48 * 3600e3);
});

await prueba("espera a que el cliente termine de escribir; si escribe mientras se arma la respuesta, la descarta", async () => {
  assert.equal(esperaPara({ text: "cuánto vale la negra en 40?" }), 12000);
  assert.equal(esperaPara({ text: "hola" }), 25000, "solo saludó: viene la pregunta detrás");
  assert.equal(esperaPara({ text: "quiero saber el precio de" }), 25000);
  assert.equal(esperaPara({ text: "", attachments: [{ type: "audio", payload: { voice: true } }] }), 25000);
  assert.equal(esperaPara({ text: "", attachments: [{ type: "image", url: "https://x/a.jpg" }] }), 25000);
  assert.ok(pareceIncompleto("buenas tardes")); assert.ok(!pareceIncompleto("me regala el precio de la blanca enteriza?"));
  const env = nuevoEnv();
  await webhook(env, evento("message.received", { text: "hola", sender: { phoneNumber: "+" + TEL } }));
  assert.ok(chat(env).st._a.alarma >= Date.now() + 24000, "la alarma espera más con un saludo solo");
  // El cliente manda otro mensaje mientras el modelo piensa → no se envía nada; se responde todo junto después
  reiniciar();
  const env2 = nuevoEnv();
  historial = yaConversando("cuánto vale la negra?");
  guion = [async () => {
    await webhook(env2, evento("message.received", { text: "en 40", sender: { phoneNumber: "+" + TEL }, sentAt: new Date(Date.now() + 1000).toISOString() }));
    return responder({ mensaje: "La negra reforzada vale $4.000 el par." });
  }];
  await clienteEscribe(env2);
  assert.equal(envios().length, 0, "no pisa al cliente");
  assert.ok(await chat(env2).st.get("pendiente"), "queda pendiente para responder todo junto");
  const d = await (await env2.CONVERSACIONES_WA.get("__diagnostico__").fetch("https://agente/diag/leer")).json();
  assert.match(d[0].decision, /descartada: el cliente siguió escribiendo/);
});

await prueba("no repite: un 'ok' o un emoji después de confirmar la llamada no se responde; y no reenvía el mismo mensaje", async () => {
  assert.ok(esAcuse("👍")); assert.ok(esAcuse("Listo, muchas gracias 🙏")); assert.ok(esAcuse("ok")); assert.ok(!esAcuse("100")); assert.ok(!esAcuse("si quiero 50"));
  assert.ok(seParece("Listo don, su llamada quedó agendada para mañana a las 9:00 a. m. con Alexander", "Listo don, su llamada quedó agendada mañana 9:00 a. m. con Alexander."));
  const env = nuevoEnv();
  historial = [
    { id: "r1", direction: "outgoing", message: "Listo don Pedro, su llamada quedó agendada para mañana a las 9:00 a. m.", sentVia: "api", sentAt: new Date(Date.now() - 60000).toISOString() },
    { id: "r2", direction: "incoming", message: "👍", sentAt: new Date().toISOString() }];
  await clienteEscribe(env);
  assert.equal(alModelo().length, 0, "ni siquiera le pregunta al modelo"); assert.equal(envios().length, 0);
  // Si el negocio había preguntado algo, el "ok" sí se tiene en cuenta (puede ser un sí)
  reiniciar();
  const env2 = nuevoEnv();
  historial = [
    { id: "r3", direction: "outgoing", message: "¿Le cotizo el envío a Cali?", sentVia: "api", sentAt: new Date(Date.now() - 60000).toISOString() },
    { id: "r4", direction: "incoming", message: "ok", sentAt: new Date().toISOString() }];
  guion = [responder({ mensaje: "Listo, ¿me regala su departamento?" })];
  await clienteEscribe(env2);
  assert.equal(envios().length, 1);
  // El modelo repite su último mensaje → se le devuelve; si insiste, no se envía nada
  reiniciar();
  const env3 = nuevoEnv();
  const ya = "Listo don Pedro, su llamada con mi jefe Alexander quedó agendada para mañana a las 9:00 a. m.";
  historial = [
    { id: "r5", direction: "outgoing", message: ya, sentVia: "api", sentAt: new Date(Date.now() - 60000).toISOString() },
    { id: "r6", direction: "incoming", message: "a esa hora estoy en la gallera", sentAt: new Date().toISOString() }];
  guion = [responder({ mensaje: ya }), responder({ mensaje: ya })];
  await clienteEscribe(env3);
  assert.match(alModelo()[1].messages.at(-1).content[0].content, /repite casi igual/);
  assert.equal(envios().length, 0, "no reenvía lo mismo");
  assert.match(alModelo()[0].messages[0].content, /Tus últimos mensajes en este chat \(NO los repitas/);
});

await prueba("mi jefe Alexander: siempre, en español, inglés y portugués", async () => {
  assert.equal(jefe("Ya le paso el chat a Alexander."), "Ya le paso el chat a mi jefe Alexander.");
  assert.equal(jefe("Alexander le confirma la hora."), "Mi jefe Alexander le confirma la hora.");
  assert.equal(jefe("Ya le paso este caso a mi jefe Alexander."), "Ya le paso este caso a mi jefe Alexander.", "no lo duplica");
  assert.equal(jefe("I'll tell Alexander.", "en"), "I'll tell my boss Alexander.");
  assert.equal(jefe("Vou falar com Alexander.", "pt"), "Vou falar com meu chefe Alexander.");
  const env = nuevoEnv();
  historial = yaConversando("me pueden llamar?");
  guion = [responder({ mensaje: "Claro, ya le paso este caso a Alexander.", ceder: true, motivo_cesion: "pide hablar con una persona" })];
  await clienteEscribe(env);
  assert.equal(envios()[0].message, "Claro, ya le paso este caso a mi jefe Alexander.");
  assert.ok(!/mi jefe/.test(telegrams()[0].split("El agente respondió")[0]), "los avisos a Alexander no cambian");
});

await prueba("idioma: responde en el del cliente y no vuelve al español por su cuenta", async () => {
  assert.equal(detectarIdioma("Hello, how much are the spurs?"), "en");
  assert.equal(detectarIdioma("Olá, quanto custa o frete para o Brasil?"), "pt");
  assert.equal(detectarIdioma("hola cuánto valen las espuelas"), "es");
  const env = nuevoEnv();
  historial = [{ id: "i1", direction: "incoming", message: "Hi, how much are the spurs?", sentAt: new Date().toISOString() }];
  guion = [responder({ mensaje: "We have 4 spurs. Which of these spurs are you interested in?", idioma: "en" })];
  await clienteEscribe(env);
  assert.match(envios()[0].message, /^Good (morning|afternoon|evening) my friend, this is \*Talía\* 👩‍💼, my boss Alexander's virtual assistant \(AI\)\.\n\nWe have 4 spurs/);
  assert.equal((await chat(env).st.get("perfil")).idioma, "en", "recuerda el idioma");
  // Siguiente mensaje: el cliente manda un emoji ambiguo; el modelo intenta volver al español → se le devuelve
  llamadas = [];
  historial.push({ id: "i2", direction: "outgoing", message: envios.length ? "We have 4 spurs" : "", sentVia: "api", sentAt: new Date(Date.now() - 5000).toISOString() },
    { id: "i3", direction: "incoming", message: "and the black one in 40? 50 pairs", sentAt: new Date().toISOString() });
  guion = [responder({ mensaje: "Claro que sí, la negra en 40 le queda en $4.000 el par.", idioma: "es" }),
    responder({ mensaje: "Sure, the black one in size 40 is $4,000 per pair. Which city should we ship it to?", idioma: "en" })];
  await clienteEscribe(env);
  assert.match(alModelo()[0].messages[0].content, /Idioma de la conversación: inglés\. Escribe TODO el mensaje en inglés/);
  assert.match(alModelo()[1].messages.at(-1).content[0].content, /la conversación es en inglés/);
  assert.match(envios()[0].message, /^Sure, the black one/);
  // Portugués: textos fijos (audio que no se pudo escuchar) en el idioma guardado
  reiniciar();
  const env2 = nuevoEnv({ AI: { run: async () => ({ text: "" }) } });
  await chat(env2 === env2 ? env2 : env2); // crea el chat
  env2.CONVERSACIONES_WA.get(CID); await chat(env2).st.put("perfil", { idioma: "pt", respuestasAgente: 2 });
  historial = [{ id: "i4", direction: "outgoing", message: "Qual você prefere?", sentVia: "api", sentAt: new Date(Date.now() - 60000).toISOString() },
    { id: "i5", direction: "incoming", message: "", attachments: [{ type: "audio", url: "https://media.prueba/a.ogg", payload: { voice: true } }], sentAt: new Date().toISOString() }];
  await webhook(env2, evento("message.received", { text: "", attachments: historial[1].attachments, sender: { phoneNumber: "+5511999998888" }, sentAt: historial[1].sentAt }));
  await chat(env2).obj.alarm();
  assert.match(envios()[0].message, /não consegui ouvir o seu áudio[\s\S]*meu chefe Alexander/);
});

await prueba("ve las fotos del cliente y las compara con el catálogo (ya no dice que no puede verlas)", async () => {
  const env = nuevoEnv();
  historial = yaConversando("cuanto vale esta?");
  historial[1].attachments = [{ type: "image", url: "https://media.prueba/foto1.jpg" }];
  guion = [responder({ mensaje: "Esa es nuestra *Blanca enteriza*. ¿En qué medida y cuántos pares?" })];
  await webhook(env, evento("message.received", { text: "cuanto vale esta?", attachments: historial[1].attachments, sender: { phoneNumber: "+" + TEL }, sentAt: historial[1].sentAt }));
  await chat(env).obj.alarm();
  const c = alModelo()[0].messages[0].content;
  assert.ok(Array.isArray(c), "el mensaje al modelo lleva imágenes");
  const img = c.filter((b) => b.type === "image");
  assert.equal(img[0].source.type, "base64"); assert.equal(img[0].source.media_type, "image/jpeg");
  assert.ok(img.some((b) => b.source.type === "url" && b.source.url === "https://ingenieroespuelistico.com/fotos/blanca-enteriza/1.jpg"), "fotos de referencia del catálogo");
  assert.match(c[0].text, /\[FOTO del cliente n\.º 1: la ves adjunta abajo\]/);
  assert.match(c[0].text, /El cliente mandó 1 foto\(s\)/);
  assert.match(alModelo()[0].system, /Tú SÍ ves las fotos del cliente/);
  assert.equal(envios().length, 1); assert.equal(telegrams().length, 0, "no pasa el chat por una foto");
  // Si el modelo no puede abrir una foto de referencia (400), se intenta solo con la del cliente
  reiniciar();
  const env2 = nuevoEnv();
  historial = yaConversando("y esta?");
  historial[1].attachments = [{ type: "image", url: "https://media.prueba/foto2.jpg" }];
  guion = [{ estado: 400, cuerpo: { error: { message: "Could not process image" } } }, responder({ mensaje: "Es la *Negra enteriza*." })];
  await clienteEscribe(env2);
  assert.ok(!alModelo()[1].messages[0].content.some((b) => b.type === "image" && b.source.type === "url"));
  assert.equal(envios()[0].message, "Es la *Negra enteriza*.");
});

await prueba("seguimiento: apagado por defecto; encendido, retoma una vez dentro de las 24 h y entre 9 a. m. y 8 p. m.", async () => {
  // Hora: lo más tarde posible dentro de ~21 h, en horario
  const t = Date.parse("2026-12-15T15:00:00Z"); // martes 10:00 a. m. Colombia
  const h = horaSeguimiento(t, t);
  assert.equal(h, t + 9.75 * 3600e3, "21 h caen a las 7:00 a. m.: se adelanta a las 7:45 p. m. del mismo día");
  assert.equal(horaSeguimiento(Date.parse("2026-12-19T15:00:00Z"), Date.parse("2026-12-19T15:00:00Z")) > 0, true);
  // Apagado: no programa nada
  const env = nuevoEnv();
  historial = yaConversando("cuanto valen 50 pares de la blanca?");
  guion = [responder({ mensaje: "50 pares le quedan en $200.000. ¿A qué ciudad se las enviamos?", seguimiento: true })];
  await clienteEscribe(env);
  assert.equal(await chat(env).st.get("seguimiento"), undefined);
  // Encendido: programa, y al sonar la alarma escribe un solo mensaje
  reiniciar();
  const env2 = nuevoEnv({ AGENTE_SEGUIMIENTO: "si" });
  historial = yaConversando("cuanto valen 50 pares de la blanca?");
  guion = [responder({ mensaje: "50 pares le quedan en $200.000. ¿A qué ciudad se las enviamos?", seguimiento: true })];
  await clienteEscribe(env2);
  const seg = await chat(env2).st.get("seguimiento");
  assert.ok(seg && seg.en > Date.now(), "queda programado");
  assert.equal(chat(env2).st._a.alarma, seg.en, "la alarma queda para la hora del seguimiento");
  // Simula que llegó la hora: el último mensaje es de Talía y el cliente no volvió
  historial.push({ id: envios().length ? "wamid.AG1" : "x", direction: "outgoing", message: "50 pares le quedan en $200.000. ¿A qué ciudad se las enviamos?", sentVia: "api", sentAt: new Date().toISOString() });
  llamadas = [];
  guion = [responder({ mensaje: "Don Pedro, ¿pudo mirar lo de las 50 blancas? Si me dice su ciudad le cotizo el envío." })];
  const ahoraReal = Date.now;
  Date.now = () => seg.en + 1000; // llegó la hora del seguimiento (siempre en horario)
  try { await chat(env2).obj.alarm(); } finally { Date.now = ahoraReal; }
  assert.match(alModelo()[0].messages[0].content, /SEGUIMIENTO: el cliente no ha vuelto a escribir/);
  assert.equal(envios().length, 1);
  assert.equal((await chat(env2).st.get("perfil")).seguimientos.length, 1, "uno solo por semana");
  assert.equal(await chat(env2).st.get("seguimiento"), undefined, "no programa otro desde un seguimiento");
  // Si el cliente escribe, el seguimiento se cancela
  await chat(env2).st.put("seguimiento", { ...seg });
  await webhook(env2, evento("message.received", { text: "ya le digo", sender: { phoneNumber: "+" + TEL } }));
  assert.equal(await chat(env2).st.get("seguimiento"), undefined);
});

/* ---------- Facebook: Messenger y comentarios ---------- */
const PSID = "5730011122334455".slice(0, 15); // solo números y empieza por 57: parece un celular, pero no lo es
const messenger = (m = {}) => { const e = evento("message.received", { platform: "facebook", sender: { id: PSID, name: "Pedro Gallero" }, ...m }); e.conversation.participantId = PSID; return e; };
let nCom = 0;
const comentario = (c = {}, extra = {}) => { const id = "com" + (++nCom); return { id: "evc" + nCom, event: "comment.received", timestamp: new Date().toISOString(),
  comment: { id, postId: "post1", platformPostId: "p_1", platform: "facebook", text: "Precio por favor", author: { id: "autor" + nCom, name: "José Pérez", isOwnAccount: false }, createdAt: new Date().toISOString(), isReply: false, parentCommentId: null, ...c },
  post: { id: "post1", platformPostId: "p_1", content: "Espuelas", imageUrl: null, permalink: "https://facebook.com/x/1" }, account: { id: "fb1", accountId: "fb1", platform: "facebook", username: "Ingeniero Espuelístico" }, ...extra }; };
const fichaCom = (x) => ({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify({ tipo: "interes", motivo: "pide precio", respuesta_publica: "Claro que sí mi amigo, con mucho gusto.", mensaje_privado: "¿Qué medida busca y de qué ciudad escribe?", ...x }) }] });
const comentados = () => llamadas.filter((l) => l.url.includes("/inbox/comments/")).map((l) => ({ url: l.url, ...JSON.parse(l.cuerpo) }));
const sonar = (env) => env.CONVERSACIONES_WA._inst.get("__comentarios__").obj.alarm();
const doCom = (env) => env.CONVERSACIONES_WA._inst.get("__comentarios__");

await prueba("Facebook apagado por defecto: ni Messenger ni comentarios hacen nada", async () => {
  const env = nuevoEnv();
  assert.equal((await webhook(env, messenger({ text: "hola" }))).status, 200);
  assert.equal((await webhook(env, comentario())).status, 200);
  await webhook(nuevoEnv({ AGENTE_MESSENGER: "si", AGENTE_COMENTARIOS: "si", AGENTE_ACTIVO: "no" }), comentario());
  const ig = nuevoEnv({ AGENTE_MESSENGER: "si", AGENTE_COMENTARIOS: "si" });
  await webhook(ig, messenger({ platform: "instagram", text: "hola" })); await webhook(ig, comentario({ platform: "instagram" }));
  assert.equal(env.CONVERSACIONES_WA._inst.size + ig.CONVERSACIONES_WA._inst.size, 0);
  assert.equal(llamadas.length, 0);
});

await prueba("Messenger: el id de Facebook no se toma como teléfono; sin asteriscos; tarjeta con canal", async () => {
  const env = nuevoEnv({ AGENTE_MESSENGER: "si" });
  guion = [responder({ mensaje: "Buenos días mi amigo, le habla Talía, la asistente virtual (IA) de mi jefe Alexander.\n\n- *Negra reforzada*\n\n¿De qué ciudad y país me escribe?", ceder: true, motivo_cesion: "prueba" })];
  await webhook(env, messenger({ text: "precio?" }));
  await chat(env).obj.alarm();
  assert.equal(envios().length, 1); assert.ok(!envios()[0].message.includes("*"), envios()[0].message);
  const pedido = JSON.stringify(alModelo()[0]);
  assert.match(pedido, /ESTE CHAT ES POR MESSENGER/); assert.match(pedido, /no se sabe: pregúntaselo antes de dar precios/); assert.ok(!pedido.includes(PSID));
  assert.ok(alModelo()[0].tools.some((t) => t.name === "datos_cliente"));
  assert.match(telegrams()[0], /cliente de Messenger/); assert.ok(!telegrams()[0].includes("wa.me") && !telegrams()[0].includes(PSID));
  const { items } = await (await env.CONVERSACIONES_WA.get("__central__").fetch("https://agente/central/listar", { method: "POST", body: "{}" })).json();
  assert.equal(items[0].canal, "messenger"); assert.equal(items[0].tel, "");
});

await prueba("Messenger: guarda el país y el número que da el cliente y cotiza en su moneda", async () => {
  const env = nuevoEnv({ AGENTE_MESSENGER: "si" });
  guion = [usoHerramienta("t1", "datos_cliente", { pais: "CR", telefono: "8888 7777" }), usoHerramienta("t2", "cotizar_productos", { lineas: [{ producto: "x", cantidad: 1 }] }), responder({ mensaje: "Con gusto, le habla Talía (IA)." })];
  await webhook(env, messenger({ text: "soy de costa rica, 8888 7777" }));
  await chat(env).obj.alarm();
  assert.deepEqual(await chat(env).st.get("datosCliente"), { pais: "CR", tel: "50688887777" });
  assert.equal((await chat(env).st.get("perfil")).telefono, "50688887777");
  const dir = env.CONVERSACIONES_WA._inst.get("__central__");
  assert.ok(!dir || ![...dir.st._m.keys()].some((k) => k.startsWith("dir:")), "un número escrito a mano no entra al directorio de WhatsApp");
  assert.equal(numeroConIndicativo("300 111 2233", ""), "573001112233"); assert.equal(numeroConIndicativo("829 555 1234", "DO"), "18295551234");
  assert.equal(numeroConIndicativo("88887777", ""), ""); assert.equal(numeroConIndicativo("+506 8888 7777", ""), "50688887777");
  assert.ok(!(await ejecutar("datos_cliente", { pais: "CR" }, env, {})).ok, "en WhatsApp no aplica");
});

await prueba("Messenger en prueba: solo responde a la persona indicada", async () => {
  const env = nuevoEnv({ AGENTE_MESSENGER: "prueba", AGENTE_PRUEBA_FACEBOOK: "maría lópez" });
  await webhook(env, messenger({ text: "hola" })); assert.equal(chat(env).st._a.alarma, null);
  await webhook(env, messenger({ text: "hola", sender: { id: "9", name: "Maria  Lopez" } })); assert.ok(chat(env).st._a.alarma > Date.now(), "sin importar tildes ni mayúsculas");
});

await prueba("Messenger: el privado de un comentario no cuenta como Alexander; si él escribe, calla", async () => {
  const env = nuevoEnv({ AGENTE_MESSENGER: "si" });
  const sale = (m) => evento("message.sent", { platform: "facebook", text: "Hola", ...m });
  await webhook(env, sale({ sentVia: "api" })); assert.equal(await chat(env).st.get("humanoHasta"), undefined);
  await webhook(env, sale({ sentVia: null })); assert.ok((await chat(env).st.get("humanoHasta")) > Date.now());
});

await prueba("comentarios en borrador: no publica nada hasta que Alexander toca Publicar, y solo una vez", async () => {
  const env = nuevoEnv({ AGENTE_COMENTARIOS: "borrador" });
  guion = [fichaCom()];
  const c = comentario({ text: "Precio <b>por favor" });
  await webhook(env, c); await webhook(env, { ...c, id: "otro" }); // aviso repetido
  await sonar(env);
  assert.equal(alModelo().length, 1); assert.equal(alModelo()[0].tool_choice, undefined); assert.equal(comentados().length, 0);
  const tg = telegrams()[0]; assert.match(tg, /propuesta, sin publicar/); assert.match(tg, /&lt;b&gt;por favor/);
  const enlace = tg.match(/href="([^"]*aprobar[^"]*)"/)[1].replace(/&amp;/g, "&"), u = new URL(enlace);
  const html = await (await worker.default.fetch(new Request(enlace), env, ctx)).text();
  assert.match(html, /Publicar<\/button>/); assert.match(html, /&lt;b&gt;por favor/); assert.equal(comentados().length, 0, "abrir el enlace no publica");
  assert.equal((await worker.default.fetch(new Request(enlace.replace(/k=\w+/, "k=mala")), env, ctx)).status, 404);
  const enviar = () => worker.default.fetch(new Request(u.origin + u.pathname, { method: "POST", body: new URLSearchParams({ id: u.searchParams.get("id"), k: u.searchParams.get("k"), publica: "Texto corregido", privado: "Privado corregido", accion: "publicar" }) }), env, ctx);
  const a = await enviar(), b = await enviar(); // dos toques
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const p = comentados(); assert.equal(p.length, 2);
  assert.ok(p[0].url.endsWith(`/post1/${c.comment.id}/private-reply`)); assert.equal(p[0].message, "Privado corregido");
  assert.equal(p[1].commentId, c.comment.id); assert.equal(p[1].accountId, "fb1"); assert.match(p[1].message, /^Texto corregido\nLe escribí por mensaje privado/);
});

await prueba("comentarios encendidos: público sin precios, privado con (IA) y WhatsApp; un privado por persona", async () => {
  const env = nuevoEnv({ AGENTE_COMENTARIOS: "si" });
  guion = [fichaCom({ respuesta_publica: "Valen $25.000 el par", mensaje_privado: "Le salen a 25 mil pesos" }), fichaCom(), fichaCom({ tipo: "elogio", respuesta_publica: "¡Muchas gracias!", mensaje_privado: "x" })];
  const autor = { id: "a1", name: "José Pérez" };
  await webhook(env, comentario({ author: autor })); await sonar(env);
  let p = comentados();
  assert.ok(!/25/.test(p[0].message.split("Si prefiere")[0]) && !/25/.test(p[1].message), "nunca salen precios");
  assert.match(p[0].message, /^Hola José, le habla Talía, la asistente virtual \(IA\)/); assert.match(p[0].message, /\+57 301 958 0737/); assert.match(p[1].message, /asistente IA/);
  await webhook(env, comentario({ author: autor })); await sonar(env);
  p = comentados(); assert.equal(p.length, 3, "al mismo cliente no se le manda otro privado"); assert.ok(!/privado/.test(p[2].message));
  await webhook(env, comentario({ text: "Excelente trabajo" })); await sonar(env);
  p = comentados(); assert.equal(p.length, 4); assert.match(p[3].message, /Muchas gracias/);
});

await prueba("comentarios: si el privado falla, en público da el WhatsApp y avisa a Alexander", async () => {
  const env = nuevoEnv({ AGENTE_COMENTARIOS: "si" }); privadoFalla = true;
  guion = [fichaCom()]; await webhook(env, comentario()); await sonar(env); privadoFalla = false;
  assert.match(comentados()[1].message, /Escríbanos por WhatsApp al \+57 301 958 0737/); assert.match(telegrams()[0], /a medias/);
});

await prueba("comentarios: queja y polémica no se responden, se avisan; propios, viejos, emojis y pruebas se ignoran", async () => {
  const env = nuevoEnv({ AGENTE_COMENTARIOS: "si" });
  guion = [fichaCom({ tipo: "polemica" }), fichaCom({ tipo: "spam" })];
  await webhook(env, comentario({ text: "eso es maltrato" })); await webhook(env, comentario({ text: "gane dinero" })); await sonar(env);
  assert.equal(comentados().length, 0); assert.equal(telegrams().length, 1); assert.match(telegrams()[0], /polemica/);
  await webhook(env, comentario({ author: { id: "fb1", name: "Página", isOwnAccount: true } }));
  await webhook(env, comentario({ author: { id: "zz", name: "Ingeniero Espuelístico" } }));
  await webhook(env, comentario({ createdAt: new Date(Date.now() - 8 * 86400e3).toISOString() }));
  await webhook(env, comentario({ text: "🔥🔥👏" })); await webhook(env, comentario({}, { test: true }));
  assert.equal((await doCom(env).st.get("com:cola")).length, 0);
  const c = comentario(); await webhook(env, c);
  await webhook(env, comentario({ isReply: true, parentCommentId: c.comment.id, author: { id: "fb1", isOwnAccount: true } }));
  assert.equal((await doCom(env).st.get("com:cola")).length, 0, "si Alexander ya respondió, no se responde encima");
});

await prueba("comentarios: freno por persona y falla del modelo avisada, sin publicar", async () => {
  const env = nuevoEnv({ AGENTE_COMENTARIOS: "si" });
  guion = [fichaCom(), fichaCom(), fichaCom(), fichaCom()];
  for (let i = 0; i < 4; i++) await webhook(env, comentario({ author: { id: "a9", name: "Bot" } }));
  await sonar(env); assert.equal(alModelo().length, 3);
  const antes = comentados().length; guion = [{ estado: 500, cuerpo: { error: "caído" } }];
  await webhook(env, comentario()); await sonar(env);
  assert.equal(comentados().length, antes); assert.match(telegrams().pop(), /sin responder/);
});

/* ---------- App organizada: pedidos desde el chat, bandeja que se limpia sola y papelera ---------- */
const ficha = (input) => usoHerramienta("tped", "pedido", { hay_pedido: true, ...input });
const FICHA_OK = { nombre: "Pedro Pérez", ciudad: "Neiva", departamento: "Huila", direccion: "Calle 5 # 3-21", envio_cop: 15000,
  productos: [{ texto: "24 pares espuela acrílica 40 líneas en bolsa", cantidad: 24, producto: "acrilica", medida: 40, presentacion: "bolsa" }] };
const delCliente = (t, hace = 0) => ({ id: "c" + (++nEv), direction: "incoming", message: t, sentAt: new Date(Date.now() - hace).toISOString() });
const deAlexander = (env, t) => webhook(env, evento("message.sent", { id: "w" + (++nEv), text: t, sentVia: "whatsapp_business_app", metadata: { source: "whatsapp_business_app" }, sentAt: new Date(Date.now() + 60e3).toISOString() }));
const pedidosDe = async (env) => (await app(env, "inicio")).pedidos;

await prueba("Talía: cliente que confirma → el pedido se crea solo, por pagar y por revisar, con el precio de la tienda", async () => {
  const env = nuevoEnv({ ADMIN_CLAVE: "clave-app" });
  historial = [delCliente("listo, mándeme los 24 pares. Pedro Pérez, Calle 5 # 3-21, Neiva")];
  guion = [responder({ mensaje: "Listo don Pedro, ya le paso su pedido a mi jefe Alexander.", ceder: true, motivo_cesion: "va a pagar", pedido_confirmado: true, resumen: "24 pares" }), ficha(FICHA_OK)];
  await webhook(env, evento("message.received", { text: historial[0].message, sender: { phoneNumber: "+" + TEL }, sentAt: historial[0].sentAt }));
  await chat(env).obj.alarm();
  const [r, ...otros] = await pedidosDe(env);
  assert.equal(otros.length, 0); assert.equal(r.e, "por_pagar"); assert.equal(r.rv, 1); assert.equal(r.ca, "whatsapp"); assert.equal(r.c, "+" + TEL);
  const p = await pedidoGuardado(env, r.id);
  const tienda = (await ejecutar("cotizar_productos", { lineas: FICHA_OK.productos }, env)).subtotal_cop;
  assert.equal(p.subtotal, tienda); assert.equal(p.total, tienda + 15000); assert.deepEqual(p.faltan, []); assert.equal(p.pagos.length, 0);
  const it = (await app(env, "inicio")).bandeja[0];
  assert.equal(it.motivo, "va a pagar"); assert.equal(it.pedido, r.id, "la tarjeta del chat enlaza el pedido");
  assert.ok(telegrams().some((t) => /Pedido nuevo de WhatsApp/.test(t)));
});

await prueba("Alexander escribe «Pedido confirmado»: se crea una vez; si lo repite, se actualiza; si ya lo revisó, no se toca", async () => {
  const env = nuevoEnv({ ADMIN_CLAVE: "clave-app" });
  historial = [delCliente("24 pares de la amarilla en 40", 3600e3)];
  await webhook(env, evento("message.received", { text: "hola", sender: { phoneNumber: "+" + TEL }, sentAt: new Date(Date.now() - 60e3).toISOString() }));
  await deAlexander(env, "Con gusto, el pedido confirmado lo despacho mañana"); // no EMPIEZA por la marca
  assert.equal(await chat(env).st.get("pedidoDeChat"), undefined);
  await deAlexander(env, "✅ Pedido confirmado");
  guion = [ficha({ ...FICHA_OK, direccion: "", total_productos_cop: 100000 })];
  await chat(env).obj.alarm();
  let l = await pedidosDe(env); assert.equal(l.length, 1); assert.equal(l[0].fa, 1);
  assert.equal((await pedidoGuardado(env, l[0].id)).total, 115000, "vale el precio que acordó el negocio");
  await deAlexander(env, "Pedido confirmado."); guion = [ficha(FICHA_OK)]; await chat(env).obj.alarm();
  l = await pedidosDe(env); assert.equal(l.length, 1, "no se duplica"); assert.equal(l[0].fa, undefined);
  assert.equal((await app(env, "pedido", { id: l[0].id, cambios: { datos: { nombre: "Pedro P.", total: 90000, envio: 10000 }, revisado: true } })).ok, true);
  await deAlexander(env, "Pedido confirmado"); await chat(env).obj.alarm();
  const p = await pedidoGuardado(env, l[0].id);
  assert.equal(p.total, 90000); assert.equal(p.subtotal, 80000); assert.equal(p.cliente.nombre, "Pedro P."); assert.equal((await pedidosDe(env)).length, 1);
});

await prueba("«Pedido confirmado» sin pedido claro en el chat: no inventa, queda en Por responder", async () => {
  const env = nuevoEnv({ ADMIN_CLAVE: "clave-app" });
  historial = [delCliente("buenas")];
  await deAlexander(env, "Pedido confirmado"); guion = [ficha({ hay_pedido: false, productos: [] })]; await chat(env).obj.alarm();
  const ini = await app(env, "inicio"); assert.equal(ini.pedidos.length, 0); assert.match(ini.bandeja[0].motivo, /Pedido sin crear/);
});

await prueba("Por responder se limpia sola: sale cuando Alexander contesta y vuelve si el cliente escribe otra vez (no con un «gracias»)", async () => {
  const env = nuevoEnv({ ADMIN_CLAVE: "clave-app" });
  historial = [delCliente("quiero descuento")];
  guion = [responder({ mensaje: "Ya le paso con mi jefe Alexander.", ceder: true, motivo_cesion: "quiere negociar" })];
  await webhook(env, evento("message.received", { text: "quiero descuento", sender: { phoneNumber: "+" + TEL }, sentAt: historial[0].sentAt }));
  await chat(env).obj.alarm();
  const bandeja = async () => (await app(env, "inicio")).bandeja;
  const entra = (t) => webhook(env, evento("message.received", { text: t, sender: { phoneNumber: "+" + TEL } }));
  await entra("me responde?");
  let b = await bandeja(); assert.equal(b.length, 1, "una sola tarjeta por chat"); assert.equal(b[0].motivo, "quiere negociar");
  await deAlexander(env, "Hola, le dejo a 5.000"); assert.equal((await bandeja()).length, 0);
  await entra("gracias"); assert.equal((await bandeja()).length, 0);
  await entra("y el envío a Pasto?"); b = await bandeja(); assert.equal(b.length, 1); assert.equal(b[0].tipo, "escribio");
  assert.equal((await app(env, "pendientes-listos", { ids: [b[0].id] })).ok, true); assert.equal((await bandeja()).length, 0);
});

await prueba("papelera: eliminar descuenta la compra del cliente, restaurar la devuelve y borrar del todo exige pasar por la papelera", async () => {
  const env = nuevoEnv({ ADMIN_CLAVE: "clave-app" });
  const { pedido } = await app(env, "nuevo", { cliente: { nombre: "Ana", celular: TEL }, productos: "12 pares", total: 80000, etapa: "por_despachar" });
  const compras = async () => (await app(env, "clientes")).clientes[0].co;
  const pap = (accion) => app(env, "papelera", { ids: [pedido.id], accion });
  assert.equal(await compras(), 1);
  assert.equal((await pap("definitivo")).ok, false);
  assert.equal((await pap("eliminar")).hechos, 1); assert.equal(await compras(), 0); assert.equal((await pedidosDe(env))[0].e, "eliminado");
  assert.equal((await app(env, "pedido", { id: pedido.id, cambios: { etapa: "entregado" } })).ok, false);
  await pap("restaurar"); assert.equal(await compras(), 1); assert.equal((await pedidosDe(env))[0].e, "por_despachar");
  // Corregir un pedido pagado no cuenta la compra dos veces
  await app(env, "pedido", { id: pedido.id, cambios: { datos: { total: 95000 } } });
  const c = (await app(env, "clientes")).clientes[0]; assert.equal(c.co, 1); assert.equal(c.t, 95000);
  await pap("eliminar"); await pap("definitivo"); assert.equal((await pedidosDe(env)).length, 0);
});

console.log(`\n${pasaron} pruebas pasaron`);
