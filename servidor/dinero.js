// Manejo de dinero de la app: cuánto cuesta cada pedido y a quién se le debe, compras, pagos y ventas por día o semana.
//
// Cómo funciona:
//   1. Alexander guarda en la app (Más → Dinero → Costos) cuánto le cobra cada persona o proveedor. Aquí no hay ningún
//      valor inventado: mientras falte un costo, el pedido dice qué falta y no se calcula su ganancia.
//   2. Al guardar un pedido se arma su desglose (espuela, forrado, bolsa o caja, empacada y gastos hormiga) y se
//      guarda DENTRO del pedido. Si después cambia un costo, los pedidos viejos conservan el que tenían.
//   3. Cuando el pedido queda pagado por el cliente, lo que toca a cada persona pasa a "deudas" (base D1). El pago del
//      fin de semana marca esas deudas como pagadas.
//   4. Compras: "material" (cajas, cinta…) es plata que salió, pero NO se resta de la ganancia porque ese costo ya va
//      dentro de cada pedido. "gasto" (arriendo, publicidad…) sí se resta. Así nada se cuenta dos veces.
//
// El pedido (KV) es la fuente; D1 es un índice que se vuelve a armar con sincronizarPedido.

import { base } from "./catalogo-vivo.js";
import { leerPedido, guardarPedido, ETAPAS_PAGADAS } from "./pedidos.js";

let H = { Tienda: null };
export function conectarDinero(herramientas) { H = { ...H, ...herramientas }; }

const ESQUEMA = [
  `CREATE TABLE IF NOT EXISTS dinero_ajustes (clave TEXT PRIMARY KEY, datos TEXT NOT NULL, actualizado INTEGER NOT NULL)`,
  // Un renglón por pedido pagado. costo NULL = todavía no se sabe
  `CREATE TABLE IF NOT EXISTS ventas (pedido TEXT PRIMARY KEY, dia TEXT NOT NULL, subtotal INTEGER NOT NULL, costo INTEGER, origen TEXT)`,
  `CREATE INDEX IF NOT EXISTS ventas_dia ON ventas (dia)`,
  `CREATE TABLE IF NOT EXISTS ventas_lineas (
     pedido TEXT NOT NULL, n INTEGER NOT NULL, dia TEXT NOT NULL, producto TEXT NOT NULL, opcion TEXT NOT NULL DEFAULT '',
     presentacion TEXT NOT NULL DEFAULT '', cantidad INTEGER NOT NULL, valor INTEGER NOT NULL, PRIMARY KEY (pedido, n))`,
  `CREATE INDEX IF NOT EXISTS ventas_lineas_dia ON ventas_lineas (dia)`,
  // Lo que toca a cada persona. persona '' = material propio: cuenta como costo, pero no se le debe a nadie.
  // pago: NULL = se debe · número = id del pago · 0 = marcado a mano en el pedido · -1 = de antes de llevar estas cuentas
  `CREATE TABLE IF NOT EXISTS deudas (
     id INTEGER PRIMARY KEY AUTOINCREMENT, persona TEXT NOT NULL, tipo TEXT NOT NULL, ref TEXT NOT NULL,
     concepto TEXT NOT NULL, cantidad INTEGER, valor INTEGER NOT NULL, dia TEXT NOT NULL, pago INTEGER)`,
  `CREATE INDEX IF NOT EXISTS deudas_ref ON deudas (tipo, ref)`,
  `CREATE INDEX IF NOT EXISTS deudas_persona ON deudas (pago, persona, dia)`,
  `CREATE TABLE IF NOT EXISTS pagos_personas (id INTEGER PRIMARY KEY AUTOINCREMENT, persona TEXT NOT NULL, valor INTEGER NOT NULL, dia TEXT NOT NULL, medio TEXT, creado INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS compras (
     id INTEGER PRIMARY KEY AUTOINCREMENT, dia TEXT NOT NULL, descripcion TEXT NOT NULL, clase TEXT NOT NULL,
     valor INTEGER NOT NULL, persona TEXT NOT NULL DEFAULT '', pagada INTEGER NOT NULL DEFAULT 1, creado INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS compras_dia ON compras (dia)`,
];
const listas = new WeakMap(); // una vez por base e instancia del Worker
async function db(env) {
  const d = await base(env);
  if (!d) return null;
  if (!listas.has(d)) listas.set(d, d.batch(ESQUEMA.map((s) => d.prepare(s))).catch((e) => { listas.delete(d); throw e; }));
  await listas.get(d);
  return d;
}

