// Conexión de cada marca con su cuenta de Instagram, y lo que el calendario necesita saber
// de ella: con qué cuenta está conectada y cómo le fue a cada posteo programado.
//
// El token de Instagram nunca sale de acá: el navegador ve el nombre de usuario y hasta
// cuándo vale la conexión, nada más. Ver lib/instagram.js.

const { resolverToken } = require('../lib/acceso');
const {
  APP_ID, APP_SECRET, PERMISOS, REDIRECT, GRAPH,
  marcaDe, claveConexion, claveRegistro, leerJson, guardarJson, borrarClave, firmar, graph
} = require('../lib/instagram');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Usá POST.' });
  }
  // 501 y no 500: la interfaz lo usa para explicar qué falta configurar en vez de un error seco.
  if (!APP_SECRET) return res.status(501).json({ error: 'Falta configurar INSTAGRAM_APP_SECRET en Vercel.' });

  const cuerpo = req.body || {};
  let sesion;
  try { sesion = await resolverToken(cuerpo.token); }
  catch (e) { return res.status(502).json({ error: 'No se pudo verificar el acceso.' }); }
  if (!sesion) return res.status(401).json({ error: 'Link inválido o dado de baja.' });

  const marca = marcaDe(sesion, cuerpo.cliente);

  try {
    if (cuerpo.accion === 'estado') {
      const conexion = await leerJson(claveConexion(marca), null);
      const registro = await leerJson(claveRegistro(marca), {});
      return res.status(200).json({
        conectado: !!(conexion && conexion.token),
        usuario: conexion ? conexion.usuario : '',
        vence: conexion ? conexion.vence : 0,
        // Solo lo que la tarjeta muestra; los ids internos de Instagram quedan acá.
        publicaciones: Object.fromEntries(Object.entries(registro).map(([k, v]) => [k, {
          estado: v.estado, permalink: v.permalink || '', error: v.error || '', at: v.at || ''
        }]))
      });
    }

    if (cuerpo.accion === 'conectar') {
      // A dónde volver después de autorizar: solo una ruta de este mismo sitio, para que el
      // login no sirva de trampolín hacia otra página.
      const volver = String(cuerpo.volver || '/');
      const seguro = /^\/(?!\/)[^\s\\]*$/.test(volver) ? volver : '/';
      // Si la marca ya tiene una cuenta conectada, reconectar solo vale con esa misma cuenta:
      // entrar por error con otra (la del vlog, la personal) haría publicar en el lugar equivocado.
      // Para cambiar de cuenta a propósito se desconecta primero.
      const previa = await leerJson(claveConexion(marca), null);
      const esperado = previa && previa.cuentaId ? String(previa.cuentaId) : '';
      const state = firmar(Object.assign({ marca, volver: seguro, t: Date.now() }, esperado ? { esperado } : {}));
      const url = 'https://www.instagram.com/oauth/authorize?' + new URLSearchParams({
        enable_fb_login: '0',
        // Pide elegir la cuenta siempre: con una sesión de Instagram ya abierta en el
        // navegador, sin esto se conectaría esa sin preguntar, aunque fuera la de otra marca.
        force_authentication: '1',
        client_id: APP_ID,
        redirect_uri: REDIRECT,
        response_type: 'code',
        scope: PERMISOS,
        state
      });
      return res.status(200).json({ url });
    }

    // Diagnóstico de la conexión: le pregunta a Instagram, con el token guardado, quién es la
    // cuenta, qué permisos tiene y cuánto le queda de cupo para publicar. Devuelve los
    // errores de Meta completos (código, subcódigo, tipo) y nunca el token.
    if (cuerpo.accion === 'diagnostico') {
      const conexion = await leerJson(claveConexion(marca), null);
      if (!conexion || !conexion.token) return res.status(200).json({ conectado: false });
      const probar = async (nombre, fn) => {
        try { return { prueba: nombre, ok: true, respuesta: await fn() }; }
        catch (e) { return { prueba: nombre, ok: false, error: e.detalle || e.message }; }
      };
      const t = conexion.token;
      const resultados = [
        await probar('cuenta', () => graph(GRAPH + '/me', { params: { fields: 'user_id,username,account_type' }, token: t })),
        await probar('cuenta por id', () => graph(GRAPH + '/' + conexion.cuentaId, { params: { fields: 'username' }, token: t })),
        await probar('cupo de publicación', () => graph(GRAPH + '/' + conexion.cuentaId + '/content_publishing_limit', { params: { fields: 'config,quota_usage' }, token: t })),
        await probar('últimas publicaciones', () => graph(GRAPH + '/' + conexion.cuentaId + '/media', { params: { fields: 'id,media_type,permalink,timestamp,caption', limit: '8' }, token: t }))
      ];
      return res.status(200).json({
        conectado: true, usuario: conexion.usuario, cuentaId: conexion.cuentaId,
        conectadoEl: conexion.conectado, vence: new Date(conexion.vence).toISOString(), resultados
      });
    }

    if (cuerpo.accion === 'desconectar') {
      await borrarClave(claveConexion(marca));
      return res.status(200).json({ ok: true });
    }

    // Borra el resultado de un posteo que falló para que el publicador lo intente de nuevo
    // en la próxima vuelta. Uno publicado no se toca: reintentarlo lo publicaría dos veces.
    if (cuerpo.accion === 'reintentar') {
      const id = String(cuerpo.id || '');
      const registro = await leerJson(claveRegistro(marca), {});
      if (!registro[id]) return res.status(200).json({ ok: true });
      if (registro[id].estado !== 'error') {
        return res.status(409).json({ error: 'Solo se puede reintentar un posteo que falló.' });
      }
      // Si ya había un contenedor en Instagram, no se borra: el publicador le pregunta si
      // salió (PUBLISHED) antes de hacer nada. Borrarlo y empezar de cero fue lo que podía
      // publicar dos veces un posteo que se había cortado justo al publicar.
      // Salvo que Instagram haya rechazado el archivo: ese contenedor quedó en ERROR y no se
      // publica nunca, así que se empieza de cero con el archivo que tenga ahora el posteo.
      const rechazado = /no pudo procesar el archivo|rechazó un archivo/i.test(registro[id].error || '');
      if (registro[id].contenedor && !rechazado) {
        registro[id] = Object.assign(registro[id], { estado: 'procesando', error: '', desde: Date.now() });
        await guardarJson(claveRegistro(marca), registro);
        return res.status(200).json({ ok: true });
      }
      delete registro[id];
      await guardarJson(claveRegistro(marca), registro);
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: 'Acción desconocida.' });
  } catch (e) {
    return res.status(502).json({ error: e.message });
  }
};
