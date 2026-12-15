// El publicador: lo llama un reloj externo (cron-job.org) cada 5 minutos y publica en
// Instagram lo que ya tiene que salir.
//
// Qué se publica: los posteos y stories con "Publicar automáticamente" activado, de hoy o de
// ayer, cuya hora ya llegó y que todavía no figuran en el registro de publicaciones de la
// marca. Se mira ayer también para no perder lo programado cerca de la medianoche.
//
// Por qué un registro aparte y no un campo en el posteo: el día lo guarda el navegador
// entero, de una, y pisaría lo que escriba acá si alguien tiene el calendario abierto. El
// registro solo lo toca el servidor, y es lo que garantiza que nada salga dos veces.
//
// Publicar en Instagram es de a pasos: se crea un "contenedor" con el archivo, Instagram lo
// procesa (un video tarda), y recién ahí se publica. Un video puede tardar más que los 30
// segundos que vive esta función, así que cada vuelta avanza lo que puede y deja anotado en
// qué quedó; la siguiente sigue desde ahí.
//
// Seguridad: sin la clave CRON_SECRET no hace nada. Se manda como encabezado
//   Authorization: Bearer <CRON_SECRET>
// (el mismo formato que usa Vercel Cron, por si algún día se pasa a ese).

const { leerRegistro, leerClaves } = require('../lib/acceso');
const { borrarArchivos } = require('../lib/archivos');
const { revisarAvisos } = require('../lib/avisos');
const { tomarMetricas } = require('../lib/metricas');
const {
  APP_SECRET, claveConexion, claveRegistro, prefijoDatos, leerJson, guardarJson, graph
} = require('../lib/instagram');

// Argentina está en UTC-3 todo el año (no tiene horario de verano), y el calendario guarda
// las horas tal como las escribe la marca.
const DESFASE_MS = -3 * 3600 * 1000;
// Pasado este tiempo sin haber podido salir, ya no se publica: un posteo de las 10 que
// aparece a las 18 puede quedar peor que no publicarlo. Queda como error para avisar.
const VENTANA_MS = 6 * 3600 * 1000;
// Un contenedor que no termina de procesarse en este tiempo se da por fallado.
const MAX_PROCESO_MS = 60 * 60 * 1000;
// Se deja de empezar trabajo nuevo pasado este tiempo, para cerrar antes de los 30 s de Vercel.
const PRESUPUESTO_MS = 20 * 1000;
// Publicar solo si pasó menos que esto desde el arranque: deja ~25 s de los 60 que tiene la
// función (vercel.json) para que Instagram confirme un carrusel sin cortarse a la mitad.
const TIEMPO_PARA_PUBLICAR_MS = 35 * 1000;
// Se renueva el token cuando le quedan menos de estos días (dura 60).
const RENOVAR_ANTES_MS = 15 * 24 * 3600 * 1000;

// "API access blocked" (código 200): Meta corta a la app entera, en general porque la cuenta
// de desarrollador dueña tiene una verificación pendiente. Va y viene, así que no se da el
// posteo por perdido: queda "bloqueado" y se reintenta en cada vuelta, dentro de la ventana.
const esBloqueoDeMeta = (e) => e && e.codigo === 200 && /blocked/i.test(e.message || '');
const AVISO_BLOQUEO = 'Meta está bloqueando el acceso de la app ("API access blocked"). Se reintenta cada 30 minutos.';
// Mientras Meta bloquea, insistir cada 5 minutos es justo el patrón que sus sistemas marcan
// como abuso. Ante un bloqueo, la marca entera se pausa este tiempo: una sola prueba por
// pausa, y ningún otro pedido a Meta hasta que pase.
const PAUSA_BLOQUEO_MS = 30 * 60 * 1000;

