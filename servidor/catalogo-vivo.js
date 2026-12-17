// Catálogo en vivo (fase 1 de la "app central"): existencias por producto, estado y CRM mínimo en D1.
//
// • Los PRECIOS siguen saliendo de sitio/js/precios.js (catalogo.generado.js). Esta fase NO los mueve:
//   aquí solo se agregan encima las existencias, si el producto está oculto y las fotos.
// • Si la base D1 (binding CENTRAL) no existe o falla, todo sigue igual que antes: Talía usa el catálogo fijo.
// • Las tablas se crean solas la primera vez (no hay que correr migraciones a mano).
//
// Lo que usa Talía (lo conecta index.js en conectarAgente):
//   catalogoVivo(env)            → productos con la misma forma de Tienda.PRODUCTOS + stock, modo y fotos[]
//   fichaProducto(env, id)       → un producto, con el detalle de existencias por opción
//   buscarProductos(env, texto)  → productos visibles que coinciden con el texto
//   registrarContacto(env, datos) → crea o actualiza el contacto del CRM y guarda la interacción
// Lo que usa la app de pedidos: atenderCatalogoAdmin (rutas /api/admin/catalogo/...).

let H = { Tienda: null, FOTOS: {} };
export function conectarCatalogo(herramientas) { H = { ...H, ...herramientas }; }

/* ---------------- Esquema ---------------- */
const ESQUEMA = [
  // Estado de cada producto del catálogo. "oculto" = no se muestra ni se ofrece.
  `CREATE TABLE IF NOT EXISTS productos (
     id TEXT PRIMARY KEY,
     estado TEXT NOT NULL DEFAULT 'publicado',
     encargo_dias INTEGER,
     actualizado INTEGER NOT NULL
   )`,
  // Existencias por opción del producto (medida, color o presentación). opcion '' = el producto completo.
  `CREATE TABLE IF NOT EXISTS existencias (
     producto_id TEXT NOT NULL,
     opcion TEXT NOT NULL DEFAULT '',
     stock INTEGER NOT NULL DEFAULT 0,
     umbral INTEGER NOT NULL DEFAULT 0,
     actualizado INTEGER NOT NULL,
     PRIMARY KEY (producto_id, opcion)
   )`,
  // Cada entrada o salida, para poder revisar quién cambió qué
  `CREATE TABLE IF NOT EXISTS movimientos_stock (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     producto_id TEXT NOT NULL,
     opcion TEXT NOT NULL DEFAULT '',
     delta INTEGER NOT NULL,
     queda INTEGER NOT NULL,
     motivo TEXT NOT NULL,
     referencia TEXT,
     fecha INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS mov_producto ON movimientos_stock (producto_id, fecha)`,
  // Fotos subidas desde la app (fase 2, R2). Mientras tanto se usan las de sitio/fotos/.
  `CREATE TABLE IF NOT EXISTS fotos (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     producto_id TEXT NOT NULL,
     url TEXT NOT NULL,
     orden INTEGER NOT NULL DEFAULT 0,
     alt TEXT
   )`,
  // CRM: un contacto por número de WhatsApp
  `CREATE TABLE IF NOT EXISTS contactos (
     tel TEXT PRIMARY KEY,
     cid TEXT,
     nombre TEXT,
     pais TEXT,
     idioma TEXT,
     etapa TEXT NOT NULL DEFAULT 'nuevo',
     temperatura TEXT,
     resumen TEXT,
     productos_interes TEXT,
     primera INTEGER NOT NULL,
     ultima INTEGER NOT NULL,
     ultimo_humano INTEGER,
     proximo_seguimiento INTEGER,
     notas TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS contactos_etapa ON contactos (etapa, ultima)`,
  `CREATE TABLE IF NOT EXISTS interacciones (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     tel TEXT NOT NULL,
     tipo TEXT NOT NULL,
     resumen TEXT,
     fecha INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS interacciones_tel ON interacciones (tel, fecha)`,
  `CREATE TABLE IF NOT EXISTS seguimientos (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     tel TEXT NOT NULL,
     fecha INTEGER NOT NULL,
     motivo TEXT,
     estado TEXT NOT NULL DEFAULT 'pendiente',
     creado INTEGER NOT NULL
   )`,
];
export const ETAPAS_CRM = ["nuevo", "interesado", "cotizado", "llamada", "cliente", "recurrente", "perdido"];
const ESTADOS = ["publicado", "oculto"];
const MOTIVOS = ["conteo", "produccion", "venta", "devolucion", "ajuste"];

