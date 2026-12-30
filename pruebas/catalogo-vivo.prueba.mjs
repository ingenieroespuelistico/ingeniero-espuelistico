// Pruebas del catálogo en vivo (existencias y CRM en D1), sin internet: D1 se simula con SQLite de Node.
// Uso: node pruebas/catalogo-vivo.prueba.mjs   (desde la raíz del repo, después de generar el catálogo)
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Tienda } from "../servidor/catalogo.generado.js";
import { FOTOS } from "../servidor/fotos.generado.js";
import * as CV from "../servidor/catalogo-vivo.js";

// D1 simulado: prepare().bind().first()/all()/run() y batch()
function d1() {
  const db = new DatabaseSync(":memory:");
  const stmt = (sql, args = []) => ({
    sql, args,
    bind: (...a) => stmt(sql, a),
    async first() { return db.prepare(sql).get(...args) ?? null; },
    async all() { return { results: /^\s*(SELECT|PRAGMA)/i.test(sql) ? db.prepare(sql).all(...args) : (db.prepare(sql).run(...args), []) }; },
    async run() { const r = db.prepare(sql).run(...args); return { meta: { changes: r.changes } }; },
  });
  return {
    _db: db,
    prepare: (sql) => stmt(sql),
    async batch(lista) {
      db.exec("BEGIN");
      try { const out = []; for (const s of lista) out.push(await s.all()); db.exec("COMMIT"); return out; }
      catch (e) { db.exec("ROLLBACK"); throw e; }
    },
  };
}

let n = 0;
async function prueba(nombre, fn) { CV._reiniciar(); await fn(); n++; console.log("✔", nombre); }
CV.conectarCatalogo({ Tienda, FOTOS });

await prueba("sin base D1 el catálogo es idéntico al fijo, precios incluidos", async () => {
  const vivo = await CV.catalogoVivo({});
  assert.equal(vivo.length, Tienda.PRODUCTOS.length);
  // buscarProductos nunca falla: cae al catálogo fijo
  const lista = await CV.buscarProductos({}, "");
  assert.equal(lista.length, Tienda.PRODUCTOS.length);
  for (const p of lista) { const f = Tienda.PRODUCTOS.find((x) => x.id === p.id); assert.deepEqual({ ...p, fotos: undefined }, { ...f, fotos: undefined }); assert.equal(p.stock, undefined); }
});

await prueba("con base vacía: mismos productos y precios, sin stock inventado, con fotos de referencia", async () => {
  const env = { CENTRAL: d1() };
  const lista = await CV.catalogoVivo(env);
  assert.equal(lista.length, Tienda.PRODUCTOS.length);
  for (const p of lista) {
    const f = Tienda.PRODUCTOS.find((x) => x.id === p.id);
    for (const k of Object.keys(f)) assert.deepEqual(p[k], f[k], `${p.id}.${k} cambió`);
    assert.equal(p.stock, undefined); assert.equal(p.modo, undefined);
    assert.ok(p.fotos.length > 0, `${p.id} sin fotos`);
    assert.match(p.fotos[0], /^https:\/\/.+\/fotos\/.+\/1\.(jpe?g|png|webp)$/);
  }
});

await prueba("conteo por medida: stock total, modo contado y luego bajo pedido al llegar a 0", async () => {
  const env = { CENTRAL: d1() };
  assert.deepEqual((await CV.moverStock(env, { producto: "acrilica", opcion: "40", cantidad: 30, motivo: "conteo", umbral: 10 })).queda, 30);
  await CV.moverStock(env, { producto: "acrilica", opcion: "42", cantidad: 5, motivo: "conteo" });
  let a = (await CV.catalogoVivo(env)).find((p) => p.id === "acrilica");
  assert.equal(a.stock, 35); assert.equal(a.modo, "contado"); assert.deepEqual(a.stockPorOpcion, { 40: 30, 42: 5 }); assert.equal(a.stockBajo, false);
  assert.equal((await CV.moverStock(env, { producto: "acrilica", opcion: "40", cantidad: -25, motivo: "venta", referencia: "P-1" })).queda, 5);
  a = (await CV.catalogoVivo(env)).find((p) => p.id === "acrilica");
  assert.equal(a.stockBajo, true);
  await CV.moverStock(env, { producto: "acrilica", opcion: "40", cantidad: -99, motivo: "venta" }); // nunca queda negativo
  await CV.moverStock(env, { producto: "acrilica", opcion: "42", cantidad: 0, motivo: "conteo" });
  a = await CV.fichaProducto(env, "acrilica");
  assert.equal(a.stock, 0); assert.equal(a.modo, "bajo_pedido");
  assert.deepEqual(a.opciones.map((o) => [o.id, o.stock]), [["35", null], ["38", null], ["40", 0], ["42", 0], ["43", null]]);
  const movs = env.CENTRAL._db.prepare("SELECT delta, queda, motivo FROM movimientos_stock ORDER BY id").all();
  assert.deepEqual(movs.map((m) => [m.delta, m.queda, m.motivo]), [[30, 30, "conteo"], [5, 5, "conteo"], [-25, 5, "venta"], [-5, 0, "venta"], [-5, 0, "conteo"]]);
});

