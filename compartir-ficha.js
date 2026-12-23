/* Compartir la ficha de una propiedad desde Clientes.
   CompartirFicha.abrir(p) muestra el link para el cliente, la ficha en PDF y el
   link para un colega de otra inmobiliaria. Son los mismos de "Compartir" en
   Propiedades (app.js): el PDF lo arma public-compartir/ficha-pdf.js y el link
   del colega lo atiende la función fichaColega. El PDF y el link del colega
   aparecen solo si esa parte está publicada.
   Usa de la página: db y showToast. */
window.CompartirFicha = (function () {
  'use strict';
  const V = '20261223a';   // la misma versión que piden app.js y propiedad.html
  let caja = null, prop = null, volverA = null, libs = null;

  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const $ = id => document.getElementById(id);
  const precio = p => (p.currency === 'UYU' ? '$U ' : 'US$ ') + Number(p.price || 0).toLocaleString('es-UY') + (p.type === 'rent' ? '/mes' : '');
  const zona = p => p.ciudad && p.departamento ? (p.ciudad === p.departamento ? p.ciudad : p.ciudad + ', ' + p.departamento) : (p.location || 'Uruguay');
  const urlCliente = p => 'https://us-central1-' + firebaseConfig.projectId + '.cloudfunctions.net/ver/' + encodeURIComponent(p.id);
  const urlColega = p => FichaPDF.SITIO + '/c/' + encodeURIComponent(p.id);
  const estado = p => p.status || 'available';
  // Las que no están en la web pública (VITRINA_FUERA en functions/index.js).
  const sePuede = p => !!p && ['archived', 'cerrado_externo'].indexOf(estado(p)) < 0;

  function cargarLibs() {
    if (libs) return libs;
    const una = src => new Promise((ok, mal) => {
      const s = document.createElement('script');
      s.src = src; s.onload = ok; s.onerror = () => mal(new Error('No se pudo cargar ' + src));
      document.head.appendChild(s);
    });
    libs = Promise.all([una('public-compartir/ficha-datos.js?v=' + V), una('public-compartir/ficha-pdf.js?v=' + V)])
      .catch(e => { libs = null; throw e; });
    return libs;
  }

  const CSS = `
    .cf-fondo{ position:fixed; inset:0; z-index:2600; display:flex; align-items:center; justify-content:center; padding:18px; background:rgba(16,29,48,.55); }
    .cf-fondo[hidden], .cf-fondo [hidden]{ display:none !important; }
    .cf-caja{ width:100%; max-width:440px; max-height:92vh; overflow-y:auto; background:#fff; border-radius:18px; padding:20px; box-sizing:border-box; }
    .cf-tit{ display:flex; align-items:center; justify-content:space-between; margin-bottom:12px; }
    .cf-tit h2{ margin:0; font-size:1.5rem; color:#16273f; }
    .cf-x{ width:38px; height:38px; border:none; border-radius:50%; background:#f1f3f6; color:#5b6472; font-size:1rem; cursor:pointer; }
    .cf-prop{ display:flex; align-items:center; gap:12px; padding:10px; border:1px solid #eceef2; border-radius:14px; background:#fafbfc; margin-bottom:18px; }
    .cf-prop img{ width:72px; height:56px; border-radius:9px; object-fit:cover; flex:none; }
    .cf-prop div{ min-width:0; font-size:.84rem; color:#5b6472; }
    .cf-prop b{ display:block; font-size:.9rem; font-weight:600; color:#16273f; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .cf-caja h3{ margin:0 0 8px; font-family:'Inter',sans-serif; font-size:.9rem; font-weight:600; color:#16273f; }
    .cf-caja p{ margin:0 0 12px; font-size:.84rem; line-height:1.45; color:#4a5565; }
    .cf-acc{ display:flex; gap:8px; }
    .cf-btn{ flex:1; display:flex; align-items:center; justify-content:center; gap:7px; min-height:44px; padding:8px 6px; box-sizing:border-box; border-radius:10px; border:1px solid #d5dae1; background:#fff; color:#16273f; font-family:inherit; font-size:.86rem; font-weight:600; cursor:pointer; text-decoration:none; white-space:nowrap; }
    .cf-btn:hover{ border-color:#16273f; }
    .cf-btn:disabled{ opacity:.7; cursor:progress; }
    .cf-btn .fa-whatsapp{ color:#1a9e4b; }
    #cfPdf{ width:100%; margin-top:8px; }
    .cf-colega{ margin-top:18px; padding:14px; border-radius:14px; background:#faf6ec; border:1px solid #efe5cd; }
    .cf-colega .cf-btn{ border-color:#d9cda9; }
    @media (max-width:560px){
      .cf-fondo{ align-items:flex-end; padding:0; }
      .cf-caja{ max-width:none; border-radius:18px 18px 0 0; padding-bottom:calc(20px + env(safe-area-inset-bottom,0px)); }
    }`;

  function armar() {
    if (caja) return;
    const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    caja = document.createElement('div');
    caja.className = 'cf-fondo'; caja.hidden = true;
    caja.innerHTML = `<div class="cf-caja" role="dialog" aria-modal="true" aria-labelledby="cfTit">
      <div class="cf-tit"><h2 id="cfTit">Compartir ficha</h2><button type="button" class="cf-x" id="cfX" aria-label="Cerrar"><i class="fas fa-times"></i></button></div>
      <div class="cf-prop" id="cfProp"></div>
      <h3>Para un cliente</h3>
      <div class="cf-acc">
        <button type="button" class="cf-btn" id="cfWa"><i class="fab fa-whatsapp"></i> WhatsApp</button>
        <button type="button" class="cf-btn" id="cfCopiar"><i class="fas fa-copy"></i> Copiar link</button>
      </div>
      <button type="button" class="cf-btn" id="cfPdf" hidden><i class="fas fa-file-pdf"></i> Descargar la ficha en PDF</button>
      <div class="cf-colega" id="cfColega" hidden>
        <h3>Para otro agente, sin tu contacto</h3>
        <p>Mandale este link a un colega de otra inmobiliaria. Él pone su nombre y su WhatsApp, y a su cliente le llega la ficha con el contacto de él.</p>
        <div class="cf-acc">
          <button type="button" class="cf-btn" id="cfColWa"><i class="fab fa-whatsapp"></i> Mandar</button>
          <button type="button" class="cf-btn" id="cfColCopiar"><i class="fas fa-copy"></i> Copiar link</button>
          <a class="cf-btn" id="cfColVer" target="_blank" rel="noopener"><i class="fas fa-eye"></i> Ver</a>
        </div>
      </div>
    </div>`;
    document.body.appendChild(caja);
    caja.addEventListener('click', e => { if (e.target === caja) cerrar(); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && !caja.hidden) cerrar(); });
    $('cfX').onclick = cerrar;
    $('cfWa').onclick = () => mandar((prop.type === 'rent' ? '🔑 EN ALQUILER: ' : '🏠 EN VENTA: ') + prop.title + '\n💰 ' + precio(prop) + '\n📍 ' + zona(prop) + '\n\n' + urlCliente(prop));
    $('cfCopiar').onclick = () => copiar(urlCliente(prop), 'Link copiado', 'Ya lo podés pegar donde quieras');
    $('cfPdf').onclick = descargar;
    $('cfColWa').onclick = () => mandar('Te paso la ficha para tu cliente: ' + prop.title + '\nPoné tu nombre y tu WhatsApp, y la compartís con tu contacto:\n' + urlColega(prop));
    $('cfColCopiar').onclick = () => copiar(urlColega(prop), 'Link para el colega copiado', 'Él pone su contacto y lo comparte con su cliente');
  }

  const mandar = texto => window.open('https://wa.me/?text=' + encodeURIComponent(texto), '_blank');
  function copiar(texto, titulo, detalle) {
    const p = navigator.clipboard ? navigator.clipboard.writeText(texto) : Promise.reject();
    p.then(() => showToast(titulo, detalle)).catch(() => { window.prompt('Copiá el link:', texto); });
  }

  async function descargar() {
    const p = prop, btn = $('cfPdf'), antes = btn.innerHTML;
    btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Armando el PDF…';
    try {
      // La copia pública y no la del CRM: así el PDF nunca lleva datos internos.
      const [v, a] = await Promise.all([db.collection('vitrina').doc(p.id).get(), p.ownerId ? db.collection('perfiles').doc(p.ownerId).get() : null]);
      if (!v.exists) throw new Error('la propiedad no está en la web');
      await FichaPDF.descargarMalave({ id: p.id, ...v.data() }, a && a.exists ? a.data() : null);
    } catch (e) {
      console.error('Ficha PDF:', e);
      showToast('No se pudo armar el PDF', 'Probá de nuevo en un momento');
    }
    btn.disabled = false; btn.innerHTML = antes;
  }

  async function abrir(p) {
    if (!sePuede(p)) return;
    armar();
    prop = p; volverA = document.activeElement;
    const foto = p.images && p.images[0];
    $('cfProp').innerHTML = (foto ? '<img src="' + esc(foto) + '" alt="">' : '') +
      '<div><b>' + esc(p.title || 'Propiedad') + '</b>' + esc(precio(p)) + ' · ' + esc(zona(p)) + '</div>';
    $('cfPdf').hidden = true; $('cfColega').hidden = true;
    caja.hidden = false; $('cfX').focus();
    try {
      await cargarLibs();
      const hay = await FichaPDF.disponible();
      if (prop !== p) return;   // ya se abrió otra
      $('cfPdf').hidden = !hay;
      // Para colegas, solo mientras está en el mercado (igual que la función).
      $('cfColega').hidden = !hay || ['available', 'reserved'].indexOf(estado(p)) < 0;
      $('cfColVer').href = urlColega(p);
    } catch (e) { console.warn('Ficha PDF:', e && e.message); }
  }
  function cerrar() {
    caja.hidden = true;
    if (volverA && volverA.isConnected) volverA.focus();
  }

  return { abrir, sePuede };
})();
