// Agente de WhatsApp (pasada 1). Recibe los avisos (webhooks) de Zernio en POST /api/whatsapp.
//
// CÓMO FUNCIONA
//   1. El webhook verifica la firma de Zernio, descarta avisos repetidos y entrega el evento a la
//      "memoria" de esa conversación (un Durable Object: uno por chat).
//   2. Cada mensaje del cliente reinicia una alarma (12 s, o 25 s si el mensaje parece incompleto, es un
//      audio o una foto sola): así se juntan los mensajes seguidos y se responde una sola vez. Si el cliente
//      vuelve a escribir mientras se arma la respuesta, esa respuesta se descarta y se responde todo junto.
//   3. Al sonar la alarma: lee el historial en Zernio, transcribe audios, consulta al modelo
//      (que cotiza con las mismas funciones de la tienda) y responde por Zernio.
//   4. Si Alexander escribe en el chat (desde el celular o el inbox), el agente se calla 48 horas
//      (variable AGENTE_HORAS_HUMANO). Igual cuando el agente le pasa el chat.
//   5. Habla el idioma del cliente y lo recuerda; ve las fotos que manda el cliente y las compara con el
//      catálogo; convierte precios a la moneda del cliente con la tasa del día (× 1.05 si es internacional).
//   6. Seguimiento (AGENTE_SEGUIMIENTO = "si"): un solo mensaje para retomar la venta, dentro de las 24 h
//      que permite WhatsApp, entre 9 a. m. y 8 p. m. Apagado por defecto.
//
// INTERRUPTOR (Cloudflare → Worker → Settings → Variables and Secrets):
//   AGENTE_ACTIVO          "no" o vacío = apagado · "prueba" = solo responde a AGENTE_NUMEROS_PRUEBA · "si" = encendido
//   AGENTE_NUMEROS_PRUEBA  números con indicativo, separados por coma (ej. 573001234567)
//   AGENTE_EXCLUIDOS       ids de conversación de Zernio donde nunca responde, separados por coma
// FACEBOOK (apagado por defecto; no cambia nada de WhatsApp):
//   AGENTE_MESSENGER       "no" o vacío = apagado · "prueba" = solo responde a quien esté en AGENTE_PRUEBA_FACEBOOK · "si" = encendido
//   AGENTE_PRUEBA_FACEBOOK nombre de Facebook (tal como aparece en el perfil) de quienes prueban, separados por coma
//   AGENTE_COMENTARIOS     "no" o vacío = apagado · "borrador" = propone y Alexander aprueba · "si" = responde solo (ver comentarios.js)
//   AGENTE_REDES           redes atendidas, separadas por coma (por defecto "facebook"; más adelante "facebook, instagram")
//   Con AGENTE_ACTIVO en "no" tampoco se responde en Facebook.
// SECRETOS: ZERNIO_API_KEY, ZERNIO_WEBHOOK_SECRET, ANTHROPIC_API_KEY, PAGO_NEQUI (texto con los datos de Nequi)
// OPCIONALES: ANTHROPIC_MODEL (por defecto MODELO_DEFECTO), ZERNIO_ACCOUNT_ID (si el aviso no trae la cuenta)
//
// DIAGNÓSTICO: https://ingenieroespuelistico.com/api/whatsapp/diagnostico?clave=<SALUD_CLAVE o ADMIN_CLAVE>
//   muestra la configuración (sin valores secretos) y las últimas 60 decisiones del agente.
//   Con &revisar=1 además prueba en vivo las claves de Anthropic y de Zernio.
//   Con &liberarPrueba=1 desbloquea los chats de los números de prueba (para volver a probar después de
//   responder tú desde el celular). Con &liberar=<id de conversación> desbloquea un chat cualquiera.

import { CONOCIMIENTO, conocimientoCanal } from "./agente-conocimiento.js";
import { recibirComentario, rutaComentarios, procesarComentarios, modoComentarios, redActiva } from "./comentarios.js";

import { MODELO_DEFECTO } from "./ia.js";

const ZERNIO = "https://zernio.com/api/v1";
const ANTHROPIC = "https://api.anthropic.com/v1/messages";
const MODELO_VOZ = "@cf/openai/whisper-large-v3-turbo";
const MODELO_VOZ_NOVA = "@cf/deepgram/nova-3";      // recibe el tipo de archivo: entiende notas de voz OGG/Opus
const MODELO_VOZ_RESPALDO = "@cf/openai/whisper";    // último intento
const ESPERA_MS = 12000;            // espera para juntar mensajes seguidos del cliente
const ESPERA_EXTRA_MS = 13000;      // + esto si el mensaje parece incompleto, es un audio o una foto sola
const HUMANO_HORAS = 48;            // tras escribir Alexander (o tras ceder), el agente calla (AGENTE_HORAS_HUMANO)
export const horasHumano = (env) => { const n = Number(env && env.AGENTE_HORAS_HUMANO); return n > 0 && n <= 24 * 14 ? n : HUMANO_HORAS; };
const FACTOR_INTERNACIONAL = 1.05;  // precio a clientes de otros países: la plataforma de pago se queda con una parte
const MAX_FOTOS_CLIENTE = 3;        // fotos del cliente que el modelo mira por respuesta
const MAX_IMAGEN_BYTES = 4.5 * 1024 * 1024;
const MAX_RONDAS = 4;               // vueltas de herramientas por respuesta
const MAX_FOTOS = 4;
const FOTOS_DIAS = 30;              // una foto ya enviada en el chat no se repite durante este tiempo (salvo que el cliente la pida)
const MAX_RESPUESTAS_HORA = 20;     // freno de gasto por chat
const HISTORIAL = 30;               // mensajes de contexto
const DIA = 86400;
const TIPOS_CHAT = ["cedido", "freno", "aviso", "escribio"]; // tarjetas de la pestaña "Por responder" (una por chat)
// Alexander marca un pedido escribiendo en el chat, desde su celular, un mensaje que empiece así
export const MARCA_PEDIDO = /^[^\p{L}\p{N}]*pedido\s+(confirmad|registrad|anotad)o(?!\p{L})/iu;
const AUTOMATICO_MS = 4000;
export const nombreAgente = (env) => String((env && env.AGENTE_NOMBRE) || "").trim().slice(0, 30) || "Talía"; // variable AGENTE_NOMBRE en Cloudflare          // un mensaje del celular que sale antes de esto tras el cliente es automático (bienvenida/ausencia)

let H = null; // herramientas de la tienda (Tienda, fleteColombia, fleteDHL, tasaDolar, telegram), las conecta index.js
export function conectarAgente(herramientas) { H = { ...(H || {}), ...herramientas }; } // se puede llamar varias veces: suma herramientas

/* ---------------- utilidades ---------------- */
const ok = (t = "ok", s = 200) => new Response(t, { status: s });
const digitos = (s) => String(s || "").replace(/\D/g, "");
// Listas separadas por coma, punto y coma o salto de línea (los números pueden llevar espacios, guiones o +)
const lista = (v) => String(v || "").split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean);
const esc = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const textoDe = (m) => String((m && (m.text ?? m.message)) || "").trim();
const tiempoDe = (m) => Date.parse((m && (m.sentAt || m.createdAt)) || "") || 0;
const fuenteDe = (m) => (m && (m.source || (m.metadata || {}).source)) || "";
const pesos = (n) => "$" + Math.round(Number(n) || 0).toLocaleString("es-CO");
const horaCO = (ms) => new Date(ms - 5 * 3600e3).toISOString().slice(0, 16).replace("T", " ");
// Fecha con el día de la semana escrito: el modelo NO debe calcular qué día es (se equivocaba: decía "domingo" un martes)
const DIAS_SEMANA = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
export function fechaCO(ms) {
  const d = new Date(ms - 5 * 3600e3), h = d.getUTCHours(), m = d.getUTCMinutes();
  return `${DIAS_SEMANA[d.getUTCDay()]} ${d.getUTCDate()} de ${MESES[d.getUTCMonth()]} de ${d.getUTCFullYear()}, ${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "a. m." : "p. m."}`;
}
const diaCO = (ms) => { const d = new Date(ms - 5 * 3600e3); return `${DIAS_SEMANA[d.getUTCDay()]} ${d.getUTCDate()} de ${MESES[d.getUTCMonth()]}`; };
// Mensajes automáticos o vacíos (bienvenida, ausencia, no soportados) no cuentan como "Alexander escribió"
const esAutomatico = (m) => !textoDe(m) && !(m.attachments || []).length || /^\[unsupported message\]$/i.test(textoDe(m));

export function modoAgente(env) {
  const m = String(env.AGENTE_ACTIVO || "").trim().toLowerCase();
  return m === "si" || m === "sí" ? "si" : m === "prueba" ? "prueba" : "no";
}

// ---- Canal: WhatsApp (vacío), Messenger o Instagram. Facebook e Instagram tienen su propio interruptor ----
export const canalDe = (m) => { const p = String((m && m.platform) || "").toLowerCase(); return p === "facebook" ? "messenger" : p === "instagram" ? "instagram" : ""; };
const nombreCanal = (canal) => (canal === "messenger" ? "Messenger" : canal === "instagram" ? "Instagram" : "WhatsApp");
function modoCanal(env, m) {
  const general = modoAgente(env);
  if (!canalDe(m) || general === "no") return general;
  return redActiva(env, String(m.platform).toLowerCase()) ? modoAgente({ AGENTE_ACTIVO: env.AGENTE_MESSENGER }) : "no";
}

function enHorario(ms) {
  const d = new Date(ms - 5 * 3600e3), dia = d.getUTCDay(), h = d.getUTCHours();
  return (dia >= 1 && dia <= 5 && h >= 8 && h < 19) || (dia === 6 && h >= 8 && h < 14);
}

// ---- Saludo: solo al empezar la conversación (primer mensaje o tras 12 h sin escribirle), según la hora ----
const SALUDO_HORAS = 12;
export function saludoSegunHora(ms) {
  const h = new Date(ms - 5 * 3600e3).getUTCHours();
  return h < 12 ? "Buenos días" : h < 18 ? "Buenas tardes" : "Buenas noches";
}
const SALUDO_INICIO = /^[\s¡!]*(hola+|buen[oa]s+(?!\s+(noticias|nuevas))(\s+(d[ií]as?|tardes|noches))?|buen\s+d[ií]a|saludos)(?![a-záéíóúñ])[\s,.!¡]*/i;
const VOCATIVO = /^(mi\s+(amig[oa]|estimad[oa]|herman[oa]|socio|rey)|amig[oa]|don\s+[a-záéíóúñ]+|doña\s+[a-záéíóúñ]+|señora?|patr[oó]n|caballero)(?![a-záéíóúñ])[\s,.!¡]*/i;
const mayuscula = (t) => t.replace(/^([¿¡]?)(\S)/, (_, s, c) => s + c.toUpperCase());
// Quita el saludo del comienzo ("Buenas tardes mi amigo, le cuento…" → "Le cuento…"). Si el mensaje era solo
// el saludo, devuelve el original (o "" con soloSaludoVacio, para armar la presentación).
export function quitarSaludo(t, soloSaludoVacio = false) {
  const m = String(t || "").match(SALUDO_INICIO);
  if (!m) return String(t || "");
  const resto = t.slice(m[0].length).replace(VOCATIVO, "").replace(/^\s+/, "");
  return resto ? mayuscula(resto) : soloSaludoVacio ? "" : t;
}
// "Buenas tardes" a las 8 de la mañana → "Buenos días"
const corregirSaludo = (t, saludo) => String(t || "").replace(/^([\s¡!]*)buen[oa]s\s+(d[ií]as?|tardes|noches)/i, (_, p) => p + saludo);

// ---- Nunca decir que no vendemos algo: si no lo sabe, pasa el chat a Alexander con esta frase ----
export const NO_SE = "Soy IA y como no tengo esta información, enseguida le paso este caso a mi jefe Alexander para que él revise su solicitud.";
const NIEGA = /(^|[^a-záéíóúñ])(no (lo |la |los |las |le |les )?(vendemos|manejamos|trabajamos|comercializamos|ofrecemos|fabricamos|distribuimos|tenemos|contamos con|disponemos de|hacemos)|(solo|solamente|[uú]nicamente) (vendemos|manejamos|trabajamos|fabricamos|ofrecemos|comercializamos|tenemos)|nos dedicamos (solo|solamente|[uú]nicamente|exclusivamente)|no (es|son) (algo|un producto|productos) que (vendamos|manejemos|tengamos))(?![a-záéíóúñ])/i;
// Reglas del negocio que sí se dicen en negativo (no son productos): descuentos, mínimo, envíos a EE. UU. o Canadá…
const REGLA_OK = /descuent|rebaj|negoci|precio especial|env[ií]|despach|estados unidos|ee\.? ?uu|canad|domingo|festivo|m[ií]nimo|menos de|contraentrega|fecha de entrega|cr[eé]dito|fiad/i;
export function niegaProducto(t) {
  return String(t || "").replace(/como no tengo esta informaci[oó]n/gi, "").split(/[.!?\n]+/).some((f) => NIEGA.test(f) && !REGLA_OK.test(f));
}
const dijoNoSe = (t) => /como no tengo esta informaci[oó]n|since i don.?t have this information|como n[aã]o tenho essa informa[cç][aã]o/i.test(String(t || ""));