await prueba("avisa por Telegram solo al cruzar el umbral de stock bajo", async () => {
  const env = { CENTRAL: d1() }, avisos = [];
  CV.conectarCatalogo({ telegram: async (_e, m) => { avisos.push(m); } });
  await CV.moverStock(env, { producto: "patapioja", opcion: "negra", cantidad: 30, motivo: "conteo", umbral: 12 });
  await CV.moverStock(env, { producto: "patapioja", opcion: "negra", cantidad: -10, motivo: "venta" });
  assert.equal(avisos.length, 0);
  assert.equal((await CV.moverStock(env, { producto: "patapioja", opcion: "negra", cantidad: -10, motivo: "venta" })).avisado, true);
  await CV.moverStock(env, { producto: "patapioja", opcion: "negra", cantidad: -5, motivo: "venta" });
  assert.equal(avisos.length, 1); assert.match(avisos[0], /Patapioja sintética \(Negra\)\. Quedan 10/);
  CV.conectarCatalogo({ telegram: null });
});

await prueba("valida producto, opción, motivo y cantidad", async () => {
  const env = { CENTRAL: d1() };
  assert.equal((await CV.moverStock(env, { producto: "nada", cantidad: 1 })).ok, false);
  assert.equal((await CV.moverStock(env, { producto: "acrilica", opcion: "99", cantidad: 1 })).ok, false);
  assert.equal((await CV.moverStock(env, { producto: "acrilica", cantidad: 1 })).ok, false, "espuela exige medida");
  assert.equal((await CV.moverStock(env, { producto: "patapioja", opcion: "negra", cantidad: 1.5, motivo: "produccion" })).ok, false);
  assert.equal((await CV.moverStock(env, { producto: "patapioja", opcion: "negra", cantidad: 1, motivo: "robo" })).ok, false);
  assert.equal((await CV.moverStock(env, { producto: "patapioja", opcion: "negra", cantidad: 12, motivo: "produccion" })).ok, true);
  assert.equal((await CV.moverStock(env, { producto: "esparadrapo", opcion: "tubo", cantidad: 3, motivo: "conteo" })).ok, true);
  assert.equal((await CV.moverStock({}, { producto: "acrilica", opcion: "40", cantidad: 1 })).ok, false);
});

await prueba("producto oculto no se ofrece; publicado vuelve; días de encargo", async () => {
  const env = { CENTRAL: d1() };
  assert.equal((await CV.cambiarEstado(env, { producto: "cera", estado: "oculto" })).ok, true);
  assert.ok(!(await CV.catalogoVivo(env)).some((p) => p.id === "cera"));
  assert.ok(!(await CV.buscarProductos(env, "cera")).some((p) => p.id === "cera"));
  await CV.cambiarEstado(env, { producto: "cera", estado: "publicado", encargoDias: 4 });
  await CV.moverStock(env, { producto: "cera", opcion: "gruesa", cantidad: 0, motivo: "conteo" });
  const c = (await CV.catalogoVivo(env)).find((p) => p.id === "cera");
  assert.equal(c.modo, "bajo_pedido"); assert.equal(c.encargoDias, 4);
  assert.equal((await CV.cambiarEstado(env, { producto: "cera", estado: "borrado" })).ok, false);
});

