/* ============================================================================
 * ficha-pdf.js: la ficha de una propiedad en PDF.
 *
 * Lo usan la ficha pública y "Compartir" del CRM (con la marca de MALAVE y el
 * agente de la propiedad) y la ficha para colegas (con el contacto del colega y
 * sin marca). El texto va como texto, no como imagen: pesa poco y se puede copiar.
 *
 *   await FichaPDF.descargar({
 *     p,                       // la propiedad, tal como está en la vitrina
 *     fotos: [url, ...],       // tienen que venir de /c/<id>/foto/ (ver abajo)
 *     contacto: { nombre, detalle, tel, wa },
 *     logos: { iso, texto }    // opcional: sin logos, arriba va el contacto
 *   });
 *
 * Las fotos de Storage no se pueden leer desde el navegador (CORS): las sirve la
 * función fichaColega. fotosDe(id, imagenes) arma esas direcciones.
 *
 * Necesita ficha-datos.js. jsPDF se carga solo la primera vez.
 * SI CAMBIÁS ESTE ARCHIVO: subí el ?v= en propiedad.html, app.js y
 * functions/ficha-colega.js.
 * ==========================================================================*/
window.FichaPDF = (function () {
  'use strict';

  const SITIO = 'https://mi-cartera-inmobiliaria.web.app';
  const JSPDF = 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js';
  const TINTA = [22, 39, 63], ORO = [201, 162, 39], GRIS = [107, 116, 128], TEXTO = [63, 74, 89], LINEA = [229, 232, 236];
  const W = 595.28, H = 841.89, M = 40, PIE = 46;
  const MAX_FOTOS = 20;

  let _lib = null;
  function cargarLib() {
    if (window.jspdf) return Promise.resolve();
    if (!_lib) {
      _lib = new Promise((ok, mal) => {
        const s = document.createElement('script');
        s.src = JSPDF; s.onload = ok; s.onerror = () => { _lib = null; mal(new Error('No se pudo cargar jsPDF')); };
        document.head.appendChild(s);
      });
    }
    return _lib;
  }

  // Las fotos del PDF y la ficha para colegas dependen de Firebase Hosting, que se
  // publica aparte de la web. Si todavía no está (o no responde), los botones no
  // aparecen. Se prueba con el ícono: es liviano y no necesita permisos.
  let _hay = null;
  function disponible() {
    if (!_hay) {
      _hay = new Promise(ok => {
        const im = new Image();
        im.onload = () => ok(true); im.onerror = () => ok(false);
        im.src = SITIO + '/colega/icono.png';
      });
    }
    return _hay;
  }

  // Direcciones de las fotos que sí se pueden leer. Si cambia la foto cambia la
  // huella, así no queda pegada la anterior.
  function fotosDe(id, imagenes) {
    return (imagenes || []).map((u, i) => {
      const huella = String(u).replace(/[^A-Za-z0-9]/g, '').slice(-12);
      return `${SITIO}/c/${encodeURIComponent(id)}/foto/${i}.jpg?v=${huella}`;
    });
  }
  function traerFoto(url) {
    return new Promise(ok => {
      const im = new Image();
      im.crossOrigin = 'anonymous';
      const t = setTimeout(() => ok(null), 25000);
      im.onload = () => { clearTimeout(t); ok(im); };
      im.onerror = () => { clearTimeout(t); ok(null); };
      im.src = url;
    });
  }
  // Recorta la foto a la proporción del lugar donde va, a unos 150 puntos por pulgada.
  function recortar(im, w, h) {
    const c = document.createElement('canvas');
    const k = Math.min(2.1, 1200 / w);
    c.width = Math.round(w * k); c.height = Math.round(h * k);
    const esc = Math.max(c.width / im.naturalWidth, c.height / im.naturalHeight);
    const iw = im.naturalWidth * esc, ih = im.naturalHeight * esc;
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.imageSmoothingQuality = 'high';
    g.drawImage(im, (c.width - iw) / 2, (c.height - ih) / 2, iw, ih);
    return c.toDataURL('image/jpeg', 0.8);
  }

  // La letra del PDF no tiene emojis ni viñetas raras: se cambian o se sacan.
  function limpio(s) {
    return String(s == null ? '' : s)
      .normalize('NFC')
      .replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"')
      .replace(/[\u2013\u2014\u2212]/g, '-').replace(/\u2026/g, '...')
      .replace(/[\u2022\u25CF\u25AA\u25E6\u2023\u2713\u2714\u2705]/g, '· ')
      .replace(/\u20AC/g, 'EUR').replace(/[\u00A0\u2000-\u200A\u202F]/g, ' ')
      .replace(/[^\n\x20-\x7E\u00A1-\u00FF]/g, '')
      .replace(/[ \t]+/g, ' ');
  }
  function telVisible(tel) {
    const wa = FichaDatos.waNum(tel);
    const m = /^598(9\d)(\d{3})(\d{3})$/.exec(wa);
    return m ? `0${m[1]} ${m[2]} ${m[3]}` : wa ? '+' + wa : '';
  }

  async function descargar(o) {
    const D = window.FichaDatos, p = o.p, c = o.contacto;
    const pedidas = (o.fotos || []).slice(0, MAX_FOTOS);
    const [, ...bajadas] = await Promise.all([cargarLib(), ...pedidas.map(traerFoto)]);
    const fotos = bajadas.filter(Boolean);
    // Una ficha sin ninguna foto no sirve: mejor avisar que entregarla vacía.
    if (pedidas.length && !fotos.length) throw new Error('No se pudieron traer las fotos');

    const pdf = new window.jspdf.jsPDF({ unit: 'pt', format: 'a4', compress: true });
    const color = (x) => pdf.setTextColor(x[0], x[1], x[2]);
    const relleno = (x) => pdf.setFillColor(x[0], x[1], x[2]);
    const letra = (tam, negrita, col) => { pdf.setFont('helvetica', negrita ? 'bold' : 'normal'); pdf.setFontSize(tam); color(col || TINTA); };
    const partir = (s, ancho) => pdf.splitTextToSize(limpio(s), ancho);
    const foto = (im, x, y, w, h) => pdf.addImage(recortar(im, w, h), 'JPEG', x, y, w, h, undefined, 'FAST');
    const alq = p.type === 'rent';
    const lugar = D.getLocationString(p);
    let y = 0;

    // ---- Cabecera ----
    relleno(TINTA); pdf.rect(0, 0, W, 62, 'F');
    relleno(ORO); pdf.rect(0, 62, W, 2.5, 'F');
    if (o.logos) {
      const iso = pdf.getImageProperties(o.logos.iso), tx = pdf.getImageProperties(o.logos.texto);
      const wi = 32 * iso.width / iso.height;
      pdf.addImage(o.logos.iso, 'PNG', M, 15, wi, 32);
      pdf.addImage(o.logos.texto, 'PNG', M + wi + 10, 23, 15 * tx.width / tx.height, 15);
    } else {
      letra(15, true, [255, 255, 255]);
      pdf.text(partir(c.detalle || c.nombre, 330)[0], M, 37);
    }
    letra(8.5, true, ORO);
    pdf.text(alq ? 'PROPIEDAD EN ALQUILER' : 'PROPIEDAD EN VENTA', W - M, 34.5, { align: 'right', charSpace: 0.6 });
    y = 84;

    // ---- Fotos principales ----
    const ancho = W - 2 * M;
    if (fotos[0]) { foto(fotos[0], M, y, ancho, 268); y += 268; }
    const chicas = fotos.slice(1, 4);
    if (chicas.length === 3) {
      const w = (ancho - 16) / 3;
      chicas.forEach((im, i) => foto(im, M + i * (w + 8), y + 8, w, 104));
      y += 112;
    }
    y += 26;

    // ---- Título, zona y precio ----
    letra(18, true);
    const tit = partir(p.title, ancho).slice(0, 3);
    pdf.text(tit, M, y); y += tit.length * 21 - 4;
    letra(10.5, false, GRIS);
    const calle = o.logos ? D.direccionPublica(p) : '';
    pdf.text(partir(lugar + (calle ? ' · ' + calle : ''), ancho)[0], M, y); y += 29;
    letra(23, true);
    const precio = Number(p.price) > 0 ? D.formatPrice(p.price, p.currency || 'USD') : 'Consultar';
    pdf.text(precio, M, y);
    let xp = M + pdf.getTextWidth(precio) + 8;
    letra(10.5, false, GRIS);
    const extra = [alq && Number(p.price) > 0 ? 'por mes' : '', p.commonExpenses ? 'Gastos comunes ' + D.formatPrice(p.commonExpenses, p.commonExpensesCurrency === 'USD' ? 'USD' : 'UYU') : ''].filter(Boolean).join('  ·  ');
    if (extra) pdf.text(extra, xp, y);
    y += 20;

    // ---- Lo principal, en recuadros ----
    const claves = D.datosClave(p);
    if (claves.length) {
      const n = claves.length, w = (ancho - (n - 1) * 8) / n;
      claves.forEach(([, v, e], i) => {
        const x = M + i * (w + 8);
        pdf.setDrawColor(LINEA[0], LINEA[1], LINEA[2]); pdf.roundedRect(x, y, w, 46, 6, 6, 'S');
        let t = 13; letra(t, true);
        while (pdf.getTextWidth(limpio(v)) > w - 10 && t > 7) letra(--t, true);
        pdf.text(limpio(v), x + w / 2, y + 21, { align: 'center' });
        letra(8, false, GRIS);
        pdf.text(limpio(e), x + w / 2, y + 35, { align: 'center' });
      });
      y += 46;
    }

    // ---- Contacto: siempre al pie de la primera hoja ----
    const yc = H - PIE - 70;
    pdf.setFillColor(247, 244, 233); pdf.roundedRect(M, yc, ancho, 56, 8, 8, 'F');
    letra(8, true, [154, 122, 18]); pdf.text('CONSULTAS Y VISITAS', M + 16, yc + 17, { charSpace: 0.5 });
    letra(13, true); pdf.text(partir(c.nombre, 270)[0], M + 16, yc + 33);
    if (c.detalle) { letra(9, false, GRIS); pdf.text(partir(c.detalle, 270)[0], M + 16, yc + 46); }
    const wa = D.waNum(c.tel);
    if (wa) {
      relleno([37, 211, 102]); pdf.roundedRect(W - M - 186, yc + 12, 170, 32, 7, 7, 'F');
      letra(11.5, true, [255, 255, 255]);
      pdf.text('WhatsApp ' + telVisible(c.tel), W - M - 101, yc + 32, { align: 'center' });
      const msj = `Hola, me interesa esta propiedad: ${p.title} - ${precio}${alq ? ' por mes' : ''} en ${lugar}`;
      pdf.link(W - M - 186, yc + 12, 170, 32, { url: `https://wa.me/${wa}?text=${encodeURIComponent(msj)}` });
    }

    // ---- Hojas siguientes ----
    const tope = H - PIE - 14;
    const hoja = () => { pdf.addPage(); relleno(TINTA); pdf.rect(0, 0, W, 10, 'F'); relleno(ORO); pdf.rect(0, 10, W, 2, 'F'); y = 48; };
    const lugarPara = (h) => { if (y + h > tope) hoja(); };
    const seccion = (t, alto) => { lugarPara(34 + (alto || 0)); letra(14, true); pdf.text(t, M, y); relleno(ORO); pdf.rect(M, y + 6, 26, 2, 'F'); y += 27; };

    const desc = limpio(p.description).trim();
    const filas = D.datosTabla(p);
    const grupos = Object.assign({}, D.comodidades(p));
    const cond = alq ? D.condicionesAlquiler(p) : [];
    if (cond.length) grupos['Condiciones del alquiler'] = cond;
    if (desc || filas.length || Object.keys(grupos).length) hoja();

    if (desc) {
      seccion('Descripción', 28);
      letra(10, false, TEXTO);
      desc.split('\n').forEach(par => {
        if (!par.trim()) { y += 6; return; }
        letra(10, false, TEXTO);
        partir(par.trim(), ancho).forEach(l => { lugarPara(14); letra(10, false, TEXTO); pdf.text(l, M, y); y += 14; });
      });
      y += 20;
    }
    if (filas.length) {
      seccion('Características', 20);
      const w = (ancho - 24) / 2;
      for (let i = 0; i < filas.length; i += 2) {
        lugarPara(20);
        [filas[i], filas[i + 1]].forEach((f, k) => {
          if (!f) return;
          const x = M + k * (w + 24);
          letra(9.5, false, GRIS); pdf.text(limpio(f[0]), x, y);
          letra(9.5, true); pdf.text(partir(f[1], w - pdf.getTextWidth(limpio(f[0])) - 12)[0] || '', x + w, y, { align: 'right' });
          pdf.setDrawColor(LINEA[0], LINEA[1], LINEA[2]); pdf.line(x, y + 6, x + w, y + 6);
        });
        y += 20;
      }
      y += 18;
    }
    const nombres = Object.keys(grupos).filter(g => grupos[g].length);
    if (nombres.length) {
      seccion('Comodidades', 30);
      nombres.forEach(g => {
        letra(9.5, false, TEXTO);
        const l = partir(grupos[g].join('  ·  '), ancho);
        lugarPara(14 + l.length * 13.5);
        letra(9, true, [154, 122, 18]); pdf.text(limpio(g), M, y); y += 14;
        letra(9.5, false, TEXTO); pdf.text(l, M, y, { lineHeightFactor: 13.5 / 9.5 }); y += l.length * 13.5 + 9;
      });
    }

    // ---- El resto de las fotos, de a seis por hoja ----
    const resto = fotos.slice(chicas.length === 3 ? 4 : 1);
    const fw = (ancho - 12) / 2, fh = 222;
    resto.forEach((im, i) => {
      if (i % 6 === 0) { hoja(); y = 40; }
      const k = i % 6;
      foto(im, M + (k % 2) * (fw + 12), y + Math.floor(k / 2) * (fh + 12), fw, fh);
    });

    // ---- Pie de todas las hojas ----
    const total = pdf.getNumberOfPages();
    const pie = limpio([c.nombre, c.detalle, telVisible(c.tel)].filter(Boolean).join('  ·  '));
    for (let i = 1; i <= total; i++) {
      pdf.setPage(i);
      pdf.setDrawColor(LINEA[0], LINEA[1], LINEA[2]); pdf.line(M, H - PIE + 8, W - M, H - PIE + 8);
      letra(8.5, false, GRIS);
      pdf.text(pdf.splitTextToSize(pie, ancho - 60)[0], M, H - PIE + 24);
      pdf.text(`${i} / ${total}`, W - M, H - PIE + 24, { align: 'right' });
    }

    pdf.setProperties({ title: limpio(p.title), author: limpio(c.detalle || c.nombre) });
    const nombre = 'ficha-' + limpio(p.title).normalize('NFD').replace(/[^\x20-\x7E]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 70) + '.pdf';
    pdf.save(nombre);
  }

  /** La ficha con la marca de MALAVE. agente = su perfil público. */
  async function descargarMalave(p, agente) {
    if (typeof MALAVE_LOGO_ISO === 'undefined') {
      await new Promise((ok, mal) => {
        const s = document.createElement('script');
        s.src = 'malave-logos.js'; s.onload = ok; s.onerror = () => mal(new Error('No se pudieron cargar los logos'));
        document.head.appendChild(s);
      });
    }
    const a = agente || {}, D = window.FichaDatos;
    // El mismo orden que el botón de WhatsApp de la ficha.
    const tel = [p.ownerWhatsapp, a.whatsapp, '59894029297'].find(t => D.waNum(t));
    return descargar({
      p, fotos: fotosDe(p.id, p.images), logos: { iso: MALAVE_LOGO_ISO, texto: MALAVE_LOGO_TXT },
      contacto: { nombre: a.name || p.ownerName || 'MALAVE Inmobiliaria', detalle: 'MALAVE Inmobiliaria', tel }
    });
  }

  return { SITIO, disponible, descargar, descargarMalave, telVisible };
})();
