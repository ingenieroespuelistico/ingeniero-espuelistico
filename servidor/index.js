// Servidor de la tienda (Cloudflare Worker). Atiende solo las direcciones /api/...
// Los secretos (tokens) se guardan en Cloudflare: Worker → Settings → Variables and Secrets. Nunca en este archivo.
//
//   POST /api/cotizar      → flete en Colombia con Envia (la transportadora más barata de la lista)
//   POST /api/pedido       → valida el pedido, recalcula precios y crea el pago en Mercado Pago
//   POST /api/mp-webhook   → aviso de Mercado Pago cuando cambia un pago → mensaje a Telegram
//   GET  /api/estado       → estado de un pago (para la página de "gracias")
//   GET  /api/salud        → revisa que los secretos estén guardados
//   POST /api/paypal/crear     → pedido desde otro país: crea la orden de PayPal (en dólares)
//   POST /api/paypal/capturar  → cuando el cliente vuelve de PayPal: cobra la orden y avisa por Telegram
//   POST /api/pedido con pago "sistecredito" → compra a cuotas: crea la transacción en Sistecrédito (ver servidor/sistecredito.js)
//   POST /api/sistecredito/confirmacion → aviso de Sistecrédito cuando cambia una transacción (se verifica consultándola)
//   /api/admin/...         → datos de la app de pedidos (sitio/admin/), con clave ADMIN_CLAVE
//   GET  /api/agenda       → horas ocupadas en Google Calendar (si está conectado)
//   POST /api/whatsapp     → avisos de Zernio: el agente de WhatsApp (ver servidor/agente.js). Apagado con AGENTE_ACTIVO vacío
//   POST /api/pqr          → radica una petición, queja o reclamo (con número, fecha y hora); GET consulta su estado
//   POST /api/agenda       → agenda una llamada: evento en Google Calendar + aviso por Telegram
//   Tarea programada diaria (7:00 a. m. de Colombia) → resumen de pedidos por Telegram
//   Tarea programada (cada 20 min) → avisa por Telegram los carritos que quedaron sin pagar

import { Tienda } from "./catalogo.generado.js";
import { registrarPedidoWeb, registrarPago, revisarAbandonados, leerPedido, leerCliente, guardarPedido, conectarCuentas, ETAPAS } from "./pedidos.js";
import { paypalListo, crearOrden, capturarOrden, consultarOrden, ESTADO_PAYPAL, probarPaypal } from "./paypal.js";
import { atenderAdmin, resumenDiario } from "./admin.js";
import { cuentaServicio, calendarioId, ocupado, crearEvento, moverEvento, borrarEvento } from "./calendario.js";
import { enviarConfirmacion, correoValido } from "./correo.js";
import { crearPQR, consultarPQR } from "./pqr.js";
import { atenderWhatsApp, diagnosticoWhatsApp, conectarAgente, modoAgente, ConversacionWA, agendaEnOrden, central } from "./agente.js";
import { notificar, desdeTelegram } from "./notificaciones.js";
import { conectarCatalogo, estadoPublico, actualizarProductos, servirFoto, scriptTienda, catalogoVivo, fichaProducto, buscarProductos, registrarContacto } from "./catalogo-vivo.js";
import { conectarDinero, costearPedido, sincronizarPedido } from "./dinero.js";
import { conectarPedidoChat, crearPedidoDeChat } from "./pedido-chat.js";
import { paginaViva } from "./paginas-vivas.js";
import { FOTOS } from "./fotos.generado.js";
import { sistecreditoListo, ambienteSTC, esPrueba, iniciarPago, consultarTransaccion, estadoDe, estadoTienda, idValido, probarSistecredito, simulacion, pedidoDeFactura, noExiste } from "./sistecredito.js";

const VERSION = "2026-12-15.1";
const C = Tienda.Calculo;

// Agente de WhatsApp: la "memoria" de cada chat (Durable Object) se exporta aquí y usa las mismas
// funciones de la tienda para cotizar (precios, Interrapidísimo, DHL) y para avisar por Telegram.
export { ConversacionWA };
// Catálogo en vivo (existencias y CRM en D1). Si la base no existe o falla, Talía usa el catálogo fijo.
conectarCatalogo({ Tienda, FOTOS, telegram });
conectarAgente({ Tienda, catalogoVivo, fichaProducto, buscarProductos, registrarContacto, fleteColombia, fleteDHL, tasaDolar, telegram, horariosLlamada, reservarLlamada, moverLlamada, cancelarLlamada, leerCliente, leerPedido, ETAPAS });
conectarDinero({ Tienda });
conectarCuentas({ costear: costearPedido, sincronizar: sincronizarPedido });
conectarPedidoChat({ Tienda, telegram, idPedido });
conectarAgente({ crearPedidoDeChat });
conectarAgente({ tasasDelDia }); // tasas de todas las monedas para que el agente dé precios en la moneda del cliente

const CABECERAS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
};
const json = (datos, estado = 200) => new Response(JSON.stringify(datos), { status: estado, headers: CABECERAS });
const error = (mensaje, estado = 400) => json({ ok: false, error: mensaje }, estado);

// Remitente: el taller (Ibagué, Tolima). DANE de Ibagué: 73001000
const ORIGEN = {
  name: "Ingeniero Espuelistico", company: "Ingeniero Espuelistico", email: "ingenieroespuelistico@gmail.com",
  phone: "3019580737", street: "Transversal 11 Sur", number: "13-65 casa 28", district: "",
  city: "73001000", state: "TO", country: "CO", postalCode: "73001000",
};

// Códigos de departamento de Envia
const DEPARTAMENTOS = {
  amazonas: "AM", antioquia: "AN", arauca: "AR", atlantico: "AT", bogota: "DC", "bogota dc": "DC", "bogota d c": "DC",
  bolivar: "BL", boyaca: "BY", caldas: "CL", caqueta: "CA", casanare: "CS", cauca: "CU", cesar: "CE", choco: "CH",
  cordoba: "CO", cundinamarca: "CN", guainia: "GU", guaviare: "GA", huila: "HU", "la guajira": "LG", magdalena: "MA",
  meta: "ME", narino: "NA", "norte de santander": "NS", putumayo: "PU", quindio: "QU", risaralda: "RI",
  "san andres y providencia": "SA", "archipielago de san andres providencia y santa catalina": "SA",
  santander: "SN", sucre: "SU", tolima: "TO", "valle del cauca": "VC", vaupes: "VA", vichada: "VI",
};
const normal = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9ñ ]+/g, " ").replace(/\s+/g, " ").trim();
function codigoDepartamento(nombre) {
  const n = normal(nombre);
  if (DEPARTAMENTOS[n]) return DEPARTAMENTOS[n];
  if (n.includes("bogota")) return "DC";
  if (n.includes("san andres")) return "SA";
  return null;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const ruta = url.pathname;
    try {
      if (ruta === "/api/salud") return salud(url, env);
      // Fotos subidas desde la app (R2)
      if (ruta.startsWith("/fotos/p/") && request.method === "GET") return await servirFoto(env, ruta);
      // Páginas de productos y guías: al día con lo que se cambie desde la app
      if (!ruta.startsWith("/api/") && request.method === "GET") { const pagina = await paginaViva(env, ruta); if (pagina) return pagina; }
      // Productos publicados desde la app: se suman al catálogo antes de cotizar, cobrar o responder por WhatsApp
      if (ruta.startsWith("/api/")) await actualizarProductos(env);
      if (ruta === "/api/catalogo/productos.js" && request.method === "GET") return await scriptTienda(env);
      // Disponibilidad de cada producto para la tienda (oculto, disponible o por encargo; sin cantidades)
      if (ruta === "/api/catalogo" && request.method === "GET") return new Response(JSON.stringify(await estadoPublico(env)), { headers: { ...CABECERAS, "Cache-Control": "public, max-age=60" } });
      if (ruta === "/api/whatsapp") return await atenderWhatsApp(request, env);
      if (ruta === "/api/whatsapp/diagnostico") return await diagnosticoWhatsApp(request, env);
      if (ruta === "/api/mp-webhook") return await webhookMercadoPago(request, url, env, ctx);
      if (ruta === "/api/sistecredito/confirmacion") return await confirmacionSistecredito(request, url, env);
      if (ruta === "/api/estado" && request.method === "GET") {
        if (!(await dentroDelLimite(request, env, ruta))) return error("Demasiadas solicitudes", 429);
        return await estadoPago(url, env);
      }
      if (ruta === "/api/paypal/crear" || ruta === "/api/paypal/capturar") {
        if (request.method !== "POST") return error("Método no permitido", 405);
        if (!mismoOrigen(request, url)) return error("Origen no permitido", 403);
        if (!(await dentroDelLimite(request, env, ruta))) return error("Demasiadas solicitudes. Espera un minuto e intenta de nuevo.", 429);
        const cuerpo = await leerJSON(request);
        if (!cuerpo) return error("Solicitud inválida");
        if (ruta === "/api/paypal/crear") return await crearPedidoPaypal(cuerpo, url, env, request);
        return await capturarPaypal(cuerpo, env);
      }
      if (ruta === "/api/cotizar" || ruta === "/api/pedido") {
        if (request.method !== "POST") return error("Método no permitido", 405);
        if (!mismoOrigen(request, url)) return error("Origen no permitido", 403);
        if (!(await dentroDelLimite(request, env, ruta))) return error("Demasiadas solicitudes. Espera un minuto e intenta de nuevo.", 429);
        const cuerpo = await leerJSON(request);
        if (!cuerpo) return error("Solicitud inválida");
        if (ruta === "/api/cotizar") return await cotizar(cuerpo, env, ctx);
        return await crearPedido(cuerpo, url, env, request);
      }
      if (ruta === "/api/pqr") {
        if (!(await dentroDelLimite(request, env, ruta))) return error("Demasiadas solicitudes. Espera un minuto.", 429);
        let r;
        if (request.method === "GET") r = await consultarPQR(env, url.searchParams.get("radicado"), url.searchParams.get("documento"));
        else if (request.method === "POST") {
          if (!mismoOrigen(request, url)) return error("Origen no permitido", 403);
          const cuerpo = await leerJSON(request);
          if (!cuerpo) return error("Solicitud inválida");
          r = await crearPQR(env, cuerpo, request.headers.get("CF-Connecting-IP") || "x", Tienda.AGENDA.festivos, (m) => telegram(env, m));
        } else return error("Método no permitido", 405);
        return r.ok ? json(r) : error(r.error, r.estado || 400);
      }
      if (ruta === "/api/agenda") {
        if (!(await dentroDelLimite(request, env, ruta))) return error("Demasiadas solicitudes. Espera un minuto.", 429);
        if (request.method === "GET") return await agendaOcupado(env);
        if (request.method !== "POST") return error("Método no permitido", 405);
        if (!mismoOrigen(request, url)) return error("Origen no permitido", 403);
        const cuerpo = await leerJSON(request);
        if (!cuerpo) return error("Solicitud inválida");
        return await agendarLlamada(cuerpo, env, request);
      }
      if (ruta.startsWith("/api/admin/")) {
        if (!(await dentroDelLimite(request, env, "/api/admin"))) return error("Demasiadas solicitudes. Espera un minuto.", 429);
        return await atenderAdmin(request, url, env, { json, error, leerJSON, mismoOrigen, telegram, conectarTelegram, idPedido, CABECERAS, diagnostico });
      }
      if (ruta.startsWith("/api/")) return error("No encontrado", 404);
      // Videos y audios: el iPhone solo los reproduce si el servidor entrega pedazos (Range)
      if (/\.(mp4|mp3|m4a)$/i.test(ruta)) return await medioConRango(request, env);
      return env.ASSETS.fetch(request);
    } catch (e) {
      console.error("Error en", ruta, e && e.stack || e);
      return error("Tuvimos un problema. Intenta de nuevo o escríbenos por WhatsApp.", 500);
    }
  },
  // Tarea programada (ver "triggers" en wrangler.jsonc)
  async scheduled(evento, env, ctx) {
    if (evento.cron === "0 12 * * *") {
      ctx.waitUntil(resumenDiario(env, (m, sil) => telegram(env, m, sil), Tienda.NEGOCIO.sitio).catch((e) => console.error("resumenDiario", e && e.stack || e)));
      return;
    }
    ctx.waitUntil(revisarAbandonados(env, (mensaje, silencioso) => telegram(env, mensaje, silencioso), Date.now(), { rescatar: (p) => (p.metodo === "sistecredito" ? rescatarSistecredito(env, p) : rescatarPaypal(env, p)) })
      .then((r) => console.log("carritos abiertos", JSON.stringify(r)))
      .catch((e) => console.error("revisarAbandonados", e && e.stack || e)));
  },
};