const limpio = (v, max) => String(v ?? "").replace(/[\u0000-\u001f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const plata = (v, max = 1e9) => { if (v === null || v === undefined || v === "") return null; const n = Number(v); return Number.isFinite(n) && n >= 0 && n <= max ? Math.round(n * 100) / 100 : NaN; };
// Día en Colombia (UTC−5, sin horario de verano) como AAAA-MM-DD
export const diaDe = (f = Date.now()) => { const t = typeof f === "number" ? f : Date.parse(f); return new Date((Number.isFinite(t) ? t : Date.now()) - 5 * 3600e3).toISOString().slice(0, 10); };
const diaOk = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || "")) && !Number.isNaN(Date.parse(d));
export function lunesDe(dia) { const d = new Date(dia + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); }

/* ---------------- Costos ---------------- */
// Lo que se paga por cada par de espuela según su presentación. A granel no lleva forro, empaque ni empacada.
export const TRABAJOS = [
  { id: "forrado", nombre: "Forrado", nota: "por par, en bolsa y en caja (a granel no se forra)", pres: ["bolsa", "caja"], persona: "forrado" },
  { id: "bolsa", nombre: "Bolsa", nota: "por par en bolsa", pres: ["bolsa"], persona: "empaques" },
  { id: "caja", nombre: "Caja", nota: "por par en caja", pres: ["caja"], persona: "empaques" },
  { id: "empacar_bolsa", nombre: "Empacar en bolsa", nota: "por par", pres: ["bolsa"], persona: "empacar" },
  { id: "empacar_caja", nombre: "Empacar en caja", nota: "por par", pres: ["caja"], persona: "empacar" },
];
export const POR = { pedido: "por pedido", par_caja: "por par en caja", par_bolsa: "por par en bolsa", par: "por par de espuela" };
const PERSONAS = [{ id: "espuelas", nombre: "Quien hace las espuelas" }, { id: "forrado", nombre: "Quien forra" }, { id: "empacar", nombre: "Quien empaca" }, { id: "empaques", nombre: "Cajas y bolsas" }];
const vacios = () => ({ personas: PERSONAS, productos: {}, trabajos: {}, hormiga: [{ nombre: "Cinta", valor: null, por: "pedido" }, { nombre: "Papel para marcar la caja", valor: null, por: "pedido" }, { nombre: "Vinipel o envoltorio", valor: null, por: "pedido" }], desde: "" });

const ajustes = new WeakMap(); // caché de 30 s por base
async function leerCostos(env, fresco = false) {
  const d = await db(env);
  if (!d) return null;
  const c = ajustes.get(d);
  if (!fresco && c && Date.now() - c.t < 30e3) return c.v;
  const f = await d.prepare("SELECT datos FROM dinero_ajustes WHERE clave = 'costos'").first();
  const v = f ? JSON.parse(f.datos) : null;
  ajustes.set(d, { t: Date.now(), v });
  return v;
}
const productos = () => H.Tienda.PRODUCTOS;
const productoDe = (id) => productos().find((p) => p.id === id);
function opciones(p) {
  if (p.tipo === "espuela") return p.medidas.map((m) => ({ id: String(m), nombre: `${m} líneas` }));
  return (p.tipo === "patapioja" ? p.colores : p.variantes || []).map((v) => ({ id: String(v.id), nombre: v.nombre }));
}
const unidadDe = (p) => (p.unidad === "barra" ? "barra" : p.tipo === "variantes" ? "unidad" : "par");
const personaBase = (p) => (p.tipo === "espuela" ? "espuelas" : "");

