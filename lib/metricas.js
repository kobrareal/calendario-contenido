// Métricas propias de cada marca en Instagram, YouTube y TikTok, leídas directo de cada red,
// sin pasar por Metricool.
//
// Las toma el publicador (api/publicar.js), que corre cada 5 minutos: al final de cada vuelta,
// con el tiempo que le sobra y como mucho cada 10 minutos, avanza un poco. Cada cosa tiene su
// ritmo:
//   - stories de Instagram cada 20 minutos: viven 24 h y después Instagram ya no da sus
//     números, así que hay que leerlas mientras están vivas (queda el último valor leído);
//   - posteos y videos: cada 3 h los de menos de 3 días, cada 12 h hasta las dos semanas,
//     cada 3 días hasta los 2 meses; después quedan fijos;
//   - la cuenta (seguidores, alcance del día) una vez por día, la de ayer completa;
//   - la historia vieja se va trayendo de a una página por vuelta hasta llegar al principio.
//
// Se guarda en la misma tabla kv, partido por mes para que ninguna clave crezca sin límite:
//   __metricas__:<marca>:<red>:estado               hasta dónde se llegó, errores, audiencia
//   __metricas__:<marca>:<red>:posteos:<AAAA-MM>    { id: posteo }, por mes de publicación
//   __metricas__:<marca>:<red>:cuenta:<AAAA-MM>     { 'AAAA-MM-DD': números del día }
//
// Un posteo es igual en las tres redes:
//   { id, red, tipo, fecha (ISO), link, texto, miniatura, duracion?, n: { vistas, alcance,
//     likes, comentarios, guardados, compartidos, interacciones, seguidos, visitasPerfil,
//     respuestas, segPromedio, minutosVistos, porcentajeVisto, suscriptores }, tomado, error }
// tipo: reel | carrusel | imagen | video | story (Instagram), short | video (YouTube), tiktok.
//
// Conexiones: Instagram usa la del publicador (__instagram__:<marca>). YouTube y TikTok tienen
// la suya (__youtube__:<marca>, __tiktok__:<marca>), que se crea desde api/metricas.js.
//
// Variables de entorno para YouTube y TikTok (Vercel > Settings > Environment Variables):
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET   cliente OAuth "Aplicación web" de Google Cloud
//   TIKTOK_CLIENT_KEY, TIKTOK_CLIENT_SECRET  app de TikTok for Developers (Login Kit)

const { leerJson, guardarJson, claveConexion: claveConexionIG } = require('./instagram');

const MIN = 60 * 1000, HORA = 60 * MIN, DIA = 24 * HORA;
// Argentina está en UTC-3 todo el año.
const DESFASE_MS = -3 * HORA;
const diaLocal = (ts) => new Date(ts + DESFASE_MS).toISOString().slice(0, 10);
const mesLocal = (ts) => diaLocal(ts).slice(0, 7);
const horaLocal = (ts) => new Date(ts + DESFASE_MS).getUTCHours();
// Medianoche argentina de 'AAAA-MM-DD', en milisegundos.
const inicioDia = (dia) => Date.parse(dia + 'T00:00:00-03:00');

function mesesEntre(desdeTs, hastaTs) {
  const meses = [];
  let [a, m] = mesLocal(desdeTs).split('-').map(Number);
  const fin = mesLocal(hastaTs);
  for (let i = 0; i < 240; i++) {
    const mes = `${a}-${String(m).padStart(2, '0')}`;
    meses.push(mes);
    if (mes >= fin) break;
    m++; if (m > 12) { m = 1; a++; }
  }
  return meses;
}

const SITIO = process.env.SITIO_URL || 'https://calendario-contenido-kappa.vercel.app';
const REDIRECT = SITIO + '/api/oauth-callback';

// fetch con tope de tiempo y los errores de las tres APIs en un mismo formato. Meta y Google
// devuelven {error:{code, message}}; TikTok devuelve SIEMPRE error, con code 'ok' si salió
// bien; los canjes de token devuelven {error:'invalid_grant', error_description}.
async function pedir(url, { metodo = 'GET', params, json, bearer, timeout = 7000 } = {}) {
  let u = url;
  const opciones = { method: metodo, headers: {}, cache: 'no-store', signal: AbortSignal.timeout(timeout) };
  if (bearer) opciones.headers.Authorization = 'Bearer ' + bearer;
  if (params && metodo === 'GET') u += (u.includes('?') ? '&' : '?') + new URLSearchParams(params);
  else if (params) opciones.body = new URLSearchParams(params);
  if (json !== undefined) {
    opciones.body = JSON.stringify(json);
    opciones.headers['Content-Type'] = 'application/json';
  }
  const r = await fetch(u, opciones);
  const j = await r.json().catch(() => null);
  let malo = !r.ok || !j;
  const er = j && j.error;
  if (er && (typeof er === 'string' || (er.code !== undefined && er.code !== 'ok'))) malo = true;
  if (malo) {
    const msg = (er && (typeof er === 'string' ? (j.error_description || er) : (er.error_user_msg || er.message)))
      || ('respondió ' + r.status);
    const e = new Error(msg);
    e.codigo = er && typeof er === 'object' ? er.code : er;
    e.status = r.status;
    throw e;
  }
  return j;
}