// "You reached maximum number of posts..." (código 9): Instagram limita lo que una cuenta
// crea por API en 24 horas. Se espera y se retoma; el registro conserva lo ya creado.
const esLimiteDeInstagram = (e) => e && (e.codigo === 9 || /maximum number of posts/i.test(e.message || ''));
const AVISO_LIMITE = 'Instagram limitó por un rato lo que esta cuenta puede preparar por API. Se reintenta solo en unas horas, retomando lo ya cargado.';
const PAUSA_LIMITE_MS = 2 * 60 * 60 * 1000;
// La portada de un posteo publicado se guarda una semana más como referencia; los archivos
// originales (videos, fotos en calidad completa) se borran apenas sale.
const GUARDAR_PORTADA_MS = 7 * 24 * 3600 * 1000;
// Los archivos del posteo (videos y fotos) quedan 3 días después de publicado, por si hay que
// volver a revisar algo; recién ahí se borran del almacenamiento.
const GUARDAR_ARCHIVOS_MS = 3 * 24 * 3600 * 1000;

const diaLocal = (ms) => new Date(ms + DESFASE_MS).toISOString().slice(0, 10);
function momento(dia, hora) {
  const [y, m, d] = dia.split('-').map(Number);
  const [hh, mm] = String(hora).split(':').map(Number);
  return Date.UTC(y, m - 1, d, hh || 0, mm || 0) - DESFASE_MS;
}

// Las mismas reglas que avisa la tarjeta (problemasPublicacion en index.html). Se revisan de
// nuevo acá porque el posteo pudo cambiar después, y es mejor un error claro que uno de Meta.
function problema(item, esStory) {
  const media = Array.isArray(item.media) ? item.media : [];
  const videos = media.filter(m => m.tipo === 'video').length;
  if (esStory) return media.length === 1 ? '' : 'Una story lleva exactamente un archivo.';
  const kind = ['carrusel', 'imagen'].includes(item.kind) ? item.kind : 'reel';
  if (kind === 'reel' && (media.length !== 1 || videos !== 1)) return 'Un reel lleva exactamente un video.';
  if (kind === 'imagen' && (media.length !== 1 || videos !== 0)) return 'Un post lleva exactamente una imagen.';
  if (kind === 'carrusel' && (media.length < 2 || media.length > 10)) return 'Un carrusel lleva entre 2 y 10 archivos.';
  if ((item.colaboradores || []).length > 3) return 'Instagram admite hasta 3 colaboradores.';
  return '';
}

// ---------- pasos con Instagram ----------
async function crearContenedor(cuenta, token, params) {
  try {
    const j = await graph(`/${cuenta}/media`, { metodo: 'POST', params, token });
    return j.id;
  } catch (e) {
    // La etiqueta de IA (is_ai_generated, junio 2026) es nueva y Meta no dice si la aceptan
    // todos los formatos. Si la rechaza, el posteo sale igual sin ella: perder la etiqueta es
    // mejor que no publicar.
    if (params.is_ai_generated && (e.codigo === 100 || /is_ai_generated/i.test(e.message || ''))) {
      const sinIa = Object.assign({}, params);
      delete sinIa.is_ai_generated;
      const j = await graph(`/${cuenta}/media`, { metodo: 'POST', params: sinIa, token });
      return j.id;
    }
    throw e;
  }
}
async function estadoContenedor(id, token) {
  const j = await graph(`/${id}`, { params: { fields: 'status_code,status' }, token });
  return { codigo: j.status_code, detalle: j.status || '' };
}

