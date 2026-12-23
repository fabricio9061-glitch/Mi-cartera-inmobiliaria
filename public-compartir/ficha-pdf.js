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
 *     contacto: { nombre, detalle, tel, foto },   // foto: opcional
 *     link,                    // opcional: a dónde lleva el QR de la tapa
 *     logos: { iso, texto }    // opcional: sin logos, arriba va el contacto
 *   });
 *
 * Las fotos de Storage no se pueden leer desde el navegador (CORS): las sirve la
 * función fichaColega. fotosDe(id, imagenes) arma esas direcciones.
 *
 * Necesita ficha-datos.js. jsPDF, las letras y el QR (pdf/) se cargan solos la
 * primera vez. Las letras son Jost y Cormorant Garamond (licencia OFL).
 * SI CAMBIÁS ESTE ARCHIVO: subí el ?v= en propiedad.html, app.js y
 * functions/ficha-colega.js.
 * ==========================================================================*/
window.FichaPDF = (function () {
  'use strict';

  const SITIO = 'https://mi-cartera-inmobiliaria.web.app';
  const JSPDF = 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js';
  // Las letras de la web y el generador del QR viven al lado de este archivo.
  const BASE = document.currentScript.src.replace(/[^/]*$/, '') + 'pdf/';
  const NORMAL = 'jost-400', FUERTE = 'jost-600', SERIF = 'cormorant-700';
  const TINTA = [22, 39, 63], ORO = [201, 162, 39], ORO_OSC = [138, 106, 16], GRIS = [95, 104, 117], TEXTO = [63, 74, 89], LINEA = [222, 226, 231],
    BLANCO = [255, 255, 255], SUAVE = [196, 204, 215], VERDE = [24, 140, 72], CREMA = [247, 243, 231];
  const W = 595.28, H = 841.89, M = 42;
  const MAX_FOTOS = 20;

  let _lib = null, _fuentes = [];
  function cargarLib() {
    if (!_lib) {
      const script = (src) => new Promise((ok, mal) => {
        const s = document.createElement('script');
        s.src = src; s.onload = ok; s.onerror = () => mal(new Error('No se pudo cargar ' + src));
        document.head.appendChild(s);
      });
      const fuente = async (nombre) => {
        const r = await fetch(BASE + nombre + '.ttf');
        if (!r.ok) throw new Error('No se pudo cargar la letra ' + nombre);
        const b = new Uint8Array(await r.arrayBuffer());
        let t = '';
        for (let i = 0; i < b.length; i += 8192) t += String.fromCharCode.apply(null, b.subarray(i, i + 8192));
        return [nombre, btoa(t)];
      };
      _lib = Promise.all([window.jspdf ? null : script(JSPDF), window.qrcode ? null : script(BASE + 'qrcode.js'), Promise.all([NORMAL, FUERTE, SERIF].map(fuente))])
        .then(r => { _fuentes = r[2]; })
        .catch(e => { _lib = null; throw e; });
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
  // Dibuja la foto en un lienzo del tamaño justo (unos 160 puntos por pulgada).
  // Si la proporción no coincide, la recorta desde el centro.
  function lienzo(w, h, max) {
    const c = document.createElement('canvas'), k = Math.min(2.25, (max || 1400) / w);
    c.width = Math.round(w * k); c.height = Math.round(h * k);
    const g = c.getContext('2d');
    g.scale(c.width / w, c.height / h);
    g.imageSmoothingQuality = 'high';
    return [c, g];
  }
  function cubrir(g, im, w, h) {
    const e = Math.max(w / im.naturalWidth, h / im.naturalHeight);
    const iw = im.naturalWidth * e, ih = im.naturalHeight * e;
    g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
    g.drawImage(im, (w - iw) / 2, (h - ih) / 2, iw, ih);
  }
  // Foto con las puntas redondeadas (el fondo de la hoja es blanco).
  function fotoRedonda(im, w, h, radio) {
    const [c, g] = lienzo(w, h);
    g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
    g.beginPath(); g.roundRect(0, 0, w, h, radio); g.clip();
    cubrir(g, im, w, h);
    return c.toDataURL('image/jpeg', 0.82);
  }
  // La foto de tapa, oscurecida arriba (logo) y abajo (título) para que se lea.
  function fotoTapa(im, w, h, desde) {
    const [c, g] = lienzo(w, h, 1500);
    if (im) cubrir(g, im, w, h); else { g.fillStyle = '#16273f'; g.fillRect(0, 0, w, h); }
    const sombra = (y0, y1, pasos) => {
      const d = g.createLinearGradient(0, y0, 0, y1);
      pasos.forEach(([en, a]) => d.addColorStop(en, `rgba(12,22,37,${a})`));
      g.fillStyle = d; g.fillRect(0, y0, w, y1 - y0);
    };
    if (im) { sombra(0, 120, [[0, .8], [1, 0]]); sombra(desde - 90, h, [[0, 0], [110 / (h - desde + 90), .64], [1, .9]]); }
    return c.toDataURL('image/jpeg', 0.84);
  }
  // El agente en un círculo; sin foto, su inicial.
  function circulo(im, inicial) {
    const [c, g] = lienzo(60, 60);
    g.scale(1, 1);
    g.fillStyle = '#16273f'; g.fillRect(0, 0, 60, 60);
    g.beginPath(); g.arc(30, 30, 30, 0, 7); g.fillStyle = '#C9A227'; g.fill();
    g.beginPath(); g.arc(30, 30, 28, 0, 7); g.clip();
    if (im) cubrir(g, im, 60, 60);
    else {
      g.fillStyle = '#24395a'; g.fillRect(0, 0, 60, 60);
      g.fillStyle = '#fff'; g.font = '600 27px Jost, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(inicial, 30, 32);
    }
    return c.toDataURL('image/jpeg', 0.9);
  }
  // Los íconos son los mismos de la web (Font Awesome ya está en la página).
  // Si la letra no cargó, el PDF sale sin íconos.
  async function icono(clase, color, marca) {
    const el = document.createElement('i');
    el.className = (marca ? 'fab ' : 'fas ') + clase;
    el.style.cssText = 'position:absolute;left:-999px';
    document.body.appendChild(el);
    const letra = getComputedStyle(el, '::before').content.replace(/["']/g, '');
    const fuente = marca ? '400 88px "Font Awesome 6 Brands"' : '900 88px "Font Awesome 6 Free"';
    el.remove();
    try { if (!letra || letra === 'none' || !(await document.fonts.load(fuente, letra)).length) return null; } catch (e) { return null; }
    const c = document.createElement('canvas'); c.width = 144; c.height = 112;
    const g = c.getContext('2d');
    g.font = fuente; g.fillStyle = color; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(letra, 72, 58);
    return c.toDataURL('image/png');
  }

  // La letra del PDF no tiene emojis ni símbolos raros: se cambian o se sacan.
  function limpio(s) {
    return String(s == null ? '' : s)
      .normalize('NFC')
      .replace(/[\u25CF\u25AA\u25E6\u2023\u2713\u2714\u2705]/g, '\u2022')
      .replace(/\u2212/g, '-').replace(/[\u00A0\u2000-\u200A\u202F]/g, ' ')
      .replace(/[^\n\x20-\x7E\u00A1-\u00FF\u2013\u2014\u2018\u2019\u201C\u201D\u2022\u2026\u20AC]/g, '')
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
    const claves = D.datosClave(p);
    const [, retrato, wsp, pin, iconos, ...bajadas] = await Promise.all([
      cargarLib(), c.foto ? traerFoto(c.foto) : null, icono('fa-whatsapp', '#fff', true), icono('fa-location-dot', '#C9A227'),
      Promise.all(claves.map(k => icono(k[0], '#C9A227'))), ...pedidas.map(traerFoto)]);
    const fotos = bajadas.filter(Boolean);
    // Una ficha sin ninguna foto no sirve: mejor avisar que entregarla vacía.
    if (pedidas.length && !fotos.length) throw new Error('No se pudieron traer las fotos');

    const pdf = new window.jspdf.jsPDF({ unit: 'pt', format: 'a4', compress: true });
    _fuentes.forEach(([nombre, datos]) => { pdf.addFileToVFS(nombre + '.ttf', datos); pdf.addFont(nombre + '.ttf', nombre, 'normal'); });
    const relleno = (x) => pdf.setFillColor(x[0], x[1], x[2]);
    const trazo = (x, g) => { pdf.setDrawColor(x[0], x[1], x[2]); pdf.setLineWidth(g || .75); };
    const letra = (f, tam, col) => { pdf.setFont(f, 'normal'); pdf.setFontSize(tam); pdf.setTextColor(col[0], col[1], col[2]); };
    const partir = (s, ancho) => pdf.splitTextToSize(limpio(s), ancho);
    // Una sola línea: se achica hasta "min" y, si no alcanza, se corta con puntos.
    const linea = (s, x, y, ancho, f, tam, min, col, op) => {
      let t = limpio(s).trim(); letra(f, tam, col);
      while (pdf.getTextWidth(t) > ancho && tam > min) letra(f, --tam, col);
      if (pdf.getTextWidth(t) > ancho) { while (t && pdf.getTextWidth(t + '\u2026') > ancho) t = t.slice(0, -1); t = t.trim() + '\u2026'; }
      pdf.text(t, x, y, op);
    };
    const alq = p.type === 'rent', ancho = W - 2 * M;
    const lugar = D.getLocationString(p), calle = o.logos ? D.direccionPublica(p) : '';
    const precio = Number(p.price) > 0 ? D.formatPrice(p.price, p.currency || 'USD') : 'Precio a consultar';
    const porMes = alq && Number(p.price) > 0;
    const wa = D.waNum(c.tel);
    const urlWa = `https://wa.me/${wa}?text=${encodeURIComponent(`Hola, me interesa esta propiedad: ${p.title} - ${precio}${porMes ? ' por mes' : ''} en ${lugar}`)}`;

    // ==================== Tapa ====================
    const altoTapa = 424, yPie = H - 104;
    letra(SERIF, 31, BLANCO);
    let tit = partir(p.title, ancho), alto = 32, tamTit = 31;
    if (tit.length > 2) { tamTit = 25; letra(SERIF, tamTit, BLANCO); tit = partir(p.title, ancho); alto = 26; }
    if (tit.length > 3) { tit = tit.slice(0, 3); tit[2] = tit[2].replace(/\s+\S*$/, '') + '\u2026'; }
    let y = altoTapa - 48 - (tit.length - 1) * alto;
    pdf.addImage(fotoTapa(fotos[0], W, altoTapa, y - alto - 32), 'JPEG', 0, 0, W, altoTapa, undefined, 'FAST');
    if (o.logos) {
      const iso = pdf.getImageProperties(o.logos.iso), tx = pdf.getImageProperties(o.logos.texto);
      const wi = 34 * iso.width / iso.height;
      pdf.addImage(o.logos.iso, 'PNG', M, 28, wi, 34);
      pdf.addImage(o.logos.texto, 'PNG', M + wi + 11, 37, 16 * tx.width / tx.height, 16);
    } else linea(c.detalle || c.nombre, M, 52, ancho, SERIF, 24, 15, BLANCO);

    letra(SERIF, tamTit, BLANCO);
    pdf.text(tit, M, y, { lineHeightFactor: alto / pdf.getFontSize() });
    letra(FUERTE, 12, [236, 203, 104]);
    pdf.text(`${D.NOMBRE_TIPO[p.realEstateType] || 'Propiedad'} en ${alq ? 'alquiler' : 'venta'}${p.status === 'reserved' ? ' · Reservada' : ''}`, M, y - alto + 1);
    if (pin) pdf.addImage(pin, 'PNG', M - 5, altoTapa - 32.5, 18, 14);
    linea(lugar + (calle ? ' · ' + calle : ''), M + (pin ? 15 : 0), altoTapa - 21.5, ancho - 15, NORMAL, 12, 9, BLANCO);

    // ---- Precio ----
    y = altoTapa + 46;
    letra(SERIF, 35, TINTA); pdf.text(precio, M, y);
    if (porMes) { const x = M + pdf.getTextWidth(precio) + 8; letra(NORMAL, 13, GRIS); pdf.text('por mes', x, y); }
    if (p.commonExpenses) {
      letra(NORMAL, 10, GRIS); pdf.text('Gastos comunes', W - M, y - 16, { align: 'right' });
      letra(FUERTE, 14, TINTA); pdf.text(D.formatPrice(p.commonExpenses, p.commonExpensesCurrency === 'USD' ? 'USD' : 'UYU'), W - M, y, { align: 'right' });
    }

    // ---- Lo principal, con sus íconos ----
    y += 22;
    trazo(LINEA); pdf.line(M, y, W - M, y);
    if (claves.length) {
      const w = ancho / claves.length;
      claves.forEach(([, v, e], i) => {
        const x = M + i * w;
        if (i) pdf.line(x, y + 14, x, y + 56);
        const cx = x + w / 2;
        if (iconos[i]) pdf.addImage(iconos[i], 'PNG', cx - 11.5, y + 9, 23, 18);
        linea(v, cx, y + 43, w - 12, FUERTE, 14, 8, TINTA, { align: 'center' });
        linea(e, cx, y + 56, w - 8, NORMAL, 9.5, 7, GRIS, { align: 'center' });
      });
      y += 70; pdf.line(M, y, W - M, y);
    }
    y += 14;

    // ---- Tres fotos más, si hay ----
    const chicas = fotos.length >= 4 ? fotos.slice(1, 4) : [];
    if (chicas.length) {
      const w = (ancho - 20) / 3, h = Math.min(yPie - 16 - y, w * .82);
      chicas.forEach((im, i) => pdf.addImage(fotoRedonda(im, w, h, 7), 'JPEG', M + i * (w + 10), y + (yPie - 16 - y - h) / 2, w, h, undefined, 'FAST'));
    }

    // ---- Contacto: al pie de la tapa ----
    relleno(TINTA); pdf.rect(0, yPie, W, H - yPie, 'F');
    relleno(ORO); pdf.rect(0, yPie, W, 2.5, 'F');
    const ini = (limpio(c.nombre).trim().charAt(0) || '·').toUpperCase();
    pdf.addImage(circulo(retrato, ini), 'JPEG', M, yPie + 24, 60, 60);
    linea(c.nombre, M + 74, yPie + 51, 150, FUERTE, 15, 10, BLANCO);
    linea(c.detalle || 'Agente inmobiliario', M + 74, yPie + 67, 150, NORMAL, 10.5, 8, SUAVE);
    let xd = W - M;
    if (o.link) {
      dibujarQR(pdf, o.link, xd - 78, yPie + 15, 78);
      pdf.link(xd - 78, yPie + 15, 78, 78, { url: o.link });
      letra(NORMAL, 8.5, SUAVE); pdf.text(['Escaneá y', 'mirá la ficha', 'en el celular'], xd - 86, yPie + 46, { align: 'right', lineHeightFactor: 1.25 });
      xd -= 150;
    }
    if (wa) {
      const w = 134, x = xd - w;
      relleno(VERDE); pdf.roundedRect(x, yPie + 36, w, 36, 8, 8, 'F');
      if (wsp) pdf.addImage(wsp, 'PNG', x + 7, yPie + 45.5, 21, 16.5);
      linea(telVisible(c.tel), x + (wsp ? 31 : 12), yPie + 58.5, w - (wsp ? 39 : 24), FUERTE, 13, 8, BLANCO);
      pdf.link(x, yPie + 36, w, 36, { url: urlWa });
    }

    // ==================== Hojas de datos ====================
    const ARRIBA = 78, TOPE = H - 62;
    const hoja = () => {
      pdf.addPage();
      linea(p.title, M, 42, ancho - 130, NORMAL, 10, 9, GRIS);
      letra(FUERTE, 11, TINTA); pdf.text(precio + (porMes ? ' por mes' : ''), W - M, 42, { align: 'right' });
      relleno(ORO); pdf.rect(M, 51, 28, 2, 'F');
      trazo(LINEA); pdf.line(M + 28, 52, W - M, 52);
      y = ARRIBA;
    };
    const seccion = (t, falta) => { if (y + 30 + falta > TOPE) hoja(); letra(SERIF, 22, TINTA); pdf.text(t, M, y + 6); y += 24; };

    const filas = D.datosTabla(p), grupos = Object.assign({}, D.comodidades(p));
    const cond = alq ? D.condicionesAlquiler(p) : [];
    if (cond.length) grupos['Condiciones del alquiler'] = cond;
    const nombres = Object.keys(grupos).filter(g => grupos[g].length);
    const renglones = armarTexto(p.description, (ancho - 26) / 2);
    if (renglones.length || filas.length || nombres.length) hoja();

    // La descripción va en dos columnas parejas: las listas entran mejor y se lee
    // más cómodo que un renglón de lado a lado.
    if (renglones.length) {
      seccion('Descripción', 60);
      const wCol = (ancho - 26) / 2;
      let i = 0;
      while (i < renglones.length) {
        const libre = TOPE - y;
        const total = renglones.slice(i).reduce((s, r) => s + r.alto, 0);
        const meta = Math.min(libre, total / 2 + 8);
        let fin = y;
        for (let col = 0; col < 2 && i < renglones.length; col++) {
          const tope = y + (col ? libre : meta);
          let yy = y;
          while (i < renglones.length && !renglones[i].texto && !renglones[i].vineta) i++;   // sin blancos arriba
          while (i < renglones.length) {
            const r = renglones[i];
            // Un subtítulo no queda solo al pie de la columna.
            const pide = r.alto + (r.titulo && renglones[i + 1] ? renglones[i + 1].alto : 0);
            if (yy + pide > tope && yy > y) break;
            const x = M + col * (wCol + 26);
            if (r.vineta) { relleno(ORO); pdf.circle(x + 2.5, yy + 6.6, 1.7, 'F'); }
            if (r.texto) { letra(r.titulo ? FUERTE : NORMAL, 10.5, r.titulo ? TINTA : TEXTO); pdf.text(r.texto, x + (r.sangria ? 12 : 0), yy + 10); }
            yy += r.alto; i++;
          }
          fin = Math.max(fin, yy);
        }
        y = fin;
        if (i < renglones.length) hoja();
      }
      y += 34;
    }

    if (filas.length) {
      seccion('Características', 60);
      const w = (ancho - 26) / 2;
      for (let i = 0; i < filas.length; i += 2) {
        if (y + 23 > TOPE) hoja();
        [filas[i], filas[i + 1]].forEach((f, k) => {
          if (!f) return;
          const x = M + k * (w + 26);
          letra(NORMAL, 10.5, GRIS); pdf.text(limpio(f[0]), x, y + 10);
          const usado = pdf.getTextWidth(limpio(f[0]));
          linea(f[1], x + w, y + 10, w - usado - 12, FUERTE, 10.5, 8, TINTA, { align: 'right' });
          trazo(LINEA); pdf.line(x, y + 17, x + w, y + 17);
        });
        y += 23;
      }
      y += 34;
    }

    if (nombres.length) {
      seccion('Comodidades', 60);
      nombres.forEach(g => {
        if (y + 46 > TOPE) hoja();
        letra(FUERTE, 10.5, ORO_OSC); pdf.text(limpio(g), M, y + 4); y += 13;
        let x = M;
        grupos[g].forEach(t => {
          letra(NORMAL, 10, TINTA);
          const s = limpio(t), w = pdf.getTextWidth(s) + 20;
          if (x > M && x + w > W - M) { x = M; y += 26; }
          if (y + 22 > TOPE) { hoja(); x = M; letra(NORMAL, 10, TINTA); }
          relleno(CREMA); pdf.roundedRect(x, y, w, 20, 6, 6, 'F');
          pdf.text(s, x + 10, y + 13.5);
          x += w + 6;
        });
        y += 38;
      });
    }

    // ==================== Fotos ====================
    const resto = fotos.slice(chicas.length ? 4 : 1);
    if (resto.length) {
      hoja(); seccion('Fotos', 0);
      acomodar(resto, ancho, 10).forEach(fila => {
        if (y + fila.alto > TOPE && y > ARRIBA) hoja();
        let x = M + (ancho - fila.ancho) / 2;
        fila.fotos.forEach(f => { pdf.addImage(fotoRedonda(f.im, f.w, fila.alto, 7), 'JPEG', x, y, f.w, fila.alto, undefined, 'FAST'); x += f.w + 10; });
        y += fila.alto + 10;
      });
    }

    // ---- Pie de las hojas interiores ----
    const total = pdf.getNumberOfPages();
    const pie = [c.nombre, c.detalle].filter(Boolean).join(' · ');
    for (let i = 2; i <= total; i++) {
      pdf.setPage(i);
      relleno(TINTA); pdf.rect(0, H - 40, W, 40, 'F');
      linea(pie, M, H - 16, 250, NORMAL, 10, 8, SUAVE);
      letra(FUERTE, 10.5, BLANCO);
      if (wa) { pdf.text('WhatsApp ' + telVisible(c.tel), W - M - 44, H - 16, { align: 'right' }); pdf.link(W - M - 190, H - 40, 146, 40, { url: urlWa }); }
      letra(NORMAL, 10, SUAVE); pdf.text(`${i} / ${total}`, W - M, H - 16, { align: 'right' });
    }

    pdf.setProperties({ title: limpio(p.title), author: limpio(c.detalle || c.nombre) });
    const nombre = 'ficha-' + limpio(p.title).normalize('NFD').replace(/[^\x20-\x7E]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 70) + '.pdf';
    pdf.save(nombre);

    // Pasa la descripción a renglones: reconoce subtítulos y listas.
    function armarTexto(texto, w) {
      const L = [];
      limpio(texto).trim().split('\n').forEach(crudo => {
        const s = crudo.trim();
        if (!s) { if (L.length && L[L.length - 1].texto) L.push({ alto: 7 }); return; }
        const v = /^[\u2022*·\-\u2013]\s*(?=\S)(.*)$/.exec(s);
        const t = v ? v[1] : s;
        const titulo = !v && t.length < 60 && (/:$/.test(t) || (/[A-ZÁÉÍÓÚÑ]{3}/.test(t) && t === t.toUpperCase()));
        letra(titulo ? FUERTE : NORMAL, 10.5, TINTA);
        partir(t.replace(/^\*+|\*+$/g, ''), w - (v ? 12 : 0)).forEach((r, i) => L.push({ texto: r, titulo, vineta: !!v && !i, sangria: !!v, alto: 15 }));
      });
      while (L.length && !L[L.length - 1].texto) L.pop();
      return L;
    }
  }

  // Fotos en filas parejas sin recortarlas: cada fila junta las que entran a lo
  // ancho y todas quedan de la misma altura (las verticales, enteras).
  function acomodar(fotos, ancho, sep) {
    const filas = [];
    let f = [];
    const cerrar = (ultima) => {
      const suma = f.reduce((s, x) => s + x.r, 0), libre = ancho - sep * (f.length - 1);
      const alto = Math.min(libre / suma, ultima ? 235 : 330);
      filas.push({ alto, ancho: alto * suma + sep * (f.length - 1), fotos: f.map(x => ({ im: x.im, w: alto * x.r })) });
      f = [];
    };
    fotos.forEach(im => {
      f.push({ im, r: Math.max(.5, Math.min(2.2, im.naturalWidth / im.naturalHeight)) });
      if ((ancho - sep * (f.length - 1)) / f.reduce((s, x) => s + x.r, 0) <= 235) cerrar(false);
    });
    if (f.length) cerrar(true);
    return filas;
  }

  function dibujarQR(pdf, texto, x, y, lado) {
    const q = window.qrcode(0, 'L');
    q.addData(texto); q.make();
    const n = q.getModuleCount(), k = (lado - 10) / n;
    pdf.setFillColor(255, 255, 255); pdf.roundedRect(x, y, lado, lado, 6, 6, 'F');
    pdf.setFillColor(12, 22, 37);
    // Cada tramo negro de un renglón es un solo rectángulo: sin rayitas blancas entre cuadros.
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (!q.isDark(r, c)) continue;
        const c0 = c;
        while (c + 1 < n && q.isDark(r, c + 1)) c++;
        pdf.rect(x + 5 + c0 * k, y + 5 + r * k, (c - c0 + 1) * k, k + .05, 'F');
      }
    }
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
      contacto: { nombre: a.name || p.ownerName || 'MALAVE Inmobiliaria', detalle: 'MALAVE Inmobiliaria', tel,
        foto: a.profilePhoto ? `${SITIO}/c/${encodeURIComponent(p.id)}/agente.jpg` : '' },
      link: 'https://malaveinmobiliaria.com/propiedad.html?id=' + encodeURIComponent(p.id)
    });
  }

  return { SITIO, disponible, descargar, descargarMalave, telVisible };
})();