// Los posteos y los días de una marca en una red, con lo leído en memoria y escritura al final.
function almacen(marca, red) {
  const base = `__metricas__:${marca || '_'}:${red}`;
  const cache = new Map();
  const sucias = new Set();
  const leer = async (clave) => {
    if (!cache.has(clave)) cache.set(clave, await leerJson(clave, {}));
    return cache.get(clave);
  };
  return {
    claveEstado: base + ':estado',
    async poner(p) {
      const clave = `${base}:posteos:${mesLocal(Date.parse(p.fecha))}`;
      const mes = await leer(clave);
      const previo = mes[p.id] || {};
      mes[p.id] = Object.assign({}, previo, p, { n: Object.assign({}, previo.n, p.n) });
      sucias.add(clave);
      return mes[p.id];
    },
    async anotarDia(dia, datos) {
      const clave = `${base}:cuenta:${dia.slice(0, 7)}`;
      const mes = await leer(clave);
      mes[dia] = Object.assign({}, mes[dia], datos);
      sucias.add(clave);
    },
    async recientes(dias) {
      const salida = [];
      for (const mes of mesesEntre(Date.now() - dias * DIA, Date.now())) {
        salida.push(...Object.values(await leer(`${base}:posteos:${mes}`)));
      }
      return salida;
    },
    async guardar() {
      for (const clave of sucias) await guardarJson(clave, cache.get(clave));
      sucias.clear();
    }
  };
}

// Cada cuánto se vuelven a leer los números de un posteo, según su edad.
function toca(p, ahora) {
  if (!p.tomado) return true;
  const edad = ahora - Date.parse(p.fecha);
  const cada = edad < 3 * DIA ? 3 * HORA : edad < 14 * DIA ? 12 * HORA : edad < 60 * DIA ? 3 * DIA : Infinity;
  return ahora - p.tomado >= cada;
}
const porAntiguedad = (a, b) => (a.tomado || 0) - (b.tomado || 0);

// Solo números (Instagram oculta los likes si la cuenta los esconde, por ejemplo).
function soloNumeros(n) {
  const salida = {};
  for (const [k, v] of Object.entries(n || {})) if (typeof v === 'number' && isFinite(v)) salida[k] = v;
  return salida;
}

// =====================================================================================
// Instagram (Instagram API with Instagram Login; el token es el del publicador)
// =====================================================================================

const IG = 'https://graph.instagram.com/v23.0';
const CAMPOS_IG = 'id,caption,media_type,media_product_type,timestamp,permalink,thumbnail_url,media_url,like_count,comments_count';
// De la más completa a la más básica: si una métrica no existe para ese posteo (cambian entre
// versiones de la API y tipos de posteo), Meta rechaza el pedido entero y se prueba la siguiente.
const METRICAS_IG = {
  reel: [
    ['views', 'reach', 'likes', 'comments', 'saved', 'shares', 'total_interactions', 'ig_reels_avg_watch_time', 'ig_reels_video_view_total_time'],
    ['views', 'reach', 'likes', 'comments', 'saved', 'shares'],
    ['reach', 'likes', 'comments', 'saved']
  ],
  feed: [
    ['views', 'reach', 'likes', 'comments', 'saved', 'shares', 'total_interactions', 'follows', 'profile_visits'],
    ['views', 'reach', 'likes', 'comments', 'saved', 'shares'],
    ['reach', 'likes', 'comments', 'saved']
  ],
  story: [
    ['views', 'reach', 'replies', 'shares', 'total_interactions', 'follows', 'profile_visits', 'navigation'],
    ['views', 'reach', 'replies', 'shares'],
    ['reach', 'replies']
  ]
};
const CUENTA_IG = [
  ['reach', 'views', 'accounts_engaged', 'total_interactions', 'likes', 'comments', 'saves', 'shares', 'profile_links_taps'],
  ['reach', 'accounts_engaged', 'total_interactions'],
  ['reach']
];
const NOMBRES_IG = {
  views: 'vistas', reach: 'alcance', likes: 'likes', comments: 'comentarios', saved: 'guardados', saves: 'guardados',
  shares: 'compartidos', total_interactions: 'interacciones', follows: 'seguidos', profile_visits: 'visitasPerfil',
  replies: 'respuestas', navigation: 'navegacion', accounts_engaged: 'cuentasInteractuaron', profile_links_taps: 'toquesLinks'
};