// Arranca la publicación: crea el contenedor (o los hijos, si es carrusel).
// Crea en Instagram lo que falte del registro, guardando cada contenedor apenas existe.
//
// Antes se creaban todos y recién al final se guardaba el registro: si Meta cortaba a la
// mitad (un bloqueo, un timeout), los contenedores ya creados se perdían y el próximo intento
// los volvía a crear desde cero. Con un carrusel de 9 fotos y reintentos cada pocos minutos
// eso acumuló cientos de contenedores, e Instagram frenó la cuenta con "You reached maximum
// number of posts" aunque publicaciones reales hubo dos. Ahora un intento retoma donde
// quedó el anterior.
async function crearPendientes(reg, item, esStory, cuenta, token, guardar) {
  if (reg.contenedor || reg.hijosListos) return;
  const armado = empezar(item, esStory);
  if (armado.unico) {
    reg.contenedor = await crearContenedor(cuenta, token, armado.unico);
    reg.desde = Date.now(); // el reloj de procesamiento corre desde que existe el contenedor
    await guardar();
    return;
  }
  reg.hijos = Array.isArray(reg.hijos) ? reg.hijos : [];
  reg.caption = armado.caption;
  reg.colaboradores = armado.colaboradores;
  reg.ia = !!armado.ia;
  for (let i = reg.hijos.length; i < armado.hijos.length; i++) {
    reg.hijos.push(await crearContenedor(cuenta, token, armado.hijos[i]));
    await guardar();
  }
  reg.hijosListos = true;
  reg.desde = Date.now();
  await guardar();
}

// Qué hay que crear para este posteo: un contenedor único, o los hijos de un carrusel.
// No llama a Instagram; eso lo hace crearPendientes.
function empezar(item, esStory) {
  const media = item.media;
  const caption = esStory ? undefined : (item.text || '');
  // Colaboradores: van en el contenedor que se publica (en un carrusel, el padre, no cada
  // imagen). Instagram los recibe como lista JSON de nombres de usuario.
  const colab = (Array.isArray(item.colaboradores) ? item.colaboradores : []).slice(0, 3);
  const conColab = (p) => colab.length ? Object.assign(p, { collaborators: JSON.stringify(colab) }) : p;
  // Etiqueta "Información de IA" de Instagram: va en el contenedor que se publica (en un
  // carrusel, el padre; Meta no la admite en cada imagen). Las stories no la llevan.
  const ia = !!item.ia;
  const conIa = (p) => ia ? Object.assign(p, { is_ai_generated: 'true' }) : p;
  const archivo = (m, extra) => Object.assign(
    m.tipo === 'video' ? { video_url: m.url } : { image_url: m.url }, extra);

  if (esStory) {
    return { unico: archivo(media[0], { media_type: 'STORIES' }) };
  }
  const kind = ['carrusel', 'imagen'].includes(item.kind) ? item.kind : 'reel';
  if (kind === 'imagen') {
    return { unico: conIa(conColab({ image_url: media[0].url, caption })) };
  }
  if (kind === 'reel') {
    const prueba = item.prueba && item.prueba.activo;
    // Un reel de prueba no admite colaboradores: se manda sin ellos.
    const reel = prueba
      ? { media_type: 'REELS', video_url: media[0].url, caption }
      : conColab({ media_type: 'REELS', video_url: media[0].url, caption });
    // Reel de prueba: Instagram lo muestra primero solo a quien no sigue la cuenta.
    // MANUAL = se pasa a seguidores desde la app; SS_PERFORMANCE = pasa solo si le va bien.
    if (prueba) reel.trial_params = JSON.stringify({ graduation_strategy: item.prueba.graduacion === 'MANUAL' ? 'MANUAL' : 'SS_PERFORMANCE' });
    // La portada es la miniatura con la que el reel aparece en el feed; sin ella, Instagram
    // toma el primer cuadro del video.
    if (item.portada && item.portada.url) reel.cover_url = item.portada.url;
    return { unico: conIa(reel) };
  }
  const hijos = media.map(m =>
    archivo(m, m.tipo === 'video' ? { media_type: 'VIDEO', is_carousel_item: 'true' } : { is_carousel_item: 'true' }));
  return { hijos, caption, colaboradores: colab, ia };
}

