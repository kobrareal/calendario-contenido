// Avisos de publicación: al final de cada vuelta del publicador (api/publicar.js) se mira el
// registro de cada marca. Lo que se publicó o falló desde la última vuelta va a la historia,
// y los errores se mandan por mail a quien la marca haya elegido.
//
// Por qué después y no en el medio del publicador: así un mail que no sale (servicio caído,
// clave vencida) nunca puede frenar ni atrasar una publicación.
//
// Los mails salen por Resend (resend.com). La clave se pega desde el Kobrakool (queda guardada
// del lado del servidor y nunca vuelve al navegador) o va en la variable RESEND_API_KEY de
// Vercel. Sin dominio propio verificado en Resend, solo se puede mandar a la dirección con la
// que se abrió la cuenta de Resend.
//
// Estado por marca en '__avisos__:<marca>' (privado, solo el servidor):
//   { mails: [...], clave?, remitente?, vistos: { 'id|estado|at': ms }, ultimoEnvio? }

const { KV, cabeceras } = require('./acceso');
const { anotar, diaLocal } = require('./historia');

const claveAvisos = (marca) => '__avisos__:' + (marca || '_');
const claveRegistro = (marca) => '__publicaciones__:' + (marca || '_');
const prefijoDatos = (marca) => (marca ? marca + ':' : '');
// Lo que pasó hace más que esto se da por visto sin avisar: el primer día que corre esto no
// tiene que llegar un mail por cada error viejo del registro.
const RECIENTE_MS = 3 * 3600 * 1000;
const OLVIDAR_MS = 4 * 24 * 3600 * 1000;
const SITIO = process.env.SITIO_URL || 'https://calendario-contenido-kappa.vercel.app';
const mailValido = (m) => /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(m);