function valoresIG(data) {
  const n = {};
  for (const m of data || []) {
    const v = m.total_value ? m.total_value.value : (m.values && m.values[0] ? m.values[0].value : undefined);
    if (typeof v !== 'number') continue;
    if (m.name === 'ig_reels_avg_watch_time') n.segPromedio = Math.round(v / 100) / 10; // viene en ms
    else if (m.name === 'ig_reels_video_view_total_time') n.minutosVistos = Math.round(v / 60000);
    else n[NOMBRES_IG[m.name] || m.name] = v;
  }
  return n;
}

const tipoIG = (m) => m.media_product_type === 'STORY' ? 'story'
  : m.media_product_type === 'REELS' ? 'reel'
    : m.media_type === 'CAROUSEL_ALBUM' ? 'carrusel'
      : m.media_type === 'VIDEO' ? 'video' : 'imagen';
const grupoIG = (tipo) => tipo === 'reel' ? 'reel' : tipo === 'story' ? 'story' : 'feed';

function basicoIG(m) {
  return {
    id: String(m.id), red: 'instagram', tipo: tipoIG(m),
    fecha: new Date(m.timestamp).toISOString(),
    link: m.permalink || '', texto: String(m.caption || '').slice(0, 300),
    miniatura: m.thumbnail_url || m.media_url || '',
    n: soloNumeros({ likes: m.like_count, comentarios: m.comments_count })
  };
}

// "API access blocked": Meta corta a la app entera por un rato. No es culpa del posteo.
const bloqueoIG = (e) => e && e.codigo === 200 && /blocked/i.test(e.message || '');
// Falta instagram_business_manage_insights: la conexión se hizo antes de pedir ese permiso.
const sinPermisoIG = (e) => e && !bloqueoIG(e) && (e.codigo === 10 || e.codigo === 200 || /permission/i.test(e.message || ''));
const AVISO_PERMISO_IG = 'Falta el permiso de estadísticas de Instagram: tocá Reconectar en Historia → Métricas y aceptá todos los permisos.';