/* ---------------- Utilidades ---------------- */
// Ninguna llamada externa puede dejar al cliente esperando para siempre
const fetchT = (recurso, opciones = {}, ms = 8000) => fetch(recurso, { ...opciones, signal: AbortSignal.timeout(ms) });
function mismoOrigen(request, url) {
  const o = request.headers.get("Origin");
  return !o || o === url.origin;
}
async function leerJSON(request) {
  if (Number(request.headers.get("Content-Length") || 0) > 20000) return null;
  const texto = await request.text();
  if (texto.length > 20000) return null;
  try { return JSON.parse(texto); } catch { return null; }
}
async function dentroDelLimite(request, env, ruta) {
  const ip = request.headers.get("CF-Connecting-IP") || "x";
  try {
    if (env.LIMITE && !(await env.LIMITE.limit({ key: `${ruta}:${ip}` })).success) return false;
    // Tope total para toda la tienda (protege la cuota de Envia y Mercado Pago aunque usen muchas IP)
    if (env.LIMITE_GLOBAL && !(await env.LIMITE_GLOBAL.limit({ key: `global:${ruta}` })).success) return false;
  } catch { /* si el limitador falla, no se bloquea al cliente */ }
  return true;
}
const texto = (v, max) => String(v ?? "").replace(/[\u0000-\u001f<>]/g, " ").trim().slice(0, max);
const pesos = (n) => "$" + Math.round(n).toLocaleString("es-CO");
const esc = (t) => String(t ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));

// Si la caché no está disponible o falla (por ejemplo, dentro del agente de WhatsApp), se calcula sin caché
async function enCache(clave, segundos, crear) {
  let cache = null;
  try { cache = caches.default; } catch (e) { cache = null; }
  const req = new Request(`https://cache.interno/${encodeURIComponent(clave)}`);
  if (cache) {
    try { const previo = await cache.match(req); if (previo) return await previo.json(); }
    catch (e) { console.log("caché no disponible", e && e.message); cache = null; }
  }
  const valor = await crear();
  if (valor && cache) {
    try { await cache.put(req, new Response(JSON.stringify(valor), { headers: { "Cache-Control": `max-age=${segundos}`, "Content-Type": "application/json" } })); }
    catch (e) { console.log("caché no disponible", e && e.message); }
  }
  return valor;
}

function lineasLimpias(lista) {
  if (!Array.isArray(lista) || !lista.length || lista.length > 60) return null;
  const limpias = lista.map(C.limpiarLinea);
  return limpias.every(C.lineaValida) ? limpias : null;
}

/* ---------------- Envia: cotización ---------------- */
async function codigoDANE(departamento, ciudad) {
  const state = codigoDepartamento(departamento);
  if (!state) return null;
  const nombreCiudad = String(ciudad).replace(/,?\s*d\.?\s*c\.?\s*$/i, "").trim();
  return enCache(`dane:${state}:${normal(nombreCiudad)}`, 30 * 86400, async () => {
    const r = await fetchT("https://api.envia.com/locate", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ city: nombreCiudad, state, country: "CO" }),
    });
    if (!r.ok) return null;
    const d = await r.json();
    return d && d.city ? { city: d.city, state: d.state || state, nombre: d.name } : null;
  });
}

function cajaPara(gramos) {
  const cajas = Tienda.ENVIO_NACIONAL.cajas;
  return cajas.find((c) => gramos <= c.hastaGramos) || cajas[cajas.length - 1];
}

async function fleteColombia({ lineas, departamento, ciudad, destinatario, contraentrega, servicio }, env) {
  if (!env.ENVIA_TOKEN) return { ok: false, causa: "configuracion", error: "Por ahora te cotizamos el envío por WhatsApp.", detalle: "Falta ENVIA_TOKEN en este Worker" };
  if (!codigoDepartamento(departamento)) return { ok: false, causa: "departamento", error: "Elige tu departamento." };
  const dane = await codigoDANE(departamento, ciudad);
  if (!dane) return { ok: false, causa: "municipio", error: "No encontramos tu municipio en la transportadora. Escríbenos por WhatsApp y te cotizamos." };
  const gramos = C.pesoGramos(lineas);
  const valor = C.subtotal(lineas);
  const caja = cajaPara(gramos);
  const kg = Math.max(0.1, Math.ceil(gramos / 100) / 10);
  const cfg = Tienda.ENVIO_NACIONAL;
  const servicioPedido = servicio || cfg.servicio; // "mensajeria_do" = recoger en oficina (lo usa el agente)
  const clave = `flete2:${dane.city}:${kg}:${caja.largo}x${caja.ancho}x${caja.alto}:${contraentrega ? "cod" + Math.round(valor) : Math.ceil(valor / 50000)}${servicioPedido !== cfg.servicio ? ":" + servicioPedido : ""}`;

  let fallo = "";
  const mejor = await enCache(clave, 1800, async () => {
    const destino = {
      name: texto(destinatario && destinatario.nombre, 60) || "Cliente", phone: texto(destinatario && destinatario.celular, 20).replace(/\D/g, "").slice(-10) || "3000000000",
      street: texto(destinatario && destinatario.direccion, 100) || "Direccion", number: "", district: "",
      city: dane.city, state: dane.state, country: "CO", postalCode: dane.city,
    };
    const paquete = {
      type: "box", content: "Accesorios plasticos", amount: 1, name: "Caja", declaredValue: Math.max(10000, Math.round(valor)),
      lengthUnit: "CM", weightUnit: "KG", weight: kg, dimensions: { length: caja.largo, width: caja.ancho, height: caja.alto },
    };
    // Una sola transportadora (la del convenio). Con contraentrega se pide el servicio de recaudo por el valor de los productos.
    if (contraentrega) paquete.additionalServices = [{ service: "cash_on_delivery", data: { amount: Math.round(valor) } }];
    const r = await fetchT("https://api.envia.com/ship/rate/", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.ENVIA_TOKEN}` },
      body: JSON.stringify({ origin: ORIGEN, destination: destino, packages: [paquete], shipment: { type: 1, carrier: cfg.transportadora }, settings: { currency: "COP" } }),
    });
    const d = await r.json().catch(() => null);
    if (!r.ok || !d || !Array.isArray(d.data)) { fallo = `Envia ${r.status}: ${JSON.stringify(d).slice(0, 250)}`; console.log("Envia sin tarifa", fallo); return null; }
    const t = d.data.find((x) => x.service === servicioPedido) || d.data[0];
    if (!t || !(Number(t.totalPrice) > 0)) { fallo = `Envia sin precio para el servicio ${servicioPedido}`; return null; }
    const recaudo = contraentrega ? Number(t.cashOnDeliveryCommission || 0) : 0;
    return {
      transportadora: t.carrierDescription || "Interrapidísimo", servicio: t.serviceDescription || t.service || "",
      precio: Number(t.totalPrice) + recaudo, recaudo, dias: t.deliveryEstimate || "", carrier: t.carrier, service: t.service,
    };
  });

  if (!mejor) return { ok: false, causa: "tarifa", error: "No pudimos cotizar el envío a tu municipio. Escríbenos por WhatsApp y te lo cotizamos.", detalle: fallo };
  const paso = cfg.redondearA || 1;
  const cobro = Math.ceil((mejor.precio + (cfg.recargo || 0)) / paso) * paso;
  return {
    ok: true, valor: cobro, transportadora: mejor.transportadora, servicio: mejor.servicio, dias: mejor.dias,
    contraentrega: Boolean(contraentrega), recaudo: mejor.recaudo || 0,
    municipio: dane.nombre, dane: dane.city, pesoKg: kg, carrier: mejor.carrier, service: mejor.service,
  };
}

/* ---------------- Envío internacional: envío propio (PA, CR, VE) y DHL cotizado con Envia ---------------- */
// Partidas arancelarias aproximadas (las pide la aduana en la factura comercial de DHL)
const PARTIDA = { metalica: "732690", cera: "340490", esparadrapo: "300510" }; // el resto son plásticos: 392690
const partida = (id) => PARTIDA[id] || "392690";

// Datos del destino que llegan de la página (país, región, ciudad, código postal)
function destinoInternacional(c) {
  return {
    pais: texto(c.pais, 2).toUpperCase(), region: texto(c.region, 80), ciudad: texto(c.ciudad, 80),
    postal: texto(c.postal, 12).replace(/[^0-9A-Za-z -]/g, "").trim(),
    nombre: texto(c.nombre, 60), celular: texto(c.celular, 20).replace(/\D/g, ""), direccion: texto(c.direccion, 100),
  };
}

// Código de la región (provincia, departamento...) como lo pide Envia: se consulta su lista de estados del país
// y se busca por nombre. Se guarda 30 días.
async function estadosEnvia(pais, env) {
  return enCache(`estados1:${pais}`, 30 * 86400, async () => {
    const r = await fetchT(`https://queries.envia.com/state?country_code=${pais}`, { headers: { Authorization: `Bearer ${env.ENVIA_TOKEN}` } }).catch(() => null);
    if (!r || !r.ok) return null;
    const d = await r.json().catch(() => null);
    const lista = Array.isArray(d) ? d : (d && (d.data || d.states || d.results)) || [];
    const out = lista.map((x) => ({
      nombre: x.name || x.nombre || x.state_name || x.description || "",
      codigo: x.code_2_digits || x.code || x.abbreviation || x.code_3_digits || x.state_code || x.iso || "",
      codigo3: x.code_3_digits || "",
    })).filter((x) => x.nombre && x.codigo);
    return out.length ? out : null;
  });
}
const sinPrefijo = (t) => normal(t).replace(/^(provincia|departamento|estado|region|distrito|comarca)( de)? /, "");
async function codigoEstado(pais, region, env) {
  if (!region) return [];
  const lista = await estadosEnvia(pais, env).catch(() => null);
  if (!lista) return [];
  const n = sinPrefijo(region);
  const e = lista.find((x) => sinPrefijo(x.nombre) === n) || lista.find((x) => sinPrefijo(x.nombre).includes(n) || n.includes(sinPrefijo(x.nombre)));
  return e ? [e.codigo, e.codigo3].filter(Boolean) : [];
}

