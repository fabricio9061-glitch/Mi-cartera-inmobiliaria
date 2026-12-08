/* ==========================================================================
   TOP DE AGENTES — en la portada, solo para el equipo
   --------------------------------------------------------------------------
   Con sesión de un agente de MALAVE (no un Agente Asociado ni el público),
   la portada muestra un top GENERAL del AÑO (ventas y alquileres juntos; con el
   del mes quedaban puestos vacíos, Anibal pidió el anual). El orden lo da lo que
   le quedó a cada agente en el bolsillo:
     · los tres primeros
     · en qué puesto está el agente que mira
   y "Ver el top completo" abre la lista entera, por mes o por año.
   No entran los agentes que ya no están en la empresa (sin acceso o eliminados).
   El CEO también participa: Anibal primero lo sacó y después pidió que sus cierres cuenten (dic 2026).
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
  var uid = null, cierres = null, cargando = null, periodo = 'mes', activos = null;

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
      db.collection('properties').where('tieneCierresAnteriores', '==', true).get().catch(function () { return null; }),
      // Solo los que siguen en la empresa (Anibal, dic 2026): a quien se le quitó el
      // acceso queda 'rejected' y al eliminado no le queda perfil.
      db.collection('users').where('status', '==', 'approved').get().catch(function () { return null; }),
      window.ADMIN_EMAIL ? db.collection('users').where('email', '==', window.ADMIN_EMAIL).get().catch(function () { return null; }) : null,
      db.collection('config').doc('recompensas').get().catch(function () { return null; })
    ]).then(function (r) {
      activos = r[2] ? {} : null;   // si no se pudo leer, no se filtra
      var perfiles = {};
      [r[2], r[3]].forEach(function (snap) { if (snap) snap.forEach(function (d) { perfiles[d.id] = d.data() || {}; if (activos) activos[d.id] = 1; }); });
      var dolar = r[4] && r[4].exists ? Number((r[4].data() || {}).dolarPesos) : NaN;
      if (!(dolar > 0)) dolar = 40;   // el mismo valor por defecto que Mis Finanzas
      var aUSD = function (monto, moneda) { return moneda === 'UYU' ? monto / dolar : monto; };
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
          var dia = /^\d{4}-\d{2}-\d{2}/.test(String(c.fecha || '')) ? String(c.fecha).slice(0, 10) : mes + '-31';
          var tipo = c.tipo === 'venta' ? 'venta' : 'alquiler', moneda = c.moneda === 'UYU' ? 'UYU' : 'USD';
          // Lo que le quedó en el bolsillo, igual que Mis Finanzas: al agente del
          // cierre su ganancia y a cada compañero del equipo su monto fijo.
          cierres.push({ uid: quien, nombre: c.agenteNombre || p.ownerName || '', tipo: tipo, mes: mes, dia: dia,
            usd: aUSD(gananciaDelCierre(c, perfiles[quien]), moneda) });
          (Array.isArray(c.participantes) ? c.participantes : []).forEach(function (x) {
            var m = x && Number(x.monto);
            if (!x || !x.uid || x.uid === quien || !(m > 0)) return;
            cierres.push({ uid: x.uid, nombre: x.nombre || '', tipo: tipo, mes: mes, dia: dia, usd: aUSD(m, moneda), equipo: true });
          });
        });
      });
      return cierres;
    }, function (e) { cargando = null; throw e; });
    return cargando;
  }

  // Lo que le quedó al agente en un cierre (copia de gananciaDelCierre de app.js:
  // si cambia allá, cambiar acá): la ganancia cargada o, en cierres viejos sin
  // ella, su % de la comisión de la inmobiliaria.
  function gananciaDelCierre(c, perfil) {
    if (c.gananciaAgente != null && c.gananciaAgente !== '' && isFinite(Number(c.gananciaAgente))) return Number(c.gananciaAgente);
    var precio = Number(c.precio) || 0;
    var comAg = c.tipo === 'venta' ? precio * ((c.agencyPct != null ? Number(c.agencyPct) : 3) / 100) : precio * (c.agencyMonths != null ? Number(c.agencyMonths) : 1);
    var pct = c.tipo === 'venta' ? Number((perfil || {}).commissionSale) : Number((perfil || {}).commissionRent);
    return pct ? comAg * pct / 100 : 0;
  }

  // Ranking general del período (ventas + alquileres): [{uid, nombre, n, v, a, usd, pos}].
  // El puesto lo da lo que le quedó en el bolsillo (en dólares, los pesos al
  // dólar de Recompensas), no la cantidad de cierres (Anibal, dic 2026). En
  // empate: más cierres, quien llegó antes (último cierre más viejo), nombre.
  // Cada uno tiene su puesto: no hay puestos compartidos. Se muestran en la
  // portada y en el top completo (Anibal lo pidió).
  function ranking(per) {
    var hoy = mesHoy(), anio = hoy.slice(0, 4), cuenta = {};
    (cierres || []).forEach(function (c) {
      if (per === 'mes' ? c.mes !== hoy : c.mes.slice(0, 4) !== anio) return;
      if (activos && !activos[c.uid]) return;   // ya no está en la empresa
      var x = cuenta[c.uid] || (cuenta[c.uid] = { uid: c.uid, nombre: c.nombre, n: 0, v: 0, a: 0, usd: 0, ult: '' });
      x.n++;
      x.usd += c.usd || 0;
      if (c.dia > x.ult) x.ult = c.dia;
      if (c.tipo === 'venta') x.v++; else x.a++;
      if (!x.nombre && c.nombre) x.nombre = c.nombre;
    });
    var l = Object.keys(cuenta).map(function (k) { return cuenta[k]; });
    l.forEach(function (x) { x.nombre = nombreDe(x.uid, x.nombre); });
    l.sort(function (a, b) { return b.usd - a.usd || b.n - a.n || a.ult.localeCompare(b.ult) || a.nombre.localeCompare(b.nombre, 'es'); });
    l.forEach(function (x, i) { x.pos = i + 1; });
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

  // Lo que le quedó, en dólares redondeados (los pesos ya vienen pasados).
  function plata(usd) { return 'US$ ' + Math.round(usd || 0).toLocaleString('es-UY'); }
  function cuantos(n) { return n + (n === 1 ? ' cierre' : ' cierres'); }
  function detalle(x) {
    return [x.v ? plural(x.v, 'venta') : '', x.a ? plural(x.a, 'alquiler') : ''].filter(Boolean).join(' y ');
  }
  // Medalla de los tres primeros: un círculo con el número en oro, plata o
  // bronce (sin emojis: Anibal los quería con el estilo de la marca).
  var MED = ['oro', 'plata', 'bronce'];
  function medalla(pos, cls) {
    return pos >= 1 && pos <= 3 ? '<span class="tp-med tp-med-' + MED[pos - 1] + (cls ? ' ' + cls : '') + '" aria-hidden="true">' + pos + '</span>' : '';
  }
  function tarjetaPuesto(l, i) {
    var x = l[i];
    if (!x) {
      return '<button type="button" class="tp-card tp-vacia" data-tp="1"><span class="tp-av tp-av-vacio"><i class="fas fa-trophy"></i></span><span class="tp-tx">' +
        '<span class="tp-k">' + (i + 1) + '.º puesto</span><span class="tp-nm">Libre</span><span class="tp-ct">' +
        (i ? 'Todavía nadie' : '¡El primero se lo lleva!') + '</span></span></button>';
    }
    return '<button type="button" class="tp-card' + (x.uid === uid ? ' tp-card-yo' : '') + '" data-tp="1"><span class="tp-av-caja">' + avatar(x.uid, x.nombre) + medalla(x.pos) + '</span><span class="tp-tx">' +
      '<span class="tp-k">' + x.pos + '.º puesto</span><span class="tp-nm">' + esc(x.uid === uid ? 'Vos' : nombreCorto(x.nombre)) +
      '</span><span class="tp-ct"><b class="tp-plata">' + plata(x.usd) + '</b><span class="tp-det"> · ' + esc(detalle(x)) + '</span></span></span></button>';
  }
  function tarjetaMia(l) {
    var mi = l.filter(function (x) { return x.uid === uid; })[0];
    var yo = perfilDe(uid), nombre = (yo && yo.name) || '';
    var nm = mi ? mi.pos + '.º de ' + l.length : 'Sin cierres este año';
    var ct = mi ? plata(mi.usd) + ' · ' + detalle(mi) : 'Con uno ya entrás al top';
    return '<button type="button" class="tp-card tp-mia" data-tp="1">' + avatar(uid, nombre) + '<span class="tp-tx">' +
      '<span class="tp-k">Tu puesto</span><span class="tp-nm">' + esc(nm) + '</span><span class="tp-ct">' + esc(ct) + '</span></span></button>';
  }
  function pintar() {
    var el = caja();
    if (!el) return;
    if (!uid || !cierres) { el.hidden = true; el.innerHTML = ''; return; }
    var l = ranking('anio');
    // Si ya está entre los tres primeros, su tarjeta lo dice: "Tu puesto" sobra.
    var yo = l.filter(function (x) { return x.uid === uid; })[0];
    var mia = yo && yo.pos <= 3 ? '' : tarjetaMia(l);
    el.innerHTML = '<div class="tp-titulo"><i class="fas fa-trophy"></i> Top del año ' + mesHoy().slice(0, 4) + '</div>' +
      '<div class="tp-fila' + (mia ? '' : ' tp-sin-mia') + '">' + tarjetaPuesto(l, 0) + tarjetaPuesto(l, 1) + tarjetaPuesto(l, 2) + mia + '</div>' +
      '<button type="button" class="tp-mas" data-tp="1">Ver el top completo <i class="fas fa-arrow-right"></i></button>';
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
      '<div class="tp-ctrl"><div class="tp-seg" data-g="per"><button type="button" data-v="mes">Este mes</button><button type="button" data-v="anio">Este año</button></div></div>' +
      '<p class="tp-sub"></p><div class="tp-lista"></div></div>';
    document.body.appendChild(m);
    m.addEventListener('click', function (e) {
      if (e.target === m || e.target.closest('.tp-cerrar')) { cerrar(); return; }
      var b = e.target.closest('.tp-seg button');
      if (!b) return;
      periodo = b.getAttribute('data-v');
      pintarModal();
    });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !m.hidden) cerrar(); });
    return m;
  }
  function pintarModal() {
    var m = modal(), hoy = mesHoy();
    m.querySelectorAll('.tp-seg button').forEach(function (b) {
      var on = b.getAttribute('data-v') === periodo;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    m.querySelector('.tp-sub').textContent = 'Ventas y alquileres confirmados de ' + (periodo === 'mes' ? nombreMes(hoy) : hoy.slice(0, 4)) + '. El puesto lo da lo que le quedó a cada uno (en dólares).';
    var l = ranking(periodo);
    m.querySelector('.tp-lista').innerHTML = l.length ? l.map(function (x) {
      return '<div class="tp-row' + (x.uid === uid ? ' tp-yo' : '') + '"><span class="tp-pos">' + (x.pos <= 3 ? medalla(x.pos, 'tp-med-fila') : x.pos) + '</span>' +
        avatar(x.uid, x.nombre, 'tp-av-s') + '<span class="tp-rn">' + (x.uid === uid ? 'Vos · ' : '') + esc(x.nombre) + '<small>' + esc(detalle(x)) + '</small></span><span class="tp-rc">' + plata(x.usd) + '</span></div>';
    }).join('') : '<p class="tp-nada">Todavía no hay cierres confirmados ' + (periodo === 'mes' ? 'este mes' : 'este año') + '.</p>';
  }
  var foco = null;
  function abrir() {
    periodo = 'anio';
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
    if (b) abrir();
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