async function tomarInstagram(marca, conexion, hasta) {
  const A = almacen(marca, 'instagram');
  const estado = await leerJson(A.claveEstado, {});
  const token = conexion.token, cuenta = conexion.cuentaId;
  const ahora = Date.now();
  const queda = () => hasta - Date.now() > 2500;
  if (conexion.pausaHasta && conexion.pausaHasta > ahora) return 'en pausa por un bloqueo de Meta';

  // El permiso de estadísticas se marca contra la conexión en la que faltó: al reconectar
  // (otra fecha de conexión) se vuelve a probar solo.
  const idConexion = String(conexion.conectado || conexion.renovado || '');
  if (estado.sinPermiso && estado.sinPermiso !== idConexion) {
    // Se reconectó: lo que se tomó sin el permiso (el día de la cuenta, la audiencia) se rehace.
    delete estado.sinPermiso; delete estado.dia; delete estado.audienciaAt;
  }
  const conPermiso = () => estado.sinPermiso !== idConexion;
  const marcarSinPermiso = () => { estado.sinPermiso = idConexion; estado.aviso = AVISO_PERMISO_IG; };
  let hechos = 0;

  // Lee los números de un posteo. false = no se puede seguir (falta el permiso).
  async function numeros(p) {
    if (!conPermiso()) return false;
    let ultimo;
    for (const lista of METRICAS_IG[grupoIG(p.tipo)]) {
      try {
        const j = await pedir(`${IG}/${p.id}/insights`, { params: { metric: lista.join(','), access_token: token } });
        await A.poner({ id: p.id, fecha: p.fecha, n: valoresIG(j.data), tomado: Date.now(), error: '' });
        hechos++;
        return true;
      } catch (e) {
        if (sinPermisoIG(e)) { marcarSinPermiso(); return false; }
        if (bloqueoIG(e) || e.name === 'TimeoutError' || e.codigo === 190 || e.codigo === 4 || e.codigo === 17) throw e;
        ultimo = e;
      }
    }
    // Ninguna lista sirvió (p. ej. un posteo de antes de pasar la cuenta a profesional): queda
    // anotado y no se insiste hasta que le toque de nuevo.
    await A.poner({ id: p.id, fecha: p.fecha, tomado: Date.now(), error: ultimo ? ultimo.message : 'sin datos' });
    return true;
  }

  try {
    // 1. Stories vivas, cada 20 minutos.
    if (queda() && ahora - (estado.stories || 0) >= 20 * MIN) {
      const j = await pedir(`${IG}/${cuenta}/stories`, { params: { fields: CAMPOS_IG, access_token: token } });
      const vivas = [];
      for (const m of j.data || []) vivas.push(await A.poner(basicoIG(m)));
      for (const p of vivas) if (!queda() || !(await numeros(p))) break;
      estado.stories = ahora;
    }

    // 2. Lo último publicado, cada 3 horas: aparecen los posteos nuevos y se actualizan likes y
    //    comentarios (que no necesitan el permiso de estadísticas).
    if (queda() && ahora - (estado.lista || 0) >= 3 * HORA) {
      const j = await pedir(`${IG}/${cuenta}/media`, { params: { fields: CAMPOS_IG, limit: '30', access_token: token } });
      for (const m of j.data || []) await A.poner(basicoIG(m));
      estado.lista = ahora;
      if (estado.cursor === undefined) {
        estado.cursor = j.paging && j.paging.next && j.paging.cursors ? j.paging.cursors.after : 'fin';
      }
    }

    // 3. Números de los posteos de los últimos dos meses que les toca.
    if (queda() && conPermiso()) {
      const pendientes = (await A.recientes(70)).filter(p => p.tipo !== 'story' && toca(p, ahora)).sort(porAntiguedad);
      for (const p of pendientes) if (!queda() || !(await numeros(p))) break;
    }

    // 4. La cuenta, una vez por día (después de las 4, con el día de ayer ya cerrado).
    const ayer = diaLocal(ahora - DIA);
    if (queda() && estado.dia !== ayer && horaLocal(ahora) >= 4) {
      const yo = await pedir(`${IG}/${cuenta}`, { params: { fields: 'followers_count,follows_count,media_count', access_token: token } });
      const datos = soloNumeros({ seguidores: yo.followers_count, siguiendo: yo.follows_count, publicaciones: yo.media_count });
      if (conPermiso()) {
        const since = Math.floor(inicioDia(ayer) / 1000);
        for (const lista of CUENTA_IG) {
          try {
            const j = await pedir(`${IG}/${cuenta}/insights`, {
              params: { metric: lista.join(','), period: 'day', metric_type: 'total_value', since: String(since), until: String(since + 86400), access_token: token }
            });
            Object.assign(datos, valoresIG(j.data));
            delete datos.error;
            break;
          } catch (e) {
            if (sinPermisoIG(e)) { marcarSinPermiso(); break; }
            if (bloqueoIG(e)) throw e;
            datos.error = e.message;
          }
        }
      }
      await A.anotarDia(ayer, datos);
      estado.dia = ayer;
    }

    // 5. Audiencia (edad, género, ciudad), una vez por semana.
    if (queda() && conPermiso() && ahora - (estado.audienciaAt || 0) >= 7 * DIA) {
      const audiencia = {};
      for (const [corte, nombre] of [['age', 'edad'], ['gender', 'genero'], ['city', 'ciudad']]) {
        try {
          const j = await pedir(`${IG}/${cuenta}/insights`, {
            params: { metric: 'follower_demographics', period: 'lifetime', metric_type: 'total_value', breakdown: corte, access_token: token }
          });
          const cortes = (((j.data || [])[0] || {}).total_value || {}).breakdowns || [];
          audiencia[nombre] = ((cortes[0] || {}).results || [])
            .map(f => [(f.dimension_values || []).join(' '), f.value])
            .sort((a, b) => b[1] - a[1]).slice(0, 15);
        } catch (e) {
          if (sinPermisoIG(e)) { marcarSinPermiso(); break; }
          audiencia.error = e.message;
        }
      }
      estado.audiencia = audiencia;
      estado.audienciaAt = ahora;
    }

    // 6. Historia: una página por vez hacia atrás, hasta el principio (o dos años).
    while (queda() && conPermiso() && estado.cursor && estado.cursor !== 'fin') {
      const j = await pedir(`${IG}/${cuenta}/media`, { params: { fields: CAMPOS_IG, limit: '10', after: estado.cursor, access_token: token } });
      let completa = true;
      for (const m of j.data || []) {
        const p = await A.poner(basicoIG(m));
        if (p.tomado) continue;
        if (!queda() || !(await numeros(p))) { completa = false; break; }
      }
      if (!completa) break; // la misma página se retoma en la próxima vuelta
      const muyVieja = (j.data || []).some(m => ahora - Date.parse(m.timestamp) > 2 * 365 * DIA);
      estado.cursor = j.paging && j.paging.next && j.paging.cursors && !muyVieja ? j.paging.cursors.after : 'fin';
    }

    if (conPermiso()) delete estado.aviso;
    estado.error = '';
    return hechos ? hechos + ' posteo(s) con números nuevos' : '';
  } catch (e) {
    estado.error = e.codigo === 190 ? 'La conexión con Instagram venció: volvé a conectarla.' : e.message;
    estado.errorAt = Date.now();
    throw e;
  } finally {
    await A.guardar().catch(() => {});
    await guardarJson(A.claveEstado, estado).catch(() => {});
  }
}