// Tarifa de DHL (la más barata de sus servicios) en dólares. Devuelve { ok, usd, servicio, dias, ... } o { ok:false, error }
async function fleteDHL(lineas, dest, env) {
  const cfg = Tienda.ENVIO_INTERNACIONAL_USD.dhl || {};
  if (!cfg.activo || !env.ENVIA_TOKEN) return { ok: false, error: "Por ahora te cotizamos el envío por WhatsApp." };
  const gramos = C.pesoGramos(lineas);
  const caja = cajaPara(gramos);
  const kg = Math.max(0.5, Math.ceil(gramos / 100) / 10);
  const tasa = await tasaDolar(env);
  const usdDe = (cop) => Math.max(0.5, Math.round((cop / tasa) * 100) / 100);
  const valorUSD = Math.max(1, Math.round(C.subtotal(lineas) / tasa));
  const clave = `dhl3:${dest.pais}:${normal(dest.region)}:${normal(dest.ciudad)}:${dest.postal}:${kg}:${caja.largo}x${caja.ancho}x${caja.alto}:${Math.ceil(valorUSD / 50)}`;
  let fallo = "";
  const mejor = await enCache(clave, 3600, async () => {
    const items = lineas.map((l) => {
      const d = C.describirLinea(l), cop = C.precioLinea(l, lineas).total;
      return {
        description: corto(`${d.nombre} ${d.detalle}`, 90), hsCode: partida(l.producto), quantity: l.cantidad,
        price: Math.max(0.01, Math.round((cop / tasa / l.cantidad) * 100) / 100), currency: "USD", countryOfManufacture: "CO",
      };
    });
    const cuerpo = {
      origin: ORIGEN,
      destination: {
        name: dest.nombre || "Cliente", phone: dest.celular || "00000000", street: dest.direccion || dest.ciudad, number: "", district: "",
        city: dest.ciudad, state: "", country: dest.pais, postalCode: dest.postal,
      },
      packages: [{
        type: "box", content: "Accesorios plasticos para aves", amount: 1, name: "Caja", declaredValue: valorUSD,
        lengthUnit: "CM", weightUnit: "KG", weight: kg, dimensions: { length: caja.largo, width: caja.ancho, height: caja.alto }, items,
      }],
      shipment: { type: 1, carrier: cfg.transportadora || "dhl" },
      customsSettings: { dutiesPaymentEntity: cfg.impuestos || "recipient", exportReason: "sale" },
      settings: { currency: "USD" },
    };
    // Se prueba con el código de la región de Envia y, si no sirve, sin región (DHL cotiza con país, ciudad y código postal)
    // Último recurso: unas iniciales de la región (algunos países exigen el campo, pero DHL cotiza con la ciudad)
    const palabras = sinPrefijo(dest.region).toUpperCase().split(" ").filter((p) => p.length > 2);
    const iniciales = palabras.length > 1 ? palabras.map((p) => p[0]).join("").slice(0, 3) : (palabras[0] || "").slice(0, 2);
    const estados = [...new Set([...(await codigoEstado(dest.pais, dest.region, env)), "", iniciales].filter((x, i, a) => x || i === a.indexOf("")))];
    // Ciudad: DHL valida el nombre. Se prueba sin "Distrito de", "Cantón"... y, si no la reconoce, con la capital
    // de la región (la tarifa de DHL es por país; puede faltar el recargo por zona remota).
    const ciudades = [...new Set([sinPrefijoCiudad(dest.ciudad), dest.ciudad, sinPrefijoCiudad(dest.region)].filter(Boolean))];
    let tarifas = [], estadoOk = null, intentos = 0, ciudadUsada = "";
    const probar = async (ciudad, estado) => {
      intentos++;
      cuerpo.destination.city = ciudad; cuerpo.destination.state = estado;
      const r = await fetchT("https://api.envia.com/ship/rate/", {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.ENVIA_TOKEN}` }, body: JSON.stringify(cuerpo),
      }, 15000);
      const d = await r.json().catch(() => null);
      tarifas = d && Array.isArray(d.data) ? d.data.filter((t) => Number(t.totalPrice) > 0) : [];
      if (r.ok && tarifas.length) { ciudadUsada = ciudad; return "ok"; }
      const msg = (d && (d.error && (d.error.message || d.error.description) || d.message)) || `Envia ${r.status}`;
      fallo = corto(`[${ciudad} / "${estado}"] ${msg}`, 220);
      console.log("DHL sin tarifa", dest.pais, ciudad, estado, r.status, JSON.stringify(d).slice(0, 400));
      return /properties:state|\bstate\b/i.test(String(msg)) ? "estado" : "ciudad";
    };
    // 1) con la primera ciudad se busca un código de región que Envia acepte
    for (const estado of estados) {
      const res = await probar(ciudades[0], estado);
      if (res === "ok") break;
      if (res === "ciudad") { estadoOk = estado; break; }
    }
    // 2) si la región quedó bien pero la ciudad no, se prueban las otras ciudades
    if (!tarifas.length && estadoOk !== null) {
      for (const ciudad of ciudades.slice(1)) { if (intentos >= 6) break; if ((await probar(ciudad, estadoOk)) === "ok") break; }
    }
    if (!tarifas.length) return null;
    // Precio en dólares (si Envia responde en pesos, se convierte con la tasa del día)
    const enUSD = (t) => (String(t.currency || "USD").toUpperCase() === "COP" ? usdDe(Number(t.totalPrice)) : Number(t.totalPrice));
    const t = tarifas.reduce((a, b) => (enUSD(b) < enUSD(a) ? b : a));
    return {
      usd: enUSD(t), moneda: t.currency || "USD", servicio: t.serviceDescription || t.service || "DHL Express", dias: t.deliveryEstimate || "", carrier: t.carrier, service: t.service,
      ciudadDHL: ciudadUsada, aprox: normal(ciudadUsada) !== normal(sinPrefijoCiudad(dest.ciudad)) && normal(ciudadUsada) !== normal(dest.ciudad),
    };
  });
  if (!mejor) return { ok: false, error: "No pudimos cotizar DHL a tu ciudad. Revisa ciudad y código postal, o escríbenos por WhatsApp.", detalle: fallo };
  const paso = cfg.redondearA || 1;
  const usd = Math.ceil((mejor.usd + (cfg.recargoUSD || 0)) / paso) * paso;
  return { ok: true, usd, servicio: mejor.servicio, dias: mejor.dias, pesoKg: kg, carrier: mejor.carrier, service: mejor.service, ciudadDHL: mejor.ciudadDHL, aprox: Boolean(mejor.aprox) };
}
const sinPrefijoCiudad = (t) => String(t || "").replace(/^\s*(distrito|provincia|cant[oó]n|municipio( aut[oó]nomo)?|corregimiento|parroquia|comuna)( de(l)?| de la)?\s+/i, "").trim();
const corto = (t, n) => String(t || "").replace(/[\u0000-\u001f]/g, " ").slice(0, n);

// Opciones de envío para otro país: envío propio (si aplica) y DHL
async function opcionesInternacionales(lineas, dest, env) {
  const opciones = [];
  if (C.tieneTarifaInternacional(dest.pais)) {
    opciones.push({ id: "propio", nombre: "Envío propio puerta a puerta", usd: C.envioInternacionalUSD(lineas), dias: "" });
  }
  const dhl = await fleteDHL(lineas, dest, env).catch((e) => ({ ok: false, error: "No pudimos cotizar DHL.", detalle: e && e.message }));
  if (dhl.ok) opciones.push({ id: "dhl", nombre: "DHL Express", usd: dhl.usd, dias: dhl.dias, servicio: dhl.servicio, carrier: dhl.carrier, service: dhl.service, pesoKg: dhl.pesoKg, ciudadDHL: dhl.ciudadDHL, aprox: dhl.aprox });
  return { opciones, dhl };
}

async function cotizarInternacional(lineas, cuerpo, env) {
  const dest = destinoInternacional({ ...(cuerpo.destino || {}), pais: cuerpo.pais });
  if (!/^[A-Z]{2}$/.test(dest.pais) || dest.pais === "CO") return error("Elige tu país.");
  if ((Tienda.NEGOCIO.paisesSinEnvio || {})[dest.pais]) return json({ ok: false, error: "No enviamos a ese país por restricciones de importación." });
  if (!dest.ciudad) return json({ ok: false, error: "Elige tu ciudad para calcular el envío." });
  const { opciones, dhl } = await opcionesInternacionales(lineas, dest, env);
  if (!opciones.length) return json({ ok: false, error: dhl.error || "Te cotizamos el envío por WhatsApp.", detalle: dhl.detalle || "" });
  return json({
    ok: true, internacional: true, pesoKg: Math.round(C.pesoGramos(lineas) / 10) / 100,
    opciones: opciones.map(({ carrier, service, ciudadDHL, aprox, ...o }) => o), impuestos: (Tienda.ENVIO_INTERNACIONAL_USD.dhl || {}).impuestos || "recipient",
    ...(dhl.ok ? {} : { detalle: dhl.detalle || "" }),
  });
}

async function cotizar(cuerpo, env) {
  const lineas = lineasLimpias(cuerpo.pedido);
  if (!lineas) return error("El pedido no es válido. Recarga la página e intenta de nuevo.");
  if (cuerpo.pais && cuerpo.pais !== "CO") return cotizarInternacional(lineas, cuerpo, env);
  const contraentrega = cuerpo.pago === "contraentrega";
  const r = await fleteColombia({ lineas, departamento: texto(cuerpo.departamento, 80), ciudad: texto(cuerpo.ciudad, 80), contraentrega }, env);
  if (!r.ok) return json({ ok: false, error: r.error }, 200); // el detalle interno de Envia no se muestra en la página
  const { carrier, service, dane, ...publico } = r;
  return json(publico);
}

/* ---------------- Mercado Pago: crear el pago ---------------- */
function idPedido() {
  const f = new Date(Date.now() - 5 * 3600 * 1000); // hora de Colombia
  const d = `${f.getUTCFullYear()}${String(f.getUTCMonth() + 1).padStart(2, "0")}${String(f.getUTCDate()).padStart(2, "0")}`;
  const azar = crypto.getRandomValues(new Uint8Array(3));
  return `IE-${d}-${[...azar].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}

async function crearPedido(cuerpo, url, env, request) {
  const lineas = lineasLimpias(cuerpo.pedido);
  if (!lineas) return error("El pedido no es válido. Recarga la página e intenta de nuevo.");
  const faltaMin = C.faltaMinimo(lineas);
  if (faltaMin) return error(faltaMin);
  const c = cuerpo.cliente || {};
  const cliente = {
    nombre: texto(c.nombre, 80), documento: texto(c.documento, 20).replace(/[^0-9A-Za-z-]/g, ""),
    celular: texto(c.celular, 20).replace(/[^\d+]/g, ""), departamento: texto(c.departamento, 80),
    ciudad: texto(c.ciudad, 80), direccion: texto(c.direccion, 150),
    correo: correoValido(texto(c.correo, 120)) ? texto(c.correo, 120).toLowerCase() : "",
  };
  if (!cliente.nombre || !cliente.documento || cliente.celular.length < 10 || !cliente.departamento || !cliente.ciudad || !cliente.direccion) {
    return error("Faltan datos de envío. Revisa nombre, documento, celular, municipio y dirección.");
  }
  if (cuerpo.acepto !== true) return error("Debes autorizar el tratamiento de tus datos.");
  const contraentrega = cuerpo.pago === "contraentrega";
  const sistecredito = cuerpo.pago === "sistecredito";
  const subtotal = Math.round(C.subtotal(lineas));
  if (contraentrega && subtotal < Tienda.CONTRAENTREGA_MINIMO) return error(`La contraentrega es para pedidos desde ${pesos(Tienda.CONTRAENTREGA_MINIMO)}.`);
  if (sistecredito) {
    if (!sistecreditoListo(env)) return error("El pago con Sistecrédito todavía no está disponible. Elige otro medio de pago o escríbenos por WhatsApp.", 503);
    if (!cliente.correo) return error("Para pagar con Sistecrédito escribe tu correo.");
    if (!/^\d{5,12}$/.test(cliente.documento)) return error("Para pagar con Sistecrédito escribe tu número de cédula, solo números.");
  }
  if (!(await humanoVerificado(request, env, cuerpo.verificacion))) return error("No pudimos verificar que no eres un robot. Recarga la página e intenta de nuevo.", 403);

  const envio = await fleteColombia({ lineas, departamento: cliente.departamento, ciudad: cliente.ciudad, destinatario: cliente, contraentrega }, env);
  if (!envio.ok) return error(envio.error);

  const id = idPedido();
  const pares = C.paresEspuela(lineas);
  const regalo = C.regaloPara(pares);
  const items = [];
  if (!contraentrega) {
    lineas.forEach((l, i) => {
      const d = C.describirLinea(l);
      items.push({ id: `${l.producto}-${i + 1}`, title: `${d.nombre} (${d.detalle})`.slice(0, 250), quantity: 1, unit_price: Math.round(C.precioLinea(l, lineas).total), currency_id: "COP" });
    });
  }
  items.push({ id: "envio", title: `Envío ${envio.transportadora} a ${envio.municipio}${contraentrega ? " (contraentrega: los productos se pagan al recibir)" : ""}`.slice(0, 250), quantity: 1, unit_price: envio.valor, currency_id: "COP" });
  const total = items.reduce((s, x) => s + x.unit_price, 0);
  const minimoSTC = Number((Tienda.SISTECREDITO || {}).minimo) || 0;
  if (sistecredito && total < minimoSTC) return error(`Sistecrédito es para compras desde ${pesos(minimoSTC)} (con envío). Elige otro medio de pago.`);
  const visto = Number(cuerpo.totalVisto);
  if (Number.isFinite(visto) && visto > 0 && Math.round(visto) !== total) {
    return json({ ok: false, cambio: true, total, envio: { valor: envio.valor, transportadora: envio.transportadora, dias: envio.dias },
      error: `El total se actualizó a ${pesos(total)}${contraentrega ? " (envío)" : ""}. Revísalo y vuelve a confirmar.` }, 409);
  }

  const resumen = lineas.map((l) => { const d = C.describirLinea(l); return `${d.nombre}: ${d.detalle} = ${pesos(C.precioLinea(l, lineas).total)}`; });
  if (sistecredito) return await pagarConSistecredito(env, request, url, { id, total, subtotal, envio, cliente, lineas, resumen, regalo });
  const ahora = new Date();
  const preferencia = {
    items,
    payer: {
      name: cliente.nombre,
      ...(cliente.correo ? { email: cliente.correo } : {}),
      phone: { area_code: "57", number: cliente.celular.replace(/^\+?57/, "") },
      identification: { type: "CC", number: cliente.documento },
      address: { street_name: cliente.direccion.slice(0, 100) },
    },
    back_urls: {
      success: `${url.origin}/gracias.html`, pending: `${url.origin}/gracias.html`, failure: `${url.origin}/gracias.html`,
    },
    auto_return: "approved",
    notification_url: `${url.origin}/api/mp-webhook?source_news=webhooks`,
    external_reference: id,
    statement_descriptor: "INGESPUELISTICO",
    expires: true,
    expiration_date_from: ahora.toISOString(),
    expiration_date_to: new Date(ahora.getTime() + 48 * 3600 * 1000).toISOString(),
    metadata: {
      pedido: id, tipo: contraentrega ? "contraentrega" : "pago_en_linea",
      cliente_nombre: cliente.nombre, cliente_documento: cliente.documento, cliente_celular: cliente.celular,
      destino: `${cliente.direccion}, ${cliente.ciudad} (${cliente.departamento})`,
      productos: resumen.join(" | ").slice(0, 1500),
      subtotal_productos: subtotal, cobrar_al_recibir: contraentrega ? subtotal : 0,
      envio: `${envio.transportadora} ${envio.servicio} ${envio.dias}`.trim(), envio_valor: envio.valor, envio_peso_kg: envio.pesoKg,
      envio_recaudo: envio.recaudo || 0,
      regalo: regalo ? `${regalo.pares} pares de patapioja sintética` : "",
    },
  };

  const r = await fetchT("https://api.mercadopago.com/checkout/preferences", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.MP_ACCESS_TOKEN}`, "X-Idempotency-Key": id },
    body: JSON.stringify(preferencia),
  });
  const d = await r.json().catch(() => null);
  if (!r.ok || !d || !d.init_point) {
    console.error("Mercado Pago no creó la preferencia", r.status, JSON.stringify(d).slice(0, 500));
    return error("No pudimos abrir el pago en este momento. Intenta de nuevo o escríbenos por WhatsApp.", 502);
  }
  if (env.PEDIDOS) {
    await registrarPedidoWeb(env, {
      id, fecha: ahora.toISOString(), canal: "web", etapa: "por_pagar", tipo: preferencia.metadata.tipo,
      total, valorPedido: subtotal + envio.valor, subtotal, cobrarAlRecibir: contraentrega ? subtotal : 0,
      lineas, productos: resumen, regalo: preferencia.metadata.regalo,
      envio: { valor: envio.valor, transportadora: envio.transportadora, servicio: envio.servicio, dias: envio.dias, pesoKg: envio.pesoKg, recaudo: envio.recaudo || 0 },
      cliente: { ...cliente, pais: "CO", destino: preferencia.metadata.destino },
      pagoUrl: d.init_point, pagoVence: preferencia.expiration_date_to,
      pagos: [], historial: [{ fecha: ahora.toISOString(), texto: "Pedido creado en la página; enviado a Mercado Pago" }],
    }).catch((e) => console.error("KV pedido", e && e.message));
  }
  return json({ ok: true, pedido: id, total, envio: { valor: envio.valor, transportadora: envio.transportadora }, url: d.init_point });
}

/* ---------------- Mercado Pago: avisos (webhook) ---------------- */
async function firmaValida(request, url, env, dataId) {
  if (!env.MP_WEBHOOK_SECRET) return true; // sin clave: igual verificamos el pago consultando a Mercado Pago
  const firma = request.headers.get("x-signature");
  const reqId = request.headers.get("x-request-id");
  if (!firma) return false; // con clave configurada, todo aviso debe venir firmado
  const partes = Object.fromEntries(firma.split(",").map((p) => p.split("=").map((s) => s.trim())));
  if (!partes.ts || !partes.v1) return false;
  let manifiesto = "";
  if (dataId) manifiesto += `id:${/^[a-z0-9]+$/i.test(dataId) ? dataId.toLowerCase() : dataId};`;
  if (reqId) manifiesto += `request-id:${reqId};`;
  manifiesto += `ts:${partes.ts};`;
  const clave = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.MP_WEBHOOK_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", clave, new TextEncoder().encode(manifiesto)));
  const hex = [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (hex.length !== partes.v1.length) return false;
  let dif = 0;
  for (let i = 0; i < hex.length; i++) dif |= hex.charCodeAt(i) ^ partes.v1.charCodeAt(i);
  return dif === 0;
}

async function webhookMercadoPago(request, url, env, ctx) {
  if (request.method !== "POST") return error("Método no permitido", 405);
  const cuerpo = (await leerJSON(request)) || {};
  const tipo = url.searchParams.get("type") || url.searchParams.get("topic") || cuerpo.type || cuerpo.topic;
  const id = String(url.searchParams.get("data.id") || url.searchParams.get("id") || (cuerpo.data && cuerpo.data.id) || "");
  if (tipo !== "payment" || !/^\d{1,20}$/.test(id)) return json({ ok: true, ignorado: true });
  if (!(await firmaValida(request, url, env, id))) return error("Firma inválida", 401);
  // Se procesa antes de responder: si algo falla, respondemos 500 y Mercado Pago vuelve a intentar
  const listo = await procesarPago(id, env).catch((e) => { console.error("procesarPago", e && e.stack || e); return false; });
  return listo ? json({ ok: true }) : error("Reintentar", 500);
}

async function consultarPago(id, env) {
  const r = await fetchT(`https://api.mercadopago.com/v1/payments/${id}`, { headers: { Authorization: `Bearer ${env.MP_ACCESS_TOKEN}` } });
  if (r.status === 404) return { noExiste: true }; // por ejemplo, la notificación de prueba del panel de Mercado Pago
  return r.ok ? r.json() : null;
}

// Marcas de "ya avisado": en la base KV si existe (dura y es global); si no, en la caché (puede no existir en workers.dev)
async function yaAvisado(env, clave) {
  if (env.PEDIDOS) return Boolean(await env.PEDIDOS.get(clave));
  try { return Boolean(await caches.default.match(new Request(`https://cache.interno/${clave}`))); } catch { return false; }
}
async function marcarAvisado(env, clave) {
  if (env.PEDIDOS) return env.PEDIDOS.put(clave, "1", { expirationTtl: 30 * 86400 });
  try { await caches.default.put(new Request(`https://cache.interno/${clave}`), new Response("1", { headers: { "Cache-Control": "max-age=604800" } })); } catch {}
}

// Devuelve true si terminó (avisó o no había nada que avisar) y false si hay que reintentar
async function procesarPago(id, env) {
  const p = await consultarPago(id, env);
  if (!p) return false; // Mercado Pago no respondió: que reintente
  if (p.noExiste) return true; // pago inexistente (prueba del panel): no hay nada que hacer ni que reintentar
  if (!/^IE-\d{8}-[0-9A-F]{6}$/.test(p.external_reference || "")) return true; // no es un pago de la tienda
  // Base de pedidos: guarda el pago en el pedido y en la ficha del cliente (si falla, Mercado Pago reintenta)
  const pedido = env.PEDIDOS ? await registrarPago(env, p) : null;
  // Correo de confirmación al cliente (si dejó su correo y el envío de correos está configurado; una sola vez)
  if (p.status === "approved" && pedido) await enviarConfirmacion(env, pedido, Tienda.NEGOCIO);
  const avisos = { approved: 1, pending: 1, in_process: 1, refunded: 1, charged_back: 1, cancelled: 1 };
  if (!avisos[p.status]) return true;
  if (p.status === "cancelled" && !(await yaAvisado(env, `aviso:${id}:pending`))) return true; // solo avisa cancelación de un pendiente avisado
  // No repetir el mismo aviso
  const clave = `aviso:${id}:${p.status}`;
  if (await yaAvisado(env, clave)) return true;

  const m = p.metadata || {};
  const aprobado = p.status === "approved";
  const medio = { pse: "PSE", efecty: "Efecty", account_money: "Dinero en Mercado Pago" }[p.payment_method_id] || p.payment_type_id || p.payment_method_id || "";
  const titulos = {
    approved: "✅ <b>PAGO APROBADO</b>", pending: "⏳ <b>PAGO PENDIENTE</b> (aún no ha pagado; por ejemplo Efecty sin pagar)",
    in_process: "⏳ <b>PAGO EN REVISIÓN</b> (Mercado Pago lo está revisando; no despaches todavía)",
    refunded: "↩️ <b>PAGO DEVUELTO</b> (no despaches; si ya despachaste, revisa con el cliente)",
    charged_back: "⚠️ <b>CONTRACARGO</b> (el cliente desconoció el pago ante el banco; revisa en Mercado Pago)",
    cancelled: "❌ <b>PAGO CANCELADO</b> (venció o se canceló; no despaches)",
  };
  const lineas = [
    titulos[p.status],
    `Pedido: <b>${esc(m.pedido || p.external_reference)}</b>${p.live_mode === false ? " · PRUEBA" : ""}`,
    `Pagado: <b>${pesos(p.transaction_amount)}</b> por ${esc(medio)}`,
    m.tipo === "contraentrega" ? `💵 <b>CONTRAENTREGA</b>: la transportadora cobra ${pesos(m.cobrar_al_recibir)} al entregar (el envío ya está pagado, incluye recaudo de ${pesos(m.envio_recaudo || 0)})` : null,
    "",
    `<b>Productos</b>\n${esc(String(m.productos || "").split(" | ").map((x) => "• " + x).join("\n"))}`,
    m.regalo ? `🎁 Regalo: ${esc(m.regalo)}` : null,
    `🚚 Envío: ${esc(m.envio)} (${pesos(m.envio_valor || 0)}, ${esc(m.envio_peso_kg)} kg)`,
    "",
    `<b>Cliente</b>: ${esc(m.cliente_nombre)} · CC ${esc(m.cliente_documento)}`,
    `📱 ${esc(m.cliente_celular)}`,
    `📍 ${esc(m.destino)}`,
    `Pago Mercado Pago #${esc(p.id)}`,
    "",
    aprobado ? `👉 Siguiente paso: genera la guía en Envia con ${esc(Tienda.ENVIO_NACIONAL.transportadora)}${m.tipo === "contraentrega" ? ` <b>con contraentrega por ${pesos(m.cobrar_al_recibir)}</b>` : ""}, despacha y envíale la guía al cliente por WhatsApp.` : null,
    aprobado && env.PEDIDOS ? `📲 <a href="${Tienda.NEGOCIO.sitio}/admin/#pedido=${encodeURIComponent(m.pedido || p.external_reference)}">Abrir en la app de pedidos</a>` : null,
  ].filter((x) => x !== null).join("\n");
  if (!(await telegram(env, lineas))) return false; // Telegram falló: que Mercado Pago reintente
  await marcarAvisado(env, clave);
  return true;
}

// ¿A qué chat de Telegram van los avisos? Primero el que se conectó desde la app (guardado en la base, no se pierde
// al publicar); si no hay, el de la variable TELEGRAM_CHAT_ID de Cloudflare.
const CLAVE_CHAT_TG = "telegram:chat";
async function chatTelegram(env) {
  const guardado = env.PEDIDOS ? await env.PEDIDOS.get(CLAVE_CHAT_TG).catch(() => null) : null;
  return String(guardado || env.TELEGRAM_CHAT_ID || "").trim();
}
export { telegram as _telegram }; // solo para las pruebas
// Cada aviso va a Telegram y, al mismo tiempo, como notificación a los celulares donde se activó en la app de pedidos
async function telegram(env, mensaje, silencioso = false) {
  const push = notificar(env, { ...desdeTelegram(mensaje), silencioso }).catch((e) => { console.error("Push", e && e.message); return 0; });
  const token = String(env.TELEGRAM_TOKEN || "").trim().replace(/^bot/i, "");
  let chat = await chatTelegram(env);
  if (!token || !chat) { await push; return false; }
  const enviarA = (id) => fetchT(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: id, text: mensaje, parse_mode: "HTML", disable_web_page_preview: true, disable_notification: Boolean(silencioso) }),
  });
  let r = await enviarA(chat);
  if (!r.ok) {
    const d = await r.json().catch(() => ({}));
    const nuevo = d.parameters && d.parameters.migrate_to_chat_id;
    // Si el grupo de Telegram cambió de número, se guarda el nuevo solo y se reintenta
    if (nuevo && env.PEDIDOS) { await env.PEDIDOS.put(CLAVE_CHAT_TG, String(nuevo)); chat = String(nuevo); r = await enviarA(chat); }
    else console.error("Telegram", r.status, String(d.description || "").slice(0, 300));
  }
  await push;
  return r.ok;
}
// Conectar Telegram desde la app: el dueño le escribe /start al bot y toca "Conectar Telegram".
// Se busca el último mensaje que recibió el bot y ese chat queda guardado en la base (no depende de Cloudflare).
async function conectarTelegram(env) {
  const t = String(env.TELEGRAM_TOKEN || "").trim().replace(/^bot/i, "");
  if (!t) return { ok: false, error: "Falta TELEGRAM_TOKEN en Cloudflare." };
  const d = await (await fetchT(`https://api.telegram.org/bot${t}/getUpdates?limit=100&allowed_updates=${encodeURIComponent('["message"]')}`)).json().catch(() => ({}));
  if (!d.ok) return { ok: false, error: `Telegram no respondió: ${d.description || "sin respuesta"}` };
  const msjs = (d.result || []).map((u) => u.message).filter((m) => m && m.chat);
  const ultimo = msjs.filter((m) => /^\/start\b/i.test(m.text || "")).pop() || msjs.pop();
  if (!ultimo) return { ok: false, error: "El bot no tiene mensajes recientes. Abra el chat con el bot en Telegram, escriba /start y vuelva a tocar Conectar." };
  const c = ultimo.chat, id = String(c.id);
  await env.PEDIDOS.put(CLAVE_CHAT_TG, id);
  const nombre = c.title || [c.first_name, c.last_name].filter(Boolean).join(" ") || c.username || id;
  await fetchT(`https://api.telegram.org/bot${t}/sendMessage`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: id, text: "✅ Listo: los avisos de la tienda llegan a este chat." }) }).catch(() => null);
  return { ok: true, chat: nombre, id };
}

