// Pruebas del manejo de dinero (costos por persona, compras, pagos y ventas), sin internet: D1 con SQLite de Node y KV en memoria.
// Los valores son inventados solo para la prueba. Uso: node pruebas/dinero.prueba.mjs (después de generar el catálogo)
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Tienda } from "../servidor/catalogo.generado.js";
import { FOTOS } from "../servidor/fotos.generado.js";
import * as CV from "../servidor/catalogo-vivo.js";
import * as D from "../servidor/dinero.js";
import * as P from "../servidor/pedidos.js";

function d1() {
  const db = new DatabaseSync(":memory:");
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    async first() { return db.prepare(sql).get(...args) ?? null; },
    async all() { return { results: /^\s*SELECT/i.test(sql) ? db.prepare(sql).all(...args) : (db.prepare(sql).run(...args), []) }; },
    async run() { return { meta: { changes: db.prepare(sql).run(...args).changes } }; },
  });
  return { prepare: (sql) => stmt(sql), async batch(l) { db.exec("BEGIN"); try { const o = []; for (const s of l) o.push(await s.all()); db.exec("COMMIT"); return o; } catch (e) { db.exec("ROLLBACK"); throw e; } } };
}
const kv = () => { const m = new Map(), meta = new Map(); return { get: async (k) => m.get(k) ?? null, put: async (k, v, o) => { m.set(k, v); meta.set(k, (o || {}).metadata); }, delete: async (k) => { m.delete(k); }, _meta: meta }; };
CV.conectarCatalogo({ Tienda, FOTOS }); D.conectarDinero({ Tienda });
P.conectarCuentas({ costear: D.costearPedido, sincronizar: D.sincronizarPedido });
let n = 0;
async function prueba(nombre, fn) { CV._reiniciar(); await fn({ CENTRAL: d1(), PEDIDOS: kv() }); n++; console.log("✔", nombre); }

const hoy = D.diaDe(), lunes = D.lunesDe(hoy);
const COSTOS = {
  personas: [{ id: "espuelas", nombre: "A" }, { id: "forrado", nombre: "B" }, { id: "empacar", nombre: "C" }, { id: "empaques", nombre: "D" }],
  productos: { acrilica: { persona: "espuelas", valor: 1500, opciones: { 43: 1700 } }, patapioja: { persona: "espuelas", valor: 500 }, cera: { persona: "", opciones: { delgada: 3000, gruesa: 4000 } } },
  trabajos: { forrado: { persona: "forrado", valor: 200 }, bolsa: { persona: "empaques", valor: 50 }, caja: { persona: "empaques", valor: 250 }, empacar_bolsa: { persona: "empacar", valor: 60 }, empacar_caja: { persona: "empacar", valor: 100 } },
  hormiga: [{ nombre: "Cinta", valor: 400, por: "pedido" }, { nombre: "Papel", valor: 10, por: "par_caja" }],
};
const pedido = (id, lineas, mas = {}) => ({ id, fecha: new Date().toISOString(), pagadoEn: new Date().toISOString(), etapa: "por_despachar", canal: "web", subtotal: Math.round(Tienda.Calculo.subtotal(lineas)), lineas, cliente: { nombre: "Prueba" }, ...mas });
const caja = { producto: "acrilica", medida: 40, presentacion: "caja", cantidad: 20 };
const persona = (r, id) => r.personas.find((x) => x.id === id);

await prueba("sin costos guardados todo sigue como antes", async (env) => {
  const p = pedido("P1", [caja]); await P.guardarPedido(env, p);
  assert.equal(p.desglose, undefined); assert.equal(p.costo, undefined); assert.equal(await D.pendientes(env), null);
  await P.guardarPedido({ PEDIDOS: kv() }, p); // sin D1 tampoco falla
});