// =====================================================================================
// YouTube (Data API v3 + YouTube Analytics API, con OAuth de Google)
// =====================================================================================

const GOOGLE_ID = process.env.GOOGLE_CLIENT_ID, GOOGLE_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const YT = 'https://www.googleapis.com/youtube/v3';
const YTA = 'https://youtubeanalytics.googleapis.com/v2/reports';
const PERMISOS_YT = 'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/yt-analytics.readonly';
const claveYT = (marca) => '__youtube__:' + (marca || '_');

async function tokenYT(marca, c) {
  if (c.access && c.accessVence - Date.now() > 2 * MIN) return c.access;
  const j = await pedir('https://oauth2.googleapis.com/token', {
    metodo: 'POST', params: { client_id: GOOGLE_ID, client_secret: GOOGLE_SECRET, refresh_token: c.refresh, grant_type: 'refresh_token' }
  });
  c.access = j.access_token;
  c.accessVence = Date.now() + (Number(j.expires_in) || 3600) * 1000;
  await guardarJson(claveYT(marca), c);
  return c.access;
}

// PT1H2M3S → segundos.
function segundos(iso) {
  const m = /P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(String(iso || '')) || [];
  return (+(m[1] || 0)) * 86400 + (+(m[2] || 0)) * 3600 + (+(m[3] || 0)) * 60 + (+(m[4] || 0));
}

// Hasta 3 minutos puede ser un Short; los vlogs y documentales son mucho más largos.
function basicoYT(v) {
  const dur = segundos(v.contentDetails && v.contentDetails.duration);
  const corto = dur > 0 && dur <= 180;
  const st = v.statistics || {};
  const mini = (v.snippet && v.snippet.thumbnails) || {};
  return {
    id: v.id, red: 'youtube', tipo: corto ? 'short' : 'video',
    fecha: new Date(v.snippet.publishedAt).toISOString(),
    link: corto ? 'https://www.youtube.com/shorts/' + v.id : 'https://youtu.be/' + v.id,
    texto: String(v.snippet.title || '').slice(0, 300),
    miniatura: (mini.medium || mini.default || {}).url || '',
    duracion: dur,
    n: soloNumeros({ vistas: Number(st.viewCount), likes: Number(st.likeCount), comentarios: Number(st.commentCount) })
  };
}

