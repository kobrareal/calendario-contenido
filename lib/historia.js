// Historia: quién agregó, cambió, movió o borró cada posteo, y qué publicó (o no) el
// publicador. Existe porque un día entero se guarda de una vez y, cuando algo desaparecía,
// no había forma de saber desde dónde ni cuándo (pasó el 12/12 con una pestaña vieja).
//
// Se anota del lado del servidor, comparando la versión anterior del día con la nueva: así
// queda registrado venga el guardado de donde venga (otra pestaña, el celular, la
// extensión), y nadie tiene que acordarse de avisar qué tocó.
//
// Una fila por día en que pasaron cosas: '<marca>:historia:AAAA-MM-DD' (sin prefijo en el
// calendario propio del administrador). El navegador las lee como cualquier dato de su marca,
// pero no las puede escribir (ver api/datos.js).

const { KV, cabeceras } = require('./acceso');

const DESFASE_MS = -3 * 3600 * 1000; // Argentina, UTC-3 todo el año
const diaLocal = (ms) => new Date(ms + DESFASE_MS).toISOString().slice(0, 10);
const MAX_POR_DIA = 400;
// Mientras alguien escribe, cada pausa guarda: sin juntar, un título tipeado serían diez
// renglones. Los cambios seguidos de la misma persona al mismo posteo van en uno solo.
const JUNTAR_MS = 5 * 60 * 1000;
const JUNTAR_ALTA_MS = 10 * 60 * 1000;
const MOVER_MS = 2 * 60 * 1000;

// Qué cambios se anotan y cómo se llaman. Lo que no está acá (orden, campos internos, el
// espejo viejo 'angle') no se anota: mover una tarjeta dentro del día no es noticia.
const CAMPOS = {
  title: 'título', time: 'hora', status: 'estado', approval: 'aprobación', kind: 'formato',
  programar: 'publicar automáticamente', hideFromPreview: 'mostrar en el feed',
  text: 'copy', script: 'guion', context: 'contexto', clientNote: 'nota',
  media: 'archivos', portada: 'portada', angles: 'ángulos', colaboradores: 'colaboradores', prueba: 'prueba'
};
// De estos se guarda el antes y el después; del resto, solo que cambió.
const CON_VALOR = new Set(['title', 'time', 'status', 'approval', 'kind', 'programar', 'hideFromPreview', 'media', 'portada']);

const claveDiaRe = /^(?:([a-z0-9-]+):)?(\d{4}-\d{2}-\d{2})$/;
// Devuelve { prefijo, dia } si la clave es un día del calendario; null si es otra cosa.
function esClaveDia(clave) {
  const m = claveDiaRe.exec(String(clave || ''));
  return m ? { prefijo: m[1] ? m[1] + ':' : '', dia: m[2] } : null;
}
const esClaveHistoria = (clave) => /(^|:)historia:\d{4}-\d{2}-\d{2}$/.test(String(clave || ''));
const claveHistoria = (prefijo, dia) => prefijo + 'historia:' + dia;

function leerDia(texto) {
  try {
    const d = texto ? JSON.parse(texto) : {};
    return { feed: Array.isArray(d.feed) ? d.feed : [], stories: Array.isArray(d.stories) ? d.stories : [] };
  } catch (e) { return null; }
}
const igual = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
// El calendario completa con valores por defecto lo que a un posteo le falta (aprobación "sin
// revisar", guion vacío, sin colaboradores). Eso no es un cambio de nadie: vacío y sin dato
// valen lo mismo.
function normal(campo, v) {
  if (campo === 'approval' && v === 'sin-revisar') return null;
  if (campo === 'status' && (v == null || v === '')) return 'pendiente';
  if (v == null || v === '' || v === false || (Array.isArray(v) && !v.length)) return null;
  if (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length) return null;
  return v;
}
function valorCorto(campo, v) {
  if (campo === 'media') return Array.isArray(v) ? v.length : 0;
  if (campo === 'portada') return !!(v && v.url);
  if (campo === 'programar' || campo === 'hideFromPreview') return !!v;
  return v == null ? '' : String(v).slice(0, 80);
}
function resumen(it, lista) {
  return {
    id: it.id, lista,
    kind: lista === 'stories' ? 'story' : (it.kind || 'reel'),
    titulo: String(it.title || it.text || '').replace(/\s+/g, ' ').trim().slice(0, 90),
    hora: it.time || ''
  };
}

