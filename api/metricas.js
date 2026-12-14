// Métricas de Instagram, YouTube y TikTok de cada marca (ver lib/metricas.js), y la conexión
// de YouTube y TikTok. Instagram se conecta por api/instagram.js, como siempre.
//
// POST { token, cliente, accion }:
//   leer         { desde, hasta: 'AAAA-MM-DD' }  lo guardado de las tres redes
//   conectar     { red: 'youtube'|'tiktok', volver }  devuelve la URL para autorizar
//   desconectar  { red }
//   tomar        (solo administrador) una toma ahora de esa marca, sin esperar al reloj
// POST con "Authorization: Bearer <CRON_SECRET>" y { accion: 'toma' }: una toma de todas las
//   marcas, por si algún día se le da un reloj propio en vez de ir colgada del publicador.
// GET /api/oauth-callback (reescrito acá en vercel.json): la vuelta de Google o TikTok.
//
// Los tokens nunca salen de acá: el navegador ve el nombre de la cuenta, nada más.

const { resolverToken, leerRegistro } = require('../lib/acceso');
const { marcaDe, guardarJson, borrarClave, firmar, verificar, APP_SECRET } = require('../lib/instagram');
const M = require('../lib/metricas');

const VIGENCIA_STATE_MS = 15 * 60 * 1000;
const DIA_RE = /^\d{4}-\d{2}-\d{2}$/;

function volverA(res, ruta, red, resultado) {
  const url = new URL(ruta || '/', 'https://x');
  url.searchParams.set(red || 'conexion', resultado);
  res.setHeader('Location', url.pathname + url.search);
  res.setHeader('Cache-Control', 'no-store');
  return res.status(302).end();
}

async function vueltaOAuth(req, res) {
  const q = new URL(req.url, 'https://x').searchParams;
  const datos = APP_SECRET ? verificar(q.get('state')) : null;
  if (!datos || !datos.red || Date.now() - datos.t > VIGENCIA_STATE_MS) return volverA(res, '/', 'conexion', 'vencido');
  if (q.get('error') || !q.get('code')) return volverA(res, datos.volver, datos.red, 'cancelado');
  const code = q.get('code');
  try {
    if (datos.red === 'youtube') {
      const j = await M.pedir('https://oauth2.googleapis.com/token', {
        metodo: 'POST',
        params: { code, client_id: M.GOOGLE_ID, client_secret: M.GOOGLE_SECRET, redirect_uri: M.REDIRECT, grant_type: 'authorization_code' }
      });
      if (!j.refresh_token) throw new Error('Google no devolvió el permiso permanente (refresh_token).');
      const c = await M.pedir('https://www.googleapis.com/youtube/v3/channels', { params: { part: 'snippet', mine: 'true' }, bearer: j.access_token });
      const canal = (c.items || [])[0];
      if (!canal) return volverA(res, datos.volver, 'youtube', 'sin-canal');
      await guardarJson(M.claveYT(datos.marca), {
        refresh: j.refresh_token, access: j.access_token,
        accessVence: Date.now() + (Number(j.expires_in) || 3600) * 1000,
        canalId: canal.id, usuario: canal.snippet.title, conectado: new Date().toISOString()
      });
    } else if (datos.red === 'tiktok') {
      const j = await M.pedir(`${M.TT}/oauth/token/`, {
        metodo: 'POST',
        params: { client_key: M.TT_KEY, client_secret: M.TT_SECRET, code, grant_type: 'authorization_code', redirect_uri: M.REDIRECT }
      });
      let usuario = '';
      try {
        const u = await M.pedir(`${M.TT}/user/info/?fields=open_id,display_name,username`, { bearer: j.access_token });
        usuario = (u.data && u.data.user && (u.data.user.username || u.data.user.display_name)) || '';
      } catch (e) { /* el nombre es solo para mostrar */ }
      await guardarJson(M.claveTT(datos.marca), {
        access: j.access_token, accessVence: Date.now() + (Number(j.expires_in) || 86400) * 1000,
        refresh: j.refresh_token, refreshVence: Date.now() + (Number(j.refresh_expires_in) || 365 * 86400) * 1000,
        openId: j.open_id, usuario, conectado: new Date().toISOString()
      });
    } else {
      return volverA(res, datos.volver, 'conexion', 'error');
    }
    // Conexión nueva: la historia se vuelve a traer desde el principio.
    await guardarJson(`__metricas__:${datos.marca || '_'}:${datos.red}:estado`, {});
    return volverA(res, datos.volver, datos.red, 'ok');
  } catch (e) {
    console.error('metricas oauth ' + datos.red + ':', e.message);
    return volverA(res, datos.volver, datos.red, 'error');
  }
}

