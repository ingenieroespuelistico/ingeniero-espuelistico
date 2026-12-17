# Ingeniero Espuelístico · tienda web

Página de venta de espuelas, patapiojas, cera y esparadrapo, fabricados en Ibagué (Colombia).

## Carpetas
- `sitio/` — la página que se publica (HTML, CSS, JS, fotos). Se abre con doble clic en `sitio/index.html`.
  - `sitio/js/productos/` — un archivo por producto (ver `LEEME.txt`).
  - `sitio/js/modelos3d/` — un archivo por espuela del recorrido 3D.
  - `sitio/fotos/<producto>/` — fotos del catálogo (`1.jpg`, `2.jpg`…). `sitio/fotos/taller/` — fotos del taller.
  - `sitio/resenas/` — reseñas de clientes y `lista.js`.
  - `sitio/js/lugares/` — departamentos, provincias y ciudades por país.
- `fuente/` — código fuente de `espuela3d.min.js` y `paises.min.js`. Para recompilar: `cd fuente && npm install && npm run build`.

## Publicación
Cloudflare (Worker con archivos estáticos, ver `wrangler.jsonc`) publica la carpeta `sitio/` y el servidor `servidor/index.js`. Las cabeceras de seguridad están en `sitio/_headers`.

## Agente de WhatsApp
- `servidor/agente.js` — recibe los avisos de Zernio en `POST /api/whatsapp`, responde con el modelo y cotiza con las mismas funciones de la tienda. Una "memoria" por chat (Durable Object `ConversacionWA`).
- `servidor/agente-conocimiento.js` — tono, recorrido de venta y reglas (sale del análisis de 596 chats reales). Los precios NO van ahí: se leen de `sitio/js/precios.js`.
- Encendido: variable `AGENTE_ACTIVO` en Cloudflare (`no` / `prueba` / `si`). Ver el encabezado de `servidor/agente.js`.
- Nombre de la asistente: variable `AGENTE_NOMBRE` (si no está, "Talía"). Se presenta como IA en la primera respuesta de cada chat.
- Llamadas: el agente agenda con la misma agenda de la página (Google Calendar, `GOOGLE_CUENTA_SERVICIO`). Sin agenda activa, le manda la solicitud a Alexander por Telegram.
- Horario de llamadas (página y agente): `AGENDA` en `sitio/js/datos.js` (hoy de 9:00 a. m. a 8:00 p. m.). El agente ofrece los horarios libres en orden y seguidos.
- Si Alexander escribe en un chat, o el agente se lo pasa, el agente calla 48 horas (`AGENTE_HORAS_HUMANO` para cambiarlo).
- Habla el idioma del cliente y lo recuerda; ve las fotos que manda el cliente y las compara con el catálogo; da precios en la moneda del cliente con la tasa del día × 1,05 (`AGENTE_FACTOR_INTERNACIONAL` para cambiarlo).
- Seguimiento para recuperar ventas: `AGENTE_SEGUIMIENTO` = `si` (apagado por defecto). Un solo mensaje, dentro de las 24 h que permite WhatsApp, entre 9 a. m. y 8 p. m., máximo uno por semana por chat.
- Pruebas sin internet: `node servidor/generar-catalogo.mjs && node pruebas/agente.prueba.mjs`.
- **Nunca** subir chats de clientes a este repositorio: es público.

## Sistecrédito (compra a cuotas)
- Código: `servidor/sistecredito.js` (pasarela `api.credinet.co/pay`). Interruptor y mínimo: `SISTECREDITO` en `sitio/js/precios.js`.
- Secretos en Cloudflare: `STC_SUSCRIPCION` (Ocp-Apim-Subscription-Key), `STC_TIENDA` (ApplicationKey / storeId), `STC_VENDEDOR` (ApplicationToken / vendorId).
- Variables: `STC_AMBIENTE` = `Staging` o `Production` (debe coincidir con el ambiente de las claves: si no, la pasarela responde 685 ImpossibleToRetrieveConfiguration); opcional `STC_SIMULAR` = `Approved` o `Rejected`: modo sandbox de la pasarela. Funciona en Staging, y en Production solo mientras `SISTECREDITO.activo` sea `false`. Las compras simuladas quedan canceladas, nunca por despachar.
- La factura (invoice) se manda sin guiones (`IE20261201ABC123`). La pasarela responde el código de error también como estado HTTP (685, 708…).
- Mientras `SISTECREDITO.activo` sea `false`, la opción solo aparece abriendo la página con `?probar-sistecredito`.
- Avisos de Sistecrédito: `POST /api/sistecredito/confirmacion` (siempre se verifican consultando la transacción).