let esquemaListo = null; // una vez por instancia del Worker
async function base(env) {
  const db = env && env.CENTRAL;
  if (!db) return null;
  if (!esquemaListo) esquemaListo = db.batch(ESQUEMA.map((s) => db.prepare(s))).catch((e) => { esquemaListo = null; throw e; });
  await esquemaListo;
  return db;
}
export const _reiniciar = () => { esquemaListo = null; cache = null; }; // solo para pruebas

/* ---------------- Opciones de cada producto ---------------- */
// Qué se cuenta por separado: medidas de espuela, colores de patapioja o variantes del resto
export function opcionesDe(p) {
  if (!p) return [];
  if (p.tipo === "espuela") return (p.medidas || []).map((m) => ({ id: String(m), nombre: `${m} líneas` }));
  if (p.tipo === "patapioja") return (p.colores || []).map((c) => ({ id: String(c.id), nombre: c.nombre || c.id }));
  return (p.variantes || []).map((v) => ({ id: String(v.id), nombre: v.nombre || v.etiqueta || v.id }));
}
const productosFijos = () => (H.Tienda && H.Tienda.PRODUCTOS) || [];
const fotosFijas = (id) => {
  const sitio = String((H.Tienda && H.Tienda.NEGOCIO && H.Tienda.NEGOCIO.sitio) || "").replace(/\/+$/, "");
  return ((H.FOTOS || {})[id] || []).map((f) => `${sitio}/${f}`);
};

/* ---------------- Lectura (con caché corta para no gastar lecturas de D1) ---------------- */
const CACHE_MS = 60e3;
let cache = null;
async function estadoActual(env) {
  if (cache && Date.now() - cache.t < CACHE_MS) return cache.v;
  const db = await base(env);
  if (!db) return null;
  const [prods, exis, fotos] = await db.batch([
    db.prepare("SELECT id, estado, encargo_dias FROM productos"),
    db.prepare("SELECT producto_id, opcion, stock, umbral FROM existencias"),
    db.prepare("SELECT producto_id, url FROM fotos ORDER BY producto_id, orden, id"),
  ]);
  const v = { productos: new Map(), existencias: new Map(), fotos: new Map() };
  for (const r of prods.results) v.productos.set(r.id, r);
  for (const r of exis.results) { if (!v.existencias.has(r.producto_id)) v.existencias.set(r.producto_id, []); v.existencias.get(r.producto_id).push(r); }
  for (const r of fotos.results) { if (!v.fotos.has(r.producto_id)) v.fotos.set(r.producto_id, []); v.fotos.get(r.producto_id).push(r.url); }
  cache = { t: Date.now(), v };
  return v;
}
const olvidar = () => { cache = null; };

// Mezcla un producto del catálogo fijo con lo que dice la base
function mezclar(p, est) {
  const fila = est && est.productos.get(p.id);
  const filas = (est && est.existencias.get(p.id)) || [];
  const fotos = (est && est.fotos.get(p.id)) || [];
  const out = { ...p, fotos: fotos.length ? fotos : fotosFijas(p.id) };
  if (fila) out.estado = fila.estado;
  if (filas.length) {
    // Sin conteo cargado se deja todo como antes (no se inventa stock)
    const porOpcion = {};
    for (const f of filas) porOpcion[f.opcion] = f.stock;
    const stock = filas.reduce((s, f) => s + Math.max(0, f.stock), 0);
    out.stock = stock;
    out.stockPorOpcion = porOpcion;
    // Todos los productos se cuentan; si no hay, se pueden encargar (se fabrican)
    out.modo = stock > 0 ? "contado" : "bajo_pedido";
    if (fila && fila.encargo_dias) out.encargoDias = fila.encargo_dias;
    out.stockBajo = filas.some((f) => f.umbral > 0 && f.stock <= f.umbral);
  }
  return out;
}

