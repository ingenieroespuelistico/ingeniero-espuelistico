// Sistecrédito: compra a cuotas en Colombia por su pasarela de pagos.
// Basado en las guías de Sistecrédito G-ALI-08 (consumo de la pasarela), G-ALI-10 (parámetros), G-ALI-12 (integración
// del medio de pago), G-SCL-21 (datos de respuesta) y G-ALI-09 (códigos de error).
//
// FLUJO
//   1. POST /pay/create crea la transacción. invoice = número del pedido (la pasarela no deja crear otra con el mismo
//      número mientras haya una activa o aprobada: así no se cobra dos veces el mismo pedido).
//   2. GET /pay/GetTransactionResponse hasta que traiga paymentRedirectUrl (sirve una sola vez y vence en ~15 min).
//   3. El cliente aprueba el crédito en la página de Sistecrédito (cuotas + código por SMS) y vuelve a
//      /gracias.html?paymentRef=<_id>&transactionId=<id Sistecrédito>&orderId=<pedido>.
//   4. Sistecrédito avisa cada cambio de estado a /api/sistecredito/confirmacion. El aviso NO se cree tal cual:
//      se vuelve a consultar la transacción con su _id y se usa lo que responde la pasarela.
//
// SECRETOS (Cloudflare → Worker → Settings → Variables and Secrets), los entrega Sistecrédito por cada ambiente:
//   STC_SUSCRIPCION  → Ocp-Apim-Subscription-Key
//   STC_TIENDA       → ApplicationKey (storeId)
//   STC_VENDEDOR     → ApplicationToken (vendorId)
// VARIABLES:
//   STC_AMBIENTE     → "Staging" (pruebas, por defecto) o "Production" (cobros reales)
//   STC_SIMULAR      → solo en Staging y opcional: "Approved" o "Rejected" simula la respuesta sin un crédito real
//   STC_METODO       → id del medio de pago Sistecrédito en la pasarela (por defecto 2, según la guía G-ALI-12)

const BASE = "https://api.credinet.co/pay";
export const ESPERANDO = ["Started", "PendingForPaymentMethod", "Pending"];
export const FALLIDOS = ["Rejected", "Cancelled", "Expired", "Abandoned", "Failed"];
const ID_VALIDO = /^[A-Za-z0-9_-]{8,64}$/;
export const idValido = (id) => ID_VALIDO.test(String(id || ""));

export const sistecreditoListo = (env) => Boolean(env.STC_SUSCRIPCION && env.STC_TIENDA && env.STC_VENDEDOR);
export const ambienteSTC = (env) => (/^prod/i.test(String(env.STC_AMBIENTE || "").trim()) ? "Production" : "Staging");
export const esPrueba = (env) => ambienteSTC(env) !== "Production";
export function simulacion(env) {
  const s = String(env.STC_SIMULAR || "").trim();
  return esPrueba(env) && ["Approved", "Rejected", "Pending", "Cancelled"].includes(s) ? s : "";
}

function cabeceras(env) {
  return {
    "Content-Type": "application/json", SCLocation: "0,0", SCOrigen: ambienteSTC(env), country: "co",
    "Ocp-Apim-Subscription-Key": String(env.STC_SUSCRIPCION || "").trim(),
    ApplicationKey: String(env.STC_TIENDA || "").trim(), ApplicationToken: String(env.STC_VENDEDOR || "").trim(),
  };
}

// Respuesta de la pasarela → { ok, http, data, codigo, mensaje }
// errorCode > 0 o HTTP 400 = error de la pasarela; el mensaje trae el código al inicio ("738 - …").
async function leer(r) {
  const texto = await r.text().catch(() => "");
  let j = null;
  try { j = JSON.parse(texto); } catch (e) { j = null; }
  // Mensaje de error: el de la pasarela, el de Azure (claves) o el texto plano/HTML que llegue
  const delJSON = j && [j.message, j.Message, j.error_description, j.title, typeof j.error === "string" ? j.error : ""].find((x) => typeof x === "string" && x.trim());
  const mensaje = String(delJSON || (j ? "" : texto.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim())).slice(0, 300);
  const codigo = Number((j && j.errorCode) || 0) || Number((mensaje.match(/^\s*(\d{3})\s*-/) || [])[1] || 0);
  const data = j && j.data && typeof j.data === "object" ? j.data : null;
  return { ok: r.ok && Boolean(data) && !(Number(j.errorCode) > 0), http: r.status, data, codigo, mensaje };
}

export async function crearTransaccion(env, cuerpo) {
  const r = await fetch(`${BASE}/create`, { method: "POST", headers: cabeceras(env), body: JSON.stringify(cuerpo), signal: AbortSignal.timeout(15000) });
  return leer(r);
}

export async function consultarTransaccion(env, id) {
  const r = await fetch(`${BASE}/GetTransactionResponse?transactionId=${encodeURIComponent(id)}`, { headers: cabeceras(env), signal: AbortSignal.timeout(10000) });
  return leer(r);
}