module.exports = async (req, res) => {
  if (req.method === 'GET') return vueltaOAuth(req, res);
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Usá POST.' });
  }
  const cuerpo = req.body || {};

  // Toma de todas las marcas con la clave del reloj.
  const clave = process.env.CRON_SECRET;
  if (clave && String(req.headers.authorization || '') === 'Bearer ' + clave) {
    if (cuerpo.accion !== 'toma') return res.status(400).json({ error: 'Acción desconocida.' });
    const arranque = Date.now();
    try {
      const informe = await M.tomarMetricas(await leerRegistro(), { hasta: arranque + 50000, forzar: true });
      return res.status(200).json({ ok: true, ms: Date.now() - arranque, informe });
    } catch (e) { return res.status(502).json({ error: e.message }); }
  }

  let sesion;
  try { sesion = await resolverToken(cuerpo.token); }
  catch (e) { return res.status(502).json({ error: 'No se pudo verificar el acceso.' }); }
  if (!sesion) return res.status(401).json({ error: 'Link inválido o dado de baja.' });
  const marca = marcaDe(sesion, cuerpo.cliente);

  try {
    if (cuerpo.accion === 'leer') {
      const hoy = M.diaLocal(Date.now());
      const hasta = DIA_RE.test(cuerpo.hasta || '') ? cuerpo.hasta : hoy;
      const desde = DIA_RE.test(cuerpo.desde || '') ? cuerpo.desde : M.diaLocal(Date.now() - 30 * 86400000);
      if (desde > hasta) return res.status(400).json({ error: '"desde" es posterior a "hasta".' });
      return res.status(200).json({ marca, desde, hasta, redes: await M.leerMetricas(marca, desde, hasta) });
    }

    if (cuerpo.accion === 'conectar') {
      const volver = String(cuerpo.volver || '/');
      const seguro = /^\/(?!\/)[^\s\\]*$/.test(volver) ? volver : '/';
      if (cuerpo.red === 'youtube') {
        if (!M.GOOGLE_ID || !M.GOOGLE_SECRET) return res.status(501).json({ error: 'Falta configurar GOOGLE_CLIENT_ID y GOOGLE_CLIENT_SECRET en Vercel.' });
        const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
          client_id: M.GOOGLE_ID, redirect_uri: M.REDIRECT, response_type: 'code', scope: M.PERMISOS_YT,
          // offline + consent: así Google siempre devuelve el refresh_token, aunque ya se
          // hubiera autorizado antes, y se elige la cuenta (la del canal, no otra).
          access_type: 'offline', prompt: 'consent select_account', include_granted_scopes: 'true',
          state: firmar({ marca, red: 'youtube', volver: seguro, t: Date.now() })
        });
        return res.status(200).json({ url });
      }
      if (cuerpo.red === 'tiktok') {
        if (!M.TT_KEY || !M.TT_SECRET) return res.status(501).json({ error: 'Falta configurar TIKTOK_CLIENT_KEY y TIKTOK_CLIENT_SECRET en Vercel.' });
        const url = 'https://www.tiktok.com/v2/auth/authorize/?' + new URLSearchParams({
          client_key: M.TT_KEY, redirect_uri: M.REDIRECT, response_type: 'code', scope: M.PERMISOS_TT,
          state: firmar({ marca, red: 'tiktok', volver: seguro, t: Date.now() })
        });
        return res.status(200).json({ url });
      }
      return res.status(400).json({ error: 'Red desconocida (youtube o tiktok).' });
    }

    if (cuerpo.accion === 'desconectar') {
      if (cuerpo.red === 'youtube') await borrarClave(M.claveYT(marca));
      else if (cuerpo.red === 'tiktok') await borrarClave(M.claveTT(marca));
      else return res.status(400).json({ error: 'Red desconocida (youtube o tiktok).' });
      return res.status(200).json({ ok: true });
    }

    if (cuerpo.accion === 'tomar') {
      if (sesion.rol !== 'admin') return res.status(403).json({ error: 'Solo el administrador.' });
      const arranque = Date.now();
      const informe = await M.tomarMetricas(null, { hasta: arranque + 50000, forzar: true, soloMarca: marca });
      return res.status(200).json({ ok: true, ms: Date.now() - arranque, informe });
    }

    return res.status(400).json({ error: 'Acción desconocida.' });
  } catch (e) {
    return res.status(502).json({ error: e.message });
  }
};