export async function catalogoVivo(env) {
  const est = await estadoActual(env); // si falla, lanza: Talía cae al catálogo fijo
  return productosFijos().map((p) => mezclar(p, est)).filter((p) => p.estado !== "oculto");
}
export async function fichaProducto(env, id) {
  const p = productosFijos().find((x) => x.id === id);
  if (!p) return null;
  const est = await estadoActual(env).catch(() => null);
  const m = mezclar(p, est);
  return { ...m, opciones: opcionesDe(p).map((o) => ({ ...o, stock: m.stockPorOpcion ? m.stockPorOpcion[o.id] ?? null : null })) };
}
const normal = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
export async function buscarProductos(env, texto) {
  const lista = await catalogoVivo(env).catch(() => productosFijos().map((p) => mezclar(p, null)));
  const q = normal(texto).split(/\s+/).filter((w) => w.length > 2);
  if (!q.length) return lista;
  return lista.filter((p) => { const t = normal([p.id, p.nombre, p.detalle, p.descripcion].join(" ")); return q.some((w) => t.includes(w)); });
}

// Lo que ve la tienda: solo si está oculto, disponible o por encargo (nunca las cantidades)
export async function estadoPublico(env) {
  const lista = await catalogoVivo(env).catch(() => null);
  if (!lista) return { productos: [] };
  const visibles = new Set(lista.map((p) => p.id));
  return { productos: productosFijos().map((p) => {
    if (!visibles.has(p.id)) return { id: p.id, estado: "oculto" };
    const m = lista.find((x) => x.id === p.id);
    return m.modo ? { id: p.id, modo: m.modo === "contado" ? "disponible" : "encargo", encargoDias: m.encargoDias || null } : { id: p.id };
  }) };
}

