// =====================================================================================
//  PRECIOS DE LA TIENDA — este es el ÚNICO archivo que tienes que editar para cambiar precios.
//
//  • Todos los valores están en PESOS COLOMBIANOS (COP), sin puntos ni signo $: 4000, no $4.000.
//  • Los dólares, colones, soles, etc. NO se escriben aquí: la página los calcula sola
//    con la tasa de cambio del día (ver TASAS_RESPALDO al final).
//  • Para decimales usa punto: 1333.33
//  • Después de guardar, recarga la página (Ctrl + F5) y revisa el catálogo y la tabla de precios.
//  • OJO: los precios que se cambien desde la app de pedidos (Más → Stock → producto → Editar) mandan sobre
//    los de este archivo, hasta que en la app se toque «Volver a los datos originales».
//  • Si algo se ve en blanco o dice "Sin precio", revisa que no se haya borrado una coma o una llave.
// =====================================================================================

const PRECIOS = {

  /* ---------- ESPUELAS: precio por par EN BOLSA según el total de pares del pedido ---------- */
  //                 1 a 119 pares   120 a 499          500 a 1.199          1.200 o más
  "acrilica":        { minorista: 4000, mayorista: 3700, distribuidor: 3350, gran_distribuidor: 3100 }, // Espuela acrílica amarilla
  "negra-casquillo": { minorista: 4000, mayorista: 3700, distribuidor: 3350, gran_distribuidor: 3100 }, // Espuela negra reforzada
  "blanca-enteriza": { minorista: 3800, mayorista: 3600, distribuidor: 3300, gran_distribuidor: 3000 }, // Espuela blanca enteriza
  "negra-enteriza":  { minorista: 3800, mayorista: 3600, distribuidor: 3300, gran_distribuidor: 3000 }, // Espuela negra enteriza

  /* ---------- PATAPIOJA SINTÉTICA: precio por PAR desde cierta cantidad de pares ---------- */
  "patapioja": [                     // pedido mínimo: 1 docena (ver MINIMO_PARES en datos.js)
    { desde: 12,  precio: 1500 },     // docena a 18.000
    { desde: 72,  precio: 1333.33 },  // desde 6 docenas, la docena a 16.000
    { desde: 100, precio: 1300 },
  ],

  /* ---------- PRODUCTOS POR UNIDAD O POR DOCENA ---------- */
  "cera": {                           // Cera amarilla en barra (precio por barra y por docena de barras)
    delgada: { unidad: 6500, docena: 50000 },
    gruesa:  { unidad: 8000, docena: 60000 },
  },
  "metalica": {                       // Patapioja metálica (precio por par y por docena de pares)
    estandar: { unidad: 4500, docena: 35000 },
    torneo:   { unidad: 4500, docena: 35000 },   // se muestra como "Pequeña" (el nombre interno sigue siendo torneo)
    realce:   { unidad: 6000, docena: 45000 },
  },

  /* ---------- PRODUCTOS CON UN PRECIO POR OPCIÓN ---------- */
  "esparadrapo": {                    // rollos de 10 yardas
    "1": 16000,                       // 1 pulgada
    "2": 28000,                       // 2 pulgadas
    "3": 35000,                       // 3 pulgadas
    "4": 44000,                       // 4 pulgadas
    "tubo": 95000,                    // tubo surtido de 12 pulgadas
  },
};

/* ---------- AJUSTES DE EMPAQUE para espuelas (se suman o restan al precio en bolsa) ---------- */
const AJUSTE_EMPAQUE = { bolsa: 0, caja: 300, granel: -200 };

/* ---------- CONTRAENTREGA: compra mínima en pesos para habilitarla ---------- */
const CONTRAENTREGA_MINIMO = 45000;

/* ---------- CUOTAS SIN INTERÉS (tarjeta de crédito, en Mercado Pago) ----------
   Debe coincidir con lo que tengas activado en tu cuenta de Mercado Pago (Cuotas sin interés).
   La página lo anuncia en el carrito, en las fichas y en las preguntas frecuentes. 0 = no se anuncia. */
const CUOTAS_SIN_INTERES = 3;

/* ---------- ENVÍO INTERNACIONAL (esta parte sí va en DÓLARES) ---------- */
// ENVÍO PROPIO (Panamá, Costa Rica y Venezuela): base hasta el primer kilo + valor por cada medio kilo (1 libra) adicional.
// Es un ESTIMADO MÁXIMO: por experiencia es el valor más seguro puerta a puerta. Si el flete real sale menor,
// la diferencia se le devuelve al cliente o se le abona para llevar más producto.
// paisesConTarifa: países donde se ofrece el envío propio (códigos de 2 letras).
// DHL: a todos los demás países (y como segunda opción en Panamá, Costa Rica y Venezuela) se cotiza en vivo con Envia
// el servicio de DHL más barato. El cliente paga por PayPal en la misma página.
//   recargoUSD: dólares que se suman a la tarifa de DHL (por ejemplo, la caja o la comisión). 0 = nada
//   redondearA: la tarifa se redondea hacia arriba a este múltiplo de dólares (1 → 37,20 queda en 38)
//   impuestos: quién paga los impuestos y trámites de aduana del país de destino. "recipient" = quien recibe
const ENVIO_INTERNACIONAL_USD = {
  base: 25, porMedioKiloExtra: 6, paisesConTarifa: ["PA", "CR", "VE"],
  dhl: { activo: true, transportadora: "dhl", recargoUSD: 0, redondearA: 1, impuestos: "recipient" },
};

