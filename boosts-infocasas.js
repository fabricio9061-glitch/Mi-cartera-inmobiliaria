/* ==========================================================================
   BOOSTS DE INFOCASAS — lo que ve el agente
   --------------------------------------------------------------------------
   La Dirección le asigna a un agente (en general un Agente Asociado) un paquete
   de boosts de InfoCasas desde admin.html > Equipo > ⋮ > Boosts de InfoCasas:
   Destacado Black, Destacado Gold, Asciende tu anuncio y Etiquetas.
     boostsIC/{uid}       cupos (cuántos le dieron) y usados (cuántos se aprobaron)
     pedidosBoostIC/{id}  el agente pide un boost para UNA propiedad suya; la
                          Dirección lo aprueba (suma un usado) o lo rechaza.
   El boost se aplica a mano en InfoCasas. Las reglas (firestore.rules) no dejan
   pedir sobre una propiedad ajena ni pedir si no le quedan.
   Un Destacado Black o Gold aprobado pasa a "Activo en InfoCasas" cuando el
   servidor ve ese destacado en el aviso (aplicadoAt) y a "Terminó" cuando deja
   de verse (terminadoAt). Lo marca functions/ic-destacados.js.
   Este archivo lo carga index.html DESPUÉS de app.js: usa sus globales
   (properties, showToast, closeSideMenu, mvEsc) cuando están.
   ========================================================================== */