async function leerVarias(claves) {
  if (!claves.length) return {};
  const lista = claves.map(k => '"' + String(k).replace(/"/g, '\\"') + '"').join(',');
  const r = await fetch(`${KV()}?key=in.(${lista})&select=key,value`, { headers: cabeceras(), cache: 'no-store' });
  if (!r.ok) throw new Error('http ' + r.status);
  const out = {};
  (await r.json()).forEach(f => { try { out[f.key] = JSON.parse(f.value); } catch (e) { out[f.key] = null; } });
  return out;
}
async function guardar(clave, valor) {
  const r = await fetch(KV(), {
    method: 'POST', headers: cabeceras({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
    body: JSON.stringify({ key: clave, value: JSON.stringify(valor), updated_at: new Date().toISOString() })
  });
  if (!r.ok) throw new Error('http ' + r.status);
}
async function leerAvisos(marca) {
  const v = (await leerVarias([claveAvisos(marca)]))[claveAvisos(marca)];
  return Object.assign({ mails: [], vistos: {} }, v || {});
}

// ---------- mail ----------
function servicioDe(estado) {
  const clave = (estado && estado.clave) || process.env.RESEND_API_KEY || '';
  const remitente = (estado && estado.remitente) || process.env.AVISOS_REMITENTE || 'Kobrakool <onboarding@resend.dev>';
  return clave ? { clave, remitente } : null;
}
async function mandarMail(estado, { asunto, html, texto }) {
  const servicio = servicioDe(estado);
  if (!servicio) throw new Error('Falta conectar el servicio de mails (la clave de Resend).');
  const mails = (estado.mails || []).filter(mailValido);
  if (!mails.length) throw new Error('No hay ningún mail cargado para avisar.');
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + servicio.clave, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: servicio.remitente, to: mails, subject: asunto, html, text: texto }),
    signal: AbortSignal.timeout(10000)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    let msg = (j && (j.message || j.error)) || ('Resend respondió ' + r.status);
    if (/only send testing emails/i.test(msg)) msg = 'Resend solo deja mandar a la dirección con la que abriste la cuenta hasta que verifiques un dominio. ' + msg;
    throw new Error(msg);
  }
  return j.id || true;
}
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const FORMATO = { reel: 'Reel', carrusel: 'Carrusel', imagen: 'Post', story: 'Story' };
function fechaLinda(dia, hora) {
  const [y, m, d] = String(dia || '').split('-').map(Number);
  if (!y) return hora || '';
  const nombre = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'][new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${nombre} ${d}/${m}${hora ? ' a las ' + hora : ''}`;
}
function armarMailDeErrores(nombreMarca, errores) {
  const uno = errores.length === 1;
  const asunto = uno
    ? `⚠️ No se pudo publicar «${errores[0].titulo || 'un posteo'}» (${nombreMarca})`
    : `⚠️ ${errores.length} posteos no se pudieron publicar (${nombreMarca})`;
  const filas = errores.map(e => `
      <tr><td style="padding:14px 16px;border-top:1px solid #eee;">
        <div style="font-weight:600;font-size:15px;color:#111;">${esc(e.titulo || '(sin título)')}</div>
        <div style="font-size:13px;color:#666;margin-top:2px;">${esc([FORMATO[e.kind] || 'Posteo', fechaLinda(e.dia, e.hora)].filter(Boolean).join(' · '))}</div>
        <div style="font-size:14px;color:#b42318;margin-top:8px;">${esc(e.error || 'Error sin detalle')}</div>
      </td></tr>`).join('');
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;">
    <p style="font-size:15px;color:#111;">${uno ? 'Este posteo' : 'Estos posteos'} de <strong>${esc(nombreMarca)}</strong> no ${uno ? 'salió' : 'salieron'} en Instagram:</p>
    <table style="width:100%;border-collapse:collapse;border:1px solid #eee;border-radius:8px;">${filas}</table>
    <p style="font-size:14px;color:#333;margin-top:18px;">Entrá al Kobrakool, abrí el día y tocá <strong>Reintentar</strong> en la tarjeta (o subilo a mano).</p>
    <p><a href="${esc(SITIO)}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;padding:10px 16px;border-radius:8px;font-size:14px;">Abrir el Kobrakool</a></p>
    <p style="font-size:12px;color:#999;margin-top:24px;">Este aviso se configura en el Kobrakool, en Historia → Avisos por mail.</p>
  </div>`;
  const texto = (uno ? `Este posteo de ${nombreMarca} no se pudo publicar en Instagram:` : `Estos posteos de ${nombreMarca} no se pudieron publicar en Instagram:`) + '\n\n' +
    errores.map(e => `• ${e.titulo || '(sin título)'} — ${[FORMATO[e.kind] || 'Posteo', fechaLinda(e.dia, e.hora)].filter(Boolean).join(', ')}\n  ${e.error || 'Error sin detalle'}`).join('\n\n') +
    `\n\nEntrá al Kobrakool y tocá Reintentar en la tarjeta: ${SITIO}`;
  return { asunto, html, texto };
}

// Busca el posteo de un id del registro en los días de ayer, hoy y mañana.
function buscarItem(dias, id) {
  for (const [dia, datos] of dias) {
    if (!datos) continue;
    for (const lista of ['feed', 'stories']) {
      const it = (datos[lista] || []).find(x => x && x.id === id);
      if (it) return { it, lista, dia };
    }
  }
  return null;
}

// Una vuelta: devuelve líneas para el informe del publicador.
async function revisarAvisos(registroMarcas) {
  const informe = [];
  const nombres = { '': 'Calendario propio' };
  (registroMarcas && registroMarcas.marcas || []).forEach(m => { nombres[m.slug] = m.nombre || m.slug; });
  const marcas = Object.keys(nombres);
  const ahora = Date.now();
  const fechas = [diaLocal(ahora - 864e5), diaLocal(ahora), diaLocal(ahora + 864e5)];

  const todo = await leerVarias(marcas.flatMap(m => [claveRegistro(m), claveAvisos(m)]));
  for (const marca of marcas) {
    const registro = todo[claveRegistro(marca)];
    if (!registro || typeof registro !== 'object') continue;
    const estado = Object.assign({ mails: [], vistos: {} }, todo[claveAvisos(marca)] || {});
    const nuevos = [];
    let cambiado = false;
    Object.entries(registro).forEach(([id, reg]) => {
      if (!reg || !['publicado', 'error'].includes(reg.estado) || !reg.at) return;
      const k = id + '|' + reg.estado + '|' + reg.at;
      if (estado.vistos[k]) return;
      estado.vistos[k] = ahora; cambiado = true;
      if (ahora - Date.parse(reg.at) > RECIENTE_MS) return; // viejo: se da por visto en silencio
      nuevos.push({ id, reg });
    });
    Object.keys(estado.vistos).forEach(k => { if (ahora - estado.vistos[k] > OLVIDAR_MS) { delete estado.vistos[k]; cambiado = true; } });

    if (nuevos.length) {
      let dias = [];
      try {
        const leidos = await leerVarias(fechas.map(f => prefijoDatos(marca) + f));
        dias = fechas.map(f => [f, leidos[prefijoDatos(marca) + f]]);
      } catch (e) { /* sin los días el aviso sale igual, con menos detalle */ }
      const eventos = nuevos.map(({ id, reg }) => {
        const hallado = buscarItem(dias, id);
        const it = hallado ? hallado.it : {};
        const lista = hallado ? hallado.lista : '';
        return {
          acc: reg.estado === 'publicado' ? 'publicado' : 'error', id, t: reg.at, lista,
          dia: hallado ? hallado.dia : '', hora: it.time || '',
          kind: lista === 'stories' ? 'story' : (it.kind || ''),
          titulo: String(it.title || it.text || '').replace(/\s+/g, ' ').trim().slice(0, 90),
          error: reg.estado === 'error' ? String(reg.error || '').slice(0, 300) : undefined,
          permalink: reg.permalink || undefined,
          quien: { sistema: 'Publicador' }
        };
      });
      try { await anotar(prefijoDatos(marca), eventos); }
      catch (e) { informe.push(`${marca || '(propio)'} historia: ${e.message}`); }

      const errores = eventos.filter(e => e.acc === 'error');
      if (errores.length && (estado.mails || []).length) {
        try {
          await mandarMail(estado, armarMailDeErrores(nombres[marca], errores));
          estado.ultimoEnvio = { ok: true, at: new Date().toISOString(), cuantos: errores.length };
          informe.push(`${marca || '(propio)'} aviso por mail: ${errores.length} error(es)`);
        } catch (e) {
          estado.ultimoEnvio = { ok: false, at: new Date().toISOString(), error: e.message };
          informe.push(`${marca || '(propio)'} aviso por mail falló: ${e.message}`);
        }
        cambiado = true;
      }
    }
    if (cambiado) {
      try { await guardar(claveAvisos(marca), estado); }
      catch (e) { informe.push(`${marca || '(propio)'} avisos: no se pudo guardar el estado (${e.message})`); }
    }
  }
  return informe;
}

// ---------- configuración desde el Kobrakool ----------
function vistaDeConfig(estado) {
  return {
    mails: estado.mails || [],
    servicio: !!servicioDe(estado),
    claveEnVercel: !estado.clave && !!process.env.RESEND_API_KEY,
    ultimoEnvio: estado.ultimoEnvio || null
  };
}
async function verConfig(marca) { return vistaDeConfig(await leerAvisos(marca)); }
async function guardarConfig(marca, { mails, clave, borrarClave }) {
  const estado = await leerAvisos(marca);
  if (mails !== undefined) {
    const lista = (Array.isArray(mails) ? mails : String(mails || '').split(/[\s,;]+/))
      .map(m => String(m).trim().toLowerCase()).filter(Boolean);
    const malos = lista.filter(m => !mailValido(m));
    if (malos.length) throw Object.assign(new Error('Este mail no parece válido: ' + malos[0]), { status: 400 });
    if (lista.length > 5) throw Object.assign(new Error('Como mucho 5 mails.'), { status: 400 });
    estado.mails = [...new Set(lista)];
  }
  if (typeof clave === 'string' && clave.trim()) {
    const c = clave.trim();
    if (!/^re_[A-Za-z0-9_]{10,}$/.test(c)) throw Object.assign(new Error('Esa no parece una clave de Resend (empiezan con "re_").'), { status: 400 });
    estado.clave = c;
    delete estado.ultimoEnvio; // un error de la clave anterior ya no corresponde
  }
  if (borrarClave) delete estado.clave;
  await guardar(claveAvisos(marca), estado);
  return vistaDeConfig(estado);
}
async function probarConfig(marca, nombreMarca) {
  const estado = await leerAvisos(marca);
  const ejemplo = [{ titulo: 'Esto es una prueba', kind: 'carrusel', dia: diaLocal(Date.now()), hora: '12:30', error: 'No pasó nada: así se va a ver el aviso cuando un posteo no se pueda publicar.' }];
  const mail = armarMailDeErrores(nombreMarca || marca || 'Calendario propio', ejemplo);
  mail.asunto = '✅ Prueba de avisos del Kobrakool (' + (nombreMarca || marca || 'Calendario propio') + ')';
  try {
    await mandarMail(estado, mail);
    estado.ultimoEnvio = { ok: true, at: new Date().toISOString(), prueba: true };
  } catch (e) {
    estado.ultimoEnvio = { ok: false, at: new Date().toISOString(), error: e.message, prueba: true };
  }
  await guardar(claveAvisos(marca), estado);
  return vistaDeConfig(estado);
}

module.exports = { revisarAvisos, verConfig, guardarConfig, probarConfig, armarMailDeErrores };