/* ---------- PAYPAL (pagos desde otros países, se cobra en DÓLARES) ---------- */
// activo: true cuando ya estén guardadas las claves de PayPal en Cloudflare (PAYPAL_CLIENT_ID y PAYPAL_SECRET).
// Los precios en pesos se pasan a dólares con la tasa del día.
// recargoPorcentaje: porcentaje que se suma al precio en dólares para cubrir la comisión de PayPal y el cambio
// de moneda (por ejemplo 5). 0 = no se suma nada.
const PAYPAL = { activo: true, recargoPorcentaje: 0 };

/* ---------- SISTECRÉDITO (compra a cuotas en Colombia) ----------
   activo: true para mostrar "Sistecrédito" como forma de pago a todos los clientes. Hazlo solo cuando ya
   estén las claves en Cloudflare (STC_SUSCRIPCION, STC_TIENDA, STC_VENDEDOR) y STC_AMBIENTE = Production.
   Mientras esté en false, puedes probarlo tú abriendo la página con ?probar-sistecredito al final de la dirección.
   minimo: compra mínima en pesos (productos + envío) para ofrecerlo. 0 = la decide Sistecrédito. */
const SISTECREDITO = { activo: true, minimo: 0 };

/* ---------- ENVÍO EN COLOMBIA (cotización automática con Envia) ---------- */
// Siempre se cotiza con UNA transportadora (la del convenio de pago en casa). Si el cliente elige contraentrega,
// la cotización incluye el costo del recaudo, así que el envío sale más caro.
// Servicios de Interrapidísimo en Envia: "ground_small" = Mensajería a domicilio, "mensajeria_do" = Domicilio - Oficina.
const ENVIO_NACIONAL = {
  transportadora: "interRapidisimo",
  servicio: "ground_small",
  redondearA: 1000,      // el flete se redondea hacia arriba a este múltiplo (1000 → $12.340 queda en $13.000)
  recargo: 0,            // pesos que se suman a cada envío (por ejemplo, costo de la caja). 0 = nada
  // Caja que se usa según el peso del pedido (gramos). Medidas en centímetros.
  cajas: [
    { hastaGramos: 1000, largo: 20, ancho: 15, alto: 10 },
    { hastaGramos: 5000, largo: 30, ancho: 25, alto: 20 },
    { hastaGramos: 1000000, largo: 40, ancho: 30, alto: 30 },
  ],
};

/* ---------- PRODUCTOS Y COMBOS QUE SOLO SE VENDEN POR WHATSAPP ----------
   Talía (la asistente de WhatsApp) los cotiza con estos precios exactos. No aparecen en la tienda en línea.
   - productos: precios por cantidad. Si el cliente pide más información, Talía le pasa el chat a Alexander.
   - combos: precio fijo, lo que incluye, condiciones y envío. "hasta" = último día de la oferta (AAAA-MM-DD) o "" si no tiene fecha.
   Para quitar algo, bórralo de la lista. */
const VENTA_WHATSAPP = {
  productos: [
    {
      nombre: "Placas inteligentes NFC",
      detalle: "Placas con chip NFC; la app es totalmente gratis",
      precios: [{ cantidad: 50, precio: 210000 }, { cantidad: 100, precio: 399000 }],
      pago: "Contraentrega: el cliente solo paga el envío por adelantado y las placas al recibir",
    },
  ],
  combos: [
    {
      nombre: "Combo navideño",
      precio: 360000,
      incluye: ["80 pares de espuelas en caja", "1 cera delgada", "2 docenas de patapioja sintética: 1 negra y 1 amarilla"],
      condiciones: "El cliente escoge la referencia de espuela que quiera (cualquiera del catálogo), solo en medida 40 líneas",
      envio: "Gratis si paga por adelantado; si es contraentrega, el envío lo paga el cliente",
      hasta: "2026-12-31",
    },
  ],
};

/* ---------- TASAS DE CAMBIO DE RESPALDO ---------- */
// La página consulta la tasa del día automáticamente. Estas solo se usan si esa consulta falla
// (sin internet, o el servicio caído). Unidades de cada moneda por 1 dólar. No hace falta tocarlas
// seguido; si quieres, actualízalas una vez al mes.
const TASAS_RESPALDO = {
  fecha: "20 de octubre de 2026",
  porDolar: { COP: 3156.32, USD: 1, CRC: 450.82, PEN: 3.437, CAD: 1.41 },
};

// ----- No edites de aquí para abajo: pasa los precios a cada producto del catálogo -----
(() => {
  for (const p of window.CATALOGO || []) {
    if (p.dinamico || p.editado) continue; // creados o cambiados desde la app de pedidos: ya traen sus precios
    const v = PRECIOS[p.id];
    if (v === undefined) { p.sinPrecio = true; console.warn(`precios.js: falta el precio de "${p.id}"`); continue; }
    if (p.tipo === "espuela") p.precios = v;
    else if (p.tipo === "patapioja") p.tramos = v;
    else (p.variantes || []).forEach((x) => {
      const pr = v[x.id];
      if (pr === undefined) { console.warn(`precios.js: falta el precio de "${p.id}" → "${x.id}"`); return; }
      if (typeof pr === "object") Object.assign(x, pr); else x.precio = pr;
    });
  }
})();