(function () {
  'use strict';
  var TIPOS = [
    { k: 'black',    t: 'Destacado Black',     d: 'El aviso más visible, arriba de todo',     i: 'fa-crown' },
    { k: 'gold',     t: 'Destacado Gold',      d: 'Destacado por encima de los comunes',      i: 'fa-star' },
    { k: 'asciende', t: 'Asciende tu anuncio', d: 'Vuelve a subir el aviso en los resultados', i: 'fa-arrow-up' },
    { k: 'etiqueta', t: 'Etiqueta',            d: 'Un cartel en la foto, como "Oportunidad"',  i: 'fa-tag' }
  ];
  function tipo(k) { for (var i = 0; i < TIPOS.length; i++) if (TIPOS[i].k === k) return TIPOS[i]; return { k: k, t: k, i: 'fa-bolt', d: '' }; }
  var EN_JUEGO = ['available', 'reserved', 'tasacion', 'tasado'];

  var db = firebase.firestore();
  var uid = null, paquete = null, pedidos = [], unsubs = [];

  function esc(s) {
    if (typeof mvEsc === 'function') return mvEsc(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  }
  // Para meter un dato dentro de onclick="fn('…')". Ahí esc() no alcanza: el navegador
  // vuelve a convertir &#39; en comilla antes de correr el código, y un nombre como
  // D'Angelo lo rompe. Acá todo lo raro va como \uXXXX, que queda siempre como texto.
  function escJ(s){ return String(s==null?'':s).replace(/[^\w .:,|\/@-]/g, c => '\\u'+('000'+c.charCodeAt(0).toString(16)).slice(-4)); }
  function aviso(t, m, i) { if (typeof showToast === 'function') showToast(t, m, i || 'fa-rocket'); else alert(t + '\n' + m); }
  function num(o, k) { return Math.max(0, Number((o || {})[k]) || 0); }
  function asignados(k) { return num(paquete && paquete.cupos, k); }
  function usados(k) { return num(paquete && paquete.usados, k); }
  function pendientes(k) { return pedidos.filter(function (p) { return p.estado === 'pendiente' && p.tipo === k; }).length; }
  // Lo que puede pedir todavía: lo que le dieron, menos lo aprobado y lo que ya pidió.
  function libres(k) { return Math.max(0, asignados(k) - usados(k) - pendientes(k)); }
  function tieneBoosts() { return TIPOS.some(function (x) { return asignados(x.k) > 0; }); }
  function misPropiedades() {
    var lista = (typeof properties !== 'undefined' && Array.isArray(properties)) ? properties : [];
    return lista.filter(function (p) { return p && p.ownerId === uid && EN_JUEGO.indexOf(p.status || 'available') >= 0; });
  }
  function hace(iso) {
    var d = Math.floor((Date.now() - new Date(iso)) / 86400000);
    if (isNaN(d)) return '';
    return d <= 0 ? 'hoy' : d === 1 ? 'ayer' : 'hace ' + d + ' días';
  }
  function dia(iso) {
    var d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleDateString('es-UY', { day: 'numeric', month: 'short' }).replace('.', '');
  }
  // Cómo va el pedido: [texto, color, detalle]. Black y Gold se comprueban en InfoCasas.
  function estadoDe(p) {
    if (p.estado === 'aprobado' && p.terminadoAt) return ['Terminó', 'gris', 'Estuvo activo' + (p.aplicadoAt ? ' del ' + dia(p.aplicadoAt) : '') + ' al ' + dia(p.terminadoAt)];
    if (p.estado === 'aprobado' && p.aplicadoAt) return ['Activo en InfoCasas', 'ok', 'Desde el ' + dia(p.aplicadoAt)];
    if (p.estado === 'aprobado' && (p.tipo === 'black' || p.tipo === 'gold')) return ['Aprobado', 'ok', 'Todavía no se ve en InfoCasas'];
    return ({ pendiente: ['Por aprobar', 'warn'], aprobado: ['Aprobado', 'ok'], rechazado: ['Rechazado', 'mal'], cancelado: ['Cancelado', 'gris'] })[p.estado] || [p.estado, 'gris'];
  }

  function cortar() { unsubs.forEach(function (f) { try { f(); } catch (e) { } }); unsubs = []; paquete = null; pedidos = []; }
  firebase.auth().onAuthStateChanged(function (u) {
    cortar();
    uid = u ? u.uid : null;
    pintarMenu();
    if (!uid) return;
    unsubs.push(db.collection('boostsIC').doc(uid).onSnapshot(function (d) {
      paquete = d.exists ? (d.data() || {}) : null;
      pintarMenu(); repintarModal();
    }, function () { paquete = null; pintarMenu(); }));
    unsubs.push(db.collection('pedidosBoostIC').where('agenteUid', '==', uid).onSnapshot(function (s) {
      var antes = {};
      pedidos.forEach(function (p) { antes[p._id] = p.estado; });
      var primera = !pedidos.length && !Object.keys(antes).length;
      pedidos = s.docs.map(function (d) { return Object.assign({ _id: d.id }, d.data()); })
        .sort(function (a, b) { return String(b.creadoAt || '').localeCompare(String(a.creadoAt || '')); });
      // Aviso cuando la Dirección responde con la página abierta.
      if (!primera) pedidos.forEach(function (p) {
        if (antes[p._id] === 'pendiente' && p.estado === 'aprobado') aviso('Boost aprobado', tipo(p.tipo).t + ' para "' + (p.propertyTitle || 'tu propiedad') + '"', 'fa-circle-check');
        if (antes[p._id] === 'pendiente' && p.estado === 'rechazado') aviso('Boost rechazado', tipo(p.tipo).t + (p.motivo ? ': ' + p.motivo : ''), 'fa-circle-xmark');
      });
      pintarMenu(); repintarModal();
    }, function () { }));
  });

  // ---- Bloque en el menú lateral ----
  function pintarMenu() {
    var el = document.getElementById('mvBoosts');
    if (!el) return;
    if (!uid || !tieneBoosts()) { el.classList.add('hidden'); el.innerHTML = ''; return; }
    var pend = pedidos.filter(function (p) { return p.estado === 'pendiente'; }).length;
    el.classList.remove('hidden');
    el.innerHTML = '<div class="mv-plan-top"><span class="mv-tira-cap"><i class="fas fa-rocket"></i> Boosts de InfoCasas</span>' +
      (pend ? '<span class="mvb-pend">' + pend + ' por aprobar</span>' : '') + '</div>' +
      '<div class="mvb-grid">' + TIPOS.map(function (x) {
        return '<div class="mvb-c" title="' + esc(x.t + ': te quedan ' + libres(x.k) + ' de ' + asignados(x.k)) + '"><b>' + libres(x.k) +
          '<small>/' + asignados(x.k) + '</small></b><span>' + esc(x.t.replace('Destacado ', '').replace(' tu anuncio', '')) + '</span></div>';
      }).join('') + '</div>' +
      '<button type="button" class="mvb-btn" onclick="BoostsIC.abrir()"><i class="fas fa-rocket"></i> Pedir un boost</button>';
  }

  // ---- Modal para pedir ----
  var _propSel = '', _tipoSel = '';
  function abrir(propertyId) {
    if (typeof closeSideMenu === 'function') closeSideMenu();
    if (!tieneBoosts()) { aviso('Sin boosts', 'Todavía no tenés boosts de InfoCasas asignados. Pedíselos a la Dirección.', 'fa-circle-info'); return; }
    _propSel = propertyId || '';
    _tipoSel = '';
    estilos();
    var w = document.getElementById('bicOverlay');
    if (!w) {
      w = document.createElement('div');
      w.id = 'bicOverlay';
      w.className = 'bic-ov';
      w.addEventListener('click', function (e) { if (e.target === w) cerrar(); });
      document.body.appendChild(w);
      document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && document.getElementById('bicOverlay')) cerrar(); });
    }
    repintarModal();
  }
  function cerrar() { var w = document.getElementById('bicOverlay'); if (w) w.remove(); }
  function repintarModal() {
    var w = document.getElementById('bicOverlay');
    if (!w) return;
    var nota = (document.getElementById('bicNota') || {}).value || '';
    var props = misPropiedades();
    if (_propSel && !props.some(function (p) { return p.id === _propSel; })) _propSel = '';
    if (_tipoSel && !libres(_tipoSel)) _tipoSel = '';
    var opts = '<option value="">Elegí la propiedad…</option>' + props.map(function (p) {
      return '<option value="' + esc(p.id) + '"' + (p.id === _propSel ? ' selected' : '') + '>' + esc((p.title || 'Sin título') + (p.codigo ? ' · ' + p.codigo : '')) + '</option>';
    }).join('');
    var tarjetas = TIPOS.map(function (x) {
      var l = libres(x.k), a = asignados(x.k);
      if (!a) return '';
      return '<button type="button" class="bic-t' + (_tipoSel === x.k ? ' on' : '') + '"' + (l ? '' : ' disabled') + ' onclick="BoostsIC._tipo(\'' + x.k + '\')">' +
        '<i class="fas ' + x.i + ' bic-ic bic-' + x.k + '"></i><span class="bic-tx"><b>' + esc(x.t) + '</b><small>' + esc(x.d) + '</small></span>' +
        '<span class="bic-n">' + (l ? 'Te quedan <b>' + l + '</b>' : 'No te quedan') + '</span></button>';
    }).join('');
    var hist = pedidos.slice(0, 15).map(function (p) {
      var x = tipo(p.tipo);
      var e = estadoDe(p);
      return '<div class="bic-p"><i class="fas ' + x.i + ' bic-ic bic-' + esc(p.tipo) + '"></i><div class="bic-tx"><b>' + esc(x.t) + '</b>' +
        '<small>' + esc(p.propertyTitle || 'Propiedad') + (p.creadoAt ? ' · ' + hace(p.creadoAt) : '') + '</small>' +
        (e[2] ? '<small>' + esc(e[2]) + '</small>' : '') +
        (p.motivo ? '<small class="bic-mot">' + esc(p.motivo) + '</small>' : '') + '</div>' +
        '<span class="bic-e ' + e[1] + '">' + esc(e[0]) + '</span>' +
        (p.estado === 'pendiente' ? '<button type="button" class="bic-x" title="Cancelar el pedido" onclick="BoostsIC._cancelar(\'' + escJ(p._id) + '\')"><i class="fas fa-xmark"></i></button>' : '') +
        '</div>';
    }).join('');
    var hayLibres = TIPOS.some(function (x) { return libres(x.k) > 0; });
    w.innerHTML = '<div class="bic-box" role="dialog" aria-modal="true" aria-labelledby="bicTit">' +
      '<div class="bic-h"><i class="fas fa-rocket"></i><b id="bicTit">Boosts de InfoCasas</b><button type="button" class="bic-cerrar" onclick="BoostsIC.cerrar()" aria-label="Cerrar"><i class="fas fa-xmark"></i></button></div>' +
      '<div class="bic-b">' +
      (props.length ? '' : '<p class="bic-aviso">No tenés propiedades publicadas. Subí una para poder pedir un boost.</p>') +
      '<label class="bic-l">Propiedad</label><select id="bicProp" onchange="BoostsIC._prop(this.value)">' + opts + '</select>' +
      '<label class="bic-l">Qué boost</label>' + (hayLibres ? '' : '<p class="bic-aviso">Ya pediste o usaste todos tus boosts. Si necesitás más, hablalo con la Dirección.</p>') +
      '<div class="bic-tipos">' + tarjetas + '</div>' +
      '<label class="bic-l" for="bicNota">' + (_tipoSel === 'etiqueta' ? 'Qué etiqueta querés' : 'Nota para la Dirección (opcional)') + '</label>' +
      '<input id="bicNota" maxlength="200" placeholder="' + (_tipoSel === 'etiqueta' ? 'Ej.: Oportunidad, Bajó de precio, A estrenar' : 'Ej.: es para el fin de semana') + '" value="' + esc(nota) + '">' +
      '<button type="button" class="bic-enviar" id="bicEnviar" onclick="BoostsIC._enviar()"' + (_propSel && _tipoSel ? '' : ' disabled') + '><i class="fas fa-paper-plane"></i> Pedir boost</button>' +
      '<p class="bic-pie">La Dirección lo aprueba y lo aplica en InfoCasas. Al aprobarse se descuenta de tu paquete.</p>' +
      (hist ? '<div class="bic-sub">Mis pedidos</div><div class="bic-hist">' + hist + '</div>' : '') +
      '</div></div>';
  }

  async function enviar() {
    var p = misPropiedades().filter(function (x) { return x.id === _propSel; })[0];
    if (!p || !_tipoSel) return;
    if (!libres(_tipoSel)) { aviso('No te quedan', 'Ya pediste todos los de este tipo.', 'fa-circle-exclamation'); return; }
    var nota = ((document.getElementById('bicNota') || {}).value || '').trim().slice(0, 200);
    if (_tipoSel === 'etiqueta' && !nota) { aviso('Falta la etiqueta', 'Escribí qué etiqueta querés en el aviso.', 'fa-circle-exclamation'); document.getElementById('bicNota')?.focus(); return; }
    var b = document.getElementById('bicEnviar'); if (b) { b.disabled = true; b.textContent = 'Enviando...'; }
    var perfil = (typeof userProfile !== 'undefined' && userProfile) || {};
    try {
      await db.collection('pedidosBoostIC').add({
        agenteUid: uid,
        agenteNombre: String(perfil.name || (firebase.auth().currentUser || {}).email || '').slice(0, 80),
        propertyId: p.id,
        propertyTitle: String(p.title || '').slice(0, 160),
        tipo: _tipoSel,
        nota: nota,
        estado: 'pendiente',
        creadoAt: new Date().toISOString()
      });
      aviso('Pedido enviado', tipo(_tipoSel).t + ' para "' + (p.title || 'tu propiedad') + '". Te avisamos cuando se apruebe.', 'fa-paper-plane');
      _tipoSel = ''; var n = document.getElementById('bicNota'); if (n) n.value = '';
      repintarModal();
    } catch (e) {
      console.error('pedido boost:', e);
      aviso('No se pudo enviar', e && e.code === 'permission-denied' ? 'No te quedan boosts de ese tipo o la propiedad no es tuya.' : 'Probá de nuevo en un rato.', 'fa-circle-exclamation');
      repintarModal();
    }
  }
  async function cancelar(id) {
    if (!confirm('¿Cancelar este pedido?')) return;
    try { await db.collection('pedidosBoostIC').doc(id).update({ estado: 'cancelado', resueltoAt: new Date().toISOString() }); }
    catch (e) { console.error(e); aviso('No se pudo cancelar', 'Puede que ya lo hayan resuelto.', 'fa-circle-exclamation'); }
  }

  function estilos() {
    if (document.getElementById('bicCss')) return;
    var s = document.createElement('style');
    s.id = 'bicCss';
    s.textContent =
      '.bic-ov{position:fixed;inset:0;background:rgba(12,22,38,.55);z-index:4000;display:flex;align-items:center;justify-content:center;padding:16px}' +
      '.bic-box{background:#fff;color:#16273f;width:100%;max-width:470px;max-height:92vh;border-radius:18px;display:flex;flex-direction:column;box-shadow:0 24px 60px rgba(10,20,35,.3);font-family:inherit}' +
      '.bic-h{display:flex;align-items:center;gap:10px;padding:16px 18px;border-bottom:1px solid #eceff3}' +
      '.bic-h>i{color:#C9A227}.bic-h b{flex:1;font-size:1.05rem}' +
      '.bic-cerrar{border:none;background:#f2f4f7;width:34px;height:34px;border-radius:50%;cursor:pointer;color:#16273f}' +
      '.bic-b{overflow-y:auto;padding:16px 18px 20px}' +
      '.bic-l{display:block;font-size:.72rem;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:#7b828c;margin:14px 0 6px}' +
      '.bic-l:first-of-type{margin-top:0}' +
      '.bic-b select,.bic-b input{width:100%;box-sizing:border-box;padding:11px 12px;border:1px solid #dfe3e8;border-radius:10px;font-family:inherit;font-size:.93rem;color:#16273f;background:#fff}' +
      '.bic-tipos{display:flex;flex-direction:column;gap:8px}' +
      '.bic-t{display:flex;align-items:center;gap:11px;text-align:left;border:1.5px solid #e3e6ea;background:#fff;border-radius:12px;padding:10px 12px;cursor:pointer;font-family:inherit;color:#16273f}' +
      '.bic-t.on{border-color:#C9A227;background:#fffaeb;box-shadow:0 0 0 3px rgba(201,162,39,.15)}' +
      '.bic-t:disabled{opacity:.45;cursor:default}' +
      '.bic-ic{width:32px;height:32px;border-radius:9px;display:inline-flex;align-items:center;justify-content:center;flex:none;color:#fff;font-size:.85rem;background:#8a8f96}' +
      '.bic-black{background:#111}.bic-gold{background:#C9A227}.bic-asciende{background:#15a05a}.bic-etiqueta{background:#6b4fa0}' +
      '.bic-tx{flex:1;min-width:0}.bic-tx b{display:block;font-size:.9rem}.bic-tx small{display:block;font-size:.76rem;color:#7b828c;margin-top:1px}' +
      '.bic-mot{font-style:italic}' +
      '.bic-n{flex:none;font-size:.76rem;color:#7b828c}.bic-n b{color:#16273f;font-size:.95rem}' +
      '.bic-enviar{width:100%;margin-top:16px;border:none;border-radius:12px;padding:13px;background:#16273f;color:#fff;font-weight:700;font-size:.95rem;cursor:pointer;font-family:inherit}' +
      '.bic-enviar:disabled{opacity:.45;cursor:default}' +
      '.bic-pie{font-size:.76rem;color:#7b828c;margin:9px 0 0;line-height:1.45;text-align:center}' +
      '.bic-aviso{font-size:.84rem;background:#fff7ed;color:#9a3412;border-radius:10px;padding:9px 12px;margin:0 0 10px}' +
      '.bic-sub{margin:22px 0 8px;font-size:.72rem;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:#7b828c}' +
      '.bic-hist{border:1px solid #eceff3;border-radius:12px;overflow:hidden}' +
      '.bic-p{display:flex;align-items:center;gap:10px;padding:10px 12px;border-bottom:1px solid #f1f3f6}.bic-p:last-child{border-bottom:none}' +
      '.bic-e{flex:none;font-size:.68rem;font-weight:700;padding:3px 9px;border-radius:99px;background:#f2f4f7;color:#7b828c}' +
      '.bic-e.warn{background:#fffbeb;color:#d97706}.bic-e.ok{background:#ecfdf3;color:#15a05a}.bic-e.mal{background:#fef2f2;color:#c0392b}' +
      '.bic-x{border:none;background:none;color:#a8adb4;cursor:pointer;width:28px;height:28px;border-radius:8px}.bic-x:hover{background:#f2f4f7;color:#c0392b}' +
      '@media (max-width:640px){.bic-ov{align-items:flex-end;padding:0}.bic-box{border-radius:18px 18px 0 0;max-height:94vh}}';
    document.head.appendChild(s);
  }

  window.BoostsIC = {
    abrir: abrir,
    cerrar: cerrar,
    tieneBoosts: function () { return !!uid && tieneBoosts(); },
    _tipo: function (k) { _tipoSel = k; repintarModal(); },
    _prop: function (v) { _propSel = v; repintarModal(); },
    _enviar: enviar,
    _cancelar: cancelar
  };
})();
