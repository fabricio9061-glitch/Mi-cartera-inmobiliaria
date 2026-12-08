/* ==========================================================================
   TOP DE AGENTES — en la portada, solo para el equipo
   --------------------------------------------------------------------------
   Con sesión de un agente de MALAVE (no un Agente Asociado ni el público),
   la portada muestra tres tarjetas debajo de los números:
     · quién lidera en ventas este mes
     · quién lidera en alquileres este mes
     · en qué puesto está el agente que mira
   y "Ver el top completo" abre la lista entera, por mes o por año.
   Cuenta los cierres CONFIRMADOS, igual que Rentabilidad: el actual de cada
   propiedad (cierreConfirmado) y los que pasaron al historial
   (cierresAnteriores). Cada cierre es del agente que cerró (cierre.agenteUid;
   si no está, el dueño de la propiedad) y cuenta en el mes de su fecha.
   Las propiedades de Agentes Asociados no entran (no son de MALAVE).
   Este archivo lo carga index.html DESPUÉS de app.js: usa sus globales
   (allUsers, mvEsc, safeUrl) cuando están.
   ========================================================================== */
(function () {
  'use strict';
  var MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto',
    'septiembre', 'octubre', 'noviembre', 'diciembre'];
  var db = firebase.firestore();
  var uid = null, cierres = null, cargando = null, periodo = 'mes', pestania = 'venta';

  function esc(s) {
    if (typeof mvEsc === 'function') return mvEsc(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; });
  }
  function urlSegura(u) {
    if (typeof safeUrl === 'function') return safeUrl(u);
    var s = String(u == null ? '' : u).trim();
    return /^https?:\/\/[^\s'"<>\\]+$/i.test(s) ? s : '';
  }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function mesHoy() { var d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1); }
  function mesDeFecha(f) {
    var s = String(f || ''), m = s.match(/^(\d{4})-(\d{2})/);
    if (m) return m[1] + '-' + m[2];
    var d = new Date(s);
    return isNaN(d) ? '' : d.getFullYear() + '-' + pad(d.getMonth() + 1);
  }
  function nombreMes(m) { return MESES[Number(m.slice(5, 7)) - 1] || ''; }
  function plural(n, tipo) { return n + ' ' + (tipo === 'venta' ? (n === 1 ? 'venta' : 'ventas') : (n === 1 ? 'alquiler' : 'alquileres')); }

  // ---------- Datos ----------
  function cierresDe(p) {
    var l = [], vistos = {};
    var sumar = function (c) {
      if (!c || typeof c !== 'object') return;
      var k = String(c.registradoEl || '');
      if (k && vistos[k]) return;
      if (k) vistos[k] = 1;
      l.push(c);
    };
    if (p.cierreConfirmado === true) sumar(p.cierre);
    if (Array.isArray(p.cierresAnteriores)) p.cierresAnteriores.forEach(sumar);
    return l;
  }
  function cargar() {
    if (cargando) return cargando;
    cargando = Promise.all([
      db.collection('properties').where('cierreConfirmado', '==', true).get(),
      db.collection('properties').where('tieneCierresAnteriores', '==', true).get().catch(function () { return null; })
    ]).then(function (r) {
      var props = {};
      [r[0], r[1]].forEach(function (snap) {
        if (snap) snap.forEach(function (d) { var p = d.data() || {}; if (p.asociado !== true) props[d.id] = p; });
      });
      cierres = [];
      Object.keys(props).forEach(function (id) {
        var p = props[id];
        cierresDe(p).forEach(function (c) {
          var quien = c.agenteUid || p.ownerId || '';
          var mes = mesDeFecha(c.fecha);
          if (!quien || !mes) return;
          cierres.push({ uid: quien, nombre: c.agenteNombre || p.ownerName || '', tipo: c.tipo === 'venta' ? 'venta' : 'alquiler', mes: mes });
        });
      });
      return cierres;
    }, function (e) { cargando = null; throw e; });
    return cargando;
  }

  // Ranking de un tipo en el período: [{uid, nombre, n, pos}], de más a menos.
  // Empatados comparten puesto (dos con 3 ventas son los dos 1.º).
  function ranking(tipo, per) {
    var hoy = mesHoy(), anio = hoy.slice(0, 4), cuenta = {};
    (cierres || []).forEach(function (c) {
      if (c.tipo !== tipo) return;
      if (per === 'mes' ? c.mes !== hoy : c.mes.slice(0, 4) !== anio) return;
      var x = cuenta[c.uid] || (cuenta[c.uid] = { uid: c.uid, nombre: c.nombre, n: 0 });
      x.n++;
      if (!x.nombre && c.nombre) x.nombre = c.nombre;
    });
    var l = Object.keys(cuenta).map(function (k) { return cuenta[k]; });
    l.forEach(function (x) { x.nombre = nombreDe(x.uid, x.nombre); });
    l.sort(function (a, b) { return b.n - a.n || a.nombre.localeCompare(b.nombre, 'es'); });
    l.forEach(function (x, i) { x.pos = i && l[i - 1].n === x.n ? l[i - 1].pos : i + 1; });
    return l;
  }
  function perfilDe(u) { try { return (typeof allUsers === 'object' && allUsers && allUsers[u]) || null; } catch (e) { return null; } }
  function nombreDe(u, resp) { var p = perfilDe(u); return (p && p.name) || resp || 'Agente'; }
  function nombreCorto(n) {
    var w = String(n || '').trim().split(/\s+/);
    return w.length > 1 ? w[0] + ' ' + w[w.length - 1].charAt(0) + '.' : (w[0] || 'Agente');
  }
  function avatar(u, nombre, cls) {
    var p = perfilDe(u), f = p ? urlSegura(p.profilePhoto) : '';
    var ini = String(nombre || 'A').trim().split(/\s+/).slice(0, 2).map(function (w) { return w.charAt(0); }).join('').toUpperCase();
    return '<span class="tp-av' + (cls ? ' ' + cls : '') + '">' + (f ? '<img src="' + esc(f) + '" alt="" loading="lazy">' : esc(ini)) + '</span>';
  }

  // ---------- Portada ----------
  function caja() { return document.getElementById('mvTop'); }

  function tarjetaLider(tipo) {
    var l = ranking(tipo, 'mes'), mes = nombreMes(mesHoy()).slice(0, 3);
    var tit = (tipo === 'venta' ? '<i class="fas fa-key"></i> Líder en ventas' : '<i class="fas fa-house"></i> Líder en alquileres') + ' · ' + esc(mes);
    if (!l.length) {
      return '<button type="button" class="tp-card tp-vacia" data-tp="' + tipo + '"><span class="tp-av tp-av-vacio"><i class="fas fa-trophy"></i></span><span class="tp-tx">' +
        '<span class="tp-k">' + tit + '</span><span class="tp-nm">Nadie todavía</span><span class="tp-ct">¡El primero se lo lleva!</span></span></button>';
    }
    var lid = l.filter(function (x) { return x.pos === 1; }), a = lid[0];
    var nm = nombreCorto(a.nombre) + (lid.length > 1 ? ' y ' + (lid.length === 2 ? nombreCorto(lid[1].nombre) : (lid.length - 1) + ' más') : '');
    return '<button type="button" class="tp-card" data-tp="' + tipo + '">' + avatar(a.uid, a.nombre) + '<span class="tp-tx">' +
      '<span class="tp-k">' + tit + '</span><span class="tp-nm">' + esc(nm) + '</span><span class="tp-ct">' + plural(a.n, tipo) + '</span></span></button>';
  }
  function tarjetaMia() {
    var v = ranking('venta', 'mes'), al = ranking('alquiler', 'mes');
    var mv = v.filter(function (x) { return x.uid === uid; })[0], ma = al.filter(function (x) { return x.uid === uid; })[0];
    var yo = perfilDe(uid), nombre = (yo && yo.name) || '';
    var nm, ct;
    if (!mv && !ma) { nm = 'Sin cierres este mes'; ct = 'Con uno ya entrás al top'; }
    else {
      var partes = [];
      if (mv) partes.push(mv.pos + '.º en ventas');
      if (ma) partes.push(ma.pos + '.º en alquileres');
      nm = partes.join(' · ');
      ct = [mv ? plural(mv.n, 'venta') : '', ma ? plural(ma.n, 'alquiler') : ''].filter(Boolean).join(' y ');
    }
    return '<button type="button" class="tp-card tp-mia" data-tp="' + (mv || !ma ? 'venta' : 'alquiler') + '">' + avatar(uid, nombre) + '<span class="tp-tx">' +
      '<span class="tp-k">Tu puesto</span><span class="tp-nm">' + esc(nm) + '</span><span class="tp-ct">' + esc(ct) + '</span></span></button>';
  }
  function pintar() {
    var el = caja();
    if (!el) return;
    if (!uid || !cierres) { el.hidden = true; el.innerHTML = ''; return; }
    el.innerHTML = '<div class="tp-fila">' + tarjetaLider('venta') + tarjetaLider('alquiler') + tarjetaMia() + '</div>' +
      '<button type="button" class="tp-mas" data-tp="venta">Ver el top completo <i class="fas fa-arrow-right"></i></button>';
    el.hidden = false;
  }

  // ---------- Top completo ----------
  function modal() {
    var m = document.getElementById('tpModal');
    if (m) return m;
    m = document.createElement('div');
    m.id = 'tpModal';
    m.className = 'tp-modal';
    m.hidden = true;
    m.setAttribute('role', 'dialog');
    m.setAttribute('aria-modal', 'true');
    m.setAttribute('aria-label', 'Top de agentes');
    m.innerHTML = '<div class="tp-panel"><div class="tp-cab"><h3><i class="fas fa-trophy"></i> Top de agentes</h3>' +
      '<button type="button" class="tp-cerrar" aria-label="Cerrar"><i class="fas fa-xmark"></i></button></div>' +
      '<div class="tp-ctrl"><div class="tp-seg" data-g="tipo"><button type="button" data-v="venta">Ventas</button><button type="button" data-v="alquiler">Alquileres</button></div>' +
      '<div class="tp-seg" data-g="per"><button type="button" data-v="mes">Este mes</button><button type="button" data-v="anio">Este año</button></div></div>' +
      '<p class="tp-sub"></p><div class="tp-lista"></div></div>';
    document.body.appendChild(m);
    m.addEventListener('click', function (e) {
      if (e.target === m || e.target.closest('.tp-cerrar')) { cerrar(); return; }
      var b = e.target.closest('.tp-seg button');
      if (!b) return;
      if (b.parentNode.getAttribute('data-g') === 'tipo') pestania = b.getAttribute('data-v'); else periodo = b.getAttribute('data-v');
      pintarModal();
    });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !m.hidden) cerrar(); });
    return m;
  }
  function pintarModal() {
    var m = modal(), hoy = mesHoy();
    m.querySelectorAll('.tp-seg button').forEach(function (b) {
      var on = b.getAttribute('data-v') === (b.parentNode.getAttribute('data-g') === 'tipo' ? pestania : periodo);
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    m.querySelector('.tp-sub').textContent = 'Cierres confirmados de ' + (periodo === 'mes' ? nombreMes(hoy) : hoy.slice(0, 4)) + '.';
    var l = ranking(pestania, periodo), MED = ['🥇', '🥈', '🥉'];
    m.querySelector('.tp-lista').innerHTML = l.length ? l.map(function (x) {
      return '<div class="tp-row' + (x.uid === uid ? ' tp-yo' : '') + '"><span class="tp-pos">' + (x.pos <= 3 ? MED[x.pos - 1] : x.pos) + '</span>' +
        avatar(x.uid, x.nombre, 'tp-av-s') + '<span class="tp-rn">' + (x.uid === uid ? 'Vos · ' : '') + esc(x.nombre) + '</span><span class="tp-rc">' + x.n + '</span></div>';
    }).join('') : '<p class="tp-nada">Todavía no hay ' + (pestania === 'venta' ? 'ventas' : 'alquileres') + ' confirmados ' + (periodo === 'mes' ? 'este mes' : 'este año') + '.</p>';
  }
  var foco = null;
  function abrir(tipo) {
    pestania = tipo === 'alquiler' ? 'alquiler' : 'venta';
    periodo = 'mes';
    foco = document.activeElement;
    var m = modal();
    pintarModal();
    m.hidden = false;
    document.body.classList.add('tp-abierto');
    m.querySelector('.tp-cerrar').focus();
  }
  function cerrar() {
    var m = document.getElementById('tpModal');
    if (m) m.hidden = true;
    document.body.classList.remove('tp-abierto');
    if (foco && foco.focus) foco.focus();
  }

  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('#mvTop [data-tp]');
    if (b) abrir(b.getAttribute('data-tp'));
  });

  // ---------- Sesión ----------
  // Se muestra solo a agentes aprobados de MALAVE. El Agente Asociado no puede leer
  // los cierres de la cartera (firestore.rules) y el público no tiene sesión.
  firebase.auth().onAuthStateChanged(function (u) {
    uid = null; cierres = null; cargando = null;
    pintar();
    if (!u) return;
    db.collection('users').doc(u.uid).get().then(function (d) {
      var p = d.exists ? d.data() || {} : {};
      var aprobado = p.status === 'approved' || String(u.email || '').toLowerCase() === String(window.ADMIN_EMAIL || '').toLowerCase();
      var asociado = window.Rangos && Rangos.esAsociado ? Rangos.esAsociado(p) : false;
      if (!aprobado || asociado) return;
      var mio = u.uid;
      return cargar().then(function () {
        if (firebase.auth().currentUser && firebase.auth().currentUser.uid === mio) { uid = mio; pintar(); }
      });
    }).catch(function (e) { console.warn('Top de agentes:', e && (e.code || e.message)); });
  });
  // Los nombres y fotos salen de allUsers (app.js), que puede llegar después: se repinta un rato más tarde.
  setTimeout(function () { if (uid && cierres) pintar(); }, 4000);

  window.TopAgentes = { repintar: pintar };
})();