await prueba("la tienda solo ve oculto, disponible o por encargo (sin cantidades)", async () => {
  const env = { CENTRAL: d1() };
  await CV.moverStock(env, { producto: "acrilica", opcion: "40", cantidad: 7, motivo: "conteo" });
  await CV.moverStock(env, { producto: "esparadrapo", opcion: "1", cantidad: 0, motivo: "conteo" });
  await CV.cambiarEstado(env, { producto: "esparadrapo", estado: "publicado", encargoDias: 5 });
  await CV.cambiarEstado(env, { producto: "cera", estado: "oculto" });
  const d = Object.fromEntries((await CV.estadoPublico(env)).productos.map((x) => [x.id, x]));
  assert.deepEqual(d.acrilica, { id: "acrilica", modo: "disponible", encargoDias: null });
  assert.deepEqual(d.esparadrapo, { id: "esparadrapo", modo: "encargo", encargoDias: 5 });
  assert.deepEqual(d.cera, { id: "cera", estado: "oculto" });
  assert.deepEqual(d.patapioja, { id: "patapioja" });
  assert.ok(!JSON.stringify(d).includes("stock"));
  CV._reiniciar();
  assert.deepEqual((await CV.estadoPublico({})).productos.find((x) => x.id === "acrilica"), { id: "acrilica" });
});

await prueba("buscar por texto sin tildes", async () => {
  const env = { CENTRAL: d1() };
  const r = await CV.buscarProductos(env, "acrilica");
  assert.ok(r.some((p) => p.id === "acrilica"));
  assert.ok(!r.some((p) => p.id === "esparadrapo"));
});

await prueba("CRM: crea contacto, actualiza sin borrar datos, filtra por etapa y sin respuesta", async () => {
  const env = { CENTRAL: d1() };
  const t0 = Date.now() - 72 * 3600e3;
  assert.equal((await CV.registrarContacto(env, { tel: "+57 300 111 2233", nombre: "Pedro", pais: "Colombia", idioma: "es", resumen: "pregunta por acrílica", temperatura: "tibio", productos: ["acrilica"], fecha: t0 })).ok, true);
  await CV.registrarContacto(env, { tel: "573001112233", resumen: "pidió precio por mayor", etapa: "cotizado" });
  await CV.registrarContacto(env, { tel: "50688887777", nombre: "Ana", pais: "Costa Rica", idioma: "es", humano: true });
  let c = await CV.listarContactos(env, { etapa: "cotizado" });
  assert.equal(c.length, 1); assert.equal(c[0].nombre, "Pedro"); assert.equal(c[0].pais, "Colombia"); assert.equal(c[0].resumen, "pidió precio por mayor"); assert.equal(c[0].productos_interes, "acrilica");
  c = await CV.listarContactos(env, { sinRespuestaHoras: 48 });
  assert.deepEqual(c.map((x) => x.tel), ["573001112233"]);
  assert.equal((await CV.cambiarEtapa(env, "57 300 111 2233", "cliente", "compró 24 pares")).ok, true);
  assert.equal((await CV.cambiarEtapa(env, "000", "cliente")).ok, false);
  assert.equal((await CV.registrarContacto(env, { tel: "12" })).ok, false);
  assert.equal(env.CENTRAL._db.prepare("SELECT COUNT(*) n FROM interacciones").get().n, 3);
});

await prueba("rutas de la app: listar, cargar conteo, estado y contactos", async () => {
  const env = { CENTRAL: d1() };
  const h = { json: (d) => ({ status: 200, d }), error: (m, s = 400) => ({ status: s, m }), leerJSON: async (r) => r._cuerpo };
  const req = (metodo, cuerpo, url = "https://x/api/admin/") => ({ method: metodo, _cuerpo: cuerpo, url });
  let r = await CV.atenderCatalogoAdmin(req("POST", { producto: "acrilica", opcion: "40", cantidad: 12, motivo: "conteo" }), "catalogo/stock", env, h);
  assert.equal(r.status, 200); assert.equal(r.d.queda, 12);
  r = await CV.atenderCatalogoAdmin(req("GET"), "catalogo/productos", env, h);
  const a = r.d.productos.find((p) => p.id === "acrilica");
  assert.equal(a.stock, 12); assert.equal(a.opciones.find((o) => o.id === "40").stock, 12);
  r = await CV.atenderCatalogoAdmin(req("POST", { producto: "x", estado: "oculto" }), "catalogo/estado", env, h);
  assert.equal(r.status, 400);
  r = await CV.atenderCatalogoAdmin(req("GET"), "catalogo/movimientos", env, h);
  assert.equal(r.d.movimientos.length, 1);
  r = await CV.atenderCatalogoAdmin(req("GET", null, "https://x/api/admin/catalogo/contactos?etapa=nuevo"), "catalogo/contactos", env, h);
  assert.deepEqual(r.d.contactos, []);
  r = await CV.atenderCatalogoAdmin(req("GET"), "catalogo/productos", {}, h);
  assert.equal(r.status, 503);
});