export async function guardarCostos(env, b = {}) {
  const d = await db(env);
  if (!d) return { ok: false, error: "Falta conectar la base (D1)." };
  const previo = (await leerCostos(env, true)) || vacios(), malos = [];
  const valor = (v, donde) => { const n = plata(v, 1e7); if (Number.isNaN(n)) { malos.push(donde); return null; } return n; };
  const personas = [], ids = new Set();
  for (const x of (Array.isArray(b.personas) ? b.personas : []).slice(0, 20)) {
    const nombre = limpio(x && x.nombre, 40);
    if (!nombre) continue;
    let id = String((x && x.id) || "").replace(/[^a-z0-9-]/g, "").slice(0, 30) || nombre.toLowerCase().normalize("NFD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "p";
    while (ids.has(id)) id += "x";
    ids.add(id); personas.push({ id, nombre });
  }
  if (!personas.length) return { ok: false, error: "Escriba al menos una persona o proveedor." };
  const quitadas = previo.personas.filter((p) => !ids.has(p.id));
  for (const p of quitadas) {
    const n = await d.prepare("SELECT COUNT(*) AS n FROM deudas WHERE persona = ?").bind(p.id).first();
    if (n.n) return { ok: false, error: `${p.nombre} ya tiene cuentas registradas y no se puede quitar. Cámbiele el nombre si otra persona hace ese trabajo.` };
  }
  const quien = (x) => (ids.has(x) ? x : "");
  const c = { personas, productos: {}, trabajos: {}, hormiga: [], desde: previo.desde || lunesDe(diaDe()) };
  for (const p of productos()) {
    const x = (b.productos || {})[p.id];
    if (!x) { if (previo.productos[p.id]) c.productos[p.id] = previo.productos[p.id]; continue; }
    const op = {};
    for (const o of opciones(p)) { const v = valor((x.opciones || {})[o.id], `${p.nombre} ${o.nombre}`); if (v !== null) op[o.id] = v; }
    c.productos[p.id] = { persona: quien(x.persona), valor: valor(x.valor, p.nombre), opciones: op };
  }
  for (const t of TRABAJOS) { const x = (b.trabajos || {})[t.id] || {}; c.trabajos[t.id] = { persona: quien(x.persona), valor: valor(x.valor, t.nombre) }; }
  for (const x of (Array.isArray(b.hormiga) ? b.hormiga : []).slice(0, 30)) {
    const nombre = limpio(x && x.nombre, 60);
    if (nombre) c.hormiga.push({ nombre, valor: valor(x.valor, nombre), por: POR[x.por] ? x.por : "pedido" });
  }
  if (malos.length) return { ok: false, error: `Valor no válido en: ${malos.slice(0, 4).join(", ")}. Escriba solo números, por ejemplo 1500.` };
  await d.prepare("INSERT INTO dinero_ajustes (clave, datos, actualizado) VALUES ('costos', ?1, ?2) ON CONFLICT (clave) DO UPDATE SET datos = ?1, actualizado = ?2").bind(JSON.stringify(c), Date.now()).run();
  ajustes.delete(d);
  return { ok: true, costos: c };
}

/* ---------------- Líneas del pedido ---------------- */
// Deja solo productos del catálogo con sus datos completos
export function lineasValidas(lista) {
  const C = H.Tienda.Calculo;
  return (Array.isArray(lista) ? lista : []).slice(0, 60).map((l) => C.limpiarLinea(l || {})).filter((l) => C.lineaValida(l));
}
export function resumenLineas(lineas) {
  const C = H.Tienda.Calculo, r = C.regaloPara(C.paresEspuela(lineas));
  return { subtotal: Math.round(C.subtotal(lineas)), productos: lineas.map((l) => { const d = C.describirLinea(l); return `${d.nombre} (${d.detalle})`; }), regalo: r ? r.pares : 0 };
}
export const textoRegalo = (pares) => (pares ? `${pares} pares de patapioja sintética` : "");

/* ---------------- Desglose de un pedido ---------------- */
// Devuelve { filas: [{ persona, concepto, cantidad, unidad, total }], faltan: [textos] }
export function desglosar(c, p) {
  const filas = [], faltan = new Set(), lineas = Array.isArray(p.lineas) ? p.lineas : [];
  const sumar = (persona, concepto, cantidad, unidad) => {
    if (!cantidad) return;
    if (unidad === null || unidad === undefined) { faltan.add(concepto); return; }
    const f = filas.find((x) => x.persona === persona && x.concepto === concepto && x.unidad === unidad);
    if (f) { f.cantidad += cantidad; f.total = Math.round(f.cantidad * f.unidad); } else filas.push({ persona, concepto, cantidad, unidad, total: Math.round(cantidad * unidad) });
  };
  const costoDe = (id, opcion) => { const x = c.productos[id]; return x ? (x.opciones || {})[opcion] ?? x.valor : null; };
  const persona = (id) => { const x = c.productos[id], q = productoDe(id); return x ? x.persona : q ? personaBase(q) : ""; };
  const pares = { bolsa: 0, caja: 0, granel: 0 };
  for (const l of lineas) {
    const q = productoDe(l.producto), n = Number(l.cantidad) || 0, op = String(l.medida || l.color || l.variante || "");
    const o = q && q.tipo !== "espuela" && q.tipo !== "patapioja" && opciones(q).find((x) => x.id === op);
    sumar(persona(l.producto), `${q ? q.nombre : l.producto}${o ? " " + o.nombre.toLowerCase() : ""}`, n, costoDe(l.producto, op));
    if (q && q.tipo === "espuela" && pares[l.presentacion] !== undefined) pares[l.presentacion] += n;
  }
  for (const t of TRABAJOS) { const x = c.trabajos[t.id] || {}; sumar(x.persona || "", t.nombre, t.pres.reduce((s, k) => s + pares[k], 0), x.valor); }
  const regalo = parseInt(p.regalo, 10) || 0;
  if (regalo) sumar(persona("patapioja"), "Regalo: patapioja sintética", regalo, (c.productos.patapioja || {}).valor ?? Object.values((c.productos.patapioja || {}).opciones || {})[0]);
  if (lineas.length) for (const g of c.hormiga) sumar("", g.nombre, { pedido: 1, par: pares.bolsa + pares.caja + pares.granel, par_caja: pares.caja, par_bolsa: pares.bolsa }[g.por], g.valor);
  for (const t of p.otros || []) faltan.add(t);
  return { filas, faltan: [...faltan] };
}
// Le pone al pedido su desglose y su costo. Se llama solo, antes de guardar (pedidos.js).
export async function costearPedido(env, p) {
  if (["eliminado", "cancelado", "vencido"].includes(p.etapa)) return;
  if (p.desgloseManual || (p.desglose && !(p.desgloseFalta || []).length)) return;
  const c = await leerCostos(env);
  if (!c) return;
  // Costo escrito a mano (por voz o en el pedido): se respeta para la ganancia; el desglose dice a quién se le debe
  if (p.costo != null && !p.desglose && p.costoManual === undefined) p.costoManual = true;
  const sin = !(p.lineas || []).length;
  const r = sin ? { filas: [], faltan: [] } : desglosar(c, p);
  p.desglose = r.filas; p.desgloseFalta = sin ? ["qué productos lleva"] : r.faltan;
  if (!p.costoManual) { p.costoManual = false; p.costo = p.desgloseFalta.length ? null : r.filas.reduce((s, f) => s + f.total, 0); }
}

/* ---------------- Pedido → base D1 ---------------- */
export async function sincronizarPedido(env, p) {
  const c = await leerCostos(env);
  if (!c) return;
  const d = await db(env);
  const lista = [
    d.prepare("DELETE FROM ventas WHERE pedido = ?").bind(p.id), d.prepare("DELETE FROM ventas_lineas WHERE pedido = ?").bind(p.id),
    // Lo que ya se le pagó a alguien no se borra nunca
    d.prepare("DELETE FROM deudas WHERE tipo = 'pedido' AND ref = ? AND (pago IS NULL OR pago <= 0)").bind(p.id),
  ];
  const dia = diaDe(p.pagadoEn || p.fecha);
  if (ETAPAS_PAGADAS.includes(p.etapa)) {
    const subtotal = Math.round(Number(p.subtotal) || 0);
    lista.push(d.prepare("INSERT INTO ventas (pedido, dia, subtotal, costo, origen) VALUES (?, ?, ?, ?, ?)").bind(p.id, dia, subtotal, p.costo ?? null, !p.canal || p.canal === "web" ? "web" : "whatsapp"));
    // El valor de cada línea se reparte según el precio de tienda, para que sume lo que de verdad se cobró
    const lineas = lineasValidas(p.lineas), C = H.Tienda.Calculo, tienda = lineas.length ? C.subtotal(lineas) : 0;
    const k = !tienda ? 0 : (p.otros || []).length && subtotal > tienda ? 1 : subtotal / tienda;
    const filas = lineas.map((l) => ({ producto: l.producto, opcion: String(l.medida || l.color || l.variante || ""), presentacion: l.presentacion || "", cantidad: l.cantidad, valor: Math.round(C.precioLinea(l, lineas).total * k) }));
    const resto = subtotal - filas.reduce((s, f) => s + f.valor, 0);
    if (!filas.length || (p.otros || []).length) filas.push({ producto: "", opcion: "", presentacion: "", cantidad: 1, valor: resto });
    else filas[0].valor += resto; // centavos del redondeo
    lista.push(d.prepare("INSERT INTO ventas_lineas (pedido, n, dia, producto, opcion, presentacion, cantidad, valor) SELECT ?1, key, ?2, json_extract(value, '$.producto'), json_extract(value, '$.opcion'), json_extract(value, '$.presentacion'), json_extract(value, '$.cantidad'), json_extract(value, '$.valor') FROM json_each(?3)").bind(p.id, dia, JSON.stringify(filas)));
    // Si a alguien ya se le pagó este pedido y el desglose cambió, solo queda la diferencia (puede ser a favor)
    const pagado = new Map((await d.prepare("SELECT persona, SUM(valor) AS v FROM deudas WHERE tipo = 'pedido' AND ref = ? AND pago > 0 GROUP BY persona").bind(p.id).all()).results.map((x) => [x.persona, x.v]));
    const deudas = (p.desglose || []).filter((f) => !pagado.has(f.persona)).map((f) => ({ persona: f.persona, concepto: f.concepto, cantidad: f.cantidad, valor: f.total }));
    for (const [persona, v] of pagado) {
      const dif = (p.desglose || []).filter((f) => f.persona === persona).reduce((s, f) => s + f.total, 0) - v;
      if (dif) deudas.push({ persona, concepto: "Ajuste de un pedido ya pagado", cantidad: null, valor: dif });
    }
    const pago = dia < c.desde ? -1 : p.proveedoresPagados ? 0 : null;
    if (deudas.length) lista.push(d.prepare("INSERT INTO deudas (persona, tipo, ref, concepto, cantidad, valor, dia, pago) SELECT json_extract(value, '$.persona'), 'pedido', ?1, json_extract(value, '$.concepto'), json_extract(value, '$.cantidad'), json_extract(value, '$.valor'), ?2, ?3 FROM json_each(?4)").bind(p.id, dia, pago, JSON.stringify(deudas)));
  }
  await d.batch(lista);
}

// Para la lista de pedidos: cuáles tienen algo por pagarle a alguien, y el total que se debe hoy
export async function pendientes(env) {
  if (!(await leerCostos(env))) return null;
  const d = await db(env);
  const [a, b] = await d.batch([
    d.prepare("SELECT DISTINCT ref FROM deudas WHERE pago IS NULL AND persona <> '' AND tipo = 'pedido'"),
    d.prepare("SELECT COALESCE(SUM(valor), 0) AS v FROM deudas WHERE pago IS NULL AND persona <> ''"),
  ]);
  return { pedidos: new Set(a.results.map((x) => x.ref)), total: b.results[0].v };
}
export async function deudasDe(env, id) {
  if (!(await leerCostos(env))) return [];
  const d = await db(env);
  return (await d.prepare("SELECT persona, SUM(valor) AS valor, SUM(CASE WHEN pago IS NULL THEN valor ELSE 0 END) AS debe FROM deudas WHERE tipo = 'pedido' AND ref = ? AND persona <> '' GROUP BY persona").bind(id).all()).results;
}

/* ---------------- Ventas, pagos y compras ---------------- */
export async function reporte(env, desde, hasta) {
  if (!diaOk(desde) || !diaOk(hasta) || desde > hasta) return { ok: false, error: "Fechas no válidas." };
  const d = await db(env);
  if (!d) return { ok: false, error: "Falta conectar la base (D1)." };
  const c = await leerCostos(env, true), q = (sql, ...a) => d.prepare(sql).bind(...a);
  const [ventas, lineas, costos, debe, toca, pagos, compras] = (await d.batch([
    q("SELECT pedido, dia, subtotal, costo FROM ventas WHERE dia BETWEEN ? AND ? ORDER BY dia", desde, hasta),
    q("SELECT producto, opcion, presentacion, SUM(cantidad) AS cantidad, SUM(valor) AS valor FROM ventas_lineas WHERE dia BETWEEN ? AND ? GROUP BY producto, opcion, presentacion ORDER BY valor DESC", desde, hasta),
    q("SELECT concepto, SUM(cantidad) AS cantidad, SUM(valor) AS valor FROM deudas WHERE tipo = 'pedido' AND persona = '' AND dia BETWEEN ? AND ? GROUP BY concepto ORDER BY valor DESC", desde, hasta),
    q("SELECT persona, concepto, SUM(cantidad) AS cantidad, SUM(valor) AS valor, MIN(dia) AS desde FROM deudas WHERE pago IS NULL AND persona <> '' AND dia <= ? GROUP BY persona, concepto ORDER BY valor DESC", hasta),
    q("SELECT persona, SUM(valor) AS valor FROM deudas WHERE persona <> '' AND tipo <> 'ajuste' AND dia BETWEEN ? AND ? GROUP BY persona", desde, hasta),
    q("SELECT id, persona, valor, dia, medio FROM pagos_personas WHERE dia BETWEEN ? AND ? ORDER BY id DESC", desde, hasta),
    q("SELECT id, dia, descripcion, clase, valor, persona, pagada FROM compras WHERE dia BETWEEN ? AND ? ORDER BY dia DESC, id DESC", desde, hasta),
  ])).map((x) => x.results);
  const nombre = (id) => { const p = productoDe(id); return p ? p.nombre : id || "Sin identificar"; };
  const dias = new Map(), dia = (k) => { if (!dias.has(k)) dias.set(k, { dia: k, pedidos: 0, vendido: 0, conCosto: 0, vendidoConCosto: 0, costo: 0, gastos: 0, compras: 0 }); return dias.get(k); };
  for (const v of ventas) { const x = dia(v.dia); x.pedidos++; x.vendido += v.subtotal; if (v.costo !== null) { x.conCosto++; x.vendidoConCosto += v.subtotal; x.costo += v.costo; } }
  for (const v of compras) { const x = dia(v.dia); x.compras += v.valor; if (v.clase === "gasto") x.gastos += v.valor; }
  const lista = [...dias.values()].sort((a, b) => a.dia.localeCompare(b.dia)).map((x) => ({ ...x, ganancia: x.vendidoConCosto - x.costo - x.gastos }));
  const total = lista.reduce((t, x) => { for (const k of Object.keys(t)) t[k] += x[k]; return t; }, { pedidos: 0, vendido: 0, conCosto: 0, vendidoConCosto: 0, costo: 0, gastos: 0, compras: 0, ganancia: 0 });
  return {
    ok: true, configurado: Boolean(c), desde, hasta, total, dias: lista, pedidos: ventas.map((v) => v.pedido),
    productos: lineas.map((l) => { const p = productoDe(l.producto), o = p && opciones(p).find((x) => x.id === l.opcion); return { ...l, nombre: nombre(l.producto), detalle: [o ? o.nombre : l.opcion, l.presentacion].filter(Boolean).join(" · "), unidad: p ? unidadDe(p) : "" }; }),
    materiales: costos, compras, pagos,
    personas: ((c && c.personas) || []).map((p) => { const filas = debe.filter((x) => x.persona === p.id); return { ...p, debe: filas.reduce((s, x) => s + x.valor, 0), filas, toca: (toca.find((x) => x.persona === p.id) || {}).valor || 0, pagado: pagos.filter((x) => x.persona === p.id).reduce((s, x) => s + x.valor, 0) }; }),
  };
}
export async function pagarPersona(env, b) {
  const d = await db(env), c = d && (await leerCostos(env, true));
  if (!c || !c.personas.some((p) => p.id === b.persona)) return { ok: false, error: "No encontramos esa persona." };
  const valor = plata(b.valor), hasta = diaOk(b.hasta) ? b.hasta : diaDe(), hoy = diaDe();
  if (!valor) return { ok: false, error: "Escriba cuánto le pagó." };
  const { id } = await d.prepare("INSERT INTO pagos_personas (persona, valor, dia, medio, creado) VALUES (?, ?, ?, ?, ?) RETURNING id").bind(b.persona, Math.round(valor), hoy, limpio(b.medio, 30), Date.now()).first();
  await d.prepare("UPDATE deudas SET pago = ? WHERE pago IS NULL AND persona = ? AND dia <= ?").bind(id, b.persona, hasta).run();
  const { v } = await d.prepare("SELECT COALESCE(SUM(valor), 0) AS v FROM deudas WHERE pago = ?").bind(id).first();
  const queda = v - Math.round(valor); // pagó menos: sigue debiendo · pagó más: queda como adelanto
  if (queda) await d.prepare("INSERT INTO deudas (persona, tipo, ref, concepto, valor, dia) VALUES (?, 'ajuste', ?, ?, ?, ?)").bind(b.persona, String(id), queda > 0 ? "Quedó pendiente de un pago" : "Adelanto", queda, hoy).run();
  return { ok: true, id, queda };
}
export async function deshacerPago(env, id) {
  const d = await db(env);
  const p = d && (await d.prepare("SELECT * FROM pagos_personas WHERE id = ?").bind(Number(id) || 0).first());
  if (!p) return { ok: false, error: "No encontramos ese pago." };
  const usado = await d.prepare("SELECT pago FROM deudas WHERE tipo = 'ajuste' AND ref = ? AND pago IS NOT NULL").bind(String(p.id)).first();
  if (usado) return { ok: false, error: "Después de este pago hizo otro que lo incluye. Deshaga primero el más reciente." };
  await d.batch([
    d.prepare("DELETE FROM deudas WHERE tipo = 'ajuste' AND ref = ?").bind(String(p.id)),
    d.prepare("UPDATE deudas SET pago = NULL WHERE pago = ?").bind(p.id), d.prepare("DELETE FROM pagos_personas WHERE id = ?").bind(p.id),
  ]);
  return { ok: true };
}
export async function registrarCompra(env, b) {
  const d = await db(env);
  if (!d) return { ok: false, error: "Falta conectar la base (D1)." };
  const c = (await leerCostos(env)) || { personas: [] };
  const descripcion = limpio(b.descripcion, 120), valor = plata(b.valor), clase = b.clase === "gasto" ? "gasto" : "material", hoy = diaDe();
  const persona = c.personas.some((p) => p.id === b.persona) ? b.persona : "", pagada = b.pagada === false ? 0 : 1, dia = diaOk(b.dia) && b.dia <= hoy ? b.dia : hoy;
  if (!descripcion) return { ok: false, error: "Escriba qué compró." };
  if (!valor) return { ok: false, error: "Escriba cuánto costó." };
  if (!pagada && !persona) return { ok: false, error: "Si todavía no la ha pagado, elija a quién se la debe." };
  const { id } = await d.prepare("INSERT INTO compras (dia, descripcion, clase, valor, persona, pagada, creado) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id").bind(dia, descripcion, clase, Math.round(valor), persona, pagada, Date.now()).first();
  if (!pagada) await d.prepare("INSERT INTO deudas (persona, tipo, ref, concepto, valor, dia) VALUES (?, 'compra', ?, ?, ?, ?)").bind(persona, String(id), `Compra: ${descripcion}`, Math.round(valor), dia).run();
  return { ok: true, id };
}
export async function borrarCompra(env, id) {
  const d = await db(env);
  if (!d) return { ok: false, error: "Falta conectar la base (D1)." };
  const ref = String(Number(id) || 0);
  if (await d.prepare("SELECT id FROM deudas WHERE tipo = 'compra' AND ref = ? AND pago > 0").bind(ref).first()) return { ok: false, error: "Esa compra ya entró en un pago. Deshaga primero el pago." };
  await d.batch([d.prepare("DELETE FROM deudas WHERE tipo = 'compra' AND ref = ?").bind(ref), d.prepare("DELETE FROM compras WHERE id = ?").bind(Number(ref))]);
  return { ok: true };
}

/* ---------------- Rutas de la app (/api/admin/dinero/...) ---------------- */
// Se llaman desde admin.js DESPUÉS de validar la sesión
export async function atenderDinero(request, url, ruta, env, h) {
  if (!env.CENTRAL) return h.error("Falta conectar la base (D1).", 503);
  const dar = (r) => (r.ok ? h.json(r) : h.error(r.error));
  if (request.method === "GET" && ruta === "dinero/reporte") return dar(await reporte(env, url.searchParams.get("desde"), url.searchParams.get("hasta")));
  if (request.method === "GET" && ruta === "dinero/costos") {
    const c = await leerCostos(env, true);
    return h.json({ ok: true, configurado: Boolean(c), costos: c || vacios(), trabajos: TRABAJOS, por: POR,
      productos: productos().map((p) => ({ id: p.id, nombre: p.nombre, tipo: p.tipo, unidad: unidadDe(p), persona: personaBase(p), opciones: opciones(p) })) });
  }
  if (request.method !== "POST") return h.error("No encontrado", 404);
  const b = await h.leerJSON(request);
  if (!b) return h.error("Solicitud inválida");
  if (ruta === "dinero/costos") return dar(await guardarCostos(env, b));
  if (ruta === "dinero/pagar") return dar(await pagarPersona(env, b));
  if (ruta === "dinero/deshacer-pago") return dar(await deshacerPago(env, b.id));
  if (ruta === "dinero/compra") return dar(await registrarCompra(env, b));
  if (ruta === "dinero/compra-borrar") return dar(await borrarCompra(env, b.id));
  if (ruta === "dinero/calcular") { const l = lineasValidas(b.lineas); return h.json({ ok: true, ...(l.length ? resumenLineas(l) : { subtotal: 0, productos: [], regalo: 0 }) }); }
  // Vuelve a guardar pedidos para que queden en las cuentas. De a pocos por el límite de consultas del plan gratis.
  if (ruta === "dinero/recalcular") {
    let hechos = 0;
    for (const id of (Array.isArray(b.ids) ? b.ids : []).slice(0, 5)) {
      const p = await leerPedido(env, limpio(id, 30));
      if (!p) continue;
      if (b.forzar && !p.desgloseManual) p.desglose = null;
      await guardarPedido(env, p); hechos++;
    }
    return h.json({ ok: true, hechos });
  }
  return h.error("No encontrado", 404);
}