// Compara dos versiones de un día y devuelve los renglones para la historia.
function diferencias(viejoTexto, nuevoTexto) {
  const viejo = leerDia(viejoTexto), nuevo = leerDia(nuevoTexto);
  if (!viejo || !nuevo) return [];
  const out = [];
  ['feed', 'stories'].forEach(lista => {
    const antes = new Map(viejo[lista].filter(x => x && x.id).map(x => [x.id, x]));
    const ahora = new Map(nuevo[lista].filter(x => x && x.id).map(x => [x.id, x]));
    ahora.forEach((it, id) => {
      const b = antes.get(id);
      if (!b) { out.push(Object.assign({ acc: 'agrego' }, resumen(it, lista))); return; }
      const cambios = [];
      Object.keys(CAMPOS).forEach(campo => {
        if (igual(normal(campo, b[campo]), normal(campo, it[campo]))) return;
        const c = { campo };
        if (CON_VALOR.has(campo)) { c.de = valorCorto(campo, b[campo]); c.a = valorCorto(campo, it[campo]); if (igual(c.de, c.a)) return; }
        cambios.push(c);
      });
      if (!cambios.length) return;
      // Pasar a "Publicado" al llegar la hora lo hace el calendario solo: no es un movimiento
      // de nadie, y lo que importa (si salió en Instagram) lo anota el publicador.
      if (cambios.length === 1 && cambios[0].campo === 'status' && cambios[0].de === 'programado' && cambios[0].a === 'publicado') return;
      out.push(Object.assign({ acc: 'cambio' }, resumen(it, lista), { cambios }));
    });
    antes.forEach((it, id) => {
      if (!ahora.has(id)) out.push(Object.assign({ acc: 'borro' }, resumen(it, lista)));
    });
  });
  return out;
}