// R2 simulado
function r2() {
  const m = new Map();
  return { _m: m,
    async put(k, v, o) { m.set(k, { body: new Uint8Array(v), httpMetadata: (o || {}).httpMetadata }); },
    async get(k) { const x = m.get(k); return x ? { body: x.body, httpMetadata: x.httpMetadata } : null; },
    async delete(k) { m.delete(k); } };
}
const fichaVariantes = { nombre: "Vitaminas para gallo", tipo: "variantes", etiquetaVariante: "Tamaño", detalle: "Frasco", descripcion: "Vitaminas.",
  variantes: [{ nombre: "Frasco 100 ml", peso: 150, precio: 25000 }, { nombre: "Frasco 250 ml", peso: 320, precio: 45000 }] };

await prueba("valida la ficha de un producto nuevo", async () => {
  CV.conectarCatalogo({ Tienda });
  assert.ok(CV.validarProducto(fichaVariantes, "x").producto);
  assert.match(CV.validarProducto({ ...fichaVariantes, variantes: [{ nombre: "A", peso: 10, precio: "4.000" }] }, "x").errores.join(), /Precio no válido/);
  assert.match(CV.validarProducto({ nombre: "Espuela roja", tipo: "espuela", medidas: "38, 99", pesoPar: 4,
    precios: { minorista: 4000, mayorista: 4100, distribuidor: 3300, gran_distribuidor: 3000 } }, "x").errores.join(" "), /Medidas no válidas: 99.*debe bajar/);
  const e = CV.validarProducto({ nombre: "Espuela roja", tipo: "espuela", medidas: "38,40", pesoPar: 4.5, color: "#c8102e",
    precios: { minorista: 4200, mayorista: 3900, distribuidor: 3500, gran_distribuidor: 3200 } }, "espuela-roja").producto;
  assert.deepEqual(e.medidas, [38, 40]); assert.equal(e.precios.minorista, 4200);
  assert.match(CV.validarProducto({ nombre: "Cera", tipo: "unidad-docena", variantes: [{ nombre: "X", peso: 30, unidad: 5000, docena: 4000 }] }, "x").errores.join(), /docena vale menos/);
  assert.ok(CV.validarProducto({ nombre: "a", tipo: "otro" }, "x").errores.length >= 2);
});

