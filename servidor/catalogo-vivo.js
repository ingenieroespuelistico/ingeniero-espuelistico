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

import { llenarFicha } from "./ia.js";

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
  // Productos creados desde la app (fase 3). Su ficha completa, precios incluidos, va en "datos" (JSON).
  `CREATE TABLE IF NOT EXISTS productos_nuevos (
     id TEXT PRIMARY KEY,
     datos TEXT NOT NULL,
     estado TEXT NOT NULL DEFAULT 'borrador',
     orden INTEGER NOT NULL DEFAULT 100,
     creado INTEGER NOT NULL,
     actualizado INTEGER NOT NULL
   )`,
  // Cambios hechos desde la app a los productos que ya venían en la página (nombre, textos, medidas, precios).
  // Se guarda la ficha completa y se pone encima de la del archivo; si se borra la fila, vuelve la original.
  `CREATE TABLE IF NOT EXISTS productos_cambios (
     id TEXT PRIMARY KEY,
     datos TEXT NOT NULL,
     actualizado INTEGER NOT NULL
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
export async function base(env) {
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
const esFijo = (id) => productosFijos().some((p) => p.id === id && !p.dinamico);
const absoluta = (u) => (String(u).startsWith("/") ? String((H.Tienda && H.Tienda.NEGOCIO && H.Tienda.NEGOCIO.sitio) || "").replace(/\/+$/, "") + u : u);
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
  const [prods, exis, fotos, nuevos, cambios] = await db.batch([
    db.prepare("SELECT id, estado, encargo_dias FROM productos"),
    db.prepare("SELECT producto_id, opcion, stock, umbral FROM existencias"),
    db.prepare("SELECT producto_id, url FROM fotos ORDER BY producto_id, orden, id"),
    db.prepare("SELECT id, datos FROM productos_nuevos WHERE estado = 'publicado' ORDER BY orden, creado"),
    db.prepare("SELECT id, datos, actualizado FROM productos_cambios"),
  ]);
  const v = { productos: new Map(), existencias: new Map(), fotos: new Map(), cambio: Math.max(0, ...cambios.results.map((c) => c.actualizado)) };
  sincronizar(nuevos.results, cambios.results);
  for (const r of prods.results) v.productos.set(r.id, r);
  for (const r of exis.results) { if (!v.existencias.has(r.producto_id)) v.existencias.set(r.producto_id, []); v.existencias.get(r.producto_id).push(r); }
  for (const r of fotos.results) { if (!v.fotos.has(r.producto_id)) v.fotos.set(r.producto_id, []); v.fotos.get(r.producto_id).push(r.url); }
  cache = { t: Date.now(), v };
  return v;
}
const olvidar = () => { cache = null; };

// Los productos publicados desde la app se agregan a la MISMA lista que usa el cálculo de precios
// (Tienda.PRODUCTOS), así el servidor cobra, cotiza y valida pedidos de productos nuevos igual que de los fijos.
// Los cambios a los productos de siempre también se ponen en esa lista (guardando la ficha original).
const originales = new Map();
const recordarOriginales = () => { for (const p of (H.Tienda && H.Tienda.PRODUCTOS) || []) if (!p.dinamico && !p.editado) originales.set(p.id, p); };
export const fichaOriginal = (id) => { recordarOriginales(); return originales.get(id) || null; };
const slugDe = (p) => p.slug || slug(p.nombre);
function sincronizar(filas, cambios) {
  const lista = H.Tienda && H.Tienda.PRODUCTOS;
  if (!lista) return;
  for (let i = lista.length - 1; i >= 0; i--) if (lista[i].dinamico) lista.splice(i, 1);
  recordarOriginales();
  const porId = new Map((cambios || []).map((c) => [c.id, c.datos]));
  lista.forEach((p, i) => {
    const o = originales.get(p.id);
    if (!o) return;
    let d = null;
    try { d = porId.has(p.id) ? JSON.parse(porId.get(p.id)) : null; } catch { /* fila dañada: queda la original */ }
    // La dirección de su página (slug) no cambia aunque cambie el nombre: Google y los enlaces viejos siguen sirviendo
    lista[i] = d ? { ...o, ...d, id: o.id, tipo: o.tipo, slug: slugDe(o), editado: true } : o;
  });
  for (const f of filas || []) {
    try { const d = JSON.parse(f.datos); if (!lista.some((p) => p.id === d.id)) lista.push({ ...d, id: f.id, dinamico: true }); } catch { /* fila dañada: se ignora */ }
  }
}
// Pone al día la lista de productos (con caché de 60 s). Se llama antes de atender /api/*.
export async function actualizarProductos(env) { try { await estadoActual(env); } catch (e) { console.error("catálogo en vivo", e && e.message); } }

// Qué cambió en los productos de siempre (para armar en vivo sus páginas). null = nada: sirven los archivos publicados.
export async function cambiosTienda(env) {
  const est = await estadoActual(env);
  if (!est) return null;
  const fotos = [...est.fotos.entries()].filter(([id]) => esFijo(id));
  return est.cambio || fotos.length ? { fotos, fecha: est.cambio || Date.now() } : null;
}

// Mezcla un producto del catálogo fijo con lo que dice la base
function mezclar(p, est) {
  const fila = est && est.productos.get(p.id);
  const filas = (est && est.existencias.get(p.id)) || [];
  const fotos = (est && est.fotos.get(p.id)) || [];
  // URL completas: Talía las manda por WhatsApp y WhatsApp necesita la dirección entera
  const out = { ...p, fotos: fotos.length ? fotos.map(absoluta) : fotosFijas(p.id) };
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

/* ---------------- Productos nuevos desde la app ---------------- */
export const TIPOS_NUEVOS = {
  espuela: "Espuela (precio por par según el total de pares: minorista, mayorista…)",
  variantes: "Con opciones y un precio por opción",
  "unidad-docena": "Por unidad y por docena",
};
const slug = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
const texto = (v, max) => String(v ?? "").replace(/[\u0000-\u001f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const precioOk = (n) => Number.isFinite(n) && n >= 100 && n <= 5000000;
// Revisa y limpia la ficha que llega de la app. Devuelve { producto } o { errores: [...] }
export function validarProducto(d = {}, id) {
  const e = [], T = H.Tienda || {};
  const nombre = texto(d.nombre, 80);
  if (nombre.length < 3) e.push("Escriba el nombre del producto.");
  const tipo = d.tipo;
  if (!TIPOS_NUEVOS[tipo] && !(tipo === "patapioja" && id === "patapioja")) e.push("Elija el tipo de precio.");
  const p = { id, tipo, nombre, detalle: texto(d.detalle, 120), descripcion: texto(d.descripcion, 1500), dureza: texto(d.dureza, 30) || "—" };
  if (tipo === "espuela") {
    const pulg = T.PULGADAS || {};
    p.medidas = [...new Set((Array.isArray(d.medidas) ? d.medidas : String(d.medidas || "").split(/[,\s;]+/)).map(Number).filter(Boolean))].sort((a, b) => a - b);
    if (!p.medidas.length) e.push("Indique al menos una medida (líneas).");
    const malas = p.medidas.filter((m) => !pulg[m]);
    if (malas.length) e.push(`Medidas no válidas: ${malas.join(", ")}. Válidas: ${Object.keys(pulg).join(", ")}.`);
    p.pesoPar = Number(d.pesoPar);
    if (!(p.pesoPar > 0 && p.pesoPar <= 100)) e.push("El peso por par debe estar entre 0,1 y 100 gramos.");
    p.color = /^#[0-9a-f]{6}$/i.test(d.color || "") ? d.color : "#F2B705";
    const niveles = T.NIVELES || [];
    p.precios = {};
    const valores = niveles.map((n) => { const v = Number((d.precios || {})[n.id]); p.precios[n.id] = v; if (!precioOk(v)) e.push(`Precio ${n.nombre.toLowerCase()} no válido (escriba 4000, no 4.000).`); return v; });
    for (let i = 1; i < valores.length; i++) if (valores[i] > valores[i - 1]) { e.push("El precio por par debe bajar (o quedar igual) con la cantidad."); break; }
  } else if (tipo === "patapioja") {
    p.pesoPar = Number(d.pesoPar);
    if (!(p.pesoPar > 0 && p.pesoPar <= 100)) e.push("El peso por par debe estar entre 0,1 y 100 gramos.");
    const vistos = new Set();
    p.colores = (Array.isArray(d.colores) ? d.colores : []).slice(0, 20).map((c, i) => {
      const x = { id: slug(c && c.id) || slug(c && c.nombre) || String(i + 1), nombre: texto(c && c.nombre, 40) }, nota = texto(c && c.nota, 80);
      if (!x.nombre) e.push(`El color ${i + 1} no tiene nombre.`);
      if (vistos.has(x.id)) e.push(`El color ${x.nombre} está repetido.`);
      vistos.add(x.id); if (nota) x.nota = nota;
      return x;
    });
    if (!p.colores.length) e.push("Agregue al menos un color.");
    p.tramos = (Array.isArray(d.tramos) ? d.tramos : []).slice(0, 10).map((t) => ({ desde: Number(t && t.desde), precio: Number(t && t.precio) })).sort((a, b) => a.desde - b.desde);
    if (!p.tramos.length) e.push("Agregue al menos un precio.");
    p.tramos.forEach((t, i) => {
      if (!Number.isInteger(t.desde) || t.desde < 1) e.push("La cantidad desde la que aplica cada precio debe ser un número entero.");
      if (!precioOk(t.precio)) e.push(`Precio no válido desde ${t.desde} pares.`);
      if (i && t.desde === p.tramos[i - 1].desde) e.push(`Hay dos precios desde ${t.desde} pares.`);
      if (i && t.precio > p.tramos[i - 1].precio) e.push("El precio por par debe bajar (o quedar igual) con la cantidad.");
    });
  } else if (tipo === "variantes" || tipo === "unidad-docena") {
    if (tipo === "variantes") p.etiquetaVariante = texto(d.etiquetaVariante, 30) || "Opción";
    else p.unidad = d.unidad === "barra" ? "barra" : "par"; // la tienda solo sabe mostrar "par" o "barra"
    const vistos = new Set();
    p.variantes = (Array.isArray(d.variantes) ? d.variantes : []).slice(0, 30).map((v, i) => {
      const nom = texto(v && v.nombre, 60);
      let vid = slug(v && v.id) || slug(nom) || String(i + 1);
      while (vistos.has(vid)) vid += "-" + (i + 1);
      vistos.add(vid);
      const x = { id: vid, nombre: nom, peso: Number(v && v.peso) };
      if (!nom) e.push(`La opción ${i + 1} no tiene nombre.`);
      if (!(x.peso > 0 && x.peso <= 50000)) e.push(`Peso no válido en "${nom || i + 1}" (gramos).`);
      if (tipo === "variantes") { x.precio = Number(v && v.precio); if (!precioOk(x.precio)) e.push(`Precio no válido en "${nom || i + 1}".`); }
      else {
        x.unidad = Number(v && v.unidad); x.docena = Number(v && v.docena);
        if (!precioOk(x.unidad) || !precioOk(x.docena)) e.push(`Precios no válidos en "${nom || i + 1}".`);
        else if (x.docena < x.unidad) e.push(`En "${nom}", la docena vale menos que una unidad.`);
      }
      const nota = texto(v && v.nota, 120); if (nota) x.nota = nota;
      return x;
    });
    if (!p.variantes.length) e.push("Agregue al menos una opción con su precio.");
  }
  return e.length ? { errores: e } : { producto: p };
}
async function leerNuevo(db, id) {
  const f = await db.prepare("SELECT * FROM productos_nuevos WHERE id = ?").bind(id).first();
  return f ? { ...f, datos: JSON.parse(f.datos) } : null;
}
// Cambia un producto de los que ya venían en la página
async function guardarCambio(env, db, id, datos) {
  const o = fichaOriginal(id);
  const r = validarProducto({ ...datos, tipo: o.tipo }, id);
  if (r.errores) return { ok: false, error: r.errores.join(" ") };
  await db.prepare("INSERT INTO productos_cambios (id, datos, actualizado) VALUES (?1, ?2, ?3) ON CONFLICT (id) DO UPDATE SET datos = ?2, actualizado = ?3").bind(id, JSON.stringify(r.producto), Date.now()).run();
  olvidar();
  await actualizarProductos(env);
  return { ok: true, id, producto: r.producto, estado: "publicado", fijo: true };
}
export async function restaurarOriginal(env, id) {
  const db = await base(env);
  if (!db) return { ok: false, error: "Falta conectar la base del catálogo (D1)." };
  if (!esFijo(id)) return { ok: false, error: "Ese producto se creó en la app: no tiene datos originales." };
  await db.prepare("DELETE FROM productos_cambios WHERE id = ?").bind(id).run();
  olvidar();
  await actualizarProductos(env);
  return { ok: true, id };
}
export async function guardarNuevo(env, { id, datos }) {
  const db = await base(env);
  if (!db) return { ok: false, error: "Falta conectar la base del catálogo (D1)." };
  let previo = null;
  if (id && esFijo(id)) return guardarCambio(env, db, id, datos);
  if (id) { previo = await leerNuevo(db, id); if (!previo) return { ok: false, error: "No encontramos ese producto." }; }
  else {
    id = slug(datos && datos.nombre);
    if (!id) return { ok: false, error: "Escriba el nombre del producto." };
    if (esFijo(id) || (await leerNuevo(db, id))) id = `${id}-${Date.now().toString(36).slice(-4)}`;
  }
  const r = validarProducto(datos, id);
  if (r.errores) return { ok: false, error: r.errores.join(" ") };
  const ahora = Date.now();
  if (previo) await db.prepare("UPDATE productos_nuevos SET datos = ?, actualizado = ? WHERE id = ?").bind(JSON.stringify(r.producto), ahora, id).run();
  else await db.prepare("INSERT INTO productos_nuevos (id, datos, estado, creado, actualizado) VALUES (?, ?, 'borrador', ?, ?)").bind(id, JSON.stringify(r.producto), ahora, ahora).run();
  olvidar();
  return { ok: true, id, producto: r.producto, estado: previo ? previo.estado : "borrador" };
}
export async function publicarNuevo(env, id, estado) {
  const db = await base(env);
  if (!db) return { ok: false, error: "Falta conectar la base del catálogo (D1)." };
  if (!["borrador", "publicado", "oculto"].includes(estado)) return { ok: false, error: "Estado no válido." };
  const f = await leerNuevo(db, id);
  if (!f) return { ok: false, error: "No encontramos ese producto." };
  if (estado === "publicado") {
    const r = validarProducto(f.datos, id);
    if (r.errores) return { ok: false, error: "No se puede publicar: " + r.errores.join(" ") };
    const n = await db.prepare("SELECT COUNT(*) AS n FROM fotos WHERE producto_id = ?").bind(id).first();
    if (!n || !n.n) return { ok: false, error: "No se puede publicar sin al menos una foto." };
  }
  await db.prepare("UPDATE productos_nuevos SET estado = ?, actualizado = ? WHERE id = ?").bind(estado, Date.now(), id).run();
  olvidar();
  await actualizarProductos(env);
  return { ok: true, id, estado };
}
export async function listarNuevos(env) {
  const db = await base(env);
  if (!db) return [];
  const r = await db.prepare("SELECT n.id, n.datos, n.estado, n.actualizado, (SELECT url FROM fotos f WHERE f.producto_id = n.id ORDER BY orden, id LIMIT 1) AS foto FROM productos_nuevos n ORDER BY n.orden, n.creado").all();
  return r.results.map((f) => ({ ...f, datos: JSON.parse(f.datos) }));
}

/* ---------------- Descripción con IA ---------------- */
const FICHA_TEXTO = { name: "ficha", description: "Textos del producto para la tienda", input_schema: { type: "object", required: ["detalle", "descripcion"], properties: {
  detalle: { type: "string", description: "Frase corta debajo del nombre, máximo 60 caracteres, sin punto final" },
  descripcion: { type: "string", description: "2 a 4 frases, máximo 450 caracteres" } } } };
export async function describirProducto(env, { id, datos = {}, notas } = {}) {
  const nombre = texto(datos.nombre, 80);
  if (nombre.length < 3) return { ok: false, error: "Escriba primero el nombre del producto." };
  const opciones = (Array.isArray(datos.variantes) ? datos.variantes : []).map((v) => texto(v && v.nombre, 60)).filter(Boolean).slice(0, 30);
  const hechos = [`Nombre: ${nombre}`, texto(notas, 600) && `Lo que cuenta el dueño: ${texto(notas, 600)}`,
    datos.tipo === "espuela" && datos.medidas && `Medidas en líneas: ${texto(datos.medidas, 100)}`, datos.dureza && `Dureza: ${texto(datos.dureza, 30)}`,
    opciones.length && `Opciones: ${opciones.join(", ")}`, datos.descripcion && `Descripción actual (mejórela): ${texto(datos.descripcion, 1500)}`].filter(Boolean).join("\n");
  let foto = null;
  const db = id ? await base(env) : null;
  if (db) foto = (await fotosDe(db, String(id)))[0] || null;
  const ejemplos = productosFijos().filter((p) => !p.dinamico && p.descripcion).slice(0, 3).map((p) => `- ${p.nombre}: ${p.descripcion}`).join("\n");
  const pedir = (conFoto) => llenarFicha(env, { ficha: FICHA_TEXTO, maximo: 700,
    sistema: `Escribe los textos de producto de la tienda Ingeniero Espuelístico (taller de Ibagué, Colombia; espuelas para gallos y accesorios). Español de Colombia, claro, concreto y vendedor sin exagerar.