/* ---------------- PayPal (otros países, en dólares) ---------------- */
// Tasa del dólar en pesos: se consulta y se guarda 6 horas. Si falla, se usa la de respaldo de precios.js.
async function tasaDolar(env) {
  const respaldo = Number(Tienda.TASAS_RESPALDO.porDolar.COP);
  const valida = (v) => Number.isFinite(v) && v > 0 && Math.abs(v / respaldo - 1) < 0.3;
  try {
    if (env.PEDIDOS) { const g = Number(await env.PEDIDOS.get("tasa:COP")); if (valida(g)) return g; }
    const r = await fetchT("https://open.er-api.com/v6/latest/USD", {}, 5000);
    const v = Number(((await r.json()) || {}).rates?.COP);
    if (valida(v)) { if (env.PEDIDOS) await env.PEDIDOS.put("tasa:COP", String(v), { expirationTtl: 6 * 3600 }); return v; }
  } catch (e) { console.log("tasa del dólar", e && e.message); }
  return respaldo;
}
// Todas las tasas del día (unidades de cada moneda por 1 dólar), para que el agente de WhatsApp dé precios en
// colones, soles, pesos mexicanos, reales… Se guardan 6 horas. Si la consulta falla, se usan las de respaldo de precios.js.
async function tasasDelDia(env) {
  const respaldo = { ...Tienda.TASAS_RESPALDO.porDolar };
  const sirve = (d) => d && d.porDolar && Number(d.porDolar.COP) > 0 && Math.abs(Number(d.porDolar.COP) / respaldo.COP - 1) < 0.3;
  try {
    if (env.PEDIDOS) { const g = await env.PEDIDOS.get("tasas:USD"); if (g) { const d = JSON.parse(g); if (sirve(d)) return d; } }
    const r = await fetchT("https://open.er-api.com/v6/latest/USD", {}, 5000);
    const j = (await r.json()) || {};
    const porDolar = Object.fromEntries(Object.entries(j.rates || {}).filter(([k, v]) => /^[A-Z]{3}$/.test(k) && Number(v) > 0).map(([k, v]) => [k, Number(v)]));
    const d = { porDolar, fecha: fechaCO(Date.parse(j.time_last_update_utc || "") || Date.now()), fuente: "del día" };
    if (sirve(d)) { if (env.PEDIDOS) await env.PEDIDOS.put("tasas:USD", JSON.stringify(d), { expirationTtl: 6 * 3600 }); return d; }
  } catch (e) { console.log("tasas del día", e && e.message); }
  return { porDolar: respaldo, fecha: Tienda.TASAS_RESPALDO.fecha, fuente: "respaldo" };
}
const nombrePais = (iso) => { try { return new Intl.DisplayNames(["es"], { type: "region" }).of(iso); } catch { return iso; } };
const dolares = (n) => `USD ${Number(n || 0).toFixed(2)}`;