await prueba("producto nuevo: borrador → fotos en R2 → publicar → la tienda, el cobro y Talía lo ven", async () => {
  const env = { CENTRAL: d1(), FOTOS_R2: r2() };
  CV.conectarCatalogo({ Tienda });
  const g = await CV.guardarNuevo(env, { datos: fichaVariantes });
  assert.equal(g.ok, true); assert.equal(g.id, "vitaminas-para-gallo"); assert.equal(g.estado, "borrador");
  // un borrador no aparece en ningún lado
  assert.ok(!(await CV.catalogoVivo(env)).some((p) => p.id === g.id));
  assert.match((await CV.publicarNuevo(env, g.id, "publicado")).error, /sin al menos una foto/);
  // fotos
  assert.equal((await CV.subirFoto(env, g.id, "image/gif", new Uint8Array(10))).ok, false);
  assert.equal((await CV.subirFoto(env, "no-existe", "image/webp", new Uint8Array(10))).ok, false);
  assert.equal((await CV.subirFoto(env, g.id, "image/webp", new Uint8Array(CV.MAX_FOTO + 1))).ok, false);
  const f1 = await CV.subirFoto(env, g.id, "image/webp", new Uint8Array([1, 2, 3]));
  const f2 = await CV.subirFoto(env, g.id, "image/jpeg", new Uint8Array([4, 5]));
  assert.match(f1.url, /^\/fotos\/p\/vitaminas-para-gallo\/[a-z0-9]+\.webp$/);
  const servida = await CV.servirFoto(env, f2.url);
  assert.equal(servida.status, 200); assert.equal(servida.headers.get("Content-Type"), "image/jpeg");
  assert.equal((await CV.servirFoto(env, "/fotos/p/../secreto.webp")).status, 404);
  // publicar
  assert.equal((await CV.publicarNuevo(env, g.id, "publicado")).ok, true);
  const vivo = (await CV.catalogoVivo(env)).find((p) => p.id === g.id);
  assert.ok(vivo && vivo.dinamico); assert.deepEqual(vivo.fotos, [f1.url, f2.url].map((u) => Tienda.NEGOCIO.sitio.replace(/\/+$/, "") + u));
  // el motor de precios del servidor lo cobra igual que a los fijos
  const linea = { producto: g.id, variante: "frasco-250-ml", cantidad: 2 };
  assert.equal(Tienda.Calculo.lineaValida(linea), true);
  assert.equal(Tienda.Calculo.subtotal([linea]), 90000);
  assert.equal(Tienda.Calculo.pesoGramos([linea]), 100 + 640);
  // stock por opción funciona igual
  assert.equal((await CV.moverStock(env, { producto: g.id, opcion: "frasco-100-ml", cantidad: 6, motivo: "conteo" })).queda, 6);
  // script de la tienda
  const js = await (await CV.scriptTienda(env)).text();
  const win = {}; new Function("window", js)(win);
  assert.equal(win.CATALOGO.length, 1); assert.equal(win.CATALOGO[0].id, g.id); assert.equal(win.CATALOGO[0].variantes[1].precio, 45000);
  assert.deepEqual(win.FOTOS_VIVAS[g.id], [f1.url, f2.url]);
  // ordenar y borrar fotos
  const ids = env.CENTRAL._db.prepare("SELECT id FROM fotos ORDER BY id").all().map((x) => x.id);
  await CV.ordenarFotos(env, g.id, [ids[1], ids[0]]);
  assert.deepEqual((await CV.fichaProducto(env, g.id)).fotos.map((u) => u.replace(/^https:\/\/[^/]+/, "")), [f2.url, f1.url]);
  await CV.borrarFoto(env, ids[1]);
  assert.equal(env.FOTOS_R2._m.size, 1);
  // editar: no cambia el id ni el estado
  const e2 = await CV.guardarNuevo(env, { id: g.id, datos: { ...fichaVariantes, nombre: "Vitaminas premium" } });
  assert.equal(e2.id, g.id); assert.equal(e2.estado, "publicado");
  // ocultar: sale de la lista del cobro
  await CV.publicarNuevo(env, g.id, "oculto");
  assert.equal(Tienda.Calculo.lineaValida(linea), false);
  assert.ok(!Tienda.PRODUCTOS.some((p) => p.dinamico));
  assert.equal(Tienda.PRODUCTOS.length, 8);
});

await prueba("un producto nuevo no puede pisar a uno fijo", async () => {
  const env = { CENTRAL: d1(), FOTOS_R2: r2() };
  const g = await CV.guardarNuevo(env, { datos: { ...fichaVariantes, nombre: "Esparadrapo" } });
  assert.equal(g.ok, true); assert.notEqual(g.id, "esparadrapo"); assert.match(g.id, /^esparadrapo-/);
});

await prueba("descripción con IA: usa los datos del producto, y sin nombre o sin clave avisa claro", async () => {
  const antes = globalThis.fetch; let cuerpo = null;
  globalThis.fetch = async (u, op) => { cuerpo = JSON.parse(op.body); return new Response(JSON.stringify({ content: [{ type: "tool_use", name: "ficha", input: { detalle: "Hecha en el taller", descripcion: "Espuela <b>roja</b> de prueba." } }] })); };
  try {
    const env = { CENTRAL: d1(), ANTHROPIC_API_KEY: "x" };
    const r = await CV.describirProducto(env, { datos: { nombre: "Espuela roja", tipo: "espuela", medidas: "38, 40" }, notas: "muy dura" });
    assert.equal(r.ok, true); assert.ok(!/[<>]/.test(r.descripcion)); assert.match(cuerpo.messages[0].content, /38, 40[\s\S]*|muy dura/);
    assert.equal((await CV.describirProducto(env, { datos: {} })).ok, false);
    assert.match((await CV.describirProducto({}, { datos: { nombre: "Espuela roja" } })).error, /clave de la IA/);
  } finally { globalThis.fetch = antes; }
});

console.log(`\n${n} pruebas pasaron`);
