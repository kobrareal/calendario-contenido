// Métricas de Instagram, YouTube y TikTok de cada marca (ver lib/metricas.js), y la conexión
// de YouTube y TikTok. Instagram se conecta por api/instagram.js, como siempre.
//
// POST { token, cliente, accion }:
//   leer         { desde, hasta: 'AAAA-MM-DD' }  lo guardado de las tres redes
//   agenda       { desde, hasta }  lo programado en el calendario, resumido, con su link de IG
//   comentarios  { desde, hasta }  los comentarios de Instagram que la cuenta no contestó, de los
//                posteos publicados entre esos días (solo lee; responder se sigue haciendo a mano)
// Con el encabezado X-Llave-Analista en vez de token, solo leer, agenda y comentarios (ver esAnalista).
//   conectar     { red: 'youtube'|'tiktok', volver }  devuelve la URL para autorizar
//   desconectar  { red }
//   tomar        (solo administrador) una toma ahora de esa marca, sin esperar al reloj
// POST con "Authorization: Bearer <CRON_SECRET>" y { accion: 'toma' }: una toma de todas las
//   marcas, por si algún día se le da un reloj propio en vez de ir colgada del publicador.
// GET /api/oauth-callback (reescrito acá en vercel.json): la vuelta de Google o TikTok.
//
// Los tokens nunca salen de acá: el navegador ve el nombre de la cuenta, nada más.

const crypto = require('crypto');
const { resolverToken, leerRegistro, leerClaves } = require('../lib/acceso');
const {
  claveConexion: claveConexionIG, marcaDe, guardarJson, borrarClave, firmar, verificar, APP_SECRET, leerJson, claveRegistro, prefijoDatos, PERMISOS
} = require('../lib/instagram');
const M = require('../lib/metricas');

const VIGENCIA_STATE_MS = 15 * 60 * 1000;
const DIA_RE = /^\d{4}-\d{2}-\d{2}$/;

// Llave del analista de marketing (Claude, desde la PC de la marca): solo puede LEER métricas y
// la agenda, de cualquier marca, sin pasar por el navegador. La llave vive en esa PC
// (~/.claude/.kobrakool-analista) y se manda en el encabezado X-Llave-Analista; acá solo está su
// huella sha256, que no sirve para reconstruirla. Para darla de baja, cambiar o borrar la huella.
const HUELLA_ANALISTA = '54838b9eea565a0980edb5b1b56373d2e70cd0fbbb9203209b99aa6ed32075ce';
function esAnalista(req) {
  const llave = String(req.headers['x-llave-analista'] || '');
  if (!llave || !HUELLA_ANALISTA) return false;
  const h = crypto.createHash('sha256').update(llave).digest();
  const esperada = Buffer.from(HUELLA_ANALISTA, 'hex');
  return h.length === esperada.length && crypto.timingSafeEqual(h, esperada);
}

// Comentarios de Instagram sin contestar en los posteos publicados entre dos días. Un comentario
// cuenta como contestado si alguna respuesta de su hilo es de la propia cuenta. Los de la propia
// cuenta no se listan. Solo lee: no responde, no oculta, no borra.
async function comentariosIG(marca, desde, hasta) {
  const c = await leerJson(claveConexionIG(marca), null);
  if (!c || !c.token) return { conectada: false, posteos: [] };
  const IG = 'https://graph.instagram.com/v23.0', token = c.token, yo = String(c.usuario || '').toLowerCase();
  const media = await M.pedir(`${IG}/${c.cuentaId}/media`, {
    params: { fields: 'id,caption,media_product_type,media_type,timestamp,permalink,comments_count', limit: '30', access_token: token }, timeout: 9000
  });
  const posteos = (media.data || []).filter(p => {
    const d = M.diaLocal(Date.parse(p.timestamp));
    return d >= desde && d <= hasta;
  });
  const salida = [];
  for (const p of posteos) {
    const item = {
      id: p.id, fecha: p.timestamp, link: p.permalink, tipo: p.media_product_type === 'REELS' ? 'reel' : (p.media_type === 'CAROUSEL_ALBUM' ? 'carrusel' : 'post'),
      texto: String(p.caption || '').split('\n')[0].slice(0, 120), total: p.comments_count || 0, leidos: 0, contestados: 0, sinContestar: []
    };
    if (item.total) {
      let url = `${IG}/${p.id}/comments`, params = { fields: 'id,text,timestamp,username,like_count,replies{id,text,timestamp,username}', limit: '50', access_token: token };
      for (let pag = 0; url && pag < 4; pag++) {
        const j = await M.pedir(url, { params, timeout: 9000 });
        for (const k of j.data || []) {
          if (String(k.username || '').toLowerCase() === yo) continue;
          item.leidos++;
          const resp = (k.replies && k.replies.data) || [];
          if (resp.some(r => String(r.username || '').toLowerCase() === yo)) { item.contestados++; continue; }
          item.sinContestar.push({
            id: k.id, usuario: k.username || '', texto: String(k.text || '').slice(0, 500), fecha: k.timestamp, likes: k.like_count || 0,
            otrasRespuestas: resp.length
          });
        }
        url = j.paging && j.paging.next; params = undefined;
      }
    }
    salida.push(item);
  }
  return { conectada: true, cuenta: c.usuario || '', posteos: salida };
}

