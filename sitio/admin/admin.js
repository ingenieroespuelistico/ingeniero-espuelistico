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
    ETAPAS = d.etapas; pedidos = d.pedidos; pqrAbiertas = d.pqrAbiertas || 0; bandeja = d.bandeja || []; asistente = d.asistente || asistente;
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
    const seccion = { pedido: "pedidos", nuevo: "pedidos", clientes: "mas", cliente: "mas", pqrs: "mas", pqr: "mas", stock: "mas", producto: "mas", nuevos: "mas", editar: "mas" }[k] || k;
    $("#vista").onclick = null; seleccion = null;
    pintarNumeros();
    $$(".menu a").forEach((a) => { if (a.dataset.seccion === seccion) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current"); });
    const vistas = { hoy: vistaHoy, chats: vistaChats, mas: vistaMas, pedidos: vistaPedidos, pedido: () => vistaPedido(v), clientes: vistaClientes, cliente: () => vistaCliente(v), nuevo: vistaNuevo, pqrs: vistaPQRs, pqr: () => vistaPQR(v), stock: vistaStock, producto: () => vistaProducto(v), nuevos: vistaNuevos, editar: () => vistaEditar(v) };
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
        ${pqrAbiertas ? kpi("pqrs", pqrAbiertas, "Quejas y reclamos por responder (máximo 15 días hábiles)", true) : ""}
      </div>
      <section class="tarjeta">
        <h2>${esc(fecha(new Date().toISOString(), { month: "long", year: "numeric" }))}</h2>
        <div class="mes">
          <div><b>${delMes.length}</b><small>pedidos pagados</small></div>
          <div><b>${pesos(ventas)}</b><small>vendido</small></div>
          <div><b>${conCosto.length ? pesos(ganancia) : "—"}</b><small>ganancia${conCosto.length < delMes.length ? ` (${conCosto.length} de ${delMes.length} con costo)` : ""}</small></div>
        </div>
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
            ${manual ? `<label>Productos (uno por línea)<textarea name="productos" rows="4" required>${esc((p.productos || []).join("\n"))}</textarea></label>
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
        <div class="fila-form"><label>Lo que te costó este pedido<input id="campo-costo" inputmode="numeric" placeholder="Ej: 180000" value="${p.costo != null ? esc(p.costo) : ""}"></label><button class="btn btn--azul" data-accion="guardar-costo">Guardar</button></div>
        <dl class="filas">${ganancia != null ? `<div><dt>Ganancia (productos − costo)</dt><dd class="${ganancia >= 0 ? "positivo" : "negativo"}">${pesos(ganancia)}</dd></div>` : `<div><dt>Ganancia</dt><dd>Registra el costo</dd></div>`}</dl>
        <label class="interruptor">Proveedores pagados<input type="checkbox" id="campo-proveedores" ${p.proveedoresPagados ? "checked" : ""}></label>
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
    if (fc) fc.onsubmit = (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(fc));
      if (manual) { f.total = soloDigitos(f.total); f.envio = soloDigitos(f.envio); }
      guardar({ datos: f, revisado: true }, "Datos guardados");
    };
    $("#campo-proveedores").onchange = (e) => guardar({ proveedoresPagados: e.target.checked }, e.target.checked ? "Proveedores pagados" : "Proveedores pendientes");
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
      <h2 class="grupo">Tienda</h2>
      <div class="grupo-mas">
        ${fila("editar=nuevo", "➕", "Agregar producto", "Fotos, precios y descripción; sale en la página")}
        ${fila("nuevos", "🏷", "Productos agregados", "Borradores y publicados desde la app")}
        ${fila("stock", "📦", "Stock", "Cuántas hay de cada medida o color")}
      </div>
      <h2 class="grupo">Clientes</h2>
      <div class="grupo-mas">
        ${fila("clientes", "👥", "Clientes", "Datos, compras y notas")}
        ${fila("pqrs", "📨", "Quejas y reclamos", "Peticiones que llegan por la página", pqrAbiertas)}
      </div>`);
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
    titulo("Stock");
    vista(`<p class="vacio">Cargando…</p>`);
    try { await cargarCatalogo(); } catch (e) { vista(`<p class="vacio">${esc(e.message)}</p>`); return; }
    const bajos = catalogo.filter((p) => p.stockBajo && p.estado !== "oculto").length;
    vista(`
      <section class="tarjeta">
        <h2>Cómo funciona</h2>
        <p class="item__dato">Cargue cuántas hay de cada medida o color. Talía y la tienda lo ven en menos de un minuto. Si llega a cero, Talía ofrece hacerlo por encargo. Un producto sin conteo se comporta como siempre.</p>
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
  async function vistaProducto(id) {
    titulo("Stock");
    if (!catalogo || !catalogo.some((p) => p.id === id)) {
      vista(`<p class="vacio">Cargando…</p>`);
      try { await cargarCatalogo(); } catch (e) { vista(`<p class="vacio">${esc(e.message)}</p>`); return; }
    }
    const p = catalogo.find((x) => x.id === id);
    if (!p) { vista(`<p class="vacio">No encontramos ese producto.</p>`); return; }
    titulo(p.nombre);
    const opciones = p.opciones.length ? p.opciones : [{ id: "", nombre: "Producto completo", stock: p.stock }];
    vista(`
      <section class="tarjeta">
        <div class="cabeza"><h2>${esc(p.nombre)}</h2><small>${estadoStock(p)}</small></div>
        ${p.fotos && p.fotos[0] ? `<img src="${esc(p.fotos[0])}" alt="" style="width:100%;max-height:220px;object-fit:contain;border-radius:12px;background:#fff">` : ""}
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
      <section class="tarjeta"><h2>Fotos</h2><div id="fotos-producto"><p class="vacio">Cargando…</p></div></section>
      ${p.id && (catalogo.find((x) => x.id === p.id) || {}).dinamico ? `<a class="btn btn--borde btn--ancho" href="#editar=${encodeURIComponent(p.id)}">Editar ficha y precios</a>` : ""}
      <section class="tarjeta"><h2>Movimientos</h2><div id="movimientos"><p class="vacio">Cargando…</p></div></section>
      <a class="btn btn--borde btn--ancho" href="#stock">← Todos los productos</a>`);
    pintarFotos(p.id, $("#fotos-producto"));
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
  async function subirFoto(id, archivo) {
    const b = await reducir(archivo);
    const r = await fetch(`/api/admin/catalogo/foto?producto=${encodeURIComponent(id)}`, { method: "POST", credentials: "same-origin", headers: { "Content-Type": b.type }, body: b });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.ok) throw new Error(d.error || `Error ${r.status}`);
  }
  async function pintarFotos(id, caja) {
    if (!caja) return;
    let fotos = [];
    try { fotos = (await api(`catalogo/nuevo?id=${encodeURIComponent(id)}`)).fotos || []; } catch (e) { caja.innerHTML = `<p class="vacio">${esc(e.message)}</p>`; return; }
    caja.innerHTML = `
      ${fotos.length ? `<div class="kpis">${fotos.map((f, i) => `<div class="tarjeta" style="padding:6px;gap:6px">
        <img src="${esc(f.url)}" alt="" style="width:100%;aspect-ratio:1;object-fit:cover;border-radius:10px">
        <div class="acciones">${i ? `<button class="btn btn--borde btn--chico" data-subir="${f.id}">⬆ Primero</button>` : `<span class="etiqueta marca-ok">Principal</span>`}<button class="btn btn--borde btn--chico" data-borrar="${f.id}">Borrar</button></div></div>`).join("")}</div>`
        : `<p class="vacio">Sin fotos subidas desde la app${(catalogo || []).some((x) => x.id === id && !x.dinamico) ? " (la tienda usa las de siempre)" : ""}.</p>`}
      <label class="btn btn--azul btn--ancho">📷 Agregar fotos<input type="file" accept="image/*" multiple hidden id="subir-fotos"></label>
      <p class="item__dato" id="estado-fotos"></p>`;
    $$("[data-borrar]", caja).forEach((b) => b.onclick = async () => {
      if (!confirm("¿Borrar esta foto?")) return;
      try { await enviar("catalogo/foto-borrar", { id: Number(b.dataset.borrar) }); pintarFotos(id, caja); } catch (e) { aviso(e.message, 4000); }
    });
    $$("[data-subir]", caja).forEach((b) => b.onclick = async () => {
      const ids = [Number(b.dataset.subir), ...fotos.map((f) => f.id).filter((x) => x !== Number(b.dataset.subir))];
      try { await enviar("catalogo/foto-orden", { producto: id, ids }); pintarFotos(id, caja); } catch (e) { aviso(e.message, 4000); }
    });
    $("#subir-fotos", caja).onchange = async (e) => {
      const archivos = [...e.target.files]; let hechas = 0;
      for (const a of archivos) {
        $("#estado-fotos", caja).textContent = `Subiendo ${hechas + 1} de ${archivos.length}…`;
        try {
          await subirFoto(id, a);
          hechas++;
        } catch (err) { aviso(err.message, 5000); }
      }
      aviso(`${hechas} ${hechas === 1 ? "foto subida" : "fotos subidas"}`);
      catalogo = null; pintarFotos(id, caja);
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
      <input data-k="id" type="hidden" value="${esc(v.id || "")}"><button type="button" class="btn btn--borde btn--chico" data-quitar>Quitar opción</button></div>`;
  }
  async function vistaEditar(id) {
    const nuevo = id === "nuevo";
    titulo(nuevo ? "Agregar producto" : "Editar producto");
    vista(`<p class="vacio">Cargando…</p>`);
    let p = null, estado = "borrador";
    try {
      if (!metaNuevos) metaNuevos = await api("catalogo/nuevos");
      if (!nuevo) { const r = await api(`catalogo/nuevo?id=${encodeURIComponent(id)}`); if (!r.producto) { vista(`<p class="vacio">Este producto es de los fijos: sus precios se cambian en el archivo de precios.</p>`); return; } p = r.producto.datos; estado = r.producto.estado; }
    } catch (e) { vista(`<p class="vacio">${esc(e.message)}</p>`); return; }
    const M = metaNuevos, d = p || { tipo: "variantes", variantes: [{}] };
    vista(`
      ${nuevo ? "" : `<section class="tarjeta"><div class="cabeza"><h2>${esc(d.nombre)}</h2><small>${ESTADO_NUEVO[estado]}</small></div></section>`}
      <form class="tarjeta" id="form-producto">
        <label>Nombre<input name="nombre" required maxlength="80" value="${esc(d.nombre || "")}" placeholder="Ej: Espuela roja reforzada"></label>
        <label>Tipo de precio<select name="tipo" ${nuevo ? "" : "disabled"}>${Object.entries(M.tipos).map(([k, t]) => `<option value="${k}" ${d.tipo === k ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></label>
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
      ${nuevo ? "" : `
      <section class="tarjeta"><h2>Fotos</h2><div id="fotos-producto"></div></section>
      <section class="tarjeta"><h2>Publicación</h2>
        <p class="item__dato">Al publicar, el producto aparece en la tienda y Talía lo ofrece en menos de un minuto. Necesita al menos una foto.</p>
        <div class="acciones">
          ${estado !== "publicado" ? `<button class="btn btn--verde btn--ancho" data-estado="publicado">Publicar</button>` : `<button class="btn btn--borde" data-estado="oculto">Ocultar</button><a class="btn btn--borde" href="#producto=${encodeURIComponent(id)}">Stock</a>`}
          ${estado === "oculto" ? `<button class="btn btn--borde btn--ancho" data-estado="borrador">Pasar a borrador</button>` : ""}
        </div></section>`}
      <a class="btn btn--borde btn--ancho" href="#nuevos">← Productos agregados</a>`);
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
      } else {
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
        if (!nuevo) { aviso("Guardado"); vistaEditar(id); return; }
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
        <label>Productos (uno por línea)<textarea name="productos" rows="4" required placeholder="200 pares espuela acrílica 40 líneas&#10;1 docena cera gruesa"></textarea></label>
        <div class="dos"><label>Valor total<input name="total" inputmode="numeric" required placeholder="850000"></label><label>De eso, envío<input name="envio" inputmode="numeric" placeholder="0"></label></div>
        <div class="dos"><label>Estado<select name="etapa"><option value="por_pagar">Por pagar</option><option value="por_despachar">Pagado, por despachar</option><option value="despachado">Ya despachado</option><option value="entregado">Ya entregado</option></select></label>
        <label>Medio de pago<select name="medio"><option>Transferencia</option><option>Nequi</option><option>Daviplata</option><option>Efectivo</option><option>Bancolombia</option><option>PayPal</option><option>Sistecrédito</option><option>Western Union</option></select></label></div>
        <label>Costo del pedido (opcional)<input name="costo" inputmode="numeric" placeholder="Lo que te costó"></label>
        <label>Nota (opcional)<input name="nota"></label>
        <p class="error" id="error-nuevo" role="alert"></p>
        <button class="btn btn--azul btn--ancho" type="submit">Crear pedido</button>
      </form>`);
    const fn = $("#form-nuevo");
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
          productos: f.productos, total: soloDigitos(f.total), envio: soloDigitos(f.envio), etapa: f.etapa, medio: f.medio,
          costo: soloDigitos(f.costo), nota: f.nota, canal: "whatsapp",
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