async function tomarYouTube(marca, conexion, hasta) {
  const A = almacen(marca, 'youtube');
  const estado = await leerJson(A.claveEstado, {});
  const ahora = Date.now();
  const queda = () => hasta - Date.now() > 2500;
  let hechos = 0;
  try {
    const t = await tokenYT(marca, conexion);

    const traerVideos = async (ids) => {
      if (!ids.length) return [];
      const j = await pedir(`${YT}/videos`, { params: { part: 'snippet,statistics,contentDetails', id: ids.join(','), maxResults: '50' }, bearer: t });
      const salida = [];
      for (const v of j.items || []) salida.push(await A.poner(basicoYT(v)));
      return salida;
    };
    // Lo que solo da Analytics: minutos vistos, duración promedio, % visto, compartidos y
    // suscriptores ganados. Analytics tiene 2 o 3 días de atraso; las vistas, likes y
    // comentarios salen de la Data API, que está al día.
    const analytics = async (posteos) => {
      if (!posteos.length) return;
      const j = await pedir(YTA, {
        params: {
          ids: 'channel==MINE', startDate: '2006-01-01', endDate: diaLocal(ahora),
          metrics: 'views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,shares,subscribersGained',
          dimensions: 'video', filters: 'video==' + posteos.map(p => p.id).join(','),
          sort: '-views', maxResults: '200'
        }, bearer: t
      });
      const filas = new Map((j.rows || []).map(r => [r[0], r]));
      for (const p of posteos) {
        const r = filas.get(p.id);
        const n = r ? soloNumeros({ minutosVistos: r[2], segPromedio: r[3], porcentajeVisto: Math.round(r[4] * 10) / 10, compartidos: r[5], suscriptores: r[6] }) : {};
        await A.poner({ id: p.id, fecha: p.fecha, n, tomado: Date.now(), error: '' });
        hechos++;
      }
    };
    const pagina = async (pageToken) => {
      const params = { part: 'contentDetails', playlistId: estado.uploads, maxResults: '25' };
      if (pageToken) params.pageToken = pageToken;
      const j = await pedir(`${YT}/playlistItems`, { params, bearer: t });
      return { ids: (j.items || []).map(i => i.contentDetails.videoId), siguiente: j.nextPageToken || 'fin' };
    };

    // 1. Canal y últimos videos, cada 3 horas.
    if (queda() && ahora - (estado.lista || 0) >= 3 * HORA) {
      const c = await pedir(`${YT}/channels`, { params: { part: 'snippet,statistics,contentDetails', mine: 'true' }, bearer: t });
      const canal = (c.items || [])[0];
      if (!canal) throw new Error('La cuenta de Google conectada no tiene canal de YouTube.');
      estado.uploads = canal.contentDetails.relatedPlaylists.uploads;
      estado.canal = { id: canal.id, titulo: canal.snippet.title, suscriptores: Number(canal.statistics.subscriberCount), vistas: Number(canal.statistics.viewCount), videos: Number(canal.statistics.videoCount) };
      const { ids, siguiente } = await pagina();
      await traerVideos(ids);
      estado.lista = ahora;
      if (estado.pagina === undefined) estado.pagina = siguiente;
    }

    // 2. Analytics de los videos de los últimos dos meses que les toca.
    if (queda() && estado.uploads) {
      const pendientes = (await A.recientes(70)).filter(p => toca(p, ahora)).sort(porAntiguedad).slice(0, 50);
      await analytics(pendientes);
    }

    // 3. El canal por día: Analytics de los últimos 10 días (llega con atraso, así que se
    //    reescriben) y los suscriptores del momento en el día de ayer.
    const ayer = diaLocal(ahora - DIA);
    if (queda() && estado.dia !== ayer && horaLocal(ahora) >= 4) {
      const j = await pedir(YTA, {
        params: {
          ids: 'channel==MINE', startDate: diaLocal(ahora - 10 * DIA), endDate: ayer,
          metrics: 'views,estimatedMinutesWatched,subscribersGained,subscribersLost,likes,comments,shares',
          dimensions: 'day', sort: 'day'
        }, bearer: t
      });
      for (const r of j.rows || []) {
        await A.anotarDia(r[0], { vistas: r[1], minutosVistos: r[2], suscriptoresGanados: r[3], suscriptoresPerdidos: r[4], likes: r[5], comentarios: r[6], compartidos: r[7] });
      }
      if (estado.canal) await A.anotarDia(ayer, { seguidores: estado.canal.suscriptores });
      estado.dia = ayer;
    }

    // 4. Historia, de a una página.
    while (queda() && estado.pagina && estado.pagina !== 'fin') {
      const { ids, siguiente } = await pagina(estado.pagina);
      const videos = await traerVideos(ids);
      if (!queda()) break;
      await analytics(videos.filter(p => !p.tomado));
      estado.pagina = siguiente;
    }

    estado.error = '';
    return hechos ? hechos + ' video(s) con números nuevos' : '';
  } catch (e) {
    estado.error = /invalid_grant/i.test(String(e.codigo)) || e.status === 401
      ? 'La conexión con YouTube venció o se revocó: volvé a conectarla.' : e.message;
    estado.errorAt = Date.now();
    throw e;
  } finally {
    await A.guardar().catch(() => {});
    await guardarJson(A.claveEstado, estado).catch(() => {});
  }
}

// =====================================================================================
// TikTok (Display API: perfil + lista de videos con sus números)
// =====================================================================================

const TT_KEY = process.env.TIKTOK_CLIENT_KEY, TT_SECRET = process.env.TIKTOK_CLIENT_SECRET;
const TT = 'https://open.tiktokapis.com/v2';
const PERMISOS_TT = 'user.info.basic,user.info.profile,user.info.stats,video.list';
const CAMPOS_TT = 'id,title,video_description,create_time,cover_image_url,share_url,duration,view_count,like_count,comment_count,share_count';
const claveTT = (marca) => '__tiktok__:' + (marca || '_');