/* ---------------- Existencias (escritura) ---------------- */
// Fija el conteo de una opción (conteo) o le suma/resta (producción, venta, devolución, ajuste)
export async function moverStock(env, { producto, opcion = "", cantidad, motivo = "ajuste", referencia = null, umbral }) {
  const db = await base(env);
  if (!db) return { ok: false, error: "Falta conectar la base del catálogo (D1)." };
  const p = productosFijos().find((x) => x.id === producto);
  if (!p) return { ok: false, error: "Ese producto no existe." };
  opcion = String(opcion ?? "");
  const opciones = opcionesDe(p);
  if (opcion && !opciones.some((o) => o.id === opcion)) return { ok: false, error: `Opción no válida para ${p.nombre}.` };
  if (!opcion && opciones.length) return { ok: false, error: `Indique la opción (${opciones.map((o) => o.id).join(", ")}).` };
  if (!MOTIVOS.includes(motivo)) return { ok: false, error: "Motivo no válido." };
  const n = Number(cantidad);
  if (!Number.isInteger(n) || Math.abs(n) > 1e6) return { ok: false, error: "La cantidad debe ser un número entero." };
  if (motivo === "conteo" && n < 0) return { ok: false, error: "El conteo no puede ser negativo." };
  const ahora = Date.now();
  const previo = await db.prepare("SELECT stock FROM existencias WHERE producto_id = ? AND opcion = ?").bind(producto, opcion).first();
  const antes = previo ? previo.stock : 0;
  const queda = motivo === "conteo" ? n : Math.max(0, antes + n);
  const u = umbral === undefined || umbral === null ? null : Math.max(0, Math.floor(Number(umbral) || 0));
  await db.batch([
    db.prepare(`INSERT INTO existencias (producto_id, opcion, stock, umbral, actualizado) VALUES (?, ?, ?, COALESCE(?, 0), ?)
                ON CONFLICT (producto_id, opcion) DO UPDATE SET stock = excluded.stock, umbral = COALESCE(?, existencias.umbral), actualizado = excluded.actualizado`)
      .bind(producto, opcion, queda, u, ahora, u),
    db.prepare("INSERT INTO movimientos_stock (producto_id, opcion, delta, queda, motivo, referencia, fecha) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(producto, opcion, queda - antes, queda, motivo, referencia, ahora),
  ]);
  olvidar();
  // Aviso por Telegram cuando cruza el umbral de stock bajo (solo al cruzarlo, no en cada movimiento)
  const fila = await db.prepare("SELECT umbral FROM existencias WHERE producto_id = ? AND opcion = ?").bind(producto, opcion).first();
  const lim = (fila && fila.umbral) || 0;
  let avisado = false;
  if (H.telegram && lim > 0 && queda <= lim && antes > lim) {
    const nom = opcion ? `${p.nombre} (${(opciones.find((o) => o.id === opcion) || {}).nombre || opcion})` : p.nombre;
    await Promise.resolve(H.telegram(env, `📦 Stock bajo: ${nom}. Quedan ${queda}${queda === 0 ? " (Talía lo ofrecerá por encargo)" : ""}.`)).catch(() => {});
    avisado = true;
  }
  return { ok: true, producto, opcion, antes, queda, avisado };
}
export async function cambiarEstado(env, { producto, estado, encargoDias }) {
  const db = await base(env);
  if (!db) return { ok: false, error: "Falta conectar la base del catálogo (D1)." };
  if (!productosFijos().some((x) => x.id === producto)) return { ok: false, error: "Ese producto no existe." };
  if (!ESTADOS.includes(estado)) return { ok: false, error: "Estado no válido." };
  const dias = encargoDias === undefined || encargoDias === null || encargoDias === "" ? null : Math.max(1, Math.min(90, Math.floor(Number(encargoDias) || 0)));
  await db.prepare(`INSERT INTO productos (id, estado, encargo_dias, actualizado) VALUES (?, ?, ?, ?)
                    ON CONFLICT (id) DO UPDATE SET estado = excluded.estado, encargo_dias = excluded.encargo_dias, actualizado = excluded.actualizado`)
    .bind(producto, estado, dias, Date.now()).run();
  olvidar();
  return { ok: true };
}

/* ---------------- CRM ---------------- */
const corto = (v, max) => (v === undefined || v === null || v === "" ? null : String(v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max));
export async function registrarContacto(env, datos = {}) {
  const db = await base(env);
  if (!db) return { ok: false, error: "sin base" };
  const tel = String(datos.tel || "").replace(/\D/g, "");
  if (tel.length < 7 || tel.length > 15) return { ok: false, error: "Teléfono no válido" };
  const ahora = Number(datos.fecha) || Date.now();
  const etapa = ETAPAS_CRM.includes(datos.etapa) ? datos.etapa : null;
  const interes = Array.isArray(datos.productos) ? datos.productos.map(String).join(",").slice(0, 200) : corto(datos.productos, 200);
  await db.batch([
    db.prepare(`INSERT INTO contactos (tel, cid, nombre, pais, idioma, etapa, temperatura, resumen, productos_interes, primera, ultima, ultimo_humano)
                VALUES (?1, ?2, ?3, ?4, ?5, COALESCE(?6, 'nuevo'), ?7, ?8, ?9, ?10, ?10, ?11)
                ON CONFLICT (tel) DO UPDATE SET
                  cid = COALESCE(excluded.cid, contactos.cid), nombre = COALESCE(excluded.nombre, contactos.nombre),
                  pais = COALESCE(excluded.pais, contactos.pais), idioma = COALESCE(excluded.idioma, contactos.idioma),
                  etapa = COALESCE(?6, contactos.etapa), temperatura = COALESCE(excluded.temperatura, contactos.temperatura),
                  resumen = COALESCE(excluded.resumen, contactos.resumen), productos_interes = COALESCE(excluded.productos_interes, contactos.productos_interes),
                  ultima = MAX(contactos.ultima, excluded.ultima), ultimo_humano = COALESCE(excluded.ultimo_humano, contactos.ultimo_humano)`)
      .bind(tel, corto(datos.cid, 80), corto(datos.nombre, 80), corto(datos.pais, 40), corto(datos.idioma, 10), etapa,
        corto(datos.temperatura, 20), corto(datos.resumen, 500), interes, ahora, datos.humano ? ahora : null),
    db.prepare("INSERT INTO interacciones (tel, tipo, resumen, fecha) VALUES (?, ?, ?, ?)")
      .bind(tel, corto(datos.tipo, 30) || "whatsapp", corto(datos.resumen, 500), ahora),
  ]);
  return { ok: true };
}
export async function listarContactos(env, { etapa, sinRespuestaHoras, limite = 100 } = {}) {
  const db = await base(env);
  if (!db) return [];
  const cond = [], args = [];
  if (etapa && ETAPAS_CRM.includes(etapa)) { cond.push("etapa = ?"); args.push(etapa); }
  if (Number(sinRespuestaHoras) > 0) { cond.push("(ultimo_humano IS NULL OR ultimo_humano < ?)"); args.push(Date.now() - Number(sinRespuestaHoras) * 3600e3); }
  const sql = `SELECT * FROM contactos ${cond.length ? "WHERE " + cond.join(" AND ") : ""} ORDER BY ultima DESC LIMIT ?`;
  const r = await db.prepare(sql).bind(...args, Math.max(1, Math.min(500, Number(limite) || 100))).all();
  return r.results;
}
export async function cambiarEtapa(env, tel, etapa, notas) {
  const db = await base(env);
  if (!db) return { ok: false, error: "Falta conectar la base del catálogo (D1)." };
  if (!ETAPAS_CRM.includes(etapa)) return { ok: false, error: "Etapa no válida." };
  const r = await db.prepare("UPDATE contactos SET etapa = ?, notas = COALESCE(?, notas) WHERE tel = ?").bind(etapa, corto(notas, 1000), String(tel).replace(/\D/g, "")).run();
  return r.meta && r.meta.changes ? { ok: true } : { ok: false, error: "No encontramos ese contacto." };
}

/* ---------------- Rutas de la app de pedidos (/api/admin/catalogo/...) ---------------- */
// Se llaman desde admin.js DESPUÉS de validar la sesión
export async function atenderCatalogoAdmin(request, ruta, env, h) {
  const get = request.method === "GET", post = request.method === "POST";
  if (!env.CENTRAL) return h.error("Falta conectar la base del catálogo (D1). Publique de nuevo desde GitHub o créela en Cloudflare.", 503);
  if (get && ruta === "catalogo/productos") {
    const est = await estadoActual(env);
    return h.json({ ok: true, motivos: MOTIVOS, productos: productosFijos().map((p) => {
      const m = mezclar(p, est);
      return { id: p.id, nombre: p.nombre, estado: m.estado || "publicado", stock: m.stock ?? null, modo: m.modo || null, stockBajo: Boolean(m.stockBajo), encargoDias: m.encargoDias || null,
        opciones: opcionesDe(p).map((o) => ({ ...o, stock: m.stockPorOpcion ? m.stockPorOpcion[o.id] ?? null : null })), fotos: m.fotos };
    }) });
  }
  if (post && ruta === "catalogo/stock") {
    const b = await h.leerJSON(request);
    if (!b) return h.error("Solicitud inválida");
    const r = await moverStock(env, { producto: b.producto, opcion: b.opcion, cantidad: b.cantidad, motivo: b.motivo, referencia: corto(b.referencia, 80) || "app", umbral: b.umbral });
    return r.ok ? h.json(r) : h.error(r.error);
  }
  if (post && ruta === "catalogo/estado") {
    const b = await h.leerJSON(request);
    if (!b) return h.error("Solicitud inválida");
    const r = await cambiarEstado(env, { producto: b.producto, estado: b.estado, encargoDias: b.encargoDias });
    return r.ok ? h.json(r) : h.error(r.error);
  }
  if (get && ruta === "catalogo/movimientos") {
    const db = await base(env);
    const r = await db.prepare("SELECT * FROM movimientos_stock ORDER BY fecha DESC LIMIT 200").all();
    return h.json({ ok: true, movimientos: r.results });
  }
  if (get && ruta === "catalogo/contactos") {
    const u = new URL(request.url);
    return h.json({ ok: true, etapas: ETAPAS_CRM, contactos: await listarContactos(env, { etapa: u.searchParams.get("etapa"), sinRespuestaHoras: u.searchParams.get("sinRespuestaHoras") }) });
  }
  if (post && ruta === "catalogo/contacto") {
    const b = await h.leerJSON(request);
    if (!b) return h.error("Solicitud inválida");
    const r = await cambiarEtapa(env, b.tel, b.etapa, b.notas);
    return r.ok ? h.json(r) : h.error(r.error);
  }
  return h.error("No encontrado", 404);
}