await prueba("desglose: en caja paga espuela, forrado, caja, empacada y hormiga; a granel solo la espuela", async (env) => {
  assert.equal((await D.guardarCostos(env, COSTOS)).ok, true);
  const p = pedido("P1", [caja]); await P.guardarPedido(env, p);
  assert.deepEqual(p.desglose.map((f) => [f.persona, f.concepto, f.cantidad, f.total]), [
    ["espuelas", "Espuela acrílica amarilla", 20, 30000], ["forrado", "Forrado", 20, 4000], ["empaques", "Caja", 20, 5000], ["empacar", "Empacar en caja", 20, 2000], ["", "Cinta", 1, 400], ["", "Papel", 20, 200]]);
  assert.equal(p.costo, 41600); assert.equal(env.PEDIDOS._meta.get("pedido:P1").ds, 1);
  const g = pedido("P2", [{ ...caja, presentacion: "granel", medida: 43 }]); await P.guardarPedido(env, g);
  assert.deepEqual(g.desglose.map((f) => [f.concepto, f.total]), [["Espuela acrílica amarilla", 34000], ["Cinta", 400]], "granel sin forro ni empaque; la medida 43 tiene su propio costo");
  const r = pedido("P3", [{ ...caja, cantidad: 50, presentacion: "bolsa" }], { regalo: "6 pares de patapioja sintética" }); await P.guardarPedido(env, r);
  assert.equal(r.desglose.find((f) => /Regalo/.test(f.concepto)).total, 3000);
});

await prueba("si falta un costo o el producto, no inventa la ganancia y dice qué falta", async (env) => {
  await D.guardarCostos(env, COSTOS);
  const p = pedido("P1", [caja, { ...caja, producto: "negra-casquillo" }]); await P.guardarPedido(env, p);
  assert.equal(p.costo, null); assert.deepEqual(p.desgloseFalta, ["Espuela negra reforzada"]); assert.equal(env.PEDIDOS._meta.get("pedido:P1").ds, 2);
  const s = pedido("P2", [], { subtotal: 50000 }); await P.guardarPedido(env, s);
  assert.equal(s.costo, null); assert.equal(env.PEDIDOS._meta.get("pedido:P2").ds, 3);
  // al completar el costo y volver a guardar, se calcula
  await D.guardarCostos(env, { ...COSTOS, productos: { ...COSTOS.productos, "negra-casquillo": { persona: "espuelas", valor: 1600 } } });
  await P.guardarPedido(env, p); assert.deepEqual(p.desgloseFalta, []); assert.ok(p.costo > 0);
  assert.equal((await D.guardarCostos(env, { ...COSTOS, trabajos: { forrado: { persona: "forrado", valor: "abc" } } })).ok, false);
});

await prueba("reporte: ventas por producto y por día, ganancia y lo que se debe a cada uno", async (env) => {
  await D.guardarCostos(env, COSTOS);
  await P.guardarPedido(env, pedido("P1", [caja]));
  await P.guardarPedido(env, pedido("P2", [caja, { producto: "cera", variante: "gruesa", cantidad: 2 }], { subtotal: 90000 })); // precio acordado, menor que el de tienda
  await P.guardarPedido(env, pedido("P3", [caja], { etapa: "por_pagar" })); // sin pagar: no cuenta
  await D.registrarCompra(env, { descripcion: "Cajas", valor: 50000, clase: "material" });
  await D.registrarCompra(env, { descripcion: "Publicidad", valor: 10000, clase: "gasto" });
  const r = await D.reporte(env, lunes, hoy);
  assert.equal(r.total.pedidos, 2); assert.equal(r.total.vendido, 86000 + 90000); assert.equal(r.total.compras, 60000);
  assert.equal(r.productos.reduce((s, x) => s + x.valor, 0), r.total.vendido, "los productos suman lo vendido");
  assert.equal(r.productos.find((x) => x.producto === "acrilica").cantidad, 40);
  assert.equal(r.total.costo, 41600 * 2 + 8000); assert.equal(r.total.ganancia, r.total.vendido - r.total.costo - 10000, "la compra de cajas no se resta dos veces");
  assert.equal(persona(r, "espuelas").debe, 60000); assert.equal(persona(r, "forrado").debe, 8000);
  assert.equal((await D.pendientes(env)).total, 60000 + 8000 + 10000 + 4000);
  assert.equal((await D.reporte(env, "2026-01-01", "2026-01-07")).total.pedidos, 0);
});

