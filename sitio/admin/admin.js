// App de pedidos de Ingeniero Espuelístico (para el celular del dueño).
// Los datos vienen de /api/admin/* (protegido con la clave ADMIN_CLAVE). Nada de esto se ve en la tienda.
(() => {
  "use strict";
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (t) => String(t ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const pesos = (n) => { const v = Math.round(Number(n) || 0); return (v < 0 ? "−$" : "$") + Math.abs(v).toLocaleString("es-CO"); };
  const valor = (p) => (p.m === "USD" ? `USD ${Number(p.t || 0).toFixed(2)}` : pesos(p.v || p.t));
  const dineroP = (p, n) => (p.moneda === "USD" ? `USD ${Number(n || 0).toFixed(2)}` : pesos(n));
  const zona = { timeZone: "America/Bogota" };
  const fecha = (iso, op = { day: "numeric", month: "short" }) => { try { return new Intl.DateTimeFormat("es-CO", { ...zona, ...op }).format(new Date(iso)); } catch (e) { return ""; } };
  const fechaHora = (iso) => fecha(iso, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  const mesDe = (iso) => fecha(iso, { year: "numeric", month: "2-digit" });
  const corto = (id) => String(id || "").slice(-6);
  const soloDigitos = (t) => String(t || "").replace(/\D/g, "");
  const PAGADOS = ["por_despachar", "despachado", "entregado"];

  let ETAPAS = {};
  let pedidos = [];
  let pqrAbiertas = 0;
  let clientes = null;
  let bandeja = [];        // pendientes: chats que pasó la asistente, avisos, llamadas
  let asistente = "Talía";
  let deuda = null;        // lo que se les debe hoy a proveedores (null: todavía no hay costos guardados)

  /* ---------- Servidor ---------- */
  async function api(ruta, opciones = {}) {
    const r = await fetch(`/api/admin/${ruta}`, { credentials: "same-origin", cache: "no-store", ...opciones });
    const d = await r.json().catch(() => ({ ok: false, error: "Respuesta inválida del servidor" }));
    if (r.status === 401 && ruta !== "entrar") { mostrarEntrada(); throw new Error(d.error || "Entra de nuevo"); }
    if (!r.ok || !d.ok) throw new Error(d.error || `Error ${r.status}`);
    return d;
  }
  const enviar = (ruta, cuerpo) => api(ruta, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(cuerpo) });

  let temporizadorAviso = null;
  function aviso(texto, ms = 2600) {
    const a = $("#aviso"); a.textContent = texto; a.hidden = false;
    clearTimeout(temporizadorAviso); temporizadorAviso = setTimeout(() => { a.hidden = true; }, ms);
  }

  /* ---------- Entrada ---------- */
  function mostrarEntrada() { $("#app").hidden = true; $("#entrada").hidden = false; setTimeout(() => $("#clave").focus(), 50); }
  $("#form-entrar").addEventListener("submit", async (e) => {
    e.preventDefault();
    const boton = $("#form-entrar button"); boton.disabled = true; $("#error-entrar").textContent = "";
    try {
      await enviar("entrar", { clave: $("#clave").value });
      $("#clave").value = ""; $("#entrada").hidden = true;
      await iniciar();
    } catch (err) { $("#error-entrar").textContent = err.message; }
    boton.disabled = false;
  });

  async function cargar() {
    const d = await api("inicio");
    ETAPAS = d.etapas; pedidos = d.pedidos; pqrAbiertas = d.pqrAbiertas || 0; bandeja = d.bandeja || []; deuda = d.deuda ?? null; asistente = d.asistente || asistente;
  }
  async function iniciar() {
    try { await cargar(); } catch (e) { if ($("#entrada").hidden) aviso(e.message); return; }
    $("#app").hidden = false;
    pintar();
  }
  $("#recargar").addEventListener("click", async () => { try { await cargar(); clientes = null; pintar(); aviso("Actualizado"); } catch (e) { aviso(e.message); } });

  /* ---------- Rutas (#hoy, #pedidos, #pedido=ID, #clientes, #cliente=CEL, #nuevo) ---------- */
  function ruta() { const h = location.hash.slice(1); const [k, v] = h.split("="); return { k: k || "hoy", v: v ? decodeURIComponent(v) : "" }; }
  addEventListener("hashchange", () => { if (!$("#app").hidden) pintar(); });
  function pintar() {
    const { k, v } = ruta();
    const seccion = { pedido: "pedidos", nuevo: "pedidos", clientes: "mas", cliente: "mas", pqrs: "mas", pqr: "mas", stock: "mas", producto: "mas", nuevos: "mas", editar: "mas", dinero: "mas" }[k] || k;
    $("#vista").onclick = null; seleccion = null;
    pintarNumeros();
    $$(".menu a").forEach((a) => { if (a.dataset.seccion === seccion) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current"); });
    const vistas = { hoy: vistaHoy, chats: vistaChats, mas: vistaMas, pedidos: vistaPedidos, pedido: () => vistaPedido(v), clientes: vistaClientes, cliente: () => vistaCliente(v), nuevo: vistaNuevo, pqrs: vistaPQRs, pqr: () => vistaPQR(v), stock: vistaStock, producto: () => vistaProducto(v), nuevos: vistaNuevos, dinero: vistaDinero, editar: () => vistaEditar(v) };
    (vistas[k] || vistaHoy)();
    scrollTo(0, 0);
  }
  const titulo = (t) => { $("#titulo").textContent = t; document.title = `${t} · Pedidos`; };
  const vista = (html) => { $("#vista").innerHTML = html; };

  /* ---------- Piezas ---------- */
  const etiqueta = (e) => `<span class="etiqueta e-${esc(e)}">${esc(ETAPAS[e] || e)}</span>`;
  let seleccion = null; // códigos marcados mientras se eligen pedidos para eliminar
  function itemPedido(p) {
    const marcas = p.rv && p.e === "por_pagar" ? `<span class="etiqueta marca-falta">Revisar datos${p.fa ? ` · faltan ${p.fa}` : ""}</span>` : PAGADOS.includes(p.e) ? [
      p.g ? `<span class="etiqueta marca-ok">Guía</span>` : p.e !== "por_despachar" ? `<span class="etiqueta marca-falta">Sin guía</span>` : "",
      p.co != null ? `<span class="etiqueta marca-ok">Costo</span>` : `<span class="etiqueta marca-falta">Sin costo</span>`,
      p.pv ? `<span class="etiqueta marca-ok">Proveedores</span>` : `<span class="etiqueta marca-falta">Proveedores</span>`,
    ].join("") : "";
    const abre = seleccion ? `<label class="item item--elegir"><input type="checkbox" data-elegir="${esc(p.id)}" ${seleccion.has(p.id) ? "checked" : ""}>` : `<a class="item" href="#pedido=${encodeURIComponent(p.id)}">`;
    return `${abre}
      <span><span class="item__nombre">${esc(p.n || "Sin nombre")}</span><br><span class="item__dato">${esc(p.ci || "")}${p.ci ? " · " : ""}${fecha(p.f)} · ${esc(corto(p.id))}${p.ca && p.ca !== "web" ? " · " + esc(p.ca) : ""}</span></span>
      <span><span class="item__valor">${valor(p)}</span><br>${etiqueta(p.e)}</span>
      ${marcas ? `<span class="item__marcas">${marcas}</span>` : ""}
    ${seleccion ? "</label>" : "</a>"}`;
  }
  // Listas por páginas (nunca infinitas). Recuerda en qué página iba cada lista.
  const POR_PAGINA = 10, paginas = {};
  function paginar(caja, clave, lista, dibujar, vacio, alPintar) {
    const total = Math.max(1, Math.ceil(lista.length / POR_PAGINA));
    const n = paginas[clave] = Math.min(Math.max(1, paginas[clave] || 1), total);
    caja.innerHTML = !lista.length ? `<p class="vacio">${vacio}</p>` : `<div class="lista">${lista.slice((n - 1) * POR_PAGINA, n * POR_PAGINA).map(dibujar).join("")}</div>
      ${total > 1 ? `<div class="paginas"><button type="button" class="btn btn--borde btn--chico" data-pag="${n - 1}" ${n === 1 ? "disabled" : ""}>← Anterior</button><span>${n} de ${total}</span><button type="button" class="btn btn--borde btn--chico" data-pag="${n + 1}" ${n === total ? "disabled" : ""}>Siguiente →</button></div>` : ""}`;
    $$("[data-pag]", caja).forEach((b) => { b.onclick = () => { paginas[clave] = Number(b.dataset.pag); paginar(caja, clave, lista, dibujar, vacio, alPintar); scrollTo(0, 0); }; });
    if (alPintar) alPintar();
  }
  const pestanas = (lista, actual, nombre) => `<nav class="pestanas" aria-label="${nombre}">${lista.map(([href, t, num, id]) => `<a href="#${href}" ${id === actual ? 'aria-current="true"' : ""}>${t}${num ? ` <b>${num}</b>` : ""}</a>`).join("")}</nav>`;
  const listaPedidos = (lista, vacio) => (lista.length ? `<div class="lista">${lista.map(itemPedido).join("")}</div>` : `<p class="vacio">${vacio}</p>`);

  /* ---------- Hoy ---------- */
  function vistaHoy() {
    titulo("Hoy");
    const de = (origen, e) => pedidos.filter((p) => origenDe(p) === origen && enEstado(p, e)).length;
    const c = contarChats(), revisar = de("whatsapp", "por_revisar");
    const kpi = (href, n, texto, alerta) => `<a class="kpi ${alerta && n ? "kpi--alerta" : ""}" href="#${href}"><strong>${n}</strong><span>${texto}</span></a>`;
    const mes = mesDe(new Date().toISOString());
    const delMes = pedidos.filter((p) => PAGADOS.includes(p.e) && p.pa && mesDe(p.pa) === mes);
    const ventas = delMes.reduce((s, p) => s + (Number(p.v) || 0), 0);
    const conCosto = delMes.filter((p) => p.co != null);
    const ganancia = conCosto.reduce((s, p) => s + (Number(p.s) || 0) - (Number(p.co) || 0), 0);
    vista(`
      <section class="tarjeta notif" id="notificaciones" hidden></section>
      <h2 class="grupo">Para hacer hoy</h2>
      <div class="kpis">
        ${kpi("chats", c.responder.length, "Chats por responder", true)}
        ${kpi("chats=llamadas", c.llamadas.length, "Llamadas pendientes", true)}
        ${kpi("pedidos=web.por_despachar", de("web", "por_despachar"), "Por despachar, de la página", true)}
        ${kpi("pedidos=whatsapp.por_despachar", de("whatsapp", "por_despachar"), "Por despachar, de WhatsApp", true)}
        ${revisar ? kpi("pedidos=whatsapp.por_revisar", revisar, "Pedidos de WhatsApp por revisar", true) : ""}
        ${["web", "whatsapp"].map((o) => (de(o, "cuentas") ? kpi(`pedidos=${o}.cuentas`, de(o, "cuentas"), `Con costo o proveedores pendientes, de ${o === "web" ? "la página" : "WhatsApp"}`) : "")).join("")}
        ${deuda ? kpi("dinero=pagar", pesos(deuda), "Por pagarles a proveedores", false) : ""}
        ${pqrAbiertas ? kpi("pqrs", pqrAbiertas, "Quejas y reclamos por responder (máximo 15 días hábiles)", true) : ""}
      </div>
      <section class="tarjeta">
        <h2>${esc(fecha(new Date().toISOString(), { month: "long", year: "numeric" }))}</h2>
        <div class="mes">
          <div><b>${delMes.length}</b><small>pedidos pagados</small></div>
          <div><b>${pesos(ventas)}</b><small>vendido</small></div>
          <div><b>${conCosto.length ? pesos(ganancia) : "—"}</b><small>ganancia${conCosto.length < delMes.length ? ` (${conCosto.length} de ${delMes.length} con costo)` : ""}</small></div>
        </div>
        <a class="btn btn--borde btn--ancho" href="#dinero">Ver ventas, pagos y compras</a>
      </section>
      <section class="tarjeta"><h2>Conexiones</h2><div id="conexiones"><button class="btn btn--borde btn--ancho" id="revisar-conexiones">Revisar conexiones (pagos, envíos, calendario…)</button></div>
        <details><summary>Telegram dejó de avisar</summary><p class="item__dato">1) Abra en Telegram el chat con su bot de avisos y escríbale <b>/start</b>. 2) Vuelva aquí y toque el botón. Los avisos quedan llegando a ese chat, aunque se publiquen cambios.</p>
        <button class="btn btn--azul btn--ancho" id="conectar-telegram">Conectar Telegram</button></details></section>
    `);
    $("#revisar-conexiones").onclick = revisarConexiones;
    $("#conectar-telegram").onclick = async (e) => {
      e.target.disabled = true;
      try { const r = await enviar("conectar-telegram", {}); aviso(`Telegram conectado: ${r.chat}. Le llegó un mensaje de prueba.`, 5000); }
      catch (err) { aviso(err.message, 7000); }
      e.target.disabled = false;
    };
    pintarNotificaciones();
  }

  /* ---------- Versión nueva: la app instalada se recarga sola ---------- */
  // En el celular, la app instalada puede quedarse días abierta en segundo plano con la versión vieja.
  // Al volver a ella, si hay una versión nueva publicada, se recarga sola.
  const VERSION_APP = (document.querySelector('script[src*="admin.js"]') || {}).src || "";
  async function hayVersionNueva() {
    try {
      const html = await (await fetch("/admin/", { cache: "no-store" })).text();
      const m = html.match(/admin\.js\?v=\d+/);
      return Boolean(m && !VERSION_APP.includes(m[0]));
    } catch (e) { return false; }
  }
  let ultimaRevision = Date.now();
  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState !== "visible" || Date.now() - ultimaRevision < 60000) return;
    ultimaRevision = Date.now();
    if (await hayVersionNueva()) location.reload();
  });

  /* ---------- Notificaciones en este celular (Web Push) ---------- */
  const deB64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
  const esIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
  const instalada = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  const pushPosible = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const nombreDispositivo = () => (/iPhone/.test(navigator.userAgent) ? "iPhone" : /iPad/.test(navigator.userAgent) ? "iPad" : /Android/.test(navigator.userAgent) ? "celular Android" : /Windows|Macintosh|Linux/.test(navigator.userAgent) ? "computador" : "dispositivo");
  const registroSW = pushPosible ? navigator.serviceWorker.register("/admin/sw.js", { scope: "/admin/" }).catch(() => null) : Promise.resolve(null);
  if (pushPosible) navigator.serviceWorker.addEventListener("message", async (e) => {
    // Al tocar una notificación con la app abierta: se actualiza y va al aviso
    if (!e.data || e.data.tipo !== "abrir") return;
    try { await cargar(); } catch (x) {}
    const destino = new URL(e.data.url, location.origin);
    if (location.hash !== destino.hash) location.hash = destino.hash; else pintar();
  });

  async function suscripcionActual() {
    const reg = await registroSW;
    return reg ? reg.pushManager.getSubscription() : null;
  }
  async function pintarNotificaciones() {
    const caja = $("#notificaciones");
    if (!caja) return;
    const mostrar = (html) => { caja.innerHTML = html; caja.hidden = false; };
    if (!pushPosible) {
      if (esIOS && !instalada) return mostrar(`<p>🔔 <b>Para recibir notificaciones en iPhone</b>, abre esta app desde la pantalla de inicio: en Safari toca <b>Compartir</b> → <b>Agregar a inicio</b>, ábrela desde ese ícono y vuelve aquí.</p>`);
      return mostrar(`<p>🔔 Este navegador no permite notificaciones. En Android usa Chrome; en iPhone, agrega la app a la pantalla de inicio.</p>`);
    }
    if (Notification.permission === "denied") return mostrar(`<p>🔕 <b>Bloqueaste las notificaciones</b> para esta app. Actívalas en los ajustes del navegador (permisos del sitio ingenieroespuelistico.com → Notificaciones) y recarga.</p>`);
    let sub = null, activa = false;
    try {
      sub = await suscripcionActual();
      if (sub) activa = (await api(`push?endpoint=${encodeURIComponent(sub.endpoint)}`)).esteActivo;
    } catch (e) { /* sin conexión: se muestra el botón */ }
    if (activa && Notification.permission === "granted") {
      mostrar(`<div class="notif__fila"><span>🔔 <b>Notificaciones activas</b> en este ${esc(nombreDispositivo())}</span>
        <button class="btn btn--borde" id="notif-probar">Enviar prueba</button><button class="btn btn--borde" id="notif-quitar">Desactivar</button></div>`);
      $("#notif-probar").onclick = probarNotificacion;
      $("#notif-quitar").onclick = desactivarNotificaciones;
    } else {
      mostrar(`<p>🔔 <b>Activa las notificaciones</b> para enterarte al instante cuando ${esc(asistente)} te pase un chat, entre un pago, una llamada o un carrito sin pagar.</p>
        <button class="btn btn--azul btn--ancho" id="notif-activar">Activar notificaciones en este ${esc(nombreDispositivo())}</button>`);
      $("#notif-activar").onclick = activarNotificaciones;
    }
  }
  async function activarNotificaciones() {
    const boton = $("#notif-activar"); if (boton) boton.disabled = true;
    try {
      const permiso = await Notification.requestPermission();
      if (permiso !== "granted") { aviso("No diste permiso para las notificaciones"); return pintarNotificaciones(); }
      const reg = await registroSW;
      if (!reg) throw new Error("No se pudo preparar el celular para notificaciones");
      await navigator.serviceWorker.ready;
      const { publica } = await api("push");
      let sub = await reg.pushManager.getSubscription();
      // Si la suscripción vieja es de otra clave, se cambia
      if (sub && sub.options && sub.options.applicationServerKey && btoa(String.fromCharCode(...new Uint8Array(sub.options.applicationServerKey))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") !== publica) { await sub.unsubscribe(); sub = null; }
      if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: deB64u(publica) });
      await enviar("push", { accion: "suscribir", sub: sub.toJSON(), dispositivo: nombreDispositivo() });
      await enviar("push", { accion: "probar" }).catch(() => {});
      aviso("Notificaciones activas: te llegó una de prueba");
    } catch (e) { aviso(e.message || "No se pudieron activar"); }
    pintarNotificaciones();
  }
  async function probarNotificacion() {
    try { await enviar("push", { accion: "probar" }); aviso("Enviada: debe aparecer en unos segundos"); } catch (e) { aviso(e.message); }
  }
  async function desactivarNotificaciones() {
    try {
      const sub = await suscripcionActual();
      if (sub) { await enviar("push", { accion: "quitar", endpoint: sub.endpoint }); await sub.unsubscribe(); }
      aviso("Notificaciones desactivadas en este dispositivo");
    } catch (e) { aviso(e.message); }
    pintarNotificaciones();
  }

  /* ---------- Pendientes (bandeja central) ---------- */
  const TIPOS_PENDIENTE = {
    cedido: (x) => `🤝 ${asistente} te pasó a ${x.nombre || "un cliente"}`,
    freno: (x) => `🛑 ${asistente} se frenó con ${x.nombre || "un cliente"}`,
    escribio: (x) => `💬 ${x.nombre || "Un cliente"} le volvió a escribir`,
    aviso: (x) => `👀 Pendiente: ${x.nombre || "un cliente"}`,
    solicitud_llamada: (x) => `📞 ${x.nombre || "Un cliente"} pide que lo llames`,
    llamada: (x) => `🗓 Llamada: ${x.nombre || "cliente"}`,
  };
  function ordenPendientes(a, b) {
    const ll = (x) => x.tipo === "llamada";
    if (ll(a) !== ll(b)) return ll(a) ? 1 : -1;            // primero los chats y avisos, después las llamadas
    if (ll(a)) return Date.parse(a.inicio) - Date.parse(b.inicio); // llamadas: la más próxima primero
    const calor = (x) => ({ caliente: 0, tibio: 1 }[x.temperatura] ?? 2);   // chats: primero los clientes calientes
    if (calor(a) !== calor(b)) return calor(a) - calor(b);
    return Date.parse(b.fecha) - Date.parse(a.fecha);
  }
  const SEMANA = 7 * 86400000;
  function contarChats() {
    const llamada = (x) => x.tipo === "llamada" || x.tipo === "solicitud_llamada";
    const chats = bandeja.filter((x) => !llamada(x)), viejo = (x) => Date.now() - Date.parse(x.fecha) > SEMANA;
    return { responder: chats.filter((x) => !viejo(x)).sort(ordenPendientes), llamadas: bandeja.filter(llamada).sort(ordenPendientes), antiguos: chats.filter(viejo).sort(ordenPendientes) };
  }
  // Números rojos del menú de abajo
  function pintarNumeros() {
    const c = contarChats();
    const n = { chats: c.responder.length + c.llamadas.length, pedidos: pedidos.filter((p) => p.e === "por_despachar" || enEstado(p, "por_revisar")).length };
    $$("[data-num]").forEach((b) => { const v = n[b.dataset.num]; b.textContent = v > 99 ? "99+" : v; b.hidden = !v; });
  }
  function tarjetaPendiente(x) {
    const num = soloDigitos(x.tel), llamada = x.tipo === "llamada" || x.tipo === "solicitud_llamada";
    const titulo = (TIPOS_PENDIENTE[x.tipo] || ((y) => y.nombre || "Pendiente"))(x);
    const cuando = x.tipo === "llamada" ? `${esc(x.cuando || fechaHora(x.inicio))} (hora de Colombia)` : fechaHora(x.fecha);
    const pedido = x.pedido && pedidos.find((p) => p.id === x.pedido && p.e !== "eliminado");
    return `<div class="pendiente pendiente--${esc(x.tipo)}">
      <span class="pendiente__titulo">${esc(titulo)}${x.temperatura ? ` <span class="lead lead--${esc(x.temperatura)}">${{ caliente: "🔥 Caliente", tibio: "🌤 Tibio", frio: "❄️ Frío" }[x.temperatura] || ""}</span>` : ""}</span>
      <p class="pendiente__dato">${{ messenger: "Messenger · ", instagram: "Instagram · " }[x.canal] || ""}${cuando}${x.motivo ? " · " + esc(x.motivo) : ""}</p>
      ${x.resumen ? `<p class="pendiente__dato">${esc(x.resumen)}</p>` : ""}
      <div class="acciones">
        ${num ? (llamada ? `<a class="btn btn--azul" href="tel:+${num}">Llamar</a><a class="btn btn--wa" href="https://wa.me/${num}" target="_blank" rel="noopener">WhatsApp</a>` : `<a class="btn btn--wa btn--ancho" href="https://wa.me/${num}" target="_blank" rel="noopener">Responder en WhatsApp</a>`) : ""}
        ${pedido ? `<a class="btn btn--borde" href="#pedido=${encodeURIComponent(pedido.id)}">Ver pedido</a>` : x.cid && !llamada ? `<button class="btn btn--borde" data-crear-pedido="${esc(x.id)}">Crear pedido</button>` : ""}
        <button class="btn btn--borde ${llamada ? "btn--ancho" : ""}" data-pendiente="${esc(x.id)}" data-accion-p="resolver">✓ Listo</button>
        ${x.cid && !llamada && x.tipo !== "aviso" ? `<button class="btn btn--texto btn--ancho" data-pendiente="${esc(x.id)}" data-accion-p="devolver">Que ${esc(asistente)} siga atendiendo este chat</button>` : ""}
      </div>
    </div>`;
  }
  function vistaChats() {
    titulo("Chats");
    const c = contarChats(), v = ["llamadas", "antiguos"].includes(ruta().v) ? ruta().v : "responder";
    vista(`
      ${pestanas([["chats", "Por responder", c.responder.length, "responder"], ["chats=llamadas", "Llamadas", c.llamadas.length, "llamadas"], ["chats=antiguos", "Antiguos", c.antiguos.length, "antiguos"]], v, "Chats")}
      <p class="ayuda">${{ responder: "Cuando usted le contesta al cliente en WhatsApp, el chat sale solo de esta lista.", llamadas: "Las llamadas agendadas salen solas dos horas después de su hora.", antiguos: "Chats de hace más de 7 días que nadie cerró." }[v]}</p>
      ${v === "antiguos" && c.antiguos.length ? `<button class="btn btn--borde btn--ancho" id="cerrar-antiguos">✓ Marcar los ${c.antiguos.length} como listos</button>` : ""}
      <div id="lista-chats"></div>`);
    paginar($("#lista-chats"), "chats-" + v, c[v], tarjetaPendiente, { responder: `Nada por responder: ${esc(asistente)} está atendiendo sola.`, llamadas: "No hay llamadas pendientes.", antiguos: "No hay chats antiguos." }[v], activarPendientes);
    const b = $("#cerrar-antiguos");
    if (b) b.onclick = async () => {
      if (!confirm(`¿Marcar ${c.antiguos.length} chats antiguos como listos? No se borra nada en WhatsApp.`)) return;
      b.disabled = true;
      const ids = c.antiguos.map((x) => x.id);
      try { await enviar("pendientes-listos", { ids }); bandeja = bandeja.filter((x) => !ids.includes(x.id)); aviso("Listo"); pintar(); } catch (e) { b.disabled = false; aviso(e.message, 4000); }
    };
  }
  async function pedidoDeChat(boton, cuerpo) {
    const antes = boton.textContent; boton.disabled = true; boton.textContent = "Leyendo el chat…";
    try {
      const r = await enviar("pedido-de-chat", cuerpo);
      await cargar(); aviso(r.existia ? "Ese pedido ya estaba en la app" : "Pedido armado: revise los datos", 3500);
      const destino = `#pedido=${encodeURIComponent(r.pedido.id)}`;
      if (location.hash === destino) pintar(); else location.hash = destino;
    } catch (e) { boton.disabled = false; boton.textContent = antes; aviso(e.message, 6000); }
  }
  function activarPendientes() {
    $$("[data-crear-pedido]").forEach((b) => { b.onclick = () => pedidoDeChat(b, { pendiente: b.dataset.crearPedido }); });
    $$("[data-pendiente]").forEach((b) => {
      b.onclick = async () => {
        b.disabled = true;
        try {
          await enviar("pendiente", { id: b.dataset.pendiente, accion: b.dataset.accionP });
          bandeja = bandeja.filter((x) => x.id !== b.dataset.pendiente);
          aviso(b.dataset.accionP === "devolver" ? `${asistente} vuelve a atender ese chat` : "Listo");
          pintarNumeros(); if (ruta().k === "chats") vistaChats();
        } catch (e) { b.disabled = false; aviso(e.message, 4000); }
      };
    });
  }
  const NOMBRES_CONEXION = { mercadoPago: "Mercado Pago", paypal: "PayPal", sistecredito: "Sistecrédito", envia: "Envia (cotizaciones)", telegram: "Telegram (avisos)", googleCalendar: "Google Calendar (agenda)", vozIA: "Notas de voz (IA)", turnstile: "Turnstile (anti-robots)", correo: "Correo al cliente" };
  async function revisarConexiones() {
    const caja = $("#conexiones");
    caja.innerHTML = `<p class="vacio">Revisando…</p>`;
    try {
      const c = (await api("conexiones")).conexiones;
      const extra = (k, x) => k === "mercadoPago" && x.ok ? (x.cuentaDePrueba ? " · cuenta de PRUEBA" : " · cuenta real") : k === "paypal" && x.ok ? ` · ${x.modo}` : k === "sistecredito" && x.ambiente ? ` · ${x.ambiente === "Production" ? "cobros reales" : "PRUEBAS (Staging)"}${x.ok && x.prueba ? " · " + x.prueba : ""}${!x.ok && x.claves ? " · largo de las claves: " + x.claves : ""}` : k === "googleCalendar" && x.ok ? ` · ${x.calendario}` : k === "telegram" && x.ok && x.bot ? ` · @${x.bot}${x.chat ? " → " + x.chat : ""}` : "";
      caja.innerHTML = `<ul class="linea-tiempo">${Object.keys(NOMBRES_CONEXION).filter((k) => c[k]).map((k) => `<li>${c[k].ok ? "✅" : "❌"} <b>${esc(NOMBRES_CONEXION[k])}</b>${esc(extra(k, c[k]))}${!c[k].ok && (c[k].error || c[k].estado) ? `<small>${esc(c[k].error || "Error " + c[k].estado)}</small>` : ""}</li>`).join("")}</ul><p class="ayuda">Versión del servidor: ${esc(c.version)} · app ${esc((VERSION_APP.match(/v=(\d+)/) || [])[1] || "?")}</p>`;
    } catch (e) { caja.innerHTML = `<p class="vacio">${esc(e.message)}</p>`; }
  }

  /* ---------- Pedidos ---------- */
  const ESTADOS = [["por_revisar", "Por revisar"], ["por_despachar", "Por despachar"], ["por_pagar", "Por pagar"], ["despachado", "Despachados"], ["entregado", "Entregados"], ["cuentas", "Cuentas"], ["cerrados", "Cancelados"], ["papelera", "Papelera"]];
  const VACIOS = { por_revisar: "No hay pedidos por revisar.", por_despachar: "Nada por despachar.", por_pagar: "Nadie debe un pago.", despachado: "No hay pedidos en camino.", entregado: "Todavía no hay pedidos entregados.", cuentas: "Todos los pedidos tienen costo y proveedores pagados.", cerrados: "No hay pedidos cancelados ni vencidos.", papelera: "La papelera está vacía." };
  const AYUDAS = { por_revisar: "Se armaron leyendo el chat. Revise los datos y confírmelos.", cuentas: "Les falta el costo o el pago a proveedores.", papelera: "Se borran solos a los 30 días. Desde aquí puede restaurarlos." };
  function origenDe(p) { return !p.ca || p.ca === "web" ? "web" : "whatsapp"; }
  function enEstado(p, e) {
    const revisar = p.e === "por_pagar" && Boolean(p.rv);
    return e === "por_revisar" ? revisar : e === "por_pagar" ? p.e === "por_pagar" && !revisar
      : e === "cuentas" ? (PAGADOS.includes(p.e) && !p.pv) || (["despachado", "entregado"].includes(p.e) && p.co == null)
      : e === "cerrados" ? ["vencido", "cancelado", "devuelto", "contracargo"].includes(p.e)
      : e === "papelera" ? p.e === "eliminado" : p.e === e;
  }
  let filtroTexto = "";
  const norm = (t) => String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  function vistaPedidos() {
    const partes = ruta().v.split("."), origen = partes[0] === "whatsapp" ? "whatsapp" : "web";
    const pedido = partes[1] || partes[0];
    const estados = ESTADOS.filter(([k]) => origen === "whatsapp" || k !== "por_revisar");
    const estado = estados.some(([k]) => k === pedido) ? pedido : "por_despachar";
    const deOrigen = pedidos.filter((p) => origenDe(p) === origen);
    const abiertos = (o) => pedidos.filter((p) => origenDe(p) === o && (p.e === "por_despachar" || enEstado(p, "por_revisar"))).length;
    titulo("Pedidos");
    vista(`
      ${pestanas([[`pedidos=web.${estado}`, "🌐 De la página", abiertos("web"), "web"], [`pedidos=whatsapp.${estado}`, "💬 De WhatsApp", abiertos("whatsapp"), "whatsapp"]], origen, "De dónde viene el pedido")}
      <div class="fila-buscar"><input type="search" id="buscar-pedido" aria-label="Buscar pedido" placeholder="Buscar cliente, ciudad o código" value="${esc(filtroTexto)}" autocomplete="off"><a class="btn btn--azul" href="#nuevo">+ Nuevo</a></div>
      <div class="filtros" role="group" aria-label="Estado del pedido">${estados.map(([k, t]) => { const n = deOrigen.filter((p) => enEstado(p, k)).length; return `<a class="filtro" href="#pedidos=${origen}.${k}" ${k === estado ? 'aria-current="true"' : ""}>${t}${n ? ` <b>${n}</b>` : ""}</a>`; }).join("")}</div>
      ${AYUDAS[estado] ? `<p class="ayuda">${AYUDAS[estado]}</p>` : ""}
      <div id="lista-pedidos"></div>
      <div id="barra-elegir"></div>`);
    const pintarLista = () => {
      const q = norm(filtroTexto);
      const lista = q ? pedidos.filter((p) => p.e !== "eliminado" && norm(`${p.n} ${p.ci} ${p.id} ${p.c}`).includes(q)) : deOrigen.filter((p) => enEstado(p, estado));
      paginar($("#lista-pedidos"), q ? "buscar" : `${origen}-${estado}`, lista, itemPedido, q ? "Ningún pedido coincide con esa búsqueda." : VACIOS[estado], () => {
        $$("[data-elegir]").forEach((x) => { x.onchange = () => { if (x.checked) seleccion.add(x.dataset.elegir); else seleccion.delete(x.dataset.elegir); pintarBarra(lista); }; });
      });
      pintarBarra(lista);
    };
    const pintarBarra = (lista) => {
      const caja = $("#barra-elegir"), papelera = estado === "papelera" && !filtroTexto;
      if (!lista.length) { caja.innerHTML = ""; return; }
      if (!seleccion) { caja.innerHTML = `<button class="btn btn--texto btn--ancho" id="elegir">Elegir varios para ${papelera ? "restaurar o borrar" : "eliminar"}</button>`; $("#elegir").onclick = () => { seleccion = new Set(); pintarLista(); }; return; }
      const n = seleccion.size, dis = n ? "" : "disabled";
      caja.innerHTML = `<div class="acciones">${papelera ? `<button class="btn btn--azul" data-pap="restaurar" ${dis}>Restaurar ${n || ""}</button><button class="btn btn--rojo" data-pap="definitivo" ${dis}>Borrar ${n || ""}</button>` : `<button class="btn btn--rojo btn--ancho" data-pap="eliminar" ${dis}>Eliminar ${n || ""}</button>`}<button class="btn btn--borde btn--ancho" id="no-elegir">Terminar</button></div>`;
      $("#no-elegir").onclick = () => { seleccion = null; pintarLista(); };
      $$("[data-pap]", caja).forEach((b) => { b.onclick = async () => { b.disabled = true; if (await papeleraPedidos([...seleccion], b.dataset.pap)) pintar(); else b.disabled = false; }; });
    };
    $("#buscar-pedido").addEventListener("input", (e) => { filtroTexto = e.target.value; paginas.buscar = 1; pintarLista(); });
    pintarLista();
  }
  async function papeleraPedidos(ids, accion) {
    const uno = ids.length === 1, cuales = uno ? "este pedido" : `estos ${ids.length} pedidos`;
    if (accion === "eliminar" && !confirm(`¿Eliminar ${cuales}? ${uno ? "Queda" : "Quedan"} 30 días en la papelera por si se arrepiente.`)) return false;
    if (accion === "definitivo" && !confirm(`¿Borrar ${cuales} para siempre? Esto no se puede deshacer.`)) return false;
    try {
      let hechos = 0;
      for (let i = 0; i < ids.length; i += 30) hechos += (await enviar("papelera", { ids: ids.slice(i, i + 30), accion })).hechos;
      // Se cambia aquí mismo: la lista de la base puede tardar hasta un minuto en ponerse al día
      await cargar().catch(() => {});
      if (accion !== "restaurar") pedidos = accion === "definitivo" ? pedidos.filter((p) => !ids.includes(p.id)) : pedidos.map((p) => (ids.includes(p.id) ? { ...p, e: "eliminado" } : p));
      clientes = null;
      aviso(`${hechos} ${hechos === 1 ? "pedido" : "pedidos"} ${{ eliminar: "en la papelera", restaurar: hechos === 1 ? "restaurado" : "restaurados", definitivo: hechos === 1 ? "borrado" : "borrados" }[accion]}`, 3500);
      return true;
    } catch (e) { aviso(e.message, 5000); return false; }
  }

  /* ---------- Un pedido ---------- */
  const resultadoGuia = {}; // resultado del aviso por WhatsApp al despachar, para mostrarlo una vez
  async function vistaPedido(id) {
    titulo(`Pedido ${corto(id)}`);
    vista(`<p class="vacio">Cargando…</p>`);
    let d;
    try { d = await api(`pedido?id=${encodeURIComponent(id)}`); } catch (e) { vista(`<p class="vacio">${esc(e.message)}</p>`); return; }
    const p = d.pedido, c = p.cliente || {};
    const cel = soloDigitos(c.celular);
    const nombre1 = String(c.nombre || "").split(" ")[0];
    const textoGuia = p.guia ? `Hola${nombre1 ? " " + nombre1 : ""}, su pedido ${p.id} de Ingeniero Espuelístico ya fue despachado${p.transportadoraGuia || (p.envio && p.envio.transportadora) ? " por " + (p.transportadoraGuia || p.envio.transportadora) : ""}. Número de guía: *${p.guia}*. ¡Gracias por su compra!` : "";
    const resultadoWA = resultadoGuia[p.id]; delete resultadoGuia[p.id];
    const ganancia = p.costo != null ? (Number(p.subtotal) || 0) - Number(p.costo) : null;
    const pagosHtml = (p.pagos || []).length ? `<ul class="linea-tiempo">${p.pagos.map((x) => `<li><b>${esc(x.estado)}</b> · ${dineroP(p, x.monto)} · ${esc(x.medio || "")}${x.manual ? " (a mano)" : ""}${x.prueba ? " · PRUEBA" : ""}<small>${fechaHora(x.fecha)} · ${esc(x.id)}${x.detalle && x.estado !== "approved" ? " · " + esc(x.detalle) : ""}</small></li>`).join("")}</ul>` : `<p class="vacio">Sin pagos registrados.</p>`;
    const botonesEtapa = {
      por_pagar: `<button class="btn btn--verde btn--ancho" data-accion="pago">Registrar pago recibido</button><button class="btn btn--borde" data-etapa="cancelado">Cancelar pedido</button><button class="btn btn--borde" data-etapa="por_despachar">Pasar a por despachar</button>`,
      vencido: `<button class="btn btn--verde btn--ancho" data-accion="pago">Registrar pago recibido</button>`,
      por_despachar: `<button class="btn btn--azul btn--ancho" data-accion="despachar">Marcar como despachado</button>`,
      despachado: `<button class="btn btn--verde btn--ancho" data-etapa="entregado">Marcar como entregado</button><button class="btn btn--borde btn--ancho" data-etapa="por_despachar">Volver a por despachar</button>`,
      entregado: `<button class="btn btn--borde btn--ancho" data-etapa="despachado">Volver a despachado</button>`,
      cancelado: `<button class="btn btn--borde btn--ancho" data-etapa="por_pagar">Reabrir pedido</button>`,
      eliminado: `<button class="btn btn--azul" data-papelera="restaurar">Restaurar</button><button class="btn btn--rojo" data-papelera="definitivo">Borrar para siempre</button>`,
    }[p.etapa] || "";
    const manual = p.tipo === "manual";
    vista(`
      ${p.revisar && p.etapa !== "eliminado" ? `<section class="tarjeta revisar"><h2>Revise este pedido</h2>
        <p>Se armó leyendo el chat de WhatsApp.${(p.faltan || []).length ? ` <b>Falta: ${esc(p.faltan.join(", "))}.</b>` : " Tiene todos los datos."}</p>
        <div class="acciones"><button class="btn btn--verde" data-accion="revisado">Los datos están bien</button><button class="btn btn--borde" data-accion="corregir">Corregir</button>
        ${p.chat && p.etapa === "por_pagar" ? `<button class="btn btn--texto btn--ancho" data-accion="releer">Volver a leer el chat (si el cliente mandó más datos)</button>` : ""}</div></section>` : ""}
      <section class="tarjeta cabeza">
        <div>${etiqueta(p.etapa)} ${p.canal && p.canal !== "web" ? `<span class="etiqueta">${esc(p.canal)}</span>` : ""} ${p.metodo === "paypal" ? `<span class="etiqueta">PayPal</span>` : ""} ${p.metodo === "sistecredito" ? `<span class="etiqueta">Sistecrédito</span>` : ""} ${p.tipo === "contraentrega" ? `<span class="etiqueta">Contraentrega</span>` : ""}</div>
        <h2>${esc(c.nombre || "Sin nombre")}</h2>
        <small>${esc(p.id)} · ${fechaHora(p.fecha)}</small>
        <div class="acciones">${botonesEtapa}</div>
        <div id="zona-despacho" hidden class="formulario">
          <label>Número de guía<input id="campo-guia" inputmode="numeric" autocomplete="off" value="${esc(p.guia || "")}"></label>
          <label>Transportadora<input id="campo-transportadora" value="${esc(p.transportadoraGuia || (p.envio && p.envio.transportadora) || "Interrapidísimo")}"></label>
          <label class="interruptor">Mandarle la guía al cliente por WhatsApp<input type="checkbox" id="campo-avisar" checked></label>
          <p class="ayuda">Sale sola si el cliente escribió en las últimas 24 horas (regla de WhatsApp). Si no, te dejo el botón para mandarla tú.</p>
          <button class="btn btn--azul btn--ancho" data-accion="guardar-despacho">Guardar como despachado</button>
        </div>
        <div id="zona-pago" hidden class="formulario">
          <div class="dos"><label>Valor recibido<input id="campo-pago-monto" inputmode="numeric" value="${esc(p.total || "")}"></label>
          <label>Medio<select id="campo-pago-medio"><option>Transferencia</option><option>Nequi</option><option>Daviplata</option><option>Efectivo</option><option>Bancolombia</option><option>PayPal</option><option>Sistecrédito</option><option>Western Union</option></select></label></div>
          <button class="btn btn--verde btn--ancho" data-accion="guardar-pago">Guardar pago</button>
        </div>
        ${resultadoWA ? `<p class="resultado-wa ${resultadoWA.enviado ? "" : "resultado-wa--falla"}">${resultadoWA.enviado ? "✅ La guía le llegó al cliente por WhatsApp." : "⚠️ No se mandó sola: " + esc(resultadoWA.motivo) + " Mándala con el botón verde."}</p>` : ""}
        ${textoGuia ? `<a class="btn btn--wa btn--ancho" href="https://wa.me/${cel}?text=${encodeURIComponent(textoGuia)}" target="_blank" rel="noopener">Enviar la guía al cliente por WhatsApp</a>` : ""}
      </section>

      <section class="tarjeta">
        <h2>Cliente</h2>
        <dl class="filas">
          <div><dt>Celular</dt><dd>${esc(c.celular || "—")}</dd></div>
          ${c.documento ? `<div><dt>Documento</dt><dd>${esc(c.documento)}</dd></div>` : ""}
          <div><dt>Destino</dt><dd>${esc(c.destino || [c.direccion, c.ciudad, c.departamento].filter(Boolean).join(", ") || "—")}</dd></div>
          ${d.cliente ? `<div><dt>Compras</dt><dd><a href="#cliente=${encodeURIComponent(c.celular)}">${d.cliente.compras || 0} · ${pesos(d.cliente.comprado)}</a></dd></div>` : ""}
        </dl>
        ${cel ? `<div class="acciones"><a class="btn btn--wa" href="https://wa.me/${cel}" target="_blank" rel="noopener">WhatsApp</a><a class="btn btn--borde" href="tel:+${cel}">Llamar</a></div>` : ""}
        ${p.etapa === "eliminado" ? "" : `<details id="corregir"><summary>Corregir los datos del pedido</summary>
          <form class="formulario" id="form-corregir">
            <label>Cliente<input name="nombre" required value="${esc(c.nombre || "")}"></label>
            <label>Celular<input name="celular" inputmode="tel" value="${esc(c.celular || "")}"></label>
            <div class="dos"><label>Ciudad<input name="ciudad" value="${esc(c.ciudad || "")}"></label><label>Departamento<input name="departamento" value="${esc(c.departamento || "")}"></label></div>
            <label>Dirección<input name="direccion" value="${esc(c.direccion || "")}"></label>
            ${manual ? `<div class="campo"><b>Productos</b><div id="lineas-pedido"></div></div>
            ${(p.lineas || []).length ? "" : `<p class="ayuda">Este pedido se escribió como texto. Elija los productos arriba y borre de abajo los que ya eligió.</p>`}
            <label>Otros que no están en la lista (uno por línea)<textarea name="productos" rows="2">${esc(((p.lineas || []).length ? p.otros || [] : p.productos || []).join("\n"))}</textarea></label>
            <div class="dos"><label>Valor total<input name="total" inputmode="numeric" required value="${esc(p.total || "")}"></label><label>De eso, envío<input name="envio" inputmode="numeric" value="${esc((p.envio && p.envio.valor) || "")}"></label></div>` : `<p class="ayuda">Los productos y valores no se cambian porque el pedido se hizo en la página.</p>`}
            <button class="btn btn--azul btn--ancho" type="submit">Guardar cambios</button>
          </form></details>`}
      </section>

      <section class="tarjeta">
        <h2>Productos</h2>
        <ul class="productos">${(p.productos || []).map((x) => `<li>${esc(x)}</li>`).join("")}</ul>
        ${p.regalo ? `<p>🎁 ${esc(p.regalo)}</p>` : ""}
        <dl class="filas">
          <div><dt>Productos</dt><dd>${pesos(p.subtotal)}</dd></div>
          ${p.envio ? `<div><dt>Envío${p.envio.detalle ? " · " + esc(p.envio.detalle) : p.envio.transportadora ? " · " + esc(p.envio.transportadora) : ""}</dt><dd>${p.envio.moneda === "USD" ? "USD " + Number(p.envio.valor || 0).toFixed(2) : pesos(p.envio.valor)}</dd></div>` : ""}
          ${p.tipo === "contraentrega" ? `<div><dt>Cobrar al entregar</dt><dd>${pesos(p.cobrarAlRecibir)}</dd></div>` : ""}
          <div><dt>Total cobrado en línea</dt><dd>${dineroP(p, p.total)}</dd></div>
          ${p.guia ? `<div><dt>Guía</dt><dd>${esc(p.guia)}</dd></div>` : ""}
        </dl>
      </section>

      <section class="tarjeta">
        <h2>Costos y ganancia</h2>
        <div id="costos-pedido"></div>
      </section>

      <section class="tarjeta"><h2>Pagos</h2>${pagosHtml}</section>

      <section class="tarjeta">
        <h2>Notas</h2>
        ${(p.notas || []).length ? `<ul class="linea-tiempo">${p.notas.slice().reverse().map((n) => `<li>${esc(n.texto)}<small>${fechaHora(n.fecha)}</small></li>`).join("")}</ul>` : ""}
        <div class="fila-form"><label>Nueva nota<input id="campo-nota" placeholder="Ej: lo recoge el lunes"></label><button class="btn btn--azul" data-accion="guardar-nota">Guardar</button></div>
      </section>

      <section class="tarjeta">
        <h2>Historial</h2>
        <ul class="linea-tiempo">${(p.historial || []).slice().reverse().map((x) => `<li>${esc(x.texto)}<small>${fechaHora(x.fecha)}</small></li>`).join("")}</ul>
      </section>
      ${p.etapa === "eliminado" ? "" : `<button class="btn btn--peligro btn--ancho" data-papelera="eliminar">Eliminar pedido</button>`}
    `);
    const guardar = async (cambios, mensaje) => {
      try {
        const r = await enviar("pedido", { id: p.id, cambios });
        if (r.whatsapp) resultadoGuia[p.id] = r.whatsapp;
        await cargar(); aviso(r.whatsapp ? (r.whatsapp.enviado ? "Despachado y guía enviada por WhatsApp" : "Despachado. La guía no salió sola: mira el aviso del pedido") : mensaje, 3500); vistaPedido(p.id);
      }
      catch (e) { aviso(e.message, 4000); }
    };
    $("#vista").onclick = (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      if (b.dataset.etapa) return guardar({ etapa: b.dataset.etapa }, `Pedido: ${ETAPAS[b.dataset.etapa]}`);
      if (b.dataset.papelera) { const ac = b.dataset.papelera; b.disabled = true; papeleraPedidos([p.id], ac).then((bien) => { if (!bien) b.disabled = false; else if (ac === "restaurar") vistaPedido(p.id); else location.hash = `pedidos=${!p.canal || p.canal === "web" ? "web" : "whatsapp"}.${ac === "definitivo" ? "papelera" : "por_despachar"}`; }); return; }
      const a = b.dataset.accion;
      if (a === "revisado") guardar({ revisado: true }, "Pedido revisado: queda en Por pagar");
      if (a === "corregir") { $("#corregir").open = true; $("#corregir").scrollIntoView({ block: "center" }); $("#form-corregir").nombre.focus({ preventScroll: true }); }
      if (a === "releer") pedidoDeChat(b, { pedido: p.id });
      if (a === "despachar") { $("#zona-despacho").hidden = false; $("#campo-guia").focus(); }
      if (a === "pago") { $("#zona-pago").hidden = false; $("#campo-pago-monto").focus(); }
      if (a === "guardar-despacho") guardar({ etapa: "despachado", guia: $("#campo-guia").value, transportadoraGuia: $("#campo-transportadora").value, avisarCliente: $("#campo-avisar").checked }, "Marcado como despachado");
      if (a === "guardar-pago") guardar({ pago: { monto: soloDigitos($("#campo-pago-monto").value), medio: $("#campo-pago-medio").value } }, "Pago registrado");
      if (a === "guardar-costo") guardar({ costo: soloDigitos($("#campo-costo").value) }, "Costo guardado");
      if (a === "guardar-nota" && $("#campo-nota").value.trim()) guardar({ nota: $("#campo-nota").value }, "Nota guardada");
    };
    const fc = $("#form-corregir");
    let editor = null;
    if (fc && manual) editorLineas($("#lineas-pedido"), p.lineas || [], null, (p.lineas || []).length ? 0 : 1).then((e) => { editor = e; });
    if (fc) fc.onsubmit = (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(fc));
      if (manual) {
        f.lineas = editor ? editor.leer() : p.lineas || [];
        if (p.regalo === "" && (p.lineas || []).length) f.regalo = false; f.total = soloDigitos(f.total); f.envio = soloDigitos(f.envio); }
      guardar({ datos: f, revisado: true }, "Datos guardados");
    };
    pintarCostosPedido(p, d.deudas || [], ganancia, guardar);
  }
  // Desglose del pedido: cuánto le toca a cada persona, material propio y ganancia
  async function pintarCostosPedido(p, deudas, ganancia, guardar) {
    const caja = $("#costos-pedido");
    let M; try { M = await costosDinero(); } catch (e) { caja.innerHTML = `<p class="vacio">${esc(e.message)}</p>`; return; }
    if (!caja.isConnected) return;
    const filas = p.desglose || [], falta = p.desgloseFalta || [], sinProductos = !(p.lineas || []).length;
    const nombre = (id) => (id ? (M.costos.personas.find((x) => x.id === id) || {}).nombre || id : "Material propio");
    const grupos = [...new Set(filas.map((x) => x.persona))].sort((a, b) => (a === "") - (b === ""));
    const debe = deudas.reduce((t, x) => t + x.debe, 0), pagado = PAGADOS.includes(p.etapa);
    const opcionesPersona = (q) => `<option value="">Material propio</option>${M.costos.personas.map((x) => `<option value="${esc(x.id)}" ${x.id === q ? "selected" : ""}>${esc(x.nombre)}</option>`).join("")}`;
    const filaCosto = (x = {}) => `<div class="fila-costo"><input data-c="concepto" aria-label="Qué se paga" placeholder="Qué se paga" value="${esc(x.concepto || "")}"><input data-c="total" aria-label="Valor" inputmode="numeric" placeholder="Valor" value="${x.total ?? ""}"><select data-c="persona" aria-label="A quién">${opcionesPersona(x.persona)}</select><input type="hidden" data-c="cantidad" value="${x.cantidad ?? ""}"><button type="button" class="btn btn--borde btn--chico" data-quitar-costo aria-label="Quitar este costo">✕</button></div>`;
    caja.innerHTML = `
      ${!M.configurado ? `<p class="dudas">Guarde una vez cuánto cobra cada persona y cada pedido se desglosa solo. <a href="#dinero=costos">Poner los costos</a></p>
        <div class="fila-form"><label>Mientras tanto: lo que costó este pedido<input id="campo-costo" inputmode="numeric" placeholder="Ej: 180000" value="${p.costo ?? ""}"></label><button class="btn btn--azul" data-accion="guardar-costo">Guardar</button></div>` : ""}
      ${M.configurado && falta.length ? (sinProductos ? `<p class="dudas">Este pedido está escrito como texto. ${p.tipo === "manual" ? "Toque «Corregir los datos del pedido» y elija los productos de la lista para saber cuánto cuesta." : "Escriba sus costos abajo."}</p>`
        : `<p class="dudas">Falta saber cuánto cuesta: <b>${esc(falta.join(", "))}</b>. <a href="#dinero=costos">Ponerlo en Costos</a> y luego toque «Calcular otra vez».</p>`) : ""}
      ${grupos.map((g) => { const suyas = filas.filter((x) => x.persona === g), t = suyas.reduce((n, x) => n + x.total, 0), de = deudas.find((x) => x.persona === g);
        return `<div class="grupo-costo"><div class="grupo-costo__quien"><b>${esc(nombre(g))}</b><b>${pesos(t)}</b></div>${suyas.map((x) => `<div class="grupo-costo__fila"><span>${esc(x.concepto)}${x.cantidad && x.unidad != null ? ` · ${x.cantidad.toLocaleString("es-CO")} × ${pesos(x.unidad)}` : ""}</span><span>${pesos(x.total)}</span></div>`).join("")}${g && de && pagado ? `<span class="etiqueta ${de.debe > 0 ? "marca-falta" : "marca-ok"}">${de.debe > 0 ? "Por pagar" : "Pagado"}</span>` : ""}</div>`; }).join("")}
      <dl class="filas">
        ${p.costo != null ? `<div><dt>Costo total${p.costoManual && M.configurado ? " (escrito a mano)" : ""}</dt><dd>${pesos(p.costo)}</dd></div>` : ""}
        <div><dt>Ganancia (productos − costo)</dt><dd class="${ganancia == null ? "" : ganancia >= 0 ? "positivo" : "negativo"}">${ganancia == null ? "Falta el costo" : pesos(ganancia)}</dd></div>
      </dl>
      ${pagado && (!M.configurado || p.proveedoresPagados || debe) ? `<label class="interruptor">Proveedores pagados<input type="checkbox" id="campo-proveedores" ${p.proveedoresPagados ? "checked" : ""}></label>` : ""}
      ${M.configurado && p.etapa !== "eliminado" ? `<details><summary>Corregir estos costos</summary><div class="formulario">
        <div id="filas-costo" class="formulario">${(filas.length ? filas : [{}]).map(filaCosto).join("")}</div>
        <button type="button" class="btn btn--borde btn--ancho" id="otro-costo">+ Otro costo</button>
        <button type="button" class="btn btn--azul btn--ancho" id="guardar-costos">Guardar estos costos</button>
        <button type="button" class="btn btn--texto btn--ancho" id="recalcular">Calcular otra vez con los costos de hoy</button></div></details>` : ""}`;
    const cp = $("#campo-proveedores");
    if (cp) cp.onchange = (e) => guardar({ proveedoresPagados: e.target.checked }, e.target.checked ? "Proveedores pagados" : "Proveedores pendientes");
    if (!$("#filas-costo")) return;
    $("#otro-costo").onclick = () => $("#filas-costo").insertAdjacentHTML("beforeend", filaCosto());
    $("#filas-costo").onclick = (e) => { if (e.target.closest("[data-quitar-costo]")) e.target.closest(".fila-costo").remove(); };
    $("#guardar-costos").onclick = () => guardar({ desglose: $$(".fila-costo", caja).map((x) => { const o = Object.fromEntries($$("[data-c]", x).map((i) => [i.dataset.c, i.value.trim()])); return { ...o, total: soloDigitos(o.total) }; }) }, "Costos guardados");
    $("#recalcular").onclick = () => guardar({ recalcular: true }, "Costos calculados");
  }
  // Elegir productos del catálogo por renglones: producto, medida o color, presentación y cantidad
  async function editorLineas(caja, iniciales, alCambiar, vacias = 1) {
    if (!catalogo) { caja.innerHTML = `<p class="vacio">Cargando productos…</p>`; try { await cargarCatalogo(); } catch (e) { caja.innerHTML = `<p class="vacio">${esc(e.message)}</p>`; return { leer: () => iniciales }; } }
    const de = (id) => catalogo.find((p) => p.id === id);
    const pintarFila = (l = {}) => {
      const p = de(l.producto), op = String(l.medida || l.color || l.variante || "");
      return `<div class="linea-pedido" data-linea>
        <select data-l="producto" aria-label="Producto"><option value="">Elija el producto</option>${catalogo.map((x) => `<option value="${esc(x.id)}" ${x.id === l.producto ? "selected" : ""}>${esc(x.nombre)}</option>`).join("")}</select>
        ${p ? `<select data-l="opcion" aria-label="Medida, color u opción">${p.opciones.map((o) => `<option value="${esc(o.id)}" ${o.id === op ? "selected" : ""}>${esc(o.nombre)}</option>`).join("")}</select>` : ""}
        ${p && p.tipo === "espuela" ? `<select data-l="presentacion" aria-label="Presentación">${[["bolsa", "En bolsa"], ["caja", "En caja"], ["granel", "A granel"]].map(([k, t]) => `<option value="${k}" ${k === l.presentacion ? "selected" : ""}>${t}</option>`).join("")}</select>` : ""}
        ${p ? `<input data-l="cantidad" type="number" inputmode="numeric" min="1" step="1" aria-label="Cantidad" placeholder="Cantidad" value="${l.cantidad || ""}">` : ""}
        <button type="button" class="btn btn--borde btn--chico" data-quitar-linea aria-label="Quitar este producto">✕</button></div>`;
    };
    caja.innerHTML = `<div class="formulario" data-filas>${[...iniciales, ...Array(vacias).fill({})].map(pintarFila).join("")}</div><button type="button" class="btn btn--borde btn--ancho" data-otra-linea>+ Otro producto</button><p class="ayuda" data-calculo></p>`;
    const leerFila = (x) => { const v = Object.fromEntries($$("[data-l]", x).map((i) => [i.dataset.l, i.value])), p = de(v.producto); return !p ? null : { producto: p.id, cantidad: Number(v.cantidad) || 0, ...(p.tipo === "espuela" ? { medida: Number(v.opcion), presentacion: v.presentacion } : p.tipo === "patapioja" ? { color: v.opcion } : { variante: v.opcion }) }; };
    const leer = () => $$("[data-linea]", caja).map(leerFila).filter((l) => l && l.cantidad > 0);
    let espera = null, turno = 0;
    const calcular = () => { clearTimeout(espera); espera = setTimeout(async () => {
      const l = leer(), yo = ++turno;
      try { const r = l.length ? await enviar("dinero/calcular", { lineas: l }) : { subtotal: 0, regalo: 0 }; if (yo !== turno || !caja.isConnected) return;
        $("[data-calculo]", caja).textContent = r.subtotal ? `A precio de la tienda: ${pesos(r.subtotal)}${r.regalo ? ` · le tocan ${r.regalo} pares de patapioja de regalo` : ""}` : "";
        if (alCambiar) alCambiar(r); } catch (e) { /* solo es una ayuda */ }
    }, 350); };
    caja.onchange = (e) => { if (e.target.dataset.l === "producto") { const x = e.target.closest("[data-linea]"); x.outerHTML = pintarFila({ producto: e.target.value, cantidad: ($("[data-l=cantidad]", x) || {}).value }); } calcular(); };
    caja.oninput = (e) => { if (e.target.dataset.l === "cantidad") calcular(); };
    caja.onclick = (e) => {
      if (e.target.closest("[data-otra-linea]")) $("[data-filas]", caja).insertAdjacentHTML("beforeend", pintarFila());
      if (e.target.closest("[data-quitar-linea]")) { e.target.closest("[data-linea]").remove(); calcular(); }
    };
    return { leer };
  }

  /* ---------- PQR (peticiones, quejas y reclamos) ---------- */
  async function vistaPQRs() {
    titulo("PQR");
    vista(`<p class="vacio">Cargando…</p>`);
    let d;
    try { d = await api("pqrs"); } catch (e) { vista(`<p class="vacio">${esc(e.message)}</p>`); return; }
    const vence = (q) => { const dias = Math.ceil((Date.parse(q.l) - Date.now()) / 86400000); return dias < 0 ? `<span class="etiqueta marca-falta">Vencida</span>` : dias <= 3 ? `<span class="etiqueta marca-falta">Vence en ${dias} d</span>` : `<span class="etiqueta">Vence ${fecha(q.l)}</span>`; };
    vista(d.pqrs.length ? `<div class="lista">${d.pqrs.map((q) => `<a class="item" href="#pqr=${encodeURIComponent(q.radicado)}">
      <span><span class="item__nombre">${esc(q.n || "Sin nombre")}</span><br><span class="item__dato">${esc(d.tipos[q.t] || q.t)} · ${esc(q.radicado)} · ${fecha(q.f)}</span></span>
      <span><span class="etiqueta ${q.e === "respondida" || q.e === "cerrada" ? "marca-ok" : ""}">${esc(d.estados[q.e] || q.e)}</span><br>${q.e === "recibida" || q.e === "en_tramite" ? vence(q) : ""}</span></a>`).join("")}</div>`
      : `<p class="vacio">No hay peticiones, quejas ni reclamos.</p>`);
  }
  async function vistaPQR(r) {
    titulo("PQR");
    vista(`<p class="vacio">Cargando…</p>`);
    let d;
    try { d = await api(`pqr?r=${encodeURIComponent(r)}`); } catch (e) { vista(`<p class="vacio">${esc(e.message)}</p>`); return; }
    const q = d.pqr, c = q.cliente || {}, cel = soloDigitos(c.celular);
    const textoWA = q.respuesta ? `Hola ${String(c.nombre || "").split(" ")[0]}, te escribimos de Ingeniero Espuelístico sobre tu solicitud ${q.radicado}:\n\n${q.respuesta}\n\nPuedes consultarla en ${location.origin}/pqr` : "";
    vista(`
      <section class="tarjeta cabeza">
        <div><span class="etiqueta">${esc(d.tipos[q.tipo] || q.tipo)}</span> <span class="etiqueta">${esc(d.estados[q.estado] || q.estado)}</span></div>
        <h2>${esc(c.nombre)}</h2>
        <small>${esc(q.radicado)} · radicada ${fechaHora(q.fecha)} · responder antes del ${fecha(q.limite, { day: "numeric", month: "long" })}</small>
        <dl class="filas">
          <div><dt>Documento</dt><dd>${esc(c.documento)}</dd></div>
          <div><dt>Celular</dt><dd>${esc(c.celular)}</dd></div>
          ${c.correo ? `<div><dt>Correo</dt><dd>${esc(c.correo)}</dd></div>` : ""}
          ${q.pedido ? `<div><dt>Pedido</dt><dd><a href="#pedido=${encodeURIComponent(q.pedido)}">${esc(q.pedido)}</a></dd></div>` : ""}
        </dl>
        <p class="transcrito">${esc(q.mensaje).replace(/\n/g, "<br>")}</p>
        ${cel ? `<div class="contacto"><a class="btn btn--wa btn--chico" href="https://wa.me/${cel}" target="_blank" rel="noopener">WhatsApp</a><a class="btn btn--borde btn--chico" href="tel:+${cel}">Llamar</a></div>` : ""}
      </section>
      <section class="tarjeta formulario">
        <h2>Respuesta</h2>
        <label>Estado<select id="pqr-estado">${Object.entries(d.estados).map(([k, t]) => `<option value="${k}" ${k === q.estado ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></label>
        <label>Respuesta al cliente (queda visible en /pqr con su radicado)<textarea id="pqr-respuesta" rows="6">${esc(q.respuesta || "")}</textarea></label>
        <button class="btn btn--azul btn--ancho" id="pqr-guardar">Guardar</button>
        ${textoWA && cel ? `<a class="btn btn--wa btn--ancho" href="https://wa.me/${cel}?text=${encodeURIComponent(textoWA)}" target="_blank" rel="noopener">Enviar la respuesta por WhatsApp</a>` : ""}
      </section>
      <section class="tarjeta"><h2>Historial</h2><ul class="linea-tiempo">${(q.historial || []).slice().reverse().map((x) => `<li>${esc(x.texto)}<small>${fechaHora(x.fecha)}</small></li>`).join("")}</ul></section>`);
    $("#pqr-guardar").onclick = async () => {
      try { await enviar("pqr", { radicado: q.radicado, estado: $("#pqr-estado").value, respuesta: $("#pqr-respuesta").value }); await cargar(); aviso("PQR actualizada"); vistaPQR(q.radicado); }
      catch (e) { aviso(e.message, 4000); }
    };
  }

  /* ---------- Más ---------- */
  function vistaMas() {
    titulo("Más");
    const fila = (href, icono, t, d, n) => `<a class="opcion-mas" href="#${href}"><span class="opcion-mas__icono">${icono}</span><span><b>${t}</b><small>${d}</small></span>${n ? `<span class="etiqueta marca-falta">${n}</span>` : ""}</a>`;
    vista(`
      <h2 class="grupo">Dinero</h2>
      <div class="grupo-mas">
        ${fila("dinero", "📈", "Ventas y ganancia", "Qué se vendió, por día, semana o mes")}
        ${fila("dinero=pagar", "🤝", "Pagar a proveedores", deuda ? `Hoy se deben ${pesos(deuda)}` : "Cuánto se le debe a cada persona")}
        ${fila("dinero=compras", "🧾", "Compras y gastos", "Cajas, cinta, publicidad…")}
        ${fila("dinero=costos", "⚙️", "Costos", "Cuánto cobra cada persona y los gastos hormiga")}
      </div>
      <h2 class="grupo">Tienda</h2>
      <div class="grupo-mas">
        ${fila("editar=nuevo", "➕", "Agregar producto", "Fotos, precios y descripción; sale en la página")}
        ${fila("nuevos", "🏷", "Productos agregados", "Borradores y publicados desde la app")}
        ${fila("stock", "📦", "Productos y stock", "Editar fotos, textos y precios; cuántas hay")}
      </div>
      <h2 class="grupo">Clientes</h2>
      <div class="grupo-mas">
        ${fila("clientes", "👥", "Clientes", "Datos, compras y notas")}
        ${fila("pqrs", "📨", "Quejas y reclamos", "Peticiones que llegan por la página", pqrAbiertas)}
      </div>`);
  }

  /* ---------- Dinero: ventas y ganancia, pagos a proveedores, compras y costos ---------- */
  let metaDinero = null;            // costos guardados, personas y productos
  const yaIntentados = new Set();   // pedidos que ya se trataron de poner en las cuentas (para no insistir)
  async function costosDinero(fresco) { if (!metaDinero || fresco) metaDinero = await api("dinero/costos"); return metaDinero; }
  const diaCol = (iso) => new Date((iso ? Date.parse(iso) : Date.now()) - 5 * 3600e3).toISOString().slice(0, 10);
  const sumarDias = (d, n) => { const x = new Date(d + "T00:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  const diaTexto = (d, op) => new Intl.DateTimeFormat("es-CO", { timeZone: "UTC", ...(op || { weekday: "short", day: "numeric", month: "short" }) }).format(new Date(d + "T00:00:00Z"));
  function rango(periodo, dia) {
    if (periodo === "dia") return [dia, dia];
    if (periodo === "mes") { const a = dia.slice(0, 8) + "01"; return [a, sumarDias(sumarDias(a, 31).slice(0, 8) + "01", -1)]; }
    const a = sumarDias(dia, -((new Date(dia + "T00:00:00Z").getUTCDay() + 6) % 7)); return [a, sumarDias(a, 6)];
  }
  const TABS_DINERO = [["ventas", "Ventas"], ["pagar", "Pagar"], ["compras", "Compras"], ["costos", "Costos"]];
  async function vistaDinero() {
    const partes = ruta().v.split("."), tab = TABS_DINERO.some(([k]) => k === partes[0]) ? partes[0] : "ventas";
    const periodo = ["dia", "semana", "mes"].includes(partes[1]) && tab !== "pagar" ? partes[1] : "semana";
    const hoy = diaCol(), dia = /^\d{4}-\d{2}-\d{2}$/.test(partes[2] || "") ? partes[2] : hoy, [desde, hasta] = rango(periodo, dia);
    titulo("Dinero");
    const cabeza = pestanas(TABS_DINERO.map(([k, t]) => [`dinero=${k}`, t, 0, k]), tab, "Dinero").replace('class="pestanas"', 'class="pestanas pestanas--4"');
    vista(`${cabeza}<div id="dinero" class="formulario"><p class="vacio">Cargando…</p></div>`);
    const caja = $("#dinero"), fallo = (e) => { if (caja.isConnected) caja.innerHTML = `<p class="vacio">${esc(e.message)}</p>`; };
    if (tab === "costos") return vistaCostos(caja).catch(fallo);
    const cambio = (d) => `#dinero=${tab}.${periodo}.${d}`, actual = hoy >= desde && hoy <= hasta;
    const etiquetaRango = periodo === "dia" ? diaTexto(desde, { weekday: "long", day: "numeric", month: "long" }) : periodo === "mes" ? diaTexto(desde, { month: "long", year: "numeric" }) : `${diaTexto(desde, { day: "numeric", month: "short" })} a ${diaTexto(hasta, { day: "numeric", month: "short" })}`;
    const navegar = `${tab === "pagar" ? "" : `<div class="filtros">${[["dia", "Día"], ["semana", "Semana"], ["mes", "Mes"]].map(([k, t]) => `<a class="filtro" href="#dinero=${tab}.${k}.${actual ? hoy : desde}" ${k === periodo ? 'aria-current="true"' : ""}>${t}</a>`).join("")}</div>`}
      <div class="periodo"><a class="btn btn--borde btn--chico" href="${cambio(sumarDias(desde, -1))}" aria-label="Anterior">←</a><span>${actual ? { dia: "Hoy", semana: "Esta semana", mes: "Este mes" }[periodo] + " · " : ""}${esc(etiquetaRango)}</span>${actual ? `<span class="btn btn--borde btn--chico" style="opacity:.35" aria-hidden="true">→</span>` : `<a class="btn btn--borde btn--chico" href="${cambio(sumarDias(hasta, 1))}" aria-label="Siguiente">→</a>`}</div>`;
    try {
      const [M, r0] = await Promise.all([costosDinero(), api(`dinero/reporte?desde=${desde}&hasta=${hasta}`)]);
      let r = r0;
      // Pedidos pagados que todavía no están en las cuentas (de antes de guardar los costos, o si falló algo)
      if (M.configurado) {
        const faltan = pedidos.filter((p) => { const d = diaCol(p.pa || p.f); return PAGADOS.includes(p.e) && d >= desde && d <= hasta && (!r.pedidos.includes(p.id) || p.ds === 2) && !yaIntentados.has(p.id); }).map((p) => p.id);
        if (faltan.length) { await ponerAlDia(faltan, (t) => { if (caja.isConnected) caja.innerHTML = `<p class="vacio">${t}</p>`; }); r = await api(`dinero/reporte?desde=${desde}&hasta=${hasta}`); }
      }
      if (!caja.isConnected) return;
      const sinCostos = M.configurado ? "" : `<section class="tarjeta revisar"><h2>Empiece por los costos</h2><p>Escriba una vez cuánto cobra cada persona. Desde ahí, cada pedido se desglosa solo y aquí ve la ganancia y cuánto pagar.</p><a class="btn btn--azul btn--ancho" href="#dinero=costos">Poner los costos</a></section>`;
      ({ ventas: pintarVentas, pagar: pintarPagar, compras: pintarCompras })[tab](caja, r, { M, navegar, sinCostos, desde, hasta, periodo, hoy });
    } catch (e) { fallo(e); }
  }
  async function ponerAlDia(ids, avisar, forzar) {
    for (let i = 0; i < ids.length; i += 5) { avisar(`Poniendo al día las cuentas… ${i} de ${ids.length} pedidos`); await enviar("dinero/recalcular", { ids: ids.slice(i, i + 5), forzar }); }
    ids.forEach((x) => yaIntentados.add(x));
    await cargar().catch(() => {});
  }
  const montos = (lista) => `<dl class="filas">${lista.map(([a, b, c]) => `<div><dt>${a}</dt><dd ${c ? `class="${c}"` : ""}>${b}</dd></div>`).join("")}</dl>`;

  function pintarVentas(caja, r, { M, navegar, sinCostos, periodo }) {
    const t = r.total, kpi = (n, x, clase) => `<div class="kpi kpi--dinero"><strong class="${clase || ""}">${n}</strong><span>${x}</span></div>`;
    const deAqui = pedidos.filter((p) => r.pedidos.includes(p.id));
    const sinCosto = deAqui.filter((p) => p.co == null);
    const max = Math.max(1, ...r.dias.map((x) => x.vendido));
    const grupos = []; // un producto con sus medidas y presentaciones debajo
    for (const x of r.productos) { let g = grupos.find((y) => y.producto === x.producto); if (!g) grupos.push(g = { ...x, cantidad: 0, valor: 0, filas: [] }); g.cantidad += x.cantidad; g.valor += x.valor; g.filas.push(x); }
    grupos.sort((a, b) => b.valor - a.valor);
    const unidades = (n, u) => `${n.toLocaleString("es-CO")} ${u ? u + (n === 1 ? "" : u === "par" || u === "unidad" ? "es" : "s") : ""}`;
    caja.innerHTML = `${navegar}${sinCostos}
      <div class="kpis">
        ${kpi(pesos(t.vendido), `Vendido en ${t.pedidos} ${t.pedidos === 1 ? "pedido" : "pedidos"}, sin envíos`)}
        ${kpi(t.conCosto || t.gastos ? pesos(t.ganancia) : "—", `Ganancia${t.conCosto < t.pedidos ? ` (${t.conCosto} de ${t.pedidos} pedidos con costo)` : ""}`, t.ganancia < 0 ? "negativo" : "positivo")}
        ${kpi(t.conCosto ? pesos(t.costo) : "—", "Costó hacerlo: proveedores y material")}
        ${kpi(pesos(t.gastos), "Otros gastos del negocio")}
      </div>
      ${sinCosto.length && M.configurado ? `<section class="tarjeta revisar"><h2>${sinCosto.length} ${sinCosto.length === 1 ? "pedido no tiene" : "pedidos no tienen"} costo completo</h2><p>No entran en la ganancia hasta que se complete.</p><div class="lista">${sinCosto.slice(0, 5).map(itemPedido).join("")}</div></section>` : ""}
      ${periodo !== "dia" && r.dias.length ? `<section class="tarjeta"><h2>Día por día</h2><div>${r.dias.map((x) => `<a class="dia" href="#dinero=ventas.dia.${x.dia}"><span>${esc(diaTexto(x.dia, { weekday: "short", day: "numeric" }))}</span><span class="dia__barra" style="width:${Math.round((x.vendido / max) * 100)}%"></span><b>${pesos(x.vendido)}</b><small>${x.pedidos} ${x.pedidos === 1 ? "pedido" : "pedidos"}${x.conCosto || x.gastos ? ` · ganancia ${pesos(x.ganancia)}${x.conCosto < x.pedidos ? " (incompleta)" : ""}` : ""}</small></a>`).join("")}</div></section>` : ""}
      <section class="tarjeta"><h2>Qué se vendió</h2>${grupos.length ? grupos.map((g) => `<div class="grupo-costo"><div class="grupo-costo__quien"><b>${esc(g.nombre)}</b><b>${pesos(g.valor)}</b></div>${g.producto ? `<div class="grupo-costo__fila"><span><b>${unidades(g.cantidad, g.unidad)}</b></span></div>` : `<div class="grupo-costo__fila"><span>Pedidos escritos como texto</span></div>`}${g.producto && (g.filas.length > 1 || g.filas[0].detalle) ? g.filas.map((x) => `<div class="grupo-costo__fila"><span>${esc(x.detalle)}: ${unidades(x.cantidad, x.unidad)}</span><span>${pesos(x.valor)}</span></div>`).join("") : ""}</div>`).join("") : `<p class="vacio">No hay ventas pagadas en estas fechas.</p>`}</section>
      ${t.pedidos && M.configurado ? `<section class="tarjeta"><h2>Cuánto le tocó a cada uno</h2>${montos([...r.personas.filter((p) => p.toca).map((p) => [esc(p.nombre), pesos(p.toca)]), ...r.materiales.map((x) => [`${esc(x.concepto)} (material propio)`, pesos(x.valor)])])}<a class="btn btn--borde btn--ancho" href="#dinero=pagar">Ver qué falta por pagar</a></section>` : ""}
      <p class="ayuda">Cuentan los pedidos pagados o ya despachados, en la fecha en que se pagaron. La ganancia no descuenta la comisión de Mercado Pago, PayPal ni Sistecrédito.</p>`;
  }

  function pintarPagar(caja, r, { M, navegar, sinCostos, desde, hasta, hoy }) {
    const conDeuda = r.personas.filter((p) => p.debe), total = conDeuda.reduce((s, p) => s + Math.max(0, p.debe), 0), corte = hasta > hoy ? hoy : hasta;
    caja.innerHTML = `${navegar}${sinCostos}
      ${M.configurado ? `<div class="kpi kpi--dinero ${total ? "kpi--alerta" : ""}"><strong>${pesos(total)}</strong><span>Por pagar en total hasta el ${esc(diaTexto(corte, { weekday: "long", day: "numeric", month: "long" }))}</span></div>` : ""}
      ${conDeuda.map((p) => `<section class="tarjeta"><div class="grupo-costo__quien"><h2>${esc(p.nombre)}</h2><h2 class="${p.debe < 0 ? "positivo" : ""}">${p.debe < 0 ? `${pesos(-p.debe)} a su favor` : pesos(p.debe)}</h2></div>
        <div>${p.filas.map((x) => `<div class="grupo-costo__fila"><span>${esc(x.concepto)}${x.cantidad ? ` · ${x.cantidad.toLocaleString("es-CO")}` : ""}</span><span>${pesos(x.valor)}</span></div>`).join("")}</div>
        ${p.filas.some((x) => x.desde < desde) ? `<p class="ayuda">Incluye lo que quedó pendiente de semanas anteriores.</p>` : ""}
        ${p.debe > 0 ? `<form class="formulario" data-pagar="${esc(p.id)}"><div class="dos"><label>Le pagué<input name="valor" inputmode="numeric" required value="${p.debe}"></label><label>Medio<select name="medio"><option>Efectivo</option><option>Nequi</option><option>Transferencia</option><option>Daviplata</option></select></label></div><button class="btn btn--verde btn--ancho" type="submit">Registrar pago</button></form>` : ""}</section>`).join("")}
      ${M.configurado && !conDeuda.length ? `<p class="vacio">No le debe nada a nadie hasta esta fecha.</p>` : ""}
      ${r.pagos.length ? `<section class="tarjeta"><h2>Pagos hechos esta semana</h2>${r.pagos.map((x) => `<div class="fila-form"><span><b>${esc((M.costos.personas.find((p) => p.id === x.persona) || {}).nombre || x.persona)}</b> · ${pesos(x.valor)}<br><span class="item__dato">${esc(diaTexto(x.dia))}${x.medio ? " · " + esc(x.medio) : ""}</span></span><button class="btn btn--borde btn--chico" data-deshacer="${x.id}">Deshacer</button></div>`).join("")}</section>` : ""}
      <p class="ayuda">Si paga menos, el resto queda pendiente. Si paga más, queda como adelanto para la próxima semana.</p>`;
    const listo = async (t) => { await cargar().catch(() => {}); aviso(t, 3500); vistaDinero(); };
    $$("[data-pagar]", caja).forEach((f) => { f.onsubmit = async (e) => {
      e.preventDefault(); const b = $("button", f), v = Number(soloDigitos(f.valor.value)), p = r.personas.find((x) => x.id === f.dataset.pagar);
      if (!confirm(`¿Registrar que le pagó ${pesos(v)} a ${p.nombre}?`)) return;
      b.disabled = true;
      try { const x = await enviar("dinero/pagar", { persona: p.id, valor: v, medio: f.medio.value, hasta: corte }); await listo(x.queda > 0 ? `Guardado. Le quedan debiendo ${pesos(x.queda)}.` : x.queda < 0 ? `Guardado. Quedan ${pesos(-x.queda)} de adelanto.` : "Pago guardado"); } catch (err) { b.disabled = false; aviso(err.message, 5000); }
    }; });
    $$("[data-deshacer]", caja).forEach((b) => { b.onclick = async () => { if (!confirm("¿Deshacer este pago? Vuelve a aparecer como pendiente.")) return; b.disabled = true; try { await enviar("dinero/deshacer-pago", { id: Number(b.dataset.deshacer) }); await listo("Pago deshecho"); } catch (e) { b.disabled = false; aviso(e.message, 5000); } }; });
  }

  function pintarCompras(caja, r, { M, navegar, hoy }) {
    const persona = (id) => (M.costos.personas.find((p) => p.id === id) || {}).nombre || "";
    caja.innerHTML = `
      <form class="tarjeta formulario" id="form-compra"><h2>Registrar una compra</h2>
        <label>Qué compró<input name="descripcion" required maxlength="120" placeholder="100 cajas, cinta, vinipel…" autocomplete="off"></label>
        <div class="dos"><label>Cuánto costó<input name="valor" inputmode="numeric" required placeholder="50000"></label><label>Fecha<input name="dia" type="date" max="${hoy}" value="${hoy}"></label></div>
        <label>Qué clase de compra es<select name="clase"><option value="material">Material para los pedidos (cajas, bolsas, cinta…)</option><option value="gasto">Gasto del negocio (publicidad, arriendo, servicios…)</option></select></label>
        <label>A quién le compró (opcional)<select name="persona"><option value="">Otro</option>${M.configurado ? M.costos.personas.map((p) => `<option value="${esc(p.id)}">${esc(p.nombre)}</option>`).join("") : ""}</select></label>
        <label class="interruptor">Ya la pagué<input type="checkbox" name="pagada" checked></label>
        <button class="btn btn--azul btn--ancho" type="submit">Guardar compra</button>
        <p class="ayuda">El material no se resta otra vez de la ganancia, porque ya va en el costo de cada pedido. Los gastos del negocio sí se restan. También puede dictarla con el micrófono: «compré cinta por 8 mil».</p></form>
      ${navegar}
      <section class="tarjeta"><div class="grupo-costo__quien"><h2>Compras</h2><h2>${pesos(r.total.compras)}</h2></div>
        ${r.compras.length ? r.compras.map((x) => `<div class="fila-form"><span><b>${esc(x.descripcion)}</b> · ${pesos(x.valor)}<br><span class="item__dato">${esc(diaTexto(x.dia))} · ${x.clase === "gasto" ? "gasto del negocio" : "material"}${x.persona ? " · " + esc(persona(x.persona)) : ""}${x.pagada ? "" : " · comprada a crédito"}</span></span><button class="btn btn--borde btn--chico" data-borrar-compra="${x.id}">Borrar</button></div>`).join("") : `<p class="vacio">No hay compras en estas fechas.</p>`}</section>`;
    const f = $("#form-compra");
    f.onsubmit = async (e) => {
      e.preventDefault(); const b = $("button", f); b.disabled = true;
      try { await enviar("dinero/compra", { descripcion: f.descripcion.value, valor: soloDigitos(f.valor.value), dia: f.dia.value, clase: f.clase.value, persona: f.persona.value, pagada: f.pagada.checked }); await cargar().catch(() => {}); aviso("Compra guardada"); vistaDinero(); } catch (err) { b.disabled = false; aviso(err.message, 5000); }
    };
    $$("[data-borrar-compra]", caja).forEach((b) => { b.onclick = async () => { if (!confirm("¿Borrar esta compra?")) return; try { await enviar("dinero/compra-borrar", { id: Number(b.dataset.borrarCompra) }); await cargar().catch(() => {}); vistaDinero(); } catch (e) { aviso(e.message, 5000); } }; });
  }

  async function vistaCostos(caja) {
    const M = await costosDinero(true), c = M.costos;
    if (!caja.isConnected) return;
    const quien = (q, extra) => `<select ${extra} aria-label="A quién se le paga"><option value="">Material propio</option>${c.personas.map((p) => `<option value="${esc(p.id)}" ${p.id === q ? "selected" : ""}>${esc(p.nombre)}</option>`).join("")}</select>`;
    const valor = (v, extra, t) => `<input ${extra} inputmode="numeric" placeholder="Valor" aria-label="${esc(t)}" value="${v ?? ""}">`;
    const filaPersona = (p = {}) => `<div class="fila-form" data-persona="${esc(p.id || "")}"><input aria-label="Nombre" maxlength="40" value="${esc(p.nombre || "")}" placeholder="Nombre"><button type="button" class="btn btn--borde btn--chico" data-fuera aria-label="Quitar">✕</button></div>`;
    const filaHormiga = (x = {}) => `<div class="fila-costo" data-hormiga><input data-h="nombre" aria-label="Gasto" placeholder="Cinta, papel…" value="${esc(x.nombre || "")}">${valor(x.valor, 'data-h="valor"', "Valor")}<button type="button" class="btn btn--borde btn--chico" data-fuera aria-label="Quitar">✕</button><select data-h="por" aria-label="Cada cuánto">${Object.entries(M.por).map(([k, t]) => `<option value="${k}" ${k === x.por ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></div>`;
    const delaSemana = () => { const [a, b] = rango("semana", diaCol()); return pedidos.filter((p) => { const d = diaCol(p.pa || p.f); return PAGADOS.includes(p.e) && d >= a && d <= b; }).map((p) => p.id); };
    caja.innerHTML = `<form class="formulario" id="form-costos">
      <p class="ayuda">Escriba lo que usted paga, no lo que cobra. Lo que deje vacío aparece como «falta» en los pedidos; si algo no cuesta, escriba 0. Los pedidos ya calculados conservan su costo aunque lo cambie aquí.</p>
      <section class="tarjeta"><h2>A quién le paga</h2><p class="ayuda">Cambie estos nombres por los de verdad.</p><div class="formulario" id="personas">${c.personas.map(filaPersona).join("")}</div><button type="button" class="btn btn--borde btn--ancho" id="otra-persona">+ Otra persona</button><p class="ayuda">Una persona nueva aparece en las listas de abajo después de guardar.</p></section>
      <section class="tarjeta"><h2>Cada producto</h2>${M.productos.map((p) => { const x = c.productos[p.id] || { persona: p.persona, opciones: {} }, op = x.opciones || {}, propias = p.tipo === "variantes" || p.tipo === "unidad-docena";
        return `<div class="grupo-costo" data-producto="${esc(p.id)}"><b>${esc(p.nombre)}</b><div class="precio-costo">${propias ? "" : valor(x.valor, "data-v", `Costo por ${p.unidad}`)}${quien(x.persona, "data-q")}</div>${propias ? "" : `<span class="item__dato">por ${esc(p.unidad)}</span>`}
          ${propias ? p.opciones.map((o) => `<label>${esc(o.nombre)}, por ${esc(p.unidad)}${valor(op[o.id], `data-op="${esc(o.id)}"`, o.nombre)}</label>`).join("") : `<details ${Object.keys(op).length ? "open" : ""}><summary>${p.tipo === "espuela" ? "Alguna medida cuesta distinto" : "Algún color cuesta distinto"}</summary><div class="dos">${p.opciones.map((o) => `<label>${esc(o.nombre)}${valor(op[o.id], `data-op="${esc(o.id)}"`, o.nombre)}</label>`).join("")}</div></details>`}</div>`; }).join("")}</section>
      <section class="tarjeta"><h2>Forrar y empacar espuelas</h2>${M.trabajos.map((t) => { const x = c.trabajos[t.id] || { persona: t.persona }; return `<div class="grupo-costo" data-trabajo="${t.id}"><b>${esc(t.nombre)}</b><div class="precio-costo">${valor(x.valor, "data-v", t.nombre)}${quien(x.persona, "data-q")}</div><span class="item__dato">${esc(t.nota)}</span></div>`; }).join("")}</section>
      <section class="tarjeta"><h2>Gastos hormiga</h2><p class="ayuda">Un valor aproximado. Ejemplo: si un rollo de cinta de $8.000 alcanza para 20 pedidos, son $400 por pedido.</p><div class="formulario" id="hormiga">${c.hormiga.map(filaHormiga).join("")}</div><button type="button" class="btn btn--borde btn--ancho" id="otra-hormiga">+ Otro gasto</button></section>
      <button class="btn btn--azul btn--ancho" type="submit">Guardar costos</button></form>
      ${M.configurado ? `<button class="btn btn--borde btn--ancho" id="recalcular-semana">Calcular otra vez los pedidos de esta semana</button>` : ""}`;
    const f = $("#form-costos"), num = (i) => (i && i.value.trim() !== "" ? soloDigitos(i.value) || "x" : null);
    $("#otra-persona").onclick = () => $("#personas").insertAdjacentHTML("beforeend", filaPersona());
    $("#otra-hormiga").onclick = () => $("#hormiga").insertAdjacentHTML("beforeend", filaHormiga());
    f.onclick = (e) => { const b = e.target.closest("[data-fuera]"); if (b) b.parentElement.remove(); };
    f.onsubmit = async (e) => {
      e.preventDefault(); const b = $("button[type=submit]", f); b.disabled = true;
      const bloque = (x) => ({ persona: $("[data-q]", x).value, valor: num($("[data-v]", x)), opciones: Object.fromEntries($$("[data-op]", x).map((i) => [i.dataset.op, num(i)])) });
      try {
        await enviar("dinero/costos", {
          personas: $$("[data-persona]", f).map((x) => ({ id: x.dataset.persona, nombre: $("input", x).value })),
          productos: Object.fromEntries($$("[data-producto]", f).map((x) => [x.dataset.producto, bloque(x)])), trabajos: Object.fromEntries($$("[data-trabajo]", f).map((x) => [x.dataset.trabajo, bloque(x)])),
          hormiga: $$("[data-hormiga]", f).map((x) => ({ nombre: $("[data-h=nombre]", x).value, valor: num($("[data-h=valor]", x)), por: $("[data-h=por]", x).value })) });
        metaDinero = null; yaIntentados.clear(); aviso("Costos guardados", 3000); scrollTo(0, 0); vistaDinero();
      } catch (err) { b.disabled = false; aviso(err.message, 7000); }
    };
    const rs = $("#recalcular-semana");
    if (rs) rs.onclick = async () => {
      const ids = delaSemana();
      if (!ids.length) { aviso("Esta semana no hay pedidos pagados."); return; }
      if (!confirm(`¿Calcular otra vez ${ids.length} pedidos de esta semana con estos costos? No cambia los que corrigió a mano ni lo que ya pagó.`)) return;
      rs.disabled = true;
      try { await ponerAlDia(ids, (t) => { rs.textContent = t; }, true); aviso("Listo"); location.hash = "dinero=ventas"; } catch (e) { rs.disabled = false; aviso(e.message, 5000); }
    };
  }

  /* ---------- Clientes ---------- */
  let textoCliente = "";
  async function vistaClientes() {
    titulo("Clientes");
    if (!clientes) {
      vista(`<p class="vacio">Cargando…</p>`);
      try { clientes = (await api("clientes")).clientes; } catch (e) { vista(`<p class="vacio">${esc(e.message)}</p>`); return; }
    }
    vista(`<div class="buscar"><input type="search" id="buscar-cliente" placeholder="Buscar por nombre, ciudad o celular" value="${esc(textoCliente)}" autocomplete="off"></div><div id="lista-clientes"></div>`);
    const pintarLista = () => {
      const q = norm(textoCliente);
      const lista = clientes.filter((c) => !q || norm(`${c.n} ${c.ci} ${c.celular}`).includes(q));
      paginar($("#lista-clientes"), "clientes", lista, (c) => `<a class="item" href="#cliente=${encodeURIComponent(c.celular)}">
        <span><span class="item__nombre">${esc(c.n || c.celular)}</span><br><span class="item__dato">${esc(c.ci || "")}${c.ci ? " · " : ""}última compra ${fecha(c.u)}</span></span>
        <span><span class="item__valor">${pesos(c.t)}</span><br><span class="etiqueta">${c.co || 0} ${c.co === 1 ? "compra" : "compras"}</span></span></a>`, clientes.length ? "Ningún cliente coincide." : "Aún no hay clientes. Se crean solos con cada compra pagada.");
    };
    $("#buscar-cliente").addEventListener("input", (e) => { textoCliente = e.target.value; paginas.clientes = 1; pintarLista(); });
    pintarLista();
  }
  async function vistaCliente(cel) {
    titulo("Cliente");
    vista(`<p class="vacio">Cargando…</p>`);
    let d;
    try { d = await api(`cliente?cel=${encodeURIComponent(cel)}`); } catch (e) { vista(`<p class="vacio">${esc(e.message)}</p>`); return; }
    const c = d.cliente, num = soloDigitos(c.celular);
    titulo(c.nombre || "Cliente");
    vista(`
      <section class="tarjeta">
        <h2>${esc(c.nombre || c.celular)}</h2>
        <dl class="filas">
          <div><dt>Celular</dt><dd>${esc(c.celular)}</dd></div>
          ${c.documento ? `<div><dt>Documento</dt><dd>${esc(c.documento)}</dd></div>` : ""}
          <div><dt>Ciudad</dt><dd>${esc([c.ciudad, c.departamento].filter(Boolean).join(", ") || "—")}</dd></div>
          ${c.direccion ? `<div><dt>Dirección</dt><dd>${esc(c.direccion)}</dd></div>` : ""}
          <div><dt>Compras</dt><dd>${c.compras || 0} · ${pesos(c.comprado)}</dd></div>
          ${c.primera ? `<div><dt>Cliente desde</dt><dd>${fecha(c.primera, { day: "numeric", month: "short", year: "numeric" })}</dd></div>` : ""}
        </dl>
        <div class="contacto"><a class="btn btn--wa btn--chico" href="https://wa.me/${num}" target="_blank" rel="noopener">WhatsApp</a><a class="btn btn--borde btn--chico" href="tel:+${num}">Llamar</a></div>
      </section>
      <section class="tarjeta"><h2>Pedidos</h2>${listaPedidos(d.pedidos, "Sin pedidos.")}</section>
      <section class="tarjeta">
        <h2>Notas</h2>
        ${(c.notas || []).length ? `<ul class="linea-tiempo">${c.notas.slice().reverse().map((n) => `<li>${esc(n.texto)}<small>${fechaHora(n.fecha)}</small></li>`).join("")}</ul>` : ""}
        ${d.cliente && d.cliente.pedidos ? `<div class="fila-form"><label>Nueva nota<input id="nota-cliente" placeholder="Ej: compra cada mes, prefiere caja"></label><button class="btn btn--azul" id="guardar-nota-cliente">Guardar</button></div>` : `<p class="vacio">Las notas se habilitan cuando el cliente tenga una compra pagada.</p>`}
      </section>`);
    const b = $("#guardar-nota-cliente");
    if (b) b.onclick = async () => {
      const t = $("#nota-cliente").value.trim(); if (!t) return;
      try { await enviar("cliente", { celular: c.celular, nota: t }); aviso("Nota guardada"); vistaCliente(c.celular); } catch (e) { aviso(e.message, 4000); }
    };
  }

  /* ---------- Stock (catálogo en vivo: existencias por opción, productos ocultos) ---------- */
  const MOTIVOS = { conteo: "Conteo (fijar cantidad)", produccion: "Producción (sumar)", venta: "Venta (restar)", devolucion: "Devolución (sumar)", ajuste: "Ajuste (+ o −)" };
  let catalogo = null;
  const estadoStock = (p) => (p.estado === "oculto" ? `<span class="etiqueta marca-falta">Oculto</span>`
    : p.stock == null ? `<span class="etiqueta">Sin conteo</span>`
    : p.stock > 0 ? `<span class="etiqueta ${p.stockBajo ? "e-por_despachar" : "marca-ok"}">${p.stockBajo ? "Bajo · " : ""}${p.stock}</span>`
    : `<span class="etiqueta e-por_despachar">Por encargo</span>`);
  async function cargarCatalogo() { catalogo = (await api("catalogo/productos")).productos; return catalogo; }
  async function vistaStock() {
    titulo("Productos y stock");
    vista(`<p class="vacio">Cargando…</p>`);
    try { await cargarCatalogo(); } catch (e) { vista(`<p class="vacio">${esc(e.message)}</p>`); return; }
    const bajos = catalogo.filter((p) => p.stockBajo && p.estado !== "oculto").length;
    vista(`
      <section class="tarjeta">
        <h2>Cómo funciona</h2>
        <p class="item__dato">Toque un producto para ver y cambiar sus fotos, textos, medidas y precios. Cargue cuántas hay de cada medida o color. Talía y la tienda lo ven en menos de un minuto. Si llega a cero, Talía ofrece hacerlo por encargo. Un producto sin conteo se comporta como siempre.</p>
        ${bajos ? `<p class="item__dato"><b>${bajos} ${bajos === 1 ? "producto está" : "productos están"} con stock bajo.</b></p>` : ""}
      </section>
      <div class="acciones"><a class="btn btn--azul btn--ancho" href="#editar=nuevo">➕ Agregar producto</a><a class="btn btn--borde btn--ancho" href="#nuevos">Productos agregados desde la app</a></div>
      <div class="lista">${catalogo.map((p) => `<a class="item" href="#producto=${encodeURIComponent(p.id)}">
        <span><span class="item__nombre">${esc(p.nombre)}</span><br><span class="item__dato">${p.opciones.length ? p.opciones.map((o) => `${esc(o.id)}: ${o.stock == null ? "—" : o.stock}`).join(" · ") : ""}</span></span>
        <span>${estadoStock(p)}</span></a>`).join("")}</div>
      <section class="tarjeta"><h2>Últimos movimientos</h2><div id="movimientos"><p class="vacio">Cargando…</p></div></section>`);
    pintarMovimientos(null);
  }
  async function pintarMovimientos(producto) {
    const caja = $("#movimientos"); if (!caja) return;
    try {
      const nombre = (id) => ((catalogo || []).find((p) => p.id === id) || {}).nombre || id;
      const movs = (await api("catalogo/movimientos")).movimientos.filter((m) => !producto || m.producto_id === producto).slice(0, 30);
      caja.innerHTML = movs.length ? `<ul class="linea-tiempo">${movs.map((m) => `<li>${producto ? "" : esc(nombre(m.producto_id)) + " · "}${m.opcion ? esc(m.opcion) + " · " : ""}${esc((MOTIVOS[m.motivo] || m.motivo).split(" (")[0])}: ${m.delta > 0 ? "+" : ""}${m.delta} → quedan ${m.queda}<small>${fechaHora(new Date(m.fecha).toISOString())}</small></li>`).join("")}</ul>`
        : `<p class="vacio">Todavía no hay movimientos.</p>`;
    } catch (e) { caja.innerHTML = `<p class="vacio">${esc(e.message)}</p>`; }
  }
  async function vistaProducto(id, quieto) {
    const y = quieto ? scrollY : 0;
    if (!quieto) titulo("Producto");
    if (!catalogo || !catalogo.some((p) => p.id === id)) {
      if (!quieto) vista(`<p class="vacio">Cargando…</p>`);
      try { await cargarCatalogo(); } catch (e) { vista(`<p class="vacio">${esc(e.message)}</p>`); return; }
    }
    const p = catalogo.find((x) => x.id === id);
    if (!p) { vista(`<p class="vacio">No encontramos ese producto.</p>`); return; }
    titulo(p.nombre);
    const opciones = p.opciones.length ? p.opciones : [{ id: "", nombre: "Producto completo", stock: p.stock }];
    vista(`
      <section class="tarjeta" id="ficha-producto">
        <div class="cabeza"><h2>${esc(p.nombre)}</h2><small>${estadoStock(p)}</small></div>
        <p class="vacio">Cargando…</p>
      </section>
      <section class="tarjeta"><h2>Fotos</h2><div id="fotos-producto"><p class="vacio">Cargando…</p></div></section>
      <section class="tarjeta">
        <h2>En la página</h2>
        <label class="interruptor" style="display:flex;justify-content:space-between;align-items:center;gap:12px">Visible en la tienda y para Talía<input type="checkbox" id="visible" ${p.estado === "oculto" ? "" : "checked"}></label>
        <div class="fila-form"><label>Días para fabricar por encargo<input id="encargo" type="number" inputmode="numeric" min="1" max="90" placeholder="Ej: 3" value="${p.encargoDias || ""}"></label><button class="btn btn--borde" id="guardar-estado">Guardar</button></div>
      </section>
      <section class="tarjeta">
        <h2>Existencias</h2>
        <dl class="filas">${opciones.map((o) => `<div><dt>${esc(o.nombre)}</dt><dd>${o.stock == null ? "Sin conteo" : o.stock}</dd></div>`).join("")}</dl>
        <form id="form-stock" class="tarjeta" style="padding:0;border:0">
          ${p.opciones.length ? `<label>${p.opciones[0].nombre.includes("líneas") ? "Medida" : "Opción"}<select id="s-opcion">${p.opciones.map((o) => `<option value="${esc(o.id)}">${esc(o.nombre)}</option>`).join("")}</select></label>` : ""}
          <label>Qué pasó<select id="s-motivo">${Object.entries(MOTIVOS).map(([k, t]) => `<option value="${k}">${esc(t)}</option>`).join("")}</select></label>
          <label>Cantidad<input id="s-cantidad" type="number" inputmode="numeric" step="1" required placeholder="Ej: 24"></label>
          <label>Avisarme cuando queden (opcional)<input id="s-umbral" type="number" inputmode="numeric" min="0" step="1" placeholder="Ej: 12"></label>
          <button class="btn btn--azul btn--ancho" type="submit">Guardar existencias</button>
        </form>
      </section>
      <section class="tarjeta"><h2>Movimientos</h2><div id="movimientos"><p class="vacio">Cargando…</p></div></section>
      <a class="btn btn--borde btn--ancho" href="#stock">← Todos los productos</a>`);
    pintarFicha(p).then(() => { if (y) scrollTo(0, y); });
    $("#guardar-estado").onclick = async () => {
      try { await enviar("catalogo/estado", { producto: p.id, estado: $("#visible").checked ? "publicado" : "oculto", encargoDias: $("#encargo").value }); aviso("Guardado"); await cargarCatalogo(); vistaProducto(p.id); } catch (e) { aviso(e.message, 4000); }
    };
    $("#visible").onchange = () => $("#guardar-estado").click();
    $("#form-stock").addEventListener("submit", async (e) => {
      e.preventDefault();
      const motivo = $("#s-motivo").value, n = Math.trunc(Number($("#s-cantidad").value));
      if (!Number.isFinite(n)) return;
      // Venta resta; producción y devolución suman; ajuste se toma con su signo; conteo fija la cantidad
      const cantidad = motivo === "venta" ? -Math.abs(n) : ["produccion", "devolucion"].includes(motivo) ? Math.abs(n) : n;
      const cuerpo = { producto: p.id, opcion: $("#s-opcion") ? $("#s-opcion").value : "", motivo, cantidad };
      if ($("#s-umbral").value !== "") cuerpo.umbral = $("#s-umbral").value;
      const b = $("#form-stock button"); b.disabled = true;
      try { const r = await enviar("catalogo/stock", cuerpo); aviso(`Listo: quedan ${r.queda}`); await cargarCatalogo(); vistaProducto(p.id); } catch (err) { aviso(err.message, 4000); b.disabled = false; }
    });
    pintarMovimientos(p.id);
  }

  // Lo mismo que ve el cliente: fotos, textos, medidas y precios
  async function pintarFicha(p) {
    const caja = $("#ficha-producto");
    let r, M;
    try { [r, M] = await Promise.all([api(`catalogo/nuevo?id=${encodeURIComponent(p.id)}`), metaNuevos || api("catalogo/nuevos")]); metaNuevos = M; } catch (e) { $(".vacio", caja).textContent = e.message; return; }
    if (!caja.isConnected) return;
    const d = r.producto.datos;
    const precios = d.tipo === "espuela" ? M.niveles.map((n) => [`${n.nombre} (desde ${n.desde} pares)`, pesos(d.precios[n.id])])
      : d.tipo === "patapioja" ? d.tramos.map((t) => [`Desde ${t.desde} pares`, `${pesos(t.precio)} el par`])
      : d.variantes.map((v) => [v.nombre, d.tipo === "unidad-docena" ? `${pesos(v.unidad)} · docena ${pesos(v.docena)}` : pesos(v.precio)]);
    caja.innerHTML = `
      <div class="cabeza"><h2>${esc(d.nombre)}</h2><small>${estadoStock(p)}${r.producto.editado ? ` <span class="etiqueta">Cambiado desde la app</span>` : ""}</small></div>
      ${r.fotos.length ? `<div class="galeria" tabindex="0" aria-label="Fotos del producto">${r.fotos.map((f, i) => `<img src="${esc(f.url)}" alt="Foto ${i + 1} de ${r.fotos.length}" loading="${i ? "lazy" : "eager"}">`).join("")}</div>${r.fotos.length > 1 ? `<p class="ayuda">Deslice para ver las ${r.fotos.length} fotos.</p>` : ""}` : ""}
      <p class="ficha__detalle">${esc(d.detalle || "")}</p>
      <p class="ficha__texto">${esc(d.descripcion || "Sin descripción.")}</p>
      <dl class="filas">
        ${d.medidas ? `<div><dt>Medidas</dt><dd>${d.medidas.join(", ")} líneas</dd></div>` : ""}
        ${d.colores ? `<div><dt>Colores</dt><dd>${esc(d.colores.map((c) => c.nombre).join(", "))}</dd></div>` : ""}
        ${d.pesoPar ? `<div><dt>Peso por par</dt><dd>${String(d.pesoPar).replace(".", ",")} g</dd></div>` : ""}
        ${d.dureza && d.dureza !== "—" ? `<div><dt>Dureza</dt><dd>${esc(d.dureza)}</dd></div>` : ""}
        ${precios.map(([a, b]) => `<div><dt>${esc(a)}</dt><dd>${b}</dd></div>`).join("")}
      </dl>
      <a class="btn btn--azul btn--ancho" href="#editar=${encodeURIComponent(p.id)}">✏️ Editar textos, medidas y precios</a>`;
    pintarFotos(p.id, $("#fotos-producto"), r);
  }

  /* ---------- Fotos de un producto (se suben a R2, reducidas en el celular) ---------- */
  function reducir(archivo, max = 1600) {
    return new Promise((ok, mal) => {
      const img = new Image(), url = URL.createObjectURL(archivo);
      img.onload = () => {
        const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
        const c = document.createElement("canvas"); c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(url);
        // WebP si el celular lo sabe hacer; si no, JPG
        c.toBlob((b) => (b && b.type === "image/webp" ? ok(b) : c.toBlob((j) => (j ? ok(j) : mal(new Error("No se pudo preparar la foto"))), "image/jpeg", 0.85)), "image/webp", 0.85);
      };
      img.onerror = () => { URL.revokeObjectURL(url); mal(new Error("Ese archivo no es una foto que se pueda abrir")); };
      img.src = url;
    });
  }
  async function subirFoto(id, archivo, reemplaza = "") {
    const b = await reducir(archivo);
    const r = await fetch(`/api/admin/catalogo/foto?producto=${encodeURIComponent(id)}${reemplaza ? `&reemplaza=${encodeURIComponent(reemplaza)}` : ""}`, { method: "POST", credentials: "same-origin", headers: { "Content-Type": b.type }, body: b });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) throw new Error(d.error || `Error ${r.status}`);
  }
  async function pintarFotos(id, caja, datos) {
    if (!caja) return;
    let r = datos;
    if (!r) try { r = await api(`catalogo/nuevo?id=${encodeURIComponent(id)}`); } catch (e) { caja.innerHTML = `<p class="vacio">${esc(e.message)}</p>`; return; }
    const fotos = r.fotos || [], urls = fotos.map((f) => f.url);
    // Después de cada cambio se vuelve a pintar todo, también las fotos de la ficha
    const refrescar = () => { catalogo = null; if (ruta().k === "producto") vistaProducto(id, true); else pintarFotos(id, caja); };
    const mover = (i, a) => { const o = urls.slice(); o.splice(a, 0, o.splice(i, 1)[0]); return o; };
    caja.innerHTML = `
      ${fotos.length ? `<p class="ayuda">La primera es la que sale en la lista de la tienda.</p><div class="fotos">${fotos.map((f, i) => `<div class="foto">
        <img src="${esc(f.url)}" alt="Foto ${i + 1}" loading="lazy">
        <div class="foto__orden"><button class="btn btn--borde btn--chico" data-mover="${i},${i - 1}" ${i ? "" : "disabled"} aria-label="Mover antes">←</button><span>${i + 1}</span><button class="btn btn--borde btn--chico" data-mover="${i},${i + 1}" ${i < fotos.length - 1 ? "" : "disabled"} aria-label="Mover después">→</button></div>
        ${i ? `<button class="btn btn--borde btn--chico" data-mover="${i},0">Poner de primera</button>` : `<span class="etiqueta marca-ok foto__principal">Principal</span>`}
        <label class="btn btn--borde btn--chico">Cambiar<input type="file" accept="image/*" hidden data-cambiar="${i}"></label>
        <button class="btn btn--peligro btn--chico" data-borrar="${i}">Borrar</button></div>`).join("")}</div>`
        : `<p class="vacio">Todavía no tiene fotos.</p>`}
      <label class="btn btn--azul btn--ancho">📷 Agregar fotos<input type="file" accept="image/*" multiple hidden id="subir-fotos"></label>
      ${r.faltanOriginales ? `<button class="btn btn--texto btn--ancho" id="fotos-originales">Traer de vuelta las ${r.faltanOriginales} fotos originales que faltan</button>` : ""}
      <p class="item__dato" id="estado-fotos" role="status"></p>`;
    const hacer = async (boton, f) => { boton.disabled = true; try { await f(); aviso("Listo. En un minuto se ve en la página.", 3000); refrescar(); } catch (e) { boton.disabled = false; aviso(e.message, 5000); } };
    $$("[data-borrar]", caja).forEach((b) => { b.onclick = () => { if (confirm("¿Borrar esta foto del producto?")) hacer(b, () => enviar("catalogo/foto-borrar", { producto: id, url: urls[b.dataset.borrar] })); }; });
    $$("[data-mover]", caja).forEach((b) => { b.onclick = () => hacer(b, () => enviar("catalogo/foto-orden", { producto: id, urls: mover(...b.dataset.mover.split(",").map(Number)) })); });
    $$("[data-cambiar]", caja).forEach((x) => { x.onchange = () => { if (!x.files[0]) return; $("#estado-fotos", caja).textContent = "Subiendo la foto nueva…"; hacer(x, () => subirFoto(id, x.files[0], urls[x.dataset.cambiar])); }; });
    const fo = $("#fotos-originales", caja);
    if (fo) fo.onclick = () => hacer(fo, () => enviar("catalogo/fotos-originales", { id }));
    $("#subir-fotos", caja).onchange = async (e) => {
      const archivos = [...e.target.files]; let hechas = 0;
      for (const a of archivos) {
        $("#estado-fotos", caja).textContent = `Subiendo ${hechas + 1} de ${archivos.length}…`;
        try { await subirFoto(id, a); hechas++; } catch (err) { aviso(err.message, 5000); }
      }
      if (hechas) aviso(`${hechas} ${hechas === 1 ? "foto subida" : "fotos subidas"}`);
      refrescar();
    };
  }

  /* ---------- Productos creados en la app ---------- */
  let metaNuevos = null;
  const ESTADO_NUEVO = { borrador: `<span class="etiqueta">Borrador</span>`, publicado: `<span class="etiqueta marca-ok">Publicado</span>`, oculto: `<span class="etiqueta marca-falta">Oculto</span>` };
  async function vistaNuevos() {
    titulo("Productos agregados");
    vista(`<p class="vacio">Cargando…</p>`);
    let d; try { d = await api("catalogo/nuevos"); metaNuevos = d; } catch (e) { vista(`<p class="vacio">${esc(e.message)}</p>`); return; }
    vista(`
      <a class="btn btn--azul btn--ancho" href="#editar=nuevo">➕ Agregar producto</a>
      ${d.productos.length ? `<div class="lista">${d.productos.map((p) => `<a class="item" href="#editar=${encodeURIComponent(p.id)}">
        <span><span class="item__nombre">${esc(p.datos.nombre)}</span><br><span class="item__dato">${esc(d.tipos[p.datos.tipo] || p.datos.tipo)}${p.foto ? "" : " · sin fotos"}</span></span>
        <span>${ESTADO_NUEVO[p.estado] || esc(p.estado)}</span></a>`).join("")}</div>` : `<p class="vacio">Todavía no ha creado productos desde la app.</p>`}
      <a class="btn btn--borde btn--ancho" href="#stock">← Stock</a>`);
  }
  function filaOpcion(tipo, v = {}) {
    const precio = tipo === "unidad-docena"
      ? `<label>Precio por ${"unidad"}<input data-k="unidad" type="number" inputmode="numeric" min="100" value="${v.unidad ?? ""}"></label><label>Precio por docena<input data-k="docena" type="number" inputmode="numeric" min="100" value="${v.docena ?? ""}"></label>`
      : `<label>Precio (pesos)<input data-k="precio" type="number" inputmode="numeric" min="100" value="${v.precio ?? ""}"></label>`;
    return `<div class="tarjeta opcion" style="gap:8px"><label>Nombre de la opción<input data-k="nombre" value="${esc(v.nombre || "")}" placeholder="Ej: Frasco 100 ml"></label>
      <div class="acciones"><label>Peso (gramos)<input data-k="peso" type="number" inputmode="decimal" min="1" value="${v.peso ?? ""}"></label>${precio}</div>
      <input data-k="id" type="hidden" value="${esc(v.id || "")}"><label>Nota (opcional)<input data-k="nota" maxlength="120" value="${esc(v.nota || "")}"></label><button type="button" class="btn btn--borde btn--chico" data-quitar>Quitar opción</button></div>`;
  }
  async function vistaEditar(id) {
    const nuevo = id === "nuevo";
    titulo(nuevo ? "Agregar producto" : "Editar producto");
    vista(`<p class="vacio">Cargando…</p>`);
    let p = null, estado = "borrador", fijo = false, editado = false;
    try {
      if (!metaNuevos) metaNuevos = await api("catalogo/nuevos");
      if (!nuevo) { const r = await api(`catalogo/nuevo?id=${encodeURIComponent(id)}`); p = r.producto.datos; estado = r.producto.estado; fijo = Boolean(r.producto.fijo); editado = Boolean(r.producto.editado); }
    } catch (e) { vista(`<p class="vacio">${esc(e.message)}</p>`); return; }
    const M = metaNuevos, d = p || { tipo: "variantes", variantes: [{}] };
    vista(`
      ${nuevo ? "" : `<section class="tarjeta"><div class="cabeza"><h2>${esc(d.nombre)}</h2><small>${ESTADO_NUEVO[estado]}</small></div>${fijo ? `<p class="ayuda">Lo que guarde aquí se ve en la página, lo cobra la tienda y lo cotiza ${esc(asistente)} en cerca de un minuto. Los pedidos ya hechos no cambian.</p>` : ""}</section>`}
      <form class="tarjeta" id="form-producto">
        <label>Nombre<input name="nombre" required maxlength="80" value="${esc(d.nombre || "")}" placeholder="Ej: Espuela roja reforzada"></label>
        <label>Tipo de precio<select name="tipo" ${nuevo ? "" : "disabled"}>${Object.entries(d.tipo === "patapioja" ? { patapioja: "Por par, según la cantidad" } : M.tipos).map(([k, t]) => `<option value="${k}" ${d.tipo === k ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></label>
        <div id="campos-tipo"></div>
        <div class="con-ia">
          <label>Cuéntele a la IA cómo es (opcional)<textarea name="notas" rows="2" maxlength="600" placeholder="Ej: metálica, sirve para gallos de 4 libras, la hacemos en el taller"></textarea></label>
          <button class="btn btn--borde btn--ancho" type="button" id="describir">✨ Escribir la descripción con IA</button>
        </div>
        <label>Detalle corto (debajo del nombre)<input name="detalle" maxlength="120" value="${esc(d.detalle || "")}"></label>
        <label>Descripción<textarea name="descripcion" rows="5" maxlength="1500">${esc(d.descripcion || "")}</textarea></label>
        ${nuevo ? `<label>Fotos<input type="file" accept="image/*" multiple id="fotos-nuevas"></label>
        <button class="btn btn--verde btn--ancho" type="submit" value="publicar">Publicar en la página</button>
        <button class="btn btn--borde btn--ancho" type="submit">Guardar como borrador</button>` : `<button class="btn btn--azul btn--ancho" type="submit">Guardar cambios</button>`}
        <p class="ayuda" id="avance-producto" role="status"></p>
      </form>
      ${nuevo ? "" : `<section class="tarjeta"><h2>Fotos</h2><div id="fotos-producto"></div></section>`}
      ${editado ? `<button class="btn btn--peligro btn--ancho" id="restaurar">Volver a los datos originales</button>` : ""}
      ${nuevo || fijo ? "" : `
      <section class="tarjeta"><h2>Publicación</h2>
        <p class="item__dato">Al publicar, el producto aparece en la tienda y Talía lo ofrece en menos de un minuto. Necesita al menos una foto.</p>
        <div class="acciones">
          ${estado !== "publicado" ? `<button class="btn btn--verde btn--ancho" data-estado="publicado">Publicar</button>` : `<button class="btn btn--borde" data-estado="oculto">Ocultar</button><a class="btn btn--borde" href="#producto=${encodeURIComponent(id)}">Stock</a>`}
          ${estado === "oculto" ? `<button class="btn btn--borde btn--ancho" data-estado="borrador">Pasar a borrador</button>` : ""}
        </div></section>`}
      <a class="btn btn--borde btn--ancho" href="#${fijo ? `producto=${encodeURIComponent(id)}` : "nuevos"}">← ${fijo ? "Volver al producto" : "Productos agregados"}</a>`);
    if (editado) $("#restaurar").onclick = async () => {
      if (!confirm("¿Volver al nombre, textos, medidas y precios que tenía al principio? Las fotos no cambian.")) return;
      try { await enviar("catalogo/restaurar", { id }); catalogo = null; aviso("Listo: quedó como al principio", 3500); vistaEditar(id); } catch (e) { aviso(e.message, 5000); }
    };
    const f = $("#form-producto");
    const pintarCampos = () => {
      const tipo = f.tipo.value, c = $("#campos-tipo");
      if (tipo === "espuela") {
        c.innerHTML = `<div class="tarjeta" style="gap:8px">
          <label>Medidas en líneas, separadas por coma (válidas: ${M.medidas.join(", ")})<input name="medidas" value="${esc((d.medidas || []).join(", "))}" placeholder="35, 38, 40, 42"></label>
          <div class="acciones"><label>Peso por par (gramos)<input name="pesoPar" type="number" inputmode="decimal" step="0.1" value="${d.pesoPar ?? ""}"></label><label>Color<input name="color" type="color" value="${esc(d.color || "#F2B705")}"></label></div>
          <label>Dureza (opcional)<input name="dureza" value="${esc(d.dureza && d.dureza !== "—" ? d.dureza : "")}" placeholder="Ej: Extrema"></label>
          <p class="item__dato">Precio por par en bolsa, según el total de pares del pedido:</p>
          <div class="acciones">${M.niveles.map((n) => `<label>${esc(n.nombre)} (${n.desde}+)<input name="precio_${n.id}" type="number" inputmode="numeric" min="100" value="${(d.precios || {})[n.id] ?? ""}"></label>`).join("")}</div></div>`;
      } else if (tipo === "patapioja") {
        const color = (x = {}) => `<div class="fila-costo" data-color><input data-k="nombre" aria-label="Color" placeholder="Color" value="${esc(x.nombre || "")}"><input data-k="nota" class="ancho" aria-label="Nota del color" placeholder="Nota (opcional)" value="${esc(x.nota || "")}"><input data-k="id" type="hidden" value="${esc(x.id || "")}"><button type="button" class="btn btn--borde btn--chico" data-fuera aria-label="Quitar">✕</button></div>`;
        const tramo = (x = {}) => `<div class="fila-costo" data-tramo><input data-k="desde" inputmode="numeric" aria-label="Desde cuántos pares" placeholder="Desde (pares)" value="${x.desde ?? ""}"><input data-k="precio" inputmode="decimal" aria-label="Precio por par" placeholder="Precio por par" value="${x.precio ?? ""}"><button type="button" class="btn btn--borde btn--chico" data-fuera aria-label="Quitar">✕</button></div>`;
        c.innerHTML = `<label>Peso por par (gramos)<input name="pesoPar" type="number" inputmode="decimal" step="0.01" value="${d.pesoPar ?? ""}"></label>
          <label>Dureza (opcional)<input name="dureza" value="${esc(d.dureza && d.dureza !== "—" ? d.dureza : "")}"></label>
          <b>Colores</b><div class="formulario" id="colores">${(d.colores || []).map(color).join("")}</div><button type="button" class="btn btn--borde btn--ancho" id="otro-color">+ Otro color</button>
          <b>Precio por par según la cantidad</b><div class="formulario" id="tramos">${(d.tramos || []).map(tramo).join("")}</div><button type="button" class="btn btn--borde btn--ancho" id="otro-tramo">+ Otro precio</button>`;
        $("#otro-color").onclick = () => $("#colores").insertAdjacentHTML("beforeend", color());
        $("#otro-tramo").onclick = () => $("#tramos").insertAdjacentHTML("beforeend", tramo());
        c.onclick = (e) => { if (e.target.closest("[data-fuera]")) e.target.closest(".fila-costo").remove(); };
      } else {
        c.innerHTML = `${tipo === "variantes" ? `<label>Cómo se llaman las opciones<input name="etiquetaVariante" value="${esc(d.etiquetaVariante || "")}" placeholder="Ej: Tamaño, Ancho, Color"></label>`
          : `<label>Se vende por<select name="unidad"><option value="par" ${d.unidad !== "barra" ? "selected" : ""}>Par</option><option value="barra" ${d.unidad === "barra" ? "selected" : ""}>Barra</option></select></label>`}
          <div id="opciones">${(d.tipo === tipo && d.variantes && d.variantes.length ? d.variantes : [{}]).map((v) => filaOpcion(tipo, v)).join("")}</div>
          <button type="button" class="btn btn--borde btn--ancho" id="agregar-opcion">+ Agregar opción</button>`;
        $("#agregar-opcion").onclick = () => $("#opciones").insertAdjacentHTML("beforeend", filaOpcion(tipo));
        $("#opciones").onclick = (e) => { if (e.target.matches("[data-quitar]") && $$(".opcion").length > 1) e.target.closest(".opcion").remove(); };
      }
    };
    f.tipo.onchange = pintarCampos; pintarCampos();
    const leerDatos = () => {
      const tipo = f.tipo.value, datos = { nombre: f.nombre.value, tipo, detalle: f.detalle.value, descripcion: f.descripcion.value };
      if (tipo === "espuela") {
        Object.assign(datos, { medidas: f.medidas.value, pesoPar: Number(f.pesoPar.value), color: f.color.value, dureza: f.dureza.value, precios: Object.fromEntries(M.niveles.map((n) => [n.id, Number(f["precio_" + n.id].value)])) });
      } else if (tipo === "patapioja") {
        const filas = (q) => $$(q).map((o) => Object.fromEntries($$("[data-k]", o).map((i) => [i.dataset.k, i.value.trim()])));
        Object.assign(datos, { pesoPar: Number(f.pesoPar.value), dureza: f.dureza.value, colores: filas("[data-color]").filter((x) => x.nombre), tramos: filas("[data-tramo]").filter((x) => x.desde || x.precio).map((x) => ({ desde: Number(x.desde), precio: Number(x.precio.replace(",", ".")) })) });
      } else {
        if (d.dureza && d.dureza !== "—") datos.dureza = d.dureza;
        if (tipo === "variantes") datos.etiquetaVariante = f.etiquetaVariante.value; else datos.unidad = f.unidad.value;
        datos.variantes = $$(".opcion").map((o) => Object.fromEntries($$("[data-k]", o).map((i) => [i.dataset.k, i.type === "number" ? Number(i.value) : i.value])));
      }
      return datos;
    };
    $("#describir").onclick = async (e) => {
      const b = e.target, t = b.textContent; b.disabled = true; b.textContent = "Escribiendo…";
      try {
        const r = await enviar("catalogo/describir", { id: nuevo ? undefined : id, datos: leerDatos(), notas: f.notas.value });
        f.descripcion.value = r.descripcion; if (r.detalle) f.detalle.value = r.detalle;
        aviso("Lista. Léala y corrija lo que haga falta.", 3500);
      } catch (err) { aviso(err.message, 6000); }
      b.disabled = false; b.textContent = t;
    };
    f.addEventListener("submit", async (e) => {
      e.preventDefault();
      const publicar = Boolean(e.submitter && e.submitter.value === "publicar");
      const fotos = nuevo ? [...$("#fotos-nuevas").files] : [];
      if (publicar && !fotos.length) { aviso("Agregue al menos una foto para publicarlo.", 4000); return; }
      const botones = $$("button[type=submit]", f), avance = $("#avance-producto");
      botones.forEach((b) => { b.disabled = true; });
      let creado = "";
      try {
        const r = await enviar("catalogo/nuevo", { id: nuevo ? undefined : id, datos: leerDatos() });
        catalogo = null; metaNuevos = null;
        if (!nuevo) { aviso(fijo ? "Guardado. En un minuto se ve en la página." : "Guardado", 3500); vistaEditar(id); return; }
        creado = r.id;
        for (let i = 0; i < fotos.length; i++) { avance.textContent = `Subiendo foto ${i + 1} de ${fotos.length}…`; await subirFoto(creado, fotos[i]); }
        if (publicar) { avance.textContent = "Publicando…"; await enviar("catalogo/publicar", { id: creado, estado: "publicado" }); }
        aviso(publicar ? "¡Publicado! En un minuto está en la página." : "Borrador guardado", 4000);
      } catch (err) {
        aviso(creado ? `Quedó guardado como borrador, pero faltó terminar: ${err.message}` : err.message, 7000);
        botones.forEach((b) => { b.disabled = false; }); avance.textContent = "";
      }
      if (creado) location.hash = `#editar=${encodeURIComponent(creado)}`; // ya existe: no se crea dos veces
    });
    if (!nuevo) {
      pintarFotos(id, $("#fotos-producto"));
      $$("[data-estado]").forEach((b) => b.onclick = async () => {
        try { await enviar("catalogo/publicar", { id, estado: b.dataset.estado }); aviso(b.dataset.estado === "publicado" ? "¡Publicado! Ya está en la tienda y Talía lo conoce." : "Listo", 4000); catalogo = null; metaNuevos = null; vistaEditar(id); }
        catch (err) { aviso(err.message, 6000); }
      });
    }
  }

  /* ---------- Nuevo pedido (ventas por WhatsApp, en persona, etc.) ---------- */
  function vistaNuevo() {
    titulo("Nuevo pedido");
    vista(`
      <form class="tarjeta formulario" id="form-nuevo">
        <label>Celular<input name="celular" inputmode="tel" placeholder="3001234567" autocomplete="off"></label>
        <button class="btn btn--borde btn--ancho" type="button" id="traer-chat">✨ Llenarlo leyendo el chat de WhatsApp</button>
        <label>Cliente<input name="nombre" required autocomplete="off"></label>
        <div class="dos"><label>Ciudad<input name="ciudad"></label><label>Departamento<input name="departamento"></label></div>
        <label>Dirección (opcional)<input name="direccion"></label>
        <div class="campo"><b>Productos</b><div id="lineas-nuevo"></div></div>
        <details><summary>Lleva algo que no está en la lista</summary><label>Otros productos (uno por línea)<textarea name="productos" rows="2" placeholder="Placas NFC, 50 unidades"></textarea></label></details>
        <label class="interruptor" id="caja-regalo" hidden><span></span><input type="checkbox" name="regalo" checked></label>
        <div class="dos"><label>Valor total<input name="total" inputmode="numeric" required placeholder="850000"></label><label>De eso, envío<input name="envio" inputmode="numeric" placeholder="0"></label></div>
        <div class="dos"><label>Estado<select name="etapa"><option value="por_pagar">Por pagar</option><option value="por_despachar">Pagado, por despachar</option><option value="despachado">Ya despachado</option><option value="entregado">Ya entregado</option></select></label>
        <label>Medio de pago<select name="medio"><option>Transferencia</option><option>Nequi</option><option>Daviplata</option><option>Efectivo</option><option>Bancolombia</option><option>PayPal</option><option>Sistecrédito</option><option>Western Union</option></select></label></div>
        <label>Nota (opcional)<input name="nota"></label>
        <p class="error" id="error-nuevo" role="alert"></p>
        <button class="btn btn--azul btn--ancho" type="submit">Crear pedido</button>
      </form>`);
    const fn = $("#form-nuevo");
    // El valor se llena solo con los precios de la tienda, hasta que usted escriba otro
    let editor = null, propio = false, subtotal = 0;
    const ponerTotal = () => { if (!propio) fn.total.value = subtotal ? subtotal + Number(soloDigitos(fn.envio.value)) : ""; };
    fn.total.oninput = () => { propio = Boolean(fn.total.value); }; fn.envio.oninput = ponerTotal;
    editorLineas($("#lineas-nuevo"), [], (r) => { subtotal = r.subtotal; ponerTotal(); $("#caja-regalo").hidden = !r.regalo; $("#caja-regalo span").textContent = `Va con ${r.regalo} pares de patapioja de regalo`; }).then((e) => { editor = e; });
    $("#traer-chat").onclick = (e) => { if (soloDigitos(fn.celular.value).length < 7) { aviso("Escriba primero el celular del cliente."); fn.celular.focus(); return; } pedidoDeChat(e.target, { celular: fn.celular.value }); };
    // Cliente conocido: con el celular se llenan solos los datos que estén vacíos
    fn.celular.onchange = async () => {
      if (soloDigitos(fn.celular.value).length < 10) return;
      try { const c = (await api(`cliente?cel=${encodeURIComponent(fn.celular.value)}`)).cliente; for (const k of ["nombre", "ciudad", "departamento", "direccion"]) if (!fn[k].value && c[k]) fn[k].value = c[k]; } catch (x) { /* cliente nuevo */ }
    };
    $("#form-nuevo").onsubmit = async (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.target));
      try {
        const d = await enviar("nuevo", {
          cliente: { nombre: f.nombre, celular: f.celular, ciudad: f.ciudad, departamento: f.departamento, direccion: f.direccion },
          lineas: editor ? editor.leer() : [], regalo: Boolean(f.regalo), productos: f.productos, total: soloDigitos(f.total), envio: soloDigitos(f.envio), etapa: f.etapa, medio: f.medio,
          nota: f.nota, canal: "whatsapp",
        });
        await cargar(); clientes = null; aviso("Pedido creado"); location.hash = `pedido=${encodeURIComponent(d.pedido.id)}`;
      } catch (err) { $("#error-nuevo").textContent = err.message; }
    };
  }

  /* ---------- Notas de voz ---------- */
  const hoja = $("#hoja-voz");
  let grabadora = null, partes = [], flujo = null, inicio = 0, reloj = null;
  function abrirVoz() { hoja.hidden = false; $("#voz-grabar").hidden = false; $("#voz-resultado").hidden = true; $("#voz-estado").textContent = "Toca el micrófono y habla. Toca otra vez para terminar."; }
  function cerrarVoz() { detener(true); hoja.hidden = true; }
  $("#boton-voz").addEventListener("click", abrirVoz);
  hoja.addEventListener("click", (e) => { if (e.target === hoja || e.target.closest("[data-cerrar-hoja]")) cerrarVoz(); });

  $("#voz-boton").addEventListener("click", () => (grabadora && grabadora.state === "recording" ? detener(false) : grabar()));
  async function grabar() {
    if (!navigator.mediaDevices || !window.MediaRecorder) { $("#voz-estado").textContent = "Este navegador no permite grabar. Escríbelo abajo."; return; }
    try { flujo = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
    catch (e) { $("#voz-estado").textContent = "Necesito permiso para usar el micrófono. Revísalo en los ajustes del navegador."; return; }
    partes = [];
    const tipo = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"].find((t) => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t));
    grabadora = new MediaRecorder(flujo, tipo ? { mimeType: tipo } : undefined);
    grabadora.ondataavailable = (e) => { if (e.data && e.data.size) partes.push(e.data); };
    grabadora.onstop = () => { flujo.getTracks().forEach((t) => t.stop()); if (!grabadora.cancelada) procesarAudio(new Blob(partes, { type: grabadora.mimeType || "audio/webm" })); };
    grabadora.start();
    inicio = Date.now();
    $("#voz-boton").classList.add("grabando");
    $("#voz-boton").setAttribute("aria-label", "Terminar de grabar");
    const tic = () => {
      const s = Math.floor((Date.now() - inicio) / 1000);
      $("#voz-estado").textContent = `Grabando… ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} · toca para terminar`;
      if (s >= 150) detener(false);
    };
    tic(); reloj = setInterval(tic, 500);
  }
  function detener(cancelar) {
    clearInterval(reloj);
    $("#voz-boton").classList.remove("grabando");
    $("#voz-boton").setAttribute("aria-label", "Empezar a grabar");
    if (grabadora && grabadora.state === "recording") { grabadora.cancelada = cancelar; grabadora.stop(); }
  }

  // Se convierte a WAV (16 kHz, mono): lo entiende el reconocedor de voz sin importar el celular
  async function aWav(blob) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    const datos = await ctx.decodeAudioData(await blob.arrayBuffer());
    ctx.close && ctx.close();
    const tasa = 16000;
    const off = new OfflineAudioContext(1, Math.ceil(datos.duration * tasa), tasa);
    const fuente = off.createBufferSource(); fuente.buffer = datos; fuente.connect(off.destination); fuente.start();
    const pcm = (await off.startRendering()).getChannelData(0);
    const buf = new ArrayBuffer(44 + pcm.length * 2), v = new DataView(buf);
    const t = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    t(0, "RIFF"); v.setUint32(4, 36 + pcm.length * 2, true); t(8, "WAVE"); t(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, tasa, true); v.setUint32(28, tasa * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); t(36, "data"); v.setUint32(40, pcm.length * 2, true);
    for (let i = 0; i < pcm.length; i++) { const x = Math.max(-1, Math.min(1, pcm[i])); v.setInt16(44 + i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true); }
    return new Blob([buf], { type: "audio/wav" });
  }

  async function procesarAudio(blob) {
    $("#voz-estado").textContent = "Escuchando lo que dijiste…";
    let cuerpo = blob;
    try { cuerpo = await aWav(blob); } catch (e) { /* si no se puede convertir, se envía tal cual */ }
    try {
      const r = await fetch("/api/admin/voz", { method: "POST", credentials: "same-origin", headers: { "Content-Type": cuerpo.type || "audio/webm" }, body: cuerpo });
      const d = await r.json().catch(() => ({ ok: false, error: "Respuesta inválida" }));
      if (r.status === 401) { cerrarVoz(); mostrarEntrada(); return; }
      if (!d.ok) throw new Error(d.error);
      mostrarPropuesta(d);
    } catch (e) { $("#voz-estado").textContent = e.message || "No se pudo procesar el audio."; }
  }
  $("#voz-enviar-texto").addEventListener("click", async () => {
    const texto = $("#voz-escrito").value.trim(); if (!texto) return;
    $("#voz-estado").textContent = "Interpretando…";
    try { mostrarPropuesta(await enviar("voz", { texto })); } catch (e) { $("#voz-estado").textContent = e.message; }
  });

  function mostrarPropuesta(d) {
    $("#voz-grabar").hidden = true;
    const caja = $("#voz-resultado"); caja.hidden = false;
    caja.innerHTML = `
      <p class="transcrito">«${esc(d.texto)}»</p>
      ${d.acciones.length ? `<p class="propuesta__titulo">Esto es lo que voy a hacer:</p>
        <div class="lista">${d.acciones.map((a, i) => `<label class="propuesta"><input type="checkbox" data-i="${i}" checked><span>${esc(a.descripcion)}</span></label>`).join("")}</div>
        <button class="btn btn--verde btn--ancho" id="aplicar">Confirmar y guardar</button>` : ""}
      ${d.dudas ? `<p class="dudas">${esc(d.dudas)}</p>` : ""}
      <button class="btn btn--borde btn--ancho" id="otra-nota">${d.acciones.length ? "Grabar de nuevo" : "Intentar de nuevo"}</button>`;
    $("#otra-nota").onclick = abrirVoz;
    const b = $("#aplicar");
    if (b) b.onclick = async () => {
      const elegidas = $$("input[data-i]", caja).filter((x) => x.checked).map((x) => d.acciones[Number(x.dataset.i)]);
      if (!elegidas.length) return;
      b.disabled = true; b.textContent = "Guardando…";
      try {
        const r = await enviar("aplicar", { acciones: elegidas });
        const malas = r.resultados.filter((x) => !x.ok);
        await cargar(); clientes = null;
        cerrarVoz();
        r.resultados.filter((x) => x.ok && x.whatsapp && x.pedido).forEach((x) => { resultadoGuia[x.pedido] = x.whatsapp; });
        const sinWA = r.resultados.filter((x) => x.whatsapp && !x.whatsapp.enviado).length;
        aviso(malas.length ? `Guardé ${r.resultados.length - malas.length}; ${malas.length} con error: ${malas[0].error}` : `Listo: ${r.resultados.length} ${r.resultados.length === 1 ? "cambio guardado" : "cambios guardados"}${sinWA ? ` · ${sinWA} guía(s) no salieron solas por WhatsApp` : ""}`, 4500);
        const unico = r.resultados.length === 1 && r.resultados[0].pedido;
        if (unico) location.hash = `pedido=${encodeURIComponent(unico)}`; else pintar();
      } catch (e) { b.disabled = false; b.textContent = "Confirmar y guardar"; aviso(e.message, 4000); }
    };
  }

  iniciar();
})();
