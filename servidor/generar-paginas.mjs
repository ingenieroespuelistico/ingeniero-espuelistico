// Genera, a partir de los mismos datos de la tienda (sitio/js/...):
//   • sitio/productos/<producto>.html   una página por producto, para Google (SEO)
//   • sitio/js/fotos-lista.js           lista de fotos (la página ya no "adivina" fotos que no existen)
//   • sitio/sitemap.xml, robots.txt, llms.txt
//   • datos estructurados (JSON-LD), enlace canónico y enlaces a productos dentro de sitio/index.html
// Se ejecuta solo en cada publicación (ver "build" en wrangler.jsonc). No edites los archivos generados.
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync, statSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Tienda } from "./catalogo.generado.js";
import { crearPaginas } from "./paginas.mjs";

const raiz = join(dirname(fileURLToPath(import.meta.url)), "..");
const sitio = join(raiz, "sitio");
const N = Tienda.NEGOCIO;
const hoy = new Date().toISOString().slice(0, 10);
import { execSync } from "node:child_process";
// Fecha del último cambio real de cada página (según GitHub); si no se puede saber, la de hoy
function fechaDe(...rutas) {
  try {
    const f = execSync(`git log -1 --format=%cs -- ${rutas.map((r) => JSON.stringify(r)).join(" ")}`, { cwd: raiz, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    return f || hoy;
  } catch { return hoy; }
}

/* ---------- 1. Fotos ---------- */
const FOTOS = {};
const dirFotos = join(sitio, "fotos");
for (const carpeta of readdirSync(dirFotos)) {
  const d = join(dirFotos, carpeta);
  if (!statSync(d).isDirectory()) continue;
  // En la carpeta del taller también se aceptan videos (.mp4, con su portada N-portada.jpg); en los productos solo fotos
  const tipos = carpeta === "taller" ? /^\d+\.(jpe?g|png|webp|mp4)$/i : /^\d+\.(jpe?g|png|webp)$/i;
  const archivos = readdirSync(d).filter((f) => tipos.test(f)).sort((a, b) => parseInt(a) - parseInt(b));
  // Solo números seguidos (1, 2, 3...), como funcionaba antes
  const lista = [];
  for (let n = 1; ; n++) { const f = archivos.find((x) => parseInt(x) === n); if (!f) break; lista.push(`fotos/${carpeta}/${f}`); }
  if (lista.length) FOTOS[carpeta] = lista;
}
writeFileSync(join(sitio, "js", "fotos-lista.js"),
  `// ARCHIVO GENERADO al publicar: lista de fotos que hay en la carpeta fotos/. No lo edites.\nwindow.FOTOS = ${JSON.stringify(FOTOS, null, 1)};\n`);
// La misma lista para el servidor (catálogo en vivo de Talía: fotos de referencia de cada producto)
writeFileSync(join(raiz, "servidor", "fotos.generado.js"),
  `// ARCHIVO GENERADO por servidor/generar-paginas.mjs: fotos de cada producto. No lo edites.\nexport const FOTOS = ${JSON.stringify(FOTOS, null, 1)};\n`);

const { esc, ld, pesos, slug, urlProducto, absoluta, precioDetal, textoMayor, unidadDe, enlacesProductos, paginaProducto, guias, paginaGuia, catalogoMeta } = crearPaginas(Tienda, FOTOS);

/* ---------- 2. Página de cada producto (el contenido está en paginas.mjs) ---------- */
const directorio = join(sitio, "productos");
if (existsSync(directorio)) rmSync(directorio, { recursive: true });
mkdirSync(directorio);
const productos = Tienda.PRODUCTOS.filter((p) => !p.sinPrecio);
for (const p of productos) writeFileSync(join(directorio, `${p.slug || slug(p.nombre)}.html`), paginaProducto(p));

/* ---------- 3. Guías y páginas de compra ---------- */
const PAGINAS_SEO = guias();
const dirGuias = join(sitio, "guias");
if (existsSync(dirGuias)) rmSync(dirGuias, { recursive: true });
mkdirSync(dirGuias);
const fechaSEO = fechaDe("servidor/contenido-seo.mjs", "sitio/js/precios.js");
for (const g of PAGINAS_SEO) {
  const destino = join(sitio, g.ruta.slice(1) + ".html");
  mkdirSync(dirname(destino), { recursive: true });
  writeFileSync(destino, paginaGuia(g, fechaSEO));
}

/* ---------- 5. index.html: datos estructurados, canónico y enlaces ---------- */
const DIAS = { "Lun a vie": ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"], "Sáb": ["Saturday"] };
const tienda = {
  "@context": "https://schema.org", "@type": "Store", "@id": absoluta("/#tienda"),
  name: "Ingeniero Espuelístico", url: absoluta("/"),
  description: "Fábrica de espuelas para gallos (acrílicas, negras reforzadas y enterizas), patapiojas sintéticas y metálicas, cera y esparadrapo. Venta al detal y por mayor desde Ibagué, Colombia, con envíos nacionales y exportación.",
  telephone: N.telefonoVisible.replace(/\s/g, ""), email: N.correo,
  image: (FOTOS.acrilica || []).map((f) => absoluta("/" + f)).slice(0, 1).concat(absoluta("/icono-512.png")),
  logo: absoluta("/icono-512.png"),
  address: { "@type": "PostalAddress", streetAddress: N.direccion.calle, addressLocality: N.direccion.ciudad, addressRegion: N.direccion.departamento, addressCountry: N.direccion.pais },
  openingHoursSpecification: [
    { "@type": "OpeningHoursSpecification", dayOfWeek: DIAS["Lun a vie"], opens: "08:00", closes: "19:00" },
    { "@type": "OpeningHoursSpecification", dayOfWeek: DIAS["Sáb"], opens: "08:00", closes: "14:00" },
  ],
  areaServed: ["Colombia", "Ecuador", "Perú", "Panamá", "Costa Rica"].map((n) => ({ "@type": "Country", name: n })),
  sameAs: [N.tiktok, N.facebook].filter(Boolean),
  priceRange: "$",
  hasMerchantReturnPolicy: {
    "@type": "MerchantReturnPolicy", applicableCountry: "CO", returnPolicyCategory: "https://schema.org/MerchantReturnFiniteReturnWindow",
    merchantReturnDays: 5, returnMethod: "https://schema.org/ReturnByMail", returnFees: "https://schema.org/ReturnFeesCustomerResponsibility",
  },
  currenciesAccepted: "COP",
  paymentAccepted: "PSE, tarjeta de crédito, tarjeta débito, Efecty, contraentrega, PayPal, Western Union",
  // Sin catálogo de productos aquí: Google tomaba cada producto de la lista como una ficha incompleta (sin precio)
  // y marcaba "Fragmentos de productos: elementos no válidos". Cada producto tiene sus datos completos en su página.
};
const web = { "@context": "https://schema.org", "@type": "WebSite", name: "Ingeniero Espuelístico", alternateName: ["Ingeniero Espuelistico", "ingenieroespuelistico.com"], url: absoluta("/"), inLanguage: "es-CO" };
const faq = {
  "@context": "https://schema.org", "@type": "FAQPage",
  mainEntity: Tienda.PREGUNTAS.map((q) => ({ "@type": "Question", name: q.pregunta, acceptedAnswer: { "@type": "Answer", text: q.respuesta } })),
};
const rutaIndex = join(sitio, "index.html");
let index = readFileSync(rutaIndex, "utf8");
const reemplazar = (marca, contenido) => {
  const re = new RegExp(`(<!-- ${marca}:inicio -->)[\\s\\S]*?(<!-- ${marca}:fin -->)`);
  if (!re.test(index)) throw new Error(`Falta la marca ${marca} en index.html`);
  index = index.replace(re, (_, inicio, fin) => `${inicio}\n${contenido}\n${fin}`); // función: evita que "$2" de un precio se tome como patrón
};
reemplazar("seo", [
  `<link rel="canonical" href="${absoluta("/")}">`,
  `<meta property="og:type" content="website">`,
  `<meta property="og:title" content="Ingeniero Espuelístico · Espuelas para gallos de fábrica">`,
  `<meta property="og:description" content="Fábrica de espuelas para gallos en Ibagué, Colombia. Precios por mayor y detal, envíos a toda Colombia y exportación.">`,
  `<meta property="og:url" content="${absoluta("/")}">`,
  FOTOS.acrilica ? `<meta property="og:image" content="${absoluta("/" + FOTOS.acrilica[0])}">` : "",
  `<meta property="og:locale" content="es_CO">`,
  ld(tienda), ld(web), ld(faq),
].filter(Boolean).join("\n"));
reemplazar("enlaces-productos", `<ul class="pie__lista">${enlacesProductos()}</ul>`);
reemplazar("catalogo", productos.map((p) => {
  const f = (FOTOS[p.id] || [])[0], u = unidadDe(p), m = textoMayor(p);
  return `<article class="producto flotante" data-producto="${p.id}">
  <div class="producto__foto">${f ? `<img src="${f}" alt="${esc(p.nombre)}" loading="lazy" decoding="async" width="600" height="600">` : ""}</div>
  <div class="producto__info"><h3>${esc(p.nombre)}</h3><p class="producto__detalle">${esc(p.detalle)}</p>
  <p class="producto__precio"><strong>${pesos(precioDetal(p))}</strong>${u ? " " + u : ""}${m ? `<small class="producto__mayor">${esc(m.charAt(0).toUpperCase() + m.slice(1))}</small>` : ""}</p>
  <a class="producto__enlace" href="${urlProducto(p)}">Ficha completa del producto</a></div>
</article>`;
}).join("\n"));
writeFileSync(rutaIndex, index);

/* ---------- 5b. Canónico de las páginas legales (siguen la dirección de NEGOCIO.sitio) ---------- */
for (const n of ["privacidad", "terminos", "devoluciones", "pqr"]) {
  const r = join(sitio, `${n}.html`);
  writeFileSync(r, readFileSync(r, "utf8").replace(/<link rel="canonical" href="[^"]*">/, `<link rel="canonical" href="${absoluta("/" + n)}">`));
}

/* ---------- 6. sitemap.xml, robots.txt, llms.txt ---------- */
const paginas = ["/", ...productos.map(urlProducto), ...PAGINAS_SEO.map((g) => g.ruta), "/devoluciones", "/terminos", "/privacidad"];
const fechaPagina = { "/": fechaDe("sitio/index.html", "sitio/js/precios.js"), "/devoluciones": fechaDe("sitio/devoluciones.html"), "/terminos": fechaDe("sitio/terminos.html"), "/privacidad": fechaDe("sitio/privacidad.html") };
for (const p of productos) fechaPagina[urlProducto(p)] = fechaDe("sitio/js/precios.js", "sitio/js/productos", `sitio/fotos/${p.id}`);
for (const g of PAGINAS_SEO) fechaPagina[g.ruta] = fechaSEO;
writeFileSync(join(sitio, "sitemap.xml"), `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${paginas.map((r) => `  <url><loc>${absoluta(r)}</loc><lastmod>${fechaPagina[r] || hoy}</lastmod></url>`).join("\n")}
</urlset>
`);
writeFileSync(join(sitio, "robots.txt"), `User-agent: *
Allow: /
Disallow: /api/
Disallow: /gracias
Disallow: /admin/

Sitemap: ${absoluta("/sitemap.xml")}
`);
writeFileSync(join(sitio, "llms.txt"), `# Ingeniero Espuelístico

> Fábrica de espuelas para gallos y accesorios en Ibagué, Tolima, Colombia. Más de 25 años de tradición familiar. Venta al detal y por mayor, envíos a toda Colombia y exportación a Ecuador, Perú, Panamá, Costa Rica y Venezuela. No se envía a Estados Unidos, sus territorios ni Canadá.

- Tienda: ${absoluta("/")}
- WhatsApp: ${N.telefonoVisible}
- Horario: ${N.horario}
- Pagos: Mercado Pago (PSE, tarjeta, Efecty${Tienda.CUOTAS_SIN_INTERES > 1 ? `, hasta ${Tienda.CUOTAS_SIN_INTERES} cuotas sin interés con tarjeta de crédito` : ""}), contraentrega${(Tienda.SISTECREDITO || {}).activo ? " y compra a cuotas con Sistecrédito" : ""} en Colombia; PayPal o Western Union desde el exterior.

## Productos
${productos.map((p) => { const u = unidadDe(p); const m = textoMayor(p); return `- [${p.nombre}](${absoluta(urlProducto(p))}): ${p.detalle.replace(/\.$/, "")}. ${pesos(precioDetal(p))}${u ? " " + u : ""} al detal${m ? `; ${m}` : ""}.`; }).join("\n")}

## Precios de espuelas por cantidad (precio por par en bolsa; se suman todas las referencias del pedido)
${Tienda.NIVELES.map((n, i) => `- ${n.nombre}: desde ${n.desde} pares`).join("\n")}
- En caja: ${pesos(Tienda.AJUSTE_EMPAQUE.caja)} más por par. A granel: ${pesos(Math.abs(Tienda.AJUSTE_EMPAQUE.granel))} menos por par.

## Envíos
- Colombia: con Interrapidísimo; el valor se calcula en la tienda según municipio y peso. Contraentrega desde ${pesos(Tienda.CONTRAENTREGA_MINIMO)} (el envío se paga por adelantado).
- Despacho el mismo día si se paga antes de las 4:00 p.m. (sábados antes de las 10:00 a.m.).

## Guías
${PAGINAS_SEO.map((g) => `- [${g.h1}](${absoluta(g.ruta)}): ${g.descripcion}`).join("\n")}

## Medidas
- Una línea es un milímetro, medido desde la base del casquillo hasta la punta de la espiga.
${Object.entries(Tienda.PULGADAS).map(([l, pul]) => `- ${l} líneas = ${l} mm ≈ ${pul}" (pulgadas)`).join("\n")}

## Políticas
- [Cambios, devoluciones y garantía](${absoluta("/devoluciones")}): retracto de 5 días hábiles desde la entrega; garantía por defectos de fabricación.
- [Términos y condiciones](${absoluta("/terminos")})
- [Privacidad](${absoluta("/privacidad")})
- [Peticiones, quejas y reclamos](${absoluta("/pqr")})
`);
console.log(`Páginas generadas: ${productos.length} productos, ${Object.keys(FOTOS).length} carpetas con fotos, sitemap con ${paginas.length} direcciones.`);

/* ---------- 7. Catálogo para Meta (ver paginas.mjs) ---------- */
{
  const meta = catalogoMeta(productos);
  writeFileSync(join(sitio, "catalogo-meta.csv"), meta.csv);
  console.log(`Catálogo de Meta: ${meta.filas} artículos en sitio/catalogo-meta.csv`);
}