async function tokenTT(marca, c) {
  if (c.access && c.accessVence - Date.now() > 10 * MIN) return c.access;
  const j = await pedir(`${TT}/oauth/token/`, {
    metodo: 'POST', params: { client_key: TT_KEY, client_secret: TT_SECRET, grant_type: 'refresh_token', refresh_token: c.refresh }
  });
  c.access = j.access_token;
  c.accessVence = Date.now() + (Number(j.expires_in) || 86400) * 1000;
  if (j.refresh_token) {
    c.refresh = j.refresh_token;
    c.refreshVence = Date.now() + (Number(j.refresh_expires_in) || 365 * 86400) * 1000;
  }
  await guardarJson(claveTT(marca), c);
  return c.access;
}

function basicoTT(v) {
  return {
    id: String(v.id), red: 'tiktok', tipo: 'tiktok',
    fecha: new Date(Number(v.create_time) * 1000).toISOString(),
    link: v.share_url || '', texto: String(v.title || v.video_description || '').slice(0, 300),
    miniatura: v.cover_image_url || '', duracion: v.duration,
    n: soloNumeros({ vistas: v.view_count, likes: v.like_count, comentarios: v.comment_count, compartidos: v.share_count }),
    tomado: Date.now(), error: ''
  };
}

async function tomarTikTok(marca, conexion, hasta) {
  const A = almacen(marca, 'tiktok');
  const estado = await leerJson(A.claveEstado, {});
  const ahora = Date.now();
  const queda = () => hasta - Date.now() > 2500;
  let hechos = 0;
  try {
    const t = await tokenTT(marca, conexion);
    const lista = async (cursor) => {
      const json = { max_count: 20 };
      if (cursor) json.cursor = cursor;
      const j = await pedir(`${TT}/video/list/?fields=${CAMPOS_TT}`, { metodo: 'POST', json, bearer: t });
      const d = j.data || {};
      for (const v of d.videos || []) { await A.poner(basicoTT(v)); hechos++; }
      return d.has_more && d.cursor ? d.cursor : 'fin';
    };

    // 1. Perfil y últimos 20 videos, cada 3 horas. TikTok no da números por día: se guarda
    //    una foto de los totales en el día de hoy (la última del día queda).
    if (queda() && ahora - (estado.lista || 0) >= 3 * HORA) {
      const u = await pedir(`${TT}/user/info/?fields=open_id,display_name,username,follower_count,following_count,likes_count,video_count`, { bearer: t });
      const yo = (u.data && u.data.user) || {};
      estado.perfil = { usuario: yo.username || yo.display_name || '', seguidores: yo.follower_count, likes: yo.likes_count, videos: yo.video_count };
      await A.anotarDia(diaLocal(ahora), soloNumeros({ seguidores: yo.follower_count, likesTotales: yo.likes_count, videos: yo.video_count }));
      const siguiente = await lista();
      estado.lista = ahora;
      if (estado.cursor === undefined) estado.cursor = siguiente;
    }

    // 2. Los videos de los últimos dos meses que les toca, de a 20.
    if (queda()) {
      const pendientes = (await A.recientes(70)).filter(p => toca(p, ahora)).sort(porAntiguedad);
      for (let i = 0; i < pendientes.length && queda(); i += 20) {
        const ids = pendientes.slice(i, i + 20).map(p => p.id);
        const j = await pedir(`${TT}/video/query/?fields=${CAMPOS_TT}`, { metodo: 'POST', json: { filters: { video_ids: ids } }, bearer: t });
        const vistos = new Set();
        for (const v of (j.data && j.data.videos) || []) { await A.poner(basicoTT(v)); vistos.add(String(v.id)); hechos++; }
        // Los que TikTok no devolvió (borrados o privados) no se vuelven a pedir enseguida.
        for (const p of pendientes.slice(i, i + 20)) {
          if (!vistos.has(p.id)) await A.poner({ id: p.id, fecha: p.fecha, tomado: Date.now(), error: 'TikTok no lo devolvió (¿borrado o privado?)' });
        }
      }
    }

    // 3. Historia, de a una página.
    while (queda() && estado.cursor && estado.cursor !== 'fin') estado.cursor = await lista(estado.cursor);

    estado.error = '';
    return hechos ? hechos + ' video(s) actualizados' : '';
  } catch (e) {
    estado.error = /access_token_invalid|invalid_grant|refresh_token/i.test(String(e.codigo))
      ? 'La conexión con TikTok venció o se revocó: volvé a conectarla.' : e.message;
    estado.errorAt = Date.now();
    throw e;
  } finally {
    await A.guardar().catch(() => {});
    await guardarJson(A.claveEstado, estado).catch(() => {});
  }
}