Use SOLO los datos que recibe y lo que se ve con claridad en la foto. No invente materiales, medidas, dureza, duración, garantías, premios, precios ni tiempos de entrega. No use la palabra "certificada". Sin emojis ni signos de exclamación.
Así están escritos los productos actuales:
${ejemplos}`,
    contenido: conFoto ? [{ type: "text", text: hechos }, { type: "image", source: { type: "url", url: absoluta(foto.url) } }] : hechos });
  let r;
  try { r = await pedir(Boolean(foto)).catch((e) => { if (!foto) throw e; return pedir(false); }); }
  catch (e) { console.error("descripción", e && e.message); return { ok: false, error: /ANTHROPIC_API_KEY/.test(e.message) ? e.message : "La IA no respondió. Intente de nuevo." }; }
  const descripcion = texto(r.descripcion, 1500);
  return descripcion ? { ok: true, descripcion, detalle: texto(r.detalle, 120) } : { ok: false, error: "La IA no escribió la descripción. Intente de nuevo." };
}

/* ---------------- Fotos en R2 ---------------- */
const TIPOS_FOTO = { "image/webp": "webp", "image/jpeg": "jpg", "image/png": "png" };
export const MAX_FOTO = 4 * 1024 * 1024;
const existeProducto = async (db, id) => esFijo(id) || Boolean(await leerNuevo(db, id));
export const MAX_FOTOS = 20;
// Las fotos que ya venían en la página viven en la carpeta fotos/. La primera vez que se toca una foto de un producto
// de siempre, todas pasan a la tabla "fotos": así se pueden ordenar, quitar o cambiar una sin perder las demás.
const fotosDeCarpeta = (id) => ((H.FOTOS || {})[id] || []).map((f) => "/" + f);
async function sembrarFotos(db, producto, faltantes = false) {
  const lista = esFijo(producto) ? fotosDeCarpeta(producto) : [];
  if (!lista.length) return;
  const hay = (await db.prepare("SELECT url, orden FROM fotos WHERE producto_id = ?").bind(producto).all()).results;
  if (hay.length && !faltantes) return;
  const nuevas = lista.filter((u) => !hay.some((f) => f.url === u)), m = hay.reduce((x, f) => Math.max(x, f.orden), 0);
  if (nuevas.length) await db.batch(nuevas.map((u, i) => db.prepare("INSERT INTO fotos (producto_id, url, orden) VALUES (?, ?, ?)").bind(producto, u, m + i + 1)));
  olvidar();
}
export async function traerFotosOriginales(env, producto) {
  const db = await base(env);
  if (!db) return { ok: false, error: "Falta conectar la base del catálogo (D1)." };
  await sembrarFotos(db, producto, true);
  return { ok: true };
}
// reemplaza: dirección de la foto que se cambia por la nueva (queda en el mismo puesto)
export async function subirFoto(env, producto, tipo, cuerpo, reemplaza = "") {
  const db = await base(env);
  if (!db) return { ok: false, error: "Falta conectar la base del catálogo (D1)." };
  if (!env.FOTOS_R2) return { ok: false, error: "Falta conectar el almacenamiento de fotos (R2)." };
  if (!(await existeProducto(db, producto))) return { ok: false, error: "Ese producto no existe." };
  const ext = TIPOS_FOTO[String(tipo || "").split(";")[0].trim()];
  if (!ext) return { ok: false, error: "La foto debe ser JPG, PNG o WebP." };
  if (!cuerpo || !cuerpo.byteLength) return { ok: false, error: "La foto llegó vacía." };
  if (cuerpo.byteLength > MAX_FOTO) return { ok: false, error: "La foto pesa más de 4 MB." };
  await sembrarFotos(db, producto);
  const vieja = reemplaza ? await db.prepare("SELECT * FROM fotos WHERE producto_id = ? AND url = ?").bind(producto, reemplaza).first() : null;
  if (reemplaza && !vieja) return { ok: false, error: "No encontramos la foto que quiere cambiar." };
  const n = await db.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(orden), 0) AS m FROM fotos WHERE producto_id = ?").bind(producto).first();
  if (!vieja && n.n >= MAX_FOTOS) return { ok: false, error: `Máximo ${MAX_FOTOS} fotos por producto.` };
  const clave = `p/${producto}/${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.${ext}`;
  await env.FOTOS_R2.put(clave, cuerpo, { httpMetadata: { contentType: Object.keys(TIPOS_FOTO).find((k) => TIPOS_FOTO[k] === ext) } });
  const url = `/fotos/${clave}`;
  if (vieja) {
    await db.prepare("UPDATE fotos SET url = ? WHERE id = ?").bind(url, vieja.id).run();
    if (vieja.url.startsWith("/fotos/p/")) await env.FOTOS_R2.delete(vieja.url.slice("/fotos/".length)).catch(() => {});
  } else await db.prepare("INSERT INTO fotos (producto_id, url, orden) VALUES (?, ?, ?)").bind(producto, url, n.m + 1).run();
  olvidar();
  return { ok: true, url };
}
export async function borrarFoto(env, producto, url) {
  const db = await base(env);
  if (!db) return { ok: false, error: "Falta conectar la base del catálogo (D1)." };
  await sembrarFotos(db, producto);
  const f = await db.prepare("SELECT * FROM fotos WHERE producto_id = ? AND url = ?").bind(producto, url).first();
  if (!f) return { ok: false, error: "No encontramos esa foto." };
  if (productosFijos().some((p) => p.id === producto) && (await fotosDe(db, producto)).length < 2) return { ok: false, error: "El producto está en la página y no puede quedar sin fotos. Suba otra antes de borrar esta." };
  await db.prepare("DELETE FROM fotos WHERE id = ?").bind(f.id).run();
  if (env.FOTOS_R2 && f.url.startsWith("/fotos/p/")) await env.FOTOS_R2.delete(f.url.slice("/fotos/".length)).catch(() => {});
  olvidar();
  return { ok: true };
}
export async function ordenarFotos(env, producto, urls) {
  const db = await base(env);
  if (!db) return { ok: false, error: "Falta conectar la base del catálogo (D1)." };
  if (!Array.isArray(urls) || !urls.length || urls.length > 40) return { ok: false, error: "Orden no válido." };
  await sembrarFotos(db, producto);
  await db.batch(urls.map((u, i) => db.prepare("UPDATE fotos SET orden = ? WHERE url = ? AND producto_id = ?").bind(i + 1, String(u), producto)));
  olvidar();
  return { ok: true };
}
async function fotosDe(db, producto) {
  const r = (await db.prepare("SELECT url FROM fotos WHERE producto_id = ? ORDER BY orden, id").bind(producto).all()).results;
  return r.length || !esFijo(producto) ? r : fotosDeCarpeta(producto).map((url) => ({ url }));
}
// Sirve una foto guardada en R2 (/fotos/p/...). Las claves no se repiten, así que se guardan en caché un año.
export async function servirFoto(env, ruta) {
  if (!env.FOTOS_R2) return new Response("No encontrado", { status: 404 });
  const clave = decodeURIComponent(ruta.slice("/fotos/".length));
  if (!/^p\/[a-z0-9-]+\/[a-z0-9]+\.(webp|jpg|png)$/.test(clave)) return new Response("No encontrado", { status: 404 });
  const o = await env.FOTOS_R2.get(clave);
  if (!o) return new Response("No encontrado", { status: 404 });
  return new Response(o.body, { headers: { "Content-Type": (o.httpMetadata && o.httpMetadata.contentType) || "image/jpeg", "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" } });
}
// Script para la tienda: agrega los productos publicados desde la app al catálogo de la página,
// y las fotos subidas desde la app. Si algo falla, devuelve un script vacío y la tienda sigue igual.
export async function scriptTienda(env) {
  let cuerpo = "/* catálogo en vivo no disponible */";
  try {
    await actualizarProductos(env);
    const est = await estadoActual(env);
    if (est) {
      const nuevos = productosFijos().filter((p) => p.dinamico && est.productos.get(p.id)?.estado !== "oculto");
      const fotos = Object.fromEntries([...est.fotos.entries()]);
      const js = (v) => JSON.stringify(v).replace(/</g, "\\u003c").replace(/\u2028|\u2029/g, "");
      cuerpo = `(window.CATALOGO = window.CATALOGO || []).push(...${js(nuevos.map((p) => ({ ...p, fotos: est.fotos.get(p.id) || [] })))});\nwindow.FOTOS_VIVAS = ${js(fotos)};`;
      // Productos de siempre cambiados desde la app: reemplazan la ficha del archivo (precios.js no les toca el precio)
      const editados = productosFijos().filter((p) => p.editado);
      if (editados.length) cuerpo += `\n${js(editados)}.forEach(function (p) { var i = window.CATALOGO.findIndex(function (x) { return x.id === p.id; }); if (i >= 0) window.CATALOGO[i] = p; });`;
    }
  } catch (e) { console.error("scriptTienda", e && e.message); }
  return new Response(cuerpo, { headers: { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "public, max-age=60", "X-Content-Type-Options": "nosniff" } });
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
      return { id: p.id, nombre: p.nombre, tipo: p.tipo, dinamico: Boolean(p.dinamico), estado: m.estado || "publicado", stock: m.stock ?? null, modo: m.modo || null, stockBajo: Boolean(m.stockBajo), encargoDias: m.encargoDias || null,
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
  if (get && ruta === "catalogo/nuevos") return h.json({ ok: true, tipos: TIPOS_NUEVOS, niveles: (H.Tienda && H.Tienda.NIVELES) || [], medidas: Object.keys((H.Tienda && H.Tienda.PULGADAS) || {}).map(Number), productos: await listarNuevos(env) });
  if (get && ruta === "catalogo/nuevo") {
    const id = new URL(request.url).searchParams.get("id");
    const db = await base(env);
    const f = id && (await leerNuevo(db, id));
    if (!f && !esFijo(id)) return h.error("No encontramos ese producto.", 404);
    // Producto de siempre: la misma ficha, con la marca "fijo" (no se crea, publica ni borra; se cambia o se restaura)
    await estadoActual(env);
    const fijo = !f && productosFijos().find((p) => p.id === id);
    return h.json({ ok: true, producto: f || { id, datos: fijo, estado: "publicado", fijo: true, editado: Boolean(fijo.editado) }, fotos: await fotosDe(db, id),
      faltanOriginales: fijo ? fotosDeCarpeta(id).filter((u) => !(((cache && cache.v.fotos.get(id)) || [u]).includes(u))).length : 0 });
  }
  if (post && ruta === "catalogo/nuevo") {
    const b = await h.leerJSON(request);
    if (!b) return h.error("Solicitud inválida");
    const r = await guardarNuevo(env, { id: b.id, datos: b.datos });
    return r.ok ? h.json(r) : h.error(r.error);
  }
  if (post && (ruta === "catalogo/restaurar" || ruta === "catalogo/fotos-originales")) {
    const b = await h.leerJSON(request);
    if (!b) return h.error("Solicitud inválida");
    const r = await (ruta === "catalogo/restaurar" ? restaurarOriginal : traerFotosOriginales)(env, String(b.id || ""));
    return r.ok ? h.json(r) : h.error(r.error);
  }
  if (post && ruta === "catalogo/describir") {
    const b = await h.leerJSON(request);
    if (!b) return h.error("Solicitud inválida");
    const r = await describirProducto(env, b);
    return r.ok ? h.json(r) : h.error(r.error);
  }
  if (post && ruta === "catalogo/publicar") {
    const b = await h.leerJSON(request);
    if (!b) return h.error("Solicitud inválida");
    const r = await publicarNuevo(env, String(b.id || ""), b.estado);
    return r.ok ? h.json(r) : h.error(r.error);
  }
  if (post && ruta === "catalogo/foto") {
    const largo = Number(request.headers.get("Content-Length") || 0);
    if (largo > MAX_FOTO) return h.error("La foto pesa más de 4 MB.");
    const cuerpo = await request.arrayBuffer();
    const r = await subirFoto(env, String(new URL(request.url).searchParams.get("producto") || ""), request.headers.get("Content-Type"), cuerpo, new URL(request.url).searchParams.get("reemplaza") || "");
    return r.ok ? h.json(r) : h.error(r.error);
  }
  if (post && (ruta === "catalogo/foto-borrar" || ruta === "catalogo/foto-orden")) {
    const b = await h.leerJSON(request);
    if (!b) return h.error("Solicitud inválida");
    const r = ruta === "catalogo/foto-borrar" ? await borrarFoto(env, String(b.producto || ""), String(b.url || "")) : await ordenarFotos(env, String(b.producto || ""), b.urls);
    return r.ok ? h.json(r) : h.error(r.error);
  }
  return h.error("No encontrado", 404);
}