async function crearPedidoPaypal(cuerpo, url, env, request) {
  if (!Tienda.PAYPAL.activo || !paypalListo(env)) return error("El pago con PayPal todavía no está disponible. Escríbenos por WhatsApp.", 503);
  const lineas = lineasLimpias(cuerpo.pedido);
  if (!lineas) return error("El pedido no es válido. Recarga la página e intenta de nuevo.");
  const faltaMinPP = C.faltaMinimo(lineas);
  if (faltaMinPP) return error(faltaMinPP);
  const c = cuerpo.cliente || {};
  const cliente = {
    nombre: texto(c.nombre, 80), documento: texto(c.documento, 20).replace(/[^0-9A-Za-z-]/g, ""),
    celular: texto(c.celular, 20).replace(/[^\d+]/g, ""), pais: texto(c.pais, 2).toUpperCase(),
    departamento: texto(c.region, 80), ciudad: texto(c.ciudad, 80), direccion: texto(c.direccion, 150),
    correo: correoValido(texto(c.correo, 120)) ? texto(c.correo, 120).toLowerCase() : "",
  };
  if (!/^[A-Z]{2}$/.test(cliente.pais) || cliente.pais === "CO") return error("Elige tu país.");
  if ((Tienda.NEGOCIO.paisesSinEnvio || {})[cliente.pais]) return error("No enviamos a ese país por restricciones de importación.");
  if (!cliente.nombre || !cliente.documento || cliente.celular.length < 8 || !cliente.departamento || !cliente.ciudad || !cliente.direccion) {
    return error("Faltan datos de envío. Revisa nombre, documento, celular, región, ciudad y dirección.");
  }
  if (cuerpo.acepto !== true) return error("Debes autorizar el tratamiento de tus datos.");
  if (!(await humanoVerificado(request, env, cuerpo.verificacion))) return error("No pudimos verificar que no eres un robot. Recarga la página e intenta de nuevo.", 403);

  const tasa = await tasaDolar(env);
  const recargo = Math.max(0, Number(Tienda.PAYPAL.recargoPorcentaje) || 0);
  const subtotal = Math.round(C.subtotal(lineas));
  const items = lineas.map((l) => {
    const d = C.describirLinea(l), cop = C.precioLinea(l, lineas).total;
    return { nombre: `${d.nombre} (${d.detalle})`, centavos: Math.round((cop / tasa) * (1 + recargo / 100) * 100), cop };
  });
  // Envío: el que eligió el cliente (envío propio en PA/CR o DHL). El precio se recalcula aquí, no se confía en la página.
  cliente.postal = destinoInternacional(c).postal;
  const { opciones, dhl } = await opcionesInternacionales(lineas, destinoInternacional({ ...c, ...cliente, region: cliente.departamento }), env);
  const envio = opciones.find((o) => o.id === cuerpo.envio) || (cuerpo.envio ? null : opciones[0]);
  if (!envio) return error(cuerpo.envio === "dhl" ? (dhl.error || "No pudimos cotizar DHL. Escríbenos por WhatsApp.") : "Para tu país cotizamos el envío por WhatsApp.");
  if (Number.isFinite(Number(cuerpo.envioUSD)) && Number(cuerpo.envioUSD) > 0 && Math.abs(Number(cuerpo.envioUSD) - envio.usd) >= 1) {
    return json({ ok: false, cambio: true, error: `El envío cambió a USD ${envio.usd}. Revisa el total y confirma de nuevo.`, opciones: opciones.map(({ carrier, service, ciudadDHL, aprox, ...o }) => o) }, 409);
  }
  const envioUSD = envio.usd;
  const pesoKg = Math.round(C.pesoGramos(lineas) / 10) / 100;
  const detalleEnvio = envio.id === "dhl" ? `DHL Express a ${nombrePais(cliente.pais)}${envio.dias ? ` (${envio.dias})` : ""}` : `Envío propio puerta a puerta a ${nombrePais(cliente.pais)}`;
  const id = idPedido();
  const orden = await crearOrden(env, { id, lineas: items, envioCentavos: Math.round(envioUSD * 100), cliente: { ...cliente, region: cliente.departamento }, origen: url.origin })
    .catch((e) => { console.error("PayPal", e && e.message); return null; });
  if (!orden) return error("No pudimos abrir PayPal en este momento. Intenta de nuevo o escríbenos por WhatsApp.", 502);
  const total = orden.totalCentavos / 100;
  const regalo = C.regaloPara(C.paresEspuela(lineas));
  if (env.PEDIDOS) {
    const ahora = new Date().toISOString();
    await registrarPedidoWeb(env, {
      id, fecha: ahora, canal: "web", etapa: "por_pagar", tipo: "paypal", metodo: "paypal", moneda: "USD",
      total, valorPedido: Math.round(subtotal + envioUSD * tasa), subtotal, tasa, recargoPorcentaje: recargo,
      lineas, productos: items.map((x) => `${x.nombre} = ${pesos(x.cop)} (${dolares(x.centavos / 100)})`), regalo: regalo ? `${regalo.pares} pares de patapioja sintética` : "",
      envio: { valor: envioUSD, moneda: "USD", detalle: detalleEnvio + (envio.aprox ? ` · cotizado con ${envio.ciudadDHL}: confirma en Envia si ${cliente.ciudad} tiene recargo de zona remota` : ""), pesoKg, tipo: envio.id, ...(envio.id === "dhl" ? { carrier: envio.carrier, service: envio.service, ciudadDHL: envio.ciudadDHL } : {}) },
      cliente: { ...cliente, destino: `${cliente.direccion}, ${cliente.ciudad}, ${cliente.departamento}${cliente.postal ? ` ${cliente.postal}` : ""} (${nombrePais(cliente.pais)})` },
      paypalOrden: orden.orden, pagos: [], historial: [{ fecha: ahora, texto: `Pedido creado en la página; enviado a PayPal (orden ${orden.orden})` }],
    }).catch((e) => console.error("KV pedido PayPal", e && e.message));
  }
  return json({ ok: true, pedido: id, total, moneda: "USD", url: orden.url });
}

// Guarda el resultado de PayPal en la base y avisa por Telegram (una vez por estado)
async function registrarPagoPaypal(env, r) {
  // Sin cobro y sin aprobación del cliente: no hay pago que registrar (el pedido sigue por pagar)
  if (!r.captura && !["APPROVED", "COMPLETED"].includes(r.estadoOrden)) return "sin_pagar";
  const estado = ESTADO_PAYPAL[r.estado] || (r.estadoOrden === "APPROVED" ? "rejected" : "pending");
  const pagoMP = {
    id: r.captura || r.orden, status: estado, status_detail: r.problema || r.estado, payment_method_id: "paypal",
    transaction_amount: r.monto, external_reference: r.pedido, metadata: { pedido: r.pedido }, date_created: new Date().toISOString(),
    live_mode: String(env.PAYPAL_MODO || "").toLowerCase() === "live",
  };
  const p = env.PEDIDOS ? await registrarPago(env, pagoMP) : null;
  if (estado === "approved" && p) await enviarConfirmacion(env, p, Tienda.NEGOCIO);
  if (!["approved", "pending"].includes(estado)) return estado;
  const clave = `aviso:pp:${pagoMP.id}:${estado}`;
  if (await yaAvisado(env, clave)) return estado;
  const cl = (p && p.cliente) || {};
  const mensaje = [
    estado === "approved" ? "✅ <b>PAGO APROBADO · PAYPAL</b>" : "⏳ <b>PAGO PENDIENTE · PAYPAL</b> (PayPal lo está revisando; no despaches todavía)",
    `Pedido: <b>${esc(r.pedido)}</b>${pagoMP.live_mode ? "" : " · PRUEBA (sandbox)"}`,
    `Pagado: <b>${dolares(r.monto)}</b> por PayPal${p && p.tasa ? ` (≈ ${pesos(r.monto * p.tasa)} COP)` : ""}`,
    "",
    p ? `<b>Productos</b>\n${esc((p.productos || []).map((x) => "• " + x).join("\n"))}` : null,
    p && p.regalo ? `🎁 Regalo: ${esc(p.regalo)}` : null,
    p ? `🌎 Envío: ${esc(p.envio.detalle)} (${dolares(p.envio.valor)}, ${esc(p.envio.pesoKg)} kg)` : null,
    "",
    p ? `<b>Cliente</b>: ${esc(cl.nombre)} · Doc. ${esc(cl.documento)}` : null,
    p ? `📱 ${esc(cl.celular)}` : null,
    p ? `📍 ${esc(cl.destino)}` : null,
    r.pagador && r.pagador.correo ? `✉️ PayPal: ${esc(r.pagador.correo)}` : null,
    `Orden PayPal ${esc(r.orden)}${r.captura ? ` · cobro ${esc(r.captura)}` : ""}`,
    "",
    estado === "approved" ? (p && p.envio && p.envio.tipo === "dhl"
      ? "👉 Siguiente paso: genera la guía de DHL en Envia (internacional, con factura comercial), despacha y envíale la guía al cliente por WhatsApp."
      : "👉 Siguiente paso: despacha por envío propio y envíale la guía al cliente por WhatsApp.") : null,
  ].filter((x) => x !== null).join("\n");
  if (await telegram(env, mensaje)) await marcarAvisado(env, clave);
  return estado;
}

