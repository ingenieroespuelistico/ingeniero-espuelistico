// Páginas de productos y guías "en vivo". Al publicar quedan escritas en archivos (generar-paginas.mjs); si Alexander
// cambió un producto o sus fotos desde la app, el servidor las arma con los datos de hoy, para que Google, Meta y
// quien abra el enlace no vean un precio o una foto vieja. Si no hay cambios (o algo falla), se entrega el archivo.
import { Tienda } from "./catalogo.generado.js";
import { FOTOS } from "./fotos.generado.js";
import { crearPaginas } from "./paginas.mjs";
import { cambiosTienda } from "./catalogo-vivo.js";

const respuesta = (cuerpo, tipo) => new Response(cuerpo, { headers: { "Content-Type": `${tipo}; charset=utf-8`, "Cache-Control": "public, max-age=60", "X-Content-Type-Options": "nosniff" } });
export async function paginaViva(env, ruta) {
  if (!/^\/(productos\/|guias\/|catalogo$|catalogo-meta\.csv$|espuelas-por-mayor$|accesorios-para-gallos$)/.test(ruta)) return null;
  try {
    const cambios = await cambiosTienda(env);
    if (!cambios) return null;
    const productos = Tienda.PRODUCTOS.filter((p) => !p.dinamico && !p.sinPrecio);
    const fotos = { ...FOTOS };
    for (const [id, lista] of cambios.fotos) fotos[id] = lista.map((u) => u.replace(/^\//, ""));
    const P = crearPaginas({ ...Tienda, PRODUCTOS: productos }, fotos);
    if (ruta === "/catalogo-meta.csv") return respuesta(P.catalogoMeta(productos).csv, "text/csv");
    const p = productos.find((x) => P.urlProducto(x) === ruta);
    if (p) return respuesta(P.paginaProducto(p), "text/html");
    const g = P.guias().find((x) => x.ruta === ruta);
    return g ? respuesta(P.paginaGuia(g, new Date(cambios.fecha).toISOString().slice(0, 10)), "text/html") : null;
  } catch (e) { console.error("página en vivo", ruta, e && e.message); return null; }
}