// Lo programado entre dos días, resumido, con lo que pasó al publicarse (estado y link de IG,
// que es lo que permite cruzar cada posteo con sus números).
async function agenda(marca, desde, hasta) {
  const dias = [];
  for (let t = Date.parse(desde + 'T12:00:00-03:00'); M.diaLocal(t) <= hasta && dias.length < 93; t += 86400000) dias.push(M.diaLocal(t));
  const pref = prefijoDatos(marca);
  const [valores, registro] = await Promise.all([
    leerClaves({ rol: 'admin' }, dias.map(d => pref + d)),
    leerJson(claveRegistro(marca), {})
  ]);
  const salida = [];
  for (const dia of dias) {
    let entrada;
    try { entrada = JSON.parse(valores[pref + dia] || '{}'); } catch (e) { continue; }
    for (const lista of ['feed', 'stories']) {
      for (const it of (Array.isArray(entrada[lista]) ? entrada[lista] : [])) {
        if (!it || !it.id) continue;
        const pub = registro[`${dia}|${it.id}`] || {};
        salida.push({
          dia, lista, id: it.id, hora: it.time || '', tipo: lista === 'stories' ? 'story' : (it.kind || ''),
          titulo: String(it.title || '').slice(0, 120), copy: String(it.copy || '').slice(0, 300),
          angulo: it.angle || '', estado: it.status || '', automatico: !!it.programar,
          colaboradores: Array.isArray(it.colaboradores) ? it.colaboradores : [],
          archivos: Array.isArray(it.media) ? it.media.length : 0,
          publicacion: pub.estado || '', link: pub.permalink || '', error: pub.error || ''
        });
      }
    }
  }
  return salida;
}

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
  if (esAnalista(req)) {
    if (!['leer', 'agenda', 'comentarios'].includes(cuerpo.accion)) return res.status(403).json({ error: 'La llave del analista solo lee.' });
    sesion = { rol: 'admin', analista: true };
  } else {
    try { sesion = await resolverToken(cuerpo.token); }
    catch (e) { return res.status(502).json({ error: 'No se pudo verificar el acceso.' }); }
    if (!sesion) return res.status(401).json({ error: 'Link inválido o dado de baja.' });
  }
  const marca = marcaDe(sesion, cuerpo.cliente);

  try {
    if (cuerpo.accion === 'leer' || cuerpo.accion === 'agenda' || cuerpo.accion === 'comentarios') {
      const hoy = M.diaLocal(Date.now());
      const hasta = DIA_RE.test(cuerpo.hasta || '') ? cuerpo.hasta : hoy;
      const desde = DIA_RE.test(cuerpo.desde || '') ? cuerpo.desde : M.diaLocal(Date.now() - 30 * 86400000);
      if (desde > hasta) return res.status(400).json({ error: '"desde" es posterior a "hasta".' });
      if (cuerpo.accion === 'agenda') return res.status(200).json({ marca, desde, hasta, posteos: await agenda(marca, desde, hasta) });
      if (cuerpo.accion === 'comentarios') return res.status(200).json({ marca, desde, hasta, ...(await comentariosIG(marca, desde, hasta)) });
      return res.status(200).json({
        marca, desde, hasta, redes: await M.leerMetricas(marca, desde, hasta),
        // Si la conexión de Instagram ya pide el permiso de estadísticas, reconectar lo arregla.
        pidePermisoIG: PERMISOS.includes('instagram_business_manage_insights')
      });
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