async function capturarPaypal(cuerpo, env) {
  if (!paypalListo(env)) return error("PayPal no está configurado.", 503);
  const orden = String(cuerpo.orden || "");
  if (!/^[A-Z0-9]{8,40}$/.test(orden)) return error("Orden no válida");
  const r = await capturarOrden(env, orden).catch((e) => { console.error("PayPal capturar", e && e.message); return { ok: false }; });
  if (!r.ok) return error("No pudimos confirmar el pago con PayPal. Si ya pagaste, escríbenos con tu número de pedido.", 502);
  if (!/^IE-\d{8}-[0-9A-F]{6}$/.test(r.pedido) || (cuerpo.pedido && cuerpo.pedido !== r.pedido)) return error("No encontramos ese pago", 404);
  const estado = await registrarPagoPaypal(env, r);
  return json({ ok: true, estado, pedido: r.pedido, total: r.monto, moneda: "USD" });
}

// Tarea programada: si el cliente aprobó en PayPal pero cerró la página antes de volver, se cobra aquí
async function rescatarPaypal(env, p) {
  if (p.metodo !== "paypal" || !p.paypalOrden || !paypalListo(env)) return false;
  const o = await consultarOrden(env, p.paypalOrden).catch(() => null);
  if (!o || !o.ok) return false;
  if (o.d.status === "APPROVED" || o.d.status === "COMPLETED") {
    const r = await capturarOrden(env, p.paypalOrden).catch(() => null);
    if (r && r.ok && r.pedido === p.id) { const e = await registrarPagoPaypal(env, r); return e === "approved" || e === "pending"; }
  }
  return false;
}

/* ---------------- Sistecrédito (compra a cuotas en Colombia) ---------------- */
// Crea la transacción, espera la URL de Sistecrédito y guarda el pedido "por pagar". El pago se confirma después
// por el aviso (/api/sistecredito/confirmacion), por la página de gracias o por la tarea programada.
async function pagarConSistecredito(env, request, url, { id, total, subtotal, envio, cliente, lineas, resumen, regalo }) {
  // Simulación (sandbox) solo en pruebas, o en producción mientras la opción esté oculta a los clientes
  const simular = simulacion(env, !(Tienda.SISTECREDITO || {}).activo);
  const r = await iniciarPago(env, { id, total, cliente, origen: url.origin, ip: request.headers.get("CF-Connecting-IP") || "", simular });
  if (!r.ok) {
    console.error("Sistecrédito no abrió el pago", id, r.detalle || "");
    return error(r.error, 502);
  }
  if (env.PEDIDOS) {
    const ahora = new Date().toISOString();
    await registrarPedidoWeb(env, {
      id, fecha: ahora, canal: "web", etapa: "por_pagar", tipo: "sistecredito", metodo: "sistecredito",
      total, valorPedido: total, subtotal, cobrarAlRecibir: 0,
      lineas, productos: resumen, regalo: regalo ? `${regalo.pares} pares de patapioja sintética` : "",
      envio: { valor: envio.valor, transportadora: envio.transportadora, servicio: envio.servicio, dias: envio.dias, pesoKg: envio.pesoKg, recaudo: 0 },
      cliente: { ...cliente, pais: "CO", destino: `${cliente.direccion}, ${cliente.ciudad} (${cliente.departamento})` },
      stcId: r.id, stcAmbiente: ambienteSTC(env), ...(simular ? { stcSimulado: simular } : {}),
      pagos: [], historial: [{ fecha: ahora, texto: `Pedido creado en la página; enviado a Sistecrédito (transacción ${r.id}${simular ? `, PRUEBA SIMULADA: ${simular}` : esPrueba(env) ? ", ambiente de PRUEBAS" : ""})` }],
    }).catch((e) => console.error("KV pedido Sistecrédito", e && e.message));
  }
  return json({ ok: true, pedido: id, total, envio: { valor: envio.valor, transportadora: envio.transportadora }, url: r.url, medio: "sistecredito" });
}

// Consulta la transacción en Sistecrédito (la fuente de verdad) y la registra en el pedido.
// Devuelve { estado: approved | pending | rejected | revisar | ajeno, pedido, total } o { reintentar: true }.
async function procesarSistecredito(env, id, pedidoEsperado = "") {
  if (!idValido(id)) return { estado: "ajeno" };
  const g = await consultarTransaccion(env, id).catch((e) => { console.error("Sistecrédito consulta", e && e.message); return null; });
  if (!g) return { reintentar: true };
  // "No existe" (708/735) = aviso falso o de otra tienda. Configuración (685…), claves o caída de Sistecrédito: reintentar
  if (!g.ok) { if (noExiste(g)) return { estado: "ajeno" }; console.error("Sistecrédito consulta", g.http, g.codigo, g.mensaje); return { reintentar: true }; }
  const d = g.data;
  // Debe ser la transacción pedida, de esta tienda y de un pedido de la página
  if (String(d._id || "") !== id) return { estado: "ajeno" };
  if (d.storeId && String(d.storeId) !== String(env.STC_TIENDA || "").trim()) return { estado: "ajeno" };
  const pedido = pedidoDeFactura(d.invoice);
  if (!pedido || (pedidoEsperado && (pedidoDeFactura(pedidoEsperado) || pedidoEsperado) !== pedido)) return { estado: "ajeno" };
  const est = estadoDe(d), estado = estadoTienda(est), valor = Math.round(Number(d.value) || 0);
  if (estado === "pending") return { estado, pedido, total: valor };
  const p0 = env.PEDIDOS ? await leerPedido(env, pedido).catch(() => null) : null;
  // Prueba simulada: no es plata. Se anota, se avisa como PRUEBA y el pedido queda cancelado (nunca "por despachar")
  if (p0 && p0.stcSimulado) return await cerrarSimulacion(env, p0, id, est, estado, valor);
  // Si Sistecrédito aprobó un valor distinto al del pedido, no se marca pagado: Alexander lo revisa
  if (estado === "approved" && p0 && Math.round(Number(p0.total)) !== valor) {
    const clave = `aviso:stc:${id}:valor`;
    if (!(await yaAvisado(env, clave)) && (await telegram(env, `⚠️ <b>SISTECRÉDITO: VALOR DISTINTO</b>\nPedido <b>${esc(pedido)}</b>: el pedido es de ${pesos(p0.total)} y Sistecrédito aprobó ${pesos(valor)}.\nNo despaches hasta revisarlo en Sistecrédito. Transacción ${esc(id)}.`))) await marcarAvisado(env, clave);
    return { estado: "revisar", pedido, total: valor };
  }
  const prueba = esPrueba(env);
  const pago = {
    id, status: estado, status_detail: est, payment_method_id: "sistecredito", transaction_amount: valor,
    external_reference: pedido, metadata: { pedido }, date_created: new Date().toISOString(), live_mode: !prueba,
  };
  const p = env.PEDIDOS ? await registrarPago(env, pago) : null;
  if (estado !== "approved") return { estado, pedido, total: valor };
  if (p) await enviarConfirmacion(env, p, Tienda.NEGOCIO);
  const clave = `aviso:stc:${id}:approved`;
  if (!(await yaAvisado(env, clave))) {
    if (!(await telegram(env, mensajeSistecredito(p, pedido, valor, d, prueba)))) return { reintentar: true };
    await marcarAvisado(env, clave);
  }
  return { estado, pedido, total: valor };
}

function mensajeSistecredito(p, pedido, valor, d, prueba) {
  const cl = (p && p.cliente) || {}, rm = d.paymentMethodResponse || {};
  return [
    "✅ <b>PAGO APROBADO · SISTECRÉDITO</b> (compra a cuotas)",
    `Pedido: <b>${esc(pedido)}</b>${prueba ? " · PRUEBA (ambiente Staging): <b>no despaches</b>" : ""}`,
    `Pagado: <b>${pesos(valor)}</b> con crédito Sistecrédito`,
    "",
    p ? `<b>Productos</b>\n${esc((p.productos || []).map((x) => "• " + x).join("\n"))}` : null,
    p && p.regalo ? `🎁 Regalo: ${esc(p.regalo)}` : null,
    p && p.envio ? `🚚 Envío: ${esc(p.envio.transportadora)} ${esc(p.envio.dias || "")} (${pesos(p.envio.valor)}, ${esc(p.envio.pesoKg)} kg)` : null,
    "",
    p ? `<b>Cliente</b>: ${esc(cl.nombre)} · CC ${esc(cl.documento)}` : null,
    p ? `📱 ${esc(cl.celular)}` : null,
    p ? `📍 ${esc(cl.destino)}` : null,
    `Transacción Sistecrédito ${esc(d._id)}${rm.authorizationCode ? ` · autorización ${esc(rm.authorizationCode)}` : ""}`,
    "",
    prueba ? null : `👉 Siguiente paso: genera la guía en Envia con ${esc(Tienda.ENVIO_NACIONAL.transportadora)}, despacha y envíale la guía al cliente por WhatsApp.`,
    p ? `📲 <a href="${Tienda.NEGOCIO.sitio}/admin/#pedido=${encodeURIComponent(pedido)}">Abrir en la app de pedidos</a>` : null,
  ].filter((x) => x !== null).join("\n");
}

async function cerrarSimulacion(env, p, id, est, estado, valor) {
  const clave = `aviso:stc:${id}:simulado`;
  if (!(await yaAvisado(env, clave))) {
    p.etapa = "cancelado";
    p.historial = Array.isArray(p.historial) ? p.historial : [];
    p.historial.push({ fecha: new Date().toISOString(), texto: `PRUEBA SIMULADA de Sistecrédito: respondió ${est} (no es un pago real) → Cancelado` });
    await guardarPedido(env, p);
    await env.PEDIDOS.delete(`abierto:${p.id}`);
    if (!(await telegram(env, `🧪 <b>PRUEBA SIMULADA · SISTECRÉDITO</b>\nPedido <b>${esc(p.id)}</b>: Sistecrédito respondió <b>${esc(est)}</b> por ${pesos(valor)}.\nEs una simulación: <b>no es un pago real, no despaches</b>. El pedido quedó cancelado.\nLa conexión con Sistecrédito funciona de punta a punta.`))) return { reintentar: true };
    await marcarAvisado(env, clave);
  }
  return { estado, pedido: p.id, total: valor, simulado: true };
}

// Aviso de Sistecrédito (POST con el cuerpo de la transacción, o GET con los mismos datos en la dirección)
async function confirmacionSistecredito(request, url, env) {
  let d;
  if (request.method === "POST") d = (await leerJSON(request)) || {};
  else if (request.method === "GET") d = Object.fromEntries(url.searchParams);
  else return error("Método no permitido", 405);
  if (d && d.data && typeof d.data === "object") d = d.data;
  const id = String((d && (d._id || d.paymentRef)) || "");
  if (!idValido(id)) return json({ ok: true, ignorado: true });
  if (!sistecreditoListo(env)) return error("Sistecrédito no está configurado", 503);
  const r = await procesarSistecredito(env, id, String((d && d.invoice) || ""));
  return r.reintentar ? error("Reintentar", 500) : json({ ok: true });
}