await prueba("pago del fin de semana: completo, incompleto, adelanto y deshacer", async (env) => {
  await D.guardarCostos(env, COSTOS);
  await P.guardarPedido(env, pedido("P1", [caja]));
  let g = await D.pagarPersona(env, { persona: "espuelas", valor: 30000, hasta: hoy, medio: "Nequi" });
  assert.equal(g.queda, 0);
  let r = await D.reporte(env, lunes, hoy); assert.equal(persona(r, "espuelas").debe, 0); assert.equal(persona(r, "espuelas").pagado, 30000);
  // guardar otra vez el pedido no revive la deuda
  await P.guardarPedido(env, JSON.parse(await env.PEDIDOS.get("pedido:P1"))); assert.equal(persona(await D.reporte(env, lunes, hoy), "espuelas").debe, 0);
  // paga menos de lo que debe: queda el saldo; luego paga de más: queda a favor
  assert.equal((await D.pagarPersona(env, { persona: "forrado", valor: 3000 })).queda, 1000);
  assert.equal(persona(await D.reporte(env, lunes, hoy), "forrado").debe, 1000);
  const ad = await D.pagarPersona(env, { persona: "forrado", valor: 1500 });
  assert.equal(persona(await D.reporte(env, lunes, hoy), "forrado").debe, -500);
  assert.equal((await D.deshacerPago(env, g.id + 1)).ok, false, "primero se deshace el más reciente");
  assert.equal((await D.deshacerPago(env, ad.id)).ok, true); assert.equal((await D.deshacerPago(env, g.id + 1)).ok, true);
  assert.equal(persona(await D.reporte(env, lunes, hoy), "forrado").debe, 4000);
  assert.equal((await D.pagarPersona(env, { persona: "x", valor: 1 })).ok, false);
});

await prueba("si el pedido cambia después de pagarle a alguien, solo queda la diferencia; si se cancela, nada nuevo se debe", async (env) => {
  await D.guardarCostos(env, COSTOS);
  const p = pedido("P1", [caja]); await P.guardarPedido(env, p);
  await D.pagarPersona(env, { persona: "espuelas", valor: 30000 });
  Object.assign(p, { lineas: [{ ...caja, cantidad: 30 }], desglose: null }); await P.guardarPedido(env, p);
  assert.equal(persona(await D.reporte(env, lunes, hoy), "espuelas").debe, 15000);
  assert.equal(persona(await D.reporte(env, lunes, hoy), "forrado").debe, 6000);
  p.etapa = "cancelado"; await P.guardarPedido(env, p);
  const r = await D.reporte(env, lunes, hoy); assert.equal(r.total.pedidos, 0); assert.equal(persona(r, "forrado").debe, 0);
});

await prueba("marcar «proveedores pagados», costo escrito a mano y pedidos de antes de llevar cuentas", async (env) => {
  await D.guardarCostos(env, COSTOS);
  const p = pedido("P1", [caja], { proveedoresPagados: true }); await P.guardarPedido(env, p);
  assert.equal((await D.pendientes(env)).total, 0);
  p.proveedoresPagados = false; await P.guardarPedido(env, p); assert.equal((await D.pendientes(env)).total, 41000);
  const m = pedido("P2", [caja], { costo: 99000 }); await P.guardarPedido(env, m); assert.equal(m.costo, 99000); assert.equal(m.desglose.length, 6);
  const viejo = pedido("P3", [caja], { pagadoEn: "2026-01-05T15:00:00Z" }); await P.guardarPedido(env, viejo);
  assert.equal((await D.pendientes(env)).total, 82000, "lo viejo no aparece como deuda nueva");
  assert.equal((await D.reporte(env, "2026-01-01", "2026-01-31")).total.pedidos, 1);
});

await prueba("compras fiadas suman a la deuda; no se quita una persona con cuentas; se borran compras", async (env) => {
  await D.guardarCostos(env, COSTOS);
  assert.equal((await D.registrarCompra(env, { descripcion: "Cajas", valor: 20000, pagada: false })).ok, false);
  const c = await D.registrarCompra(env, { descripcion: "Cajas", valor: 20000, pagada: false, persona: "empaques" });
  assert.equal(persona(await D.reporte(env, lunes, hoy), "empaques").debe, 20000);
  assert.match((await D.guardarCostos(env, { ...COSTOS, personas: COSTOS.personas.slice(0, 3) })).error, /no se puede quitar/);
  const g = await D.pagarPersona(env, { persona: "empaques", valor: 20000 });
  assert.equal((await D.borrarCompra(env, c.id)).ok, false); await D.deshacerPago(env, g.id);
  assert.equal((await D.borrarCompra(env, c.id)).ok, true); assert.equal((await D.pendientes(env)).total, 0);
  assert.equal(D.lunesDe("2027-01-03"), "2026-12-28"); assert.equal(D.diaDe("2026-12-31T03:00:00Z"), "2026-12-30", "a las 10 p. m. en Colombia sigue siendo el mismo día");
});

console.log(`\n${n} pruebas pasaron`);
