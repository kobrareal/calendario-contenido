// Videos de más de 50 MB sin perder calidad.
//
// Supabase (plan gratis) no acepta archivos de más de 50 MB. Entre el 15 y el 24/12/2026 esos
// videos se recomprimían en el navegador para que entraran, y se notaba. Ahora el original se
// sube cortado en partes y este módulo lo entrega unido, byte por byte igual al que se eligió:
// Instagram recibe un link común a un .mp4 y ni se entera.
//
// La ruta lleva el peso total ("marca/2026-12/abc123-74740882.mp4") y las partes se llaman
// igual más ".p0", ".p1"… Con eso alcanza para saber cuántas hay y cuánto mide cada una, sin
// guardar nada aparte.

const { Readable } = require('stream');
const { once } = require('events');
const { SUPABASE_URL } = require('./acceso');

const PARTE = 45 * 1024 * 1024;
const RUTA = /^[a-z0-9-]+\/\d{4}-\d{2}\/[a-z0-9]+-(\d{1,10})\.(mp4|mov)$/;
const PUBLICO = () => SUPABASE_URL + '/storage/v1/object/public/medios/';

const esPartida = (ruta) => RUTA.test(ruta);

// [{ ruta, desde, largo }] de cada parte de una ruta partida.
function partesDe(ruta) {
  const m = RUTA.exec(ruta);
  if (!m) return [];
  const total = Number(m[1]);
  const lista = [];
  for (let desde = 0, i = 0; desde < total; desde += PARTE, i++) {
    lista.push({ ruta: `${ruta}.p${i}`, desde, largo: Math.min(PARTE, total - desde) });
  }
  return lista;
}

// "bytes=a-b" sobre un archivo de "total" bytes. null = no pidió un tramo; false = imposible.
function tramo(cabecera, total) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(cabecera || '').trim());
  if (!m || (!m[1] && !m[2])) return null;
  let a, b;
  if (!m[1]) { a = Math.max(0, total - Number(m[2])); b = total - 1; }
  else { a = Number(m[1]); b = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1; }
  return a > b || a >= total ? false : { a, b };
}

async function entregar(req, res, ruta) {
  const partes = partesDe(ruta);
  if (!partes.length || partes.length > 10) return res.status(404).end();
  const total = partes[partes.length - 1].desde + partes[partes.length - 1].largo;

  res.setHeader('Content-Type', ruta.endsWith('.mov') ? 'video/quicktime' : 'video/mp4');
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  // HEAD es el control de que está todo: cada parte tiene que existir y medir lo que debe.
  if (req.method === 'HEAD') {
    const bien = await Promise.all(partes.map(async p => {
      try {
        const r = await fetch(PUBLICO() + p.ruta, { method: 'HEAD', cache: 'no-store' });
        return r.ok && Number(r.headers.get('content-length')) === p.largo;
      } catch (e) { return false; }
    }));
    if (bien.includes(false)) return res.status(404).end();
    res.setHeader('Content-Length', String(total));
    return res.status(200).end();
  }

  const pedido = tramo(req.headers.range, total);
  if (pedido === false) {
    res.setHeader('Content-Range', `bytes */${total}`);
    return res.status(416).end();
  }
  const { a, b } = pedido || { a: 0, b: total - 1 };

  // Si el que mira cierra (el reproductor pide "desde acá hasta el final" y corta), se deja de
  // bajar del almacén: si no, cada vistazo gastaría la transferencia del video entero.
  const corte = new AbortController();
  res.on('close', () => corte.abort());

  try {
    for (const p of partes) {
      const desde = Math.max(a, p.desde), hasta = Math.min(b, p.desde + p.largo - 1);
      if (desde > hasta) continue;
      const r = await fetch(PUBLICO() + p.ruta, {
        headers: { Range: `bytes=${desde - p.desde}-${hasta - p.desde}` }, signal: corte.signal
      });
      const entera = desde === p.desde && hasta === p.desde + p.largo - 1;
      if (r.status !== 206 && !(r.status === 200 && entera)) throw new Error('parte ' + p.ruta + ': http ' + r.status);
      if (!res.headersSent) {
        res.setHeader('Content-Length', String(b - a + 1));
        res.setHeader('Cache-Control', 'public, max-age=86400');
        if (pedido) res.setHeader('Content-Range', `bytes ${a}-${b}/${total}`);
        res.writeHead(pedido ? 206 : 200);
      }
      for await (const trozo of Readable.fromWeb(r.body)) {
        if (!res.write(trozo)) await once(res, 'drain', { signal: corte.signal });
      }
    }
    res.end();
  } catch (e) {
    // Con el video a medio mandar no se puede avisar de otra forma que cortando: así quien baja
    // ve una descarga incompleta y reintenta, en vez de quedarse con un archivo roto.
    if (res.headersSent) return res.destroy();
    return res.status(502).end();
  }
}

module.exports = { PARTE, esPartida, partesDe, entregar };