// Página de gracias: estado de la compra con Sistecrédito (también la registra si el aviso aún no llegó)
async function estadoSistecredito(id, ref, env) {
  if (!idValido(id) || !sistecreditoListo(env)) return error("Pago no válido");
  const r = await procesarSistecredito(env, id, ref);
  if (r.reintentar) return error("No pudimos consultar Sistecrédito", 502);
  if (!r.pedido) return error("No encontramos ese pago", 404);
  const base = { ok: true, estado: r.estado, medio: "sistecredito", contraentrega: false, ...(r.simulado ? { simulado: true } : {}) };
  if (!ref) return json(base);
  const ped = env.PEDIDOS ? await leerPedido(env, r.pedido).catch(() => null) : null;
  const resumen = ped ? { productos: ped.productos || [], regalo: ped.regalo || "", envio: ped.envio ? { valor: ped.envio.valor, transportadora: ped.envio.transportadora || "", dias: ped.envio.dias || "" } : null, cobrarAlRecibir: 0, ciudad: (ped.cliente && ped.cliente.ciudad) || "" } : null;
  return json({ ...base, pedido: r.pedido, total: r.total, valorPedido: r.total, resumen });
}

// Tarea programada: si el cliente pagó y cerró la página antes de volver (y el aviso no llegó), se registra aquí
async function rescatarSistecredito(env, p) {
  if (p.metodo !== "sistecredito" || !p.stcId || !sistecreditoListo(env)) return false;
  const r = await procesarSistecredito(env, p.stcId, p.id).catch(() => ({}));
  return r.estado === "approved" || r.estado === "revisar";
}

/* ---------------- Agenda de llamadas (Google Calendar) ---------------- */
let ocupadoGuardado = null; // { hasta, lista } — se guarda 1 minuto para no consultar a Google en cada visita
async function listaOcupado(env, forzar = false) {
  if (!forzar && ocupadoGuardado && ocupadoGuardado.hasta > Date.now()) return ocupadoGuardado.lista;
  const desde = new Date(), hasta = new Date(Date.now() + 32 * 86400000);
  const lista = await ocupado(env, calendarioId(env, Tienda.NEGOCIO.correo), desde.toISOString(), hasta.toISOString());
  ocupadoGuardado = { hasta: Date.now() + 60000, lista };
  return lista;
}
async function agendaOcupado(env) {
  if (!cuentaServicio(env)) return json({ ok: true, activo: false });
  try { return json({ ok: true, activo: true, ocupado: await listaOcupado(env) }); }
  catch (e) { console.error("Google Calendar", e && e.message); return json({ ok: true, activo: false }); }
}
// Núcleo de la agenda: lo usan la página web (/api/agenda) y el agente de WhatsApp
const fechaCO = (ms) => new Date(ms - 5 * 3600e3).toISOString().slice(0, 10);
const textoCuando = (ms) => new Intl.DateTimeFormat("es-CO", { timeZone: "America/Bogota", weekday: "long", day: "numeric", month: "long", hour: "numeric", minute: "2-digit" }).format(new Date(ms));

// Próximos horarios libres, en orden y seguidos (los más cercanos primero): así las llamadas quedan juntas y organizadas,
// no una en la mañana y otra en la tarde. Con franja, solo la mañana o solo la tarde.
async function horariosLlamada(env, { franja = "", desde = "", max = 6, fresco = false } = {}) {
  if (!cuentaServicio(env)) return { activa: false };
  const A = Tienda.AGENDA, lista = await listaOcupado(env, fresco), ahora = Date.now(), libres = [];
  for (let k = 0; k <= A.diasAMostrar && libres.length < max; k++) {
    const dia = fechaCO(ahora + k * 86400000);
    if (/^\d{4}-\d{2}-\d{2}$/.test(desde) && dia < desde) continue;
    const delDia = C.horasAgenda(dia).filter((t) => {
      const inicio = C.instanteColombia(dia, t), fin = inicio + A.duracionMinutos * 60000;
      if (inicio < ahora + A.anticipacionMinutos * 60000) return false;
      if (franja === "manana" && t >= 12 * 60) return false;
      if (franja === "tarde" && t < 12 * 60) return false;
      return !lista.some((o) => inicio < Date.parse(o.fin) && fin > Date.parse(o.inicio));
    });
    for (const t of delDia) if (libres.length < max) libres.push({ dia, minutos: t, texto: textoCuando(C.instanteColombia(dia, t)) });
  }
  return { activa: true, libres };
}

// Crea la cita en Google Calendar y avisa por Telegram. Devuelve { ok, estado, error, cuando, ocupado }
async function reservarLlamada({ nombre, pais, celular, dia, hora, productos = [], nota = "", origen = "la página web", cid = "", etiqueta = "", temperatura = "" }, env) {
  if (!cuentaServicio(env)) return { ok: false, estado: 503, inactiva: true, error: "La agenda en línea no está activa. Escríbenos por WhatsApp." };
  const v = validarHorario(dia, hora);
  if (v.error) return { ok: false, estado: 400, error: v.error };
  const { inicio, fin } = v;
  // Freno contra abuso: máximo 2 citas por celular al día
  if (env.PEDIDOS) {
    const kc = `agenda:cel:${celular}`, nc = Number(await env.PEDIDOS.get(kc)) || 0;
    if (nc >= 2) return { ok: false, estado: 429, error: "Ya tienes llamadas agendadas. Si necesitas otra, escríbenos por WhatsApp." };
    await env.PEDIDOS.put(kc, String(nc + 1), { expirationTtl: 86400 });
  }
  let lista;
  try { lista = await listaOcupado(env, true); } catch (e) { console.error("Google Calendar", e && e.message); return { ok: false, estado: 502, error: "No pudimos revisar la agenda en este momento." }; }
  if (lista.some((o) => inicio < Date.parse(o.fin) && fin > Date.parse(o.inicio))) return { ok: false, estado: 409, error: "Esa hora se acaba de ocupar. Elige otra.", ocupado: lista };
  const cuando = textoCuando(inicio);
  const wa = `https://wa.me/${celular.replace(/\D/g, "")}`;
  let evento;
  try {
    evento = await crearEvento(env, calendarioId(env, Tienda.NEGOCIO.correo), {
      inicio: new Date(inicio).toISOString(), fin: new Date(fin).toISOString(),
      titulo: `📞${etiqueta ? etiqueta.split(" ")[0] : ""} Llamar a ${nombre} (${pais || "?"})`,
      descripcion: [etiqueta ? `Cliente ${etiqueta}` : "", `Celular: ${celular}`, `WhatsApp: ${wa}`, `País: ${pais}`, `Productos de interés: ${productos.join(", ") || "por definir"}`, nota ? `Comentario: ${nota}` : "", "", `Agendada desde ${origen}.`].filter((x) => x !== "").join("\n"),
    });
  } catch (e) { console.error("Google Calendar evento", e && e.message); return { ok: false, estado: 502, error: "No pudimos guardar la cita en este momento." }; }
  ocupadoGuardado = null;
  await telegram(env, [
    `📞 <b>LLAMADA AGENDADA</b>${etiqueta ? ` · ${esc(etiqueta)}` : ""}`,
    `🗓 ${esc(cuando)} (hora de Colombia)`,
    `<b>${esc(nombre)}</b> · ${esc(pais)}`,
    `📱 ${esc(celular)} · <a href="${esc(wa)}">WhatsApp</a>`,
    `Productos: ${esc(productos.join(", ") || "por definir")}`,
    nota ? `Comentario: ${esc(nota)}` : null,
    `Agendada desde ${esc(origen)}.`,
  ].filter((x) => x !== null).join("\n"));
  await central(env, "agregar", { tipo: "llamada", cid, tel: celular, nombre, motivo: [productos.join(", "), nota].filter(Boolean).join(" · "), eventoId: evento && evento.id, inicio: new Date(inicio).toISOString(), cuando, temperatura });
  return { ok: true, inicio: new Date(inicio).toISOString(), cuando, eventoId: evento && evento.id };
}

function validarHorario(dia, hora) {
  const A = Tienda.AGENDA;
  if (!C.horasAgenda(dia).includes(hora)) return { error: "Esa hora no está dentro del horario de llamadas." };
  const inicio = C.instanteColombia(dia, hora), fin = inicio + A.duracionMinutos * 60000;
  if (inicio < Date.now() + (A.anticipacionMinutos - 5) * 60000 || inicio > Date.now() + 31 * 86400000) return { error: "Elige una hora más adelante." };
  return { inicio, fin };
}

// Cambia de horario una cita que ya existe (la misma cita; si la borraron del calendario, se crea de nuevo)
async function moverLlamada({ eventoId, nombre, pais, celular, dia, hora, cuandoAntes = "", origen = "WhatsApp" }, env) {
  if (!cuentaServicio(env)) return { ok: false, estado: 503, inactiva: true, error: "La agenda en línea no está activa." };
  const v = validarHorario(dia, hora);
  if (v.error) return { ok: false, estado: 400, error: v.error };
  const { inicio, fin } = v;
  let lista;
  try { lista = await listaOcupado(env, true); } catch (e) { console.error("Google Calendar", e && e.message); return { ok: false, estado: 502, error: "No pudimos revisar la agenda en este momento." }; }
  if (lista.some((o) => inicio < Date.parse(o.fin) && fin > Date.parse(o.inicio))) return { ok: false, estado: 409, error: "Esa hora ya está ocupada. Elige otra.", ocupado: lista };
  const cuando = textoCuando(inicio);
  let r;
  try { r = await moverEvento(env, calendarioId(env, Tienda.NEGOCIO.correo), eventoId, { inicio: new Date(inicio).toISOString(), fin: new Date(fin).toISOString() }); }
  catch (e) { console.error("Google Calendar mover", e && e.message); return { ok: false, estado: 502, error: "No pudimos cambiar la cita en este momento." }; }
  if (r.noExiste) return reservarLlamada({ nombre, pais, celular, dia, hora, nota: "Reagendada (la cita anterior ya no estaba en el calendario).", origen }, env);
  ocupadoGuardado = null;
  const wa = `https://wa.me/${String(celular || "").replace(/\D/g, "")}`;
  await telegram(env, [
    "🔁 <b>LLAMADA REPROGRAMADA</b>",
    cuandoAntes ? `Antes: ${esc(cuandoAntes)}` : null,
    `🗓 Ahora: ${esc(cuando)} (hora de Colombia)`,
    `<b>${esc(nombre)}</b>${pais ? " · " + esc(pais) : ""}`,
    `📱 ${esc(celular)} · <a href="${esc(wa)}">WhatsApp</a>`,
    `Cambiada desde ${esc(origen)}. Es la misma cita en el calendario.`,
  ].filter((x) => x !== null).join("\n"));
  await central(env, "agregar", { tipo: "llamada", tel: celular, nombre, eventoId: r.id, inicio: new Date(inicio).toISOString(), cuando });
  return { ok: true, inicio: new Date(inicio).toISOString(), cuando, eventoId: r.id };
}

// Cancela una cita: se borra del calendario y se avisa a Alexander
async function cancelarLlamada({ eventoId, nombre, celular, cuando = "", motivo = "", origen = "WhatsApp" }, env) {
  if (!cuentaServicio(env)) return { ok: false, estado: 503, inactiva: true, error: "La agenda en línea no está activa." };
  try { await borrarEvento(env, calendarioId(env, Tienda.NEGOCIO.correo), eventoId); }
  catch (e) { console.error("Google Calendar borrar", e && e.message); return { ok: false, estado: 502, error: "No pudimos cancelar la cita en este momento." }; }
  ocupadoGuardado = null;
  await central(env, "cerrar", { eventoId, como: "cancelada" });
  await telegram(env, [
    "❌ <b>LLAMADA CANCELADA</b>",
    cuando ? `🗓 Era: ${esc(cuando)}` : null,
    `<b>${esc(nombre)}</b> · 📱 ${esc(celular)}`,
    motivo ? `Motivo: ${esc(motivo)}` : null,
    `Cancelada desde ${esc(origen)}. Ya se borró del calendario.`,
  ].filter((x) => x !== null).join("\n"));
  return { ok: true };
}