// Avanza un registro "procesando" todo lo que se pueda en esta vuelta. Devuelve el registro
// actualizado; si no cambió nada, Instagram sigue procesando.
async function avanzar(reg, cuenta, token) {
  if (reg.hijosListos && !reg.contenedor) {
    for (const h of reg.hijos) {
      const e = await estadoContenedor(h, token);
      if (e.codigo === 'ERROR' || e.codigo === 'EXPIRED') throw contenedorMuerto('Instagram rechazó un archivo del carrusel. ' + e.detalle);
      if (e.codigo !== 'FINISHED') return reg;
    }
    const padre = { media_type: 'CAROUSEL', children: reg.hijos.join(','), caption: reg.caption || '' };
    if (reg.colaboradores && reg.colaboradores.length) padre.collaborators = JSON.stringify(reg.colaboradores);
    if (reg.ia) padre.is_ai_generated = 'true';
    reg.contenedor = await crearContenedor(cuenta, token, padre);
  }
  const e = await estadoContenedor(reg.contenedor, token);
  // PUBLISHED: ya salió. Pasa cuando una vuelta anterior publicó y se cortó antes de anotarlo.
  if (e.codigo === 'PUBLISHED') return Object.assign(reg, { listo: true, yaPublicado: true });
  if (e.codigo === 'ERROR' || e.codigo === 'EXPIRED') throw contenedorMuerto('Instagram no pudo procesar el archivo. ' + e.detalle);
  if (e.codigo !== 'FINISHED') return reg;
  return Object.assign(reg, { listo: true });
}

// Un contenedor en ERROR o EXPIRED no se puede publicar nunca: hay que crear otro. Se marca el
// error para que el registro lo olvide; si no, "Reintentar" volvía a preguntarle por el mismo
// contenedor muerto aunque ya se hubiera cambiado el archivo (pasó el 30/11 con un video que
// estaba en Vercel Blob bloqueado y se pasó a otro link).
function contenedorMuerto(mensaje) {
  const e = new Error(mensaje);
  e.contenedorMuerto = true;
  return e;
}