// "Chrome · Windows": alcanza para distinguir la compu de cada uno sin guardar nada más.
function dispositivo(ua) {
  ua = String(ua || '');
  if (!ua) return '';
  const nav = /Edg\//.test(ua) ? 'Edge' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /OPR\//.test(ua) ? 'Opera'
    : /Firefox\//.test(ua) ? 'Firefox' : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  const so = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Windows/.test(ua) ? 'Windows' : /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
  return [nav, so].filter(Boolean).join(' · ');
}
function quienDe(sesion, autor, ua) {
  const q = { sesion: sesion && sesion.nombre ? String(sesion.nombre).slice(0, 40) : '' };
  const a = String(autor || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (a) q.autor = a;
  const d = dispositivo(ua);
  if (d) q.disp = d;
  return q;
}
const mismaPersona = (a, b) => a && b && (a.autor || '') === (b.autor || '') && (a.disp || '') === (b.disp || '') && (a.sistema || '') === (b.sistema || '');

// Suma un renglón a la lista del día, juntándolo con uno reciente si corresponde.
function sumar(lista, e) {
  const t = Date.parse(e.t);
  const reciente = (x, ms) => x.id === e.id && mismaPersona(x.quien, e.quien) && t - Date.parse(x.t) <= ms;
  for (let i = lista.length - 1; i >= 0 && i >= lista.length - 40; i--) {
    const x = lista[i];
    if (e.acc === 'cambio' && x.acc === 'cambio' && x.dia === e.dia && reciente(x, JUNTAR_MS)) {
      e.cambios.forEach(c => {
        const prev = x.cambios.find(p => p.campo === c.campo);
        if (prev) { if ('a' in c) prev.a = c.a; } else x.cambios.push(c);
      });
      x.cambios = x.cambios.filter(c => !('de' in c) || !igual(c.de, c.a));
      Object.assign(x, { titulo: e.titulo, hora: e.hora, kind: e.kind, t: e.t });
      if (!x.cambios.length) lista.splice(i, 1);
      return;
    }
    if (e.acc === 'cambio' && x.acc === 'agrego' && x.dia === e.dia && reciente(x, JUNTAR_ALTA_MS)) {
      Object.assign(x, { titulo: e.titulo, hora: e.hora, kind: e.kind });
      return;
    }
    // Mover a otro día son dos guardados: se agrega en uno y se borra del otro.
    if ((e.acc === 'borro' && x.acc === 'agrego') || (e.acc === 'agrego' && x.acc === 'borro')) {
      if (x.dia !== e.dia && reciente(x, MOVER_MS)) {
        const desde = e.acc === 'borro' ? e.dia : x.dia, hasta = e.acc === 'borro' ? x.dia : e.dia;
        const base = e.acc === 'agrego' ? e : x;
        lista.splice(i, 1, Object.assign({}, base, { acc: 'movio', dia: hasta, desde, t: e.t, quien: e.quien }));
        return;
      }
    }
  }
  lista.push(e);
}

async function leerFila(clave) {
  const r = await fetch(`${KV()}?key=eq.${encodeURIComponent(clave)}&select=value,updated_at`, { headers: cabeceras(), cache: 'no-store' });
  if (!r.ok) throw new Error('http ' + r.status);
  const filas = await r.json();
  return filas.length ? filas[0] : null;
}

// Escribe los renglones en la fila de hoy. Dos guardados a la vez no se pisan: la escritura
// va condicionada a la versión leída y, si alguien escribió en el medio, se vuelve a leer.
async function anotar(prefijo, entradas) {
  if (!entradas || !entradas.length) return;
  const clave = claveHistoria(prefijo, diaLocal(Date.now()));
  for (let intento = 0; intento < 4; intento++) {
    const fila = await leerFila(clave);
    let lista = [];
    try { lista = fila && fila.value ? JSON.parse(fila.value) : []; } catch (e) { lista = []; }
    if (!Array.isArray(lista)) lista = [];
    entradas.forEach(e => sumar(lista, JSON.parse(JSON.stringify(e))));
    if (lista.length > MAX_POR_DIA) lista = lista.slice(lista.length - MAX_POR_DIA);
    const nuevo = { value: JSON.stringify(lista), updated_at: new Date().toISOString() };
    let r;
    if (fila) {
      const filtro = fila.updated_at == null ? 'is.null' : 'eq.' + encodeURIComponent(fila.updated_at);
      r = await fetch(`${KV()}?key=eq.${encodeURIComponent(clave)}&updated_at=${filtro}&select=key`, {
        method: 'PATCH', headers: cabeceras({ Prefer: 'return=representation' }), body: JSON.stringify(nuevo), cache: 'no-store'
      });
    } else {
      r = await fetch(`${KV()}?select=key`, {
        method: 'POST', headers: cabeceras({ Prefer: 'resolution=ignore-duplicates,return=representation' }),
        body: JSON.stringify(Object.assign({ key: clave }, nuevo)), cache: 'no-store'
      });
    }
    if (!r.ok) throw new Error('http ' + r.status);
    const escritas = await r.json().catch(() => null);
    if (Array.isArray(escritas) && escritas.length) return;
  }
  throw new Error('la historia cambió varias veces seguidas');
}

// Para api/datos.js: anota lo que cambió entre dos versiones de un día.
async function anotarGuardado(claveDia, viejoTexto, nuevoTexto, quien) {
  const d = esClaveDia(claveDia);
  if (!d || viejoTexto === nuevoTexto) return;
  const t = new Date().toISOString();
  const entradas = diferencias(viejoTexto, nuevoTexto).map(e => Object.assign(e, { t, dia: d.dia, quien }));
  await anotar(d.prefijo, entradas);
}

module.exports = { esClaveDia, esClaveHistoria, claveHistoria, diferencias, dispositivo, quienDe, anotar, anotarGuardado, diaLocal };