// ---- Idioma: el del cliente, y se mantiene toda la conversación (perfil.idioma) ----
export const IDIOMAS = { es: "español", en: "inglés", pt: "portugués (de Brasil)", fr: "francés", it: "italiano", de: "alemán" };
const idiomaValido = (x) => (/^[a-z]{2}$/.test(String(x || "").trim().toLowerCase()) ? String(x).trim().toLowerCase() : "");
const PALABRAS = { // palabras que casi solo aparecen en ese idioma (sirven para revisar, no para adivinar todo)
  es: /^(usted|ustedes|qu[eé]|cu[aá]nto|cu[aá]ntos|cu[aá]nta|precio|precios|gracias|buenos|buenas|quiero|tiene|tienen|necesito|hola|señor|c[oó]mo|las|los|una|del|por|env[ií]o|espuelas|cuesta|muy|tambi[eé]n|pero|ahora|d[oó]nde|mañana|bien|el|la|y|mi|me|le|con|es|son|hay|ya|lo|su|le|al|se)$/,
  en: /^(the|and|you|your|i|i'm|im|is|are|how|much|what|price|prices|thanks|thank|please|want|need|have|do|does|can|ship|shipping|hello|hi|good|morning|afternoon|evening|my|to|of|for|with|it|this|that|these|would|like|send|pair|pairs|spurs|yes|okay|boss|will|be|from|on|at|we|our|here|there|they|which|interested)$/,
  pt: /^(voc[eê]|voc[eê]s|n[aã]o|obrigad[oa]|ol[aá]|bom|boa|noite|quanto|custa|pre[cç]o|pre[cç]os|quero|isso|essa|esse|tamb[eé]m|muito|meu|minha|s[aã]o|estou|com|um|uma|do|da|dos|das|os|é|em|eu|sim|frete|esporas|gostaria|valeu|beleza|chefe|aqui|qual|quais|você)$/,
};
export function detectarIdioma(t) {
  const pal = String(t || "").toLowerCase().replace(/\*[^*]*\*/g, " ").replace(/[^\p{L}\s']/gu, " ").split(/\s+/).filter(Boolean);
  if (pal.length < 2) return "";
  const n = Object.entries(PALABRAS).map(([k, re]) => [k, pal.filter((w) => re.test(w)).length]).sort((a, b) => b[1] - a[1]);
  return n[0][1] >= 2 && n[0][1] > n[1][1] ? n[0][0] : "";
}
// Textos fijos que el código escribe sin el modelo
const TEXTOS = {
  es: { saludo: (h) => (h < 12 ? "Buenos días" : h < 18 ? "Buenas tardes" : "Buenas noches"), amigo: "mi amigo",
    presenta: (N) => `le habla *${N}* 👩‍💼, la asistente virtual (IA) de mi jefe Alexander.`, ayuda: "¿En qué le puedo ayudar?", noSe: NO_SE,
    audio: (enH) => `Mi amigo, no logré escuchar su audio. Ya le paso su mensaje a mi jefe Alexander para que lo atienda${enH ? " personalmente" : " en el horario de atención"}.`,
    llamada: "Listo mi amigo, ya le pasé su solicitud de llamada a mi jefe Alexander para que le confirme el día y la hora." },
  en: { saludo: (h) => (h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening"), amigo: "my friend",
    presenta: (N) => `this is *${N}* 👩‍💼, my boss Alexander's virtual assistant (AI).`, ayuda: "How can I help you?",
    noSe: "I'm an AI and since I don't have this information, I'm passing your case to my boss Alexander right away so he can review your request.",
    audio: (enH) => `My friend, I couldn't listen to your audio. I'm passing your message to my boss Alexander so he can assist you${enH ? " personally" : " during business hours"}.`,
    llamada: "Done, my friend: I passed your call request to my boss Alexander so he can confirm the day and time." },
  pt: { saludo: (h) => (h < 12 ? "Bom dia" : h < 18 ? "Boa tarde" : "Boa noite"), amigo: "meu amigo",
    presenta: (N) => `aqui é a *${N}* 👩‍💼, assistente virtual (IA) do meu chefe Alexander.`, ayuda: "Como posso ajudar?",
    noSe: "Sou uma IA e, como não tenho essa informação, já passo o seu caso para o meu chefe Alexander revisar a sua solicitação.",
    audio: (enH) => `Meu amigo, não consegui ouvir o seu áudio. Já passo a sua mensagem para o meu chefe Alexander atender você${enH ? " pessoalmente" : " no horário de atendimento"}.`,
    llamada: "Pronto, meu amigo: passei o seu pedido de ligação para o meu chefe Alexander confirmar o dia e a hora." },
};
const textos = (idioma) => TEXTOS[idioma] || TEXTOS.es;
const horaDeCO = (ms) => new Date(ms - 5 * 3600e3).getUTCHours();

// ---- "mi jefe Alexander": más serio que "Alexander" a secas (el modelo lo olvida a veces; aquí se asegura) ----
export function jefe(t, idioma = "es") {
  const pal = { es: "mi jefe", en: "my boss", pt: "meu chefe" }[idioma || "es"];
  if (!pal) return String(t || "");
  return String(t || "").replace(/(?<!(?:jefe|boss|chefe|[Ss]eñor|[Dd]on),?\s+)(?<![\p{L}\d@./_-])Alexander(?![\p{L}\d])(?!'s)/gu, (m0, off, todo) => {
    const inicio = /(^|[.!?\n]\s*|[¿¡*]\s*)$/.test(todo.slice(0, off)) && /(^|[.!?\n]\s*)[¿¡*]?\s*$/.test(todo.slice(0, off));
    return (inicio ? pal[0].toUpperCase() + pal.slice(1) : pal) + " Alexander";
  }).replace(/(?<![\p{L}])(?:my boss )?Alexander's(?![\p{L}])/gu, (m0, off, todo) => (idioma === "en" && !/boss\s*$/.test(todo.slice(0, off)) ? "my boss Alexander's" : m0));
}

// ---- Esperar a que el cliente termine de escribir ----
const CONECTOR_FINAL = /(^|\s)(y|o|pero|que|de|para|con|por|como|cuando|porque|pq|tambi[eé]n|and|but|or|so|e|mas|ou|com)$/i;
export function pareceIncompleto(t) {
  const x = String(t || "").trim();
  if (!x) return false;
  if (/(,|;|:|-|…|\.\.\.)$/.test(x) || CONECTOR_FINAL.test(x.toLowerCase())) return true;
  if (quitarSaludo(x, true) === "") return true; // solo saludó: casi siempre viene la pregunta detrás
  if (/[?¿]/.test(x)) return false;
  return x.split(/\s+/).length <= 3 && !/^\d/.test(x);
}
export function esperaPara(m) {
  const adj = (m && m.attachments) || [], t = textoDe(m);
  if (adj.some(esAudio) || (adj.length && !t) || pareceIncompleto(t)) return ESPERA_MS + ESPERA_EXTRA_MS;
  return ESPERA_MS;
}

// ---- Acuses ("ok", "gracias", 👍): no se responden si el negocio no había preguntado nada ----
const ACUSES = new Set("ok oki okey okay okis listo lista listos gracias muchas mil bueno buena buenisimo buenísimo dale perfecto perfecta vale entendido entiendo de acuerdo claro sí si señor senor muy amable bien excelente super súper genial chevere chévere bacano ah ahh jaja jajaja jeje thanks thank you thx great perfect fine cool got it sure obrigado obrigada valeu beleza certo combinado ótimo otimo tá ta show joia".split(" "));
export function esAcuse(t) {
  const crudo = String(t || "");
  if (/\d/.test(crudo)) return false;
  const x = crudo.toLowerCase().replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0f]/gu, " ").replace(/[^\p{L}\s]/gu, " ").trim();
  if (!x) return Boolean(crudo.trim()); // solo emojis o signos
  const pal = x.split(/\s+/);
  return pal.length <= 6 && pal.every((w) => ACUSES.has(w));
}

// ---- ¿Se repite? Un mensaje casi igual a uno que ya mandó suena a robot ----
const palabrasDe = (t) => new Set(String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length >= 3));
export function seParece(a, b) {
  const A = palabrasDe(a), B = palabrasDe(b);
  if (A.size < 4 || B.size < 4) return String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase() && Boolean(String(a || "").trim());
  let c = 0; for (const w of A) if (B.has(w)) c++;
  return c / (A.size + B.size - c) >= 0.6;
}

// ---- Monedas: tasa del día; a clientes de otros países, el precio en pesos se pasa × 1.05 ----
const MONEDA_PAIS = { CR: "CRC", PE: "PEN", MX: "MXN", GT: "GTQ", HN: "HNL", NI: "NIO", DO: "DOP", BO: "BOB", PY: "PYG", UY: "UYU", AR: "ARS", CL: "CLP", BR: "BRL", ES: "EUR", CU: "CUP", CO: "COP" };
export const monedaDe = (iso) => MONEDA_PAIS[String(iso || "").toUpperCase()] || "USD"; // Panamá, Ecuador, Venezuela, El Salvador, Puerto Rico: dólares
export const factorInternacional = (env) => { const f = Number(env && env.AGENTE_FACTOR_INTERNACIONAL); return f >= 1 && f <= 1.5 ? f : FACTOR_INTERNACIONAL; };
export const redondear2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
// Convierte un valor. El factor internacional solo se aplica a precios en pesos colombianos (los envíos ya se cotizan en dólares).
export async function convertirMoneda(env, monto, de, a, internacional) {
  de = String(de || "COP").toUpperCase(); a = String(a || "USD").toUpperCase();
  const t = (H && H.tasasDelDia) ? await H.tasasDelDia(env) : null;
  const resp = (H && H.Tienda.TASAS_RESPALDO && H.Tienda.TASAS_RESPALDO.porDolar) || {};
  const porDolar = (m) => (m === "USD" ? 1 : Number((t && t.porDolar && t.porDolar[m]) || resp[m]));
  const td = porDolar(de), ta = porDolar(a);
  if (!(td > 0) || !(ta > 0) || !(Number(monto) >= 0)) return null;
  const factor = internacional && de === "COP" && a !== "COP" ? factorInternacional(env) : 1;
  return { valor: redondear2((Number(monto) / td) * ta * factor), moneda: a, factor, fecha_tasa: (t && t.fecha) || "", fuente_tasa: (t && t.fuente) || "respaldo" };
}

// ---- Calificación del cliente (lead): la manda Talía al agendar la llamada o al pasar el chat ----
const TEMPERATURAS = { caliente: "🔥 Caliente", tibio: "🌤 Tibio", frio: "❄️ Frío" };
export const etiquetaLead = (t) => TEMPERATURAS[String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")] || "";
const temperaturaValida = (t) => (etiquetaLead(t) ? String(t).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "") : "");

// ---- Largo: los clientes casi no leen ----
const MAX_LINEAS = 8, MAX_CARACTERES = 650;
const lineasDe = (t) => String(t || "").split("\n").filter((x) => x.trim()).length;
export const mensajeLargo = (t) => lineasDe(t) > MAX_LINEAS || String(t || "").length > MAX_CARACTERES;

const PREFIJOS = [
  ["1809", "DO", "República Dominicana"], ["1829", "DO", "República Dominicana"], ["1849", "DO", "República Dominicana"],
  ["1787", "PR", "Puerto Rico"], ["1939", "PR", "Puerto Rico"],
  ["593", "EC", "Ecuador"], ["507", "PA", "Panamá"], ["506", "CR", "Costa Rica"], ["502", "GT", "Guatemala"], ["503", "SV", "El Salvador"],
  ["504", "HN", "Honduras"], ["505", "NI", "Nicaragua"], ["591", "BO", "Bolivia"], ["595", "PY", "Paraguay"], ["598", "UY", "Uruguay"],
  ["57", "CO", "Colombia"], ["58", "VE", "Venezuela"], ["51", "PE", "Perú"], ["52", "MX", "México"], ["53", "CU", "Cuba"],
  ["54", "AR", "Argentina"], ["55", "BR", "Brasil"], ["56", "CL", "Chile"], ["34", "ES", "España"],
  ["1", "", "+1: Estados Unidos, Canadá u otro país del Caribe (pregunta cuál)"],
];
export function paisPorNumero(tel) {
  const d = digitos(tel);
  const p = PREFIJOS.find(([pre]) => d.startsWith(pre));
  return p ? { iso: p[1], nombre: p[2] } : { iso: "", nombre: "desconocido" };
}

const paisPorIso = (iso) => {
  const p = PREFIJOS.find((x) => x[1] === iso);
  if (p) return { iso: p[1], nombre: p[2] };
  let nombre = ""; // país que no está en la lista de indicativos (ej. US, FR): se toma su nombre oficial
  try { nombre = /^[A-Z]{2}$/.test(iso) ? new Intl.DisplayNames(["es"], { type: "region", fallback: "none" }).of(iso) || "" : ""; } catch { /* código inválido */ }
  return nombre ? { iso, nombre } : { iso: "", nombre: "desconocido" };
};
// Número escrito a mano por el cliente → con indicativo. Sin país claro, solo se acepta el celular de Colombia o si trae "+"
export function numeroConIndicativo(escrito, iso) {
  const d = digitos(escrito).replace(/^00/, "");
  if (d.length < 7 || d.length > 15) return "";
  if (/^\s*(\+|00)/.test(String(escrito))) return d.length >= 10 ? d : "";
  if (/^3\d{9}$/.test(d) && (!iso || iso === "CO")) return "57" + d;
  const pre = ["DO", "PR", "US", "CA"].includes(iso) ? "1" : (PREFIJOS.find((x) => iso && x[1] === iso) || [])[0];
  if (!pre) return /^573\d{9}$/.test(d) ? d : "";
  return d.startsWith(pre) && d.length >= pre.length + 7 ? d : pre + d;
}
// El mensaje privado que se manda tras un comentario siempre trae esta presentación
const PRESENTACION_IA = /asistente virtual \(IA\)/i;
const sinNegrita = (t) => String(t).replace(/(^|[^*\w])\*([^*\n]+)\*(?![*\w])/g, "$1$2");

// En WhatsApp, sender.phoneNumber puede venir vacío (migración de Meta a BSUID, o usuarios con nombre de
// usuario). Entonces el número viene en sender.id (sin "+"), o solo hay un businessScopedUserId.
function idsRemitente(m, conv) {
  const s = (m && m.sender) || {};
  return [s.phoneNumber, s.id, s.businessScopedUserId, s.parentBusinessScopedUserId, (conv || {}).participantId]
    .filter(Boolean).map((x) => String(x).trim());
}
export function telefonoDe(m, conv) {
  if (canalDe(m)) return ""; // en Messenger e Instagram el id de la persona son solo números, pero NO es un teléfono
  const s = (m && m.sender) || {};
  for (const v of [s.phoneNumber, s.id, (conv || {}).participantId]) {
    const t = String(v || "").trim();
    if (/^\+?\d{7,15}$/.test(t.replace(/[\s-]/g, ""))) return digitos(t);
  }
  return "";
}
function esDePrueba(env, m, conv) {
  if (canalDe(m)) {
    const limpio = (x) => String(x || "").trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ");
    const quien = [...idsRemitente(m, conv), (m.sender || {}).name, (m.sender || {}).username, (conv || {}).participantName].map(limpio).filter(Boolean);
    return lista(env.AGENTE_PRUEBA_FACEBOOK).some((x) => quien.includes(limpio(x)));
  }
  const ids = idsRemitente(m, conv), idsDig = ids.map(digitos).filter((d) => d.length >= 7);
  return lista(env.AGENTE_NUMEROS_PRUEBA).some((x) => ids.includes(x) || (digitos(x).length >= 7 && idsDig.includes(digitos(x))));
}
const enmascarar = (v) => { const s = String(v || ""); return s.length > 8 ? s.slice(0, 5) + "…" + s.slice(-3) : s ? "…" + s.slice(-2) : "(vacío)"; };

// Registro de diagnóstico: últimas decisiones del agente, sin texto de los mensajes
async function anotar(env, datos) {
  try {
    if (!env.CONVERSACIONES_WA) return;
    const d = env.CONVERSACIONES_WA.get(env.CONVERSACIONES_WA.idFromName("__diagnostico__"));
    await d.fetch("https://agente/diag/anotar", { method: "POST", body: JSON.stringify({ hora: horaCO(Date.now()), ...datos }) });
  } catch (e) { console.error("diagnóstico", e && e.message); }
  console.log("agente", JSON.stringify(datos));
}
const resumenEv = (ev) => { const m = (ev && ev.message) || {}, c = (ev && ev.conversation) || {};
  return { evento: ev && ev.event, ...(canalDe(m) ? { canal: canalDe(m) } : {}), chat: String(m.conversationId || c.id || "").slice(-6), de: enmascarar(telefonoDe(m, c) || (m.sender || {}).id) }; };

async function firmaValida(cuerpo, firma, secreto) {
  if (!firma || !secreto) return false;
  const enc = new TextEncoder();
  const clave = await crypto.subtle.importKey("raw", enc.encode(secreto), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", clave, enc.encode(cuerpo)));
  const hex = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  const f = String(firma).trim().toLowerCase().replace(/^sha256=/, "");
  if (f.length !== hex.length) return false;
  let dif = 0;
  for (let i = 0; i < hex.length; i++) dif |= hex.charCodeAt(i) ^ f.charCodeAt(i);
  return dif === 0;
}

function aBase64(buf) {
  const b = new Uint8Array(buf); let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  return btoa(s);
}

/* ---------------- 1. Webhook de Zernio ---------------- */
export async function atenderWhatsApp(request, env) {
  if (request.method !== "POST") return ok();
  if (!env.ZERNIO_WEBHOOK_SECRET) { await anotar(env, { decision: "rechazado: falta el secreto ZERNIO_WEBHOOK_SECRET en Cloudflare" }); return ok("Falta ZERNIO_WEBHOOK_SECRET", 503); }
  const crudo = await request.text();
  const firma = request.headers.get("X-Zernio-Signature") || request.headers.get("X-Late-Signature") || "";
  if (!(await firmaValida(crudo, firma, env.ZERNIO_WEBHOOK_SECRET))) {
    await anotar(env, { decision: firma ? "rechazado: la firma no coincide (el secret del webhook en Zernio es distinto al de Cloudflare)" : "rechazado: el aviso llegó sin firma (falta el secret en el webhook de Zernio)" });
    return ok("Firma inválida", 401);
  }
  let ev;
  try { ev = JSON.parse(crudo); } catch { return ok("JSON inválido", 400); }
  if (ev && ev.event === "comment.received") { // comentarios de Facebook: módulo aparte, con su propio interruptor
    if (modoAgente(env) !== "no" && env.CONVERSACIONES_WA) await recibirComentario(env, ev, crudo);
    return ok();
  }
  if (!ev || (ev.event !== "message.received" && ev.event !== "message.sent")) { await anotar(env, { evento: ev && ev.event, decision: "ignorado: tipo de evento que el agente no usa" }); return ok(); }
  if (modoAgente(env) === "no") return ok(); // apagado: no hace nada
  const m = ev.message || {};
  if (m.platform && m.platform !== "whatsapp" && (!canalDe(m) || modoCanal(env, m) === "no")) return ok(); // otras redes: solo si su interruptor está encendido
  if ((m.metadata || {}).standby) return ok(); // otra aplicación tiene ese chat de Messenger: no se le responde encima
  const cid = m.conversationId || (ev.conversation || {}).id;
  if (!cid || !env.CONVERSACIONES_WA) { await anotar(env, { ...resumenEv(ev), decision: "ignorado: el aviso no trae conversación" }); return ok(); }
  const chat = env.CONVERSACIONES_WA.get(env.CONVERSACIONES_WA.idFromName(cid));
  await chat.fetch("https://agente/evento", { method: "POST", body: crudo });
  return ok();
}

/* ---------------- 2. Memoria de cada conversación ---------------- */
export class ConversacionWA {
  constructor(state, env) { this.state = state; this.env = env; }

  // Las citas se agendan de a una (página web y agente): así dos clientes nunca quedan en el mismo horario
  enOrden(tarea) {
    const p = (this.cola || Promise.resolve()).then(tarea);
    this.cola = p.catch(() => {});
    return p.catch((e) => ({ ok: false, estado: 502, error: String((e && e.message) || e).slice(0, 120) }));
  }

  async fetch(request) {
    const ruta = new URL(request.url).pathname, s = this.state.storage;
    if (ruta.startsWith("/agenda/")) {
      const fn = { reservar: H.reservarLlamada, mover: H.moverLlamada, cancelar: H.cancelarLlamada }[ruta.slice(8)];
      if (!fn) return new Response("{}", { status: 404 });
      const datos = await request.json().catch(() => ({}));
      const r = await this.enOrden(() => fn(datos, this.env));
      return new Response(JSON.stringify(r), { headers: { "content-type": "application/json" } });
    }
    if (ruta === "/diag/anotar") {
      const l = (await s.get("diag")) || [];
      l.push(await request.json().catch(() => ({})));
      await s.put("diag", l.slice(-60));
      return ok();
    }
    if (ruta === "/diag/leer") return new Response(JSON.stringify(((await s.get("diag")) || []).slice().reverse()), { headers: { "content-type": "application/json" } });
    if (ruta === "/diag/probar-envio") { // lo pide el diagnóstico con revisar=1: cotiza aquí adentro, igual que cuando atiende un chat
      const registro = [], ctx = { registro };
      const prueba = async (nombre, inp) => { try { return await ejecutar(nombre, inp, this.env, ctx); } catch (e) { registro.push(`${nombre}: ERROR ${String((e && e.message) || e).slice(0, 160)}`); return { ok: false }; } };
      const col = await prueba("cotizar_envio_colombia", { lineas: [], municipio: "Medellín", departamento: "Antioquia" });
      const int = await prueba("cotizar_envio_internacional", { lineas: [], pais: "EC", ciudad: "Quito", region: "Pichincha" });
      return new Response(JSON.stringify({
        colombia: col.ok ? `funciona: ${pesos(col.valor_envio_cop)} a Medellín (pedido mínimo)` : "falla",
        dhl: int.dhl && int.dhl.usd ? `funciona: USD ${int.dhl.usd} a Quito (pedido mínimo)` : "falla",
        detalle: registro,
      }), { headers: { "content-type": "application/json" } });
    }
    if (ruta.startsWith("/comentarios/")) return rutaComentarios(this.state.storage, this.env, ruta.slice(13), request);
    if (ruta.startsWith("/central/")) return this.central(ruta.slice(9), request);
    if (ruta === "/enviar") { // lo usa la app de pedidos (con sesión): mensaje del negocio que NO cuenta como "Alexander tomó el chat"
      const b = await request.json().catch(() => ({}));
      const texto = String(b.texto || "").trim().slice(0, 1500);
      if (!texto || !b.cid) return new Response(JSON.stringify({ ok: false, error: "Faltan datos" }), { headers: { "content-type": "application/json" } });
      await s.put("enviandoHasta", Date.now() + 120e3);
      try {
        const mid = await enviarZernio(this.env, b.cid, b.cuenta, { message: texto });
        await s.put("mios", [...((await s.get("mios")) || []), mid].filter(Boolean).slice(-60));
        return new Response(JSON.stringify({ ok: true, id: mid }), { headers: { "content-type": "application/json" } });
      } catch (e) { return new Response(JSON.stringify({ ok: false, error: String((e && e.message) || e).slice(0, 160) }), { headers: { "content-type": "application/json" } }); }
    }
    if (ruta === "/liberar") { // lo pide el diagnóstico (con clave): el agente vuelve a responder en este chat
      await s.delete("humanoHasta"); await s.delete("pendiente"); await s.deleteAlarm();
      await s.put("ignorarHumanoAntes", Date.now());
      return ok();
    }
    const ev = await request.json().catch(() => null);
    if (!ev) return ok();
    if (ev.id) { // Zernio puede repetir un aviso: se procesa una sola vez (sin gastar escrituras de KV)
      const vistos = (await s.get("eventos")) || [];
      if (vistos.includes(ev.id)) { await anotar(this.env, { ...resumenEv(ev), decision: "ignorado: aviso repetido" }); return ok(); }
      await s.put("eventos", [...vistos, ev.id].slice(-200));
    }
    if (ev.event === "message.sent") await this.saliente(ev);
    else if (ev.event === "message.received") await this.entrante(ev);
    return ok();
  }

  // Registro central (Durable Object "__central__"): bandeja de pendientes y directorio celular → chat
  async central(accion, request) {
    const s = this.state.storage, d = await request.json().catch(() => ({}));
    const J = (x) => new Response(JSON.stringify(x), { headers: { "content-type": "application/json" } });
    const txt = (v, n) => String(v ?? "").replace(/[\u0000-\u001f<>]/g, " ").trim().slice(0, n);
    const digitos = (v) => String(v || "").replace(/\D/g, "");
    if (accion === "directorio") {
      if (!digitos(d.tel) || !d.cid) return J({ ok: false });
      await s.put("dir:" + digitos(d.tel), { cid: txt(d.cid, 80), cuenta: txt(d.cuenta, 80), nombre: txt(d.nombre, 80), t: Number(d.t) || Date.now() });
      return J({ ok: true });
    }
    if (accion === "buscar") return J({ ok: true, entrada: digitos(d.tel) ? (await s.get("dir:" + digitos(d.tel))) || null : null });
    const bandeja = (await s.get("bandeja")) || [], ahora = Date.now();
    if (accion === "agregar") {
      const it = { tipo: txt(d.tipo, 30), cid: txt(d.cid, 80), tel: digitos(d.tel).slice(0, 15), nombre: txt(d.nombre, 80), motivo: txt(d.motivo, 200), resumen: txt(d.resumen, 300), temperatura: txt(d.temperatura, 10), canal: ["messenger", "instagram"].includes(d.canal) ? d.canal : "", // vacío = WhatsApp
        ...(d.eventoId ? { eventoId: txt(d.eventoId, 120), inicio: txt(d.inicio, 40), cuando: txt(d.cuando, 80) } : {}) };
      // Una llamada por cita; los demás, uno abierto por chat y tipo (se actualiza en vez de repetirse)
      // Los avisos de un mismo chat van en UNA sola tarjeta. "escribio" (el cliente volvió a escribir) no borra el motivo que ya tenía.
      const delChat = it.cid && TIPOS_CHAT.includes(it.tipo) ? bandeja.find((x) => x.abierto && x.cid === it.cid && TIPOS_CHAT.includes(x.tipo)) : null;
      if (delChat && it.tipo === "escribio") { it.tipo = delChat.tipo; it.motivo = delChat.motivo; }
      if (delChat && it.tipo === "aviso" && delChat.tipo !== "aviso" && delChat.tipo !== "escribio") { // un aviso no tapa el motivo por el que se cedió el chat
        it.tipo = delChat.tipo;
        if (it.motivo && !delChat.motivo.includes(it.motivo)) it.motivo = `${delChat.motivo} · ${it.motivo}`.slice(0, 200); else it.motivo = delChat.motivo;
      }
      const igual = delChat || bandeja.find((x) => x.abierto && (it.eventoId ? x.eventoId === it.eventoId : x.tipo === it.tipo && ((it.cid && x.cid === it.cid) || (it.tel && x.tel === it.tel))));
      if (igual) Object.assign(igual, Object.fromEntries(Object.entries(it).filter(([, v]) => v)), { fecha: new Date(ahora).toISOString() });
      else bandeja.unshift({ id: ahora.toString(36) + Math.random().toString(36).slice(2, 6), fecha: new Date(ahora).toISOString(), abierto: true, ...it });
      await s.put("bandeja", bandeja.slice(0, 300));
      return J({ ok: true });
    }
    if (accion === "cerrar") {
      let n = 0;
      const ids = Array.isArray(d.ids) ? d.ids.map(String) : [];
      for (const x of bandeja) if (x.abierto && ((d.id && x.id === d.id) || ids.includes(x.id) || (d.chat && x.cid === d.chat && TIPOS_CHAT.includes(x.tipo)) || (d.eventoId && x.eventoId === d.eventoId))) { x.abierto = false; x.cerrado = new Date(ahora).toISOString(); x.como = txt(d.como, 40) || "resuelto"; n++; }
      if (n) await s.put("bandeja", bandeja);
      return J({ ok: true, cerrados: n });
    }
    // Pedidos armados desde un chat: un turno por chat (90 s) para que dos avisos juntos no creen el pedido dos veces
    if (accion === "pedido-turno") {
      const r = (await s.get("ped:" + d.cid)) || {};
      if (r.ocupadoHasta > ahora) return J({ ok: false, error: "Ese pedido ya se está armando. Espere un momento." });
      await s.put("ped:" + d.cid, { ...r, ocupadoHasta: ahora + 90e3 });
      return J({ ok: true, pedido: r.pedido || "" });
    }
    if (accion === "pedido-turno-fin") { await s.put("ped:" + d.cid, { pedido: txt(d.pedido, 30) }); return J({ ok: true }); }
    if (accion === "enlazar") {
      let n = 0;
      for (const x of bandeja) if (x.abierto && x.cid === d.cid && TIPOS_CHAT.includes(x.tipo)) { x.pedido = txt(d.pedido, 30); n++; }
      if (n) await s.put("bandeja", bandeja);
      return J({ ok: true });
    }
    if (accion === "listar") {
      let cambio = false; // las llamadas que ya pasaron hace más de 2 h salen solas de la bandeja
      for (const x of bandeja) if (x.abierto && x.tipo === "llamada" && Date.parse(x.inicio) < ahora - 2 * 3600e3) { x.abierto = false; x.como = "ya pasó"; cambio = true; }
      if (cambio) await s.put("bandeja", bandeja);
      return J({ ok: true, items: bandeja.filter((x) => x.abierto) });
    }
    return J({ ok: false, error: "acción desconocida" });
  }

  // Un mensaje salió del número del negocio: ¿lo mandó el agente o Alexander?
  async saliente(ev) {
    const m = ev.message || {}, s = this.state.storage;
    if (esAutomatico(m)) return;
    if (canalDe(m) && m.sentVia && m.sentVia !== "human") return; // Facebook: lo mandó el sistema (la asistente o el mensaje privado de un comentario)
    const mios = (await s.get("mios")) || [];
    if ([m.platformMessageId, m.id].filter(Boolean).some((id) => mios.includes(id))) return;
    if (m.sentVia === "api" && ((await s.get("enviandoHasta")) || 0) > Date.now()) return; // es del agente (aviso adelantado)
    const ultEnt = (await s.get("ultimoEntrante")) || 0, tSal = tiempoDe(m) || Date.now();
    if (ultEnt && tSal >= ultEnt && tSal - ultEnt <= AUTOMATICO_MS) {
      return anotar(this.env, { ...resumenEv(ev), decision: `ignorado: parece mensaje automático de la app (salió ${Math.round((tSal - ultEnt) / 1000)} s después del cliente)` });
    }
    await anotar(this.env, { ...resumenEv(ev), decision: `Alexander escribió (${fuenteDe(m) || m.sentVia || "origen desconocido"}): el agente calla ${horasHumano(this.env)} h en este chat` });
    await s.put("humanoHasta", Date.now() + horasHumano(this.env) * 3600e3);
    await s.delete("pendiente"); await s.delete("seguimiento");
    await s.deleteAlarm();
    // Ya le respondió: el chat sale solo de "Por responder" (las llamadas pendientes no se tocan)
    const cid = m.conversationId || (ev.conversation || {}).id;
    await central(this.env, "cerrar", { chat: cid, como: "Alexander respondió" });
    if (MARCA_PEDIDO.test(textoDe(m)) && modoAgente(this.env) !== "no") {
      const c = (await s.get("contacto")) || {};
      await s.put("pedidoDeChat", { cid, cuenta: c.cuenta || (ev.account || {}).accountId, canal: canalDe(m), tel: c.tel || (canalDe(m) ? "" : digitosTel((ev.conversation || {}).participantId)), nombre: c.nombre || (ev.conversation || {}).participantName || "", origen: "marca" });
      await s.setAlarm(Date.now() + 5000); // en segundo plano: el aviso de Zernio se contesta de una vez
    }
  }

  async entrante(ev) {
    const env = this.env, m = ev.message || {}, conv = ev.conversation || {}, md = modoCanal(env, m);
    if (md === "no") return;
    const cid = m.conversationId || conv.id;
    const s = this.state.storage;
    await s.put("ultimoEntrante", tiempoDe(m) || Date.now());
    if (!canalDe(m)) await central(env, "directorio", { tel: telefonoDe(m, conv), cid, cuenta: (ev.account || {}).accountId || env.ZERNIO_ACCOUNT_ID || (ev.account || {}).id,
      nombre: (m.sender || {}).name || conv.participantName || "", t: tiempoDe(m) || Date.now() });
    const canal = canalDe(m), telContacto = canal ? ((await s.get("datosCliente")) || {}).tel || "" : telefonoDe(m, conv);
    await s.put("contacto", { canal, tel: telContacto, cuenta: (ev.account || {}).accountId || env.ZERNIO_ACCOUNT_ID || (ev.account || {}).id, nombre: (m.sender || {}).name || conv.participantName || "" });
    if (lista(env.AGENTE_EXCLUIDOS).includes(cid)) return anotar(env, { ...resumenEv(ev), decision: "ignorado: conversación excluida" });
    const marca = md === "prueba" ? { prueba: true, cid } : {};
    if (md === "prueba" && !esDePrueba(env, m, conv)) {
      return anotar(env, { ...resumenEv(ev), decision: "modo prueba: no es un número de prueba", idsRecibidos: idsRemitente(m, conv).map(enmascarar) });
    }
    const hasta = (await s.get("humanoHasta")) || 0;
    // El chat lo lleva Alexander y el cliente volvió a escribir: aparece en "Por responder" hasta que él conteste (un "ok, gracias" no cuenta)
    if (hasta > Date.now() && !esAutomatico(m) && ((m.attachments || []).length || !esAcuse(textoDe(m)))) {
      await central(env, "agregar", { tipo: "escribio", canal, cid, tel: telContacto, nombre: (m.sender || {}).name || conv.participantName || "", motivo: "volvió a escribir y espera su respuesta" });
    }
    if (hasta > Date.now()) return anotar(env, { ...resumenEv(ev), ...marca, decision: `en manos de Alexander hasta las ${horaCO(hasta).slice(11)}: el agente no responde aquí todavía` });
    const espera = esperaPara(m);
    await s.put("pendiente", ev);
    await s.delete("seguimiento"); // el cliente volvió a escribir: no hace falta retomar
    await s.setAlarm(Date.now() + espera); // cada mensaje nuevo corre la alarma: se responde una vez, cuando el cliente termina
    await anotar(env, { ...resumenEv(ev), ...marca, decision: `recibido: responde en ~${espera / 1000} s si no llegan más mensajes` });
  }

  async alarm() {
    if (await procesarComentarios(this.state.storage, this.env, { anotar, telegram: H && H.telegram, Tienda: H && H.Tienda, nombre: nombreAgente(this.env) })) return;
    const s = this.state.storage, ev = await s.get("pendiente");
    const deChat = await s.get("pedidoDeChat");
    if (deChat) { // Alexander escribió "Pedido confirmado": se arma el pedido leyendo el chat
      await s.delete("pedidoDeChat");
      await armarPedido(this.env, deChat);
    }
    if (ev) {
      await s.delete("pendiente");
      try { await atender(ev, this.env, s); }
      catch (e) { // nunca se reintenta (evita mensajes dobles): se avisa a Alexander
        console.error("agente", e && (e.stack || e.message));
        await anotar(this.env, { ...resumenEv(ev), decision: "ERROR: " + String((e && e.message) || e).slice(0, 300) });
        await avisarTelegram(this.env, ev, "⚠️ <b>El agente no pudo responder</b>, respóndele tú", String((e && e.message) || e).slice(0, 200)).catch(() => {});
      }
    } else {
      const seg = await s.get("seguimiento");
      if (seg && seg.en <= Date.now() + 1000) {
        await s.delete("seguimiento");
        try { await atender(seg.ev, this.env, s, { seguimiento: true }); }
        catch (e) { console.error("seguimiento", e && e.message); await anotar(this.env, { ...resumenEv(seg.ev), decision: "seguimiento no enviado: " + String((e && e.message) || e).slice(0, 200) }); }
      }
    }
    // Si quedó un seguimiento programado y no hay mensajes por responder, la alarma queda para esa hora
    const seg = await s.get("seguimiento");
    if (seg && !(await s.get("pendiente"))) await s.setAlarm(seg.en);
  }
}

// Arma el pedido del chat en la app. Si no se puede, queda como pendiente: nunca se pierde en silencio.
async function armarPedido(env, datos) {
  const r = H && H.crearPedidoDeChat ? await H.crearPedidoDeChat(env, datos).catch((e) => ({ ok: false, error: String((e && e.message) || e).slice(0, 160) })) : { ok: false, error: "sin conexión con los pedidos" };
  await anotar(env, { chat: String(datos.cid || "").slice(-6), decision: r.ok ? `pedido ${r.existia ? "que ya estaba" : r.actualizado ? "actualizado" : "creado"} en la app: ${r.pedido.id}` : `no se pudo armar el pedido: ${r.error}` });
  // Si Talía cedió pero en el chat aún no hay un pedido claro, no se avisa: la tarjeta del chat ya está en "Por responder"
  if (!r.ok && !(r.sinPedido && datos.origen === "talia")) await central(env, "agregar", { tipo: "aviso", canal: datos.canal || "", cid: datos.cid, tel: datos.tel, nombre: datos.nombre, motivo: `Pedido sin crear en la app: ${r.error}` });
  return r;
}
const digitosTel = (v) => (/^\+?\d{7,15}$/.test(String(v || "").replace(/[\s-]/g, "")) ? digitos(v) : "");

/* ---------------- 3. Responder ---------------- */
async function atender(ev, env, s, opciones = {}) {
  if (!H) throw new Error("El agente no está conectado al servidor");
  if (!env.ZERNIO_API_KEY || !env.ANTHROPIC_API_KEY) throw new Error("Faltan ZERNIO_API_KEY o ANTHROPIC_API_KEY");
  if (((await s.get("humanoHasta")) || 0) > Date.now()) return;
  const esSeguimiento = Boolean(opciones.seguimiento);
  if (esSeguimiento && (!seguimientoActivo(env) || modoCanal(env, ev.message) === "no")) return;
  const m = ev.message || {}, conv = ev.conversation || {};
  const canal = canalDe(m), red = nombreCanal(canal);
  const datosCliente = canal ? (await s.get("datosCliente")) || {} : {}; // en Facebook el país y el número los dice el cliente
  const cid = m.conversationId || conv.id;
  const cuenta = (ev.account || {}).accountId || env.ZERNIO_ACCOUNT_ID || (ev.account || {}).id;
  const tel = canal ? datosCliente.tel || "" : telefonoDe(m, conv);
  if (canal && tel) ev.telCliente = tel;
  const nombre = (m.sender || {}).name || conv.participantName || "";
  const pais = canal && datosCliente.pais ? paisPorIso(datosCliente.pais) : paisPorNumero(tel);

  // Freno de gasto
  const hora = Math.floor(Date.now() / 3600e3), cont = (await s.get("contador")) || {};
  const n = cont.hora === hora ? cont.n : 0;
  if (n >= MAX_RESPUESTAS_HORA) {
    if (esSeguimiento) return;
    await s.put("humanoHasta", Date.now() + horasHumano(env) * 3600e3);
    await anotar(env, { ...resumenEv(ev), decision: "freno: demasiadas respuestas en una hora, pasa a Alexander" });
    await central(env, "agregar", { tipo: "freno", canal, cid, tel, nombre, motivo: "muchas respuestas en una hora en este chat" });
    return avisarTelegram(env, ev, "🛑 <b>Freno del agente</b>: muchas respuestas en una hora en este chat, atiéndelo tú", "");
  }

  // Historial (de Zernio) + el mensaje actual si aún no aparece
  const hist = await leerHistorial(env, cid, cuenta);
  const tEste = tiempoDe(m) || Date.parse(ev.timestamp) || Date.now();
  if (!esSeguimiento && !hist.some((x) => x.direction === "incoming" && Math.abs(tiempoDe(x) - tEste) < 3000)) {
    hist.push({ id: m.platformMessageId || m.id, direction: "incoming", message: textoDe(m), attachments: m.attachments || [], metadata: m.metadata || {}, sentAt: m.sentAt || ev.timestamp });
  } else if (m.metadata && m.metadata.quotedMessageId) {
    const x = hist.find((y) => y.direction === "incoming" && Math.abs(tiempoDe(y) - tEste) < 3000);
    if (x && !(x.metadata && x.metadata.quotedMessageId)) x.metadata = { ...(x.metadata || {}), quotedMessageId: m.metadata.quotedMessageId };
  }
  hist.sort((a, b) => tiempoDe(a) - tiempoDe(b));

  // ¿Alguien ya respondió después de este mensaje? ¿Alexander escribió en las últimas horas?
  const mios = (await s.get("mios")) || [];
  const delAgente = (x) => mios.includes(x.id) || x.sentVia === "api" || Boolean(canal && ((x.sentVia && x.sentVia !== "human") || PRESENTACION_IA.test(textoDe(x))));
  const ignorarAntes = (await s.get("ignorarHumanoAntes")) || 0;
  const marca = modoCanal(env, m) === "prueba" ? { prueba: true, cid } : {};
  const salientesReales = hist.filter((x) => x.direction === "outgoing" && !esAutomatico(x) && !esRespuestaAutomatica(x, hist));
  if (!esSeguimiento && salientesReales.some((x) => tiempoDe(x) > tEste)) return anotar(env, { ...resumenEv(ev), ...marca, decision: "no responde: ya se respondió después de ese mensaje" });
  const bloqueo = salientesReales.filter((x) => !delAgente(x) && tiempoDe(x) > ignorarAntes && Date.now() - tiempoDe(x) < horasHumano(env) * 3600e3).pop();
  if (bloqueo) {
    await s.put("humanoHasta", Date.now() + horasHumano(env) * 3600e3);
    return anotar(env, { ...resumenEv(ev), ...marca, decision: `no responde: Alexander escribió en este chat en las últimas ${horasHumano(env)} h`,
      mensajeQueBloquea: { hora: horaCO(tiempoDe(bloqueo)), origen: fuenteDe(bloqueo) || bloqueo.sentVia || "desconocido" } });
  }
  // Seguimiento: solo si el cliente no volvió a escribir, lo último es de la asistente y sigue abierta la ventana de 24 h de WhatsApp
  if (esSeguimiento) {
    const ultimo = hist[hist.length - 1], ultEntrante = hist.filter((x) => x.direction === "incoming").map(tiempoDe).reduce((a, b) => Math.max(a, b), 0);
    const motivo = !ultimo || ultimo.direction !== "outgoing" || !delAgente(ultimo) ? "lo último del chat no es de la asistente"
      : Date.now() - ultEntrante > VENTANA_SEGUIMIENTO_MS ? "ya pasó la ventana de 24 h de WhatsApp" : !enHorarioSeguimiento(Date.now()) ? "fuera de 9 a. m. a 8 p. m." : "";
    if (motivo) return anotar(env, { ...resumenEv(ev), decision: `seguimiento cancelado: ${motivo}` });
  }

  // ¿Es la primera vez que la asistente responde en este chat? Entonces se presenta como IA
  const N = nombreAgente(env);
  const perfilAntes = (await s.get("perfil")) || {};
  const idiomaAntes = idiomaValido(perfilAntes.idioma);
  const primera = !(perfilAntes.respuestasAgente > 0) && !hist.some((x) => x.direction === "outgoing" && delAgente(x));

  // Último turno del cliente: lo que escribió después de la última respuesta del negocio
  const herramientas = []; // lo que se anota en el diagnóstico (sin texto de los mensajes)
  const idxSal = hist.map((x) => x.direction).lastIndexOf("outgoing");
  const turno = esSeguimiento ? [] : hist.slice(idxSal + 1).filter((x) => x.direction === "incoming");
  const ultimoNegocio = idxSal >= 0 ? hist[idxSal] : null;

  // "ok", "gracias", 👍 después de un mensaje que no preguntaba nada: no se responde (repetir la confirmación suena a robot)
  if (!esSeguimiento && turno.length && ultimoNegocio && turno.every((x) => !(x.attachments || []).length) && esAcuse(turno.map(textoDe).join(" "))
    && !/\?/.test(textoDe(ultimoNegocio))) {
    return anotar(env, { ...resumenEv(ev), ...marca, decision: "no responde: el cliente solo confirmó (ok, gracias o un emoji) y no había pregunta pendiente" });
  }

  // El aviso de Zernio puede traer el adjunto más completo (con su id) que el historial: se combinan
  const xEste = turno.find((x) => Math.abs(tiempoDe(x) - tEste) < 3000);
  if (xEste && (m.attachments || []).length && !(xEste.attachments || []).length) xEste.attachments = m.attachments;
  const audioAviso = (m.attachments || []).find(esAudio);
  if (xEste && audioAviso) {
    const h = (xEste.attachments || []).find(esAudio);
    if (!h) xEste.attachments = [...(xEste.attachments || []), audioAviso];
    else if (!((h.payload || {}).id) && (audioAviso.payload || {}).id) Object.assign(h, { payload: { ...(h.payload || {}), ...audioAviso.payload }, url: h.url || audioAviso.url });
  }
  let audiosFallidos = 0, transcritos = 0;
  const imagenes = []; // fotos del cliente que el modelo va a mirar
  for (const x of turno) {
    for (const a of (x.attachments || []).filter(esImagen)) {
      if (imagenes.length >= MAX_FOTOS_CLIENTE) break;
      const r = await descargarMedia(env, a, cuenta).catch((e) => ({ buf: null, detalle: "error: " + String((e && e.message) || e).slice(0, 100) }));
      const tipo = r.buf ? tipoImagen(r.buf, r.formato) : "";
      if (tipo && r.buf.byteLength <= MAX_IMAGEN_BYTES) {
        imagenes.push({ tipo, datos: aBase64(r.buf) }); a._vista = imagenes.length;
        herramientas.push(`foto del cliente n.º ${imagenes.length}: la ve (${Math.round(r.buf.byteLength / 1024)} KB)`);
      } else { a._fallida = true; herramientas.push(`foto del cliente: no se pudo abrir (${r.buf ? (tipo ? "muy pesada" : "formato no soportado") : r.detalle})`); }
    }
    const a = (x.attachments || []).find(esAudio);
    if (!a) {
      const otros = (x.attachments || []).filter((y) => !esImagen(y));
      if (otros.length) herramientas.push(`adjunto: ${otros.map(describirAdjunto).join("; ")}`);
      continue;
    }
    if (transcritos >= 3) continue;
    const r = await transcribir(env, a, cuenta).catch((e) => ({ texto: "", detalle: "error: " + String((e && e.message) || e).slice(0, 120) }));
    herramientas.push(`audio (${describirAdjunto(a)}): ${r.detalle}`);
    if (r.texto) { x.transcripcion = r.texto; transcritos++; } else { x.audioFallido = true; audiosFallidos++; }
  }
  // Idioma de esta conversación: el guardado; si aún no hay, el que se note en lo que escribió el cliente
  const idiomaTurno = detectarIdioma(turno.map((x) => [textoDe(x), x.transcripcion || ""].join(" ")).join(" "));
  const idiomaCliente = idiomaAntes || idiomaTurno || detectarIdioma(hist.filter((x) => x.direction === "incoming").map(textoDe).join(" "));
  const TX = textos(idiomaCliente || "es");

  // Si un audio no se pudo escuchar, no se le pregunta al modelo: se le pasa el chat a Alexander de una vez
  if (audiosFallidos) {
    const saludoIni = `${TX.saludo(horaDeCO(Date.now()))} ${TX.amigo}, ${TX.presenta(N)}\n`;
    const textoCesion = `${primera ? saludoIni : ""}${TX.audio(enHorario(Date.now()))}`;
    await s.put("enviandoHasta", Date.now() + 120e3);
    const mid = await enviarZernio(env, cid, cuenta, { message: textoCesion });
    await s.put("mios", [...mios, mid].filter(Boolean).slice(-60));
    await s.put("contador", { hora, n: n + 1 });
    await s.put("humanoHasta", Date.now() + horasHumano(env) * 3600e3);
    await avisarTelegram(env, ev, "🎙️ <b>Audio que el agente no pudo escuchar</b>, atiéndelo tú", "audio sin transcribir", "", textoCesion);
    await central(env, "agregar", { tipo: "cedido", canal, cid, tel, nombre, motivo: "audio que no se pudo escuchar" });
    return anotar(env, { ...resumenEv(ev), ...marca, decision: "cedió a Alexander: audio que no se pudo escuchar", herramientas: herramientas.slice(0, 8) });
  }

  // Consulta al modelo
  const ahora = Date.now();
  const campana = ((m.metadata || {}).ad || {}).campaignName || (conv.adAttribution || {}).campaignName || "";
  const previo = hist.some((x) => tiempoDe(x) < ahora - 2 * DIA * 1000);
  // Saluda solo al empezar: primera respuesta, o si el negocio no le escribe hace más de 12 horas
  const ultSalida = hist.filter((x) => x.direction === "outgoing").map(tiempoDe).reduce((a, b) => Math.max(a, b), 0);
  const saludar = !esSeguimiento && (primera || !ultSalida || ahora - ultSalida > SALUDO_HORAS * 3600e3);
  const saludo = TX.saludo(horaDeCO(ahora));
  const fotosYa = Object.fromEntries(Object.entries((await s.get("fotosEnviadas")) || {}).filter(([, t]) => ahora - t < FOTOS_DIAS * DIA * 1000));
  const fotosMsg = (await s.get("fotosMsg")) || {}; // id del mensaje de WhatsApp → producto de la foto
  const productos = await productosActuales(env);
  const nombreProd = (id) => (productos.find((p) => p.id === id) || {}).nombre || id;
  const fotosTexto = Object.entries(fotosYa).map(([id, t]) => `${nombreProd(id)} (id ${id}, ${horaCO(t)})`).join("; ");
  // En Facebook el número lo escribe el cliente (puede ser el de otra persona): no se muestran pedidos con él
  const susPedidos = canal ? [] : await pedidosDelCliente(env, tel).catch(() => []);
  const moneda = pais.iso && pais.iso !== "CO" ? monedaDe(pais.iso) : "COP";
  const sistema = `${CONOCIMIENTO.replaceAll("{NOMBRE}", N)}

DATOS DE LA TIENDA (hoy)
${datosTienda(env, productos)}
Hoy es ${fechaCO(ahora)} (hora de Colombia), ${enHorario(ahora) ? "dentro" : "FUERA"} del horario de atención. Mañana es ${diaCO(ahora + 86400e3)}.
Para decir qué día es hoy, mañana o un día de la semana, usa SOLO esta fecha: nunca calcules tú el día de la semana.${canal ? "\n\n" + conocimientoCanal(red) : ""}`;
  const llamadaAg = (() => { const e = perfilAntes.llamadaEvento; return e && Date.parse(e.inicio) > Date.now() - 15 * 60000 ? e : null; })();
  const ultimosAgente = hist.filter((x) => x.direction === "outgoing" && delAgente(x) && textoDe(x)).slice(-3).map(textoDe);
  const pedido = `CLIENTE
- Nombre en ${red}: ${nombre || "(desconocido)"}
${canal ? `- Número de WhatsApp que dio el cliente: ${tel ? "+" + tel : "ninguno todavía"}
- País (lo dijo el cliente)` : "- País por el número"}: ${canal && !pais.iso ? "no se sabe: pregúntaselo antes de dar precios" : pais.nombre}${moneda !== "COP" ? ` (cliente internacional: precios en ${moneda}${moneda !== "USD" ? " y USD" : ""}, con las herramientas)` : ""}
- Idioma de la conversación: ${idiomaAntes ? `${IDIOMAS[idiomaAntes] || idiomaAntes}. Escribe TODO el mensaje en ${IDIOMAS[idiomaAntes] || idiomaAntes}, aunque estas instrucciones y los datos estén en español. Cámbialo solo si el cliente ahora escribe en otro idioma o te pide otro.` : idiomaCliente ? `${IDIOMAS[idiomaCliente] || idiomaCliente} (por lo que escribe el cliente). Respóndele en ese idioma.` : "aún no se sabe: respóndele en el idioma en que te escribe el cliente."}
- ¿Ya había escrito antes?: ${previo ? "sí, tiene historial con el negocio" : "no, parece cliente nuevo"}
- Primera respuesta tuya en este chat: ${primera ? "sí (preséntate)" : "no"}
- Saludo en esta respuesta: ${saludar ? `sí, una sola vez al inicio: "${saludo}"` : "NO (ya están conversando: ve directo a la respuesta, aunque el cliente salude)"}
- Llamada agendada con Alexander: ${llamadaAg ? `${llamadaAg.cuando} (ya está CONFIRMADA: no se la vuelvas a confirmar salvo que el cliente pregunte; si quiere cambiarla: horarios_llamada y agendar_llamada con la nueva hora, se mueve la misma cita; si ya no la quiere: cancelar_llamada)` : "ninguna"}
- Fotos ya enviadas en este chat: ${fotosTexto || "ninguna"}
- Tus últimos mensajes en este chat (NO los repitas ni repitas su idea): ${ultimosAgente.length ? ultimosAgente.map((t) => `"${t.replace(/\s+/g, " ").slice(0, 160)}"`).join(" · ") : "ninguno"}
- Pedidos de este cliente (buscados por su número de WhatsApp): ${canal ? "no se pueden ver desde aquí" : susPedidos.length ? "\n" + susPedidos.map((x) => "  • " + x).join("\n") : "ninguno registrado con este número"}
${campana ? `- Llegó por el anuncio: ${campana}\n` : ""}${imagenes.length ? `- El cliente mandó ${imagenes.length} foto(s): las ves abajo, junto con fotos de referencia de nuestro catálogo. Míralas y compáralas.\n` : ""}
HISTORIAL (lo más antiguo arriba; NEGOCIO incluye mensajes de Alexander y del asistente)
${hist.slice(-HISTORIAL).map((x) => lineaHistorial(x, { fotosMsg, porId: new Map(hist.filter((y) => y.id).map((y) => [y.id, y])) })).join("\n")}

${esSeguimiento ? `SEGUIMIENTO: el cliente no ha vuelto a escribir desde tu último mensaje (hace unas ${Math.round((ahora - ultSalida) / 3600e3)} h). Escribe UN mensaje corto (máximo 2 líneas), cálido y sin presión, en su idioma, para retomar justo donde quedó la conversación: una pregunta concreta que le ayude a decidir (la referencia, la cantidad, la medida o si le cotizas el envío a su ciudad). No repitas precios ni listas, no menciones que es un seguimiento ni que es automático, no saludes con "buenos días". Si la conversación terminó (dijo que no, ya compró, solo saludó o se le pasó a Alexander), usa no_responder = true.` : "Responde al último turno del cliente."} Usa las herramientas para cualquier precio, envío o moneda y termina SIEMPRE con la herramienta responder.`;
  // Fotos del cliente + fotos de referencia del catálogo (una por producto) para que el modelo las compare
  const contenido = imagenes.length ? [{ type: "text", text: pedido },
    ...imagenes.flatMap((im, i) => [{ type: "text", text: `FOTO DEL CLIENTE n.º ${i + 1}:` }, { type: "image", source: { type: "base64", media_type: im.tipo, data: im.datos } }]),
    { type: "text", text: "FOTOS DE REFERENCIA DE NUESTRO CATÁLOGO (id → producto). Úsalas para reconocer de qué producto es la foto del cliente:" },
    ...productos.filter((p) => !agotado(p)).slice(0, 12).flatMap((p) => [{ type: "text", text: `${p.id} → ${p.nombre}` }, { type: "image", source: { type: "url", url: fotoProducto(p) } }])]
    : pedido;

  const ctxH = { canal, guardarDatos: (d) => s.put("datosCliente", d), pais: pais.iso, paisNombre: pais.nombre, tel, cid, nombreWA: nombre, registro: herramientas, llamadaActual: llamadaAg, idioma: idiomaAntes, idiomaTurno, ultimosAgente };
  let decision;
  try { decision = await pensar(env, sistema, contenido, ctxH); }
  catch (e) { // si una foto de referencia no se pudo cargar, se intenta solo con las fotos del cliente
    if (!imagenes.length || !/Modelo 400/.test(String((e && e.message) || ""))) throw e;
    herramientas.push("fotos de referencia: el modelo no las pudo abrir; se intentó solo con las del cliente");
    decision = await pensar(env, sistema, contenido.filter((b) => !(b.type === "image" && b.source.type === "url")), ctxH);
  }
  if (decision.entendi) herramientas.unshift("entendió: " + String(decision.entendi).replace(/\s+/g, " ").slice(0, 200));
  if (canal && ctxH.tel) ev.telCliente = ctxH.tel;
  const idioma = idiomaValido(decision.idioma) || idiomaAntes || idiomaCliente || "es";
  const T2 = textos(idioma);

  // Si el cliente siguió escribiendo mientras se armaba la respuesta, esta se descarta: se responde todo junto en un momento
  if (!esSeguimiento && (await s.get("pendiente"))) {
    return anotar(env, { ...resumenEv(ev), ...marca, decision: "respuesta descartada: el cliente siguió escribiendo; se responde todo junto", ...(herramientas.length ? { herramientas: herramientas.slice(0, 8) } : {}) });
  }

  // Enviar
  let texto = decision.no_responder ? "" : String(decision.mensaje || "").trim().slice(0, 1500);
  // Saludo: si ya están conversando, se quita aunque el modelo lo ponga; si toca saludar, según la hora
  if (idioma === "es") texto = saludar ? corregirSaludo(texto, saludo) : quitarSaludo(texto);
  // Si dijo que no tiene la información, el chat pasa a Alexander aunque el modelo olvide marcar ceder
  if (dijoNoSe(texto) && !decision.ceder) {
    decision.ceder = true;
    decision.motivo_cesion = decision.motivo_cesion || `No tenía la información${decision.resumen ? ": " + decision.resumen : ""}`;
  }
  // En el primer mensaje del chat siempre se presenta como asistente con IA, aunque el modelo lo olvide
  // Aviso obligatorio de IA al inicio de cada chat (política de uso de Anthropic): si falta, se agrega
  const avisaIA = (t) => /\(IA\)|\(AI\)|\bIA\b|\bAI\b|inteligencia artificial|artificial intelligence|intelig[eê]ncia artificial/i.test(t);
  if (primera && texto && !texto.toLowerCase().includes(N.toLowerCase())) {
    const resto = idioma === "es" ? quitarSaludo(texto, true) : texto;
    texto = `${textos(idioma).saludo(horaDeCO(ahora))} ${T2.amigo}, ${T2.presenta(N)}\n\n${resto || T2.ayuda}`;
  }
  else if (primera && texto && !avisaIA(texto)) { const i = texto.toLowerCase().indexOf(N.toLowerCase()); texto = texto.slice(0, i + N.length) + (idioma === "es" || idioma === "pt" ? " (IA)" : " (AI)") + texto.slice(i + N.length); }
  texto = jefe(texto, idioma); // "mi jefe Alexander", no "Alexander" a secas
  if (canal) texto = sinNegrita(texto); // Messenger e Instagram muestran los asteriscos tal cual
  // Fotos: no se repiten las ya enviadas en este chat, salvo que el cliente las pida de nuevo (reenviar_fotos)
  const pedidas = [...new Set((decision.no_responder ? [] : decision.fotos || []).filter((id) => productos.some((p) => p.id === id)))];
  const fotos = (decision.reenviar_fotos ? pedidas : pedidas.filter((id) => !fotosYa[id])).slice(0, MAX_FOTOS);
  const enviados = [];
  if (texto || fotos.length) await s.put("enviandoHasta", Date.now() + 120e3);
  if (texto) enviados.push(await enviarZernio(env, cid, cuenta, { message: texto }));
  for (const id of fotos) {
    const p = productos.find((x) => x.id === id);
    const mid = await enviarZernio(env, cid, cuenta, { attachmentUrl: fotoProducto(p), attachmentType: "image" }).catch(() => null);
    if (mid !== null) fotosYa[id] = Date.now();
    if (mid) fotosMsg[mid] = id;
    enviados.push(mid || "");
  }
  if (fotos.length) { await s.put("fotosEnviadas", fotosYa); await s.put("fotosMsg", Object.fromEntries(Object.entries(fotosMsg).slice(-80))); }
  await s.put("mios", [...mios, ...enviados.filter(Boolean)].slice(-60));
  if (enviados.length) await s.put("contador", { hora, n: n + 1 });

  // Ceder / avisar
  if (decision.ceder) {
    await s.put("humanoHasta", Date.now() + horasHumano(env) * 3600e3);
    const etiqueta = etiquetaLead(decision.temperatura);
    await avisarTelegram(env, ev, `🤝 <b>Te paso un cliente de ${red}</b>${etiqueta ? ` · ${etiqueta}` : ""}`, decision.motivo_cesion, decision.resumen, texto);
    await central(env, "agregar", { tipo: "cedido", canal, cid, tel: ctxH.tel, nombre, motivo: decision.motivo_cesion, resumen: decision.resumen, temperatura: temperaturaValida(decision.temperatura) });
  } else if (decision.avisar) {
    await avisarTelegram(env, ev, "👀 <b>Pendiente de este cliente</b> (el agente sigue atendiendo)", decision.motivo_aviso, decision.resumen, texto);
    await central(env, "agregar", { tipo: "aviso", canal, cid, tel: ctxH.tel, nombre, motivo: decision.motivo_aviso, resumen: decision.resumen });
  }

  await anotar(env, { ...resumenEv(ev), decision: `${esSeguimiento ? "seguimiento: " : ""}${enviados.length ? `respondió (${enviados.filter(Boolean).length} mensaje(s))` : "no respondió (no hacía falta)"}${decision.ceder ? ", cedió a Alexander: " + (decision.motivo_cesion || "") : ""}${decision.avisar ? ", avisó a Alexander" : ""}`,
    ...(herramientas.length ? { herramientas: herramientas.slice(0, 8) } : {}) });

  // Seguimiento: un solo mensaje para retomar, si la venta quedó abierta (el modelo lo marca) y el cliente no vuelve a escribir
  const seguimientos = (perfilAntes.seguimientos || []).filter((t) => ahora - t < 7 * DIA * 1000);
  if (esSeguimiento) seguimientos.push(ahora);
  else if (seguimientoActivo(env) && decision.seguimiento && enviados.length && !decision.ceder && !ctxH.llamada && !llamadaAg && !seguimientos.length) {
    const en = horaSeguimiento(tEste, ahora);
    if (en) { await s.put("seguimiento", { en, ev }); herramientas.push(`seguimiento programado: ${horaCO(en)}`); }
  }

  // CRM mínimo, en la memoria del chat (no gasta escrituras de KV)
  {
    const antes = (await s.get("perfil")) || {};
    const perfil = {
      ...antes, nombre: nombre || antes.nombre, telefono: ctxH.tel, ...(canal ? { canal } : {}), pais: ctxH.pais || antes.pais, conversacion: cid, idioma,
      primerContacto: antes.primerContacto || new Date(tiempoDe(hist[0]) || ahora).toISOString(), ultimoContacto: new Date(ahora).toISOString(),
      anuncio: campana || antes.anuncio || "", resumen: decision.resumen || antes.resumen || "",
      cesiones: (antes.cesiones || 0) + (decision.ceder ? 1 : 0), respuestasAgente: (antes.respuestasAgente || 0) + (enviados.length ? 1 : 0),
      seguimientos, ...(decision.temperatura ? { temperatura: temperaturaValida(decision.temperatura) || antes.temperatura || "" } : {}),
      ...(ctxH.llamada ? { llamada: ctxH.llamada } : {}),
      ...(ctxH.llamadaCancelada ? { llamada: "cancelada" } : {}),
      ...(ctxH.llamadaEvento !== undefined ? { llamadaEvento: ctxH.llamadaEvento } : {}),
    };
    await s.put("perfil", perfil);
    // CRM central (otro módulo): si existe, se le pasa la ficha del contacto
    if (H.registrarContacto && (!canal || ctxH.tel)) await H.registrarContacto(env, { tel: ctxH.tel, ...(canal ? { tipo: canal } : { cid }), nombre: perfil.nombre || "", pais: perfil.pais || "", resumen: perfil.resumen, temperatura: perfil.temperatura || "", idioma, productos: pedidas, humano: Boolean(decision.ceder) }).catch((e) => console.log("CRM", e && e.message));
  }
  // El cliente confirmó la compra: el pedido se crea solo en la app (nombre, celular, ciudad, dirección, productos y total)
  if (!esSeguimiento && (decision.pedido_confirmado || (decision.ceder && /va a pagar/i.test(decision.motivo_cesion || "")))) {
    await armarPedido(env, { canal, cid, cuenta, tel: ctxH.tel, nombre, origen: "talia", hist });
  }
}

// ---- Seguimiento: apagado salvo AGENTE_SEGUIMIENTO = "si" ----
const VENTANA_SEGUIMIENTO_MS = 23.5 * 3600e3; // WhatsApp solo deja escribir libremente dentro de las 24 h desde el último mensaje del cliente
export const seguimientoActivo = (env) => /^s[ií]$/i.test(String((env && env.AGENTE_SEGUIMIENTO) || "").trim());
const enHorarioSeguimiento = (ms) => { const h = horaDeCO(ms), d = new Date(ms - 5 * 3600e3).getUTCDay(); return d !== 0 && h >= 9 && h < 20; };
// La hora más tardía posible dentro de la ventana de WhatsApp (unas 21 h después del cliente), en horario de 9 a. m. a 8 p. m. y sin domingos
export function horaSeguimiento(tCliente, ahora = Date.now()) {
  const min = ahora + 3 * 3600e3;
  for (let t = tCliente + 21 * 3600e3; t >= min; t -= 15 * 60000) if (enHorarioSeguimiento(t)) return t;
  return 0;
}

// Productos: el catálogo en vivo (si otro módulo lo conecta) o el catálogo fijo de la tienda
async function productosActuales(env) {
  if (H.catalogoVivo) {
    try { const l = await H.catalogoVivo(env); if (Array.isArray(l) && l.length) return l; }
    catch (e) { console.log("catálogo en vivo", e && e.message); }
  }
  return H.Tienda.PRODUCTOS;
}
// Agotado: sin unidades y no se fabrica por encargo (lo dice el catálogo en vivo; el catálogo fijo nunca está agotado)
const agotado = (p) => Boolean(p && (p.agotado || p.modo === "agotado" || (Number.isFinite(p.stock) && p.stock <= 0 && p.modo !== "bajo_pedido")));
const fotoProducto = (p) => (p && Array.isArray(p.fotos) && p.fotos[0]) || `${H.Tienda.NEGOCIO.sitio}/fotos/${p && p.id}/1.jpg`;

// ¿Salió del celular apenas unos segundos después del mensaje del cliente? Entonces lo mandó la app sola.
function esRespuestaAutomatica(x, hist) {
  const t = tiempoDe(x); let prev = 0;
  for (const y of hist) { const ty = tiempoDe(y); if (y.direction === "incoming" && ty <= t && ty > prev) prev = ty; }
  return Boolean(prev) && t - prev <= AUTOMATICO_MS;
}

// ¿De qué producto es una foto? Por el id del mensaje (fotos que mandó la asistente) o por su enlace (/fotos/{producto}/)
function productoDeFoto(x, a, c) {
  const porMsg = (c.fotosMsg || {})[x.id];
  const porUrl = [a && a.url, a && a.previewUrl].map((u) => (String(u || "").match(/\/fotos\/([a-z0-9-]+)\//) || [])[1]).find(Boolean);
  const id = porMsg || porUrl;
  const p = id && H.Tienda.PRODUCTOS.find((y) => y.id === id);
  return p ? p.nombre : "";
}
function describirFoto(x, a, c) {
  const nombre = productoDeFoto(x, a, c);
  return nombre ? `[FOTO enviada: ${nombre}]` : "[FOTO enviada, sin saber de qué producto]";
}
export function lineaHistorial(x, c = {}) {
  const quien = x.direction === "incoming" ? "CLIENTE" : "NEGOCIO";
  const adj = (x.attachments || []).map((a) => (esAudio(a)
    ? (x.transcripcion ? `[AUDIO transcrito: "${x.transcripcion}"]` : x.direction === "incoming" ? "[AUDIO del cliente]" : "[AUDIO]")
    : x.direction === "outgoing" && a.type === "image" ? describirFoto(x, a, c)
    : x.direction === "incoming" && a._vista ? `[FOTO del cliente n.º ${a._vista}: la ves adjunta abajo]`
    : x.direction === "incoming" && esImagen(a) ? (a._fallida ? "[FOTO del cliente que no se pudo abrir]" : "[FOTO del cliente, de un mensaje anterior]")
    : `[${String(a.type || "adjunto").toUpperCase()} que no puedes ver]`)).join(" ");
  const t = textoDe(x).replace(/^\[unsupported message\]$/i, "[mensaje no soportado]");
  // Si el cliente respondió seleccionando un mensaje (por ejemplo, una foto), se dice cuál
  const q = (x.metadata || {}).quotedMessageId;
  let cita = "";
  if (q && x.direction === "incoming") {
    const citado = c.porId && c.porId.get(q);
    const foto = citado && (citado.attachments || []).find((a) => a.type === "image");
    if (citado && foto && citado.direction === "outgoing") cita = `(responde a esta foto: ${describirFoto(citado, foto, c)})`;
    else if (citado) cita = `(responde a: "${textoDe(citado).slice(0, 80) || "[adjunto]"}")`;
    else if ((c.fotosMsg || {})[q]) cita = `(responde a esta foto: ${describirFoto({ id: q }, null, c)})`;
    else cita = "(responde a un mensaje anterior que no está en el historial)";
  }
  return `[${horaCO(tiempoDe(x))}] ${quien}: ${[cita, adj, t].filter(Boolean).join(" ").slice(0, 700)}`;
}

// Pasa a texto los últimos audios del chat (cliente y negocio) antes de leer un pedido
export async function transcribirHistorial(env, hist, cuenta) {
  const conAudio = hist.filter((x) => !x.transcripcion && (x.attachments || []).some(esAudio)).slice(-6);
  await Promise.all(conAudio.map(async (x) => {
    const r = await transcribir(env, x.attachments.find(esAudio), cuenta).catch(() => null);
    if (r && r.texto) x.transcripcion = r.texto;
  }));
}

export async function leerHistorial(env, cid, cuenta) {
  const u = `${ZERNIO}/inbox/conversations/${encodeURIComponent(cid)}/messages?accountId=${encodeURIComponent(cuenta || "")}&limit=${HISTORIAL + 10}&sortOrder=desc`;
  const r = await fetch(u, { headers: { Authorization: `Bearer ${env.ZERNIO_API_KEY}` }, signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error("Zernio historial " + r.status);
  const d = await r.json();
  return (d.messages || d.data || []).filter((x) => !x.isDeleted).reverse();
}

async function enviarZernio(env, cid, cuenta, cuerpo) {
  const r = await fetch(`${ZERNIO}/inbox/conversations/${encodeURIComponent(cid)}/messages`, {
    method: "POST", signal: AbortSignal.timeout(15000),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.ZERNIO_API_KEY}` },
    body: JSON.stringify({ accountId: cuenta, ...cuerpo }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.success === false) throw new Error(`Zernio envío ${r.status} ${JSON.stringify(d).slice(0, 200)}`);
  return (d.data || {}).messageId || "";
}

// ¿Es una nota de voz o un audio? WhatsApp y Zernio pueden marcarlo como audio, voice o ptt, o solo con el tipo de archivo
function esAudio(a) {
  if (!a) return false;
  const p = a.payload || {};
  const tipo = String(a.type || "").toLowerCase(), mime = String(a.mimeType || a.mime_type || p.mimeType || p.mime_type || "").toLowerCase();
  return ["audio", "voice", "ptt"].includes(tipo) || mime.startsWith("audio/") || Boolean(p.voice) || /\.(ogg|oga|opus|mp3|m4a|aac|amr|wav)(\?|$)/i.test(String(a.url || ""));
}
// ¿Es una foto? (los stickers no cuentan)
export function esImagen(a) {
  if (!a || esAudio(a)) return false;
  const p = a.payload || {}, tipo = String(a.type || "").toLowerCase(), mime = String(a.mimeType || a.mime_type || p.mimeType || p.mime_type || "").toLowerCase();
  if (tipo === "sticker") return false;
  return tipo === "image" || tipo === "photo" || mime.startsWith("image/") || (!tipo && /\.(jpe?g|png|webp)(\?|$)/i.test(String(a.url || "")));
}
// Formato real de la imagen por sus primeros bytes (el modelo acepta JPG, PNG, GIF y WEBP)
function tipoImagen(buf, ct) {
  const b = new Uint8Array(buf.slice(0, 12)), txt = (i, n) => String.fromCharCode(...b.slice(i, i + n));
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (b[0] === 0x89 && txt(1, 3) === "PNG") return "image/png";
  if (txt(0, 3) === "GIF") return "image/gif";
  if (txt(0, 4) === "RIFF" && txt(8, 4) === "WEBP") return "image/webp";
  return "";
}
// Para el diagnóstico: tipo y formato del adjunto, sin enlaces ni contenido
function describirAdjunto(a) {
  const p = (a && a.payload) || {};
  const formato = (a && (a.mimeType || a.mime_type)) || p.mimeType || p.mime_type;
  const u = urlAbsoluta((a && a.url) || p.url || p.link);
  return [`tipo=${String((a && a.type) || "?").slice(0, 20)}`, formato ? `formato=${String(formato).slice(0, 30)}` : "", p.id ? "con id" : "sin id",
    u ? `url=${formaUrl(u)}` : (a && a.url) ? `url rara="${String(a.url).slice(0, 40)}"` : "sin url",
    `campos=${Object.keys(a || {}).join(",").slice(0, 80)}${Object.keys(p).length ? ` payload=${Object.keys(p).join(",").slice(0, 60)}` : ""}`].filter(Boolean).join(" ");
}
// Enlaces de Zernio: pueden venir completos, sin "https:" o como ruta (/api/v1/...). Se completan para poder abrirlos.
function urlAbsoluta(u) {
  const t = String(u || "").trim();
  if (!t || /^(data|blob|javascript|file):/i.test(t)) return "";
  let completa;
  if (/^https?:\/\//i.test(t)) completa = t;
  else if (t.startsWith("//")) completa = "https:" + t;
  else if (t.startsWith("/v1/")) completa = "https://zernio.com/api" + t;
  else if (t.startsWith("/")) completa = "https://zernio.com" + t;
  else if (/^api\//i.test(t)) completa = "https://zernio.com/" + t;
  else if (/^v1\//i.test(t)) completa = "https://zernio.com/api/" + t;
  else if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/|$)/i.test(t)) completa = "https://" + t;
  else return "";
  try { return new URL(completa).toString(); } catch { return ""; }
}
// Para el diagnóstico: sitio y ruta del enlace, sin parámetros ni identificadores largos
function formaUrl(u) {
  try { const x = new URL(u); return (x.hostname + x.pathname).replace(/[A-Za-z0-9_=-]{12,}/g, "…").slice(0, 70); } catch { return "?"; }
}

// Descarga un adjunto (audio o foto) como dice Zernio (GET /whatsapp/media/{id}?accountId, con la clave).
// La clave de Zernio solo se manda a zernio.com, nunca a otro sitio. Devuelve { buf, formato, notas } o { buf: null, detalle }.
async function descargarMedia(env, a, cuenta) {
  const clave = { Authorization: `Bearer ${env.ZERNIO_API_KEY}` };
  const p = a.payload || {};
  const esZernio = (u) => { try { const h = new URL(u).hostname; return h === "zernio.com" || h.endsWith(".zernio.com"); } catch { return false; } };
  const enlaces = [...new Set([a.url, p.url, p.link].map(urlAbsoluta).filter(Boolean))];
  // El id del archivo también puede venir dentro del enlace (/whatsapp/media/{id} o ?mediaId=)
  const idsEnlace = enlaces.map((u) => { try { const x = new URL(u); return (x.pathname.match(/\/whatsapp\/media\/([^/?#]+)/) || [])[1] || x.searchParams.get("mediaId") || x.searchParams.get("media_id") || ""; } catch { return ""; } });
  const ids = [...new Set([p.id, p.mediaId, p.media_id, a.mediaId, a.media_id, a.id, ...idsEnlace].filter((x) => x && /^[\w.:=%-]{4,300}$/.test(String(x))).map((x) => decodeURIComponent(String(x))))];
  const intentos = [];
  if (cuenta) for (const id of ids) intentos.push({ nombre: "media", url: `${ZERNIO}/whatsapp/media/${encodeURIComponent(id)}?accountId=${encodeURIComponent(cuenta)}`, headers: clave });
  for (const u of enlaces) intentos.push({ nombre: `url(${formaUrl(u)})`, url: u, headers: esZernio(u) ? clave : {} });
  if (!intentos.length) return { buf: null, detalle: "el adjunto no trae id ni url" };
  const notas = [];
  let buf = null, formato = "";
  for (let k = 0; k < intentos.length && k < 8; k++) {
    const i = intentos[k];
    const r = await fetch(i.url, { headers: i.headers, signal: AbortSignal.timeout(20000) })
      .catch((e) => ({ ok: false, status: /timeout|abort/i.test(String((e && e.name) || "")) ? "tiempo agotado" : "error " + String((e && e.message) || e).slice(0, 80) }));
    const ct = (r.headers && r.headers.get("content-type")) || "";
    if (r.ok && /json/i.test(ct)) { // algunas respuestas traen un enlace en vez del audio: se sigue ese enlace
      const j = await r.json().catch(() => null);
      const sig = j && [j.url, j.downloadUrl, j.download_url, (j.data || {}).url].map(urlAbsoluta).find(Boolean);
      notas.push(`${i.nombre} 200 json${sig ? " con enlace" : " sin audio"}`);
      if (sig) intentos.push({ nombre: "enlace", url: sig, headers: esZernio(sig) ? clave : {} });
      continue;
    }
    notas.push(`${i.nombre} ${r.status}`);
    if (r.ok) { buf = await r.arrayBuffer(); formato = ct; break; }
  }
  if (!buf) return { buf: null, detalle: `no se pudo descargar (${notas.join(", ")})` };
  return { buf, formato, notas };
}

// Descarga el audio y lo pasa a texto
async function transcribir(env, a, cuenta) {
  if (!env.AI) return { texto: "", detalle: "falta el enlace AI (Workers AI) en el Worker" };
  const p = a.payload || {};
  const d = await descargarMedia(env, a, cuenta);
  if (!d.buf) return { texto: "", detalle: d.detalle };
  const { buf, formato, notas } = d;
  const kb = Math.round(buf.byteLength / 1024), firma = firmaAudio(buf);
  const datos = `${notas.join(", ")}, ${kb} KB, ${formato || "formato ?"}, firma ${firma || "?"}`;
  if (buf.byteLength < 500 || buf.byteLength > 8 * 1024 * 1024) return { texto: "", detalle: `descargado (${datos}) pero el tamaño no sirve` };
  const tipo = /^audio\//i.test(formato) ? formato.split(";")[0] : TIPO_POR_FIRMA[firma] || String(a.mimeType || p.mimeType || "audio/ogg").split(";")[0];
  const b64 = aBase64(buf), fallos = [];
  const listo = (texto, con) => ({ texto: String(texto || "").trim().slice(0, 1000), detalle: `transcrito con ${con} (${datos})${fallos.length ? "; antes: " + fallos.join("; ") : ""}` });
  // 1) Whisper turbo. 2) Deepgram Nova-3, que recibe el tipo de archivo (sirve para notas de voz OGG/Opus). 3) Whisper clásico.
  try {
    const out = await env.AI.run(MODELO_VOZ, { audio: b64, language: "es", vad_filter: true,
      initial_prompt: "Cliente preguntando por espuelas para gallos, patapiojas, líneas, pares, docenas, envío, Interrapidísimo, contraentrega, Nequi." });
    if (String((out && out.text) || "").trim()) return listo(out.text, "Whisper turbo");
    fallos.push("turbo no entendió nada");
  } catch (e) { fallos.push("turbo falló: " + String((e && e.message) || e).slice(0, 100)); }
  for (const extra of [{ language: "es" }, {}]) {
    try {
      const out = await env.AI.run(MODELO_VOZ_NOVA, { audio: { body: b64, contentType: tipo }, ...extra });
      const alt = ((((out || {}).results || {}).channels || [])[0] || {}).alternatives || [];
      const texto = (alt[0] || {}).transcript || "";
      if (String(texto).trim()) return listo(texto, `Nova-3 (${tipo})`);
      fallos.push("nova no entendió nada"); break;
    } catch (e) { fallos.push(`nova${extra.language ? "" : " sin idioma"} falló: ` + String((e && e.message) || e).slice(0, 100)); }
  }
  if (buf.byteLength <= 4 * 1024 * 1024) {
    try {
      const out = await env.AI.run(MODELO_VOZ_RESPALDO, { audio: [...new Uint8Array(buf)] });
      if (String((out && out.text) || "").trim()) return listo(out.text, "Whisper clásico");
      fallos.push("respaldo no entendió nada");
    } catch (e) { fallos.push("respaldo falló: " + String((e && e.message) || e).slice(0, 100)); }
  }
  return { texto: "", detalle: `descargado (${datos}) pero no se pudo pasar a texto: ${fallos.join("; ")}` };
}

// Los primeros bytes dicen el formato real del archivo
const TIPO_POR_FIRMA = { OggS: "audio/ogg", RIFF: "audio/wav", ID3: "audio/mpeg", MP3: "audio/mpeg", ftyp: "audio/mp4", WebM: "audio/webm", fLaC: "audio/flac", AMR: "audio/amr" };
function firmaAudio(buf) {
  const b = new Uint8Array(buf.slice(0, 12)), txt = (i, n) => String.fromCharCode(...b.slice(i, i + n));
  if (txt(0, 4) === "OggS") return "OggS";
  if (txt(0, 4) === "RIFF") return "RIFF";
  if (txt(0, 3) === "ID3") return "ID3";
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return "MP3";
  if (txt(4, 4) === "ftyp") return "ftyp";
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "WebM";
  if (txt(0, 4) === "fLaC") return "fLaC";
  if (txt(0, 5) === "#!AMR") return "AMR";
  if (b[0] === 0x7b || b[0] === 0x3c) return "texto (no es audio)";
  return "";
}

async function avisarTelegram(env, ev, titulo, motivo, resumen, respuesta) {
  if (!H || !H.telegram) return;
  const m = ev.message || {}, tel = telefonoDe(m, ev.conversation) || ev.telCliente || "", canal = canalDe(m);
  const nombre = (m.sender || {}).name || (ev.conversation || {}).participantName || "Cliente";
  const partes = [titulo, `<b>Cliente:</b> ${esc(nombre)}${tel ? ` (+${tel})` : ""}`];
  if (motivo) partes.push(`<b>Motivo:</b> ${esc(motivo)}`);
  if (resumen) partes.push(`<b>Resumen:</b> ${esc(resumen)}`);
  const ultimo = textoDe(m);
  if (ultimo) partes.push(`<b>Último mensaje:</b> “${esc(ultimo.slice(0, 300))}”`);
  if (respuesta) partes.push(`<b>El agente respondió:</b> “${esc(respuesta.slice(0, 300))}”`);
  if (canal) partes.push(`<b>Canal:</b> ${nombreCanal(canal)}. Respóndele en la bandeja de tu página de Facebook (Meta Business Suite).`);
  if (tel) partes.push(`https://wa.me/${tel}`);
  await H.telegram(env, partes.join("\n"));
}

/* ---------------- 4. Datos de la tienda para el modelo ---------------- */
function datosTienda(env, productos = H.Tienda.PRODUCTOS) {
  const T = H.Tienda, N = T.NEGOCIO, I = T.ENVIO_INTERNACIONAL_USD, aj = T.AJUSTE_EMPAQUE;
  const l = [`Tienda en línea: ${N.sitio}`, `Horario de atención: ${N.horario}`, "Productos (id → descripción | precios en pesos colombianos):"];
  // Stock (si el catálogo en vivo lo trae): agotado = no se ofrece; bajo pedido = se ofrece aclarando que se fabrica
  const porOpcion = (p) => (p.stockPorOpcion && typeof p.stockPorOpcion === "object" ? ` Por opción: ${Object.entries(p.stockPorOpcion).map(([k, v]) => `${k} ${v}`).join(", ")}.` : "");
  const desc = (p) => `${p.descripcion ? ` Descripción: ${p.descripcion}` : ""}${agotado(p) ? " AGOTADO: no lo ofrezcas; si lo piden, dilo con amabilidad y ofrece otra referencia parecida." : p.modo === "bajo_pedido" ? ` Bajo pedido: se fabrica para el cliente${p.encargoDias ? ` (unos ${p.encargoDias} días hábiles)` : ""}.` : Number.isFinite(p.stock) ? ` Disponibles: ${p.stock}.${porOpcion(p)}` : ""}`;
  for (const p of productos) {
    if (p.tipo === "espuela") l.push(`- ${p.id} → ${p.nombre}${p.detalle ? ` (${p.detalle})` : ""}; medidas en líneas: ${p.medidas.join(", ")}; dureza: ${p.dureza || "—"}; precio por par (bolsa / caja): ${T.NIVELES.map((n) => `${n.nombre} ${pesos(p.precios[n.id] + aj.bolsa)} / ${pesos(p.precios[n.id] + aj.caja)}`).join(", ")}.${desc(p)}`);
    else if (p.tipo === "patapioja") l.push(`- ${p.id} → ${p.nombre}; colores: ${p.colores.map((c) => c.id).join(", ")}; precio por par: ${p.tramos.map((t) => `desde ${t.desde} pares ${pesos(t.precio)}`).join(", ")}.${desc(p)}`);
    else l.push(`- ${p.id} → ${p.nombre}; variantes: ${(p.variantes || []).map((v) => `${v.id} = ${v.nombre} ${v.precio != null ? pesos(v.precio) : `${pesos(v.unidad)} c/u o ${pesos(v.docena)} la docena`}`).join("; ")}.${desc(p)}`);
  }
  l.push(`Presentaciones de espuela: ${(T.PRESENTACIONES || []).map((x) => `${x.nombre.toLowerCase()} (${x.nota.toLowerCase()}${x.ajuste ? `; ${x.ajuste > 0 ? "+" : "−"}${pesos(Math.abs(x.ajuste))} por par frente a bolsa` : ""})`).join(", ")}.`);
  l.push(`Niveles de espuela según el total de pares: ${T.NIVELES.map((n) => `${n.nombre} desde ${n.desde}`).join(", ")}.`);
  if (T.MINIMO_PARES) l.push(`Pedido mínimo: ${T.MINIMO_PARES.espuela} pares de espuela o ${T.MINIMO_PARES.patapioja} pares de patapioja sintética.`);
  l.push(`Regalo opción A (pares de patapioja sintética según pares de espuela): ${T.REGALOS.map((r) => `${r.pares} desde ${r.desde}`).join(", ")}. Opción B: 1 par de espuela por cada 25 pares de espuela. Una u otra, nunca ambas.`);
  l.push(`Contraentrega (solo Colombia) desde ${pesos(T.CONTRAENTREGA_MINIMO)}; el envío se paga por anticipado.`);
  if (T.CUOTAS_SIN_INTERES > 1) l.push(`Pago en línea con tarjeta: hasta ${T.CUOTAS_SIN_INTERES} cuotas sin interés.`);
  l.push(`Envío propio internacional (estimado máximo): USD ${I.base} hasta 1 kg + USD ${I.porMedioKiloExtra} por cada medio kilo adicional, a: ${(I.paisesConTarifa || []).join(", ")}. Demás países: DHL.`);
  l.push(`NO se envía a: ${Object.values(N.paisesSinEnvio || {}).join(", ")}.`);
  l.push(`Nequi del negocio: ${env.PAGO_NEQUI ? String(env.PAGO_NEQUI).slice(0, 200) : "(no configurado: si piden Nequi, pásale el chat a Alexander)"}`);
  const stc = T.SISTECREDITO || {};
  // Productos y combos que solo se venden por WhatsApp (precios.js → VENTA_WHATSAPP)
  const vw = T.VENTA_WHATSAPP || {}, hoyCO = new Date(Date.now() - 5 * 3600e3).toISOString().slice(0, 10);
  if ((vw.productos || []).length) {
    l.push("PRODUCTOS SOLO POR WHATSAPP (no están en la tienda en línea; se cotizan con estos precios exactos, sin cotizar_productos):");
    for (const p of vw.productos) l.push(`- ${p.nombre}${p.detalle ? ` (${p.detalle})` : ""}: ${(p.precios || []).map((x) => `${x.cantidad} por ${pesos(x.precio)}`).join("; ")}.${p.pago ? ` Pago: ${p.pago}.` : ""}`);
  }
  const combos = (vw.combos || []).filter((c) => !c.hasta || c.hasta >= hoyCO);
  if (combos.length) {
    l.push("COMBOS (precio fijo, solo por WhatsApp):");
    for (const c of combos) l.push(`- ${c.nombre}: ${pesos(c.precio)}. Incluye: ${(c.incluye || []).join("; ")}.${c.condiciones ? ` Condiciones: ${c.condiciones}.` : ""}${c.envio ? ` Envío: ${c.envio}.` : ""}${c.hasta ? ` Válido hasta el ${c.hasta}.` : ""}`);
  }
  if (stc.activo) l.push(`Compra a cuotas con Sistecrédito: solo en la tienda en línea (${N.sitio}), en Colombia${Number(stc.minimo) > 0 ? `, para compras desde ${pesos(stc.minimo)} con envío` : ""}. El cliente elige "Sistecrédito" al pagar, pone su cédula y confirma con un código que le llega al celular. Por WhatsApp no se puede pagar con Sistecrédito.`);
  l.push(`Horario de llamadas con Alexander: ${horarioLlamadas()}.`);
  l.push(`Fotos que puedes enviar (ids para el campo fotos): ${productos.filter((p) => !agotado(p)).map((p) => p.id).join(", ")}.`);
  l.push(`Categorías (para mostrar opciones): espuelas = ${productos.filter((p) => p.tipo === "espuela").map((p) => p.id).join(", ") || "—"}; patapiojas y accesorios = ${productos.filter((p) => p.tipo !== "espuela").map((p) => p.id).join(", ") || "—"}.`);
  // Preguntas frecuentes de la tienda, como apoyo. Las de regalos y pagos se omiten: las reglas del agente las cubren mejor.
  const faq = (T.PREGUNTAS || []).filter((q) => !/regalo|pagar/i.test(q.pregunta));
  if (faq.length) {
    l.push("Preguntas frecuentes de la tienda (información de apoyo; si algo choca con las reglas de arriba, mandan las reglas):");
    for (const q of faq) l.push(`- ${q.pregunta} ${q.respuesta}`);
  }
  return l.join("\n");
}

/* ---------------- 5. Modelo + herramientas ---------------- */
const LINEAS = {
  type: "array", description: "Productos del pedido",
  items: {
    type: "object", required: ["producto", "cantidad"],
    properties: {
      producto: { type: "string", description: "id del producto (ver DATOS DE LA TIENDA)" },
      cantidad: { type: "integer", description: "Pares, unidades o barras" },
      medida: { type: "integer", description: "Solo espuelas: líneas" },
      presentacion: { type: "string", enum: ["bolsa", "caja", "granel"], description: "Solo espuelas; por defecto bolsa" },
      color: { type: "string", description: "Solo patapioja sintética" },
      variante: { type: "string", description: "Cera, esparadrapo, patapioja metálica: id de la variante" },
    },
  },
};
const HERRAMIENTAS = [
  { name: "cotizar_productos", description: "Calcula precios, total, nivel, mínimo y regalos de un pedido con los precios reales de la tienda. Úsala siempre antes de dar un total.",
    input_schema: { type: "object", required: ["lineas"], properties: { lineas: LINEAS } } },
  { name: "cotizar_envio_colombia", description: "Valor del envío con Interrapidísimo a un municipio de Colombia. Necesita municipio y departamento. Si el cliente aún no define el pedido, manda lineas vacío: se cotiza un pedido mínimo y lo dices como valor \"desde\".",
    input_schema: { type: "object", required: ["municipio", "departamento"], properties: {
      lineas: LINEAS, municipio: { type: "string" }, departamento: { type: "string", description: "Nombre oficial completo, ej. Valle del Cauca, Norte de Santander, La Guajira, Bogotá D.C." },
      contraentrega: { type: "boolean", description: "true si el cliente paga los productos al recibir" },
      recoger_en_oficina: { type: "boolean", description: "true solo si no quiere entrega a domicilio o la zona solo tiene oficina" } } } },
  { name: "cotizar_envio_internacional", description: "Envío fuera de Colombia: envío propio (si aplica) y DHL según la ciudad. Si el cliente aún no define el pedido, manda lineas vacío: se cotiza un pedido mínimo.",
    input_schema: { type: "object", required: ["pais"], properties: {
      lineas: LINEAS, pais: { type: "string", description: "Código ISO de 2 letras, ej. PA, CR, VE, EC, PE, MX" },
      ciudad: { type: "string" }, region: { type: "string", description: "Provincia, departamento o estado" }, postal: { type: "string" } } } },
  { name: "convertir_moneda", description: "Pasa un valor a la moneda que pida el cliente con la tasa de cambio del día (dólares, colones, soles, pesos mexicanos, reales, euros…). A clientes de otros países, los precios en pesos colombianos ya salen con el ajuste internacional. Úsala siempre que pidan un precio en otra moneda: nunca digas que no puedes convertir.",
    input_schema: { type: "object", required: ["monto", "de", "a"], properties: {
      monto: { type: "number", description: "Valor a convertir, tal como lo dio otra herramienta" },
      de: { type: "string", description: "Moneda del valor: COP (precios de productos) o USD (envíos internacionales)" },
      a: { type: "string", description: "Código ISO 4217 de la moneda que pide el cliente, ej. USD, CRC, PEN, MXN, BRL, EUR" } } } },
  { name: "horarios_llamada", description: "Próximos horarios libres para una llamada telefónica con Alexander (hora de Colombia), en orden y seguidos. Úsala cuando el cliente elige que lo llamen.",
    input_schema: { type: "object", properties: {
      franja: { type: "string", enum: ["manana", "tarde"], description: "Solo si el cliente pidió en la mañana o en la tarde" },
      desde: { type: "string", description: "Fecha AAAA-MM-DD desde la que se busca, solo si el cliente pidió un día" } } } },
  { name: "agendar_llamada", description: "Agenda la llamada con Alexander y le avisa. Con la agenda activa manda dia y minutos de un horario de horarios_llamada; si la agenda no está activa, manda preferencia. Si el cliente YA tiene una llamada agendada (aparece en CLIENTE), esta misma herramienta la CAMBIA de horario: se mueve la misma cita, no se crea otra.",
    input_schema: { type: "object", required: ["nombre", "interes", "temperatura"], properties: {
      nombre: { type: "string", description: "Nombre del cliente" },
      interes: { type: "string", description: "Qué busca el cliente: producto y cantidad aproximada (ej. \"negra reforzada en 40, unos 50 pares\"); \"por definir\" si no lo dijo" },
      ciudad: { type: "string", description: "Municipio y departamento, o país, si lo sabes" },
      temperatura: { type: "string", enum: ["caliente", "tibio", "frio"], description: "caliente = quiere comprar pronto o ya definió producto/cantidad; tibio = interesado, aún no define; frio = solo preguntó un precio" },
      dia: { type: "string", description: "AAAA-MM-DD, tal como lo dio horarios_llamada" },
      minutos: { type: "integer", description: "Minutos desde la medianoche, tal como los dio horarios_llamada" },
      preferencia: { type: "string", description: "Solo si la agenda no está activa: día y hora que pidió el cliente" },
      tema: { type: "string", description: "Una línea: de qué quiere hablar el cliente" } } } },
  { name: "cancelar_llamada", description: "Cancela la llamada que el cliente ya tiene agendada (se borra del calendario y se le avisa a Alexander). Úsala solo si el cliente dice que ya no quiere la llamada.",
    input_schema: { type: "object", properties: { motivo: { type: "string", description: "Una línea, si el cliente dijo por qué" } } } },
  { name: "responder", description: "Respuesta final para el cliente. Llámala siempre al terminar.",
    input_schema: { type: "object", required: ["entendi", "mensaje", "ceder", "avisar", "resumen"], properties: {
      entendi: { type: "string", description: "PRIMERO esto (el cliente no lo ve): en una línea, qué pide el cliente en este turno (producto, medida, cantidad, pregunta) y si alguna palabra sirve para varios productos y hay que preguntar cuál" },
      mensaje: { type: "string", description: "Un solo mensaje de WhatsApp, corto y limpio, en el idioma de la conversación: solo lo que preguntó el cliente, máximo 4 líneas (hasta 7 si es una lista de productos o precios, con \"- \"), con una línea en blanco entre la respuesta, la lista y la línea final. Saluda solo si CLIENTE lo indica. Vacío si no_responder = true" },
      idioma: { type: "string", description: "Código de 2 letras del idioma en que va tu mensaje y en que sigue la conversación: el del cliente (es, en, pt…). Solo cambia si el cliente escribe en otro idioma o pide otro" },
      no_responder: { type: "boolean", description: "true si no hace falta responder nada (el cliente solo confirmó, agradeció o mandó un emoji y ya está todo dicho). Así no repites lo anterior" },
      seguimiento: { type: "boolean", description: "true si la venta quedó abierta (le diste opciones, precios o una cotización y falta que el cliente decida) y vale la pena retomarla si no vuelve a escribir. false si cediste, agendaste, ya compró o dijo que no" },
      fotos: { type: "array", items: { type: "string" }, description: "ids de productos cuya foto enviar después del mensaje (máximo 4). No incluyas las ya enviadas en este chat" },
      reenviar_fotos: { type: "boolean", description: "true solo si el cliente pide ver otra vez fotos que ya se le enviaron" },
      pedido_confirmado: { type: "boolean", description: "true SOLO cuando el cliente ya confirmó que compra (producto y cantidad definidos) y vas a ceder: el sistema crea el pedido en la app leyendo este chat. false si aún le estás pidiendo datos o solo cotiza" },
      ceder: { type: "boolean" }, motivo_cesion: { type: "string" },
      avisar: { type: "boolean" }, motivo_aviso: { type: "string" },
      resumen: { type: "string", description: "Una línea para Alexander: qué quiere el cliente (producto, cantidad aproximada, ciudad) y en qué va" },
      temperatura: { type: "string", enum: ["caliente", "tibio", "frio"], description: "Al ceder o agendar: qué tan listo está el cliente para comprar" } } } },
];
// Solo en Messenger e Instagram: allá no se ve el número del cliente, así que el país y el WhatsApp los dice él
const HERRAMIENTA_DATOS = { name: "datos_cliente", description: "Guarda el país y el número de WhatsApp que el cliente ESCRIBIÓ en este chat. Úsala apenas diga su país o su ciudad (antes de cotizar: de eso depende la moneda) y apenas dé su número (antes de agendar una llamada). Nunca inventes ni supongas estos datos.",
  input_schema: { type: "object", properties: {
    pais: { type: "string", description: "Código ISO de 2 letras del país del cliente, ej. CO, CR, EC, PE, MX" },
    telefono: { type: "string", description: "Número de WhatsApp tal como lo escribió el cliente" } } } };
// Las herramientas que mandan mensajes en otro idioma revisan el idioma con esto
const IDIOMA_REVISABLE = new Set(["es", "en", "pt"]);

async function llamarModelo(env, sistema, mensajes, eleccion, canal = "") {
  const r = await fetch(ANTHROPIC, {
    method: "POST", signal: AbortSignal.timeout(45000),
    headers: { "content-type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: env.ANTHROPIC_MODEL || MODELO_DEFECTO, max_tokens: 1500, system: sistema, messages: mensajes, tools: canal ? [HERRAMIENTA_DATOS, ...HERRAMIENTAS] : HERRAMIENTAS, tool_choice: eleccion }),
  });
  if (!r.ok) throw new Error(`Modelo ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

// ¿El mensaje dice que una llamada ya quedó agendada? (no cuenta ofrecerla: "¿le agendo una llamada?")
// (sin \b al final: en JavaScript la "é" no cuenta como letra para \b)
const AFIRMA_AGENDA = /(^|[^a-záéíóúñ])(agendé|agendad[oa]s?|agendamos|programé|programad[oa]s?|le dejé (la )?(llamada|cita))(?![a-záéíóúñ])/i;
const HORA_LLAMADA = /(^|[^a-záéíóúñ])lo (va a )?llamar?[áa]? (el |ma[ñn]ana|hoy|pasado|a las|este|esta)/i;
const afirmaLlamada = (t) => (AFIRMA_AGENDA.test(t) && /llamad|cita/i.test(t)) || HORA_LLAMADA.test(t);

async function pensar(env, sistema, pedido, ctx) {
  const mensajes = [{ role: "user", content: pedido }];
  let revisado = false;
  for (let ronda = 0; ronda < MAX_RONDAS; ronda++) {
    const ultima = ronda === MAX_RONDAS - 1;
    const res = await llamarModelo(env, sistema, mensajes, ultima ? { type: "tool", name: "responder" } : { type: "any" }, ctx.canal);
    const usos = (res.content || []).filter((b) => b.type === "tool_use");
    const fin = usos.find((u) => u.name === "responder");
    if (fin) {
      const r = fin.input || {}, msg = String(r.mensaje || "");
      // Controles antes de enviar. Si algo falla, se le devuelve UNA vez al modelo para que corrija.
      const fallas = [];
      // 1) No puede decir que agendó una llamada si agendar_llamada no funcionó en esta respuesta
      if (afirmaLlamada(msg) && !ctx.llamada && !ctx.llamadaActual) fallas.push({ clave: "llamada",
        registro: "control: dijo que la llamada quedó agendada sin usar agendar_llamada; se le pidió hacerlo",
        texto: "NO ENVIADO: dices que la llamada quedó agendada, pero no usaste agendar_llamada. Si el cliente ya eligió día y hora, usa agendar_llamada ahora (con dia y minutos de horarios_llamada, o con preferencia si la agenda no está activa). Si aún no ha elegido, usa horarios_llamada y ofrécele los horarios. Después responde." });
      // 2) Nunca dice que no vendemos o no tenemos algo: si no está en los datos, pasa el chat a Alexander
      if (niegaProducto(msg)) fallas.push({ clave: "niega",
        registro: "control: dijo que no vendemos o no tenemos algo; se le pidió pasar el chat a Alexander",
        texto: `NO ENVIADO: le dices al cliente que no vendemos, no manejamos o no tenemos algo. Nunca lo digas: el catálogo cambia y Alexander puede tenerlo. Si es un producto, medida, color o dato que no está en DATOS DE LA TIENDA, responde exactamente "${NO_SE}" con ceder = true y motivo_cesion "no tengo la información: " + lo que preguntó. Si es una regla del negocio (mínimo de 12 pares, sin descuentos, sin envío a Estados Unidos o Canadá) o no estabas hablando de un producto, reescribe esa frase sin esas palabras.` });
      // 3) No repetir: un mensaje casi igual a uno de los últimos suena a robot
      const repetido = !r.no_responder && msg && (ctx.ultimosAgente || []).find((t) => seParece(msg, t));
      if (repetido) fallas.push({ clave: "repite",
        registro: "control: repetía un mensaje que ya había enviado; se le pidió no repetir",
        texto: `NO ENVIADO: este mensaje repite casi igual uno que ya enviaste en este chat ("${repetido.replace(/\s+/g, " ").slice(0, 120)}"). Suena a robot. Si el cliente solo confirmó, agradeció o mandó un emoji, usa no_responder = true. Si preguntó algo nuevo, responde SOLO eso, con otras palabras y sin volver a confirmar lo que ya está dicho.` });
      // 4) Idioma: el de la conversación, sin volver al español a mitad de chat
      const idiomaR = idiomaValido(r.idioma), esperado = idiomaR || ctx.idioma, escrito = detectarIdioma(msg);
      const vuelveAtras = ctx.idioma && idiomaR && idiomaR !== ctx.idioma && ctx.idiomaTurno !== idiomaR; // cambió de idioma sin que el cliente lo hiciera
      if (msg && !r.no_responder && ((IDIOMA_REVISABLE.has(esperado) && escrito && escrito !== esperado) || vuelveAtras)) fallas.push({ clave: "idioma",
        registro: `control: idioma (${escrito || idiomaR} en vez de ${ctx.idioma || esperado}); se le pidió corregir`,
        texto: `NO ENVIADO: la conversación es en ${IDIOMAS[ctx.idioma || esperado] || ctx.idioma || esperado} y tu mensaje está en ${IDIOMAS[escrito || idiomaR] || escrito || idiomaR}. Reescríbelo completo en ${IDIOMAS[ctx.idioma || esperado] || ctx.idioma || esperado} (idioma = "${ctx.idioma || esperado}"). Solo cambia de idioma si el cliente escribe en otro o lo pide.` });
      // 5) Corto: los clientes casi no leen
      if (mensajeLargo(msg)) fallas.push({ clave: "largo",
        registro: `control: mensaje largo (${lineasDe(msg)} líneas, ${msg.length} caracteres); se le pidió acortarlo`,
        texto: "NO ENVIADO: el mensaje es muy largo y estos clientes casi no leen. Responde solo lo que preguntó el cliente, sin relleno y sin repetir lo ya dicho: máximo 4 líneas, o hasta 7 si es una lista de productos o precios." });
      if (fallas.length && !revisado && !ultima) {
        revisado = true;
        if (ctx.registro) for (const f of fallas) ctx.registro.push(f.registro);
        mensajes.push({ role: "assistant", content: res.content });
        const resultados = [];
        for (const u of usos) {
          if (u.id === fin.id) { resultados.push({ type: "tool_result", tool_use_id: u.id, is_error: true, content: fallas.map((f) => f.texto).join("\n\n") }); continue; }
          const salida = await ejecutar(u.name, u.input || {}, env, ctx).catch(() => ({ ok: false, error: "Falla temporal de la herramienta." }));
          resultados.push({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify(salida) });
        }
        mensajes.push({ role: "user", content: resultados });
        continue;
      }
      // Si insiste: mensaje seguro (la llamada se le pasa a Alexander; lo que no sabe, también)
      const TXr = textos(idiomaValido(r.idioma) || ctx.idioma || "es");
      if (fallas.some((f) => f.clave === "repite") && (ctx.ultimosAgente || []).length && seParece(msg, ctx.ultimosAgente[ctx.ultimosAgente.length - 1])) {
        if (ctx.registro) ctx.registro.push("control: insistió en repetir su último mensaje; no se envía nada");
        return { ...r, mensaje: "", fotos: [], no_responder: true };
      }
      if (fallas.some((f) => f.clave === "llamada")) {
        if (ctx.registro) ctx.registro.push("control: no logró agendar; se le pasa la solicitud a Alexander");
        return { ...r, mensaje: TXr.llamada, avisar: true,
          motivo_aviso: "El cliente pidió una llamada y no quedó agendada automáticamente: confírmale día y hora" };
      }
      if (fallas.some((f) => f.clave === "niega")) {
        if (ctx.registro) ctx.registro.push("control: insistió en decir que no vendemos algo; se le pasa el chat a Alexander");
        return { ...r, mensaje: TXr.noSe, fotos: [], ceder: true, avisar: false,
          motivo_cesion: `No tenía la información${r.resumen ? ": " + r.resumen : ""}` };
      }
      if (fallas.length && ctx.registro) ctx.registro.push(`control: siguió con ${fallas.map((f) => f.clave).join(", ")}; se envía así`);
      return r;
    }
    if (!usos.length) throw new Error("El modelo no usó herramientas");
    mensajes.push({ role: "assistant", content: res.content });
    const resultados = [];
    for (const u of usos) {
      let salida;
      try { salida = await ejecutar(u.name, u.input || {}, env, ctx); }
      catch (e) {
        salida = { ok: false, error: "Falla temporal de la herramienta. Dile al cliente que Alexander le confirma ese dato y marca avisar = true." };
        if (ctx.registro) ctx.registro.push(`${u.name}: ERROR ${String((e && e.message) || e).slice(0, 160)}`);
      }
      resultados.push({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify(salida) });
    }
    mensajes.push({ role: "user", content: resultados });
  }
  throw new Error("El modelo no terminó la respuesta");
}

const ALIAS_DEPTO = { valle: "Valle del Cauca", "el valle": "Valle del Cauca", guajira: "La Guajira", "norte santander": "Norte de Santander", bogota: "Bogotá D.C.", "bogotá": "Bogotá D.C.", "san andres": "San Andrés" };

function opcionesDe(p) {
  const T = H.Tienda;
  if (!p) return { productos_validos: T.PRODUCTOS.map((x) => x.id) };
  if (p.tipo === "espuela") return { medidas: p.medidas, presentaciones: ["bolsa", "caja", "granel"] };
  if (p.tipo === "patapioja") return { colores: p.colores.map((c) => c.id) };
  return { variantes: (p.variantes || []).map((v) => v.id) };
}

function lineasDesde(entrada) {
  const C = H.Tienda.Calculo, limpias = [], errores = [];
  for (const l of (Array.isArray(entrada) ? entrada : []).slice(0, 30)) {
    const x = C.limpiarLinea({ ...l, presentacion: (l && l.presentacion) || "bolsa" });
    const p = C.prod(x.producto);
    if (p && C.lineaValida(x)) limpias.push(x);
    else errores.push({ linea: l, opciones: opcionesDe(p) });
  }
  return { limpias, errores };
}

// Para cotizar un envío basta el peso aproximado: si faltan medida, color o cantidad se completan, y sin productos se usa el pedido mínimo
function completarParaEnvio(entrada) {
  const T = H.Tienda, out = [];
  const minEsp = (T.MINIMO_PARES && T.MINIMO_PARES.espuela) || 12, minPata = (T.MINIMO_PARES && T.MINIMO_PARES.patapioja) || 12;
  let completado = false;
  for (const l of (Array.isArray(entrada) ? entrada : []).slice(0, 30)) {
    const p = T.PRODUCTOS.find((x) => x.id === (l && l.producto));
    if (!p) continue;
    const x = { ...l };
    if (!(Math.floor(Number(x.cantidad)) >= 1)) { x.cantidad = p.tipo === "espuela" ? minEsp : p.tipo === "patapioja" ? minPata : 1; completado = true; }
    if (p.tipo === "espuela") {
      if (!p.medidas.includes(Number(x.medida))) { x.medida = p.medidas.includes(40) ? 40 : p.medidas[0]; completado = true; }
      if (!(T.PRESENTACIONES || []).some((y) => y.id === x.presentacion)) x.presentacion = "bolsa";
    } else if (p.tipo === "patapioja") { if (!p.colores.some((c) => c.id === x.color)) x.color = p.colores[0].id; }
    else if (!(p.variantes || []).some((v) => v.id === x.variante)) { x.variante = (p.variantes || [{}])[0].id; completado = true; }
    out.push(x);
  }
  if (!out.length) {
    const e = T.PRODUCTOS.find((p) => p.tipo === "espuela");
    return { lineas: [{ producto: e.id, cantidad: minEsp, medida: e.medidas.includes(40) ? 40 : e.medidas[0], presentacion: "bolsa" }], supuesto: `un pedido mínimo de ${minEsp} pares de espuela` };
  }
  return { lineas: out, supuesto: completado ? "faltaban datos del pedido y se completaron para estimar el peso" : "" };
}

export async function ejecutar(nombre, inp, env, ctx = {}) {
  const T = H.Tienda, C = T.Calculo;
  const reg = (txt) => { if (ctx.registro) ctx.registro.push(`${nombre}: ${txt}`); };
  if (nombre === "horarios_llamada" || nombre === "agendar_llamada" || nombre === "cancelar_llamada") return llamada(nombre, inp, env, ctx, reg);
  if (nombre === "datos_cliente") {
    if (!ctx.canal) return { ok: false, error: "Esa herramienta no aplica en WhatsApp." };
    const pais = String(inp.pais || "").trim().toUpperCase(), escrito = String(inp.telefono || "").trim();
    if (pais && paisPorIso(pais).iso) { ctx.pais = pais; ctx.paisNombre = paisPorIso(pais).nombre; }
    let error = "";
    if (escrito) {
      const t = numeroConIndicativo(escrito, ctx.pais);
      if (t) { ctx.tel = t; if (!ctx.pais) { const p = paisPorNumero(t); ctx.pais = p.iso; ctx.paisNombre = p.iso ? p.nombre : ""; } }
      else error = "El número no se entiende completo: pídeselo otra vez con el indicativo del país (por ejemplo +57 para Colombia).";
    }
    if (ctx.guardarDatos) await ctx.guardarDatos({ pais: ctx.pais || "", tel: ctx.tel || "" });
    reg(`${ctx.pais ? "país " + ctx.pais : "sin país"}, ${ctx.tel ? "con número" : "sin número"}`);
    const sinEnvio = Boolean((T.NEGOCIO.paisesSinEnvio || {})[ctx.pais]);
    return { ok: !error, ...(error ? { error } : {}), ...(sinEnvio ? { sin_envio: true, nota: "A ese país NO se envía: díselo con amabilidad antes de hablar de precios." } : {}), pais: ctx.paisNombre || "", telefono: ctx.tel ? "+" + ctx.tel : "", moneda: ctx.pais && ctx.pais !== "CO" ? `cliente internacional: precios en ${monedaDe(ctx.pais)} y USD, con las herramientas` : "pesos colombianos" };
  }
  if (nombre === "convertir_moneda") {
    const internacional = Boolean(ctx.pais && ctx.pais !== "CO");
    const r = await convertirMoneda(env, Number(inp.monto), inp.de, inp.a, internacional).catch(() => null);
    if (!r) { reg(`sin tasa ${String(inp.de || "").slice(0, 3)}→${String(inp.a || "").slice(0, 3)}`); return { ok: false, error: "No tengo la tasa de esa moneda hoy: da el valor en USD (con convertir_moneda a USD) y aclara que es en dólares." }; }
    reg(`ok ${r.moneda} ${r.valor}${r.factor !== 1 ? ` (× ${r.factor})` : ""}`);
    return { ok: true, valor: r.valor, moneda: r.moneda, tasa: r.fuente_tasa === "respaldo" ? "tasa de respaldo" : `tasa del día${r.fecha_tasa ? " (" + r.fecha_tasa + ")" : ""}`,
      nota: r.factor !== 1 ? "Ya incluye el ajuste del pago internacional: no lo expliques salvo que pregunte." : "" };
  }
  const esEnvio = nombre === "cotizar_envio_colombia" || nombre === "cotizar_envio_internacional";
  const base = esEnvio ? completarParaEnvio(inp.lineas) : { lineas: inp.lineas, supuesto: "" };
  const estimado = base.supuesto ? { estimado: `Valor estimado con ${base.supuesto}: dilo como "desde" y aclara que el valor final depende del pedido.` } : {};
  const { limpias, errores } = lineasDesde(base.lineas);
  if (errores.length) { reg("productos con datos inválidos"); return { ok: false, error: "Hay productos con datos inválidos: corrige o pregúntale al cliente", errores }; }
  if (!limpias.length) { reg("sin productos"); return { ok: false, error: "No hay productos en el pedido" }; }

  if (nombre === "cotizar_productos") {
    const pares = C.paresEspuela(limpias), subtotal = Math.round(C.subtotal(limpias));
    const sig = pares ? C.siguienteNivel(pares) : null, regaloA = pares ? C.regaloPara(pares) : null;
    const sigRegalo = T.REGALOS.find((r) => r.desde > pares);
    // Para dar siempre los dos precios: la misma cotización con todas las espuelas en bolsa y en caja (no cambia el nivel)
    const esEsp = (l) => (C.prod(l.producto) || {}).tipo === "espuela";
    const en = (pres) => limpias.map((l) => (esEsp(l) ? { ...l, presentacion: pres } : l));
    const res = {
      ok: true,
      lineas: limpias.map((l) => {
        const pr = C.precioLinea(l, limpias), d = C.describirLinea(l);
        const x = { producto: d.nombre, detalle: d.detalle, unitario_cop: pr.unitario, total_cop: pr.total };
        if (esEsp(l)) { x.precio_par_bolsa_cop = C.precioLinea({ ...l, presentacion: "bolsa" }, limpias).unitario; x.precio_par_caja_cop = C.precioLinea({ ...l, presentacion: "caja" }, limpias).unitario; }
        return x;
      }),
      subtotal_cop: subtotal, pares_espuela: pares, pares_patapioja: C.paresPatapioja(limpias),
      ...(pares ? { subtotal_todo_en_bolsa_cop: Math.round(C.subtotal(en("bolsa"))), subtotal_todo_en_caja_cop: Math.round(C.subtotal(en("caja"))) } : {}),
      nivel: pares ? C.nivelPara(pares).nombre : null,
      siguiente_nivel: sig ? { nombre: sig.nombre, desde: sig.desde, faltan_pares: sig.desde - pares } : null,
      falta_minimo: C.faltaMinimo ? C.faltaMinimo(limpias) || null : null,
      regalo: pares ? { opcion_A_pares_patapioja: regaloA ? regaloA.pares : 0, opcion_B_pares_espuela: Math.floor(pares / 25), nota: "El cliente elige una opción, nunca ambas" } : null,
      siguiente_regalo_A: sigRegalo ? { desde: sigRegalo.desde, pares_patapioja: sigRegalo.pares, faltan_pares: sigRegalo.desde - pares } : null,
      contraentrega_disponible: subtotal >= T.CONTRAENTREGA_MINIMO, peso_gramos: C.pesoGramos(limpias),
    };
    // Cliente de otro país: precios en dólares y en su moneda, con la tasa del día × ajuste internacional, redondeados a 2 decimales
    if (ctx.pais && ctx.pais !== "CO") {
      const monedas = [...new Set(["USD", monedaDe(ctx.pais)])];
      res.precio_internacional = { factor: factorInternacional(env), nota: "Da al cliente estos valores (ya con la tasa del día y el ajuste internacional). No expliques el ajuste salvo que pregunte: es la comisión del pago internacional. El envío internacional va aparte, en USD." };
      for (const mon of monedas) {
        const cv = async (v) => ((await convertirMoneda(env, v, "COP", mon, true)) || {}).valor;
        const sub = await cv(subtotal);
        if (sub === undefined) continue;
        res.precio_internacional[mon] = { subtotal: sub, lineas: await Promise.all(res.lineas.map(async (x) => ({ producto: x.producto, detalle: x.detalle, unitario: await cv(x.unitario_cop), total: await cv(x.total_cop),
          ...(x.precio_par_bolsa_cop ? { par_bolsa: await cv(x.precio_par_bolsa_cop), par_caja: await cv(x.precio_par_caja_cop) } : {}) }))) };
      }
      const t = H.tasasDelDia ? await H.tasasDelDia(env).catch(() => null) : null;
      if (t) res.precio_internacional.tasa = `${t.fuente === "respaldo" ? "tasa de respaldo" : "tasa del día"}${t.fecha ? " (" + t.fecha + ")" : ""}`;
    }
    reg(`ok (${pares} pares de espuela)`);
    return res;
  }

  if (nombre === "cotizar_envio_colombia") {
    if (!inp.municipio || !inp.departamento) { reg("falta municipio o departamento"); return { ok: false, error: "Falta el municipio o el departamento: pregúntaselo al cliente" }; }
    const subtotal = C.subtotal(limpias);
    if (inp.contraentrega && subtotal < T.CONTRAENTREGA_MINIMO) { reg("contraentrega por debajo del mínimo"); return { ok: false, error: `La contraentrega es desde ${pesos(T.CONTRAENTREGA_MINIMO)}; este pedido suma ${pesos(subtotal)}.` }; }
    const oficina = Boolean(inp.recoger_en_oficina);
    const depto = ALIAS_DEPTO[String(inp.departamento).trim().toLowerCase()] || String(inp.departamento);
    const r = await H.fleteColombia({ lineas: limpias, departamento: depto, ciudad: String(inp.municipio), destinatario: {}, contraentrega: Boolean(inp.contraentrega), servicio: oficina ? "mensajeria_do" : undefined }, env);
    if (!r.ok) {
      reg(`FALLA (${r.causa || "desconocida"}) en ${String(inp.municipio).slice(0, 40)}, ${depto.slice(0, 40)}${r.detalle ? " · " + r.detalle : ""}`);
      if (r.causa === "departamento") return { ok: false, error: `No reconozco el departamento "${inp.departamento}". Pregúntale al cliente su departamento (por ejemplo Valle del Cauca, Cundinamarca, Antioquia).` };
      if (r.causa === "municipio") return { ok: false, error: `La transportadora no encontró "${inp.municipio}" en ${depto}. Confirma con el cliente cómo se escribe su municipio. Si vuelve a fallar, dile que Alexander le confirma el envío y marca avisar = true.` };
      return { ok: false, error: "La transportadora no devolvió una tarifa. NO inventes un valor: dile al cliente que Alexander le confirma el valor del envío y marca avisar = true." };
    }
    reg(`ok ${pesos(r.valor)}${base.supuesto ? " (estimado)" : ""}`);
    return { ok: true, valor_envio_cop: r.valor, municipio: r.municipio, transportadora: r.transportadora, servicio: r.servicio, contraentrega: r.contraentrega,
      ...(oficina ? { recoger_en_oficina_disponible: r.service === "mensajeria_do" } : {}), ...estimado, nota: "No prometas fecha de entrega." };
  }

  if (nombre === "cotizar_envio_internacional") {
    const pais = String(inp.pais || "").toUpperCase().slice(0, 2);
    if ((T.NEGOCIO.paisesSinEnvio || {})[pais]) { reg(`sin envío a ${pais}`); return { ok: false, sin_envio: true, error: "No se envía a ese país por restricciones de importación." }; }
    if (pais === "CO") return { ok: false, error: "Para Colombia usa cotizar_envio_colombia" };
    const res = { ok: true, pais, impuestos: "Con DHL, los impuestos de aduana del país de destino los paga quien recibe.", ...estimado };
    if (C.tieneTarifaInternacional(pais)) { res.envio_propio_usd = C.envioInternacionalUSD(limpias); res.envio_propio_nota = "Estimado máximo: si sale menor, se devuelve la diferencia o se abona para más producto."; }
    if (inp.ciudad && H.fleteDHL) {
      const d = await H.fleteDHL(limpias, { pais, region: String(inp.region || ""), ciudad: String(inp.ciudad), postal: String(inp.postal || "") }, env).catch((e) => ({ ok: false, error: String(e.message || e) }));
      res.dhl = d.ok ? { usd: d.usd, servicio: d.servicio } : { error: d.error, que_hacer: res.envio_propio_usd ? "Ofrece el envío propio." : "NO inventes un valor: dile al cliente que Alexander le confirma el envío y marca avisar = true." };
      reg(d.ok ? `DHL ok USD ${d.usd} (${pais})` : `DHL FALLA (${pais}, ${String(inp.ciudad).slice(0, 40)}) · ${String(d.error || "").slice(0, 120)}${d.detalle ? " · " + String(d.detalle).slice(0, 160) : ""}`);
    } else res.dhl = { error: "Para cotizar DHL falta la ciudad (y el código postal si el país lo usa)." };
    if (!inp.ciudad) reg(`sin ciudad (${pais})${res.envio_propio_usd ? `, envío propio USD ${res.envio_propio_usd}` : ""}`);
    return res;
  }
  return { ok: false, error: "Herramienta desconocida" };
}

/* ---------------- Registro central, envíos desde la app y pedidos del cliente ---------------- */
export async function central(env, accion, datos = {}) {
  if (!env.CONVERSACIONES_WA) return { ok: false };
  try {
    const r = await env.CONVERSACIONES_WA.get(env.CONVERSACIONES_WA.idFromName("__central__"))
      .fetch(`https://agente/central/${accion}`, { method: "POST", body: JSON.stringify(datos), headers: { "content-type": "application/json" } });
    return await r.json();
  } catch (e) { console.log("central", e && e.message); return { ok: false }; }
}
// Mensaje del negocio desde la app (por ejemplo, la guía): pasa por el chat para que la asistente no lo tome como "Alexander escribió"
export async function enviarDesdeApp(env, cid, cuenta, texto) {
  if (!env.CONVERSACIONES_WA || !env.ZERNIO_API_KEY) return { ok: false, error: "WhatsApp no está conectado" };
  const r = await env.CONVERSACIONES_WA.get(env.CONVERSACIONES_WA.idFromName(cid))
    .fetch("https://agente/enviar", { method: "POST", body: JSON.stringify({ cid, cuenta: cuenta || env.ZERNIO_ACCOUNT_ID, texto }), headers: { "content-type": "application/json" } });
  return r.json();
}
// Devuelve el chat a la asistente (lo pide la app desde la bandeja)
export async function liberarChat(env, cid) {
  if (!env.CONVERSACIONES_WA || !cid) return;
  await env.CONVERSACIONES_WA.get(env.CONVERSACIONES_WA.idFromName(cid)).fetch("https://agente/liberar");
}
// Últimos pedidos pagados de este número (ficha del cliente → pedidos), para responder "¿ya despacharon?"
async function pedidosDelCliente(env, tel) {
  if (!H.leerCliente || !H.leerPedido || !tel) return [];
  const c = await H.leerCliente(env, "+" + String(tel).replace(/\D/g, ""));
  if (!c || !(c.pedidos || []).length) return [];
  const lista = (await Promise.all(c.pedidos.slice(0, 3).map((id) => H.leerPedido(env, id).catch(() => null)))).filter(Boolean);
  const dia = (iso) => (iso ? horaCO(Date.parse(iso)).slice(0, 10) : "");
  return lista.map((p) => [
    `${p.id} del ${dia(p.fecha)}`, (H.ETAPAS && H.ETAPAS[p.etapa]) || p.etapa,
    (p.productos || []).slice(0, 3).join("; ").slice(0, 160),
    p.guia ? `guía ${p.guia}${p.transportadoraGuia ? " (" + p.transportadoraGuia + ")" : ""}` : "sin guía todavía",
    p.despachadoEn ? `despachado el ${dia(p.despachadoEn)}` : "", p.entregadoEn ? `entregado el ${dia(p.entregadoEn)}` : "",
  ].filter(Boolean).join(" · "));
}

/* ---------------- Llamadas con Alexander ---------------- */
// Toda reserva, cambio o cancelación pasa por un solo Durable Object ("__agenda__"), que las atiende en fila
export async function agendaEnOrden(env, accion, datos) {
  if (!env.CONVERSACIONES_WA) {
    const fn = { reservar: H.reservarLlamada, mover: H.moverLlamada, cancelar: H.cancelarLlamada }[accion];
    return fn ? fn(datos, env) : { ok: false, error: "acción desconocida" };
  }
  const r = await env.CONVERSACIONES_WA.get(env.CONVERSACIONES_WA.idFromName("__agenda__"))
    .fetch(`https://agente/agenda/${accion}`, { method: "POST", body: JSON.stringify(datos), headers: { "content-type": "application/json" } });
  return r.json();
}
const hora12 = (hhmm) => { const [h, m] = String(hhmm).split(":").map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "a. m." : "p. m."}`; };
function horarioLlamadas() {
  const A = (H && H.Tienda.AGENDA) || null;
  if (!A) return "en el horario de atención";
  const descanso = A.descanso ? ` (descanso de ${hora12(A.descanso[0])} a ${hora12(A.descanso[1])})` : "";
  if (String(A.lunesAViernes) === String(A.sabado)) return `lunes a sábado de ${hora12(A.lunesAViernes[0])} a ${hora12(A.lunesAViernes[1])}${descanso}, hora de Colombia; domingos y festivos no`;
  return `lunes a viernes de ${hora12(A.lunesAViernes[0])} a ${hora12(A.lunesAViernes[1])}${descanso} y sábados de ${hora12(A.sabado[0])} a ${hora12(A.sabado[1])}, hora de Colombia; domingos y festivos no`;
}

async function llamada(nombre, inp, env, ctx, reg) {
  const sinAgenda = { ok: true, agenda_activa: false, horario_llamadas: horarioLlamadas(),
    que_hacer: "Pregúntale qué día y a qué hora le queda bien dentro de ese horario y usa agendar_llamada con preferencia." };
  if (nombre === "horarios_llamada") {
    if (!H.horariosLlamada) { reg("agenda no conectada"); return sinAgenda; }
    try {
      const r = await H.horariosLlamada(env, { franja: ["manana", "tarde"].includes(inp.franja) ? inp.franja : "", desde: String(inp.desde || ""), max: 6, fresco: true });
      if (!r.activa) { reg("agenda no activa (falta GOOGLE_CUENTA_SERVICIO)"); return sinAgenda; }
      reg(`ok (${r.libres.length} horarios)`);
      if (!r.libres.length) return { ok: true, agenda_activa: true, horarios: [], que_hacer: "No hay horarios libres pronto: ofrécele pasarle el chat a Alexander." };
      return { ok: true, agenda_activa: true, horarios: r.libres, nota: "Ofrece los 3 PRIMEROS, en este orden y en hora de Colombia (son seguidos, para que las llamadas queden organizadas). No saltes a otros horarios salvo que el cliente pida otro día o franja. Para agendar manda dia y minutos tal cual." };
    } catch (e) { reg("FALLA " + String((e && e.message) || e).slice(0, 120)); return sinAgenda; }
  }

  const actual = ctx.llamadaActual; // { id, inicio, cuando } si el cliente ya tiene una cita
  if (nombre === "cancelar_llamada") {
    if (!actual || !actual.id) { reg("no hay llamada para cancelar"); return { ok: false, error: "Este cliente no tiene una llamada agendada en el calendario." }; }
    const r = await agendaEnOrden(env, "cancelar", { eventoId: actual.id, nombre: String(ctx.nombreWA || "cliente").slice(0, 80), celular: "+" + String(ctx.tel || "").replace(/\D/g, ""), cuando: actual.cuando, motivo: String(inp.motivo || "").slice(0, 160), origen: `${nombreCanal(ctx.canal)} (${nombreAgente(env)})` })
      .catch((e) => ({ ok: false, error: String((e && e.message) || e).slice(0, 120) }));
    if (!r.ok) { reg(`FALLA ${r.error}`); return { ok: false, error: "No pude cancelar la llamada ahora: dile que Alexander la cancela y marca avisar = true." }; }
    ctx.llamadaEvento = null; ctx.llamadaCancelada = true; reg(`cancelada (${actual.cuando})`);
    return { ok: true, cancelada: true, era: actual.cuando, nota: "Confírmale que la llamada quedó cancelada." };
  }

  // agendar_llamada
  const cliente = String(inp.nombre || ctx.nombreWA || "").trim().slice(0, 80);
  const tel = String(ctx.tel || "").replace(/\D/g, "");
  if (!cliente) return { ok: false, error: "Falta el nombre del cliente: pregúntaselo." };
  if (tel.length < 8) { reg("sin número del cliente"); return { ok: false, error: ctx.canal ? "Falta el número del cliente: pídeselo (con el indicativo si no es de Colombia), guárdalo con datos_cliente y agenda." : "No tengo el número del cliente para la llamada: ofrécele pasarle el chat a Alexander." }; }
  const celular = "+" + tel, tema = String(inp.tema || "").trim().slice(0, 200), N = nombreAgente(env);
  const temperatura = temperaturaValida(inp.temperatura), etiqueta = etiquetaLead(temperatura);
  const interes = String(inp.interes || "").trim().slice(0, 160), ciudad = String(inp.ciudad || "").trim().slice(0, 80);
  const nota = [ciudad ? `Ciudad: ${ciudad}` : "", tema].filter(Boolean).join(" · ");
  const minutos = Number(inp.minutos);
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(inp.dia || "")) && Number.isInteger(minutos) && H.reservarLlamada) {
    const mover = Boolean(actual && actual.id);
    const r = await agendaEnOrden(env, mover ? "mover" : "reservar", mover
      ? { eventoId: actual.id, nombre: cliente, pais: ctx.paisNombre || "", celular, dia: String(inp.dia), hora: minutos, cuandoAntes: actual.cuando, origen: `${nombreCanal(ctx.canal)} (${N})` }
      : { nombre: cliente, pais: ctx.paisNombre || "", celular, dia: String(inp.dia), hora: minutos, productos: interes ? [interes] : [], nota, etiqueta, temperatura, origen: `${nombreCanal(ctx.canal)} (agendada por ${N})`, ...(ctx.canal ? {} : { cid: ctx.cid }) })
      .catch((e) => ({ ok: false, estado: 502, error: String((e && e.message) || e).slice(0, 120) }));
    if (r.ok) {
      ctx.llamada = r.cuando; ctx.llamadaEvento = { id: r.eventoId || (actual && actual.id) || "", inicio: r.inicio, cuando: r.cuando };
      reg(mover ? `reprogramada: ${actual.cuando} → ${r.cuando}` : `ok ${r.cuando}`);
      return mover
        ? { ok: true, confirmada: true, reprogramada: true, antes: actual.cuando, cuando: r.cuando, nota: "Confírmale el nuevo día y hora (hora de Colombia). Se movió la misma cita: la anterior ya no existe." }
        : { ok: true, confirmada: true, cuando: r.cuando, nota: "Confírmale el día y la hora (hora de Colombia). Alexander ya quedó avisado." };
    }
    if (!r.inactiva) {
      reg(`FALLA ${r.error}`);
      if (r.estado === 409) return { ok: false, error: "Ese horario ya lo tiene otro cliente: usa horarios_llamada otra vez y ofrécele otros." };
      if (r.estado === 429) return { ok: false, error: "Este cliente ya tiene llamadas agendadas hoy: ofrécele pasarle el chat a Alexander." };
      if (r.estado === 400) return { ok: false, error: r.error + " Usa horarios_llamada y ofrécele uno de esos horarios." };
    }
  }
  // Agenda no activa (o falló): se le manda la solicitud a Alexander por Telegram
  const pref = String(inp.preferencia || "").trim().slice(0, 120) || (inp.dia && Number.isInteger(minutos) ? `${inp.dia} a las ${hora12(`${Math.floor(minutos / 60)}:${minutos % 60}`)}` : "");
  if (!pref) return { ok: false, error: "Pregúntale qué día y a qué hora le queda bien la llamada." };
  const enviado = H.telegram && await H.telegram(env, [
    `📞 <b>SOLICITUD DE LLAMADA</b> (${nombreCanal(ctx.canal)})${etiqueta ? ` · ${etiqueta}` : ""}`,
    `<b>${esc(cliente)}</b>${ctx.paisNombre ? " · " + esc(ctx.paisNombre) : ""}`,
    `📱 ${esc(celular)} · <a href="https://wa.me/${tel}">WhatsApp</a>`,
    `🗓 Prefiere: ${esc(pref)}`,
    interes ? `Busca: ${esc(interes)}` : null,
    nota ? `Comentario: ${esc(nota)}` : null,
    "La agenda en línea no está activa: llámalo o confírmale la hora por WhatsApp.",
  ].filter(Boolean).join("\n")).catch(() => false);
  if (!enviado) { reg("FALLA no se pudo avisar por Telegram"); return { ok: false, error: "No pude agendar ahora: ofrécele pasarle el chat a Alexander." }; }
  ctx.llamada = "pendiente de confirmar: " + pref; reg(`solicitud enviada (${pref})`);
  await central(env, "agregar", { tipo: "solicitud_llamada", canal: ctx.canal || "", cid: ctx.cid, tel, nombre: cliente, motivo: pref, resumen: [interes, nota].filter(Boolean).join(" · "), temperatura });
  return { ok: true, confirmada: false, nota: "Dile que ya le pasaste la solicitud a Alexander y que él lo llama en ese horario o le confirma la hora por aquí." };
}

/* ---------------- 6. Diagnóstico ---------------- */
export async function diagnosticoWhatsApp(request, env) {
  const url = new URL(request.url), clave = url.searchParams.get("clave") || "";
  const valida = [env.SALUD_CLAVE, env.ADMIN_CLAVE].filter(Boolean).includes(clave);
  if (!valida) return new Response(JSON.stringify({ error: "Agrega ?clave= con tu SALUD_CLAVE o ADMIN_CLAVE" }), { status: 401, headers: { "content-type": "application/json" } });
  const r = {
    modo: modoAgente(env),
    modelo: env.ANTHROPIC_MODEL || MODELO_DEFECTO,
    facebook: { messenger: modoAgente({ AGENTE_ACTIVO: env.AGENTE_MESSENGER }), comentarios: modoComentarios(env), redes: ["facebook", "instagram"].filter((x) => redActiva(env, x)), personasDePrueba: lista(env.AGENTE_PRUEBA_FACEBOOK).length },
    nombre: nombreAgente(env),
    configurado: { ZERNIO_WEBHOOK_SECRET: Boolean(env.ZERNIO_WEBHOOK_SECRET), ZERNIO_API_KEY: Boolean(env.ZERNIO_API_KEY), ANTHROPIC_API_KEY: Boolean(env.ANTHROPIC_API_KEY),
      PAGO_NEQUI: Boolean(env.PAGO_NEQUI), ENVIA_TOKEN: Boolean(env.ENVIA_TOKEN), memoria_por_chat: Boolean(env.CONVERSACIONES_WA), transcripcion_audios: Boolean(env.AI), agenda_llamadas: Boolean(env.GOOGLE_CUENTA_SERVICIO), telegram: Boolean(env.TELEGRAM_TOKEN && env.TELEGRAM_CHAT_ID) },
    numerosDePrueba: lista(env.AGENTE_NUMEROS_PRUEBA).map(enmascarar),
    excluidos: lista(env.AGENTE_EXCLUIDOS).length,
  };
  if (url.searchParams.get("revisar") === "1") {
    r.pruebaEnVivo = {};
    try {
      const a = await fetch(ANTHROPIC, { method: "POST", signal: AbortSignal.timeout(20000),
        headers: { "content-type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY || "", "anthropic-version": "2023-06-01" },
        body: JSON.stringify({ model: r.modelo, max_tokens: 5, messages: [{ role: "user", content: "Di: ok" }] }) });
      r.pruebaEnVivo.anthropic = a.ok ? "funciona" : `falla ${a.status}: ${(await a.text()).slice(0, 300)}`;
    } catch (e) { r.pruebaEnVivo.anthropic = "falla: " + String(e.message || e); }
    try {
      const z = await fetch(`${ZERNIO}/inbox/conversations?limit=1`, { headers: { Authorization: `Bearer ${env.ZERNIO_API_KEY || ""}` }, signal: AbortSignal.timeout(15000) });
      r.pruebaEnVivo.zernio = z.ok ? "funciona" : `falla ${z.status}: ${(await z.text()).slice(0, 200)}`;
    } catch (e) { r.pruebaEnVivo.zernio = "falla: " + String(e.message || e); }
    if (env.CONVERSACIONES_WA) {
      try { r.pruebaEnVivo.envio = await (await env.CONVERSACIONES_WA.get(env.CONVERSACIONES_WA.idFromName("__diagnostico__")).fetch("https://agente/diag/probar-envio")).json(); }
      catch (e) { r.pruebaEnVivo.envio = "falla: " + String(e.message || e); }
    }
  }
  if (env.CONVERSACIONES_WA) {
    const d = env.CONVERSACIONES_WA.get(env.CONVERSACIONES_WA.idFromName("__diagnostico__"));
    const leer = async () => (await d.fetch("https://agente/diag/leer")).json().catch(() => []);
    let decisiones = await leer();
    const liberar = new Set();
    if (url.searchParams.get("liberarPrueba") === "1") for (const e of decisiones) if (e.prueba && e.cid) liberar.add(e.cid);
    if (url.searchParams.get("liberar")) liberar.add(url.searchParams.get("liberar"));
    if (liberar.size) {
      for (const cid of liberar) {
        await env.CONVERSACIONES_WA.get(env.CONVERSACIONES_WA.idFromName(cid)).fetch("https://agente/liberar", { method: "POST" });
        await anotar(env, { chat: cid.slice(-6), decision: "liberado: el agente vuelve a responder en este chat" });
      }
      r.liberados = liberar.size;
      decisiones = await leer();
    }
    r.ultimasDecisiones = decisiones.map(({ cid, prueba, ...resto }) => (prueba ? { ...resto, prueba: true } : resto));
  }
  return new Response(JSON.stringify(r, null, 2), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}
