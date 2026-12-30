// Llamada corta al modelo de IA para sacar DATOS (no conversa): el modelo solo puede contestar llenando una ficha.
// La usan servidor/pedido-chat.js (armar pedidos leyendo un chat) y catalogo-vivo.js (descripciones de productos).
const ANTHROPIC = "https://api.anthropic.com/v1/messages";
export const MODELO_DEFECTO = "claude-sonnet-5-5";

export async function llenarFicha(env, { sistema, contenido, ficha, maximo = 1500 }) {
  if (!env.ANTHROPIC_API_KEY) throw new Error("Falta la clave de la IA (ANTHROPIC_API_KEY) en Cloudflare");
  const r = await fetch(ANTHROPIC, {
    method: "POST", signal: AbortSignal.timeout(45000),
    headers: { "content-type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: env.ANTHROPIC_MODEL || MODELO_DEFECTO, max_tokens: maximo, system: sistema,
      messages: [{ role: "user", content: contenido }], tools: [ficha], tool_choice: { type: "tool", name: ficha.name } }),
  });
  if (!r.ok) throw new Error(`Modelo ${r.status} ${(await r.text()).slice(0, 200)}`);
  const uso = ((await r.json()).content || []).find((b) => b.type === "tool_use" && b.name === ficha.name);
  if (!uso) throw new Error("La IA no devolvió los datos");
  return uso.input || {};
}