module.exports = async (req, res) => {
  const clave = process.env.CRON_SECRET;
  const auth = String(req.headers.authorization || '');
  if (!clave || auth !== 'Bearer ' + clave) return res.status(401).json({ error: 'Sin autorización.' });
  if (!APP_SECRET) return res.status(501).json({ error: 'Falta configurar INSTAGRAM_APP_SECRET en Vercel.' });

  const arranque = Date.now();
  const informe = [];
  const anotar = (marca, id, que) => informe.push(`${marca || '(propio)'} ${id}: ${que}`);

  let registroMarcas;
  try { registroMarcas = await leerRegistro(); }
  catch (e) { return res.status(502).json({ error: e.message }); }
  // '' es el calendario propio del administrador, el que no lleva prefijo.
  const marcas = [''].concat((registroMarcas.marcas || []).map(m => m.slug));
  const ahora = Date.now();
  const dias = [diaLocal(ahora - 24 * 3600 * 1000), diaLocal(ahora)];
  const admin = { rol: 'admin' };

  for (const marca of marcas) {
    if (Date.now() - arranque > PRESUPUESTO_MS) { informe.push('se cortó por tiempo; sigue en la próxima vuelta'); break; }
    let conexion;
    try { conexion = await leerJson(claveConexion(marca), null); } catch (e) { anotar(marca, '-', e.message); continue; }
    if (!conexion || !conexion.token) continue;

    // Renovación del token. Instagram solo deja renovar uno que tenga más de 24 h.
    if (conexion.vence - ahora < RENOVAR_ANTES_MS && ahora - (conexion.renovado || 0) > 24 * 3600 * 1000) {
      try {
        const r = await graph('https://graph.instagram.com/refresh_access_token', {
          params: { grant_type: 'ig_refresh_token' }, token: conexion.token
        });
        conexion.token = r.access_token;
        conexion.vence = Date.now() + (Number(r.expires_in) || 60 * 24 * 3600) * 1000;
        conexion.renovado = Date.now();
        await guardarJson(claveConexion(marca), conexion);
        anotar(marca, '-', 'token renovado');
      } catch (e) { anotar(marca, '-', 'no se pudo renovar el token: ' + e.message); }
    }

    if (conexion.pausaHasta && conexion.pausaHasta > Date.now()) {
      anotar(marca, '-', 'en pausa por bloqueo de Meta hasta ' + new Date(conexion.pausaHasta).toISOString());
      continue;
    }

    const pref = prefijoDatos(marca);
    let datos;
    try { datos = await leerClaves(admin, dias.map(d => pref + d)); } catch (e) { anotar(marca, '-', e.message); continue; }

    // Posteos candidatos de los dos días.
    const candidatos = [];
    for (const dia of dias) {
      let entrada;
      try { entrada = JSON.parse(datos[pref + dia] || '{}'); } catch (e) { continue; }
      for (const [lista, esStory] of [['feed', false], ['stories', true]]) {
        for (const item of (Array.isArray(entrada[lista]) ? entrada[lista] : [])) {
          if (!item || !item.programar || !item.time || !item.id) continue;
          const cuando = momento(dia, item.time);
          if (cuando > ahora) continue;
          candidatos.push({ id: `${dia}|${item.id}`, item, esStory, cuando });
        }
      }
    }
    const registro = await leerJson(claveRegistro(marca), {});
    const guardar = () => guardarJson(claveRegistro(marca), registro);

    // Lo guardado después de publicar que ya cumplió su plazo se borra ahora: los archivos del
    // posteo a los 3 días, la portada a la semana.
    let limpias = 0, archivosLimpios = 0;
    for (const [id, reg] of Object.entries(registro)) {
      if (!reg) continue;
      const desde = Date.parse(reg.at || '') || 0;
      if (reg.archivosGuardados && reg.archivosGuardados.length && Date.now() - desde >= GUARDAR_ARCHIVOS_MS) {
        const borrados = await borrarArchivos(reg.archivosGuardados);
        if (borrados.error) anotar(marca, id, 'no se pudieron borrar los archivos guardados: ' + borrados.error);
        else { delete reg.archivosGuardados; archivosLimpios++; }
      }
      if (reg.portadaGuardada && reg.portadaGuardada.length && Date.now() - desde >= GUARDAR_PORTADA_MS) {
        const borradas = await borrarArchivos(reg.portadaGuardada);
        if (borradas.error) anotar(marca, id, 'no se pudo borrar la portada guardada: ' + borradas.error);
        else { delete reg.portadaGuardada; limpias++; }
      }
    }
    if (limpias || archivosLimpios) {
      await guardar().catch(() => {});
      if (archivosLimpios) anotar(marca, '-', archivosLimpios + ' posteo(s) con archivos borrados tras 3 días');
      if (limpias) anotar(marca, '-', limpias + ' portada(s) borrada(s) tras una semana');
    }

    if (!candidatos.length) continue;

    for (const c of candidatos) {
      if (Date.now() - arranque > PRESUPUESTO_MS) break;
      let previo = registro[c.id];
      if (previo && ['publicado', 'error'].includes(previo.estado)) continue;
      // Un bloqueo de Meta sin nada creado en Instagram: se arranca de cero, como si no
      // se hubiera intentado. Si vence la ventana, el error dice que fue por el bloqueo.
      const veniaBloqueado = !!(previo && (previo.estado === 'bloqueado' || previo.bloqueado));
      if (previo && previo.estado === 'bloqueado') previo = null;

      // Quedó cortado justo al publicar. Antes se marcaba error para no duplicar; ahora se le
      // pregunta a Instagram por el contenedor (avanzar): si dice PUBLISHED se anota como
      // publicado, y si dice FINISHED es que no salió y se publica. Nunca se crea otro.
      if (previo && previo.estado === 'publicando') {
        if (!previo.contenedor) {
          registro[c.id] = Object.assign(previo, { estado: 'error', error: 'Se cortó mientras se publicaba. Revisá en Instagram si salió.' });
          await guardar(); anotar(marca, c.id, 'cortado al publicar, sin contenedor'); continue;
        }
        previo.estado = 'procesando';
      }

      try {
        let reg = previo;
        if (!reg) {
          if (ahora - c.cuando > VENTANA_MS) {
            registro[c.id] = { estado: 'error', at: new Date().toISOString(), error: veniaBloqueado
              ? 'Meta bloqueó el acceso de la app ("API access blocked") durante más de 6 horas. Confirmá la cuenta de desarrollador en developers.facebook.com, cambiale el horario y tocá Reintentar.'
              : 'Pasaron más de 6 horas de la hora programada sin poder publicarse.' };
            await guardar(); anotar(marca, c.id, 'vencido'); continue;
          }
          const mal = problema(c.item, c.esStory);
          if (mal) {
            registro[c.id] = { estado: 'error', error: mal, at: new Date().toISOString() };
            await guardar(); anotar(marca, c.id, mal); continue;
          }
          reg = { estado: 'procesando', desde: Date.now(), at: new Date().toISOString() };
          registro[c.id] = reg;
          await guardar();
        }

        // Lo que quedó a medio crear en un intento anterior se retoma, pero no fuera de
        // la ventana: un carrusel de las 21 no sale a la madrugada.
        if (!reg.contenedor && !reg.hijosListos && ahora - c.cuando > VENTANA_MS) {
          registro[c.id] = Object.assign(reg, { estado: 'error', at: new Date().toISOString(),
            error: 'Pasaron más de 6 horas de la hora programada sin poder terminar de prepararlo en Instagram. Cambiale el horario y tocá Reintentar.' });
          await guardar(); anotar(marca, c.id, 'vencido a medio crear'); continue;
        }
        await crearPendientes(reg, c.item, c.esStory, conexion.cuentaId, conexion.token, guardar);

        if (Date.now() - reg.desde > MAX_PROCESO_MS) throw new Error('Instagram tardó más de una hora en procesar el archivo.');
        await avanzar(reg, conexion.cuentaId, conexion.token);
        if (!reg.listo) { await guardar(); anotar(marca, c.id, 'procesando'); continue; }

        let mediaId = '', permalink = '';
        if (reg.yaPublicado) {
          // Salió en una vuelta anterior que se cortó antes de anotarlo: se busca entre lo
          // último publicado de la cuenta para tener el link.
          try {
            const recientes = await graph(`/${conexion.cuentaId}/media`, { params: { fields: 'id,permalink,timestamp', limit: '5' }, token: conexion.token });
            const desde = Date.parse(reg.at || 0) - 60000;
            const suyo = (recientes.data || []).find(m => Date.parse(m.timestamp) >= desde);
            if (suyo) { mediaId = suyo.id; permalink = suyo.permalink || ''; }
          } catch (e) { /* sin link: igual queda como publicado */ }
        } else {
          // Publicar puede tardar varios segundos (un carrusel, sobre todo). Si no queda tiempo
          // en esta vuelta, se deja para la próxima en vez de arriesgarse a cortar a la mitad.
          if (Date.now() - arranque > TIEMPO_PARA_PUBLICAR_MS) {
            await guardar(); anotar(marca, c.id, 'listo; se publica en la próxima vuelta'); continue;
          }
          // Se marca ANTES de publicar: si la función se corta en el medio, la próxima vuelta
          // lo ve y le pregunta a Instagram si salió.
          reg.estado = 'publicando';
          await guardar();
          const publicado = await graph(`/${conexion.cuentaId}/media_publish`, {
            metodo: 'POST', params: { creation_id: reg.contenedor }, token: conexion.token
          });
          mediaId = publicado.id;
          try { permalink = (await graph(`/${publicado.id}`, { params: { fields: 'permalink' }, token: conexion.token })).permalink || ''; }
          catch (e) { /* las stories no siempre lo traen; el posteo salió igual */ }
        }
        // Solo el link y la ruta: es lo que hace falta para borrarlos, y la miniatura que lleva
        // cada archivo engordaría el registro de todas las publicaciones.
        const paraBorrar = (x) => ({ url: x.url, ruta: x.ruta });
        const portadaGuardada = [].concat(c.item.portada || []).filter(p => p && p.url).map(paraBorrar);
        // Los agregados por link (externo) no son nuestros: no se borran nunca.
        const archivosGuardados = [].concat(c.item.media || []).filter(x => x && x.url && !x.externo).map(paraBorrar);
        registro[c.id] = { estado: 'publicado', mediaId, permalink, at: new Date().toISOString() };
        // Instagram ya tiene su copia, pero los archivos no se borran enseguida: quedan 3 días
        // (GUARDAR_ARCHIVOS_MS) por si hay que revisar algo, y la portada una semana
        // (GUARDAR_PORTADA_MS). Los borra este mismo proceso cuando se cumple el plazo.
        if (archivosGuardados.length) registro[c.id].archivosGuardados = archivosGuardados;
        if (portadaGuardada.length) registro[c.id].portadaGuardada = portadaGuardada;
        await guardar();
        anotar(marca, c.id, 'publicado');
      } catch (e) {
        if (esLimiteDeInstagram(e)) {
          const reg = registro[c.id];
          if (reg) { reg.estado = 'procesando'; reg.error = AVISO_LIMITE; }
          await guardar().catch(() => {});
          conexion.pausaHasta = Date.now() + PAUSA_LIMITE_MS;
          await guardarJson(claveConexion(marca), conexion).catch(() => {});
          anotar(marca, c.id, 'límite de Instagram; la marca queda en pausa 2 horas');
          break;
        }
        if (esBloqueoDeMeta(e)) {
          const reg = registro[c.id];
          if (!reg) {
            // No se llegó a crear nada en Instagram: queda a la espera y se vuelve a empezar.
            registro[c.id] = { estado: 'bloqueado', error: AVISO_BLOQUEO, at: new Date().toISOString() };
          } else {
            // Ya había contenedores creados. Si el corte fue justo al publicar, la respuesta de
            // Meta fue un error, así que no salió: se vuelve a "procesando" para reintentar.
            reg.estado = 'procesando';
            reg.bloqueado = new Date().toISOString();
            reg.error = AVISO_BLOQUEO;
          }
          await guardar().catch(() => {});
          // Pausa para toda la marca: no se prueba con el resto de sus posteos.
          conexion.pausaHasta = Date.now() + PAUSA_BLOQUEO_MS;
          await guardarJson(claveConexion(marca), conexion).catch(() => {});
          anotar(marca, c.id, 'bloqueado por Meta; la marca queda en pausa 30 minutos');
          break;
        }
        const msg = e.codigo === 190
          ? 'La conexión con Instagram venció o se revocó. Volvé a conectar la cuenta.'
          : e.message;
        registro[c.id] = Object.assign(registro[c.id] || {}, { estado: 'error', error: msg, at: new Date().toISOString() });
        if (e.contenedorMuerto) {
          delete registro[c.id].contenedor;
          delete registro[c.id].hijos;
          delete registro[c.id].hijosListos;
        }
        await guardar().catch(() => {});
        anotar(marca, c.id, 'error: ' + msg);
      }
    }
  }

  // Lo que se publicó o falló va a la historia de cada marca, y los errores por mail. Va al
  // final y aparte: un mail que no sale no puede frenar ni atrasar una publicación.
  try { (await revisarAvisos(registroMarcas)).forEach(l => informe.push(l)); }
  catch (e) { informe.push('avisos: ' + e.message); }

  // Métricas propias de Instagram, YouTube y TikTok (lib/metricas.js): una toma liviana, como
  // mucho cada 10 minutos y solo con el tiempo que sobre. Va última y con tope propio: no puede
  // atrasar ninguna publicación, y la vuelta tiene que terminar antes de los 30 s del reloj (cron-job.org).
  if (Date.now() - arranque < 15000) {
    try { (await tomarMetricas(registroMarcas, { hasta: arranque + 21000 })).forEach(l => informe.push(l)); }
    catch (e) { informe.push('métricas: ' + e.message); }
  }

  return res.status(200).json({ ok: true, ms: Date.now() - arranque, informe });
};
