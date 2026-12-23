/* ============================================================================
 * colega.js: la ficha que comparte un agente de OTRA inmobiliaria.
 *
 *   /c/<id>                    el colega pone su contacto y arma su link
 *   /c/<id>?n=…&t=…&i=…        lo que ve su cliente, con el contacto del colega
 *
 * Los datos ya vienen sin nombres, teléfonos ni marca de MALAVE desde el
 * servidor (functions/ficha-colega.js): acá no hay nada que esconder.
 * ==========================================================================*/
(function () {
  'use strict';
  const p = window.FICHA_COLEGA, app = document.getElementById('app');
  const D = window.FichaDatos;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  if (!p) {
    app.innerHTML = '<div class="nada"><i class="fas fa-house-circle-exclamation"></i><h1>Propiedad no disponible</h1><p>Esta propiedad ya no está en el mercado o el link está mal copiado.</p></div>';
    return;
  }

  const q = new URLSearchParams(location.search);
  const corto = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const deLink = { nombre: corto(q.get('n'), 60), tel: corto(q.get('t'), 30), detalle: corto(q.get('i'), 60) };
  const esCliente = !!(deLink.nombre && D.waNum(deLink.tel));
  const alq = p.type === 'rent';
  const lugar = D.getLocationString(p);
  const precio = Number(p.price) > 0 ? D.formatPrice(p.price, p.currency || 'USD') : 'Precio a consultar';
  const porMes = alq && Number(p.price) > 0;
  const fotos = p.images || [];

  // ===== La ficha =====
  function htmlFicha() {
    const filas = D.datosTabla(p), grupos = D.comodidades(p), cond = alq ? D.condicionesAlquiler(p) : [];
    if (cond.length) grupos['Condiciones del alquiler'] = cond;
    const chips = Object.keys(grupos).map(g => `<h3>${esc(g)}</h3><div class="chips">${grupos[g].map(x => `<span><i class="fas fa-check"></i> ${esc(x)}</span>`).join('')}</div>`).join('');
    return `
      ${fotos.length ? `<section class="fotos" aria-label="Fotos de la propiedad">
        <div class="carril" id="carril">${fotos.map((f, i) => `<button type="button" data-foto="${i}" aria-label="Ver foto ${i + 1} de ${fotos.length}"><img src="${esc(f)}" alt="Foto ${i + 1} de ${fotos.length}" ${i > 1 ? 'loading="lazy"' : ''}></button>`).join('')}</div>
        ${fotos.length > 1 ? `<button type="button" class="paso ant" data-paso="-1" aria-label="Foto anterior"><i class="fas fa-chevron-left"></i></button>
        <button type="button" class="paso sig" data-paso="1" aria-label="Foto siguiente"><i class="fas fa-chevron-right"></i></button>
        <div class="cuenta" id="cuenta">1 / ${fotos.length}</div>` : ''}
      </section>` : ''}
      <div class="ojo">${esc((D.NOMBRE_TIPO[p.realEstateType] || 'Propiedad') + ' en ' + (alq ? 'alquiler' : 'venta'))}${p.status === 'reserved' ? ' · Reservada' : ''}</div>
      <h1>${esc(p.title)}</h1>
      <div class="lugar"><i class="fas fa-location-dot"></i> ${esc(lugar)}</div>
      <div class="precio">${esc(precio)}${porMes ? ' <span>/mes</span>' : ''}</div>
      ${p.commonExpenses ? `<div class="gastos">Gastos comunes: <b>${esc(D.formatPrice(p.commonExpenses, p.commonExpensesCurrency === 'USD' ? 'USD' : 'UYU'))}</b></div>` : ''}
      <ul class="claves">${D.datosClave(p).map(([ic, v, l]) => `<li><i class="fas ${ic}"></i><div><b>${esc(v)}</b><small>${esc(l)}</small></div></li>`).join('')}</ul>
      ${p.description ? `<section><h2>Descripción</h2><div class="desc">${esc(p.description)}</div></section>` : ''}
      ${filas.length ? `<section><h2>Características</h2><dl>${filas.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl></section>` : ''}
      ${chips ? `<section><h2>Comodidades</h2>${chips}</section>` : ''}
      ${p.ubicacion ? '<section id="ubic"><h2>Ubicación</h2><div id="mapa"></div><p class="nota">La zona marcada es aproximada.</p></section>' : ''}`;
  }

  function linkPara(c) {
    const s = new URLSearchParams({ n: c.nombre, t: c.tel });
    if (c.detalle) s.set('i', c.detalle);
    return `${location.origin}/c/${encodeURIComponent(p.id)}?${s}`;
  }

  // ===== PDF =====
  async function bajarPDF(btn, c) {
    if (btn.disabled) return;
    const antes = btn.innerHTML;
    btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Armando el PDF…';
    try { await FichaPDF.descargar({ p, fotos, contacto: c, link: linkPara(c) }); }
    catch (e) { console.error('PDF:', e); avisar('No se pudo armar el PDF. Probá de nuevo.'); }
    btn.disabled = false; btn.innerHTML = antes;
  }

  // ===== Lo que ve el cliente del colega =====
  function vistaCliente(c) {
    const wa = `https://wa.me/${D.waNum(c.tel)}?text=${encodeURIComponent(`Hola ${c.nombre.split(' ')[0]}, me interesa esta propiedad: ${p.title} - ${precio}${porMes ? ' por mes' : ''} en ${lugar}\n${linkPara(c)}`)}`;
    app.innerHTML = `
      <header><div class="ancho"><strong>${esc(c.detalle || c.nombre)}</strong></div></header>
      <main class="ancho dos"><article>${htmlFicha()}</article>
        <aside><div class="tarjeta">
          <div class="agente"><span class="inicial">${esc(c.nombre.charAt(0).toUpperCase())}</span><div><b>${esc(c.nombre)}</b><small>${esc(c.detalle || 'Agente inmobiliario')}</small></div></div>
          <a class="btn wa" href="${esc(wa)}" target="_blank" rel="noopener"><i class="fab fa-whatsapp"></i> Consultar por WhatsApp</a>
          <button type="button" class="btn sec" id="pdf"><i class="fas fa-file-pdf"></i> Descargar en PDF</button>
        </div></aside></main>
      <div class="barra"><div><b>${esc(precio)}</b><small>${esc(lugar)}</small></div><a class="btn wa" href="${esc(wa)}" target="_blank" rel="noopener"><i class="fab fa-whatsapp"></i> Consultar</a></div>`;
    document.body.classList.add('cliente');
    document.getElementById('pdf').addEventListener('click', (e) => bajarPDF(e.currentTarget, c));
  }

  // ===== El colega arma su link =====
  function vistaColega() {
    let g = {};
    try { g = JSON.parse(localStorage.getItem('colega') || '{}') || {}; } catch (e) { /* sin almacenamiento */ }
    app.innerHTML = `
      <main class="ancho dos"><article><div class="previa"><i class="fas fa-eye"></i> Así la va a ver tu cliente, con tu contacto</div>${htmlFicha()}</article>
        <aside><form class="tarjeta" id="form" novalidate>
          <h2>Compartila con tu contacto</h2>
          <p class="ayuda">Poné tus datos y te armamos un link y un PDF. Tu cliente te escribe solo a vos.</p>
          <label>Tu nombre<input id="fn" maxlength="60" autocomplete="name" value="${esc(g.nombre)}"></label>
          <label>Tu WhatsApp<input id="ft" maxlength="30" type="tel" inputmode="tel" autocomplete="tel" placeholder="099 123 456" value="${esc(g.tel)}"></label>
          <label>Tu inmobiliaria <small>(opcional)</small><input id="fi" maxlength="60" autocomplete="organization" value="${esc(g.detalle)}"></label>
          <p class="error" id="error" role="alert" hidden></p>
          <button class="btn pri" type="submit">Crear mi link</button>
          <div id="listo" hidden></div>
        </form></aside></main>`;
    const form = document.getElementById('form'), listo = document.getElementById('listo'), error = document.getElementById('error');
    // Si cambia un dato, el link armado ya no sirve: hay que crearlo otra vez.
    form.addEventListener('input', () => { listo.hidden = true; listo.innerHTML = ''; error.hidden = true; });
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const c = { nombre: corto(document.getElementById('fn').value, 60), tel: corto(document.getElementById('ft').value, 30), detalle: corto(document.getElementById('fi').value, 60) };
      const falta = !c.nombre ? ['fn', 'Escribí tu nombre.'] : !D.waNum(c.tel) ? ['ft', 'Revisá el WhatsApp. Por ejemplo: 099 123 456.'] : null;
      if (falta) { error.textContent = falta[1]; error.hidden = false; document.getElementById(falta[0]).focus(); return; }
      try { localStorage.setItem('colega', JSON.stringify(c)); } catch (x) { /* sin almacenamiento */ }
      const url = linkPara(c);
      const texto = `${p.title}\n${precio}${porMes ? ' por mes' : ''} · ${lugar}\n${url}`;
      listo.innerHTML = `
        <div class="ok"><i class="fas fa-circle-check"></i> Listo. Las consultas van a <span>${esc(FichaPDF.telVisible(c.tel))}</span></div>
        <a class="btn wa" href="https://wa.me/?text=${encodeURIComponent(texto)}" target="_blank" rel="noopener"><i class="fab fa-whatsapp"></i> Mandar por WhatsApp</a>
        <button type="button" class="btn sec" id="copiar"><i class="fas fa-link"></i> Copiar mi link</button>
        <button type="button" class="btn sec" id="pdf"><i class="fas fa-file-pdf"></i> Descargar en PDF</button>
        <a class="ver" href="${esc(url)}" target="_blank" rel="noopener">Ver cómo le llega a mi cliente</a>`;
      listo.hidden = false;
      listo.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      document.getElementById('pdf').addEventListener('click', (ev) => bajarPDF(ev.currentTarget, c));
      document.getElementById('copiar').addEventListener('click', () => {
        const copia = navigator.clipboard ? navigator.clipboard.writeText(url) : Promise.reject();
        copia.then(() => avisar('Link copiado')).catch(() => window.prompt('Copiá el link:', url));
      });
    });
  }

  function avisar(t) {
    let el = document.getElementById('aviso');
    if (!el) { el = document.createElement('div'); el.id = 'aviso'; el.setAttribute('role', 'status'); document.body.appendChild(el); }
    el.textContent = t; el.classList.add('ver');
    clearTimeout(avisar.t); avisar.t = setTimeout(() => el.classList.remove('ver'), 2800);
  }

  // ===== Fotos =====
  function prepararFotos() {
    const carril = document.getElementById('carril');
    if (!carril) return;
    const n = fotos.length, cuenta = document.getElementById('cuenta');
    const actual = () => Math.round(carril.scrollLeft / Math.max(1, carril.clientWidth));
    const ir = (d) => carril.scrollTo({ left: ((actual() + d + n) % n) * carril.clientWidth, behavior: 'smooth' });
    carril.addEventListener('scroll', () => { if (cuenta) cuenta.textContent = `${Math.min(n, actual() + 1)} / ${n}`; }, { passive: true });
    document.querySelectorAll('[data-paso]').forEach(b => b.addEventListener('click', () => ir(Number(b.dataset.paso))));
    // Al tocar una foto se ve entera, en pantalla completa.
    carril.addEventListener('click', (e) => {
      const b = e.target.closest('[data-foto]');
      if (!b) return;
      let i = Number(b.dataset.foto);
      const v = document.createElement('div');
      v.className = 'visor';
      v.innerHTML = '<img alt=""><button type="button" class="cerrar" aria-label="Cerrar"><i class="fas fa-xmark"></i></button>' +
        (n > 1 ? '<button type="button" class="paso ant" aria-label="Foto anterior"><i class="fas fa-chevron-left"></i></button><button type="button" class="paso sig" aria-label="Foto siguiente"><i class="fas fa-chevron-right"></i></button>' : '');
      const poner = (d) => { i = (i + d + n) % n; v.querySelector('img').src = fotos[i]; };
      const teclas = (ev) => { if (ev.key === 'Escape') cerrar(); else if (ev.key === 'ArrowRight') poner(1); else if (ev.key === 'ArrowLeft') poner(-1); };
      const cerrar = () => { v.remove(); document.removeEventListener('keydown', teclas); b.focus(); };
      v.addEventListener('click', (ev) => { const x = ev.target.closest('button'); if (x && x.classList.contains('ant')) poner(-1); else if (x && x.classList.contains('sig')) poner(1); else cerrar(); });
      document.addEventListener('keydown', teclas);
      poner(0); document.body.appendChild(v); v.querySelector('.cerrar').focus();
    });
  }

  // ===== Mapa: solo la zona, nunca el punto =====
  function prepararMapa() {
    const sec = document.getElementById('ubic');
    if (!sec) return;
    const arrancar = () => {
      const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
      document.head.appendChild(css);
      const s = document.createElement('script'); s.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
      s.onerror = () => { sec.hidden = true; };
      s.onload = () => {
        const c = [p.ubicacion.lat, p.ubicacion.lng];
        const m = L.map('mapa', { scrollWheelZoom: false, dragging: !L.Browser.mobile }).setView(c, 14);
        // OpenStreetMap no entrega el mapa si la página no dice de dónde viene.
        L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 16, attribution: '&copy; OpenStreetMap', referrerPolicy: 'origin' }).addTo(m);
        L.circle(c, { radius: 350, color: '#16273f', weight: 1.5, fillOpacity: .13, interactive: false }).addTo(m);
      };
      document.head.appendChild(s);
    };
    if (!('IntersectionObserver' in window)) { arrancar(); return; }
    const io = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) { io.disconnect(); arrancar(); } }, { rootMargin: '300px 0px' });
    io.observe(sec);
  }

  if (esCliente) vistaCliente(deLink); else vistaColega();
  prepararFotos();
  prepararMapa();
})();