const respuestaMedio = (d) => (d && d.paymentMethodResponse) || {};
export const estadoDe = (d) => String((d && d.transactionStatus) || respuestaMedio(d).statusResponse || "");
export function urlPago(d) {
  const u = String(respuestaMedio(d).paymentRedirectUrl || "").trim();
  return /^https:\/\/[^\s"'<>]+$/i.test(u) ? u : "";
}

// Mensajes para el cliente según los códigos de la pasarela (G-ALI-09) y del medio de pago (G-ALI-12)
const MOTIVOS = {
  738: "Ya hay una solicitud de pago en curso para este pedido. Espera unos minutos e intenta de nuevo.",
  800: "Sistecrédito tuvo un problema al registrar la solicitud. Intenta de nuevo en unos minutos.",
  801: "Ya tienes una solicitud de crédito en proceso con Sistecrédito. Termínala o espera unos minutos e intenta de nuevo.",
  802: "El valor de esta compra es menor al mínimo que financia Sistecrédito. Puedes pagar con otro medio.",
  615: "El valor de esta compra es menor al mínimo que financia Sistecrédito. Puedes pagar con otro medio.",
  638: "Revisa tu correo: Sistecrédito no lo acepta.",
  626: "Revisa tu número de cédula.",
  629: "Revisa tu número de cédula.",
  644: "Revisa tu número de celular.",
};
export function motivoCliente(r) {
  const medio = Number(respuestaMedio(r && r.data).codeResponse || 0);
  return MOTIVOS[(r && r.codigo) || 0] || MOTIVOS[medio] || "";
}

// Estado de Sistecrédito → estado del pedido (mismos nombres que Mercado Pago, para reusar registrarPago).
// Todo lo que no se aprobó queda como "rejected": el pedido sigue "por pagar" y entra al aviso de carrito sin pagar.
export function estadoTienda(est) {
  if (est === "Approved") return "approved";
  if (FALLIDOS.includes(est)) return "rejected";
  return "pending";
}

// Cuerpo de creación (G-ALI-10). value va sin decimales; no se manda impuesto (el negocio no cobra IVA).
export function cuerpoCreacion(env, { id, total, cliente, origen, ip }) {
  const partes = String(cliente.nombre || "").trim().split(/\s+/);
  const nombre = partes.shift() || "Cliente";
  const sim = simulacion(env);
  return {
    invoice: id,
    description: `Pedido ${id} Ingeniero Espuelistico`,
    paymentMethod: { paymentMethodId: Number(env.STC_METODO) || 2, bankCode: 1, userType: 0 },
    currency: "COP",
    value: Math.round(total),
    sandbox: { isActive: Boolean(sim), status: sim || "Approved" },
    urlResponse: `${origen}/gracias.html`,
    urlConfirmation: `${origen}/api/sistecredito/confirmacion`,
    methodConfirmation: "POST",
    client: {
      docType: "CC", document: String(cliente.documento || "").replace(/\D/g, ""),
      name: nombre.slice(0, 50), lastName: (partes.join(" ") || nombre).slice(0, 50),
      email: cliente.correo, indCountry: "57", phone: String(cliente.celular || "").replace(/\D/g, "").replace(/^57(?=\d{10}$)/, ""),
      country: "co", city: String(cliente.ciudad || "").slice(0, 60), address: String(cliente.direccion || "").slice(0, 100),
      ipAddress: ip || "0.0.0.0",
    },
    extraData: { pedido: id },
  };
}

const espera = (ms) => new Promise((r) => setTimeout(r, ms));

// Crea la transacción y espera la URL de pago (hasta `esperarMs`). Devuelve { ok, url, id, error, detalle }.
export async function iniciarPago(env, datos, { esperarMs = 20000, cadaMs = 1500 } = {}) {
  let r;
  try { r = await crearTransaccion(env, cuerpoCreacion(env, datos)); }
  catch (e) { return { ok: false, error: "Sistecrédito no respondió. Intenta de nuevo en unos minutos.", detalle: String(e.message || e) }; }
  if (!r.ok) return { ok: false, error: motivoCliente(r) || `No pudimos abrir Sistecrédito en este momento (ref. ${r.http}${r.codigo ? "-" + r.codigo : ""}).`, detalle: `HTTP ${r.http} · ${r.codigo || ""} ${r.mensaje}`.trim() };
  const id = String(r.data._id || "");
  let d = r.data, url = urlPago(d);
  const limite = Date.now() + esperarMs;
  while (!url && !FALLIDOS.includes(estadoDe(d)) && idValido(id) && Date.now() < limite) {
    await espera(cadaMs);
    const g = await consultarTransaccion(env, id).catch(() => null);
    if (g && g.ok) { d = g.data; url = urlPago(d); }
  }
  if (url) return { ok: true, url, id, data: d };
  const est = estadoDe(d), medio = respuestaMedio(d);
  return {
    ok: false, id,
    error: motivoCliente({ data: d }) || (FALLIDOS.includes(est) ? "Sistecrédito no pudo iniciar la solicitud de crédito. Puedes intentarlo con otro medio de pago." : "Sistecrédito está tardando en responder. Intenta de nuevo en unos minutos."),
    detalle: `estado ${est || "?"} · código ${medio.codeResponse || "?"} · ${String(medio.description || "").slice(0, 160)}`,
  };
}

// Revisa el formato de las claves sin mostrarlas: largo y si traen espacios, comillas o texto de más.
// storeId y vendorId de Sistecrédito son ids de 24 caracteres (ej. 5e7221b6f73461000132f8ac).
export function revisarClaves(env) {
  const avisos = [], largos = [];
  for (const [nombre, esId] of [["STC_SUSCRIPCION", false], ["STC_TIENDA", true], ["STC_VENDEDOR", true]]) {
    const bruto = env[nombre];
    if (!bruto) { avisos.push(`falta ${nombre}`); continue; }
    const v = String(bruto), limpio = v.trim();
    largos.push(`${nombre}: ${limpio.length}`);
    if (/["'{}<>]/.test(limpio) || /\s/.test(limpio)) avisos.push(`${nombre} tiene comillas, llaves o espacios: pega solo el valor`);
    else if (/:/.test(limpio)) avisos.push(`${nombre} parece tener el nombre pegado (ej. "storeId: …"): pega solo el valor`);
    else if (esId && !/^[0-9a-f]{24}$/i.test(limpio)) avisos.push(`${nombre} no tiene el formato de Sistecrédito (24 letras y números)`);
  }
  if (env.STC_TIENDA && env.STC_TIENDA.trim() === String(env.STC_VENDEDOR || "").trim()) avisos.push("STC_TIENDA y STC_VENDEDOR son iguales: revisa cuál es storeId y cuál vendorId");
  if (env.STC_SUSCRIPCION && [env.STC_TIENDA, env.STC_VENDEDOR].some((x) => x && x.trim() === env.STC_SUSCRIPCION.trim())) avisos.push("STC_SUSCRIPCION es igual a otra clave: revisa que sea la Ocp-Apim-Subscription-Key");
  const ambiente = String(env.STC_AMBIENTE || "").trim();
  if (ambiente && !/^(staging|production)$/i.test(ambiente)) avisos.push(`STC_AMBIENTE dice "${ambiente.slice(0, 20)}": debe ser Staging o Production`);
  return { avisos, largos: largos.join(" · ") };
}

// Revisión de la conexión (app de pedidos → Conexiones). Dice exactamente qué respondió Sistecrédito.
// 1) Consulta una transacción que no existe: 401/403 = claves rechazadas.
// 2) Solo en pruebas (Staging): crea una transacción SIMULADA de $10.000 para probar todo el camino.
export async function probarSistecredito(env, origen = "https://ingenieroespuelistico.com") {
  const { avisos, largos } = revisarClaves(env);
  const ambiente = ambienteSTC(env);
  const base = { ambiente, claves: largos };
  if (!sistecreditoListo(env)) return { ...base, ok: false, error: `Faltan claves en Cloudflare (Variables and Secrets del Worker, no las de Build): ${avisos.join("; ")}` };
  if (avisos.length) return { ...base, ok: false, error: avisos.join("; ") };
  let r;
  try { r = await consultarTransaccion(env, "000000000000000000000000"); }
  catch (e) { return { ...base, ok: false, error: `No hay conexión con Sistecrédito: ${String(e.message || e).slice(0, 120)}` }; }
  const respuesta = `HTTP ${r.http}${r.codigo ? `, código ${r.codigo}` : ""}${r.mensaje ? `: ${r.mensaje}` : ""}`;
  if (r.http === 401 || r.http === 403) {
    return { ...base, ok: false, error: `Sistecrédito rechazó las claves (${respuesta}). Revisa que STC_SUSCRIPCION sea la Ocp-Apim-Subscription-Key del ambiente ${ambiente}: las de pruebas y las de producción son distintas.` };
  }
  if (ambiente !== "Staging") return { ...base, ok: r.http < 500, consulta: respuesta, ...(r.http >= 500 ? { error: `Sistecrédito respondió con error (${respuesta})` } : {}) };
  let c;
  try {
    c = await crearTransaccion(env, cuerpoCreacion({ ...env, STC_SIMULAR: "Approved" }, {
      id: `PRUEBA-${Date.now().toString(36).toUpperCase()}`, total: 10000, origen, ip: "0.0.0.0",
      cliente: { nombre: "Prueba Conexion", documento: "1000000000", celular: "3000000000", correo: "pruebas@ingenieroespuelistico.com", ciudad: "Ibagué", direccion: "Prueba" },
    }));
  } catch (e) { return { ...base, ok: false, consulta: respuesta, error: `No hay conexión con Sistecrédito al crear: ${String(e.message || e).slice(0, 120)}` }; }
  if (!c.ok) return { ...base, ok: false, consulta: respuesta, error: `Sistecrédito no dejó crear una transacción de prueba (HTTP ${c.http}${c.codigo ? `, código ${c.codigo}` : ""}${c.mensaje ? `: ${c.mensaje}` : ""})` };
  return { ...base, ok: true, consulta: respuesta, prueba: `transacción simulada creada (${String(c.data._id || "").slice(0, 24)}, estado ${estadoDe(c.data) || "?"})` };
}
