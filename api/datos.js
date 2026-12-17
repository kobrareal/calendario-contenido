// Única puerta de entrada a los datos del calendario.
//
// El navegador ya no habla con la base: manda el token de su link y el servidor decide qué
// puede ver y qué puede escribir. Antes la clave de la base venía incrustada en la página y
// el ?cliente= de la URL no protegía nada, porque cualquiera podía pedir los datos de otra
// marca desde la consola.
//
// La verificación de acceso vive en lib/acceso.js, compartida con el resto de los endpoints.
//
// Variables de entorno (Vercel > Settings > Environment Variables):
//   SUPABASE_URL          https://xxxx.supabase.co
//   SUPABASE_SERVICE_KEY  la clave "service_role" de Supabase (secreta)

const {
  SUPABASE_URL, SERVICE_KEY, KV, CLAVE_REGISTRO,
  cabeceras, leerRegistro, invalidarCache, resolverToken, puedeAcceder,
  codigoAlAzar, leerClaves, pinAlAzar
} = require('../lib/acceso');
const historia = require('../lib/historia');
const avisos = require('../lib/avisos');

// Huella del texto guardado: el navegador calcula la misma (sha256 en hexadecimal sobre el
// texto en UTF-8) para decir sobre qué versión de un día estuvo trabajando.
const huella = (texto) => require('crypto').createHash('sha256').update(String(texto), 'utf8').digest('hex');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Usá POST.' });
  }
  if (!SUPABASE_URL || !SERVICE_KEY) {
    return res.status(500).json({ error: 'Faltan SUPABASE_URL o SUPABASE_SERVICE_KEY en Vercel.' });
  }

  const { token, accion, key, keys, value } = req.body || {};

  let sesion;
  try { sesion = await resolverToken(token); }
  catch (e) { return res.status(502).json({ error: 'No se pudo verificar el acceso: ' + e.message }); }
  if (!sesion) {
    // Mismo mensaje para un token inexistente que para uno dado de baja: no se le confirma a
    // nadie que "ese link existe pero no es tuyo".
    return res.status(401).json({ error: 'Link inválido o dado de baja.' });
  }

  try {
    if (accion === 'sesion') {
      return res.status(200).json({ rol: sesion.rol, slug: sesion.slug, nombre: sesion.nombre });
    }

    if (accion === 'get') {
      if (!puedeAcceder(sesion, key)) return res.status(403).json({ error: 'Sin acceso a ese dato.' });
      const r = await fetch(`${KV()}?key=eq.${encodeURIComponent(key)}&select=value`, {
        headers: cabeceras(), cache: 'no-store'
      });
      if (!r.ok) throw new Error('http ' + r.status);
      const filas = await r.json();
      return res.status(200).json({ value: filas.length ? filas[0].value : null });
    }

    if (accion === 'getMany') {
      // Las claves ajenas se descartan en silencio en vez de rechazar todo el pedido: así una
      // semana a caballo entre dos meses no rompe la carga entera.
      return res.status(200).json({ values: await leerClaves(sesion, keys) });
    }

    // Cuándo se guardó por última vez cada clave, sin el contenido. La página la consulta cada
    // minuto para avisar "hay cambios nuevos" cuando otra persona (u otra pestaña) cargó algo:
    // pedir el mes entero cada minuto serían megas por pestaña abierta (las miniaturas van
    // adentro), y esto son unas decenas de bytes por día.
    if (accion === 'versiones') {
      const permitidas = (Array.isArray(keys) ? keys : []).filter(k => puedeAcceder(sesion, k)).slice(0, 100);
      if (!permitidas.length) return res.status(200).json({ versiones: {} });
      const lista = permitidas.map(k => '"' + String(k).replace(/"/g, '\\"') + '"').join(',');
      const r = await fetch(`${KV()}?key=in.(${lista})&select=key,updated_at`, {
        headers: cabeceras(), cache: 'no-store'
      });
      if (!r.ok) throw new Error('http ' + r.status);
      const versiones = {};
      (await r.json()).forEach(f => { versiones[f.key] = f.updated_at || ''; });
      return res.status(200).json({ versiones });
    }

    // Lo justo para el buscador: de cada posteo, sus textos, tipo, hora, ángulos y estado.
    // Sin miniaturas ni archivos: un mes entero con miniaturas pesa megas, y el buscador
    // pide más de un año de una vez para responder mientras se escribe.
    if (accion === 'indice') {
      const permitidas = (Array.isArray(keys) ? keys : []).filter(k => puedeAcceder(sesion, k)).slice(0, 100);
      const valores = await leerClaves(sesion, permitidas);
      const corto = (t, n) => { t = String(t || ''); return t.length > n ? t.slice(0, n) : t; };
      const indice = {};
      permitidas.forEach(k => {
        let dia = null;
        try { dia = valores[k] ? JSON.parse(valores[k]) : null; } catch (e) { dia = null; }
        const filas = [];
        ['feed', 'stories'].forEach(lista => {
          ((dia && Array.isArray(dia[lista])) ? dia[lista] : []).forEach(it => {
            if (!it || typeof it !== 'object') return;
            const angs = Array.isArray(it.angles) && it.angles.length ? it.angles : (it.angle ? [it.angle] : []);
            filas.push({
              lista, id: it.id || null, kind: it.kind || null, time: it.time || '',
              title: corto(it.title, 200), text: corto(it.text, 1500), context: corto(it.context, 400),
              angles: angs.filter(Boolean), status: it.status || '', programar: !!it.programar
            });
          });
        });
        indice[k] = filas;
      });
      return res.status(200).json({ indice });
    }

    if (accion === 'set') {
      if (!puedeAcceder(sesion, key)) return res.status(403).json({ error: 'Sin permiso para guardar ese dato.' });
      if (typeof value !== 'string') return res.status(400).json({ error: 'El valor tiene que ser texto.' });
      // La historia la escribe solo el servidor: si se pudiera guardar desde el navegador, una
      // copia vieja también podría borrarla.
      if (historia.esClaveHistoria(key)) return res.status(403).json({ error: 'La historia no se edita.' });
      const esDia = !!historia.esClaveDia(key);
      const quien = esDia ? historia.quienDe(sesion, req.body.autor, req.headers && req.headers['user-agent']) : null;
      // Anotar en la historia nunca puede hacer fallar un guardado que ya entró.
      const anotarHistoria = async (viejo) => {
        if (!esDia) return;
        try { await historia.anotarGuardado(key, viejo, value, quien); }
        catch (e) { console.warn('historia', key, e.message); }
      };

      // Guardado con versión: el navegador manda la huella (sha256) de la versión del día
      // sobre la que estuvo trabajando, o null si arrancó de un día vacío. Si en la base hay
      // otra cosa, alguien la cambió mientras tanto (otra pestaña, otra persona): no se pisa,
      // se devuelve 409 con lo que hay para que el navegador junte las dos versiones.
      // La escritura además va condicionada a la fila leída, así dos guardados casi
      // simultáneos tampoco se pisan entre la lectura y la escritura.
      if (Object.prototype.hasOwnProperty.call(req.body || {}, 'previo')) {
        const previo = req.body.previo || null;
        const filaDe = async () => {
          const r0 = await fetch(`${KV()}?key=eq.${encodeURIComponent(key)}&select=value,updated_at`, {
            headers: cabeceras(), cache: 'no-store'
          });
          if (!r0.ok) throw new Error('http ' + r0.status);
          const filas = await r0.json();
          return filas.length ? filas[0] : null;
        };
        const huellaDe = (fila) => (fila && fila.value != null) ? huella(fila.value) : null;
        const actual = await filaDe();
        const conflicto = (fila) => res.status(409).json({ error: 'conflicto', value: fila && fila.value != null ? fila.value : null });
        if (huellaDe(actual) !== previo) return conflicto(actual);

        const nuevo = { value, updated_at: new Date().toISOString() };
        let r1;
        if (actual) {
          const filtro = actual.updated_at == null ? 'is.null' : 'eq.' + encodeURIComponent(actual.updated_at);
          r1 = await fetch(`${KV()}?key=eq.${encodeURIComponent(key)}&updated_at=${filtro}`, {
            method: 'PATCH', headers: cabeceras({ Prefer: 'return=representation' }),
            body: JSON.stringify(nuevo), cache: 'no-store'
          });
        } else {
          r1 = await fetch(KV(), {
            method: 'POST', headers: cabeceras({ Prefer: 'resolution=ignore-duplicates,return=representation' }),
            body: JSON.stringify(Object.assign({ key }, nuevo)), cache: 'no-store'
          });
        }
        if (!r1.ok) throw new Error('http ' + r1.status + ' ' + (await r1.text()).slice(0, 200));
        const escritas = await r1.json().catch(() => null);
        // Cero filas escritas: alguien guardó justo entre la lectura y la escritura.
        if (!Array.isArray(escritas) || !escritas.length) return conflicto(await filaDe());
        await anotarHistoria(actual && actual.value != null ? actual.value : null);
        return res.status(200).json({ ok: true });
      }

      // Sin versión (la extensión, guardados viejos): para la historia hace falta lo que había.
      let viejo = null;
      if (esDia) {
        try {
          const r0 = await fetch(`${KV()}?key=eq.${encodeURIComponent(key)}&select=value`, { headers: cabeceras(), cache: 'no-store' });
          const filas = r0.ok ? await r0.json() : [];
          viejo = filas.length ? filas[0].value : null;
        } catch (e) { viejo = undefined; }
      }
      const r = await fetch(KV(), {
        method: 'POST',
        headers: cabeceras({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
        body: JSON.stringify({ key, value, updated_at: new Date().toISOString() }),
        cache: 'no-store'
      });
      if (!r.ok) throw new Error('http ' + r.status + ' ' + (await r.text()).slice(0, 200));
      if (viejo !== undefined) await anotarHistoria(viejo);
      return res.status(200).json({ ok: true });
    }

    // Avisos por mail cuando un posteo no se puede publicar (ver lib/avisos.js). Cada marca
    // configura los suyos; el administrador, los de la marca que tenga abierta.
    if (accion === 'avisos' || accion === 'avisosGuardar' || accion === 'avisosProbar') {
      const marca = sesion.rol === 'admin'
        ? String(req.body.cliente || '').toLowerCase().replace(/[^a-z0-9-]/g, '')
        : sesion.slug;
      try {
        if (accion === 'avisos') return res.status(200).json(await avisos.verConfig(marca));
        if (accion === 'avisosGuardar') {
          const { mails, clave, borrarClave } = req.body;
          return res.status(200).json(await avisos.guardarConfig(marca, { mails, clave, borrarClave }));
        }
        let nombre = sesion.rol === 'admin' ? '' : sesion.nombre;
        if (!nombre && marca) {
          const reg = await leerRegistro();
          const m = (reg.marcas || []).find(x => x.slug === marca);
          nombre = m ? (m.nombre || m.slug) : marca;
        }
        return res.status(200).json(await avisos.probarConfig(marca, nombre));
      } catch (e) {
        if (e.status === 400) return res.status(400).json({ error: e.message });
        throw e;
      }
    }

    // Listado de marcas para el panel del administrador. Devuelve los tokens porque es
    // justamente de donde se copian los links para repartir.
    if (accion === 'marcas') {
      if (sesion.rol !== 'admin') return res.status(403).json({ error: 'Solo el administrador.' });
      const registro = await leerRegistro();
      return res.status(200).json({ marcas: registro.marcas || [] });
    }

    // Definir un PIN a mano, propio o de una marca. Se exigen 6 dígitos: con menos, el
    // millón de combinaciones que hace viable este esquema se desarma.
    if (accion === 'definirPin') {
      if (sesion.rol !== 'admin') return res.status(403).json({ error: 'Solo el administrador.' });
      const cuerpo = req.body || {};
      const pedido = String(cuerpo.pin || '').trim();
      const destino = String(cuerpo.slug || '').trim(); // vacío o "__admin__" = el tuyo
      if (pedido && !/^\d{6}$/.test(pedido)) {
        return res.status(400).json({ error: 'El PIN tiene que ser de 6 dígitos.' });
      }

      const registro = await leerRegistro();
      const marcas = registro.marcas || [];
      const esAdmin = !destino || destino === '__admin__';

      // Un PIN repetido llevaría a dos calendarios distintos según el orden del registro.
      const enUso = (esAdmin ? [] : [registro.adminPin])
        .concat(marcas.filter(m => esAdmin || m.slug !== destino).map(m => m.pin))
        .filter(Boolean);

      // Sin PIN pedido se genera uno al azar, evitando los que ya están tomados.
      let pin = pedido;
      if (!pin) { do { pin = pinAlAzar(); } while (enUso.includes(pin)); }
      if (enUso.includes(pin)) return res.status(409).json({ error: 'Ese PIN ya está en uso por otro acceso.' });

      let nuevo;
      if (esAdmin) {
        nuevo = Object.assign({}, registro, { adminPin: pin, marcas });
      } else {
        const marca = marcas.find(m => m.slug === destino);
        if (!marca) return res.status(404).json({ error: 'No existe esa marca.' });
        marca.pin = pin;
        nuevo = Object.assign({}, registro, { marcas });
      }

      const r = await fetch(KV(), {
        method: 'POST',
        headers: cabeceras({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
        body: JSON.stringify({ key: CLAVE_REGISTRO, value: JSON.stringify(nuevo), updated_at: new Date().toISOString() })
      });
      if (!r.ok) throw new Error('http ' + r.status);
      invalidarCache(nuevo);
      return res.status(200).json({ marcas: nuevo.marcas, adminPin: nuevo.adminPin });
    }

    // Devuelve el PIN del administrador para mostrarlo en su propio panel.
    if (accion === 'miPin') {
      if (sesion.rol !== 'admin') return res.status(403).json({ error: 'Solo el administrador.' });
      const registro = await leerRegistro();
      return res.status(200).json({ adminPin: registro.adminPin || '' });
    }

    // Alta de marca, regeneración de su link y baja de acceso. Las tres reescriben el
    // registro, así que son exclusivas del administrador.
    if (accion === 'crearMarca' || accion === 'regenerarMarca' || accion === 'borrarMarca' || accion === 'regenerarPin') {
      if (sesion.rol !== 'admin') return res.status(403).json({ error: 'Solo el administrador.' });
      const registro = await leerRegistro();
      const marcas = registro.marcas || [];
      const slug = String((req.body || {}).slug || '').trim().toLowerCase()
        .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      if (!slug) return res.status(400).json({ error: 'Falta el identificador de la marca.' });

      if (accion === 'crearMarca') {
        if (marcas.some(m => m.slug === slug)) return res.status(409).json({ error: 'Ya existe una marca con ese identificador.' });
        // El PIN se genera de entrada: es por donde va a entrar la marca todos los días.
        // Se comprueba que no esté repetido, porque un PIN duplicado llevaría a dos
        // calendarios distintos según el orden en que se recorra el registro.
        let pin;
        do { pin = pinAlAzar(); } while (marcas.some(m => m.pin === pin) || pin === registro.adminPin);
        marcas.push({
          slug,
          nombre: String((req.body || {}).nombre || slug).trim() || slug,
          token: slug + '-' + codigoAlAzar(12),
          pin,
          rol: 'editor'
        });
      } else {
        const marca = marcas.find(m => m.slug === slug);
        if (!marca) return res.status(404).json({ error: 'No existe esa marca.' });
        if (accion === 'regenerarMarca') marca.token = slug + '-' + codigoAlAzar(12);
        else if (accion === 'regenerarPin') {
          let pin;
          do { pin = pinAlAzar(); } while (marcas.some(m => m.pin === pin) || pin === registro.adminPin);
          marca.pin = pin;
        }
        // Dar de baja solo quita el acceso: el contenido queda en la base por si hay que
        // recuperarlo. Borrar los datos es otra cosa y no se hace desde acá.
        else marcas.splice(marcas.indexOf(marca), 1);
      }

      const nuevo = Object.assign({}, registro, { marcas });
      const r = await fetch(KV(), {
        method: 'POST',
        headers: cabeceras({ Prefer: 'resolution=merge-duplicates,return=minimal' }),
        body: JSON.stringify({ key: CLAVE_REGISTRO, value: JSON.stringify(nuevo), updated_at: new Date().toISOString() })
      });
      if (!r.ok) throw new Error('http ' + r.status);
      invalidarCache(nuevo);
      return res.status(200).json({ marcas });
    }

    return res.status(400).json({ error: 'Acción desconocida.' });
  } catch (e) {
    return res.status(502).json({ error: 'Error hablando con la base: ' + e.message });
  }
};