async function agendarLlamada(c, env, request) {
  if (!cuentaServicio(env)) return error("La agenda en línea no está activa. Escríbenos por WhatsApp.", 503);
  const nombre = texto(c.nombre, 80), pais = texto(c.pais, 40), celular = texto(c.celular, 20).replace(/[^\d+]/g, "");
  const dia = String(c.dia || ""), hora = Number(c.hora);
  const productos = (Array.isArray(c.productos) ? c.productos : []).slice(0, 12).map((x) => texto(x, 60)).filter(Boolean);
  const nota = texto(c.nota, 200);
  if (!nombre || !/^\+\d{8,15}$/.test(celular)) return error("Revisa tu nombre y tu celular.");
  if (c.acepto !== true) return error("Para agendar, autoriza el tratamiento de tus datos.");
  // Freno contra abuso por conexión (el de celular está en reservarLlamada)
  if (env.PEDIDOS) {
    const ki = `agenda:ip:${request.headers.get("CF-Connecting-IP") || "x"}`, ni = Number(await env.PEDIDOS.get(ki)) || 0;
    if (ni >= 4) return error("Ya tienes llamadas agendadas. Si necesitas otra, escríbenos por WhatsApp.", 429);
    await env.PEDIDOS.put(ki, String(ni + 1), { expirationTtl: 86400 });
  }
  const r = await agendaEnOrden(env, "reservar", { nombre, pais, celular, dia, hora, productos, nota, origen: "la página web" });
  if (r.estado === 409) return json({ ok: false, error: r.error, ocupado: r.ocupado }, 409);
  if (!r.ok) return error(r.error, r.estado || 400);
  return json({ ok: true, inicio: r.inicio });
}

/* ---------------- Estado del pago (página de gracias) ---------------- */
async function estadoPago(url, env) {
  let id = url.searchParams.get("pago") || "";
  const ref = url.searchParams.get("pedido") || "";
  const stc = url.searchParams.get("stc") || "";
  if (stc) return await estadoSistecredito(stc, ref, env);
  const orden = url.searchParams.get("orden") || "";
  // Si Mercado Pago no devolvió el número de pago, se busca en la orden
  if (!/^\d{1,20}$/.test(id) && /^\d{1,20}$/.test(orden)) {
    const r = await fetchT(`https://api.mercadopago.com/merchant_orders/${orden}`, { headers: { Authorization: `Bearer ${env.MP_ACCESS_TOKEN}` } });
    const o = r.ok ? await r.json() : null;
    const pagos = (o && o.payments) || [];
    const elegido = pagos.find((x) => x.status === "approved") || pagos[pagos.length - 1];
    if (elegido) id = String(elegido.id);
  }
  if (!/^\d{1,20}$/.test(id)) return error("Pago no válido");
  const p = await consultarPago(id, env);
  if (!p) { console.log("estado: pago no encontrado", id); return error("No encontramos ese pago", 404); }
  const propio = /^IE-\d{8}-[0-9A-F]{6}$/.test(p.external_reference || "");
  if (!propio || (ref && ref !== p.external_reference)) { console.log("estado: referencia distinta", id, ref, p.external_reference); return error("No encontramos ese pago", 404); }
  const m = p.metadata || {};
  const base = { ok: true, estado: p.status, medio: p.payment_method_id, contraentrega: m.tipo === "contraentrega" };
  if (!ref) return json(base); // sin número de pedido no se muestran montos
  // Acuse de recibo: resumen del pedido (productos y envío, sin dirección ni documento)
  const ped = env.PEDIDOS ? await leerPedido(env, ref).catch(() => null) : null;
  const resumen = ped ? { productos: ped.productos || [], regalo: ped.regalo || "", envio: ped.envio ? { valor: ped.envio.valor, transportadora: ped.envio.transportadora || "", dias: ped.envio.dias || "" } : null, cobrarAlRecibir: ped.cobrarAlRecibir || 0, ciudad: (ped.cliente && ped.cliente.ciudad) || "" } : null;
  return json({ ...base, pedido: p.external_reference, total: p.transaction_amount, valorPedido: Number(m.subtotal_productos || 0) + Number(m.envio_valor || 0) || p.transaction_amount, resumen });
}

/* ---------------- Videos y audios con soporte de Range (206) ---------------- */
async function medioConRango(request, env) {
  const base = await env.ASSETS.fetch(new Request(request.url, { method: "GET" }));
  if (!base.ok) return base;
  const cab = new Headers(base.headers);
  cab.set("Accept-Ranges", "bytes");
  const rango = request.headers.get("Range");
  const m = rango && /^bytes=(\d*)-(\d*)$/.exec(rango.trim());
  if (!m || (m[1] === "" && m[2] === "")) {
    return new Response(request.method === "HEAD" ? null : base.body, { status: 200, headers: cab });
  }
  const datos = await base.arrayBuffer();
  const total = datos.byteLength;
  let ini, fin;
  if (m[1] === "") { ini = Math.max(0, total - Number(m[2])); fin = total - 1; }
  else { ini = Number(m[1]); fin = m[2] === "" ? total - 1 : Math.min(Number(m[2]), total - 1); }
  if (ini >= total || fin < ini) {
    cab.set("Content-Range", `bytes */${total}`); cab.delete("Content-Length");
    return new Response(null, { status: 416, headers: cab });
  }
  cab.set("Content-Range", `bytes ${ini}-${fin}/${total}`);
  cab.set("Content-Length", String(fin - ini + 1));
  return new Response(request.method === "HEAD" ? null : datos.slice(ini, fin + 1), { status: 206, headers: cab });
}

/* ---------------- Turnstile (protección contra robots) ---------------- */
async function humanoVerificado(request, env, token) {
  // Se exige solo si hay clave secreta Y la página tiene la clave pública activa (NEGOCIO.turnstile)
  if (!env.TURNSTILE_SECRET || !Tienda.NEGOCIO.turnstile) return true;
  if (!token || typeof token !== "string" || token.length > 2048) return false;
  const datos = new FormData();
  datos.append("secret", env.TURNSTILE_SECRET);
  datos.append("response", token);
  const ip = request.headers.get("CF-Connecting-IP");
  if (ip) datos.append("remoteip", ip);
  const r = await fetchT("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: datos });
  const d = await r.json().catch(() => ({}));
  return Boolean(d.success);
}

/* ---------------- Salud ---------------- */
async function salud(url, env) {
  const nombres = ["MP_ACCESS_TOKEN", "MP_WEBHOOK_SECRET", "ENVIA_TOKEN", "TELEGRAM_TOKEN", "TELEGRAM_CHAT_ID", "TURNSTILE_SECRET", "PAYPAL_CLIENT_ID", "PAYPAL_SECRET", "ADMIN_CLAVE", "GOOGLE_CUENTA_SERVICIO", "RESEND_API_KEY", "CORREO_REMITENTE", "ZERNIO_API_KEY", "ZERNIO_WEBHOOK_SECRET", "ANTHROPIC_API_KEY", "PAGO_NEQUI", "STC_SUSCRIPCION", "STC_TIENDA", "STC_VENDEDOR"];
  // Sin la clave privada (SALUD_CLAVE) solo se muestra que está en línea
  if (!env.SALUD_CLAVE || url.searchParams.get("clave") !== env.SALUD_CLAVE) return json({ ok: true, version: VERSION });
  const respuesta = { ok: true, version: VERSION, productos: Tienda.PRODUCTOS.length, base: Boolean(env.PEDIDOS), secretos: Object.fromEntries(nombres.map((n) => [n, Boolean(env[n])])), agenteWhatsApp: modoAgente(env), sistecredito: sistecreditoListo(env) ? ambienteSTC(env) : "sin configurar" };
  if (url.searchParams.get("revisar") === "1") respuesta.conexiones = await revisarConexiones(env);
  return json(respuesta);
}

// Revisión completa de conexiones (botón en la app de pedidos)
async function diagnostico(env) {
  const probar = async (fn) => { try { return await fn(); } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 160) }; } };
  const [base, paypal, google, sistecredito] = await Promise.all([
    revisarConexiones(env),
    probar(() => probarPaypal(env)),
    probar(async () => {
      if (!cuentaServicio(env)) return { ok: false, error: "Falta GOOGLE_CUENTA_SERVICIO" };
      const ahora = new Date();
      const lista = await ocupado(env, calendarioId(env, Tienda.NEGOCIO.correo), ahora.toISOString(), new Date(ahora.getTime() + 7 * 86400000).toISOString());
      return { ok: true, calendario: calendarioId(env, Tienda.NEGOCIO.correo), ocupadosEstaSemana: lista.length };
    }),
    probar(() => probarSistecredito(env, { oculto: !(Tienda.SISTECREDITO || {}).activo })),
  ]);
  return {
    ...base, paypal, googleCalendar: google, sistecredito,
    vozIA: env.AI ? { ok: true } : { ok: false, error: "Falta el enlace AI" },
    correo: env.RESEND_API_KEY && env.CORREO_REMITENTE ? { ok: true } : { ok: false, error: "Sin configurar (requiere dominio)" },
    turnstile: env.TURNSTILE_SECRET && Tienda.NEGOCIO.turnstile ? { ok: true } : { ok: false, error: "Desactivado" },
    version: VERSION,
  };
}

// Telegram: no basta con que el bot exista. Envía un mensaje de prueba (sin sonido) y dice a qué chat llegó,
// o el error exacto de Telegram (chat equivocado, bot bloqueado, grupo que cambió de número…).
async function probarTelegram(env) {
  const t = String(env.TELEGRAM_TOKEN || "").trim().replace(/^bot/i, "");
  const chat = await chatTelegram(env);
  if (!t) return { ok: false, error: "Falta TELEGRAM_TOKEN en Cloudflare" };
  const me = await (await fetchT(`https://api.telegram.org/bot${t}/getMe`)).json().catch(() => ({}));
  if (!me.ok) return { ok: false, error: `Telegram rechazó el token del bot: ${me.description || "sin respuesta"}` };
  const bot = me.result && me.result.username;
  if (!chat) return { ok: false, bot, error: "Telegram no está conectado: escríbale /start al bot y toque Conectar Telegram" };
  if (/\s|["']/.test(chat)) return { ok: false, bot, error: "TELEGRAM_CHAT_ID tiene espacios o comillas: pega solo el número" };
  const r = await fetchT(`https://api.telegram.org/bot${t}/sendMessage`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chat, text: `🔧 Prueba de conexión desde la app de pedidos (versión ${VERSION}). Si ves este mensaje, los avisos llegan a este chat.`, disable_notification: true }),
  });
  const d = await r.json().catch(() => ({}));
  if (d.ok) {
    const c = (d.result && d.result.chat) || {};
    const nombre = c.title || [c.first_name, c.last_name].filter(Boolean).join(" ") || c.username || c.id;
    return { ok: true, bot, chat: `${nombre}${c.type && c.type !== "private" ? ` (${c.type})` : ""}` };
  }
  const nuevo = d.parameters && d.parameters.migrate_to_chat_id;
  const desc = String(d.description || `HTTP ${r.status}`);
  const pista = nuevo ? ` El grupo cambió de número: pon TELEGRAM_CHAT_ID = ${nuevo}.`
    : /blocked/i.test(desc) ? " Abre el chat con el bot en Telegram y toca Iniciar (o desbloquéalo)."
    : /chat not found/i.test(desc) ? " El número del chat no es correcto, o nunca le escribiste al bot: escríbele /start y revisa TELEGRAM_CHAT_ID."
    : /kicked|not a member/i.test(desc) ? " El bot ya no está en el grupo: vuelve a agregarlo."
    : "";
  return { ok: false, bot, error: `Telegram no entregó el mensaje de prueba: ${desc}.${pista}` };
}

async function revisarConexiones(env) {
  const probar = async (fn) => { try { return await fn(); } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 120) }; } };
  const [mercadoPago, telegramOk, envia] = await Promise.all([
    probar(async () => {
      const r = await fetchT("https://api.mercadopago.com/users/me", { headers: { Authorization: `Bearer ${env.MP_ACCESS_TOKEN}` } });
      const d = await r.json();
      return { ok: r.ok, pais: d.site_id, cuentaDePrueba: Array.isArray(d.tags) ? d.tags.includes("test_user") : undefined };
    }),
    probar(() => probarTelegram(env)),
    probar(async () => {
      const r = await fetchT("https://queries.envia.com/carrier?country_code=CO", { headers: { Authorization: `Bearer ${env.ENVIA_TOKEN}` } });
      return { ok: r.ok, estado: r.status };
    }),
  ]);
  return { mercadoPago, telegram: telegramOk, envia };
}