// =====================================================================================
// Las tres juntas
// =====================================================================================

const REDES = [
  { red: 'instagram', clave: claveConexionIG, lista: (c) => !!(c && c.token), tomar: tomarInstagram },
  { red: 'youtube', clave: claveYT, lista: (c) => !!(c && c.refresh && GOOGLE_ID && GOOGLE_SECRET), tomar: tomarYouTube },
  { red: 'tiktok', clave: claveTT, lista: (c) => !!(c && c.refresh && TT_KEY && TT_SECRET), tomar: tomarTikTok }
];
const CLAVE_RELOJ = '__metricas__:reloj';

// Una toma: recorre marcas y redes hasta que se acabe el tiempo. Cada vuelta arranca en un
// lugar distinto para que, si el tiempo no alcanza para todas, ninguna quede siempre última.
async function tomarMetricas(registroMarcas, { hasta, forzar = false, soloMarca } = {}) {
  const informe = [];
  const reloj = await leerJson(CLAVE_RELOJ, {});
  if (!forzar && Date.now() - (reloj.ultima || 0) < 10 * MIN) return informe;
  reloj.ultima = Date.now();
  reloj.vuelta = (reloj.vuelta || 0) + 1;
  await guardarJson(CLAVE_RELOJ, reloj);

  const marcas = soloMarca !== undefined ? [soloMarca]
    : [''].concat(((registroMarcas && registroMarcas.marcas) || []).map(m => m.slug));
  const trabajos = [];
  for (const marca of marcas) for (const R of REDES) trabajos.push([marca, R]);
  for (let i = 0; i < trabajos.length; i++) {
    if (hasta - Date.now() < 3000) { informe.push('métricas: se cortó por tiempo; siguen en la próxima vuelta'); break; }
    const [marca, R] = trabajos[(reloj.vuelta + i) % trabajos.length];
    let conexion;
    try { conexion = await leerJson(R.clave(marca), null); } catch (e) { continue; }
    if (!R.lista(conexion)) continue;
    const quien = `métricas ${marca || '(propio)'} ${R.red}`;
    try {
      const r = await R.tomar(marca, conexion, hasta);
      if (r) informe.push(`${quien}: ${r}`);
    } catch (e) { informe.push(`${quien}: ${e.message}`); }
  }
  return informe;
}

// Lo guardado entre dos días ('AAAA-MM-DD', inclusive), para el analista y para la interfaz.
async function leerMetricas(marca, desde, hasta) {
  const salida = {};
  await Promise.all(REDES.map(async (R) => {
    const base = `__metricas__:${marca || '_'}:${R.red}`;
    const [conexion, estado] = await Promise.all([leerJson(R.clave(marca), null), leerJson(base + ':estado', {})]);
    const posteos = [], cuenta = {};
    await Promise.all(mesesEntre(inicioDia(desde), inicioDia(hasta)).map(async (mes) => {
      const [ps, dias] = await Promise.all([leerJson(`${base}:posteos:${mes}`, {}), leerJson(`${base}:cuenta:${mes}`, {})]);
      for (const p of Object.values(ps)) {
        const d = diaLocal(Date.parse(p.fecha));
        if (d >= desde && d <= hasta) posteos.push(p);
      }
      for (const [d, v] of Object.entries(dias)) if (d >= desde && d <= hasta) cuenta[d] = v;
    }));
    posteos.sort((a, b) => (a.fecha < b.fecha ? -1 : 1));
    const { cursor, pagina, uploads, sinPermiso, ...visible } = estado; // lo interno no sale
    salida[R.red] = {
      conectada: R.lista(conexion),
      cuenta: conexion ? (conexion.usuario || conexion.canal || '') : '',
      faltaConfigurar: R.red === 'youtube' ? !(GOOGLE_ID && GOOGLE_SECRET) : R.red === 'tiktok' ? !(TT_KEY && TT_SECRET) : false,
      historiaCompleta: (cursor || pagina) === 'fin',
      estado: visible,
      porDia: cuenta,
      posteos
    };
  }));
  return salida;
}

module.exports = {
  REDIRECT, PERMISOS_YT, PERMISOS_TT, GOOGLE_ID, GOOGLE_SECRET, TT_KEY, TT_SECRET, TT,
  claveYT, claveTT, pedir, diaLocal, tomarMetricas, leerMetricas
};
