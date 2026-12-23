  // firebaseConfig y ADMIN_EMAIL viven en malave-config.js, que index.html
  // carga ANTES que este archivo. Si ves "firebaseConfig is not defined",
  // falta ese <script> o quedo despues de app.js.
  firebase.initializeApp(firebaseConfig);
  // Para meter un dato dentro de onclick="fn('…')". Ahí esc() no alcanza: el navegador
  // vuelve a convertir &#39; en comilla antes de correr el código, y un nombre como
  // D'Angelo lo rompe. Acá todo lo raro va como \uXXXX, que queda siempre como texto.
  function escJ(s){ return String(s==null?'':s).replace(/[^\w .:,|\/@-]/g, c => '\\u'+('000'+c.charCodeAt(0).toString(16)).slice(-4)); }
  function mvEsc(s){ return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'); }
  // Devuelve la URL solo si es http(s) y NO trae caracteres que permitan romper
  // un atributo o una cadena JS (comillas, < > \ o espacios). Si no, '' .
  // Sirve para meter URLs de usuario en href Y en onclick sin riesgo de XSS.
  function safeUrl(u){ const s = String(u == null ? '' : u).trim(); return /^https?:\/\/[^\s'"<>\\]+$/i.test(s) ? s : ''; }
  const auth = firebase.auth(),
    db = firebase.firestore(),
    storage = firebase.storage();

  // ===== Rangos de la inmobiliaria (organigrama) =====
  // La definición vive en rangos.js, que también carga admin.html. Antes estaba
  // acá adentro y admin.html no carga app.js: por eso el panel terminó editando
  // un "Cargo" de texto libre mientras el campo 'rank' no lo escribía nadie.
  // Se deja una copia mínima de respaldo por si el archivo no cargó, para que
  // rankLabel() no rompa las pantallas que ya lo usan.
  const RANKS = (window.Rangos && window.Rangos.RANKS) || [];
  function rankLabel(key){
    if (window.Rangos) { const r = window.Rangos.rango(key); return r ? r.label : ''; }
    return '';
  }

  // FCM - Push Notifications
  // Se inicializa en una app de Firebase APARTE a propósito: el SDK de Cloud
  // Functions intenta sacar el token de push de la misma app para adjuntarlo a
  // cada llamada, y en navegadores como Brave u Opera eso falla con
  // "Registration failed - push service error" y rompe la llamada. Aislando
  // Messaging en otra app, las llamadas a las funciones (estado/republicar/baja
  // de ML) dejan de verse afectadas.
  // fcm-init.js (el de las demás páginas) usa esta MISMA app 'messaging': así
  // cada dispositivo tiene UN solo token, lo registre la página que lo registre.
  // Antes fcm-init usaba la app principal y cada dispositivo tenía dos tokens
  // que se pisaban entre sí en el perfil a cada carga.
  let messaging = null;
  try {
    const msgApp = firebase.apps.find((a) => a.name === 'messaging') || firebase.initializeApp(firebaseConfig, 'messaging');
    messaging = msgApp.messaging()
  } catch (e) {
    console.log('FCM no soportado en este navegador')
  }
  // Esta página muestra sus propios avisos (campanita y toasts): fcm-init.js no
  // registra nada ni muestra nada acá, para que ningún aviso salga dos veces.
  window.__mvAvisosPropios = true;

  const VAPID_KEY = 'BK8DjPgkooF91Ou9js1FOaX9VtJwVDqFaXpGePoYosqWcmpy5MBrtW0YauhWjWpYP1yUVvM9IzT4toFYLdEI8Ko';
  let _miTokenPush = null;   // token de push de ESTE dispositivo (si lo hay)

  async function setupFCM() {
    if (!currentUser) return;
    try {
      if (!('serviceWorker' in navigator) || !('Notification' in window)) return;
      // Si el permiso ya está concedido vuelve al instante, sin preguntar nada.
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') return;
      if (!messaging) return;
      const reg = await navigator.serviceWorker.register('firebase-messaging-sw.js');
      await navigator.serviceWorker.ready;
      const token = await messaging.getToken({ vapidKey: VAPID_KEY, serviceWorkerRegistration: reg });
      if (!token) { console.log('No se pudo obtener token FCM'); return; }
      _miTokenPush = token;
      window.__mvTokenPush = token;
      await guardarTokenPush(token);
    } catch (err) {
      console.error('Error configurando FCM:', err);
      // Sin push igual quedan la campanita en vivo y los avisos con la app abierta.
    }
  }

  // Guarda el token del dispositivo en el perfil, solo si algo cambió.
  // - fcmToken: el del último dispositivo usado (lo que leían las versiones
  //   anteriores del servidor, que mandaban a UN solo dispositivo).
  // - fcmTokens: los de TODOS los dispositivos del usuario. Con esto el push
  //   llega al celular Y a la compu; antes llegaba solo al último que se abrió.
  async function guardarTokenPush(token) {
    if (!currentUser) return;
    const ref = db.collection('users').doc(currentUser.uid);
    const snap = await ref.get();
    const d = (snap.exists && snap.data()) || {};
    if (d.fcmToken !== token) {
      await ref.update({
        fcmToken: token,
        fcmTokenUpdatedAt: new Date().toISOString(),
        notificationsEnabled: true,
        deviceInfo: { userAgent: navigator.userAgent, platform: navigator.platform, language: navigator.language }
      });
      console.log('FCM Token guardado en Firestore');
    }
    if (!(Array.isArray(d.fcmTokens) && d.fcmTokens.includes(token))) {
      // Escritura aparte: si las reglas no dejaran escribir este campo, lo de
      // arriba ya quedó guardado y el push sigue andando como antes.
      try { await ref.update({ fcmTokens: firebase.firestore.FieldValue.arrayUnion(token) }); }
      catch (e) { console.warn('No se pudo sumar este dispositivo a fcmTokens:', e && e.message); }
    }
  }

  // Al salir de la cuenta, este dispositivo deja de recibir los push de ESTA
  // cuenta (si no, en una compu compartida le seguirían llegando los avisos del
  // anterior). Tiene tope de tiempo: nunca demora la salida más de 1,5 s.
  async function quitarTokenDeEsteDispositivo() {
    const tok = _miTokenPush;
    if (!tok || !currentUser) return;
    const ref = db.collection('users').doc(currentUser.uid);
    const trabajo = (async () => {
      const snap = await ref.get();
      const d = (snap.exists && snap.data()) || {};
      if (d.fcmToken === tok) {
        const otros = (Array.isArray(d.fcmTokens) ? d.fcmTokens : []).filter((t) => t && t !== tok);
        await ref.update({ fcmToken: otros.length ? otros[otros.length - 1] : firebase.firestore.FieldValue.delete() });
      }
      if (Array.isArray(d.fcmTokens) && d.fcmTokens.includes(tok)) {
        await ref.update({ fcmTokens: firebase.firestore.FieldValue.arrayRemove(tok) });
      }
    })();
    await Promise.race([trabajo.catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
    _miTokenPush = null;
    window.__mvTokenPush = null;
  }

  // Push que llega con la app ABIERTA y a la vista: el service worker no muestra
  // la notificación del sistema y se lo pasa a la página. La campanita ya se
  // entera sola por el listener en vivo (con su toast), así que acá solo se
  // muestra algo si el listener no está andando. Antes el mismo aviso salía hasta
  // tres veces: el toast de acá, una notificación de acá y otra de fcm-init.js.
  // Tipos que crea el servidor junto con su aviso en la campanita.
  const _TIPOS_CAMPANITA = new Set(['ml_lead', 'consulta_infocasas', 'lead_portal', 'crm_seguimiento', 'crm_pausa',
    'vencimiento_alquiler', 'ficha_incompleta', 'despublicar_confirmar', 'baja_resuelta', 'propiedad_reservada',
    'destacado_vencido', 'boost_aplicado', 'portal_publicada', 'portal_sin_cupo', 'portal_error', 'ml_error', 'refresh_token',
    'authorization_code', 'retiro', 'retiro_estado', 'admin_pendiente', 'postulacion', 'revision_rechazada', 'info',
    'cierre_pendiente', 'revision_aprobada', 'revision_corregida', 'crm_consultas', 'canje', 'canje_estado', 'documento_corregido']);
  function pushEnPrimerPlano(p) {
    const d = (p && p.datos) || {};
    // Si es un aviso de la campanita y el listener en vivo anda, el toast lo pone
    // él. Los push que no tienen aviso en la campanita (por ejemplo, los
    // recordatorios de la agenda) se muestran acá siempre.
    const deLaCampanita = !!d.notifId || _TIPOS_CAMPANITA.has(d.type);
    if (deLaCampanita && (_notifUnsub || notificationCheckInterval)) return;
    const agenda = !!d.visitId || /recordatorio|reminder|visita|agenda|evento/i.test(d.type || '');
    const url = (p && p.url) || (agenda ? 'agenda.html' : '');
    toastAviso({
      titulo: (p && p.titulo) || 'MALAVE',
      texto: (p && p.cuerpo) || '',
      icono: agenda ? 'fa-calendar-alt' : 'fa-bell',
      alTocar: url ? () => irAUrlDeAviso(url) : null
    });
  }
  if (messaging) {
    // Solo lo usa la versión ANTERIOR del service worker (la nueva manda 'mvPush').
    try {
      messaging.onMessage(payload => {
        const n = (payload && payload.notification) || {}, d = (payload && payload.data) || {};
        pushEnPrimerPlano({ titulo: n.title || d.title, cuerpo: n.body || d.body, datos: d });
      });
    } catch (e) { /* sin soporte */ }
  }

  // Mensajes del service worker: push con la app a la vista (mvPush) y clic en
  // una notificación del sistema estando esta pestaña abierta (mvAbrir).
  // Al push se le contesta "lo mostré": si ninguna pestaña contesta, el service
  // worker muestra la notificación del sistema igual.
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', event => {
      const m = event.data || {};
      if (m.mvPush) {
        pushEnPrimerPlano(m);
        try { if (event.ports && event.ports[0]) event.ports[0].postMessage({ mostrado: true }); } catch (e) { /* sin canal */ }
      }
      else if (m.mvAbrir) abrirAvisoDesdeUrl(m.mvAbrir);
      else if (m.action === 'openCalendar') openCalendarModal();   // versión anterior del service worker (igual que antes)
    });
  }

  // Prueba (para soporte): muestra un aviso del sistema en este dispositivo.
  async function testNotification() {
    if (!('Notification' in window)) { showToast('Sin soporte', 'Este navegador no muestra notificaciones', 'fa-bell-slash'); return; }
    let perm = Notification.permission;
    if (perm !== 'granted') perm = await Notification.requestPermission();
    if (perm !== 'granted') { showToast('Permiso denegado', 'Habilitá las notificaciones en tu navegador', 'fa-exclamation-triangle'); return; }
    const ok = await mostrarAvisoSistema('🔔 Notificación de prueba', {
      body: '¡Las notificaciones están funcionando correctamente!', tag: 'mv-prueba', data: { url: 'index.html?avisos=1' }
    });
    if (ok) showToast('Test exitoso', 'Las notificaciones de este dispositivo funcionan', 'fa-check');
    else showToast('No se pudo mostrar', 'El navegador no dejó mostrar la notificación', 'fa-exclamation-triangle');
  }

    const uruguayData = {
    "Montevideo": ["Aguada", "Aires Puros", "Atahualpa", "Bañados de Carrasco", "Barrio Sur", "Bella Italia", "Bella Vista", "Belvedere", "Brazo Oriental", "Buceo", "Capurro", "Carrasco", "Carrasco Norte", "Casabó", "Casavalle", "Centro", "Cerrito de la Victoria", "Cerro", "Ciudad Vieja", "Colón", "Conciliación", "Cordón", "Flor de Maroñas", "Goes", "Ituzaingó", "Jacinto Vera", "Jardines del Hipódromo", "La Blanqueada", "La Comercial", "La Figurita", "La Paloma", "La Teja", "Larrañaga", "Las Acacias", "Las Canteras", "Lezica", "Malvín", "Malvín Norte", "Manga", "Maroñas", "Melilla", "Mercado Modelo", "Nuevo París", "Palermo", "Parque Batlle", "Parque Rodó", "Paso de la Arena", "Paso de las Duranas", "Paso Molino", "Peñarol", "Piedras Blancas", "Pocitos", "Pocitos Nuevo", "Prado", "Punta Carretas", "Punta Gorda", "Punta Rieles", "Reducto", "Sayago", "Toledo Chico", "Tres Cruces", "Tres Ombúes", "Unión", "Villa Dolores", "Villa Española", "Villa García", "Villa Muñoz", "Vista Linda"].sort((a,b)=>a.localeCompare(b,'es')),
    "Canelones": ["Las Piedras", "Pando", "Canelones", "Santa Lucía", "Progreso", "Atlántida", "Salinas", "Parque del Plata", "Solymar", "Shangrilá", "El Pinar", "Lagomar", "La Floresta", "Paso Carrasco", "Ciudad de la Costa", "San José de Carrasco", "Médanos de Solymar", "Colinas de Solymar", "Colonia Nicolich", "Barros Blancos", "Toledo", "Sauce", "Joaquín Suárez", "Suárez", "La Paz", "Las Toscas", "Pinamar", "Neptunia", "Marindia", "Villa Argentina", "Estación Atlántida", "Balneario Argentino", "Fortín de Santa Rosa", "Costa Azul", "Costa de Oro", "Las Vegas", "Bello Horizonte", "Guazuvirá", "Los Titanes", "Santa Lucía del Este", "Santa Ana", "San Luis", "La Tuna", "Cuchilla Alta", "Jaureguiberry", "Empalme Olmos", "Tala", "San Ramón", "Santa Rosa", "San Jacinto", "San Bautista", "Migues", "Montes", "Soca", "Aguas Corrientes", "Los Cerrillos", "Juanicó", "San Antonio", "El Bosque", "Villa Felicidad"].sort((a,b)=>a.localeCompare(b,'es')),
    "Maldonado": ["Maldonado", "Punta del Este", "San Carlos", "Piriápolis", "Pan de Azúcar", "Aiguá", "Solís", "Bella Vista", "Las Flores", "Playa Verde", "Playa Hermosa", "Playa Grande", "San Francisco", "Punta Colorada", "Punta Negra", "Gregorio Aznárez", "Cerros Azules", "Nueva Carrara", "Punta Ballena", "Solanas", "Sauce de Portezuelo", "Portezuelo", "Chihuahua", "Laguna del Sauce", "Pinares", "La Barra", "El Tesoro", "Manantiales", "El Chorro", "Montoya", "Balneario Buenos Aires", "La Juanita", "José Ignacio", "Santa Mónica", "Pueblo Edén", "Garzón", "Estación Las Flores", "Maldonado Nuevo", "Cerro Pelado", "La Capuera", "Ocean Park", "Las Grutas", "El Placer"].sort((a,b)=>a.localeCompare(b,'es')),
    "Colonia": ["Colonia del Sacramento", "Carmelo", "Juan Lacaze", "Nueva Helvecia", "Rosario", "Nueva Palmira", "Tarariras", "Colonia Valdense", "Ombúes de Lavalle", "Florencio Sánchez", "Conchillas", "Miguelete", "Colonia Cosmopolita"].sort((a,b)=>a.localeCompare(b,'es')),
    "Salto": ["Salto", "Daymán", "Termas del Daymán", "Termas del Arapey", "Belén", "Constitución"].sort((a,b)=>a.localeCompare(b,'es')),
    "Paysandú": ["Paysandú", "Guichón", "Termas de Guaviyú", "Quebracho", "Piedras Coloradas", "Chapicuy", "Porvenir"].sort((a,b)=>a.localeCompare(b,'es')),
    "Río Negro": ["Fray Bentos", "Young", "Nuevo Berlín", "San Javier"].sort((a,b)=>a.localeCompare(b,'es')),
    "Soriano": ["Mercedes", "Dolores", "Cardona", "José Enrique Rodó", "Palmitas", "Villa Soriano"].sort((a,b)=>a.localeCompare(b,'es')),
    "San José": ["San José de Mayo", "Ciudad del Plata", "Libertad", "Rodríguez", "Ecilda Paullier", "Rafael Perazza", "Puntas de Valdez", "Delta del Tigre"].sort((a,b)=>a.localeCompare(b,'es')),
    "Florida": ["Florida", "Sarandí Grande", "Casupá", "Fray Marcos", "25 de Mayo", "25 de Agosto", "Cardal", "Capilla del Sauce"].sort((a,b)=>a.localeCompare(b,'es')),
    "Flores": ["Trinidad", "Ismael Cortinas"].sort((a,b)=>a.localeCompare(b,'es')),
    "Durazno": ["Durazno", "Sarandí del Yí", "Villa del Carmen", "Carmen", "La Paloma", "Blanquillo"].sort((a,b)=>a.localeCompare(b,'es')),
    "Tacuarembó": ["Tacuarembó", "Paso de los Toros", "San Gregorio de Polanco", "Ansina"].sort((a,b)=>a.localeCompare(b,'es')),
    "Rivera": ["Rivera", "Tranqueras", "Vichadero", "Minas de Corrales"].sort((a,b)=>a.localeCompare(b,'es')),
    "Artigas": ["Artigas", "Bella Unión", "Tomás Gomensoro", "Baltasar Brum"].sort((a,b)=>a.localeCompare(b,'es')),
    "Cerro Largo": ["Melo", "Río Branco", "Fraile Muerto", "Aceguá", "Tupambaé"].sort((a,b)=>a.localeCompare(b,'es')),
    "Lavalleja": ["Minas", "José Pedro Varela", "Solís de Mataojo", "Mariscala", "Batlle y Ordóñez", "Pirarajá"].sort((a,b)=>a.localeCompare(b,'es')),
    "Rocha": ["Rocha", "Chuy", "Castillos", "La Paloma", "La Pedrera", "Cabo Polonio", "Punta del Diablo", "Lascano", "Velázquez", "Aguas Dulces", "Barra de Valizas", "La Coronilla", "Punta Rubia"].sort((a,b)=>a.localeCompare(b,'es')),
    "Treinta y Tres": ["Treinta y Tres", "Vergara", "Santa Clara de Olimar", "Cerro Chato"].sort((a,b)=>a.localeCompare(b,'es'))
  };

  let currentUser = null,
    userProfile = null,
    properties = [],
    allUsers = {},
    currentProfileUserId = null,
    selectedImages = [],
    draggedImageIndex = null,
    notifications = [],
    notificationCheckInterval = null,
    visits = [],
    currentCalendarDate = null,
    selectedCalendarDate = null,
    visitReminderInterval = null,
    selectedEventType = 'visit';

  // ===== Sesión recordada =====
  // Firebase tarda entre medio segundo y un par de segundos en confirmar la
  // sesión: primero la recupera del navegador y después lee el perfil en
  // Firestore. Mientras tanto la página se veía como la de un visitante (menú de
  // invitado, sin la barra de abajo) y recién ahí "se iniciaba sesión" sola. Le
  // pasaba al agente cada vez que volvía al inicio desde una herramienta.
  // Ahora se guarda una ficha mínima del perfil (nombre, foto, rango) y con ella
  // se pinta el encabezado de agente al instante. Es solo la cara de la pantalla:
  // los datos y los permisos siguen esperando a Firebase, y si Firebase dice que
  // no hay sesión, la ficha se borra y vuelve la vista de visitante.
  // El <head> de index.html lee la misma clave para no mostrar ni un cuadro del
  // menú de invitado: si se cambia el nombre de la clave, cambiarlo allá también.
  const MV_SESION_KEY = 'mvSesion';
  const MV_SESION_VIDA = 30 * 864e5;
  function leerSesionRecordada() {
    try {
      const s = JSON.parse(localStorage.getItem(MV_SESION_KEY) || 'null');
      if (s && s.uid && Date.now() - (Number(s.t) || 0) < MV_SESION_VIDA) return s;
    } catch (e) { }
    return null;
  }
  let _sesionPrevia = leerSesionRecordada();
  // Pasa a true cuando Firebase dio su respuesta definitiva (hay sesión con perfil
  // aprobado, o no hay sesión). Hasta entonces manda la ficha recordada.
  let _authResuelto = false;
  function guardarSesionRecordada() {
    if (!currentUser || !userProfile) return;
    const s = {
      uid: currentUser.uid,
      name: userProfile.name || '',
      profilePhoto: userProfile.profilePhoto || '',
      email: userProfile.email || currentUser.email || '',
      rank: userProfile.rank || '',
      role: userProfile.role || '',
      t: Date.now()
    };
    try { localStorage.setItem(MV_SESION_KEY, JSON.stringify(s)); } catch (e) { }
    _sesionPrevia = s;
    // Este navegador es del equipo: Google Analytics deja de medirlo y no le
    // muestra el aviso de cookies (ver analytics.js). La marca queda aunque
    // después se cierre la sesión.
    try { localStorage.setItem('mvEquipo', '1'); } catch (e) { }
    if (typeof mvNoMedir === 'function') mvNoMedir();
  }
  // Clientes guarda en el equipo una copia de la lista para abrir al instante.
  // Al cerrar sesión se borra: no quedan datos de clientes en un equipo sin usuario.
  function borrarCopiaClientes() {
    try {
      const pid = firebase.app().options.projectId;
      if (pid && window.indexedDB) indexedDB.deleteDatabase('firestore/[DEFAULT]/' + pid + '/main');
    } catch (e) { }
  }
  function borrarSesionRecordada() {
    try { localStorage.removeItem(MV_SESION_KEY); } catch (e) { }
    // La copia de la grilla del agente lleva datos internos (propietarios):
    // al salir se descarta y la próxima la arma la vitrina pública.
    try { localStorage.removeItem('mvVitrina1'); } catch (e) { }
    _sesionPrevia = null;
    document.documentElement.classList.remove('mv-sesion');
  }
  // Quién "parece" estar: el usuario confirmado o, mientras Firebase no respondió,
  // el de la ficha recordada. Solo para pintar; nunca para escribir datos.
  function perfilVisible() {
    if (currentUser && userProfile) return userProfile;
    return (!_authResuelto && _sesionPrevia) ? _sesionPrevia : null;
  }
  function uidVisible() {
    if (currentUser) return currentUser.uid;
    return (!_authResuelto && _sesionPrevia) ? _sesionPrevia.uid : null;
  }
  function esDireccionPerfil(p) {
    if (!p) return false;
    if ((p.email || '').toLowerCase() === ADMIN_EMAIL) return true;
    return !!(window.Rangos && Rangos.esDireccion(p));
  }
  // Agente asociado: paga para publicar en la web, no es del equipo (rangos.js).
  function esAsociadoPerfil(p) { return !!(p && window.Rangos && Rangos.esAsociado(p)); }
  function soyAsociado() { return esAsociadoPerfil(perfilVisible()); }
  // "COO — Director de Operaciones" es largo para una etiqueta: queda la sigla.
  function etiquetaRango(p) {
    if (!p) return '';
    let t = (window.Rangos && Rangos.etiqueta(p)) || '';
    if (!t && (p.email || '').toLowerCase() === ADMIN_EMAIL) t = 'Dirección';
    return String(t || 'Agente').split(' — ')[0];
  }

  const eventTypeLabels = {
    visit: 'Visita',
    meeting: 'Reunión',
    delivery: 'Entrega',
    review: 'Revisión',
    other: 'Otro'
  };

  // Zona horaria Uruguay - enfoque robusto con Intl API
  function getUruguayNow() {
    try {
      const s = new Date().toLocaleString('en-US', {
        timeZone: 'America/Montevideo'
      });
      const d = new Date(s);
      // Safari/iOS a veces no puede parsear ese formato -> Invalid Date.
      if (isNaN(d.getTime())) return new Date();
      return d;
    } catch (e) {
      return new Date();
    }
  }

  function getUruguayToday() {
    const d = getUruguayNow();
    d.setHours(0, 0, 0, 0);
    return d
  }

  function formatDateToISO(d) {
    if (!d || isNaN(d.getTime && d.getTime())) d = getUruguayToday() || new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`
  }

  function parseEventDateTime(dateStr, timeStr) {
    const p = dateStr.split('-'),
      t = timeStr.split(':');
    return new Date(parseInt(p[0]), parseInt(p[1]) - 1, parseInt(p[2]), parseInt(t[0]), parseInt(t[1]), 0)
  }

  function hoursUntilEvent(dateStr, timeStr) {
    const now = getUruguayNow(),
      evt = parseEventDateTime(dateStr, timeStr);
    return (evt.getTime() - now.getTime()) / (1e3 * 60 * 60)
  }

  function initDepartamentos() {
    const s = document.getElementById('propDepartamento');
    s.innerHTML = '<option value="">Seleccionar...</option>';
    Object.keys(uruguayData).sort().forEach(d => {
      s.innerHTML += `<option value="${d}">${d}</option>`
    })
  }

  function updateCiudades() {
    const d = document.getElementById('propDepartamento').value,
      c = document.getElementById('propCiudad');
    c.innerHTML = '<option value="">Seleccionar...</option>';
    if (d && uruguayData[d]) uruguayData[d].forEach(ciudad => {
      c.innerHTML += `<option value="${ciudad}">${ciudad}</option>`
    })
  }

  function loadRememberedUser() {
    const r = localStorage.getItem('rememberedEmail');
    if (r) {
      document.getElementById('loginEmail').value = r;
      document.getElementById('rememberMe').checked = true
    }
  }
  // ===== De dónde salen los perfiles de los agentes =====
  // El visitante lee "perfiles": la copia de cada agente aprobado con SOLO lo
  // que se muestra al público (ver PERFILES PÚBLICOS en functions/index.js).
  // El agente con sesión lee "users", que además tiene lo interno (cuentas
  // bancarias, tasaciones, comisiones). Al entrar o salir se vuelve a cargar.
  let _fuenteUsers = null, _turnoUsers = 0;
  function fuenteUsuarios() {
    // Sesión confirmada, o la recordada mientras Firebase todavía no respondió.
    // El agente asociado no lee los perfiles internos del equipo (traen
    // tasaciones y comisiones): ve los públicos, como un visitante, y el suyo.
    if (soyAsociado()) return 'perfiles';
    return (currentUser && userProfile) || (!_authResuelto && _sesionPrevia) ? 'users' : 'perfiles';
  }
  async function loadUsers(forzada) {
    const turno = ++_turnoUsers;
    const fuente = forzada || fuenteUsuarios();
    let s;
    try {
      s = fuente === 'users'
        ? await db.collection('users').where('status', '==', 'approved').get()
        : await db.collection('perfiles').get();
    } catch (e) {
      if (turno !== _turnoUsers) return;
      // La sesión recordada ya no vale: se sigue como visitante.
      if (fuente === 'users') return loadUsers('perfiles');
      throw e;
    }
    if (turno !== _turnoUsers) return;   // llegó tarde: ya hay una carga más nueva
    // Al cambiar de fuente se vacía todo: al salir no queda nada interno en memoria.
    if (_fuenteUsers && _fuenteUsers !== fuente) Object.keys(allUsers).forEach(k => { delete allUsers[k]; });
    _fuenteUsers = fuente;
    s.docs.forEach(d => {
      allUsers[d.id] = d.data()
    })
    if (currentUser && userProfile) allUsers[currentUser.uid] = userProfile;
  }
  const _usersReady = loadUsers();
  // Con el equipo cargado ya se sabe de quién es la propiedad de cada consulta:
  // si la campanita está abierta, se repinta con las etiquetas.
  _usersReady.then(() => {
    const nd = document.getElementById('notificationDropdown');
    if (nd && nd.classList.contains('active') && typeof renderNotifications === 'function') renderNotifications();
  }).catch(() => {});

  function showToast(t, m, i = 'fa-bell') {
    const c = document.getElementById('toastContainer'),
      toast = document.createElement('div');
    toast.className = 'toast';
    toast.innerHTML = `<div class="toast-icon"><i class="fas ${i}"></i></div><div class="toast-content"><strong>${t}</strong><p>${m}</p></div>`;
    c.appendChild(toast);
    setTimeout(() => {
      toast.classList.add('hiding');
      setTimeout(() => toast.remove(), 300)
    }, 5000)
  }

  function requestNotificationPermission() {
    if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission()
  }

  // Activación de notificaciones DISPARADA POR EL USUARIO (botón). iOS exige que el
  // pedido de permiso venga de un gesto del usuario y que la web esté instalada en la
  // pantalla de inicio; si no, no muestra el diálogo. Esta función da feedback claro.
  async function activarNotificaciones() {
    const ua = navigator.userAgent || '';
    const esIOS = /iphone|ipad|ipod/i.test(ua);
    const esAndroid = /android/i.test(ua);
    const instalada = window.navigator.standalone === true ||
                      window.matchMedia('(display-mode: standalone)').matches;
    // iPhone/iPad: iOS solo permite push web si la app está agregada a la pantalla
    // de inicio y se abre desde ahí. En Safari normal nunca deja activarlas.
    if (esIOS && !instalada) {
      alert('En iPhone, primero agregá la app a tu pantalla de inicio:\n\n1) Tocá el botón Compartir de Safari\n2) "Agregar a inicio"\n3) Abrí MALAVE desde ese ícono\n4) Volvé a tocar "Activar notificaciones"');
      return;
    }
    if (!('Notification' in window)) {
      alert('Tu navegador no soporta notificaciones. Probá con Chrome (Android) o Safari (iPhone).');
      return;
    }
    if (Notification.permission === 'denied') {
      // Instrucción según la plataforma, porque se reactiva distinto en cada una.
      if (esAndroid) {
        alert('Las notificaciones están bloqueadas.\n\nEn Android: tocá el candado 🔒 junto a la dirección → Permisos → Notificaciones → Permitir. Después reintentá.');
      } else if (esIOS) {
        alert('Las notificaciones están bloqueadas.\n\nEn iPhone: Ajustes → Notificaciones → MALAVE, o borrá el ícono de inicio y volvé a agregar la app. Después reintentá.');
      } else {
        alert('Las notificaciones están bloqueadas. Activálas desde el candado 🔒 junto a la dirección del navegador y reintentá.');
      }
      return;
    }
    try {
      await setupFCM(); // pide permiso (gesto del usuario) + registra token
      if (Notification.permission === 'granted') {
        showToast('¡Listo!', 'Notificaciones activadas correctamente', 'fa-bell');
        ocultarBannerNotif();
        renderNotifications();
      } else {
        showToast('No se activaron', 'No diste permiso de notificaciones', 'fa-bell-slash');
      }
    } catch (e) {
      console.warn('activarNotificaciones', e);
      alert('No se pudieron activar las notificaciones. Reintentá en un momento.');
    }
  }
  // Muestra el banner SOLO si: hay sesión iniciada, el navegador soporta
  // notificaciones, el permiso todavía no está concedido, y el usuario no lo
  // cerró antes. El cierre queda guardado en localStorage, así no reaparece en
  // cada apertura. El HTML lo trae oculto de verdad (display:none), por lo que
  // si la sesión se restaura sola y el permiso ya está dado, nunca llega a verse.
  function bannerNotifCerrado() {
    try { return localStorage.getItem('mvNotifBannerCerrado') === '1'; } catch (e) { return false; }
  }
  function refrescarBannerNotif() {
    const b = document.getElementById('notifBanner');
    if (!b) return;
    const debeMostrar = !!currentUser
      && ('Notification' in window)
      && Notification.permission !== 'granted'
      && !bannerNotifCerrado();
    b.style.display = debeMostrar ? 'flex' : 'none';
  }
  function ocultarBannerNotif() {
    try { localStorage.setItem('mvNotifBannerCerrado', '1'); } catch (e) { /* sin storage */ }
    const b = document.getElementById('notifBanner'); if (b) b.style.display = 'none';
  }

  // Aviso del SISTEMA (el que aparece fuera de la página, como un push).
  // Se muestra a través del service worker: así anda también en Android —donde
  // `new Notification()` no existe y tiraba error— y el clic lo maneja el
  // service worker, que enfoca la app o abre el lugar correcto. Si no hay
  // service worker se usa el aviso simple del navegador. Devuelve true si salió.
  async function mostrarAvisoSistema(titulo, opciones) {
    if (!('Notification' in window) || Notification.permission !== 'granted') return false;
    const o = Object.assign({ icon: 'icon-192.png', badge: 'iso-malave-white.png' }, opciones || {});
    try {
      const reg = ('serviceWorker' in navigator) ? await navigator.serviceWorker.getRegistration() : null;
      if (reg && reg.showNotification) { await reg.showNotification(titulo, o); return true; }
    } catch (e) { /* se intenta con el aviso simple */ }
    try {
      const simple = Object.assign({}, o);
      delete simple.actions;   // las acciones solo existen en los avisos del service worker
      const n = new Notification(titulo, simple);
      n.onclick = () => {
        window.focus();
        const u = o.data && o.data.url;
        if (u) irAUrlDeAviso(u);
        n.close();
      };
      return true;
    } catch (e) { return false; }
  }
  // Nombre anterior, por compatibilidad.
  function sendBrowserNotification(t, b, tag) { return mostrarAvisoSistema(t, { body: b, tag: tag || undefined }); }

  async function uploadImageToStorage(f, p, i) {
    const n = `${Date.now()}_${i}_${f.name.replace(/[^a-zA-Z0-9.]/g,'_')}`,
      r = storage.ref(`properties/${p}/${n}`),
      b = await compressImageToBlob(f, 1200, .8),
      u = await r.put(b);
    return await u.ref.getDownloadURL()
  }
  async function uploadProfilePhoto(f, u) {
    const n = `profile_${Date.now()}.jpg`,
      r = storage.ref(`users/${u}/${n}`),
      b = await compressImageToBlob(f, 400, .8),
      up = await r.put(b);
    return await up.ref.getDownloadURL()
  }

  function compressImageToBlob(f, m = 1200, q = .8) {
    return new Promise(r => {
      const rd = new FileReader();
      rd.onload = e => {
        const i = new Image();
        i.onload = () => {
          const c = document.createElement('canvas');
          let w = i.width,
            h = i.height;
          if (w > m) {
            h = (h * m) / w;
            w = m
          }
          c.width = w;
          c.height = h;
          c.getContext('2d').drawImage(i, 0, 0, w, h);
          c.toBlob(r, 'image/jpeg', q)
        };
        i.src = e.target.result
      };
      rd.readAsDataURL(f)
    })
  }

  function compressImageForPreview(f, m = 200) {
    return new Promise(r => {
      const rd = new FileReader();
      rd.onload = e => {
        const i = new Image();
        i.onload = () => {
          const c = document.createElement('canvas');
          let w = i.width,
            h = i.height;
          if (w > m) {
            h = (h * m) / w;
            w = m
          }
          c.width = w;
          c.height = h;
          c.getContext('2d').drawImage(i, 0, 0, w, h);
          r(c.toDataURL('image/jpeg', .6))
        };
        i.src = e.target.result
      };
      rd.readAsDataURL(f)
    })
  }

  function selectStatus(s) {
    document.querySelectorAll('.status-option').forEach(o => o.classList.remove('active'));
    document.querySelector(`.status-option.${s}`).classList.add('active');
    document.getElementById('propStatus').value = s
  }

  // User Dropdown
  function openSideMenu() {
    // Con la ficha recordada el menú abre aunque Firebase todavía no haya
    // confirmado: son enlaces a otras páginas, y cada una valida su sesión.
    if (!perfilVisible()) { openModal('loginModal'); return; }
    pintarMenuLateral();
    document.getElementById('mvSide')?.classList.add('open');
    document.getElementById('mvSideOverlay')?.classList.add('open');
    document.getElementById('mvSide')?.setAttribute('aria-hidden', 'false');
  }
  // Vuelca el perfil en la cabecera del menú y decide qué grupos se ven. Se llama
  // al abrir y otra vez si la sesión se confirma con el menú ya abierto.
  function pintarMenuLateral() {
    const perfil = perfilVisible();
    if (!perfil) return;
    const foto = perfil.profilePhoto ? safeUrl(perfil.profilePhoto) : '';
    const av = document.getElementById('mvSideAv');
    if (av) av.innerHTML = foto ? `<img src="${foto}" alt="">` : `<span>${mvEsc((perfil.name || 'U').trim().charAt(0).toUpperCase())}</span>`;
    const nm = document.getElementById('mvSideName'); if (nm) nm.textContent = perfil.name || 'Usuario';
    // El rango real ("Asesor Senior", "COO"...). Antes decía solo "Administrador"
    // o "Agente", y la COO figuraba como Administrador.
    const rl = document.getElementById('mvSideRole'); if (rl) rl.textContent = etiquetaRango(perfil);
    initMenuDatos();
    if (currentUser && !esAsociadoPerfil(perfil)) cargarFinanzasMenu();
    /* El Panel de Administración, Rentabilidad e Interés los ve la Dirección
       (CEO y COO). esDireccionPerfil incluye el rango 'coo' (esCEO() no).
       Retiros y Papelera siguen siendo solo del CEO (plata y borrado definitivo),
       y adentro del panel la COO no ve cargos, comisiones ni dinero y puntos. */
    const verDir = esDireccionPerfil(perfil);
    const esCeo = (perfil.email || '').toLowerCase() === ADMIN_EMAIL || perfil.rank === 'ceo';
    document.getElementById('mvSideAdminGroup')?.classList.toggle('hidden', !verDir);
    document.getElementById('mvSideAdmin')?.classList.toggle('hidden', !verDir);
    document.getElementById('mvSideRetiros')?.classList.toggle('hidden', !esCeo);
    document.getElementById('mvSidePapelera')?.classList.toggle('hidden', !esCeo);
    document.getElementById('mvSideRenta')?.classList.toggle('hidden', !verDir);
    document.getElementById('mvSideInteres')?.classList.toggle('hidden', !verDir);
    document.getElementById('mvSideAuditIC')?.classList.toggle('hidden', !verDir);
    // Sin pestaña Dirección, siempre "Mi trabajo" (la pestaña no puede quedar
    // elegida de una sesión de CEO en la misma compu).
    if (!verDir) mvMenuTab('trabajo');
    // Agente asociado: sin clientes, finanzas, puntos, tasaciones, cuentas,
    // rentabilidad ni documentos. Le queda su perfil, la agenda, sus clientes,
    // sus cierres y su plan. (Las reglas lo bloquean igual.)
    const asoc = esAsociadoPerfil(perfil);
    document.querySelectorAll('#mvSide [data-equipo]').forEach(el => el.classList.toggle('hidden', asoc));
    document.querySelectorAll('#mvSide [data-asociado]').forEach(el => el.classList.toggle('hidden', !asoc));
    if (asoc) {
      pintarPlanAsociado(perfil);
      const pd = document.getElementById('mvSideDatos'); if (pd) pd.hidden = true;
    }
    // El nombre abre "Saldo, puntos y nivel", que el asociado no tiene: para él
    // es solo su nombre, sin cartel ni efecto al pasar el mouse.
    const su = document.getElementById('mvSideUser');
    if (su) {
      if (su.dataset.title == null) su.dataset.title = su.getAttribute('title') || '';
      if (asoc) su.removeAttribute('title'); else if (su.dataset.title) su.setAttribute('title', su.dataset.title);
      su.classList.toggle('sin-datos', asoc);
    }
    if (currentUser && isAdminUser() && !_pendUnsub) actualizarBadgePendientes();
  }
  // Pestañas del menú para CEO y COO: "Mi trabajo" y "Dirección".
  function mvMenuTab(cual) {
    const dir = cual === 'dir';
    document.getElementById('mvVistaTrabajo')?.classList.toggle('hidden', dir);
    document.getElementById('mvVistaDir')?.classList.toggle('hidden', !dir);
    document.getElementById('mvTabTrabajo')?.setAttribute('aria-selected', dir ? 'false' : 'true');
    document.getElementById('mvTabDir')?.setAttribute('aria-selected', dir ? 'true' : 'false');
  }
  function closeSideMenu() {
    document.getElementById('mvSide')?.classList.remove('open');
    document.getElementById('mvSideOverlay')?.classList.remove('open');
    document.getElementById('mvSide')?.setAttribute('aria-hidden', 'true');
    // Si se cerró desde la pestaña Menú de la barra, el foco vuelve a Inicio
    const bm = document.getElementById('bbMenu');
    if (bm && bm.classList.contains('active')) {
      document.querySelectorAll('.bb-item').forEach(b => b.classList.remove('active'));
      document.getElementById('bbInicio')?.classList.add('active');
    }
  }

  // ===== Tour guiado para nuevos agentes =====
  var TOUR_STEPS = null, tourIdx = 0;
  function buildTourSteps(){
    var steps = [
      { sel:null, t:'¡Bienvenido a MALAVÉ! 👋', d:'Te muestro en un minuto las herramientas del menú. Podés saltarlo cuando quieras.' },
      // Los selectores van dentro de #mvSide: el ícono de agenda del encabezado
      // también es a[href="agenda.html"] y aparecía primero en la página, así
      // que el recorrido resaltaba ese ícono (oculto en celular) y no el menú.
      { sel:'#mvSide .mv-side-nav a[href="agenda.html"]', t:'Mi Agenda', d:'Agendá visitas, reuniones y entregas. Podés vincular un cliente y una propiedad a cada evento.' },
      { sel:'#mvSide .mv-side-nav a[href="clientes.html"]', t:'Clientes', d:'Tu cartera de clientes. Cargá prospectos, seguí gestiones y mirá su actividad.' },
      { sel:'#mvSide .mv-side-nav a[href="finanzas.html"]', t:'Mis finanzas', d:'Tu saldo a cobrar, tus puntos y los retiros que pediste.' },
      { sel:'#mvSide .mv-side-nav a[href="mapa-cierres.html"]', t:'Mapa de cierres', d:'Mirá en el mapa las ventas y alquileres cerrados del equipo.' },
      { sel:'#mvSide .mv-side-nav a[href="tasador.html"]', t:'Tasador', d:'Calculá el valor estimado de una propiedad con comparables.' },
      { sel:'#mvSide .mv-side-nav a[href="gastos.html"]', t:'Gastos del cliente', d:'Calculá gastos, comisiones e impuestos de una operación para el comprador o el vendedor.' },
      { sel:'#mvSide .mv-side-nav a[href="ganancias.html"]', t:'Mi comisión', d:'Cuánto ganás según tu comisión en cada operación.' },
      { sel:'#mvSide .mv-side-nav a[href="recompensas.html"]', t:'Recompensas', d:'Sumás puntos por cada operación cerrada y los canjeás por premios.' },
      { sel:'#mvSide .mv-side-nav a[href="generar-documentos.html"]', t:'Recursos', d:'Generá contratos, recibos e inventarios con el membrete de la agencia. En Cuentas y Portales tenés los usuarios y claves oficiales.' },
      { sel:null, t:'¡Listo! 🎉', d:'Abrí el menú ☰ cuando quieras. Podés volver a ver este recorrido tocando "Tutorial" en el menú.' }
    ];
    return steps.filter(function(s){ var el = s.sel && document.querySelector(s.sel); return !s.sel || (el && !el.closest('.hidden')); });
  }
  function ensureTourEls(){
    if (document.getElementById('tourBlock')) return;
    var css = document.createElement('style');
    css.textContent = '#tourBlock{position:fixed;inset:0;z-index:4999;display:none}'
      + '#tourHole{position:fixed;z-index:5000;border-radius:10px;pointer-events:none;display:none;box-shadow:0 0 0 9999px rgba(16,29,48,.72);transition:all .25s ease}'
      + '#tourTip{position:fixed;z-index:5001;display:none;width:280px;max-width:86vw;background:#fff;border-radius:14px;padding:16px 18px;box-shadow:0 18px 50px rgba(16,29,48,.4)}'
      + '#tourTip h4{margin:0 0 6px;font-size:1.05rem;color:#16273f}'
      + '#tourTip p{margin:0;font-size:.88rem;color:#555;line-height:1.5}'
      + '#tourTip .tour-step{font-size:.72rem;color:#9aa3ad;font-weight:700;text-transform:uppercase;letter-spacing:.4px;margin-bottom:6px}'
      + '#tourTip .tour-actions{display:flex;justify-content:space-between;align-items:center;margin-top:14px;gap:10px}'
      + '#tourTip .tour-skip{background:none;border:none;color:#9aa3ad;font-size:.85rem;cursor:pointer;padding:6px}'
      + '#tourTip .tour-next{background:var(--primary,#16273f);color:#fff;border:none;border-radius:9px;padding:9px 18px;font-size:.88rem;font-weight:600;cursor:pointer}';
    document.head.appendChild(css);
    ['tourBlock','tourHole','tourTip'].forEach(function(id){ var e=document.createElement('div'); e.id=id; document.body.appendChild(e); });
  }
  function startTour(){
    if (!currentUser) return;
    ensureTourEls();
    mvMenuTab('trabajo');
    TOUR_STEPS = buildTourSteps();
    if (!TOUR_STEPS.length) return;
    tourIdx = 0;
    document.getElementById('tourBlock').style.display='block';
    document.getElementById('tourHole').style.display='block';
    document.getElementById('tourTip').style.display='block';
    openSideMenu();
    setTimeout(showTourStep, 380);
  }
  function endTour(){
    ['tourBlock','tourHole','tourTip'].forEach(function(id){ var e=document.getElementById(id); if(e) e.style.display='none'; });
    try { if (currentUser) localStorage.setItem('mvTourSeen_'+currentUser.uid, '1'); } catch(e){}
  }
  function nextTourStep(){ if (tourIdx >= TOUR_STEPS.length-1){ endTour(); return; } tourIdx++; showTourStep(); }
  function showTourStep(){
    var step = TOUR_STEPS[tourIdx];
    var hole = document.getElementById('tourHole'), tip = document.getElementById('tourTip');
    var last = tourIdx === TOUR_STEPS.length-1;
    tip.innerHTML = '<div class="tour-step">Paso '+(tourIdx+1)+' de '+TOUR_STEPS.length+'</div>'
      + '<h4>'+step.t+'</h4><p>'+step.d+'</p>'
      + '<div class="tour-actions"><button class="tour-skip" onclick="endTour()">Saltar</button>'
      + '<button class="tour-next" onclick="nextTourStep()">'+(last?'Terminar':'Siguiente')+'</button></div>';
    var target = step.sel ? document.querySelector(step.sel) : null;
    if (target){
      try { target.scrollIntoView({ block:'center' }); } catch(e){}
      setTimeout(function(){ positionTour(target, hole, tip); }, 60);
    } else {
      hole.style.transform='none'; hole.style.width='0'; hole.style.height='0';
      hole.style.left='50%'; hole.style.top='50%';
      tip.style.transform='translate(-50%,-50%)'; tip.style.left='50%'; tip.style.top='50%';
    }
  }
  function positionTour(target, hole, tip){
    var r = target.getBoundingClientRect(), pad = 6;
    hole.style.transform='none';
    hole.style.left=(r.left-pad)+'px'; hole.style.top=(r.top-pad)+'px';
    hole.style.width=(r.width+pad*2)+'px'; hole.style.height=(r.height+pad*2)+'px';
    var tipH = tip.offsetHeight || 150, tipW = tip.offsetWidth || 280;
    var vh = window.innerHeight, vw = window.innerWidth, top, left;
    if (r.bottom + tipH + 16 < vh){ top = r.bottom + 12; }
    else if (r.top - tipH - 16 > 0){ top = r.top - tipH - 12; }
    else { top = Math.max(12, (vh - tipH)/2); }
    left = Math.max(12, Math.min(r.left + r.width/2 - tipW/2, vw - tipW - 12));
    tip.style.transform='none'; tip.style.left=left+'px'; tip.style.top=top+'px';
  }
  function maybeStartTour(){
    if (!currentUser) return;
    var seen = false;
    try { seen = localStorage.getItem('mvTourSeen_'+currentUser.uid) === '1'; } catch(e){}
    if (!seen) setTimeout(startTour, 1200);
  }
  function mvTasador() {
    showToast('Tasador', 'La herramienta de tasación estará disponible muy pronto.', 'fa-calculator');
  }
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeSideMenu(); });

  // Event Type Selection
  function selectEventType(type) {
    selectedEventType = type;
    document.querySelectorAll('.event-type-option').forEach(o => o.classList.remove('active'));
    document.querySelector(`.event-type-option[data-type="${type}"]`).classList.add('active');
    document.getElementById('eventType').value = type
  }

  // Calendar Functions
  function openCalendarModal() {
    currentCalendarDate = getUruguayToday();
    selectedCalendarDate = getUruguayToday();
    loadVisits();
    renderCalendar();
    openModal('calendarModal')
  }
  async function loadVisits() {
    if (!currentUser) return;
    try {
      // Ventana de 12 meses hacia atrás, sin tope hacia adelante. Antes traía TODAS
      // las visitas del agente desde siempre, y 'visits' no se limpia nunca.
      // No se usa .limit() a propósito: esto alimenta el calendario, y un corte
      // por cantidad haría desaparecer eventos sin que nadie se entere. Con una
      // ventana por fecha se sabe exactamente qué quedó afuera, y el calendario
      // avisa cuando navegás antes de ese límite (ver renderCalendar).
      const desde = new Date();
      desde.setMonth(desde.getMonth() - 12);
      visitsDesde = desde;
      const s = await db.collection('visits')
        .where('userId', '==', currentUser.uid)
        .where('date', '>=', desde.toISOString().slice(0, 10))
        .get();
      visits = s.docs.map(d => ({
        id: d.id,
        ...d.data()
      }));
      renderCalendar();
      renderVisitsList();
      checkVisitReminders()
    } catch (e) {
      console.error('Error loading visits:', e)
    }
  }

  // Desde cuándo se cargaron las visitas. La usa el calendario para avisar que
  // antes de esa fecha no hay datos cargados, en vez de mostrar meses vacíos que
  // parecen "no tuviste visitas".
  let visitsDesde = null;

  function renderCalendar() {
    if (!currentCalendarDate || isNaN(currentCalendarDate.getTime && currentCalendarDate.getTime())) {
      currentCalendarDate = getUruguayToday() || new Date();
    }
    const g = document.getElementById('calendarGrid'),
      l = document.getElementById('calendarMonth'),
      y = currentCalendarDate.getFullYear(),
      m = currentCalendarDate.getMonth(),
      mn = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
    l.textContent = `${mn[m]} ${y}`;
    const f = new Date(y, m, 1),
      sd = new Date(f);
    sd.setDate(sd.getDate() - f.getDay());
    const t = getUruguayToday(),
      todayISO = formatDateToISO(t),
      selISO = formatDateToISO(selectedCalendarDate);
    let h = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'].map(d => `<div class="calendar-day-header">${d}</div>`).join('');
    const cd = new Date(sd);
    for (let i = 0; i < 42; i++) {
      const ds = formatDateToISO(cd),
        om = cd.getMonth() !== m,
        it = ds === todayISO,
        is = ds === selISO,
        he = visits.some(v => v.date === ds);
      let c = 'calendar-day';
      if (om) c += ' other-month';
      if (it) c += ' today';
      if (is) c += ' selected';
      if (he) c += ' has-events';
      h += `<div class="${c}" onclick="selectDate('${ds}')">${cd.getDate()}</div>`;
      cd.setDate(cd.getDate() + 1)
    }
    // Si el mes que estás mirando es anterior a la ventana cargada, se avisa.
    // Sin esto, un mes viejo se vería vacío y parecería que no hubo visitas,
    // cuando en realidad no se descargaron.
    if (visitsDesde && currentCalendarDate < visitsDesde) {
      h += `<div class="cal-fuera-rango">Las visitas anteriores a ` +
        `${visitsDesde.toLocaleDateString('es-UY', { month: 'long', year: 'numeric' })} ` +
        `no se cargan para que la agenda abra rápido.</div>`;
    }
    g.innerHTML = h
  }

  function changeMonth(d) {
    currentCalendarDate.setMonth(currentCalendarDate.getMonth() + d);
    renderCalendar()
  }

  function selectDate(ds) {
    const parts = ds.split('-');
    selectedCalendarDate = new Date(parts[0], parts[1] - 1, parts[2], 12, 0, 0);
    renderCalendar();
    renderVisitsList();
    const o = {
      weekday: 'long',
      day: 'numeric',
      month: 'long'
    };
    document.getElementById('selectedDateTitle').textContent = selectedCalendarDate.toLocaleDateString('es-UY', o)
  }

  function renderVisitsList() {
    const c = document.getElementById('visitsList'),
      ds = formatDateToISO(selectedCalendarDate),
      dv = visits.filter(v => v.date === ds).sort((a, b) => a.time.localeCompare(b.time));
    if (dv.length === 0) {
      c.innerHTML = '<div class="no-visits"><i class="fas fa-calendar-check"></i><p>No hay eventos programados</p></div>';
      return
    }
    c.innerHTML = dv.map(v => {
      const p = v.propertyId ? properties.find(pr => pr.id === v.propertyId) : null;
      const h = hoursUntilEvent(v.date, v.time),
        iu = h > 0;
      const evType = v.eventType || 'visit';
      const evLabel = eventTypeLabels[evType] || 'Evento';
      const title = v.title || (p ? p.title : 'Evento');
      const reminderInfo = v.reminder24h || v.reminder2h ? `<p style="font-size:11px;color:var(--gold);margin-top:4px"><i class="fas fa-bell"></i> Recordatorio${v.reminded24h?' · 24h ✓':''}${v.reminded2h?' · 2h ✓':''}</p>` : '';
      return `<div class="visit-item ${iu?'upcoming':''} event-type-${evType}"><span class="event-type-badge ${evType}">${evLabel}</span><h4>${mvEsc(title)}</h4>${p?`<p><i class="fas fa-home"></i> ${mvEsc(p.title)}</p>`:''}${v.clientName?`<p><i class="fas fa-user"></i> ${mvEsc(v.clientName)}</p>`:''}${v.clientPhone?`<p><i class="fas fa-phone"></i> ${mvEsc(v.clientPhone)}</p>`:''}<div class="visit-time"><i class="fas fa-clock"></i> ${mvEsc(v.time)}</div>${reminderInfo}${v.notes?`<p style="font-style:italic;margin-top:8px">"${mvEsc(v.notes)}"</p>`:''}<div class="visit-actions"><button class="btn-edit" onclick="editVisit('${escJ(v.id)}')"><i class="fas fa-edit"></i></button><button class="btn-reject" onclick="deleteVisit('${escJ(v.id)}')"><i class="fas fa-trash"></i></button>${v.clientPhone?`<button class="btn-approve" onclick="window.open('https://wa.me/${v.clientPhone.replace(/\\D/g,'')}','_blank')"><i class="fab fa-whatsapp"></i></button>`:''}</div></div>`
    }).join('')
  }

  function openVisitModal(pi = null) {
    document.getElementById('visitForm').reset();
    document.getElementById('editingVisitId').value = '';
    document.getElementById('visitModalTitle').textContent = 'Nuevo Evento';
    selectEventType('visit');
    const s = document.getElementById('visitProperty');
    const up = properties.filter(p => p.ownerId === currentUser?.uid);
    s.innerHTML = '<option value="">-- Sin propiedad asociada --</option>' + up.map(p => `<option value="${p.id}"${p.id===pi?' selected':''}>${mvEsc(p.title)}</option>`).join('');
    const today = selectedCalendarDate || getUruguayToday();
    document.getElementById('visitDate').value = formatDateToISO(today);
    document.getElementById('visitTitle').value = '';
    document.getElementById('visitClient').value = '';
    document.getElementById('visitPhone').value = '';
    document.getElementById('reminder24h').checked = true;
    document.getElementById('reminder2h').checked = true;
    openModal('visitModal')
  }

  async function handleSaveVisit(e) {
    e.preventDefault();
    if (!currentUser) {
      alert('Debes iniciar sesión');
      return
    }
    const ei = document.getElementById('editingVisitId').value;
    const pi = document.getElementById('visitProperty').value || null;
    const title = document.getElementById('visitTitle').value.trim();
    const vdate = document.getElementById('visitDate').value;
    const vtime = document.getElementById('visitTime').value;
    if (!title) {
      alert('Ingresa un título o descripción para el evento');
      return
    }
    if (!vdate || !vtime) {
      alert('Ingresa fecha y hora');
      return
    }
    const vd = {
      userId: currentUser.uid,
      propertyId: pi,
      eventType: document.getElementById('eventType').value || 'visit',
      title: title,
      clientName: document.getElementById('visitClient').value || '',
      clientPhone: document.getElementById('visitPhone').value || '',
      date: vdate,
      time: vtime,
      reminder24h: document.getElementById('reminder24h').checked,
      reminder2h: document.getElementById('reminder2h').checked,
      notes: document.getElementById('visitNotes').value || '',
      updatedAt: new Date().toISOString()
    };
    try {
      if (ei) {
        await db.collection('visits').doc(ei).update(vd);
        showToast('Evento actualizado', 'Los cambios han sido guardados', 'fa-calendar-check')
      } else {
        vd.createdAt = new Date().toISOString();
        vd.reminded24h = false;
        vd.reminded2h = false;
        await db.collection('visits').add(vd);
        showToast('Evento agendado', 'Se te recordará antes del evento', 'fa-calendar-check')
      }
      closeModal('visitModal');
      loadVisits()
    } catch (err) {
      console.error('Error saving visit:', err);
      alert('Error al guardar: ' + err.message)
    }
  }

  async function editVisit(vi) {
    const v = visits.find(vt => vt.id === vi);
    if (!v) return;
    document.getElementById('editingVisitId').value = vi;
    document.getElementById('visitModalTitle').textContent = 'Editar Evento';
    selectEventType(v.eventType || 'visit');
    document.getElementById('visitProperty').value = v.propertyId || '';
    document.getElementById('visitTitle').value = v.title || '';
    document.getElementById('visitClient').value = v.clientName || '';
    document.getElementById('visitPhone').value = v.clientPhone || '';
    document.getElementById('visitDate').value = v.date;
    document.getElementById('visitTime').value = v.time;
    document.getElementById('reminder24h').checked = v.reminder24h;
    document.getElementById('reminder2h').checked = v.reminder2h;
    document.getElementById('visitNotes').value = v.notes || '';
    openModal('visitModal')
  }
  async function deleteVisit(vi) {
    if (!confirm('¿Eliminar este evento?')) return;
    try {
      await db.collection('visits').doc(vi).delete();
      showToast('Evento eliminado', '', 'fa-trash');
      loadVisits()
    } catch (e) {
      console.error('Error deleting visit:', e)
    }
  }

  function checkVisitReminders() {
    const now = getUruguayNow();
    visits.forEach(async v => {
      const h = hoursUntilEvent(v.date, v.time);
      if (h < 0 || h > 25) return; // Ignorar eventos pasados o muy lejanos

      const evLabel = eventTypeLabels[v.eventType || 'visit'] || 'Evento';
      const title = v.title || evLabel;
      const detail = v.clientName ? ` - ${v.clientName}` : '';

      // Los avisos del sistema salen por el service worker (mostrarAvisoSistema).
      // Antes se usaba `new Notification(...)`: en Android no existe y en la compu
      // no acepta "acciones", así que tiraba error ANTES de guardar reminded24h /
      // reminded2h y el recordatorio se repetía cada minuto. Ahora el aviso no
      // puede frenar el guardado.
      try {
        // RECORDATORIO 24H
        if (v.reminder24h && !v.reminded24h && h <= 24 && h > 2) {
          const notifTitle = '📅 Recordatorio - Mañana';
          const notifBody = `${title}${detail} · ${v.date} a las ${v.time}`;

          // Toast en la app
          showToast(notifTitle, notifBody, 'fa-calendar-alt');
          // Notificación del sistema (se ve aunque la pestaña esté en segundo plano)
          mostrarAvisoSistema(notifTitle, {
            body: notifBody, tag: 'reminder-24h-' + v.id, requireInteraction: true, data: { url: 'agenda.html' }
          });

          await db.collection('visits').doc(v.id).update({
            reminded24h: true
          });
          v.reminded24h = true;
          console.log('Recordatorio 24h enviado:', title);
        }

        // RECORDATORIO 2H
        if (v.reminder2h && !v.reminded2h && h <= 2 && h > 0) {
          const mins = Math.round(h * 60);
          const notifTitle = `⏰ ¡Evento en ${mins} minutos!`;
          const notifBody = `${title}${detail} a las ${v.time}`;

          // Toast en la app
          showToast(notifTitle, notifBody, 'fa-clock');
          // Notificación del sistema
          mostrarAvisoSistema(notifTitle, {
            body: notifBody, tag: 'reminder-2h-' + v.id, requireInteraction: true, data: { url: 'agenda.html' },
            actions: [{ action: 'open', title: 'Ver agenda' }]
          });

          await db.collection('visits').doc(v.id).update({
            reminded2h: true
          });
          v.reminded2h = true;
          console.log('Recordatorio 2h enviado:', title);
        }
      } catch (err) {
        console.error('Error en recordatorio para', v.id, ':', err);
      }
    });
  }

  function startVisitReminderCheck() {
    if (visitReminderInterval) clearInterval(visitReminderInterval);
    checkVisitReminders();
    visitReminderInterval = setInterval(checkVisitReminders, 60000)
  }

  // ==========================================================================
  // NOTIFICACIONES (la campanita)
  // --------------------------------------------------------------------------
  // EN VIVO: Firestore manda la lista una vez y después solo lo que cambia (una
  // lectura por aviso nuevo, no cincuenta cada 10 segundos). Mismo pedido de
  // siempre: índice compuesto (ownerId, createdAt desc). Si el listener falla,
  // se vuelve al sondeo cada 30 s para no quedar ciego.
  // Las 50 más nuevas quedan en vivo; "Ver anteriores" trae de a 30 más.
  // ==========================================================================
  const NOTIF_LIMITE = 50;
  const NOTIF_PAGINA = 30;
  let _notifUnsub = null, _notifPrimera = true, _notifUltimoMs = 0, _pendInterval = null, _pendUnsub = null;
  let _notifsCargadas = false;
  let _notifVivas = [];                 // la ventana en vivo (las 50 más nuevas)
  let _notifViejas = [];                // lo que se trajo con "Ver anteriores"
  let _notifSueltas = [];               // traídas de a una (un push de un aviso muy viejo)
  let _notifHayMasViejas = false;
  let _notifCargandoMas = false;
  const _notifAnunciadas = new Set();   // ya avisadas con toast o aviso del sistema
  let _notifReloj = null;               // repinta "hace X min" con el panel abierto
  let _notifFoco = null;                // { id, hasta }: la que se resalta al abrir desde un aviso
  const _notifAbiertas = new Set();     // tarjetas desplegadas (texto completo)
  let _avisoPendiente = null;           // ?aviso=ID en la dirección (viene de tocar un push)
  const _msDe = (v) => (v && typeof v.toMillis === 'function') ? v.toMillis() : (Date.parse(v) || 0);

  // Viene de tocar una notificación del sistema: index.html?aviso=ID abre la
  // campanita en ese aviso (y ?avisos=1, la campanita). Se limpia la dirección
  // para que al recargar no se vuelva a abrir.
  (function leerAvisoDeLaDireccion() {
    try {
      const u = new URL(window.location.href);
      const id = u.searchParams.get('aviso');
      if (!id && !u.searchParams.has('avisos')) return;
      _avisoPendiente = { id: id || null };
      u.searchParams.delete('aviso'); u.searchParams.delete('avisos');
      history.replaceState(history.state, '', u.pathname + u.search + u.hash);
    } catch (e) { /* navegador viejo: se ignora */ }
  })();

  function procesarNotificaciones(nn) {
    // Solo se avisa lo que es NUEVO de verdad (creado después de lo último que se
    // vio): si se borra un aviso y entra uno viejo en la ventana de 50, ese no es
    // "nuevo" aunque esté sin leer.
    const nuevas = _notifPrimera ? [] : nn.filter(n => !n.read && !_notifAnunciadas.has(n.id) && _msDe(n.createdAt) > _notifUltimoMs);
    _notifPrimera = false;
    nn.forEach(n => { const ms = _msDe(n.createdAt); if (ms > _notifUltimoMs) _notifUltimoMs = ms; });
    // Si ya se estaba mirando más atrás, lo que se cae de la ventana en vivo
    // (porque entró uno nuevo arriba) pasa a "anteriores": no desaparece de golpe.
    if (_notifViejas.length) {
      const ids = new Set(nn.map(n => n.id));
      const caidas = _notifVivas.filter(v => !ids.has(v.id));
      _notifViejas = caidas.concat(_notifViejas).filter((v, i, a) => !ids.has(v.id) && a.findIndex(x => x.id === v.id) === i);
    }
    _notifVivas = nn;
    unirNotificaciones();
    _notifsCargadas = true;
    sanearDespublicaciones();
    renderNotifications();
    if (nuevas.length) anunciarNuevas(nuevas);
    marcarVistasAlAbrir();
    aplicarAvisoPendiente();
  }
  // Una sola lista, de la más nueva a la más vieja (la usan también las
  // decisiones de despublicación y la bandeja vieja).
  function unirNotificaciones() {
    const ids = new Set();
    notifications = _notifVivas.concat(_notifViejas, _notifSueltas)
      .filter(n => !ids.has(n.id) && ids.add(n.id))
      .sort((a, b) => _msDe(b.createdAt) - _msDe(a.createdAt));
  }
  function buscarAviso(id) { return notifications.find(n => n.id === id) || null; }
  function quitarAvisosLocales(ids) {
    const s = ids instanceof Set ? ids : new Set(ids);
    _notifVivas = _notifVivas.filter(n => !s.has(n.id));
    _notifViejas = _notifViejas.filter(n => !s.has(n.id));
    _notifSueltas = _notifSueltas.filter(n => !s.has(n.id));
    unirNotificaciones();
  }
  // ¿Puede haber más avisos atrás de los que están cargados?
  function hayMasAtras() {
    return _notifViejas.length ? _notifHayMasViejas : _notifVivas.length >= NOTIF_LIMITE;
  }
  // El más viejo de lo cargado EN ORDEN (ventana en vivo + páginas): desde ahí
  // sigue "Ver anteriores". Las sueltas no cuentan (saltearían avisos del medio).
  function _cursorNotif() {
    const l = _notifViejas.length ? _notifViejas : _notifVivas;
    return l.reduce((min, n) => (!min || _msDe(n.createdAt) < _msDe(min.createdAt)) ? n : min, null);
  }

  async function loadNotifications() {
    if (!currentUser) return;
    if (_notifUnsub) return;   // en vivo: ya está al día
    try {
      // Ordena y corta Firestore (antes se traían todas y se tiraba el resto).
      const s = await db.collection('notifications')
        .where('ownerId', '==', currentUser.uid)
        .orderBy('createdAt', 'desc')
        .limit(NOTIF_LIMITE)
        .get();
      procesarNotificaciones(s.docs.map(d => ({ id: d.id, ...d.data() })));
    } catch (e) {
      console.error('Error loading notifications:', e)
    }
  }

  function startNotificationPolling() {
    if (!currentUser) return;
    stopNotificationPolling();
    _notifPrimera = true; _notifUltimoMs = 0;
    const uid = currentUser.uid;
    const sondear = () => {
      if (notificationCheckInterval || !currentUser || currentUser.uid !== uid) return;
      loadNotifications();
      notificationCheckInterval = setInterval(loadNotifications, 30000);
    };
    try {
      _notifUnsub = db.collection('notifications')
        .where('ownerId', '==', uid)
        .orderBy('createdAt', 'desc')
        .limit(NOTIF_LIMITE)
        .onSnapshot(
          s => procesarNotificaciones(s.docs.map(d => ({ id: d.id, ...d.data() }))),
          err => { console.warn('Notificaciones en vivo no disponibles, se consulta cada 30 s:', err && err.message); _notifUnsub = null; sondear(); }
        );
    } catch (e) { _notifUnsub = null; sondear(); }
    // Solo el CEO: lo que les llega a los agentes asociados, en su propio apartado.
    if (esCEO()) iniciarAvisosAsociados(uid);
    // Registros pendientes de aprobación (Dirección): cambian poco, alcanza con
    // mirar cada minuto (antes iba pegado al sondeo de 10 s).
    // Antes se consultaba cada minuto (60 lecturas por hora aunque no hubiera
    // nadie nuevo). Ahora se escucha en vivo: Firestore solo cobra cuando entra
    // o sale alguien de la lista. Si la escucha falla, se vuelve a mirar cada minuto.
    if (isAdminUser()) {
      try {
        _pendUnsub = db.collection('users').where('status', '==', 'pending').onSnapshot(
          s => pintarBadgePendientes(s.size),
          err => {
            console.warn('[pendientes] en vivo no disponible, se consulta cada minuto:', err && err.message);
            _pendUnsub = null;
            if (!_pendInterval && currentUser && currentUser.uid === uid) { actualizarBadgePendientes(); _pendInterval = setInterval(actualizarBadgePendientes, 60000); }
          }
        );
      } catch (e) { actualizarBadgePendientes(); _pendInterval = setInterval(actualizarBadgePendientes, 60000); }
    }
  }

  function stopNotificationPolling() {
    if (_notifUnsub) { try { _notifUnsub(); } catch (e) { } _notifUnsub = null; }
    if (notificationCheckInterval) {
      clearInterval(notificationCheckInterval);
      notificationCheckInterval = null
    }
    if (_pendUnsub) { try { _pendUnsub(); } catch (e) { } _pendUnsub = null; }
    if (_pendInterval) { clearInterval(_pendInterval); _pendInterval = null; }
    _notifsCargadas = false;
    _notifVivas = []; _notifViejas = []; _notifSueltas = []; _notifHayMasViejas = false; _notifCargandoMas = false;
    _notifAnunciadas.clear();
    _resaltadas = null; _dejadasSinLeer.clear(); _vistasAgente.clear();
    _notifCarpeta = null; _notifFamilia = null; _carpetasConHistorial = false;
    detenerAvisosAsociados();
    detenerRelojPanel();
    pintarContadores(0, false);
  }

  // ==========================================================================
  // AVISOS DE LOS AGENTES ASOCIADOS (solo el CEO)
  // --------------------------------------------------------------------------
  // El CEO quiere enterarse de lo que les llega a los asociados (consultas de
  // sus propiedades, avisos de portales, etc.) sin que se le mezcle con lo suyo.
  // Van en un apartado propio de la campanita ("Asociados"): son de SOLO LECTURA
  // (el CEO no los marca leídos ni los borra, son del asociado) y no suman al
  // número rojo de la campanita. El chip cuenta los que entraron desde la última
  // vez que el CEO abrió el apartado (se guarda en este dispositivo).
  // Las reglas ya dejan a la Dirección leer cualquier aviso; se usa el mismo
  // índice (ownerId, createdAt desc) con "ownerId in [...]", de a 30 asociados.
  // ==========================================================================
  const ASOC_LIMITE = 50;
  let _asocUnsubs = [];
  let _asocPorGrupo = [];          // avisos de cada grupo de hasta 30 asociados
  let _asocAvisos = [];            // todos juntos, del más nuevo al más viejo
  let _asocNombres = {};           // uid -> nombre del asociado
  let _asocCargados = false;
  let _asocTurno = 0;
  const _asocClaveVisto = () => 'mvAsocVisto_' + (currentUser ? currentUser.uid : '');
  function _asocVistoMs() { try { return Number(localStorage.getItem(_asocClaveVisto())) || 0; } catch (e) { return 0; } }
  function _asocMarcarVisto() {
    const ms = _asocAvisos.reduce((mx, n) => Math.max(mx, _msDe(n.createdAt)), 0);
    if (ms && ms > _asocVistoMs()) { try { localStorage.setItem(_asocClaveVisto(), String(ms)); } catch (e) { /* sin storage */ } }
  }
  function asocNuevos() {
    const v = _asocVistoMs();
    return _asocAvisos.filter(n => _msDe(n.createdAt) > v).length;
  }
  async function iniciarAvisosAsociados(uid) {
    detenerAvisosAsociados();
    const turno = ++_asocTurno;
    let s;
    try {
      s = await db.collection('users').where('rank', '==', 'agente_asociado').get();
    } catch (e) { console.warn('[asociados] no se pudo leer la lista:', e && e.message); return; }
    if (turno !== _asocTurno || !currentUser || currentUser.uid !== uid) return;
    _asocNombres = {};
    s.docs.forEach(d => { const u = d.data() || {}; _asocNombres[d.id] = u.name || u.email || 'Asociado'; });
    const uids = Object.keys(_asocNombres);
    if (!uids.length) { _asocCargados = true; renderNotifications(); return; }
    for (let i = 0; i < uids.length; i += 30) {
      const g = _asocPorGrupo.length;
      _asocPorGrupo.push(null);   // null = todavía no llegó la primera respuesta
      try {
        _asocUnsubs.push(db.collection('notifications')
          .where('ownerId', 'in', uids.slice(i, i + 30))
          .orderBy('createdAt', 'desc')
          .limit(ASOC_LIMITE)
          .onSnapshot(
            snap => {
              if (turno !== _asocTurno) return;
              const antes = _asocPorGrupo[g];
              _asocPorGrupo[g] = snap.docs.map(d => ({ id: d.id, ...d.data() }));
              // Un aviso chico cuando a un asociado le entra algo nuevo (no al cargar).
              if (antes !== null) {
                const tope = antes.reduce((mx, n) => Math.max(mx, _msDe(n.createdAt)), 0);
                _asocPorGrupo[g].filter(n => _msDe(n.createdAt) > tope).slice(0, 2).forEach(n => {
                  const m = modeloNotif(n);
                  const quien = String(_asocNombres[n.ownerId] || 'un asociado').split(' ')[0];
                  showToast('A ' + mvEsc(quien) + ' le llegó un aviso', mvEsc(m.titulo || 'Notificación') + (m.ctx ? ' — ' + mvEsc(m.ctx) : ''), 'fa-handshake');
                });
              }
              _asocAvisos = [].concat(..._asocPorGrupo.map(x => x || []))
                .sort((a, b) => _msDe(b.createdAt) - _msDe(a.createdAt))
                .slice(0, ASOC_LIMITE);
              _asocCargados = true;
              // Con el apartado abierto, lo que entra ya queda visto.
              const nd = document.getElementById('notificationDropdown');
              if (window._notifFiltro === 'asociados' && nd && nd.classList.contains('active')) _asocMarcarVisto();
              renderNotifications();
            },
            err => console.warn('[asociados] avisos en vivo no disponibles:', err && err.message)
          ));
      } catch (e) { console.warn('[asociados]', e); }
    }
  }
  function detenerAvisosAsociados() {
    _asocTurno++;
    _asocUnsubs.forEach(u => { try { u(); } catch (e) { } });
    _asocUnsubs = []; _asocPorGrupo = []; _asocAvisos = []; _asocNombres = {}; _asocCargados = false;
    if (window._notifFiltro === 'asociados') window._notifFiltro = 'todas';
  }
  // Tarjeta de solo lectura: qué le llegó, a qué asociado y si ya la leyó. En las
  // consultas, WhatsApp, Llamar y Mail; tocarlos no la marca leída (es del asociado).
  function htmlAvisoAsociado(n) {
    const m = modeloNotif(n);
    const quien = _asocNombres[n.ownerId] || 'Asociado';
    let titulo = m.titulo, txt = m.txt;
    if (n.type === 'despublicar_confirmar') { titulo = 'Pedido de baja de propiedad'; txt = String(n.text || ''); }
    const abierta = _notifAbiertas.has('asoc:' + n.id);
    const d = (m.contacto || {});
    const datos = [d.tel ? '📞 ' + d.tel : '', d.mail ? '✉️ ' + d.mail : ''].filter(Boolean).join(' · ');
    return `<div class="nt-item nt-asoc${abierta ? ' nt-abierta' : ''}" data-asoc="${mvEsc(n.id)}" role="button" tabindex="0">` +
      avatarNotif(n, m) +
      `<div class="nt-cuerpo">` +
        `<div class="nt-fila"><span class="nt-tit">${mvEsc(titulo || 'Aviso')}</span>${m.via ? `<span class="nt-via">${mvEsc(m.via)}</span>` : ''}<span class="nt-hora">${horaCorta(n.createdAt)}</span></div>` +
        (m.ctx ? `<div class="nt-ctx">${mvEsc(m.ctx)}</div>` : '') +
        (txt ? `<div class="nt-txt">${mvEsc(txt)}</div>` : '') +
        (abierta && datos ? `<div class="nt-txt">${mvEsc(datos)}</div>` : '') +
        `<div class="nt-pista"><span class="nt-etq nt-etq-ag"><i class="fas fa-handshake"></i> Le llegó a ${mvEsc(quien)}</span>` +
          htmlVista(n) + `</div>` +
        // Solo los de contacto: el resto de las acciones son del asociado.
        accionesNotif(n, { contacto: m.contacto }) +
      `</div>` +
    `</div>`;
  }
  function htmlListaAsociados() {
    if (!_asocCargados) return '<div class="nt-esq" aria-label="Cargando"><span></span><i></i></div>'.repeat(3);
    if (!_asocAvisos.length) {
      return _vacio('fa-handshake', Object.keys(_asocNombres).length ? 'Todavía no les llegó nada' : 'No hay agentes asociados',
        'Acá vas a ver las notificaciones que les llegan a los agentes asociados.');
    }
    let html = '<div class="nt-asoc-intro"><i class="fas fa-eye"></i> Lo que les llega a los agentes asociados. Solo para vos: ellos no ven este apartado.</div>';
    let grupo = '';
    _asocAvisos.forEach(n => {
      const g = grupoDeFecha(n.createdAt);
      if (g !== grupo) { grupo = g; html += `<div class="nt-grupo">${g}</div>`; }
      html += htmlAvisoAsociado(n);
    });
    return html;
  }

  // ---- Datos del interesado (consultas de portales) ----
  // De las consultas de portales, lo que se necesita para actuar está adentro del
  // texto: nombre, teléfono y correo del interesado. Esto lo saca afuera y lo deja
  // a un toque (WhatsApp, Llamar, Mail).
  // El agente que trabaja la propiedad: la Dirección recibe las de todo el equipo
  // y sin esto no sabe de quién es hasta entrar.
  function notifAgente(n) {
    try {
      const prop = (typeof properties !== 'undefined' && properties.length)
        ? properties.find(p => p.id === n.propertyId) : null;
      const uid = prop && prop.ownerId;
      if (uid && uid !== (currentUser && currentUser.uid)) {
        return (allUsers[uid] && (allUsers[uid].name || allUsers[uid].email)) || '';
      }
    } catch (e) { /* si no está cargada la propiedad, se omite */ }
    return '';
  }
  // De quién es la propiedad de una consulta, para quien la recibe: 'mia', o si es
  // de otro, su nombre y si es de la Dirección. null si no se sabe (sin propiedad
  // identificada, o todavía no llegaron las propiedades o el equipo).
  function duenoConsulta(n) {
    try {
      const prop = (n && n.propertyId && typeof properties !== 'undefined' && properties.length)
        ? properties.find(p => p.id === n.propertyId) : null;
      const uid = prop && prop.ownerId;
      if (!uid) return null;
      if (uid === (currentUser && currentUser.uid)) return { mia: true };
      const u = allUsers[uid];
      if (!u) return null;
      const dir = String(u.email || '').toLowerCase() === ADMIN_EMAIL || !!(window.Rangos && Rangos.esDireccion(u));
      return { uid, nombre: u.name || u.email || '', direccion: dir };
    } catch (e) { return null; }
  }
  function notifDatos(n) {
    const txt = String(n.text || '');
    /* Los avisos nuevos traen los datos del interesado en campos propios. Leerlos
       de ahí es exacto; la lectura del texto de abajo queda para los avisos viejos
       y para los portales que todavía no los mandan. */
    if (n.leadNombre || n.leadEmail) {
      return {
        tel: n.userPhone || '', nombre: n.leadNombre || '', mail: n.leadEmail || '',
        mensaje: n.leadMensaje || '', agente: notifAgente(n)
      };
    }
    let tel = n.userPhone || '';
    if (!tel) {
      // Se buscan tramos que parezcan número y se validan por sus dígitos, en vez
      // de exigir un formato: el mismo teléfono llega como "+598 94438682",
      // "094 533 006" o "99140383" según de dónde venga la consulta.
      const runs = txt.match(/[+\d][\d\s.\-()]{6,}/g) || [];
      for (const r of runs) {
        let d = r.replace(/\D/g, '');
        if (d.startsWith('598')) d = d.slice(3);
        d = d.replace(/^0/, '');
        if (/^9\d{7}$/.test(d)) { tel = '+598 ' + d; break; }   // celular uruguayo: 9 y siete más
      }
    }
    const mm = txt.match(/Contacto:\s*([^·\n]+?)\s*[·\u00b7]/i);
    const nombre = mm ? mm[1].trim() : '';
    const me = txt.match(/[\w.+-]+@[\w-]+\.[\w.]+/);
    // El punto final de la oración quedaba pegado al mail ("...@hotmail.com."),
    // así que el botón Mail abría una dirección inválida.
    const mail = me ? me[0].replace(/\.+$/, '') : '';
    return { tel, nombre, mail, mensaje: '', agente: notifAgente(n) };
  }
  /* Normaliza un teléfono a formato internacional para wa.me.

     Varios lugares hacían solo .replace(/\D/g,''), que borra el "+" pero DEJA el
     cero inicial: "092535887" se enviaba tal cual y WhatsApp no reconocía el
     número, así que no se podía escribir al agente. Se veía como "+092535887".

     Uruguay: código 598, y los celulares se escriben sin el 0 al
     internacionalizar (092535887 -> 59892535887). */
  function waNum(tel) {
    let d = String(tel == null ? '' : tel).replace(/\D/g, '');
    if (!d) return '';
    if (d.startsWith('00')) d = d.slice(2);
    if (d.startsWith('598')) return d;
    if (d.startsWith('0')) d = d.slice(1);
    if (d.length < 8) return '';
    if (d.length > 9) d = d.slice(0, 8);   // dos números pegados en un campo
    return '598' + d;
  }

  function notifWaLink(tel, titulo, pid) {
    const n2 = waNum(tel);
    // Con el link de la publicación (el mismo de "Compartir"): a quien consultó
    // le llega con la foto, el precio y la zona, y la puede volver a mirar.
    const link = pid ? '\n' + urlCompartirPropiedad(pid) : '';
    const msg = encodeURIComponent('Hola, te contacto de MALAVE Inmobiliaria por tu consulta' + (titulo ? ' sobre ' + titulo : '') + '.' + link);
    return 'https://wa.me/' + n2 + '?text=' + msg;
  }
  // Caja de mensaje y línea gris (versión anterior de las tarjetas; quedan por
  // compatibilidad con código que todavía las use).
  function notifMsg(text) {
    const t = String(text == null ? '' : text).trim();
    if (!t) return '';
    return `<div class="notification-message"><span>${mvEsc(t)}</span></div>`;
  }
  function notifSub(text) {
    const t = String(text == null ? '' : text).trim();
    return t ? `<div class="notif-sub">${mvEsc(t)}</div>` : '';
  }

  // ===== Despublicaciones: UNA decisión para toda la Dirección =====
  // El backend crea una notificación POR PERSONA de Dirección (CEO y COO), así cada
  // uno marca leído por su cuenta. Pero despublicar o mantener es una sola decisión:
  // antes, si el CEO tocaba un botón se marcaba solo SU copia, y a la COO le seguían
  // apareciendo los botones para algo que ya estaba resuelto.
  // Ahora la fuente de verdad es la PROPIEDAD (despubPendiente), no la notificación:
  // si la propiedad ya no tiene el pedido pendiente, la tarjeta se muestra resuelta
  // para todos, incluso las viejas que quedaron colgadas antes de este cambio.
  function miNombreDireccion() {
    return (userProfile && userProfile.name) || (currentUser && currentUser.email) || 'Dirección';
  }
  function estadoDespub(n) {
    if (n.handled) return { pendiente: false, resultado: n.resultado || 'resuelta', por: n.resueltaPor || '', at: n.resueltaAt || '' };
    // Sin propiedades cargadas todavía no se sabe: se muestra como antes (con botones).
    if (!window._propsCargadas) return { pendiente: true };
    const p = properties.find(x => x.id === n.propertyId);
    // No encontrada en memoria: no se asume nada (la consulta de propiedades ordena
    // por createdAt y deja afuera las que no lo tienen). Si de verdad se eliminó,
    // al tocar un botón se relee y se marca resuelta.
    if (!p) return { pendiente: true };
    // Si llegó otro aviso más nuevo de la misma propiedad, los botones van solo en ese.
    const hayMasNuevo = notifications.some(m => m.type === 'despublicar_confirmar' && m.propertyId === n.propertyId
      && m.id !== n.id && !m.handled && String(m.createdAt || '') > String(n.createdAt || ''));
    if (p.despubPendiente === true) return hayMasNuevo ? { pendiente: false, resultado: 'resuelta', por: '' } : { pendiente: true };
    const r = p.despubResolucion;
    if (r && String(r.at || '') >= String(n.createdAt || '')) return { pendiente: false, resultado: r.resultado, por: r.por || '', at: r.at };
    return { pendiente: false, resultado: p.status === 'archived' ? 'despublicada' : 'resuelta', por: '' };
  }
  // Deja las notificaciones en Firestore iguales a lo que muestra la pantalla: las que
  // ya no tienen nada pendiente se marcan resueltas y leídas, así no suman al contador.
  const _despubSaneadas = new Set();
  function sanearDespublicaciones() {
    if (!window._propsCargadas) return;
    notifications.forEach(n => {
      if (n.type !== 'despublicar_confirmar' || n.handled || _despubSaneadas.has(n.id)) return;
      const e = estadoDespub(n);
      if (e.pendiente) return;
      _despubSaneadas.add(n.id);
      const upd = { handled: true, resultado: e.resultado, read: true };
      if (e.por) upd.resueltaPor = e.por;
      if (e.at) upd.resueltaAt = e.at;
      Object.assign(n, upd);
      db.collection('notifications').doc(n.id).update(upd).catch(() => {});
    });
  }
  // El motivo, en una línea, y QUIÉN hizo la solicitud. El texto que arma el backend
  // repetía el título de la propiedad (que ya está en la línea gris de arriba) y
  // terminaba cortado con "...". Los avisos nuevos traen los datos en campos sueltos;
  // los viejos se leen del texto.
  function motivoDespub(n, prop) {
    const txt = String(n.text || '');
    // Pedido manual de un agente (botón "Dar de baja" de la propiedad).
    const ped = txt.match(/^(.+?) pide dar de baja/);
    if (ped) {
      const quien = (prop && prop.bajaSolicitadaPor) || ped[1];
      const mot = (prop && prop.bajaSolicitadaMotivo) || ((txt.match(/Motivo: ([\s\S]*?)\s*Confirmá si hay/) || [])[1] || '').replace(/\.$/, '');
      return { texto: mot ? `Pidió la baja: ${mot}` : 'Pidió dar de baja la propiedad', solicitante: quien };
    }
    // Automático: el agente marcó al propietario como perdido o "cerró por afuera".
    const auto = txt.match(/^(.+?) \(propietario\) (.+?)\. Su propiedad/);
    const duenio = n.propietarioNombre || (auto && auto[1]);
    if (duenio) {
      const afuera = n.motivoTipo ? n.motivoTipo === 'externo' : /afuera/i.test(auto ? auto[2] : '');
      return { texto: `${duenio} (propietario) ${afuera ? 'cerró por afuera' : 'figura como perdido'}`, solicitante: n.solicitadoPor || '' };
    }
    return { texto: txt, solicitante: n.solicitadoPor || '' };
  }
  // Avisos viejos (anteriores a que el backend guardara solicitadoPor): se busca en el
  // historial de la gestión quién la pasó a Perdido / Cerró por afuera, y se guarda en
  // la notificación para no volver a buscarlo. Si la marca vino desde la situación del
  // cliente (sin historial), no hay de dónde sacarlo y la tarjeta sale sin nombre.
  const _despubBuscadas = new Set();
  async function completarSolicitanteDespub(n) {
    if (_despubBuscadas.has(n.id)) return;
    _despubBuscadas.add(n.id);
    try {
      const q = await db.collection('gestiones').where('propertyId', '==', n.propertyId).get();
      const limite = new Date(new Date(n.createdAt || Date.now()).getTime() + 5 * 60 * 1000).toISOString();
      let mejor = null;
      q.docs.forEach(d => (d.data().historial || []).forEach(h => {
        if (!h || h.tipo !== 'avance' || !h.autor || !/^(Perdido|Cerró por afuera)$/.test(h.valor || '')) return;
        if (String(h.fecha || '') > limite) return;
        if (!mejor || String(h.fecha) > String(mejor.fecha)) mejor = h;
      }));
      if (!mejor) return;
      n.solicitadoPor = mejor.autor;
      db.collection('notifications').doc(n.id).update({ solicitadoPor: mejor.autor }).catch(() => {});
      renderNotifications();
    } catch (e) { /* sin nombre: la tarjeta se muestra igual */ }
  }

  // ---- Catálogo: cómo se ve y adónde lleva cada tipo de aviso ----
  // UN solo lugar para todos los tipos que crea el servidor. Antes cada tipo tenía
  // su plantilla y los que no tenían (reservas, destacados, portales, postulaciones,
  // informes rechazados…) caían en la de "consulta": salían con la inicial de un
  // emoji como avatar y, al tocarlos, abrían una propiedad aunque no hubiera ninguna.
  const _NT_FAMILIAS = [['consultas', 'Consultas'], ['clientes', 'Clientes'], ['propiedades', 'Propiedades'], ['gestion', 'Gestión']];
  let _reEmoji = /^[\u2190-\u2bff\u2600-\u27bf\ud83c-\udbff\udc00-\udfff\ufe0f\u200d\s]+/;
  try { _reEmoji = new RegExp('^[\\p{Extended_Pictographic}\\u200d\\ufe0f\\s]+', 'u'); } catch (e) { /* navegador viejo: queda el de arriba */ }
  // "💸 Laura Pérez" -> "Laura Pérez": el ícono ya lo pone el avatar.
  const _sinEmoji = (s) => String(s == null ? '' : s).replace(_reEmoji, '').trim();
  const _cap = (s) => { s = String(s || ''); return s.charAt(0).toUpperCase() + s.slice(1); };
  function _portalDe(nombre) {
    const s = String(nombre || '').toLowerCase();
    if (s.includes('mercado')) return 'ml';
    if (s.includes('infocasas')) return 'infocasas';
    if (s.includes('casas')) return 'casasymas';
    return '';
  }
  function _iniciales(nombre) {
    const p = String(nombre || '').trim().split(/\s+/).filter(w => w && !/^(de|del|la|las|los|y)$/i.test(w));
    return ((p[0] || '?').charAt(0) + (p.length > 1 ? p[p.length - 1].charAt(0) : '')).toUpperCase();
  }
  function _fechaCorta(iso) {
    const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? `${m[3]}/${m[2]}/${m[1]}` : String(iso || '');
  }
  // Mercado Libre arma el texto como "<qué pasó> — <detalle>. Respondé desde la
  // cuenta de Mercado Libre.": se separan las partes para no repetir lo que ya
  // dicen el titular y los botones.
  function _partesTextoML(txt) {
    const t = String(txt || '').replace(/\s*Respondé desde la cuenta de Mercado Libre\.?\s*$/i, '').trim();
    const i = t.indexOf(' — ');
    return {
      cabeza: (i >= 0 ? t.slice(0, i) : t).replace(/\.$/, '').trim(),
      detalle: i >= 0 ? t.slice(i + 3).replace(/\.$/, '').trim() : ''
    };
  }
  const _PANEL_SUBTIPO = {
    alta:       { t: 'Alta de agente',          ic: 'fa-user-plus',          col: 'indigo',  tab: 'pending' },
    testimonio: { t: 'Testimonio para aprobar', ic: 'fa-star',               col: 'ambar',   tab: 'testimonials' },
    solicitud:  { t: 'Solicitud de venta',      ic: 'fa-envelope-open-text', col: 'verde',   tab: 'solicitudes' },
    revision:   { t: 'Revisión para mirar',     ic: 'fa-calculator',         col: 'celeste', tab: 'revisiones' }
  };

  // Devuelve cómo mostrar un aviso: familia (filtro), ícono y color, titular,
  // contexto, texto, botones y adónde lleva el clic (ir). También el texto del
  // toast y del aviso del sistema.
  function modeloNotif(n) {
    const tipo = n.type || '';
    const pid = n.propertyId || '';
    const prop = n.propertyTitle || '';
    const m = { fam: 'propiedades', ic: 'fa-bell', col: 'gris', titulo: '', via: '', ctx: '', txt: '', pista: '',
      persona: false, contacto: null, agente: '', boton: null, ir: null, urgente: false };
    const alProp = pid ? { a: 'prop', pid } : null;
    const portales = (portal) => pid ? { a: 'portales', pid, portal } : null;
    const esConsulta = tipo === 'ml_lead' || tipo === 'consulta_infocasas' || tipo === 'lead_portal'
      || (!tipo && (n.userPhone || n.leadNombre || n.text));   // consultas viejas, sin tipo
    if (esConsulta) {
      const d = notifDatos(n);
      m.fam = 'consultas'; m.ic = 'fa-comment-dots'; m.col = 'azul'; m.urgente = true;
      m.agente = d.agente;
      let nombre = d.nombre, mensaje = d.mensaje || '';
      if (tipo === 'ml_lead') {
        m.via = 'Mercado Libre';
        const p = _partesTextoML(n.text);
        if (!mensaje && p.detalle && !/^Contacto:/i.test(p.detalle)) mensaje = p.detalle;
        if (/pregunta/i.test(p.cabeza)) m.pista = 'Se responde desde Mercado Libre';
        if (!nombre) nombre = /pregunta/i.test(p.cabeza) ? 'Pregunta en Mercado Libre' : 'Interesado en Mercado Libre';
        else m.persona = true;
      } else if (tipo === 'consulta_infocasas') {
        m.via = 'InfoCasas';
        nombre = nombre || n.userName || '';
        m.persona = !!nombre;
        nombre = nombre || 'Consulta de InfoCasas';
        if (!mensaje && n.text && n.text !== 'Consulta recibida desde InfoCasas') mensaje = n.text;
        if (!pid && n.leadRef) m.pista = `Código que mandó InfoCasas: ${n.leadRef}`;
        else if (pid && n.asignadaPor) m.pista = `Asignada a mano por ${n.asignadaPor}`;
      } else if (tipo === 'lead_portal') {
        m.via = n.userName || 'Portal';
        m.persona = !!nombre;
        nombre = nombre || 'Consulta de ' + m.via;
        if (!pid) {
          // Sin propiedad identificada: el servidor manda el código del aviso en el
          // portal, que es lo que sirve para ubicarla.
          const cod = (String(n.text || '').match(/sin propiedad identificada \(([^)]+)\)/i) || [])[1];
          if (cod) m.pista = `Código del aviso en ${m.via}: ${cod}`;
          else if (!mensaje) mensaje = n.text || '';
        } else if (!mensaje && !n.leadNombre) mensaje = n.text || '';
      } else {
        nombre = nombre || n.userName || 'Consulta';
        m.persona = !!(d.nombre || n.userName);
        mensaje = mensaje || String(n.text || '');
      }
      m.titulo = nombre;
      m.ctx = prop || ((tipo === 'lead_portal' || (tipo === 'consulta_infocasas' && !pid)) ? 'Sin propiedad identificada' : '');
      m.txt = mensaje;
      if ((d.tel && waNum(d.tel)) || d.mail) m.contacto = { tel: d.tel && waNum(d.tel) ? d.tel : '', mail: d.mail };
      m.ir = alProp || { a: 'expandir' };
      // Sin propiedad identificada: la Dirección la asigna a una (antes, tocarla
      // solo desplegaba el texto y parecía que no pasaba nada).
      if (tipo === 'consulta_infocasas' && !pid && isAdminUser()) {
        m.ir = { a: 'asignar', id: n.id };
        m.boton = { txt: 'Asignar a una propiedad', ic: 'fa-house-circle-check' };
      }
      m.toastTitulo = 'Nueva consulta' + (m.via ? ' · ' + m.via : '');
      m.toastTexto = m.persona ? nombre + (prop ? ' — ' + prop : '') : (prop || nombre);
      // A la Dirección también le llegan las consultas de las propiedades de los
      // agentes. Para no confundirlas, las de sus propiedades van destacadas y las
      // de los agentes dicen de quién es la propiedad (la atiende ese agente).
      if (isAdminUser()) {
        const du = duenoConsulta(n);
        if (du && (du.mia || du.direccion)) {
          m.destacada = true;
          m.etiqueta = du.mia ? 'Tu propiedad' : 'Propiedad de ' + (du.nombre || 'la Dirección');
          m.agente = '';
        } else if (du) {
          m.etiqueta = 'Propiedad de ' + (du.nombre || 'un agente');
          m.etiquetaAgente = true;
          m.agente = '';
          m.toastTitulo = 'Consulta para ' + (String(du.nombre || '').trim().split(/\s+/)[0] || 'un agente') + (m.via ? ' · ' + m.via : '');
        }
      }
      return m;
    }
    switch (tipo) {
      case 'crm_seguimiento': {
        const nombres = Array.isArray(n.clientes) ? n.clientes : [];
        const cuantos = Number(n.cuantos) || nombres.length;
        Object.assign(m, { fam: 'clientes', ic: 'fa-user-clock', col: 'ambar' });
        m.titulo = cuantos === 1 && nombres[0] ? nombres[0] : cuantos > 1 ? `${cuantos} clientes sin contacto` : 'Clientes para recontactar';
        m.ctx = cuantos > 1 && nombres.length
          ? nombres.slice(0, 3).join(' · ') + (cuantos > 3 ? ` y ${cuantos - 3} más` : '')
          : (n.diasMax ? `Hace ${n.diasMax} días sin contacto` : '');
        if (!nombres.length) m.txt = n.text || '';
        m.boton = { txt: cuantos > 1 ? `Ver los ${cuantos}` : 'Retomar', ic: 'fa-arrow-right' };
        m.ir = { a: 'url', url: 'clientes.html' };
        m.toastTitulo = 'Clientes para recontactar';
        break;
      }
      case 'crm_pausa':
        Object.assign(m, { fam: 'clientes', ic: 'fa-circle-pause', col: 'azul', titulo: 'Clientes en pausa para revisar', txt: n.text || '' });
        m.ir = { a: 'url', url: 'clientes.html' };
        break;
      case 'crm_consultas': {
        // Consultas de los portales que nadie respondió (aviso de los lunes y
        // jueves): lleva directo a la pestaña Consultas de Clientes.
        const nombres = Array.isArray(n.clientes) ? n.clientes : [];
        const cuantos = Number(n.cuantos) || nombres.length;
        Object.assign(m, { fam: 'consultas', ic: 'fa-inbox', col: 'rojo' });
        m.titulo = cuantos === 1 && nombres[0] ? nombres[0] : cuantos > 1 ? `${cuantos} consultas sin responder` : 'Consultas sin responder';
        m.ctx = cuantos > 1 && nombres.length
          ? nombres.slice(0, 3).join(' · ') + (cuantos > 3 ? ` y ${cuantos - 3} más` : '')
          : (cuantos === 1 ? 'Consulta sin responder' : '');
        if (!nombres.length || cuantos === 1) m.txt = n.text || '';
        m.boton = { txt: cuantos > 1 ? 'Responderlas' : 'Responder', ic: 'fa-arrow-right' };
        m.ir = { a: 'url', url: 'clientes.html?vista=consultas' };
        m.toastTitulo = 'Consultas sin responder';
        break;
      }
      case 'vencimiento_alquiler': {
        const t = String(n.text || '');
        const x = t.match(/(vence en \d+ días?|ya venció) \(fin de contrato ([\d-]+)\)/i);
        Object.assign(m, { ic: 'fa-house-circle-exclamation', col: 'naranja', titulo: /ya venció/i.test(t) ? 'Alquiler vencido' : 'Alquiler por vencer', ctx: prop });
        m.txt = x ? `${_cap(x[1])} (fin de contrato ${_fechaCorta(x[2])}). Confirmá con el propietario si renueva o vuelve al mercado.` : t;
        m.ir = alProp;
        break;
      }
      case 'ficha_incompleta':
        Object.assign(m, { ic: 'fa-clipboard-list', col: 'ambar', titulo: 'Completá la ficha', ctx: prop, txt: n.text || '' });
        if (pid) { m.ir = { a: 'form', pid }; m.boton = { txt: 'Completar', ic: 'fa-pen' }; }
        break;
      case 'despublicar_confirmar':
        Object.assign(m, { ic: 'fa-house-circle-xmark', col: 'rojo', titulo: '¿Despublicar propiedad?', ctx: prop, urgente: true });
        m.ir = alProp;
        m.toastTitulo = 'Decisión pendiente: ¿despublicar?';
        break;
      case 'baja_resuelta': {
        const ok = n.resultado ? n.resultado === 'despublicada' : /aprobada/i.test(n.userName || '');
        Object.assign(m, { ic: ok ? 'fa-circle-check' : 'fa-rotate-left', col: ok ? 'verde' : 'celeste',
          titulo: ok ? 'Baja aprobada' : 'La propiedad sigue publicada', ctx: prop, txt: n.text || '' });
        m.ir = alProp;
        break;
      }
      case 'propiedad_reservada': {
        const quien = (String(n.text || '').match(/^(.+?) marcó como reservada/) || [])[1];
        Object.assign(m, { ic: 'fa-lock', col: 'violeta', titulo: 'Propiedad reservada', ctx: prop, txt: quien ? `La marcó ${quien}.` : (n.text || '') });
        m.ir = alProp;
        break;
      }
      case 'destacado_vencido':
        Object.assign(m, { ic: 'fa-star', col: 'ambar', titulo: 'Terminó un destacado', ctx: prop, txt: n.text || '' });
        // El de un boost de InfoCasas lleva a Portales, donde se ve el destacado de hoy.
        m.ir = n.userName === 'InfoCasas' ? portales('infocasas') : alProp;
        break;
      case 'boost_aplicado':
        // El servidor vio en InfoCasas el Destacado Black o Gold que la Dirección aprobó.
        Object.assign(m, { ic: 'fa-rocket', col: 'verde', titulo: 'Boost activo en InfoCasas', ctx: prop, txt: n.text || '' });
        m.ir = portales('infocasas');
        break;
      case 'cierre_pendiente': {
        // Un agente cerró una venta o un alquiler y lo cargó en el Mapa de cierres:
        // queda pendiente hasta que el CEO lo confirma. Lleva a ese cierre en el
        // mapa. Cuando se confirma o se borra, el servidor lo deja leído y anota cuál fue.
        const r = n.resuelta || '';
        const alq = n.cierreTipo === 'alquiler';
        const precio = Number(n.cierrePrecio) || 0;
        const monto = precio ? formatPrice(precio, n.cierreMoneda) + (alq ? ' al mes' : '') : '';
        Object.assign(m, { fam: 'gestion', ic: 'fa-handshake', col: r === 'confirmado' ? 'verde' : r === 'borrado' ? 'gris' : 'ambar',
          titulo: r === 'confirmado' ? 'Cierre confirmado' : r === 'borrado' ? 'Cierre borrado' : 'Cierre para confirmar',
          ctx: prop, agente: n.cierreAgente || '', urgente: !r });
        m.txt = n.cierreTipo ? (alq ? 'Alquiler' : 'Venta') + (monto ? ' por ' + monto : '') : (n.text || '');
        if (!r) m.boton = { txt: 'Ver el cierre', ic: 'fa-map-location-dot' };
        m.ir = { a: 'url', url: 'mapa-cierres.html' + (pid ? '?id=' + encodeURIComponent(pid) : '') };
        m.toastTitulo = 'Nuevo cierre para confirmar';
        m.toastTexto = n.cierreTipo
          ? (m.agente ? m.agente + ': ' : '') + (alq ? 'alquiler' : 'venta') + (prop ? ' de ' + prop : '') + (monto ? ' por ' + monto : '')
          : (n.text || prop);
        break;
      }
      case 'portal_publicada':
        Object.assign(m, { ic: 'fa-circle-check', col: 'verde', titulo: `Publicada en ${n.userName || 'el portal'}`, ctx: prop });
        m.ir = alProp;
        break;
      case 'portal_sin_cupo':
        Object.assign(m, { ic: 'fa-ban', col: 'rojo', titulo: `Sin lugar en ${n.userName || 'el portal'}`, ctx: prop, txt: n.text || '' });
        m.ir = portales(_portalDe(n.userName) || 'casasymas');
        break;
      case 'portal_error':
        Object.assign(m, { ic: 'fa-triangle-exclamation', col: 'rojo', titulo: `Revisar ${n.userName || 'el portal'}`, ctx: prop, txt: n.text || '' });
        m.ir = portales(_portalDe(n.userName) || 'ml');
        if (n.subtipo === 'consultas') {
          // El portal mandó una consulta y el CRM no la tomó: se ve en el diagnóstico.
          Object.assign(m, { fam: 'gestion', titulo: `Consultas de ${n.userName || 'un portal'} que no entran`, boton: { txt: 'Ver qué pasa', ic: 'fa-stethoscope' } });
          m.ir = { a: 'consultas' };
        }
        break;
      case 'ml_error':
        Object.assign(m, { ic: 'fa-triangle-exclamation', col: 'rojo', titulo: 'Problema en Mercado Libre', ctx: prop, txt: n.text || '' });
        m.ir = portales('ml');
        break;
      case 'refresh_token':
      case 'authorization_code':
        Object.assign(m, { fam: 'gestion', ic: 'fa-key', col: 'ambar', titulo: 'Reconectar Mercado Libre', txt: n.text || '' });
        m.ir = { a: 'url', url: 'conectar-ml.html' };
        break;
      case 'retiro':
        Object.assign(m, { fam: 'gestion', ic: 'fa-money-bill-transfer', col: 'ambar', titulo: 'Solicitud de retiro', txt: n.text || '' });
        m.toastTexto = _sinEmoji(n.userName);
        m.boton = { txt: 'Revisar', ic: 'fa-arrow-right' };
        m.ir = { a: 'url', url: 'retiros-admin.html' };
        break;
      case 'retiro_estado': {
        const t = _sinEmoji(n.userName) || 'Tu retiro';
        const rech = /rechaz/i.test(t), pag = /acredit/i.test(t + ' ' + (n.text || ''));
        Object.assign(m, { fam: 'gestion', ic: rech ? 'fa-circle-xmark' : pag ? 'fa-sack-dollar' : 'fa-circle-check',
          col: rech ? 'rojo' : pag ? 'verde' : 'azul', titulo: t, txt: n.text || '' });
        m.ir = { a: 'url', url: 'finanzas.html' };
        break;
      }
      // La Dirección corrigió un documento que generó esta persona: lleva a esa versión,
      // en Generar documentos → Documentos generados.
      case 'documento_corregido':
        Object.assign(m, { fam: 'gestion', ic: 'fa-file-pen', col: 'ambar', titulo: _sinEmoji(n.userName) || 'Corrigieron un documento tuyo',
          ctx: n.propertyTitle || '', txt: n.text || '' });
        m.boton = { txt: 'Ver la versión nueva', ic: 'fa-arrow-right' };
        m.ir = { a: 'url', url: n.url || 'generar-documentos.html#registro' };
        break;
      // Canjes de Recompensas: el pedido le llega al admin y la respuesta al agente.
      case 'canje':
        Object.assign(m, { fam: 'gestion', ic: 'fa-gift', col: 'ambar', titulo: 'Pedido de canje', txt: n.text || '' });
        m.toastTexto = _sinEmoji(n.userName);
        m.boton = { txt: 'Revisar', ic: 'fa-arrow-right' };
        m.ir = { a: 'url', url: 'recompensas.html#canjes' };
        break;
      case 'canje_estado': {
        const st = n.subtipo || '';
        Object.assign(m, { fam: 'gestion', ic: st === 'rechazado' ? 'fa-circle-xmark' : st === 'entregado' ? 'fa-gift' : 'fa-circle-check',
          col: st === 'rechazado' ? 'rojo' : st === 'entregado' ? 'verde' : 'azul', titulo: _sinEmoji(n.userName) || 'Tu canje', txt: n.text || '' });
        m.ir = { a: 'url', url: 'recompensas.html#miscanjes' };
        break;
      }
      case 'admin_pendiente': {
        const S = _PANEL_SUBTIPO[n.subtipo] || { t: _sinEmoji(n.userName) || 'Pendiente del panel', ic: 'fa-clipboard-check', col: 'gris', tab: 'bandeja' };
        Object.assign(m, { fam: 'gestion', ic: S.ic, col: S.col, titulo: S.t, txt: n.text || '' });
        m.ir = { a: 'panel', tab: S.tab };
        break;
      }
      case 'postulacion':
        Object.assign(m, { fam: 'gestion', ic: 'fa-briefcase', col: 'indigo', titulo: 'Nueva postulación', txt: n.text || '' });
        m.ir = { a: 'panel', tab: 'postulaciones' };
        break;
      case 'revision_rechazada': {
        const que = String(n.propertyTitle || n.text || '');
        Object.assign(m, { fam: 'gestion', ic: 'fa-file-circle-xmark', col: 'rojo', titulo: 'Informe rechazado', ctx: _cap(n.propertyTitle || ''), txt: n.text || '' });
        m.ir = { a: 'url', url: /gastos/i.test(que) ? 'gastos.html' : /terreno/i.test(que) ? 'terreno.html' : 'tasador.html' };
        break;
      }
      case 'revision_aprobada':
      case 'revision_corregida': {
        // La Dirección aprobó (o corrigió y aprobó) una tasación: ya se puede bajar el PDF.
        const corregida = tipo === 'revision_corregida';
        Object.assign(m, { fam: 'gestion', ic: corregida ? 'fa-pen-ruler' : 'fa-circle-check', col: 'verde',
          titulo: _sinEmoji(n.userName) || (corregida ? 'Tasación corregida' : 'Tasación aprobada'), ctx: n.propertyTitle || '', txt: n.text || '' });
        const url = n.url || 'tasador.html#misTasaciones';
        m.boton = { txt: /tasador/.test(url) ? 'Ir a Mis tasaciones' : 'Abrir el cálculo', ic: 'fa-file-arrow-down' };
        m.ir = { a: 'url', url };
        break;
      }
      case 'turno':
      case 'reunion': {
        // Agenda: turnos para reservar con la Dirección y reuniones de equipo.
        // Llevan a la agenda en el día del turno o de la reunión.
        const st = n.subtipo || '';
        const baja = st === 'cancelado' || st === 'cancelada';
        Object.assign(m, { fam: 'gestion', ic: baja ? 'fa-calendar-xmark' : tipo === 'reunion' ? 'fa-people-group' : 'fa-calendar-check',
          col: baja ? 'rojo' : st === 'cambio' ? 'ambar' : 'verde', titulo: _sinEmoji(n.userName) || 'Agenda', txt: n.text || '' });
        const fecha = /^\d{4}-\d{2}-\d{2}$/.test(String(n.fecha || '')) ? n.fecha : '';
        let url = 'agenda.html' + (fecha ? '?fecha=' + fecha : '');
        if (st === 'nuevos') { url += (fecha ? '&' : '?') + 'turnos=1'; m.boton = { txt: 'Reservar', ic: 'fa-calendar-check' }; }
        m.ir = { a: 'url', url };
        break;
      }
      default:
        Object.assign(m, { titulo: _sinEmoji(n.userName) || 'Aviso', ctx: prop, txt: n.text || '' });
        m.ir = alProp;
    }
    return m;
  }

  // ---- Destinos ----
  // Adónde lleva un aviso cuando llega como notificación del sistema (la misma
  // lógica que usa el service worker): lo que se resuelve en la campanita
  // (consultas, decisiones, errores) abre el inicio con ese aviso a la vista.
  function urlDeAviso(n) {
    const m = modeloNotif(n);
    const ir = m.ir || {};
    let url = 'index.html';
    if (ir.a === 'url') url = ir.url;
    else if (ir.a === 'panel') url = 'admin.html#' + (_PANEL_NUEVO[ir.tab] || 'bandeja');
    else if (ir.a === 'form') url = 'propiedad-form.html?id=' + encodeURIComponent(ir.pid);
    else if (ir.a === 'prop' && m.fam !== 'consultas' && n.type !== 'despublicar_confirmar') url = 'propiedad.html?id=' + encodeURIComponent(ir.pid);
    const u = new URL(url, window.location.href);
    u.searchParams.set('aviso', n.id);
    return u.href;
  }
  function irAUrlDeAviso(url) {
    try {
      const x = new URL(url, window.location.href);
      if (x.origin === window.location.origin && /\/(index\.html)?$/.test(x.pathname)) { abrirAvisoDesdeUrl(x.href); return; }
      window.location.href = x.href;
    } catch (e) { /* dirección inválida */ }
  }
  // Clic del service worker con esta pestaña abierta, o dirección con ?aviso=.
  function abrirAvisoDesdeUrl(url) {
    try {
      const u = new URL(url, window.location.href);
      const id = u.searchParams.get('aviso');
      if (!id && !u.searchParams.has('avisos')) return;
      if (_notifsCargadas) abrirAviso(id || null);
      else _avisoPendiente = { id: id || null };
    } catch (e) { /* dirección inválida */ }
  }
  function aplicarAvisoPendiente() {
    if (!_avisoPendiente || !_notifsCargadas) return;
    const id = _avisoPendiente.id;
    _avisoPendiente = null;
    abrirAviso(id);
  }
  const _esCelular = () => window.matchMedia('(max-width: 640px)').matches;
  function ejecutarDestino(ir) {
    if (!ir) return;
    if (ir.a === 'prop') { closeNotifications(); openPropertyTab(ir.pid); }
    else if (ir.a === 'form') { closeNotifications(); openPropertyFormTab(ir.pid); }
    else if (ir.a === 'portales') {
      closeNotifications();
      // El modal de portales necesita la propiedad en memoria; si no está, a su página.
      if (properties.some(p => p.id === ir.pid)) openMLModal(ir.pid, { portal: ir.portal || 'ml' });
      else openPropertyTab(ir.pid);
    }
    else if (ir.a === 'panel') abrirPanelDesdeNotif(ir.tab);
    else if (ir.a === 'consultas') abrirConsultasPortales();
    else if (ir.a === 'asignar') abrirAsignarConsulta(ir.id);
    else if (ir.a === 'url') { closeNotifications(); window.location.href = ir.url; }
  }
  // Clic en un aviso: queda leído y lleva a donde corresponde.
  function clicAviso(id) {
    const n = buscarAviso(id);
    if (!n) return;
    const ir = modeloNotif(n).ir;
    if (!ir || ir.a === 'expandir') {
      // Sin adónde ir (una consulta sin propiedad): se despliega el texto completo.
      if (_notifAbiertas.has(id)) _notifAbiertas.delete(id); else _notifAbiertas.add(id);
      marcarLeida(id);
      renderNotifications();
      return;
    }
    const sale = ir.a === 'url' || ir.a === 'panel' || (ir.a === 'prop' && _esCelular());
    if (!sale) {
      // Pestaña nueva o modal: se abre YA, dentro del clic (si no, el navegador
      // puede bloquear la pestaña nueva), y la lectura se guarda en paralelo.
      ejecutarDestino(ir);
      marcarLeida(id);
      return;
    }
    // Se va de esta página: primero se guarda la lectura (si la página se cierra
    // antes, se pierde), con tope de tiempo para no trabar el clic.
    Promise.race([marcarLeida(id), new Promise(r => setTimeout(r, 1200))]).then(() => ejecutarDestino(ir));
  }
  // Compatibilidad con los nombres anteriores.
  function handleNotificationClick(ni) { clicAviso(ni); }
  function handleCrmNotifClick(ni) { clicAviso(ni); }

  // ---- Se marcan solas al abrir la campanita ----
  // Lo que se ve en el panel queda leído (y con la hora, readAt), sin tener que
  // tocarlo: así la Dirección sabe si el agente vio una consulta. Para que el que
  // abre distinga igual lo nuevo, esas tarjetas siguen resaltadas media hora, o
  // hasta que las toca. Quedan afuera las decisiones pendientes y lo que se dejó
  // sin leer a mano. Cada uno marca solo SUS avisos: mirar los de otro no los toca.
  const RESALTE_MS = 30 * 60000;
  let _resaltadas = null;               // id -> cuándo se marcó sola (queda en este dispositivo)
  const _dejadasSinLeer = new Set();
  const _claveResalte = () => 'mvNotifNuevas_' + (currentUser ? currentUser.uid : '');
  function _leerResaltadas() {
    if (_resaltadas) return _resaltadas;
    let o = {};
    try { o = JSON.parse(localStorage.getItem(_claveResalte())) || {}; } catch (e) { /* sin storage */ }
    _resaltadas = new Map(Object.entries(o).filter(([, ms]) => Date.now() - ms < RESALTE_MS));
    return _resaltadas;
  }
  function _guardarResaltadas() {
    try { localStorage.setItem(_claveResalte(), JSON.stringify(Object.fromEntries(_leerResaltadas()))); } catch (e) { /* sin storage */ }
  }
  // Nueva para quien mira: sin leer, o recién marcada sola.
  function esNueva(n) { return !n.read || Date.now() - (_leerResaltadas().get(n.id) || 0) < RESALTE_MS; }
  // Lo que se guarda al marcar leída. La hora es la de la primera vez.
  function _datosLeida(n) { return n && n.readAt ? { read: true } : { read: true, readAt: new Date().toISOString() }; }
  function _panelNotifAbierto() {
    const d = document.getElementById('notificationDropdown');
    return !!d && d.classList.contains('active');
  }
  function marcarVistasAlAbrir() {
    // Con la pestaña tapada nadie la está viendo: se marcan al volver.
    if (!currentUser || !_notifsCargadas || document.hidden || !_panelNotifAbierto()) return;
    const nuevas = notifications.filter(n => !n.read && !_dejadasSinLeer.has(n.id) && !_esDecisionPendiente(n)
      && !(n.type === 'cierre_pendiente' && !n.resuelta));
    if (!nuevas.length) return;
    const datos = new Map(nuevas.map(n => [n.id, _datosLeida(n)]));
    nuevas.forEach(n => { _leerResaltadas().set(n.id, Date.now()); Object.assign(n, datos.get(n.id)); });
    _guardarResaltadas();
    renderNotifications();
    escribirEnLotes([...datos.keys()], (b, ref) => b.update(ref, datos.get(ref.id))).then(fallidos => {
      if (!fallidos.length) return;
      console.warn('No se pudieron marcar como leídas:', fallidos.length);
      fallidos.forEach(id => { const n = buscarAviso(id); if (n) n.read = false; });
      renderNotifications();
    });
  }
  document.addEventListener('visibilitychange', marcarVistasAlAbrir);

  // ---- ¿El agente vio la consulta? (Dirección) ----
  // De cada consulta hay una copia por destinatario, con el mismo id terminado en
  // el uid de cada uno. Desde la copia propia se llega a la del agente dueño de la
  // propiedad y se mira si la leyó. Las que ya la vieron no se vuelven a pedir; el
  // resto se repregunta mientras el panel está abierto.
  const _vistasAgente = new Map();      // id de la copia -> { pedida, existe, read, readAt }
  function _idCopiaAgente(n) {
    const yo = currentUser && currentUser.uid;
    if (!yo || !isAdminUser() || !String(n.id).endsWith('_' + yo)) return '';
    const du = duenoConsulta(n);
    return du && du.uid && !du.direccion ? n.id.slice(0, -yo.length) + du.uid : '';
  }
  async function pedirVistasAgentes() {
    if (!isAdminUser() || document.hidden || !_panelNotifAbierto()) return;
    const ahora = Date.now();
    const ids = [];
    notifications.forEach(n => {
      if (modeloNotif(n).fam !== 'consultas') return;
      const id = _idCopiaAgente(n);
      if (!id) return;
      const v = _vistasAgente.get(id);
      const vieja = ahora - _msDe(n.createdAt) > 7 * 86400000;
      if (v && (v.read || v.readAt || vieja || ahora - v.pedida < 50000)) return;
      _vistasAgente.set(id, Object.assign({}, v, { pedida: ahora }));
      ids.push(id);
    });
    if (!ids.length) return;
    const uid = currentUser.uid;
    const tramos = [];
    for (let i = 0; i < ids.length; i += 30) tramos.push(ids.slice(i, i + 30));
    await Promise.all(tramos.map(async tramo => {
      try {
        const s = await db.collection('notifications').where(firebase.firestore.FieldPath.documentId(), 'in', tramo).get();
        if (!currentUser || currentUser.uid !== uid) return;
        s.docs.forEach(d => {
          const x = d.data() || {};
          _vistasAgente.set(d.id, { pedida: ahora, existe: true, read: !!x.read, readAt: x.readAt || '' });
        });
      } catch (e) { console.warn('No se pudo ver si los agentes leyeron las consultas:', e && e.message); }
    }));
    renderNotifications();
  }
  // "La vio hace 2 h" / "Todavía no la vio". Dejarla sin leer después no borra que la vio.
  function htmlVista(x) {
    const vio = !!(x.read || x.readAt);
    let cuando = '';
    if (x.readAt) {
      const h = horaCorta(x.readAt);
      cuando = !h ? '' : h === 'Ahora' ? ' recién' : /^\d+ (min|h|días?)$/.test(h) ? ' hace ' + h : ' el ' + h;
    }
    return `<span class="nt-asoc-leida${vio ? ' si' : ''}"><i class="fas ${vio ? 'fa-check-double' : 'fa-circle'}"></i> ${vio ? 'La vio' + cuando : 'Todavía no la vio'}</span>`;
  }
  // Sin la copia del agente (la borró, o la propiedad cambió de manos) no se dice nada.
  function vistaDelAgente(n) {
    const id = _idCopiaAgente(n), v = id && _vistasAgente.get(id);
    return v && v.existe ? htmlVista(v) : '';
  }

  // ---- Leída / no leída ----
  // Se marca en pantalla al instante y se guarda atrás; si no se pudo guardar,
  // vuelve como estaba.
  function marcarLeida(id, valor = true) {
    const n = buscarAviso(id);
    if (!n) return Promise.resolve();
    const estabaResaltada = _leerResaltadas().delete(id);
    if (estabaResaltada) _guardarResaltadas();
    if (valor) _dejadasSinLeer.delete(id); else _dejadasSinLeer.add(id);
    if (!!n.read === valor) { if (estabaResaltada) renderNotifications(); return Promise.resolve(); }
    const datos = valor ? _datosLeida(n) : { read: false };
    Object.assign(n, datos);
    renderNotifications();
    return db.collection('notifications').doc(id).update(datos).catch(e => {
      if (e && e.code === 'not-found') { quitarAvisosLocales([id]); renderNotifications(); return; }
      n.read = !valor;
      renderNotifications();
      console.warn('No se pudo marcar la notificación:', e && e.message);
    });
  }
  function alternarLeida(id) { const n = buscarAviso(id); if (n) marcarLeida(id, esNueva(n)); }

  // Escribe en lotes de a 400 (Firestore acepta hasta 500 por lote). Si un lote
  // falla (por ejemplo, un aviso que otro dispositivo ya borró), ese tramo se
  // reintenta de a uno para que un solo documento no frene a los demás.
  // Devuelve los ids que no se pudieron escribir.
  async function escribirEnLotes(ids, operar) {
    const fallidos = [];
    for (let i = 0; i < ids.length; i += 400) {
      const tramo = ids.slice(i, i + 400);
      try {
        const b = db.batch();
        tramo.forEach(id => operar(b, db.collection('notifications').doc(id)));
        await b.commit();
      } catch (e) {
        const r = await Promise.allSettled(tramo.map(id => {
          const uno = db.batch();
          operar(uno, db.collection('notifications').doc(id));
          return uno.commit();
        }));
        r.forEach((x, j) => { if (x.status === 'rejected' && !(x.reason && x.reason.code === 'not-found')) fallidos.push(tramo[j]); });
      }
    }
    return fallidos;
  }
  // "Marcar leídas": TODAS las sin leer, no solo las 50 cargadas (antes las más
  // viejas quedaban sin leer para siempre y el contador nunca bajaba a cero).
  async function markAllAsRead(e) {
    if (e && e.stopPropagation) e.stopPropagation();
    if (!currentUser) return;
    // Con una carpeta abierta, solo las de esa carpeta.
    const enCarpeta = !!_notifCarpeta;
    const cuales = (enCarpeta ? avisosDeCarpeta() : notifications).filter(esNueva);
    const ids = new Set(cuales.map(n => n.id));
    const datos = new Map(cuales.filter(n => !n.read).map(n => [n.id, _datosLeida(n)]));
    cuales.forEach(n => { _leerResaltadas().delete(n.id); _dejadasSinLeer.delete(n.id); Object.assign(n, datos.get(n.id)); });
    _guardarResaltadas();
    renderNotifications();
    if (!enCarpeta) try {
      const s = await db.collection('notifications').where('ownerId', '==', currentUser.uid).where('read', '==', false).get();
      s.docs.forEach(d => { ids.add(d.id); if (!datos.has(d.id)) datos.set(d.id, _datosLeida(d.data())); });
    } catch (err) { console.warn('No se pudieron buscar las anteriores sin leer:', err && err.message); }
    if (!ids.size) return;
    const fallidos = await escribirEnLotes([...datos.keys()], (b, ref) => b.update(ref, datos.get(ref.id)));
    if (fallidos.length) {
      fallidos.forEach(id => { const n = buscarAviso(id); if (n) n.read = false; });
      renderNotifications();
      showToast('No se pudieron marcar todas', `Quedaron ${fallidos.length} sin marcar. Probá de nuevo.`, 'fa-exclamation-triangle');
    } else {
      showToast('Listo', ids.size === 1 ? '1 notificación marcada como leída' : `${ids.size} notificaciones marcadas como leídas`, 'fa-check-double');
    }
  }
  // Decisión pendiente: nunca se borra con la limpieza (el botón está adentro).
  const _esDecisionPendiente = (n) => n && n.type === 'despublicar_confirmar' && !n.handled;

  // ---- Toasts y avisos del sistema para lo nuevo ----
  // Toast que se puede tocar: lleva al aviso. El texto dice lo que es (antes
  // TODO salía como "Nueva consulta: X consultó sobre Y", también un retiro o un
  // error de un portal).
  function toastAviso({ titulo, texto, icono, color, alTocar }) {
    const c = document.getElementById('toastContainer');
    if (!c) return;
    const t = document.createElement('div');
    t.className = 'toast toast-aviso' + (alTocar ? ' tocable' : '');
    t.setAttribute('role', 'status');
    t.innerHTML = `<div class="toast-icon${color ? ' nt-c-' + color : ''}"><i class="fas ${icono || 'fa-bell'}"></i></div><div class="toast-content"><strong></strong><p></p></div>`;
    t.querySelector('strong').textContent = titulo || '';
    t.querySelector('p').textContent = texto || '';
    const cerrar = () => { t.classList.add('hiding'); setTimeout(() => t.remove(), 300); };
    if (alTocar) t.addEventListener('click', (ev) => { ev.stopPropagation(); cerrar(); alTocar(); });
    c.appendChild(t);
    setTimeout(cerrar, 6500);
  }
  // Título y texto cortos de un aviso, para el toast y el aviso del sistema.
  function textosAviso(m) {
    const titulo = m.toastTitulo || m.titulo;
    let texto = m.toastTexto || '';
    if (!texto) {
      const partes = [];
      if (m.toastTitulo && m.titulo !== m.toastTitulo) partes.push(m.titulo);
      if (m.ctx) partes.push(m.ctx);
      texto = partes.join(' — ') || m.txt || '';
    }
    texto = String(texto).replace(/\s+/g, ' ').trim();
    return { titulo, texto: texto.length > 140 ? texto.slice(0, 137) + '…' : texto };
  }
  function anunciarNuevas(nuevas) {
    nuevas.forEach(n => _notifAnunciadas.add(n.id));
    const panel = document.getElementById('notificationDropdown');
    if (document.visibilityState === 'visible' && panel && panel.classList.contains('active')) {
      // Con la campanita abierta el aviso aparece arriba de todo: se resalta en vez de tapar con un toast.
      _notifFoco = { id: nuevas[0].id, hasta: Date.now() + 2600 };
      renderNotifications();
      return;
    }
    if (document.visibilityState === 'visible') {
      if (nuevas.length > 2) {
        toastAviso({ titulo: `${nuevas.length} notificaciones nuevas`, texto: 'Tocá para verlas', icono: 'fa-bell', alTocar: () => abrirAviso(null) });
        return;
      }
      nuevas.forEach(n => {
        const m = modeloNotif(n), t = textosAviso(m);
        toastAviso({ titulo: t.titulo, texto: t.texto, icono: m.ic, color: m.col, alTocar: () => abrirAviso(n.id) });
      });
      return;
    }
    // Pestaña en segundo plano: aviso del sistema. Lleva la misma etiqueta que el
    // push del servidor (mv-ID), así en el dispositivo que recibe el push nunca
    // salen dos: el segundo reemplaza al primero sin volver a sonar.
    nuevas.slice(0, 3).forEach(n => {
      const m = modeloNotif(n), t = textosAviso(m);
      mostrarAvisoSistema(t.titulo, {
        body: t.texto, tag: 'mv-' + n.id, renotify: false, requireInteraction: !!m.urgente,
        data: { url: urlDeAviso(n), tipo: n.type || '', notifId: n.id }
      });
    });
  }

  // ---- Contadores: campanita, barra de abajo, pestaña del navegador e ícono de la app ----
  const _tituloBase = String(document.title || 'MALAVE').replace(/^\(\d+\+?\)\s*/, '');
  let _ultimoContador = null;
  function pintarContadores(uc, mas) {
    const txt = uc > 99 ? '99+' : uc + (mas ? '+' : '');
    const b = document.getElementById('notificationBadge'),
      be = document.getElementById('notificationBell'),
      bb = document.getElementById('bbBadge');
    if (b) { b.textContent = txt; b.classList.toggle('hidden', uc === 0); }
    if (be) be.classList.toggle('has-unread', uc > 0);
    if (bb) { bb.textContent = txt; bb.classList.toggle('hidden', uc === 0); }
    const clave = currentUser ? txt + '|' + uc : 'fuera';
    if (clave === _ultimoContador) return;
    _ultimoContador = clave;
    // "(3) MALAVE | Inmobiliaria": se ve desde otra pestaña que hay algo nuevo.
    document.title = currentUser && uc ? `(${txt}) ${_tituloBase}` : _tituloBase;
    // Número sobre el ícono de la app instalada (celular y compu, donde se pueda).
    try {
      if (navigator.setAppBadge) {
        const p = currentUser && uc ? navigator.setAppBadge(uc) : navigator.clearAppBadge();
        if (p && p.catch) p.catch(() => {});
      }
    } catch (e) { /* sin soporte */ }
  }

  // ==========================================================================
  // CARPETAS POR AGENTE (solo Dirección)
  // --------------------------------------------------------------------------
  // A la Dirección le llega lo de todo el equipo mezclado. La pestaña "Por agente"
  // lo junta en una carpeta por persona, más "Mis avisos" (sus propiedades, sus
  // clientes) y "Generales" (lo que no es de ningún agente: postulaciones,
  // solicitudes del sitio, consultas sin propiedad). Las tarjetas llevan además
  // una etiqueta con el agente, que abre su carpeta.
  // No se guarda nada: sale de la propiedad del aviso y, si no tiene, del nombre
  // que escribe el servidor (functions/index.js) en ese tipo de aviso.
  // ==========================================================================
  const CARPETAS_HISTORIAL = 150;       // avisos viejos que se traen al abrirlas
  let _notifFamilia = null;             // categoría elegida en Todas o Nuevas (null = todas)
  let _notifCarpeta = null;             // clave de la carpeta abierta (null = la lista de carpetas)
  let _carpetasConHistorial = false;
  const _TIPOS_MIOS = new Set(['crm_seguimiento', 'crm_pausa', 'crm_consultas', 'retiro_estado', 'canje_estado',
    'documento_corregido', 'revision_aprobada', 'revision_corregida', 'revision_rechazada', 'turno', 'reunion']);
  const _claveNombre = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
  // El agente que nombra un aviso en su texto o en un campo propio.
  function _nombreEnAviso(n) {
    const t = String(n.text || '');
    const saca = (re) => (t.match(re) || [])[1] || '';
    switch (n.type) {
      case 'cierre_pendiente': return n.cierreAgente || '';
      case 'retiro': case 'canje': return _sinEmoji(n.userName);
      case 'reserva_caida': return saca(/\(([^()]+)\)\. La propiedad volvió/);
      case 'propiedad_reservada': return saca(/^(.+?) marcó como reservada/);
      case 'despublicar_confirmar': return saca(/^(.+?) pide dar de baja/) || n.solicitadoPor || '';
      case 'admin_pendiente': return n.subtipo === 'revision' ? saca(/^(.+?) guardó /) : '';
      default: return '';
    }
  }
  function _carpetaDeUid(uid) {
    if (currentUser && uid === currentUser.uid) return { clave: 'mios' };
    const u = allUsers[uid];
    return u ? { clave: 'u:' + uid, uid, nombre: u.name || u.email || 'Agente' } : null;
  }
  // En qué carpeta va un aviso: { clave, nombre, uid }.
  function carpetaDeAviso(n) {
    if (_TIPOS_MIOS.has(n.type)) return { clave: 'mios' };
    // Un cierre es de quien lo registró, aunque la propiedad sea de otro.
    const prop = n.propertyId && n.type !== 'cierre_pendiente' ? properties.find(p => p.id === n.propertyId) : null;
    const porProp = prop && prop.ownerId ? _carpetaDeUid(prop.ownerId) : null;
    if (porProp) return porProp;
    const nombre = String(_nombreEnAviso(n) || (prop && prop.ownerName) || '').trim();
    if (nombre && !/^(un|el) agente$/i.test(nombre)) {
      const k = _claveNombre(nombre);
      const uids = Object.keys(allUsers).filter(uid => _claveNombre(allUsers[uid].name || allUsers[uid].email) === k);
      if (uids.length === 1) return _carpetaDeUid(uids[0]);
      return { clave: 'n:' + k, nombre };   // ya no está en el equipo, o hay dos con ese nombre
    }
    if (n.type === 'cierre_pendiente' && n.propertyId) {
      const p = properties.find(x => x.id === n.propertyId);
      const c = p && p.ownerId ? _carpetaDeUid(p.ownerId) : null;
      if (c) return c;
    }
    return { clave: 'general' };
  }
  // Etiqueta con el agente; tocarla abre su carpeta. Adentro de la carpeta no hace falta.
  function etiquetaCarpeta(n, texto) {
    if (!isAdminUser() || _notifCarpeta) return '';
    const c = carpetaDeAviso(n);
    if (!c.nombre) return '';
    return `<button class="nt-etq nt-etq-ag nt-etq-btn" data-acc="carpeta" data-carpeta="${mvEsc(c.clave)}" title="Ver todo lo de ${mvEsc(c.nombre)}"><i class="fas fa-user-tie"></i> ${mvEsc(texto || c.nombre)}</button>`;
  }
  // Las carpetas con avisos: primero la propia, después los agentes (con sin leer
  // arriba y, a igualdad, lo más nuevo) y al final las generales.
  function armarCarpetas() {
    const m = new Map();
    notifications.forEach(n => {   // vienen del más nuevo al más viejo
      const c = carpetaDeAviso(n);
      let f = m.get(c.clave);
      if (!f) { f = Object.assign({ avisos: [], sinLeer: 0 }, c); m.set(c.clave, f); }
      f.avisos.push(n);
      if (esNueva(n)) f.sinLeer++;
    });
    const orden = (f) => f.clave === 'mios' ? 0 : f.clave === 'general' ? 2 : 1;
    return [...m.values()].sort((a, b) => orden(a) - orden(b) || (b.sinLeer > 0) - (a.sinLeer > 0)
      || _msDe(b.avisos[0].createdAt) - _msDe(a.avisos[0].createdAt));
  }
  function _nombreCarpeta(f) {
    return f.clave === 'mios' ? 'Mis avisos' : f.clave === 'general' ? 'Generales' : (f.nombre || 'Agente');
  }
  function _avatarCarpeta(f) {
    if (f.clave === 'mios') return '<div class="nt-av nt-c-ambar"><i class="fas fa-house-user"></i></div>';
    if (f.clave === 'general') return '<div class="nt-av nt-c-gris"><i class="fas fa-inbox"></i></div>';
    const u = f.uid && allUsers[f.uid];
    const foto = u && u.profilePhoto ? safeUrl(u.profilePhoto) : '';
    return foto ? `<div class="nt-av"><img src="${foto}" alt="" loading="lazy"></div>`
      : `<div class="nt-av nt-c-lead">${mvEsc(_iniciales(f.nombre))}</div>`;
  }
  function htmlCarpeta(f) {
    const n = f.avisos[0], m = modeloNotif(n);
    const ultimo = [m.titulo, m.ctx].filter(Boolean).join(' · ');
    return `<div class="nt-item nt-carpeta${f.sinLeer ? ' nt-nueva' : ''}" data-carpeta="${mvEsc(f.clave)}" role="button" tabindex="0">` +
      _avatarCarpeta(f) +
      `<div class="nt-cuerpo">` +
        `<div class="nt-fila"><span class="nt-tit">${mvEsc(_nombreCarpeta(f))}</span><span class="nt-hora">${horaCorta(n.createdAt)}</span></div>` +
        `<div class="nt-ctx">${mvEsc(ultimo)}</div>` +
        `<div class="nt-pista"><span>${f.avisos.length === 1 ? '1 aviso' : f.avisos.length + ' avisos'}</span></div>` +
      `</div>` +
      (f.sinLeer ? `<span class="nt-chip-n" title="Nuevas">${f.sinLeer > 99 ? '99+' : f.sinLeer}</span>` : '') +
      `<i class="fas fa-chevron-right nt-carpeta-ir"></i>` +
    `</div>`;
  }
  // Los avisos de la carpeta abierta (vacío si no hay ninguna abierta).
  function avisosDeCarpeta() {
    return _notifCarpeta ? notifications.filter(n => carpetaDeAviso(n).clave === _notifCarpeta) : [];
  }
  function abrirCarpeta(clave) {
    _notifCarpeta = clave || null;
    setNotifFiltro('agentes');
  }

  // ---- Pintado ----
  const _cssId = (id) => (window.CSS && CSS.escape) ? CSS.escape(String(id)) : String(id).replace(/["\\]/g, '\\$&');
  function horaCorta(t) {
    const d = new Date(t);
    if (isNaN(d)) return '';
    const s = Math.floor((Date.now() - d) / 1000);
    if (s < 60) return 'Ahora';
    const m = Math.floor(s / 60);
    if (m < 60) return `${m} min`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h} h`;
    const dy = Math.floor(h / 24);
    if (dy < 7) return dy === 1 ? '1 día' : `${dy} días`;
    const f = d.toLocaleDateString('es-UY', { day: 'numeric', month: 'short' }).replace('.', '');
    return d.getFullYear() !== new Date().getFullYear() ? `${f} ${d.getFullYear()}` : f;
  }
  function grupoDeFecha(t) {
    const d = new Date(t);
    if (isNaN(d)) return 'Anteriores';
    const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
    const dia = new Date(d); dia.setHours(0, 0, 0, 0);
    const dif = Math.round((hoy - dia) / 86400000);
    if (dif <= 0) return 'Hoy';
    if (dif === 1) return 'Ayer';
    if (dif < 7) return 'Esta semana';
    return 'Anteriores';
  }
  function _puntoLeida(n) {
    return `<button class="nt-punto" data-acc="leida" title="${esNueva(n) ? 'Marcar como leída' : 'Marcar como no leída'}" aria-label="${esNueva(n) ? 'Marcar como leída' : 'Marcar como no leída'}"></button>`;
  }
  function _claseItem(n, extra) {
    const foco = _notifFoco && _notifFoco.id === n.id && Date.now() < _notifFoco.hasta;
    return 'nt-item' + (esNueva(n) ? ' nt-nueva' : '') + (foco ? ' nt-foco' : '') + (_notifAbiertas.has(n.id) ? ' nt-abierta' : '') + (extra ? ' ' + extra : '');
  }
  function avatarNotif(n, m) {
    const foto = n.userPhoto ? safeUrl(n.userPhoto) : '';
    if (foto) return `<div class="nt-av"><img src="${foto}" alt="" loading="lazy"></div>`;
    if (m.persona) return `<div class="nt-av nt-c-lead">${mvEsc(_iniciales(m.titulo))}</div>`;
    return `<div class="nt-av nt-c-${m.col}"><i class="fas ${m.ic}"></i></div>`;
  }
  function accionesNotif(n, m) {
    const a = [];
    if (m.contacto) {
      const { tel, mail } = m.contacto;
      if (tel) {
        a.push(`<a class="notif-btn wa" data-acc="contacto" href="${notifWaLink(tel, n.propertyTitle, n.propertyId)}" target="_blank" rel="noopener"><i class="fab fa-whatsapp"></i> WhatsApp</a>`);
        a.push(`<a class="notif-btn" data-acc="contacto" href="tel:${String(tel).replace(/[^\d+]/g, '')}"><i class="fas fa-phone"></i> Llamar</a>`);
      }
      if (mail) a.push(`<a class="notif-btn" data-acc="contacto" href="mailto:${mvEsc(mail)}"><i class="fas fa-envelope"></i> Mail</a>`);
    }
    if (m.boton) a.push(`<button class="notif-btn ok" data-acc="ir"><i class="fas ${m.boton.ic || 'fa-arrow-right'}"></i> ${mvEsc(m.boton.txt)}</button>`);
    return a.length ? `<div class="notif-acc">${a.join('')}</div>` : '';
  }
  // Renglón de arriba: titular, por dónde llegó, hace cuánto y el punto de "sin leer".
  function _filaAviso(n, titulo, via, hora) {
    return `<div class="nt-fila"><span class="nt-tit">${titulo}</span>${via ? `<span class="nt-via">${mvEsc(via)}</span>` : ''}` +
      `<span class="nt-hora">${hora}</span>${_puntoLeida(n)}</div>`;
  }
  // Renglón chico de abajo: de qué agente es (lo ve la Dirección) y alguna aclaración.
  function _metaAviso(m, n) {
    const p = [];
    const carpeta = n && (!m.etiqueta || m.etiquetaAgente) ? etiquetaCarpeta(n, m.etiqueta) : '';
    if (carpeta) p.push(carpeta);
    else if (m.etiqueta) p.push(`<span class="nt-etq${m.etiquetaAgente ? ' nt-etq-ag' : ''}"><i class="fas ${m.etiquetaAgente ? 'fa-user-tie' : 'fa-house-user'}"></i> ${mvEsc(m.etiqueta)}</span>`);
    if (m.agente && !carpeta) p.push(`<span><i class="fas fa-user-tie"></i> ${mvEsc(m.agente)}</span>`);
    const vista = n && m.fam === 'consultas' ? vistaDelAgente(n) : '';
    if (vista) p.push(vista);
    if (m.pista) p.push(`<span><i class="fas fa-circle-info"></i> ${mvEsc(m.pista)}</span>`);
    return p.length ? `<div class="nt-pista">${p.join('')}</div>` : '';
  }
  function htmlAviso(n) {
    if (n.type === 'despublicar_confirmar') return tarjetaDespub(n);
    const m = modeloNotif(n);
    return `<div class="${_claseItem(n, m.destacada ? 'nt-dest' : '')}" data-id="${mvEsc(n.id)}" role="button" tabindex="0">` +
      avatarNotif(n, m) +
      `<div class="nt-cuerpo">` +
        _filaAviso(n, mvEsc(m.titulo), m.via, horaCorta(n.createdAt)) +
        (m.ctx ? `<div class="nt-ctx">${mvEsc(m.ctx)}</div>` : '') +
        (m.txt ? `<div class="nt-txt">${mvEsc(m.txt)}</div>` : '') +
        _metaAviso(m, n) +
        accionesNotif(n, m) +
      `</div>` +
    `</div>`;
  }
  function tarjetaDespub(n) {
    const e = estadoDespub(n);
    const hora = horaCorta(n.createdAt);
    const ctx = n.propertyTitle ? `<div class="nt-ctx">${mvEsc(n.propertyTitle)}</div>` : '';
    const etq = etiquetaCarpeta(n);
    if (!e.pendiente) {
      const R = {
        despublicada: { t: 'Despublicada', ic: 'fa-box-archive', col: 'gris' },
        mantenida:    { t: 'Se mantuvo publicada', ic: 'fa-circle-check', col: 'verde' },
        eliminada:    { t: 'La propiedad ya no existe', ic: 'fa-trash-can', col: 'gris' }
      }[e.resultado] || { t: 'Ya resuelta', ic: 'fa-check', col: 'gris' };
      const por = e.por ? ` por ${mvEsc(String(e.por).split(' ')[0])}` : '';
      return `<div class="${_claseItem(n)}" data-id="${mvEsc(n.id)}" role="button" tabindex="0">` +
        `<div class="nt-av nt-c-${R.col}"><i class="fas ${R.ic}"></i></div>` +
        `<div class="nt-cuerpo">${_filaAviso(n, R.t + por, '', e.at ? horaCorta(e.at) : hora)}${ctx}${etq ? `<div class="nt-pista">${etq}</div>` : ''}</div>` +
        `</div>`;
    }
    const prop = window._propsCargadas ? properties.find(x => x.id === n.propertyId) : null;
    const mo = motivoDespub(n, prop);
    if (!mo.solicitante && !n.solicitadoPor && /\(propietario\)/.test(n.text || '')) completarSolicitanteDespub(n);
    return `<div class="${_claseItem(n, 'nt-decision')}" data-id="${mvEsc(n.id)}" role="button" tabindex="0">` +
      `<div class="nt-av nt-c-rojo"><i class="fas fa-house-circle-xmark"></i></div>` +
      `<div class="nt-cuerpo">` +
        _filaAviso(n, '¿Despublicar propiedad?', '', hora) + ctx +
        (mo.texto ? `<div class="nt-txt">${mvEsc(mo.texto)}</div>` : '') +
        (mo.solicitante || etq ? `<div class="nt-pista">${etq}${mo.solicitante ? `<span><i class="fas fa-user"></i> Lo pidió ${mvEsc(mo.solicitante)}</span>` : ''}</div>` : '') +
        `<div class="notif-acc"><button class="notif-btn peligro" data-acc="despublicar"><i class="fas fa-box-archive"></i> Despublicar</button><button class="notif-btn" data-acc="mantener">Mantener</button></div>` +
      `</div></div>`;
  }
  // Aviso dentro del panel cuando este dispositivo no recibe notificaciones.
  function bannerPushPanel() {
    if (!currentUser) return '';
    const ua = navigator.userAgent || '';
    const esIOS = /iphone|ipad|ipod/i.test(ua);
    const instalada = window.navigator.standalone === true || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
    let tit, txt, btn;
    if (esIOS && !instalada) {
      tit = 'Recibí los avisos en tu iPhone'; txt = 'Agregá la app a tu pantalla de inicio y activalos desde ahí.'; btn = 'Cómo';
    } else if (!('Notification' in window) || Notification.permission === 'granted') {
      return '';
    } else if (Notification.permission === 'denied') {
      tit = 'Avisos bloqueados en este navegador'; txt = 'Desbloquealos para enterarte al instante de cada consulta.'; btn = 'Cómo';
    } else {
      tit = 'Activá los avisos en este dispositivo'; txt = 'Te llega una alerta con cada consulta, aunque tengas la app cerrada.'; btn = 'Activar';
    }
    return `<div class="nt-push"><i class="fas fa-bell-slash"></i><div><b>${tit}</b><span>${txt}</span></div><button data-acc="activar">${btn}</button></div>`;
  }
  function _vacio(ic, tit, txt) {
    return `<div class="nt-vacio"><i class="fas ${ic}"></i><b>${tit}</b>${txt ? `<span>${txt}</span>` : ''}</div>`;
  }
  function renderNotifications() {
    const l = document.getElementById('notificationList');
    // El número rojo cuenta lo sin leer; adentro del panel se cuenta lo nuevo, que
    // incluye lo que se marcó solo al abrir.
    const sinLeerTotal = notifications.filter(n => !n.read).length;
    const uc = notifications.filter(esNueva).length;
    const cursor = _cursorNotif();
    pintarContadores(sinLeerTotal, !!(sinLeerTotal && hayMasAtras() && cursor && !cursor.read));
    pedirVistasAgentes();
    if (!l) return;
    conectarPanelNotif();
    // Cabecera: cuántas nuevas y qué acciones tienen sentido.
    const pill = document.getElementById('ntNuevas');
    if (pill) { pill.textContent = uc === 1 ? '1 nueva' : `${uc > 99 ? '99+' : uc} nuevas`; pill.classList.toggle('hidden', !uc); }
    if (window._notifFiltro !== 'agentes' || !isAdminUser()) _notifCarpeta = null;
    // Con una carpeta abierta, "Marcar leídas" es solo para esa carpeta, y la
    // papelera (que borra las leídas de todos) no se muestra.
    const deCarpeta = avisosDeCarpeta();
    const bl = document.getElementById('ntBtnLeidas');
    if (bl) {
      bl.disabled = _notifCarpeta ? !deCarpeta.some(esNueva) : !uc;
      bl.title = _notifCarpeta ? 'Marcar como leídas las de esta carpeta' : 'Marcar todas como leídas';
      bl.setAttribute('aria-label', bl.title);
    }
    const bd = document.getElementById('ntBtnBorrar'); if (bd) bd.classList.toggle('hidden', !!_notifCarpeta);
    if (bd) bd.disabled = !notifications.some(n => !esNueva(n) && !_esDecisionPendiente(n));
    const bp = document.getElementById('ntBtnPortales'); if (bp) bp.classList.toggle('hidden', !isAdminUser());
    const fb = document.getElementById('notifFiltrosBar');
    // Mientras llega la primera respuesta no se dice "no hay": todavía no se sabe.
    if ((currentUser && !_notifsCargadas) || (!currentUser && perfilVisible())) {
      if (fb) fb.innerHTML = '';
      l.innerHTML = '<div class="nt-esq" aria-label="Cargando notificaciones"><span></span><i></i></div>'.repeat(4);
      return;
    }
    const banner = bannerPushPanel();
    // Arriba, las pestañas (qué lista se mira): Todas, Nuevas, Por agente
    // (Dirección) y Asociados (CEO). Abajo, las categorías, que achican la lista de
    // Todas o de Nuevas. En las otras dos pestañas no van.
    const verAsoc = esCEO() && (_asocCargados || _asocUnsubs.length);
    const nAsoc = verAsoc ? asocNuevos() : 0;
    const num = (n) => n ? `<span class="nt-chip-n">${n > 99 ? '99+' : n}</span>` : '';
    const barraDe = (activa, categorias) => {
      const tab = (k, t, n) => `<button class="nt-tab${activa === k ? ' active' : ''}" data-filtro="${k}" aria-pressed="${activa === k}">${t}${num(n)}</button>`;
      return `<div class="nt-tabs">${tab('todas', 'Todas', 0)}${tab('sinleer', 'Nuevas', uc)}${isAdminUser() ? tab('agentes', 'Por agente', 0) : ''}${verAsoc ? tab('asociados', 'Asociados', nAsoc) : ''}</div>` +
        (categorias ? `<div class="nt-cats">${categorias}</div>` : '');
    };
    if (window._notifFiltro === 'asociados' && !verAsoc) window._notifFiltro = 'todas';
    if (window._notifFiltro === 'asociados') {
      _asocMarcarVisto();
      if (fb) fb.innerHTML = barraDe('asociados');
      l.innerHTML = htmlListaAsociados();
      return;
    }
    if (!notifications.length) {
      if (fb) fb.innerHTML = verAsoc ? barraDe('todas') : '';
      l.innerHTML = banner + _vacio('fa-bell', 'No tenés notificaciones', 'Acá te avisamos de consultas nuevas, clientes para recontactar y novedades de tus propiedades.');
      return;
    }
    // Categorías: una por familia que tenga avisos (con sus no leídas).
    const modelos = new Map(notifications.map(n => [n.id, modeloNotif(n)]));
    const cuenta = {}, sinLeer = {};
    notifications.forEach(n => { const f = modelos.get(n.id).fam; cuenta[f] = (cuenta[f] || 0) + 1; if (esNueva(n)) sinLeer[f] = (sinLeer[f] || 0) + 1; });
    let filtro = window._notifFiltro || 'todas';
    if (filtro !== 'sinleer' && !(filtro === 'agentes' && isAdminUser())) filtro = 'todas';
    window._notifFiltro = filtro;
    if (_notifFamilia && !cuenta[_notifFamilia]) _notifFamilia = null;
    const familias = _NT_FAMILIAS.filter(([k]) => cuenta[k]);
    // Tocar la categoría activa la saca. Con una sola no hay nada para elegir.
    const cats = filtro !== 'agentes' && familias.length > 1
      ? familias.map(([k, t]) => `<button class="nt-cat${_notifFamilia === k ? ' active' : ''}" data-familia="${k}" aria-pressed="${_notifFamilia === k}">${t}${num(sinLeer[k])}</button>`).join('') : '';
    if (!cats) _notifFamilia = null;
    const barra = barraDe(filtro, cats);
    const pie = hayMasAtras()
      ? `<div class="nt-pie"><button class="nt-mas" data-acc="mas"${_notifCargandoMas ? ' disabled' : ''}>${_notifCargandoMas ? '<i class="fas fa-spinner fa-spin"></i> Cargando…' : 'Ver anteriores'}</button></div>` : '';
    if (filtro === 'agentes' && !_notifCarpeta) {
      if (fb) fb.innerHTML = barra;
      l.innerHTML = armarCarpetas().map(htmlCarpeta).join('') + pie;
      return;
    }
    if (_notifCarpeta) {
      const f = Object.assign({ avisos: deCarpeta }, deCarpeta.length ? carpetaDeAviso(deCarpeta[0]) : { clave: _notifCarpeta });
      if (fb) fb.innerHTML = `<div class="nt-carpeta-cab"><button data-carpeta="" title="Volver a las carpetas" aria-label="Volver a las carpetas"><i class="fas fa-arrow-left"></i></button>${_avatarCarpeta(f)}<b>${mvEsc(_nombreCarpeta(f))}</b><span>${deCarpeta.length === 1 ? '1 aviso' : deCarpeta.length + ' avisos'}</span></div>`;
    } else if (fb) fb.innerHTML = barra;
    const visibles = _notifCarpeta ? deCarpeta : notifications.filter(n => (filtro !== 'sinleer' || esNueva(n)) && (!_notifFamilia || modelos.get(n.id).fam === _notifFamilia));
    let html = _notifCarpeta ? '' : banner;
    if (!visibles.length) {
      html += filtro === 'sinleer'
        ? _vacio('fa-circle-check', 'Estás al día', _notifFamilia ? 'No hay nada nuevo en esta categoría.' : 'No tenés notificaciones nuevas.')
        : _vacio('fa-bell-slash', 'Nada por acá', 'No hay notificaciones en esta categoría.');
    } else {
      let grupo = '';
      visibles.forEach(n => {
        const g = grupoDeFecha(n.createdAt);
        if (g !== grupo) { grupo = g; html += `<div class="nt-grupo">${g}</div>`; }
        html += htmlAviso(n);
      });
    }
    html += pie;
    l.innerHTML = html;
  }

  // Un solo manejador para todo el panel (en vez de un onclick con el id metido
  // en cada tarjeta): tocar la tarjeta, el punto de leída, los botones, los filtros.
  let _panelNotifConectado = false;
  function conectarPanelNotif() {
    if (_panelNotifConectado) return;
    const l = document.getElementById('notificationList');
    const fb = document.getElementById('notifFiltrosBar');
    if (!l) return;
    _panelNotifConectado = true;
    l.addEventListener('click', (ev) => {
      const acc = ev.target.closest('[data-acc]');
      const item = ev.target.closest('.nt-item');
      const id = item ? item.getAttribute('data-id') : null;
      if (acc) {
        const que = acc.getAttribute('data-acc');
        if (que === 'contacto') { if (id) marcarLeida(id); return; }   // el enlace sigue su curso
        ev.preventDefault();
        if (que === 'leida') { if (id) alternarLeida(id); return; }
        if (que === 'mas') { verAnteriores(); return; }
        if (que === 'carpeta') { abrirCarpeta(acc.getAttribute('data-carpeta')); return; }
        if (que === 'activar') { activarNotificaciones(); return; }
        if (que === 'ir') { if (id) clicAviso(id); return; }
        if (que === 'despublicar' || que === 'mantener') {
          const n = id && buscarAviso(id);
          if (!n) return;
          const falso = { stopPropagation() {}, currentTarget: acc };
          // Mismo camino de siempre: releen la propiedad, deciden y dejan todas
          // las copias de Dirección resueltas y leídas.
          if (que === 'despublicar') confirmarDespublicacion(falso, n.id, n.propertyId);
          else mantenerPublicada(falso, n.id, n.propertyId);
        }
        return;
      }
      const carpeta = ev.target.closest('.nt-carpeta');
      if (carpeta) { abrirCarpeta(carpeta.getAttribute('data-carpeta')); return; }
      const asoc = ev.target.closest('[data-asoc]');
      if (asoc) { alternarAvisoAsociado(asoc.getAttribute('data-asoc')); return; }
      if (item && !ev.target.closest('a,button')) clicAviso(id);
    });
    l.addEventListener('keydown', (ev) => {
      if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.classList && ev.target.classList.contains('nt-item')) {
        ev.preventDefault();
        if (ev.target.hasAttribute('data-carpeta')) { abrirCarpeta(ev.target.getAttribute('data-carpeta')); return; }
        if (ev.target.hasAttribute('data-asoc')) { alternarAvisoAsociado(ev.target.getAttribute('data-asoc')); return; }
        clicAviso(ev.target.getAttribute('data-id'));
      }
    });
    if (fb) fb.addEventListener('click', (ev) => {
      const c = ev.target.closest('[data-filtro]');
      const cat = ev.target.closest('[data-familia]');
      if (cat) {
        const k = cat.getAttribute('data-familia');
        _notifFamilia = _notifFamilia === k ? null : k;
        setNotifFiltro(window._notifFiltro);
        return;
      }
      if (c) { _notifCarpeta = null; _notifFamilia = null; setNotifFiltro(c.getAttribute('data-filtro')); return; }
      if (ev.target.closest('[data-carpeta]')) abrirCarpeta(null);   // la flecha de volver
    });
  }
  // Los avisos de asociados solo se despliegan (texto completo y datos de contacto).
  function alternarAvisoAsociado(id) {
    const k = 'asoc:' + id;
    if (_notifAbiertas.has(k)) _notifAbiertas.delete(k); else _notifAbiertas.add(k);
    renderNotifications();
  }
  function setNotifFiltro(f) {
    window._notifFiltro = f;
    renderNotifications();
    // Las carpetas se arman con lo que está cargado: la primera vez se trae más
    // historial, para que no queden solo con lo de los últimos días.
    if (f === 'agentes' && !_carpetasConHistorial && hayMasAtras()) { _carpetasConHistorial = true; verAnteriores(CARPETAS_HISTORIAL); }
    const l = document.getElementById('notificationList');
    if (l) l.scrollTop = 0;
  }

  // ==========================================================================
  // CONSULTAS DE LOS PORTALES — ¿están llegando? (solo Dirección)
  // --------------------------------------------------------------------------
  // "No me llegan las consultas de InfoCasas" no se contesta mirando la
  // campanita: que el portal no la mande, que llegue y se rechace por la clave,
  // y que nadie haya consultado se ven igual (nada). El servidor junta lo que
  // pasó de verdad (función consultasPortales, que devuelve un "estado" por
  // portal) y acá se muestra en criollo, con lo que hay que hacer en cada caso.
  // Se abre con el estetoscopio de la cabecera de la campanita.
  // ==========================================================================
  let _cpDatos = null;
  function cerrarConsultasPortales() {
    const o = document.getElementById('cpOverlay');
    if (o) o.remove();
    document.removeEventListener('keydown', _cpTecla);
  }
  function _cpTecla(e) { if (e.key === 'Escape') cerrarConsultasPortales(); }
  // Fechas del servidor (ISO) y de Casas y Más ("2026-10-06 14:33:00", hora local).
  function _cpCuando(f) {
    if (!f) return 'sin fecha';
    const txt = String(f).trim();
    // Solo el día ("2026-10-06"): es una fecha local, no medianoche de Londres.
    const soloDia = txt.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (soloDia) return `el ${new Date(+soloDia[1], +soloDia[2] - 1, +soloDia[3]).toLocaleDateString('es-UY', { day: 'numeric', month: 'short' }).replace('.', '')}`;
    const d = new Date(txt.replace(' ', 'T'));
    if (isNaN(d)) return txt;
    const hora = d.toLocaleTimeString('es-UY', { hour: '2-digit', minute: '2-digit', hour12: false });
    if (d.toDateString() === new Date().toDateString()) return `hoy a las ${hora}`;
    return `el ${d.toLocaleDateString('es-UY', { day: 'numeric', month: 'short' }).replace('.', '')} a las ${hora}`;
  }
  const _cpN = (n, uno, varios) => `${n} ${n === 1 ? uno : varios}`;
  function _cpError(e) {
    const c = String((e && e.code) || '');
    if (/permission-denied/.test(c)) return 'Esta revisión es solo para la Dirección.';
    if (/unauthenticated/.test(c)) return 'Se venció la sesión. Volvé a entrar y probá de nuevo.';
    if (/not-found|unimplemented/.test(c)) return 'Esta revisión necesita la versión nueva del servidor, que todavía no está subida.';
    return 'No se pudo consultar al servidor. Si recién actualizaste la página y todavía no subiste el servidor, es por eso; si no, probá de nuevo en un momento.';
  }

  // ---- Qué decir de cada portal según el estado que devuelve el servidor ----
  function _cpInfocasas(ic) {
    const R = ic.recibidas || {}, X = ic.rechazadas || {}, A = ic.avisos || {};
    const t = { portal: 'InfoCasas', clave: 'infocasas', tono: 'ojo', titulo: '', detalle: '', hacer: '', botones: [], datos: [], notas: [] };
    const pedir = { acc: 'copiar', txt: 'Copiar el pedido para InfoCasas', ic: 'fa-copy' };
    switch (ic.estado) {
      case 'nada':
        t.tono = 'mal';
        t.titulo = 'El CRM no tiene registro de ninguna consulta de InfoCasas';
        t.detalle = 'No quedó anotado ningún envío. El CRM no las puede ir a buscar: InfoCasas se las tiene que mandar, una por una, y mientras no lo haga quedan solo en su panel. Ojo: hasta esta versión, una consulta que llegaba con la clave mal o en un formato que el CRM no leía se rechazaba sin dejar rastro. Desde ahora queda anotada acá.';
        t.hacer = 'Pedile a tu ejecutivo de InfoCasas que confirme que el envío de consultas al CRM está activo. El mensaje ya está armado, con la dirección adonde las tienen que mandar. Si en unos días esto sigue en cero, es que no las están mandando.';
        t.botones.push(pedir);
        break;
      case 'ilegibles': {
        const U = X.ultimoSinDatos || {};
        t.tono = 'mal';
        t.titulo = `${_cpN(X.sinDatos, 'envío llegó', 'envíos llegaron')} sin clave y sin datos de nadie`;
        t.detalle = `El último, ${_cpCuando(X.ultimoSinDatosAt)}. Puede ser alguien probando la dirección, o InfoCasas mandando las consultas en un formato que el CRM todavía no entiende. Consultas que se hayan podido leer, ninguna.`;
        t.hacer = 'Pedile a InfoCasas que confirme cómo las está enviando. Con eso se ajusta el CRM.';
        t.botones.push(pedir);
        if (U.formato || U.tipoContenido) t.notas.push(`Así llegó el último: ${U.formato || 'formato desconocido'}${U.tipoContenido ? ` (${U.tipoContenido})` : ''}${U.bytes ? `, ${U.bytes} bytes` : ''}.`);
        break;
      }
      case 'rechazando':
        t.tono = 'mal';
        t.titulo = 'InfoCasas manda consultas, pero el CRM las rechaza por la clave';
        t.detalle = `${_cpN(X.total, 'envío rechazado', 'envíos rechazados')}; el último, ${_cpCuando(X.ultimoAt)}. Llegan ${X.ultimoMotivo === 'sin_clave' ? 'sin la clave acordada' : 'con una clave distinta de la acordada'}, así que el CRM no los toma.`;
        t.hacer = 'Pedile a InfoCasas que mande la clave acordada en el campo «key». Las consultas rechazadas siguen estando en su panel.';
        t.botones.push(pedir);
        if (X.campos && X.campos.length) t.notas.push(`Así llegó el último: ${X.formato || 'formato desconocido'}, con los campos ${X.campos.slice(0, 12).join(', ')}.`);
        break;
      case 'trabadas':
        t.titulo = _cpN(ic.porAvisar, 'consulta de InfoCasas llegó y no se avisó', 'consultas de InfoCasas llegaron y no se avisaron');
        // Solo se promete el reintento automático de las que de verdad lo tienen.
        t.detalle = 'Entraron bien al CRM, pero no se pudieron avisar en su momento.' +
          (R.enReintento >= ic.porAvisar ? ' El CRM lo vuelve a intentar solo cada 10 minutos.'
            : R.enReintento ? ` ${_cpN(R.enReintento, 'se reintenta sola', 'se reintentan solas')} cada 10 minutos; el resto, no.`
            : ' Estas ya no se reintentan solas.');
        t.hacer = (R.enReintento >= ic.porAvisar ? 'Si no querés esperar, se avisan ahora' : 'Se avisan ahora, con un toque') + ': se crean el cliente y el aviso que faltaron.';
        t.botones.push({ acc: 'reprocesar', txt: ic.porAvisar === 1 ? 'Avisarla ahora' : 'Avisarlas ahora', ic: 'fa-bell', primario: true });
        break;
      case 'formato':
        t.tono = 'mal';
        t.titulo = 'Las consultas de InfoCasas llegan, pero el CRM no las puede leer';
        t.detalle = `${_cpN(R.total, 'envío llegó', 'envíos llegaron')} con la clave correcta, en un formato que el CRM todavía no entiende. La Dirección recibió el aviso sin los datos del interesado, y cada envío quedó guardado tal cual llegó.`;
        t.hacer = 'Hay que ajustar el CRM a ese formato: con lo que quedó guardado alcanza. Mientras tanto, esas consultas se contestan desde el panel de InfoCasas.';
        break;
      case 'quieto':
        t.titulo = `InfoCasas no manda consultas desde hace ${ic.diasSinRecibir} días`;
        t.detalle = `La última llegó ${_cpCuando(R.ultimaAt)}. Si en su panel hay consultas más nuevas, el envío al CRM se cortó de su lado.`;
        t.hacer = 'Pedile a InfoCasas que revise el envío de consultas al CRM.';
        t.botones.push(pedir);
        break;
      case 'bien':
        t.tono = 'bien';
        t.titulo = 'Las consultas de InfoCasas están llegando';
        t.detalle = `La última, ${_cpCuando(R.ultimaAt)}. Llegaron ${R.ultimos30} en los últimos 30 días.`;
        break;
      default:
        t.tono = 'mal'; t.titulo = 'No se pudo revisar InfoCasas'; t.detalle = ic.mensaje || 'Probá de nuevo en un momento.';
        return t;
    }
    t.datos.push(['Recibidas', R.total || 0], ['Rechazadas por la clave', X.total || 0],
      ['Avisos en la campanita', (A.total || 0) + (A.total ? ` (${A.paraVos || 0} para vos)` : '')]);
    if (R.sinPropiedad) t.notas.push(`${_cpN(R.sinPropiedad, 'llegó', 'llegaron')} sin poder identificar la propiedad: ${R.sinPropiedad === 1 ? 'se avisó' : 'se avisaron'} a la Dirección con los datos del interesado.`);
    if (ic.estado !== 'rechazando' && X.total) t.notas.push(`Además hubo ${_cpN(X.total, 'envío rechazado', 'envíos rechazados')} por la clave; el último, ${_cpCuando(X.ultimoAt)}.`);
    if (ic.estado !== 'formato' && R.ilegibles) t.notas.push(`${_cpN(R.ilegibles, 'llegó', 'llegaron')} en un formato que el CRM no pudo leer: se avisó a la Dirección sin los datos del interesado.`);
    if (ic.estado !== 'ilegibles' && X.sinDatos) t.notas.push(`${_cpN(X.sinDatos, 'envío llegó', 'envíos llegaron')} sin clave y sin datos que se pudieran leer (puede ser un robot, una prueba o un formato desconocido).`);
    if (ic.claveConfigurada === false) t.notas.push('El receptor no tiene clave configurada: hoy acepta envíos de cualquiera.');
    return t;
  }
  const _CP_MOTIVO = { firma_invalida: 'la firma no coincide', sin_firma: 'llegó sin firma', timestamp_vencido: 'la hora del envío estaba vencida', clave_invalida: 'la clave no coincide' };
  function _cpCasasYMas(c) {
    const P = c.portal || {}, K = c.callbacks || {}, Rp = c.repaso || {}, A = c.avisos || {};
    const t = { portal: 'Casas y Más', clave: 'casasymas', tono: 'ojo', titulo: '', detalle: '', hacer: '', botones: [], datos: [], notas: [] };
    const avisar = (n) => ({ acc: 'reprocesar', txt: n === 1 ? 'Avisarla ahora' : 'Avisarlas ahora', ic: 'fa-bell', primario: true });
    switch (c.estado) {
      case 'sin_clave':
        t.tono = 'mal';
        t.titulo = 'Falta la clave de Casas y Más en el servidor';
        t.detalle = 'Sin la clave el CRM no puede leer las consultas del portal ni publicar en él.';
        return t;
      case 'error':
        t.tono = 'mal';
        t.titulo = 'El CRM no pudo leer las consultas de Casas y Más';
        t.detalle = `El portal respondió: «${P.mensaje || 'sin detalle'}»${P.codigo ? ` (código ${P.codigo})` : ''}. Mientras siga así, sus consultas no llegan a la campanita.`;
        t.hacer = P.codigo === 26 ? 'La inmobiliaria figura inactiva en Casas y Más: hay que hablarlo con ellos.'
          : P.codigo === 5 ? 'La clave que tiene el servidor ya no sirve: pedile la vigente a Casas y Más.'
          : 'Probá de nuevo en un rato. Si sigue igual, consultalo con Casas y Más.';
        return t;
      case 'repaso_parado':
        t.tono = 'mal';
        t.titulo = 'El repaso automático de Casas y Más no está corriendo';
        t.detalle = (Rp.programadoAt ? `Tendría que pasar cada 10 minutos y la última vez fue ${_cpCuando(Rp.programadoAt)}.` : 'Tendría que pasar cada 10 minutos y el CRM no tiene anotado que haya pasado.') +
          ' Sin el repaso, una consulta que el portal no avise al instante no llega a la campanita.';
        t.hacer = 'Si recién actualizaste el servidor, esperá 10 minutos y tocá «Volver a revisar». Si pasó más de media hora y sigue así, hay que revisarlo. Mientras tanto se puede buscar a mano.';
        t.botones.push({ acc: 'reprocesar', txt: 'Buscar consultas ahora', ic: 'fa-rotate', primario: true });
        break;
      case 'pendientes':
        t.titulo = `Hay ${_cpN(c.porAvisar, 'consulta de Casas y Más sin avisar', 'consultas de Casas y Más sin avisar')}`;
        t.detalle = 'El repaso automático las levanta en menos de 10 minutos.';
        t.hacer = 'Si no querés esperar, se avisan ahora.';
        t.botones.push(avisar(c.porAvisar));
        break;
      case 'al_activar':
        t.titulo = `${_cpN(P.alActivar, 'consulta reciente de Casas y Más no se avisó', 'consultas recientes de Casas y Más no se avisaron')}`;
        t.detalle = 'Ya estaban en el portal cuando se puso en marcha el aviso automático, y esa primera vez no se mandan para no llenar la campanita de consultas viejas. Las que entren desde ahora se avisan solas.';
        t.hacer = 'Si las querés ver igual, se mandan a la campanita.';
        t.botones.push({ acc: 'reprocesar-iniciales', txt: P.alActivar === 1 ? 'Avisarme esa también' : 'Avisarme esas también', ic: 'fa-bell', primario: true });
        break;
      case 'sin_consultas':
        t.titulo = 'Casas y Más no tiene ninguna consulta registrada';
        t.detalle = 'El CRM le pregunta al portal cada 10 minutos y la lista viene vacía. Quien te contacta con el botón de WhatsApp o de llamar del aviso no deja consulta: solo cuenta el formulario «Consultar».';
        break;
      case 'quieto':
        t.titulo = 'No hay consultas nuevas en Casas y Más';
        t.detalle = `La última que tiene el portal es ${_cpCuando(P.ultimaFecha).replace(/^el /, 'del ').replace(/^hoy/, 'de hoy')}. Cuando entre una nueva, se avisa sola.`;
        break;
      case 'bien':
        t.tono = 'bien';
        t.titulo = 'Las consultas de Casas y Más están llegando';
        t.detalle = `El portal tiene ${_cpN(P.recientes, 'consulta', 'consultas')} de los últimos ${P.dias} días. La última, ${_cpCuando(P.ultimaFecha)}.`;
        if (P.alActivar) {
          t.notas.push(`${_cpN(P.alActivar, 'ya estaba', 'ya estaban')} en el portal cuando se puso en marcha el aviso automático y no se ${P.alActivar === 1 ? 'mandó' : 'mandaron'} a la campanita.`);
          t.botones.push({ acc: 'reprocesar-iniciales', txt: P.alActivar === 1 ? 'Avisarme esa también' : 'Avisarme esas también', ic: 'fa-bell' });
        }
        break;
      default:
        t.tono = 'mal'; t.titulo = 'No se pudo revisar Casas y Más'; t.detalle = c.mensaje || 'Probá de nuevo en un momento.';
        return t;
    }
    t.datos.push(['En el portal', P.consultas || 0], [`Últimos ${P.dias || 15} días`, P.recientes || 0], ['Avisadas', (P.avisadas || 0) + (P.sinPropiedad || 0)],
      ['Avisos en la campanita', (A.total || 0) + (A.total ? ` (${A.paraVos || 0} para vos)` : '')]);
    if (Rp.alDia && Rp.minutos != null) t.datos.push(['Repaso automático', Rp.minutos < 1 ? 'recién' : `hace ${Rp.minutos} min`]);
    if (P.sinPropiedad) t.notas.push(`${_cpN(P.sinPropiedad, 'no se pudo asociar', 'no se pudieron asociar')} a una propiedad: ${P.sinPropiedad === 1 ? 'se avisó' : 'se avisaron'} a la Dirección con los datos del interesado.`);
    if (K.rechazados) t.notas.push(`El aviso instantáneo del portal se rechazó ${_cpN(K.rechazados, 'vez', 'veces')} (la última, ${_cpCuando(K.ultimoRechazoAt)}: ${_CP_MOTIVO[K.ultimoRechazoMotivo] || 'no pasó la validación'}). No se pierden: las levanta el repaso.`);
    if (P.sinFecha) t.notas.push(`${_cpN(P.sinFecha, 'consulta del portal viene', 'consultas del portal vienen')} sin fecha: no se pueden avisar solas.`);
    return t;
  }
  // El mensaje para mandarle a InfoCasas, según lo que esté pasando.
  function _cpPedidoInfocasas(ic) {
    const X = ic.rechazadas || {};
    const problema = ic.estado === 'rechazando'
      ? `Nos están llegando sus envíos de consultas, pero ${X.ultimoMotivo === 'sin_clave' ? 'sin la clave' : 'con una clave distinta de la que acordamos'}, así que nuestro sistema los rechaza (responde 401).`
      : 'Las consultas que recibimos en InfoCasas no nos están llegando al CRM: las vemos en el panel de ustedes, pero a nuestro sistema no llega ningún envío.';
    return ['Hola, ¿cómo están? Les escribo de Malave Inmobiliaria.', '',
      problema, '',
      '¿Pueden revisar que el envío de consultas (leads) esté activo para nuestra cuenta, con estos datos?',
      `• Dirección (POST): ${ic.url || ''}`,
      '• Clave: la que acordamos, en el campo "key"',
      '• Campos: property_id, name, email, phone, message', '',
      'Necesitamos que lleguen todas las consultas, también las "consultas reenviadas".',
      'Si ya está configurado, ¿nos dicen qué respuesta les devuelve esa dirección cuando envían una? (200 = recibida · 401 = la clave no coincide).',
      'Y si existe una forma de leer las consultas por la API, ¿nos pasan la documentación? Así las traemos también nosotros, como respaldo.', '',
      'Muchas gracias.'].join('\n');
  }

  function _cpHtmlPortal(t) {
    const botones = t.botones.map(b => `<button class="ctr-btn${b.primario ? ' primary' : ''}" data-cp="${b.acc}" data-portal="${t.clave}"><i class="fas ${b.ic}"></i> ${mvEsc(b.txt)}</button>`).join('');
    const tono = { bien: 'Todo en orden', ojo: 'Para mirar', mal: 'Hay que resolverlo' }[t.tono] || '';
    return `<section class="cp-portal ${t.tono}" data-portal="${t.clave}">` +
      `<div class="cp-portal-n"><span class="cp-punto" aria-hidden="true"></span><b>${t.portal}</b><span class="cp-tono">${tono}</span></div>` +
      `<p class="cp-tit">${mvEsc(t.titulo)}</p>` +
      `<p class="cp-det">${mvEsc(t.detalle)}</p>` +
      ((t.hacer || botones) ? `<div class="cp-hacer">${t.hacer ? `<b>Qué hacer</b><p>${mvEsc(t.hacer)}</p>` : ''}${botones ? `<div class="cp-botones">${botones}</div>` : ''}<div class="cp-res" role="status"></div></div>` : '') +
      (t.datos.length ? `<div class="cp-datos">${t.datos.map(([e, v]) => `<span>${mvEsc(e)} <b>${mvEsc(v)}</b></span>`).join('')}</div>` : '') +
      t.notas.map(x => `<p class="cp-nota">${mvEsc(x)}</p>`).join('') +
      `</section>`;
  }
  function _cpPintar(estado) {
    let ov = document.getElementById('cpOverlay');
    if (!ov) {
      ov = document.createElement('div');
      ov.className = 'ctr-overlay'; ov.id = 'cpOverlay';
      ov.addEventListener('click', _cpClic);
      document.body.appendChild(ov);
      document.addEventListener('keydown', _cpTecla);
    }
    let cuerpo;
    if (estado.cargando) cuerpo = '<div class="cp-esq" aria-label="Revisando"></div><div class="cp-esq"></div>';
    else if (estado.error) cuerpo = `<section class="cp-portal mal"><p class="cp-tit">No se pudo revisar</p><p class="cp-det">${mvEsc(estado.error)}</p></section>`;
    else cuerpo = _cpHtmlPortal(_cpInfocasas((_cpDatos && _cpDatos.infocasas) || {})) + _cpHtmlPortal(_cpCasasYMas((_cpDatos && _cpDatos.casasymas) || {}));
    ov.innerHTML = `<div class="ctr-modal cp-modal" role="dialog" aria-modal="true" aria-labelledby="cpTitulo">` +
      `<div class="cp-cab"><div><h3 id="cpTitulo">¿Llegan las consultas de los portales?</h3>` +
        `<p>Qué pasó de verdad con las consultas de InfoCasas y de Casas y Más.</p></div>` +
        `<button class="cp-x" data-cp="cerrar" aria-label="Cerrar"><i class="fas fa-xmark"></i></button></div>` +
      `<div class="cp-cuerpo">${cuerpo}</div>` +
      `<div class="cp-pie"><span id="cpPieTxt">¿Dudás de la campanita? Mandate un aviso de prueba.</span>` +
        `<button class="ctr-btn" data-cp="probar"><i class="fas fa-bell"></i> Aviso de prueba</button>` +
        `<button class="ctr-btn" data-cp="revisar"${estado.cargando ? ' disabled' : ''}><i class="fas fa-rotate"></i> Volver a revisar</button></div>` +
      `</div>`;
  }
  async function _cpCargar() {
    _cpPintar({ cargando: true });
    try {
      const r = await firebase.functions().httpsCallable('consultasPortales')({ accion: 'diagnostico' });
      _cpDatos = (r && r.data) || {};
      if (document.getElementById('cpOverlay')) _cpPintar({});
    } catch (e) {
      console.warn('consultasPortales:', e && e.message);
      if (document.getElementById('cpOverlay')) _cpPintar({ error: _cpError(e) });
    }
  }
  function abrirConsultasPortales(ev) {
    if (ev && ev.stopPropagation) ev.stopPropagation();
    if (!isAdminUser()) return;
    _cpCargar();
  }
  // Botón ocupado mientras el servidor trabaja; devuelve cómo dejarlo como estaba.
  function _cpOcupar(btn, texto) {
    const antes = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = `<i class="fas fa-spinner fa-spin"></i> ${texto}`;
    return () => { btn.disabled = false; btn.innerHTML = antes; };
  }
  async function _cpClic(ev) {
    if (ev.target.id === 'cpOverlay') { cerrarConsultasPortales(); return; }
    const btn = ev.target.closest('[data-cp]');
    if (!btn || btn.disabled) return;
    const acc = btn.getAttribute('data-cp'), portal = btn.getAttribute('data-portal') || '';
    if (acc === 'cerrar') { cerrarConsultasPortales(); return; }
    if (acc === 'revisar') { _cpCargar(); return; }
    const res = btn.closest('.cp-hacer') ? btn.closest('.cp-hacer').querySelector('.cp-res') : null;
    const decir = (txt, mal) => { if (res) { res.textContent = txt; res.classList.toggle('mal', !!mal); } };
    if (acc === 'copiar') {
      const texto = _cpPedidoInfocasas((_cpDatos && _cpDatos.infocasas) || {});
      const listo = () => decir('Copiado. Pegalo en un mail o en un WhatsApp para InfoCasas.');
      const aMano = () => { window.prompt('Copiá el mensaje:', texto); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(texto).then(listo).catch(aMano);
      else aMano();
      return;
    }
    if (acc === 'probar') {
      const pie = document.getElementById('cpPieTxt');
      const soltar = _cpOcupar(btn, 'Mandando…');
      try {
        const r = await firebase.functions().httpsCallable('consultasPortales')({ accion: 'probar' });
        const n = Number(r && r.data && r.data.dispositivos) || 0;
        if (pie) pie.textContent = 'Listo: en unos segundos aparece «Aviso de prueba» en la campanita. ' +
          (n ? `También sale como alerta en ${_cpN(n, 'dispositivo', 'dispositivos')} con los avisos activados.` : 'No va a sonar en el celular: no tenés los avisos activados en ningún dispositivo.');
      } catch (e) {
        if (pie) pie.textContent = _cpError(e);
      }
      soltar();
      return;
    }
    if (acc === 'reprocesar' || acc === 'reprocesar-iniciales') {
      const soltar = _cpOcupar(btn, 'Buscando…');
      try {
        const r = await firebase.functions().httpsCallable('consultasPortales')({ accion: 'reprocesar', portal, iniciales: acc === 'reprocesar-iniciales' });
        const d = (r && r.data) || {};
        if (d.ok === false) { soltar(); decir(`El portal no dejó leer las consultas${d.mensaje ? `: ${d.mensaje}` : ''}.`, true); return; }
        const n = (Number(d.avisadas) || 0) + (Number(d.sinPropiedad) || 0);
        showToast(n ? _cpN(n, 'consulta avisada', 'consultas avisadas') : 'No había consultas para avisar',
          n ? 'Ya están en la campanita' : 'Está todo al día', n ? 'fa-bell' : 'fa-circle-check');
        await _cpCargar();
      } catch (e) {
        soltar(); decir(_cpError(e), true);
      }
    }
  }

  // ==========================================================================
  // ASIGNAR UNA CONSULTA QUE LLEGÓ SIN PROPIEDAD (InfoCasas) — solo Dirección
  // --------------------------------------------------------------------------
  // InfoCasas a veces manda un número de aviso que el CRM no conoce: la
  // consulta llega a la Dirección como "Sin propiedad identificada", con ese
  // código a la vista. Acá se elige la propiedad y el servidor
  // (consultasPortales, acción "asignar") la deja a nombre del agente de esa
  // propiedad, le avisa, y aprende el código: las próximas entran solas.
  // ==========================================================================
  let _ac = null;   // { id, n, sel, busca, lista, estado: 'elegir' | 'enviando' | 'listo', error, res }
  const _acNorm = (s) => String(s == null ? '' : s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  // ¿La propiedad tiene en algún lado el código que mandó el portal? (su número
  // de aviso, el link del aviso que alguien pegó, el código de la ficha)
  function _acCoincide(p, ref) {
    const r = String(ref || '').trim();
    if (!r) return false;
    const f = p.ficha || {};
    if ([p.id, f.PROPERTY_CODE, p.icIntegratorCode, p.icListingId, p.icFrPropertyId, p.icListingIdAnterior].some(x => x != null && String(x) === r)) return true;
    return /^\d{6,}$/.test(r) && !!p.infocasasUrl && String(p.infocasasUrl).split('?')[0].indexOf(r) >= 0;
  }
  // Todas las propiedades: primero la que coincide con el código, después las
  // disponibles o reservadas, las publicadas en InfoCasas y por título.
  function _acArmarLista(n) {
    const ref = n.leadRef || '';
    return (properties || []).map(p => {
      const f = p.ficha || {};
      const u = allUsers[p.ownerId] || {};
      const ag = u.name || u.email || '';
      const lugar = [p.direccion, p.ciudad && p.departamento ? `${p.ciudad}, ${p.departamento}` : (p.location || '')].filter(Boolean).join(', ');
      return {
        p, ag, lugar, codigo: f.PROPERTY_CODE || '',
        sugerida: _acCoincide(p, ref),
        activa: !p.status || p.status === 'available' || p.status === 'reserved',
        enIC: !!(p.icListingId || p.icEstado === 'publicado'),
        clave: _acNorm([p.title, lugar, f.PROPERTY_CODE, ag, p.icFrPropertyId, p.icListingId].join(' '))
      };
    }).sort((x, y) => (y.sugerida - x.sugerida) || (y.activa - x.activa) || (y.enIC - x.enIC)
      || String(x.p.title || '').localeCompare(String(y.p.title || ''), 'es'));
  }
  const AC_TOPE = 80;
  function _acVisibles() {
    const palabras = _acNorm(_ac.busca).trim().split(/\s+/).filter(Boolean);
    return _ac.lista.filter(x => palabras.every(w => x.clave.indexOf(w) >= 0));
  }
  function _acHtmlLista() {
    const vis = _acVisibles();
    if (!vis.length) return `<p class="ac-nada">Ninguna propiedad coincide con «${mvEsc(_ac.busca)}».</p>`;
    const ESTADO = { sold: 'Vendida', rented: 'Alquilada', archived: 'Archivada' };
    return vis.slice(0, AC_TOPE).map(x => {
      const p = x.p, sel = _ac.sel === p.id;
      const foto = p.images && p.images[0] ? safeUrl(p.images[0]) : '';
      const sub = [x.lugar, x.codigo, x.ag, x.activa ? '' : (ESTADO[p.status] || '')].filter(Boolean).join(' · ');
      return `<button type="button" class="ac-prop${sel ? ' sel' : ''}" role="option" aria-selected="${sel}" data-ac="elegir" data-pid="${mvEsc(p.id)}">` +
        (foto ? `<img src="${foto}" alt="" loading="lazy">` : '<span class="ac-sinfoto"><i class="fas fa-house"></i></span>') +
        `<span class="ac-prop-tx"><span class="ac-prop-t">${mvEsc(p.title || 'Propiedad sin título')}</span>` +
        `<span class="ac-prop-s">${mvEsc(sub)}</span></span>` +
        (x.sugerida ? '<span class="ac-tag">Coincide el código</span>' : '') +
        `</button>`;
    }).join('') + (vis.length > AC_TOPE ? `<p class="ac-nada">Hay ${vis.length - AC_TOPE} más: escribí para achicar la lista.</p>` : '');
  }
  function _acTextoPie() {
    if (_ac.error) return _ac.error;
    const x = _ac.sel && _ac.lista.find(y => y.p.id === _ac.sel);
    if (x) return `Elegida: ${x.p.title || 'la propiedad'}${x.ag ? ` (de ${x.ag})` : ''}.`;
    return 'Si no sabés cuál es, buscá la consulta en el panel de InfoCasas: ahí figura el aviso.';
  }
  function _acPintar() {
    let ov = document.getElementById('acOverlay');
    if (!ov) {
      ov = document.createElement('div');
      ov.className = 'ctr-overlay'; ov.id = 'acOverlay';
      ov.addEventListener('click', _acClic);
      ov.addEventListener('input', _acInput);
      ov.addEventListener('keydown', _acTecla);
      document.body.appendChild(ov);
    }
    const n = _ac.n, d = notifDatos(n);
    const nombre = d.nombre || n.userName || 'la persona';
    let cuerpo, pie;
    if (_ac.estado === 'listo') {
      const r = _ac.res || {};
      cuerpo = '<div class="ac-listo"><i class="fas fa-circle-check"></i><b>Listo, quedó asignada</b>' +
        `<p>La consulta de ${mvEsc(nombre)} quedó en «${mvEsc(r.propiedad || 'la propiedad')}»${r.agente ? `, a nombre de ${mvEsc(r.agente)}` : ''}.` +
        `${r.avisado && r.agente ? ' Ya le llegó el aviso para contactarlo.' : ''}</p>` +
        (r.aprendido ? `<p class="cp-nota">Las próximas consultas que lleguen con el código ${mvEsc(r.codigo)} van a entrar solas a esta propiedad.</p>` : '') +
        '</div>';
      pie = '<span></span><button class="ctr-btn primary" data-ac="cerrar">Cerrar</button>';
    } else {
      const mensaje = d.mensaje || n.leadMensaje || '';
      cuerpo = `<div class="ac-lead"><b>${mvEsc(nombre)}</b>` +
          `<span>${mvEsc([d.tel, d.mail].filter(Boolean).join(' · ') || 'Sin teléfono ni correo')}</span>` +
          (mensaje ? `<p>${mvEsc(mensaje)}</p>` : '') +
          (n.leadRef ? `<small><i class="fas fa-circle-info"></i> Código que mandó InfoCasas: ${mvEsc(n.leadRef)}</small>` : '') +
        '</div>' +
        `<div class="ac-buscar-caja"><label class="ac-buscar"><i class="fas fa-magnifying-glass" aria-hidden="true"></i><input id="acBuscar" type="search" placeholder="Buscá por dirección, barrio, código o agente" autocomplete="off" aria-label="Buscar la propiedad" value="${mvEsc(_ac.busca)}"></label></div>` +
        `<div class="ac-lista" id="acLista" role="listbox" aria-label="Propiedades">${_acHtmlLista()}</div>`;
      const enviando = _ac.estado === 'enviando';
      pie = `<span id="acPie" class="${_ac.error ? 'mal' : ''}">${mvEsc(_acTextoPie())}</span>` +
        '<button class="ctr-btn" data-ac="cerrar">Cancelar</button>' +
        `<button class="ctr-btn primary" data-ac="asignar"${!_ac.sel || enviando ? ' disabled' : ''}>` +
          (enviando ? '<i class="fas fa-spinner fa-spin"></i> Asignando…' : '<i class="fas fa-house-circle-check"></i> Asignar') + '</button>';
    }
    ov.innerHTML = '<div class="ctr-modal cp-modal ac-modal" role="dialog" aria-modal="true" aria-labelledby="acTitulo">' +
      '<div class="cp-cab"><div><h3 id="acTitulo">Asignar la consulta a una propiedad</h3>' +
        '<p>Queda a nombre del agente de esa propiedad, que recibe el aviso para contactarlo.</p></div>' +
        '<button class="cp-x" data-ac="cerrar" aria-label="Cerrar"><i class="fas fa-xmark"></i></button></div>' +
      `<div class="cp-cuerpo">${cuerpo}</div><div class="cp-pie">${pie}</div></div>`;
  }
  function abrirAsignarConsulta(id) {
    if (!isAdminUser()) return;
    const n = buscarAviso(id);
    if (!n) return;
    // Ya tiene propiedad (la asignó otra persona de la Dirección): a la propiedad.
    if (n.propertyId) { closeNotifications(); openPropertyTab(n.propertyId); return; }
    _ac = { id, n, sel: '', busca: '', lista: _acArmarLista(n), estado: 'elegir', error: '', res: null };
    // Si una sola propiedad coincide con el código, ya queda elegida.
    const sug = _ac.lista.filter(x => x.sugerida);
    if (sug.length === 1) _ac.sel = sug[0].p.id;
    _acPintar();
    // En la computadora se escribe enseguida; en el celular el teclado taparía la lista.
    if (!_esCelular()) setTimeout(() => { const i = document.getElementById('acBuscar'); if (i) i.focus(); }, 30);
  }
  function _acCerrar() {
    const o = document.getElementById('acOverlay');
    if (o) o.remove();
    _ac = null;
  }
  function _acElegir(pid) {
    if (!_ac || _ac.estado !== 'elegir') return;
    _ac.sel = pid; _ac.error = '';
    const ov = document.getElementById('acOverlay');
    if (!ov) return;
    ov.querySelectorAll('.ac-prop').forEach(b => {
      const s = b.getAttribute('data-pid') === pid;
      b.classList.toggle('sel', s); b.setAttribute('aria-selected', String(s));
    });
    const btn = ov.querySelector('[data-ac="asignar"]');
    if (btn) btn.disabled = !pid;
    const pie = document.getElementById('acPie');
    if (pie) { pie.classList.remove('mal'); pie.textContent = _acTextoPie(); }
  }
  function _acInput(ev) {
    if (!_ac || !ev.target || ev.target.id !== 'acBuscar') return;
    _ac.busca = ev.target.value;
    const l = document.getElementById('acLista');
    if (l) { l.innerHTML = _acHtmlLista(); l.scrollTop = 0; }
  }
  function _acTecla(ev) {
    if (!_ac) return;
    if (ev.key === 'Escape') { ev.stopPropagation(); if (_ac.estado !== 'enviando') _acCerrar(); return; }
    // Enter en el buscador con una sola propiedad a la vista: queda elegida.
    if (ev.key === 'Enter' && ev.target && ev.target.id === 'acBuscar') {
      ev.preventDefault();
      const vis = _acVisibles();
      if (vis.length === 1) _acElegir(vis[0].p.id);
    }
  }
  async function _acClic(ev) {
    if (!_ac) return;
    if (ev.target.id === 'acOverlay') { if (_ac.estado !== 'enviando') _acCerrar(); return; }
    const b = ev.target.closest('[data-ac]');
    if (!b || b.disabled) return;
    const acc = b.getAttribute('data-ac');
    if (acc === 'cerrar') { if (_ac.estado !== 'enviando') _acCerrar(); return; }
    if (acc === 'elegir') { _acElegir(b.getAttribute('data-pid')); return; }
    if (acc === 'asignar') await _acAsignar();
  }
  function _acError(e) {
    const c = String((e && e.code) || '');
    if (c === 'viejo') return 'Falta subir la versión nueva del servidor. Mientras tanto, la consulta se puede contestar desde el panel de InfoCasas.';
    if (/unauthenticated/.test(c)) return 'Se venció la sesión. Volvé a entrar y probá de nuevo.';
    if (/(permission-denied|not-found|failed-precondition|already-exists|invalid-argument)/.test(c) && e.message) return e.message;
    return 'No se pudo asignar. Probá de nuevo en un momento.';
  }
  async function _acAsignar() {
    if (!_ac || !_ac.sel || _ac.estado !== 'elegir') return;
    const ac = _ac;
    ac.estado = 'enviando'; ac.error = '';
    _acPintar();
    try {
      const r = await firebase.functions().httpsCallable('consultasPortales')({ accion: 'asignar', notifId: ac.id, propertyId: ac.sel });
      const d = (r && r.data) || {};
      // Un servidor sin esta acción contesta con el diagnóstico (sin "ok").
      if (d.ok !== true) throw { code: 'viejo' };
      ac.estado = 'listo'; ac.res = d;
      // La campanita se pone al día sola (escucha los cambios); mientras tanto se
      // refleja ya, para que el aviso no siga diciendo "sin propiedad".
      const n = buscarAviso(ac.id);
      if (n) {
        n.propertyId = ac.sel; n.propertyTitle = d.propiedad || n.propertyTitle;
        n.asignadaPor = (userProfile && userProfile.name) || n.asignadaPor || '';
        renderNotifications();
      }
      showToast('Consulta asignada', d.agente ? `Le llegó a ${d.agente}` : (d.propiedad || ''), 'fa-house-circle-check');
    } catch (e) {
      console.warn('asignar consulta:', e && e.message);
      ac.estado = 'elegir';
      ac.error = _acError(e);
    }
    if (_ac === ac && document.getElementById('acOverlay')) _acPintar();
  }

  // "Ver anteriores": de a 30, después de la última cargada.
  async function verAnteriores(cuantos = NOTIF_PAGINA) {
    if (_notifCargandoMas || !currentUser) return;
    const ult = _cursorNotif();
    if (!ult) return;
    _notifCargandoMas = true;
    renderNotifications();
    try {
      const s = await db.collection('notifications')
        .where('ownerId', '==', currentUser.uid)
        .orderBy('createdAt', 'desc')
        .startAfter(ult.createdAt)
        .limit(cuantos)
        .get();
      const ids = new Set(_notifVivas.concat(_notifViejas).map(n => n.id));
      const pagina = s.docs.map(d => ({ id: d.id, ...d.data() })).filter(x => !ids.has(x.id));
      _notifViejas = _notifViejas.concat(pagina);
      // Si una suelta ya vino en la página, queda en su lugar de la lista.
      const enPagina = new Set(pagina.map(x => x.id));
      _notifSueltas = _notifSueltas.filter(x => !enPagina.has(x.id));
      _notifHayMasViejas = s.docs.length >= cuantos;
      unirNotificaciones();
      sanearDespublicaciones();
    } catch (e) {
      console.warn('Ver anteriores:', e && e.message);
      showToast('No se pudieron cargar', 'Probá de nuevo en un momento', 'fa-exclamation-triangle');
    } finally {
      _notifCargandoMas = false;
      renderNotifications();
      marcarVistasAlAbrir();
    }
  }

  // Abre la campanita y, si viene un id, lleva a ese aviso, lo resalta y lo
  // marca leído. Si no está entre los cargados (es más viejo), lo busca.
  async function abrirAviso(id) {
    let n = id ? buscarAviso(id) : null;
    if (id && !n && currentUser) {
      try {
        const d = await db.collection('notifications').doc(id).get();
        if (d.exists && d.data().ownerId === currentUser.uid) {
          n = { id: d.id, ...d.data() };
          _notifSueltas.push(n);
          unirNotificaciones();
        }
      } catch (e) { /* sin permiso o borrado: se abre la campanita igual */ }
    }
    if (n) {
      window._notifFiltro = 'todas';
      _notifFamilia = null;
      _notifFoco = { id: n.id, hasta: Date.now() + 2600 };
    }
    abrirPanelNotif();
    if (!n) return;
    marcarLeida(n.id);
    renderNotifications();
    requestAnimationFrame(() => {
      const el = document.querySelector('.nt-item[data-id="' + _cssId(n.id) + '"]');
      if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' });
    });
  }
  function abrirPanelNotif() {
    const d = document.getElementById('notificationDropdown');
    if (!d) return;
    if (_esCelular()) {
      if (typeof closeSideMenu === 'function') closeSideMenu();
      cerrarBuscadorAgentes(true);
      document.querySelectorAll('.bb-item').forEach(b => b.classList.remove('active'));
      document.getElementById('bbNotif')?.classList.add('active');
    }
    if (!d.classList.contains('active')) toggleNotifications({ stopPropagation() {} });
    else renderNotifications();
  }

  // Repinta los "hace X min" mientras el panel está abierto.
  function iniciarRelojPanel() {
    detenerRelojPanel();
    _notifReloj = setInterval(() => {
      const d = document.getElementById('notificationDropdown');
      if (d && d.classList.contains('active')) renderNotifications(); else detenerRelojPanel();
    }, 60000);
  }
  function detenerRelojPanel() { if (_notifReloj) { clearInterval(_notifReloj); _notifReloj = null; } }

  function formatTimeAgo(t) {
    const d = new Date(t),
      s = Math.floor((new Date() - d) / 1000);
    if (s < 60) return 'Ahora';
    const m = Math.floor(s / 60);
    if (m < 60) return `Hace ${m} min`;
    const h = Math.floor(m / 60);
    if (h < 24) return `Hace ${h}h`;
    const dy = Math.floor(h / 24);
    if (dy < 7) return `Hace ${dy} ${dy === 1 ? 'día' : 'días'}`;
    return d.toLocaleDateString('es')
  }
  const relTime = formatTimeAgo;   // la bandeja vieja la usaba sin que existiera

  // Bloqueo del scroll del fondo mientras el panel está abierto (en celular).
  // Sin esto, scrollear la lista arrastraba la página de atrás: el "se mueve raro".
  // Bloqueo del scroll de fondo por overflow (no por body fijo): en iOS,
  // fijar el body desancla los elementos fixed hijos y la barra inferior
  // "se subía" al abrir las pestañas. Con overflow:hidden + las vistas
  // completas capturando el toque, el fondo queda quieto sin ese bug.
  function _notifLock() {
    document.documentElement.style.overflow = 'hidden';
    document.body.style.overflow = 'hidden';
  }
  function _notifUnlock() {
    document.documentElement.style.overflow = '';
    document.body.style.overflow = '';
  }
  function toggleNotifications(e) {
    e.stopPropagation();
    const d = document.getElementById('notificationDropdown');
    const o = document.getElementById('notificationOverlay');
    const isOpen = d.classList.toggle('active');
    o.classList.toggle('active', isOpen);
    if (isOpen && window.matchMedia('(max-width: 640px)').matches) _notifLock();
    if (!isOpen) { _notifUnlock(); detenerRelojPanel(); }
    if (isOpen) { renderNotifications(); marcarVistasAlAbrir(); loadNotifications(); iniciarRelojPanel(); }
  }

  // Navegación de la barra inferior móvil (Inicio · Consultas · Perfil · Menú)
  // La barra se esconde al bajar y reaparece al subir (efecto del video).
  // Se escucha el scroll también a nivel documento (captura) para que funcione
  // en Safari/iOS instalada; dentro de las pestañas (Consultas, Buscar, Menú)
  // la barra NUNCA se esconde: ahí es la navegación.
  let _bbLastY = 0, _bbTick = false;
  const _bbOnScroll = () => {
    if (_bbTick) return; _bbTick = true;
    requestAnimationFrame(() => {
      _bbTick = false;
      const bar = document.getElementById('mvBottomBar');
      const y = window.scrollY || document.documentElement.scrollTop || 0;
      if (!bar || bar.classList.contains('hidden')) { _bbLastY = y; return; }
      const pestañaAbierta =
        document.getElementById('notificationDropdown')?.classList.contains('active') ||
        document.getElementById('agentSearch')?.classList.contains('active') ||
        document.getElementById('mvSide')?.classList.contains('open');
      if (pestañaAbierta) { bar.classList.remove('bb-oculta'); _bbLastY = y; return; }
      const dy = y - _bbLastY;
      if (y < 90) bar.classList.remove('bb-oculta');        // cerca del tope: siempre visible
      else if (dy > 6) bar.classList.add('bb-oculta');      // bajando: se esconde
      else if (dy < -6) bar.classList.remove('bb-oculta');  // subiendo: vuelve
      _bbLastY = y;
    });
  };
  window.addEventListener('scroll', _bbOnScroll, { passive: true });
  document.addEventListener('scroll', _bbOnScroll, { passive: true, capture: true });

  function bbGo(tab) {
    // Usar la barra siempre la muestra (por si estaba escondida)
    document.getElementById('mvBottomBar')?.classList.remove('bb-oculta');
    const marcar = id => {
      document.querySelectorAll('.bb-item').forEach(b => b.classList.remove('active'));
      document.getElementById(id)?.classList.add('active');
    };
    const notifAbierto = document.getElementById('notificationDropdown')?.classList.contains('active');
    if (tab === 'inicio') {
      closeNotifications(); closeSideMenu(); cerrarBuscadorAgentes(true);
      showHome(); window.scrollTo({ top: 0, behavior: 'smooth' });
      marcar('bbInicio');
    } else if (tab === 'buscar') {
      closeNotifications(); closeSideMenu();
      abrirBuscadorAgentes();
      marcar('bbBuscar');
    } else if (tab === 'notif') {
      closeSideMenu(); cerrarBuscadorAgentes(true);
      if (notifAbierto) { closeNotifications(); marcar('bbInicio'); }
      else { toggleNotifications({ stopPropagation: () => {} }); marcar('bbNotif'); }
    } else if (tab === 'perfil') {
      closeNotifications(); closeSideMenu(); cerrarBuscadorAgentes(true);
      // uidVisible: también con la sesión recordada, antes de que Firebase
      // confirme (al confirmar, el perfil se repinta con los botones de edición).
      const uidP = uidVisible();
      if (uidP) showProfile(uidP);
      marcar('bbPerfil');
    } else if (tab === 'menu') {
      closeNotifications(); cerrarBuscadorAgentes(true);
      openSideMenu();
      marcar('bbMenu');
    }
  }

  // ===== Buscador de agentes (estilo Facebook) =====
  let _agentesRecientes = [];
  try { _agentesRecientes = JSON.parse(localStorage.getItem('mvAgentesRecientes') || '[]'); } catch (e) {}
  const _normTxt = s => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

  function toggleBuscadorAgentes(e) {
    e?.stopPropagation();
    const p = document.getElementById('agentSearch');
    if (p?.classList.contains('active')) cerrarBuscadorAgentes(); else abrirBuscadorAgentes();
  }
  function abrirBuscadorAgentes() {
    const p = document.getElementById('agentSearch');
    if (!p) return;
    p.classList.add('active');
    closeNotifications();
    if (window.matchMedia('(max-width: 640px)').matches) sincronizarBloqueoFondo();
    renderBusquedaAgentes();
    setTimeout(() => document.getElementById('agentSearchInput')?.focus(), 220);
  }
  // silencioso=true: cerrar sin devolver el foco de la barra a Inicio (lo maneja bbGo)
  function cerrarBuscadorAgentes(silencioso) {
    const p = document.getElementById('agentSearch');
    if (!p || !p.classList.contains('active')) return;
    p.classList.remove('active');
    sincronizarBloqueoFondo();
    const inp = document.getElementById('agentSearchInput'); if (inp) inp.value = '';
    if (!silencioso) {
      document.querySelectorAll('.bb-item').forEach(b => b.classList.remove('active'));
      document.getElementById('bbInicio')?.classList.add('active');
    }
  }
  function renderBusquedaAgentes() {
    const body = document.getElementById('agentSearchBody');
    if (!body) return;
    const q = _normTxt((document.getElementById('agentSearchInput')?.value || '').trim());
    const users = Object.entries(allUsers).map(([uid, u]) => ({ uid, ...u })).filter(u => u.name);
    const fila = u => `<div class="as-row" onclick="elegirAgenteBusqueda('${escJ(u.uid)}')">${u.profilePhoto ? `<img class="as-av" src="${safeUrl(u.profilePhoto)}" alt="">` : `<div class="as-av as-ini">${mvEsc((u.name || '?').charAt(0).toUpperCase())}</div>`}<div class="as-info"><b>${mvEsc(u.name)}</b><small>${mvEsc(etiquetaRango(u))}</small></div><i class="fas fa-chevron-right as-go"></i></div>`;
    if (!q) {
      const recs = _agentesRecientes.map(uid => users.find(u => u.uid === uid)).filter(Boolean);
      body.innerHTML = recs.length
        ? `<div class="as-sec">Recientes</div>` + recs.map(fila).join('')
        : `<div class="as-empty"><i class="fas fa-user-group"></i><p>Escribí el nombre de un agente</p></div>`;
      return;
    }
    const res = users.filter(u => _normTxt(u.name).includes(q)).slice(0, 20);
    body.innerHTML = res.length
      ? `<div class="as-sec">Agentes</div>` + res.map(fila).join('')
      : `<div class="as-empty"><i class="fas fa-magnifying-glass"></i><p>Sin resultados</p></div>`;
  }
  function elegirAgenteBusqueda(uid) {
    _agentesRecientes = [uid].concat(_agentesRecientes.filter(x => x !== uid)).slice(0, 6);
    try { localStorage.setItem('mvAgentesRecientes', JSON.stringify(_agentesRecientes)); } catch (e) {}
    cerrarBuscadorAgentes(true);
    document.querySelectorAll('.bb-item').forEach(b => b.classList.remove('active'));
    document.getElementById('bbInicio')?.classList.add('active');
    showProfile(uid);
  }

  // Desde una notificación del panel: cierra la campanita, abre el Panel de
  // Administración y salta directo a la pestaña que corresponde.
  /* Antes esto abría el panel VIEJO (showAdmin, dentro de index.html) aunque el
     panel en uso es admin.html. Por eso "revisión nueva" y las demás llevaban a
     la pantalla vieja.

     Ahora manda a admin.html con la sección en el hash (admin.html#revisiones).
     Los nombres de pestaña del panel viejo no coinciden con los del nuevo, así
     que se traducen acá. */
  const _PANEL_NUEVO = {
    pending: 'equipo',                    // altas pendientes viven en Equipo
    users: 'equipo',
    revisiones: 'revisiones',
    testimonials: 'sitio-testimonios',
    solicitudes: 'sitio-solicitudes',
    postulaciones: 'sitio-postulaciones',
    bandeja: 'bandeja',
  };
  function abrirPanelDesdeNotif(tab) {
    closeNotifications();
    const destino = _PANEL_NUEVO[tab] || 'bandeja';
    window.location.href = 'admin.html#' + destino;
  }

  function closeNotifications() {
    document.getElementById('notificationDropdown').classList.remove('active');
    document.getElementById('notificationOverlay').classList.remove('active');
    detenerRelojPanel();
    sincronizarBloqueoFondo();
    // Si la barra inferior está, el foco vuelve a Inicio
    const bn = document.getElementById('bbNotif');
    if (bn && bn.classList.contains('active')) {
      document.querySelectorAll('.bb-item').forEach(b => b.classList.remove('active'));
      document.getElementById('bbInicio')?.classList.add('active');
    }
  }
  // Buscador de agentes en PC: cerrar al hacer clic afuera o con Escape
  document.addEventListener('click', e => {
    const p = document.getElementById('agentSearch');
    if (p && p.classList.contains('active')
        && window.matchMedia('(min-width: 641px)').matches
        && !p.contains(e.target)
        && !e.target.closest('#agentSearchBtn')) cerrarBuscadorAgentes();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') cerrarBuscadorAgentes();
  });

  document.addEventListener('click', e => {
    const d = document.getElementById('notificationDropdown'),
      b = document.getElementById('notificationBell');
    // Clic afuera cierra el panel — pero la BARRA INFERIOR no es "afuera"
    // (sus botones lo abren/navegan), tampoco un toast (abre el aviso en el
    // panel), y el cierre pasa por closeNotifications para que overlay, bloqueo
    // de scroll y pestaña activa queden coherentes.
    // Se mira el CAMINO del clic tal como era al tocar (composedPath): si el
    // clic repinta el panel (un filtro, el punto de "leída"), el elemento tocado
    // ya no está en la página y contains() decía "afuera", así que el panel se
    // cerraba solo al elegir un filtro.
    if (!d || !d.classList.contains('active')) return;
    const camino = typeof e.composedPath === 'function' ? e.composedPath() : [];
    const toca = (el) => !!el && (camino.includes(el) || el.contains(e.target));
    if (toca(d) || toca(b) || toca(document.getElementById('mvBottomBar')) || toca(document.getElementById('toastContainer'))) return;
    // El diagnóstico de consultas se abre arriba de la campanita: tocar adentro (o
    // cerrarlo) no es "tocar afuera". Se mira el camino porque al cerrarse ya no está.
    if (camino.some((el) => el && (el.id === 'cpOverlay' || el.id === 'acOverlay'))) return;
    closeNotifications();
  });
  // Ver la propiedad desde una notificación (funciona aunque esté archivada:
  // la carga del array; si no está en memoria, la trae de Firestore).
  async function verPropDesdeNotif(ev, pid) {
    ev.stopPropagation();
    closeNotifications();
    let p = properties.find(x => x.id === pid);
    if (!p) {
      try { const d = await db.collection('properties').doc(pid).get(); if (d.exists) { p = { id: d.id, ...d.data() }; properties.push(p); } } catch (e) {}
    }
    if (!p) { showToast('La propiedad ya no existe', 'Puede estar en la papelera', 'fa-info-circle'); return; }
    openPropertyTab(pid);
  }
  // Cierra TODAS las copias pendientes del pedido (la de cada persona de Dirección)
  // y deja anotado quién decidió.
  async function cerrarAvisosDespub(pid, resultado, nidPropio) {
    const upd = { handled: true, resultado, read: true, resueltaPor: miNombreDireccion(), resueltaAt: new Date().toISOString() };
    try {
      const q = await db.collection('notifications')
        .where('type', '==', 'despublicar_confirmar').where('propertyId', '==', pid).get();
      await Promise.all(q.docs.filter(d => d.id === nidPropio || !d.data().handled).map(d => d.ref.update(upd)));
    } catch (e) {
      // Si la consulta falla, al menos la propia; las demás se sanean solas al cargar.
      console.warn('cerrarAvisosDespub:', e);
      await db.collection('notifications').doc(nidPropio).update(upd);
    }
    notifications.filter(x => x.type === 'despublicar_confirmar' && x.propertyId === pid && (x.id === nidPropio || !x.handled))
      .forEach(x => Object.assign(x, upd));
  }
  // Antes de actuar se relee la propiedad: si la otra persona de Dirección ya decidió
  // y esta pantalla todavía no se enteró, no se pisa su decisión.
  async function leerPedidoDespub(pid) {
    const d = await db.collection('properties').doc(pid).get();
    return d.exists ? { id: d.id, ...d.data() } : null;
  }
  function avisarDespubYaResuelta(fresca, nid) {
    const r = fresca && fresca.despubResolucion;
    const resultado = r ? r.resultado : !fresca ? 'eliminada' : fresca.status === 'archived' ? 'despublicada' : 'resuelta';
    const upd = { handled: true, resultado, read: true };
    if (r && r.por) upd.resueltaPor = r.por;
    if (r && r.at) upd.resueltaAt = r.at;
    db.collection('notifications').doc(nid).update(upd).catch(() => {});
    const n = notifications.find(x => x.id === nid); if (n) Object.assign(n, upd);
    renderNotifications();
    showToast('Ya estaba resuelta', r && r.por ? `La resolvió ${r.por}` : 'Otra persona ya tomó la decisión', 'fa-info-circle');
  }
  function bloquearBotonesDespub(ev, si) {
    const cont = ev && ev.currentTarget && ev.currentTarget.parentElement;
    if (cont) cont.querySelectorAll('button').forEach(b => { b.disabled = si; b.style.opacity = si ? '.6' : ''; });
    return cont;
  }
  // Dirección confirmó: la propiedad se archiva (sale del sitio; el espejo de estado
  // la baja de Mercado Libre y el feed de InfoCasas la excluye en la próxima lectura).
  async function confirmarDespublicacion(ev, nid, pid) {
    ev.stopPropagation();
    const cont = bloquearBotonesDespub(ev, true);
    try {
      const fresca = await leerPedidoDespub(pid);
      if (!fresca || fresca.despubPendiente !== true) { avisarDespubYaResuelta(fresca, nid); return; }
      // Si el aviso vino de un "cerró por afuera", lo registramos en la propiedad
      // como motivo del archivado — así queda la memoria de por qué se dio de baja.
      const n0 = notifications.find(x => x.id === nid);
      const fueExterno = n0 && /afuera/i.test(n0.text || '');
      const ahora = new Date().toISOString();
      const upd = {
        status: 'archived',
        despubPendiente: firebase.firestore.FieldValue.delete(),
        statusPrevioDespub: firebase.firestore.FieldValue.delete(),
        despubResolucion: { resultado: 'despublicada', por: miNombreDireccion(), uid: currentUser.uid, at: ahora },
        archivedAt: ahora,
        updatedAt: ahora
      };
      if (fueExterno) { upd.motivoBaja = 'cerro_externo'; upd.motivoBajaTexto = 'Cerró por afuera de la agencia'; }
      // Si la baja la pidió un agente, se guarda SU motivo: dentro de seis meses,
      // "lo pidió Ámbar porque el propietario la retiró" vale más que "archivada".
      if (fresca.bajaSolicitadaMotivo) {
        upd.motivoBaja = upd.motivoBaja || 'pedido_agente';
        upd.motivoBajaTexto = `${fresca.bajaSolicitadaPor || 'Un agente'}: ${fresca.bajaSolicitadaMotivo}`;
      }
      await db.collection('properties').doc(pid).update(upd);
      await cerrarAvisosDespub(pid, 'despublicada', nid);
      const p = properties.find(x => x.id === pid);
      if (p) { p.status = 'archived'; delete p.despubPendiente; p.despubResolucion = upd.despubResolucion; }
      renderNotifications();
      showToast('Propiedad despublicada', 'Salió del sitio; los portales se sincronizan solos', 'fa-check');
    } catch (e) {
      console.error('despublicar:', e);
      bloquearBotonesDespub({ currentTarget: cont && cont.firstElementChild }, false);
      showToast('No se pudo despublicar', (e && e.message) || '', 'fa-exclamation-triangle');
    }
  }
  // Dirección decidió mantenerla: se limpia el pedido (puede volver a avisarse si
  // más adelante otro evento del propietario lo justifica).
  async function mantenerPublicada(ev, nid, pid) {
    ev.stopPropagation();
    const cont = bloquearBotonesDespub(ev, true);
    try {
      const fresca = await leerPedidoDespub(pid);
      if (!fresca || fresca.despubPendiente !== true) { avisarDespubYaResuelta(fresca, nid); return; }
      // La propiedad había tomado el estado terminal (cerró por afuera) al pedir la
      // baja; si se decide mantenerla, se restaura su estado de publicación.
      const previo = fresca.statusPrevioDespub || 'available';
      const ahora = new Date().toISOString();
      const resolucion = { resultado: 'mantenida', por: miNombreDireccion(), uid: currentUser.uid, at: ahora };
      await db.collection('properties').doc(pid).update({
        status: previo,
        despubPendiente: firebase.firestore.FieldValue.delete(),
        statusPrevioDespub: firebase.firestore.FieldValue.delete(),
        motivoBaja: firebase.firestore.FieldValue.delete(),
        motivoBajaTexto: firebase.firestore.FieldValue.delete(),
        despubResolucion: resolucion,
        updatedAt: ahora
      });
      await cerrarAvisosDespub(pid, 'mantenida', nid);
      const p = properties.find(x => x.id === pid);
      if (p) { p.status = previo; delete p.despubPendiente; p.despubResolucion = resolucion; }
      renderNotifications();
      showToast('Se mantiene publicada', 'Vuelve a su estado anterior', 'fa-check');
    } catch (e) {
      console.error(e);
      bloquearBotonesDespub({ currentTarget: cont && cont.firstElementChild }, false);
      showToast('No se pudo guardar', '', 'fa-exclamation-triangle');
    }
  }
  // Auth
  auth.onAuthStateChanged(async u => {
    if (u) {
      // La ficha recordada es de OTRA cuenta (se entró con otro usuario en otra
      // pestaña): no se sigue mostrando la cara equivocada mientras se lee el perfil.
      if (!currentUser && _sesionPrevia && _sesionPrevia.uid !== u.uid) {
        _sesionPrevia = null;
        pintarEncabezadoSesion(null);
      }
      // Con conexión lenta, esta lectura podía fallar y dejar un "login fantasma"
      // (autenticado pero sin perfil, pantalla como deslogueado). Un reintento y,
      // si tampoco, aviso claro en vez de silencio.
      let d;
      try { d = await db.collection('users').doc(u.uid).get(); }
      catch (e1) {
        try { d = await db.collection('users').doc(u.uid).get(); }
        catch (e2) {
          showToast('Conexión lenta', 'No pudimos cargar tu perfil. Revisá tu internet y recargá la página.', 'fa-wifi');
          return;
        }
      }
      if (!d.exists) {
        // Cuenta en Authentication pero SIN perfil en Firestore (quedó a medias en un
        // registro anterior). La reparamos creando el doc pendiente ahora, así aparece
        // en el panel del admin sin tener que borrarla y volver a registrarse.
        try {
          const esAdmin = (u.email || '').toLowerCase() === ADMIN_EMAIL;
          await db.collection('users').doc(u.uid).set({
            uid: u.uid,
            email: u.email || '',
            name: u.displayName || (u.email ? u.email.split('@')[0] : 'Usuario'),
            whatsapp: '',
            status: esAdmin ? 'approved' : 'pending',
            createdAt: new Date().toISOString(),
            autorreparado: true
          });
          console.log('Perfil reparado para', u.email);
        } catch (e) {
          console.error('No se pudo reparar el perfil:', e);
          auth.signOut();
          alert('Hubo un problema con tu cuenta. Volvé a registrarte o avisale al administrador.');
          return;
        }
        auth.signOut();
        alert('Tu cuenta quedó registrada y está pendiente de aprobación. El administrador ya la puede ver.');
        return;
      }
      if (d.exists) {
        userProfile = d.data();
        if (userProfile.status === 'approved' || userProfile.email.toLowerCase() === ADMIN_EMAIL) {
          currentUser = u;
          allUsers[u.uid] = userProfile;
          _authResuelto = true;
          updateUI();
          alCambiarSesion();
          // No pedimos permiso automáticamente (iOS lo bloquea si no es por gesto del
          // usuario). Mostramos el banner con botón "Activar"; si ya está concedido,
          // setupFCM refresca el token en silencio.
          refrescarBannerNotif();
          if ('Notification' in window && Notification.permission === 'granted') setupFCM();
          startNotificationPolling();
          loadVisits();
          startVisitReminderCheck();
          maybeStartTour()
        } else {
          auth.signOut();
          alert('Tu cuenta está pendiente de aprobación')
        }
      }
    } else {
      const habiaSesion = !!currentUser || (!_authResuelto && !!_sesionPrevia);
      _authResuelto = true;
      currentUser = null;
      userProfile = null;
      notifications = [];
      visits = [];
      stopNotificationPolling();
      if (visitReminderInterval) clearInterval(visitReminderInterval);
      const _nb = document.getElementById('notifBanner'); if (_nb) _nb.style.display = 'none';
      borrarSesionRecordada();
      if (habiaSesion) borrarCopiaClientes();
      updateUI();
      if (habiaSesion) alCambiarSesion();
    }
  });

  // Encabezado, barra de abajo y menú de invitado según quién está: un perfil
  // (confirmado o recordado) o null para el visitante. updateUI lo usa con el
  // perfil real y el arranque con la ficha recordada, así las dos caras salen
  // del mismo código y no pueden diferir.
  function pintarEncabezadoSesion(perfil) {
    const con = !!perfil;
    // Barra inferior móvil (estilo app): visible solo con sesión iniciada.
    document.getElementById('mvBottomBar')?.classList.toggle('hidden', !con);
    // Lupa de búsqueda de agentes (escritorio)
    document.getElementById('agentSearchBtn')?.classList.toggle('hidden', !con);
    document.body.classList.toggle('has-bottombar', con);
    document.documentElement.classList.toggle('mv-sesion', con);
    const foto = con && perfil.profilePhoto ? safeUrl(perfil.profilePhoto) : '';
    // La pestaña Perfil muestra la FOTO del agente (como Facebook)
    const bba = document.getElementById('bbAvatar');
    if (bba) bba.innerHTML = foto ? `<img src="${foto}" alt="">` : '<i class="fas fa-user"></i>';
    const ng = document.getElementById('nav-guest'),
      nu = document.getElementById('nav-user'),
      un = document.getElementById('userName'),
      ab = document.getElementById('adminBadge'),
      abt = document.getElementById('adminBtn'),
      ua = document.getElementById('userAvatar'),
      hb = document.getElementById('heroButtons'),
      bnp = document.getElementById('btnNewProperty');
    if (con) {
      ng?.classList.add('hidden');
      nu?.classList.remove('hidden');
      hb?.classList.add('hidden');
      bnp?.classList.remove('hidden');
      if (un) un.textContent = perfil.name || 'Usuario';
      if (ua) ua.innerHTML = foto ? `<img src="${foto}" alt="">` : mvEsc((perfil.name || 'U').charAt(0).toUpperCase());
      const dir = esDireccionPerfil(perfil);
      ab?.classList.toggle('hidden', !dir);
      abt?.classList.toggle('hidden', !dir);
    } else {
      ng?.classList.remove('hidden');
      nu?.classList.add('hidden');
      hb?.classList.remove('hidden');
      bnp?.classList.add('hidden');
    }
  }

  function updateUI() {
    const perfil = (currentUser && userProfile) ? userProfile : null;
    pintarEncabezadoSesion(perfil);
    if (perfil) {
      guardarSesionRecordada();
      programarCargaClientes();
    } else {
      clients = [];
      _clientesCargados = false;
    }
  }

  // Arranque: si hay ficha recordada y Firebase todavía no contestó, se pinta la
  // cara de agente. Se llama al terminar de cargar app.js (el encabezado ya existe)
  // y otra vez con el DOM completo (la barra de abajo y el menú están después
  // del <script> en index.html).
  function pintarSesionProvisoria() {
    if (currentUser || _authResuelto || !_sesionPrevia) return;
    pintarEncabezadoSesion(_sesionPrevia);
  }

  // Firebase terminó de decidir (entró la sesión o no había). Lo que se pintó
  // con la ficha recordada se repinta con los datos reales.
  function alCambiarSesion() {
    // Al entrar se pasa a leer "properties" (todo); al salir, la vitrina pública.
    loadProperties();
    // Lo mismo con los perfiles de los agentes: "users" con sesión, "perfiles" sin ella.
    if (_fuenteUsers !== fuenteUsuarios()) loadUsers().then(() => { if (window.TopAgentes) TopAgentes.repintar(); }).catch(() => {});
    // Las tarjetas: los botones de edición dependen de quién está. Antes, si las
    // propiedades llegaban antes que la sesión, el agente no veía esos botones
    // hasta que cambiara alguna propiedad.
    if (window._propsCargadas || _vitrinaDeCache) refrescarVitrina();
    const side = document.getElementById('mvSide');
    if (side && side.classList.contains('open')) {
      if (currentUser) pintarMenuLateral(); else closeSideMenu();
    }
    // El perfil abierto (propio o ajeno): se repinta para que aparezcan (o se
    // vayan) los botones de editar.
    const pp = document.getElementById('profilePage');
    if (currentProfileUserId && pp && !pp.classList.contains('hidden')) showProfile(currentProfileUserId);
    const nd = document.getElementById('notificationDropdown');
    if (nd && nd.classList.contains('active')) renderNotifications();
  }

  let mlModalPropId = null;
  let _mlData = null;   // última respuesta de estadoML: la tarjeta de ML se repinta desde acá
  /* ============================================================================
     MODAL DE PORTALES — una pestaña por portal
     ----------------------------------------------------------------------------
     Antes eran tres tarjetas una debajo de la otra y había que bajar para
     encontrar la de cada portal. Ahora cada portal tiene su pestaña, con su
     estado (el punto de color), sus propios botones y su gráfico de los últimos
     30 días. El modal se abre en la última pestaña que se miró.

     Se arma de entrada con las TRES tarjetas: InfoCasas y Casas y Más no esperan
     a que responda Mercado Libre, porque sus datos ya están en la propiedad. Los
     datos vivos (consultas, estado de la última tarea) llegan después y se
     repintan. "Sacar de circulación" sigue abajo, fuera de las pestañas: actúa
     sobre todos los portales a la vez. */
  const PORTAL_TABS = [
    { key: 'ml', sec: 'secML', nombre: 'Mercado Libre' },
    { key: 'infocasas', sec: 'secIC', nombre: 'InfoCasas' },
    { key: 'casasymas', sec: 'secCYM', nombre: 'Casas y Más' }
  ];
  function leerPestanaPortal() {
    try { const k = localStorage.getItem('malavePortalTab'); return PORTAL_TABS.some(t => t.key === k) ? k : 'ml'; } catch (e) { return 'ml'; }
  }
  let _portalTab = leerPestanaPortal();
  const _portalTono = {};    // tono del estado de cada portal: pinta el punto de su pestaña
  const _portalResumen = {}; // estado y dos datos clave de cada portal: arman la tarjeta de su pestaña
  const _portalCfg = {};     // la última tarjeta armada de cada portal (estado, datos, notas): arma el informe
  let _portalesConsultando = null;   // propiedad cuyos portales se están consultando en este momento
  let _portalesFirma = '';   // campos de portales de la propiedad abierta (ver refrescarPortalesAbiertos)

  /* opts.conservar: mantiene el resultado de la última acción (se reabre después de actuar).
     opts.portal: abre en esa pestaña (por ejemplo, desde un aviso de error de Mercado Libre). */
  async function openMLModal(propertyId, opts) {
    const conservar = !!(opts && opts.conservar);
    if (!conservar || mlModalPropId !== propertyId) { for (const k in _portalFlash) delete _portalFlash[k]; }
    if (opts && opts.portal && PORTAL_TABS.some(t => t.key === opts.portal)) _portalTab = opts.portal;
    mlModalPropId = propertyId;
    _mlData = null;
    _portalesFirma = firmaPortales(properties.find(x => x.id === propertyId));
    // En segundo plano: el modal no espera a los portales para abrirse.
    cargarEstadoPortales(propertyId);
    openModal('mlModal');
    ensureMLStyles();
    armarModalPortales();
    cargarLibInforme().catch(() => {});   // así "Imprimir informe" abre al instante
    try {
      const res = await firebase.functions().httpsCallable('estadoML')({ propertyId });
      if (mlModalPropId === propertyId) renderMLStatus(res.data)
    } catch (e) {
      /* Si la consulta a Mercado Libre falla entera -cuenta bloqueada, token
         vencido, caída de su API- falla SOLO su pestaña: las otras siguen. */
      console.error('estadoML:', e);
      if (mlModalPropId !== propertyId) return;
      const sec = document.getElementById('secML');
      if (sec) sec.innerHTML = portalCard({
        key: 'ml', nombre: 'Mercado Libre', color: PORTAL_COLOR.ml,
        estado: { tono: 'err', texto: 'Sin conexión' },
        notas: [{ tono: 'err', html: 'No pudimos consultar Mercado Libre. Probá de nuevo en unos minutos.' + detalleAdmin(e && e.message) }],
        capacidades: { canPublish: true },
        acciones: [{ id: 'consultar', texto: 'Reintentar', icono: 'fa-rotate-right', tipo: 'ghost', onclick: `openMLModal('${propertyId}',{conservar:true})`, cap: 'canPublish' }]
      });
      const sb = document.getElementById('secBaja'); if (sb) sb.innerHTML = bloqueBajaHtml(null);
      pintarPestanas();
    }
  }
  function armarModalPortales() {
    const body = document.getElementById('mlModalBody');
    if (!body) return;
    for (const k in _portalTono) delete _portalTono[k];   // nada heredado de otra propiedad
    for (const k in _portalResumen) delete _portalResumen[k];
    for (const k in _portalCfg) delete _portalCfg[k];
    // Cada pestaña es una tarjeta: el portal, su estado y dos datos clave.
    const tabs = PORTAL_TABS.map(t =>
      `<button type="button" class="pt-tab" role="tab" data-portal="${t.key}" onclick="portalTab('${t.key}')">` +
      `<span class="pt-chip" style="background:${PORTAL_COLOR[t.key].bg};color:${PORTAL_COLOR[t.key].fg}">${t.nombre}</span>` +
      `<span class="pt-estado"></span><span class="pt-nivel"></span><span class="pt-lineas"></span></button>`).join('');
    const mlCargando = portalCard({ key: 'ml', nombre: 'Mercado Libre', color: PORTAL_COLOR.ml, estado: { tono: 'busy', texto: 'Consultando…' }, cuerpo: '<div class="ml-loading" style="padding:14px 0 6px"><div class="sp"></div><p>Consultando Mercado Libre...</p></div>' });
    /* En la compu: a la izquierda la propiedad, los tres portales (con su
       estado y su nivel de destacado) y la baja; a la derecha el portal elegido.
       En el celular se apila todo como antes. */
    body.innerHTML = `<div class="ml-ui pm-grid"><aside class="pm-side">${cabeceraPortales()}<div class="pt-tabs" role="tablist" aria-label="Portales">${tabs}</div>` +
      `<div class="pm-web" id="pmWeb">${webDestacadoHtml()}</div><div id="secBaja"></div></aside>` +
      `<div class="pm-main"><div class="pt-panel" id="secML" role="tabpanel">${mlCargando}</div>` +
      `<div class="pt-panel" id="secIC" role="tabpanel">${mlSeccionInfocasas()}</div>` +
      `<div class="pt-panel" id="secCYM" role="tabpanel">${mlSeccionCasasYMas()}</div></div></div>`;
    pintarPestanas();
  }
  function portalTab(k) {
    if (!PORTAL_TABS.some(t => t.key === k)) return;
    _portalTab = k;
    try { localStorage.setItem('malavePortalTab', k); } catch (e) { /* sin almacenamiento: se usa la de por defecto */ }
    pintarPestanas();
  }
  // Marca la pestaña activa y pinta en cada tarjeta el estado del portal y sus
  // dos datos clave (los deja portalCard en _portalResumen).
  function pintarPestanas() {
    PORTAL_TABS.forEach(t => {
      const activo = t.key === _portalTab;
      const b = document.querySelector(`#mlModalBody .pt-tab[data-portal="${t.key}"]`);
      if (b) {
        b.classList.toggle('activo', activo);
        b.setAttribute('aria-selected', activo ? 'true' : 'false');
        const r = _portalResumen[t.key] || { tono: 'busy', texto: 'Consultando…', lineas: [] };
        const est = b.querySelector('.pt-estado'), lin = b.querySelector('.pt-lineas');
        if (est) est.innerHTML = `<span class="pc-pill ${r.tono}">${r.tono === 'busy' ? '<i class="fas fa-spinner fa-spin"></i>' : '<span class="dot"></span>'}${mvEsc(r.texto)}</span>`;
        if (lin) lin.innerHTML = r.lineas.map(x => `<span>${mvEsc(x)}</span>`).join('');
        const niv = b.querySelector('.pt-nivel');
        if (niv) niv.innerHTML = nivelDestacadoHtml(t.key);
      }
      const panel = document.getElementById(t.sec);
      if (panel) panel.classList.toggle('activo', activo);
    });
    const ck = document.getElementById('pmCheck');
    if (ck) ck.textContent = textoComprobado();
    const web = document.getElementById('pmWeb');
    if (web) web.innerHTML = webDestacadoHtml();
  }
  /* ---------- Nivel de destacado en cada portal ----------
     Mercado Libre: el tipo de aviso (Plata, Oro, Oro Premium), de estadoML.
     Casas y Más: si el aviso está destacado (su API dice sí o no).
     InfoCasas: Destacado Black, Destacado Gold o Común, según los productos
     activos del aviso (estadoPortales los lee). Queda guardado en la propiedad
     (icDestacado): mientras consulta, o si InfoCasas no contesta, se muestra eso.
     Devuelve { texto, tono, nota }: tono pinta la insignia (black, oro, plata, si, no, nd). */
  const ML_NIVEL_TONO = { gold_premium: 'oro', gold_pro: 'oro', gold: 'oro', gold_special: 'plata', silver: 'plata', bronze: 'bronce', free: 'no' };
  const IC_NIVEL = {
    black: { texto: 'Destacado Black', corto: 'Black', tono: 'black' },
    gold: { texto: 'Destacado Gold', corto: 'Gold', tono: 'oro' },
    destacado: { texto: 'Destacado', corto: 'Destacada', tono: 'si' },
    comun: { texto: 'Común (sin destacar)', corto: 'Común', tono: 'no' }
  };
  // Ícono de la insignia: corona para Black (como en los Boosts), estrella para los demás destacados.
  function iconoNivel(tono) { return tono === 'black' ? 'fa-crown' : (tono === 'oro' || tono === 'si') ? 'fa-star' : ''; }
  function nivelDestacado(key) {
    const p = properties.find(x => x.id === mlModalPropId) || {};
    if (key === 'ml') {
      const d = _mlData;
      if (!d) return { texto: 'Consultando…', tono: 'nd' };
      if (!d.publicado || d.error || d.status === 'closed') return { texto: 'No publicada', tono: 'nd' };
      if (!d.listingType) return { texto: 'Sin dato', tono: 'nd', nota: 'Mercado Libre no informó el tipo de aviso.' };
      return { texto: mlListingTypeName(d.listingType), tono: ML_NIVEL_TONO[d.listingType] || 'plata' };
    }
    if (key === 'infocasas') {
      if (!p.icListingId || p.icEstado === 'eliminado') return { texto: 'No publicada', tono: 'nd' };
      const real = _portalesData && _portalesData.infocasas && _portalesData.infocasas.portal;
      if (real && (real.estado === 'no_esta' || real.estado === 'eliminada')) return { texto: 'Sin dato', tono: 'nd', nota: 'InfoCasas ya no tiene este aviso.' };
      const dq = real && real.destaque;
      if (dq && IC_NIVEL[dq.nivel]) {
        const otros = Array.isArray(dq.otros) && dq.otros.length ? 'También tiene: ' + dq.otros.join(', ') + '.' : '';
        return { texto: dq.texto || IC_NIVEL[dq.nivel].texto, tono: IC_NIVEL[dq.nivel].tono, nota: otros };
      }
      if (dq) return { texto: dq.texto, tono: dq.destacada === false ? 'no' : 'si' };
      // Sin respuesta todavía (o sin el dato): lo último que se supo.
      const g = IC_NIVEL[p.icDestacado];
      if (g) {
        const d = p.icDestacadoAt ? new Date(p.icDestacadoAt) : null;
        const cuando = d && !isNaN(d) ? ', el ' + d.toLocaleDateString('es-UY', { day: 'numeric', month: 'short' }).replace('.', '') : '';
        return { texto: g.texto, tono: g.tono, nota: 'Lo último que informó InfoCasas' + cuando + '.' };
      }
      if (!_portalesData) return { texto: 'Consultando…', tono: 'nd' };
      return { texto: 'Sin dato', tono: 'nd', nota: 'InfoCasas no informó el destacado de este aviso.' };
    }
    if (key === 'casasymas') {
      if (!p.cymId || p.cymEstado === 'eliminado' || p.cymEstado === 'error') return { texto: 'No publicada', tono: 'nd' };
      const c = _portalesData && _portalesData.casasymas;
      const dest = c && c.activaEnPortal ? !!c.destacada : (typeof p.cymDestacada === 'boolean' ? p.cymDestacada : null);
      if (dest == null) return _portalesData ? { texto: 'Sin dato', tono: 'nd' } : { texto: 'Consultando…', tono: 'nd' };
      return dest ? { texto: 'Destacada', tono: 'si' } : { texto: 'Común (sin destacar)', tono: 'no' };
    }
    return { texto: 'Sin dato', tono: 'nd' };
  }
  function nivelDestacadoHtml(key) {
    const n = nivelDestacado(key);
    return `<span class="pm-nivel ${n.tono}"${n.nota ? ` title="${mvEsc(n.nota)}"` : ''}><i class="fas ${iconoNivel(n.tono) || 'fa-award'}"></i>${mvEsc(n.texto)}</span>`;
  }
  // El destacado de la web propia (Recompensas → destacados), con su vencimiento.
  function webDestacado(p) {
    p = p || properties.find(x => x.id === mlModalPropId) || {};
    const hasta = p.featuredHasta ? Date.parse(p.featuredHasta) : NaN;
    const vigente = p.featured === true && (!Number.isFinite(hasta) || hasta > Date.now());
    return vigente ? { texto: Number.isFinite(hasta) ? `Destacada hasta el ${new Date(hasta).toLocaleDateString('es-UY', { day: 'numeric', month: 'short' })}` : 'Destacada', si: true } : { texto: 'No destacada', si: false };
  }
  function webDestacadoHtml() {
    const w = webDestacado();
    return `<span class="k">Tu web</span><span class="pm-nivel ${w.si ? 'si' : 'no'}"><i class="fas ${w.si ? 'fa-star' : 'fa-award'}"></i>${mvEsc(w.texto)}</span>`;
  }
  // Arriba del modal: qué propiedad es y cuándo se comprobó su estado en los portales.
  function cabeceraPortales() {
    const p = properties.find(x => x.id === mlModalPropId) || {};
    const foto = p.images && p.images[0] ? safeUrl(p.images[0]) : '';
    const codigo = (p.ficha || {}).PROPERTY_CODE || (p.features || {}).codigoInterno || '';
    const agente = (getOwnerInfo(p) || {}).name || '';
    const precio = p.price ? formatPrice(p.price, p.currency || 'USD') + (p.type === 'rent' ? ' por mes' : '') : '';
    const sub = [codigo, precio, agente].filter(Boolean).map(x => mvEsc(String(x))).join(' · ');
    return `<div class="pm-prop">${foto ? `<img src="${foto}" alt="" loading="lazy">` : '<span class="pm-sinfoto"><i class="fas fa-house"></i></span>'}` +
      `<div class="pm-txt"><div class="pm-tit">${mvEsc(p.title || 'Propiedad')}</div>${sub ? `<div class="pm-sub">${sub}</div>` : ''}</div></div>` +
      `<div class="pm-check"><span id="pmCheck">${textoComprobado()}</span>` +
      `<button type="button" class="pm-lnk" onclick="volverAConsultarPortales()">Volver a consultar</button></div>`;
  }
  function textoComprobado() {
    if (!_portalesData || _portalesConsultando === mlModalPropId) return 'Consultando portales…';
    const at = _portalesData.consultadoAt;
    if (!at) return 'No se pudo comprobar';
    const min = Math.floor((Date.now() - Date.parse(at)) / 60000);
    const hs = Math.floor(min / 60);
    const hace = min < 1 ? 'recién' : min < 60 ? `hace ${min} minuto${min === 1 ? '' : 's'}`
      : hs < 24 ? `hace ${hs} hora${hs === 1 ? '' : 's'}` : `el ${pcFechaHora(at)}`;
    return `Comprobado ${hace}`;
  }
  // Pide de nuevo el estado a los tres portales, sin la copia de los últimos minutos.
  async function volverAConsultarPortales() {
    const pid = mlModalPropId;
    if (!pid) return;
    const ck = document.getElementById('pmCheck');
    if (ck) ck.textContent = 'Consultando portales…';
    cargarEstadoPortales(pid, true);
    try {
      const res = await firebase.functions().httpsCallable('estadoML')({ propertyId: pid });
      if (mlModalPropId === pid) renderMLStatus(res.data);
    } catch (e) { console.warn('estadoML:', e && e.message); }
  }
  /* ---------- Informe imprimible (PDF) ----------
     Informe TOTAL: portada (mismo modelo que el tasador, el terreno y el
     usufructo), una hoja de resumen con todos los portales y una hoja por
     portal con su estado, lo que ve el cliente, los números y el gráfico de los
     últimos 30 días. Lo dibuja informe-portales.js con jsPDF; acá se juntan los
     datos que el modal ya consultó (no vuelve a pedir nada a los portales). */
  let _informeLib = null;
  function cargarLibInforme() {
    if (_informeLib) return _informeLib;
    const cargar = (src) => new Promise((ok, mal) => {
      const s = document.createElement('script');
      s.src = src; s.onload = ok; s.onerror = () => mal(new Error('No se pudo cargar ' + src));
      document.head.appendChild(s);
    });
    _informeLib = (window.jspdf ? Promise.resolve() : cargar('https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js'))
      .then(() => window.armarInformePortalesPDF ? null : cargar('informe-portales.js?v=20261128a'))
      .catch(e => { _informeLib = null; throw e; });
    return _informeLib;
  }
  // Texto sin etiquetas (las notas de las tarjetas vienen en HTML). El detalle
  // técnico que ve la Dirección no va al informe del propietario.
  function textoDeHtml(h) {
    if (h == null || h === '') return '';
    const el = document.createElement('div');
    el.innerHTML = String(h);
    el.querySelectorAll('.pc-det').forEach(x => x.remove());
    return el.textContent.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
  }
  // "Vence el 30 oct. 2027, en 336 días" → ['Vence', '30 oct. 2027, en 336 días']
  function metaComoDato(t) {
    t = String(t || '');
    let m = t.match(/^([^:]{2,40}):\s*(.+)$/);
    if (m) return [m[1], m[2]];
    if ((m = t.match(/^(Vence|Publicada|Venció) el (.+)$/))) return [m[1], m[2]];
    if ((m = t.match(/^Código (.+)$/))) return ['Código', m[1]];
    return ['Dato', t];
  }
  function datosInformePortales(p) {
    const d = _mlData || {}, ic = (_portalesData && _portalesData.infocasas) || {}, cy = (_portalesData && _portalesData.casasymas) || {};
    const num = (v) => v == null || v === '' ? '—' : (typeof v === 'number' ? v.toLocaleString('es-UY') : String(v));
    const n2 = (x) => String(x).padStart(2, '0'), hoy = new Date();
    const codigo = (p.ficha || {}).PROPERTY_CODE || (p.features || {}).codigoInterno || '';
    const ow = getOwnerInfo(p) || {};
    const agente = { name: ow.name && ow.name !== 'Usuario' ? ow.name : '', whatsapp: ow.whatsapp || '', email: ow.email || '' };
    const precio = p.price ? formatPrice(p.price, p.currency || 'USD') + (p.type === 'rent' ? ' por mes' : '') : '';
    const lugar = [p.direccion, p.ciudad && p.departamento ? `${p.ciudad}, ${p.departamento}` : (p.location || '')].filter(Boolean).join(', ');
    const fotosFicha = (p.images || []).length;
    const preg = d.preguntas && d.preguntas.total != null ? d.preguntas.total : null;
    const web = webDestacado(p);
    const sumar = (sr) => serieCompleta(sr).reduce((n, x) => n + x.total, 0);
    const estadoDe = (k) => _portalResumen[k] || { tono: 'off', texto: 'Sin dato' };

    // Una hoja por portal: todo lo que muestra su tarjeta en el modal.
    const portal = (k, nombre, grafico) => {
      const c = _portalCfg[k] || {}, est = estadoDe(k), niv = nivelDestacado(k);
      const meta = (c.meta || []).filter(m => m && m.texto && !/fa-spin/.test(m.icono || '')).map(m => metaComoDato(m.texto));
      const datos = [['Destacado', niv.texto + (niv.nota ? ` (${niv.nota.replace(/\.$/, '')})` : '')], ...meta];
      const notas = (c.notas || []).map(n => n.html != null ? textoDeHtml(n.html) : String(n.texto || '')).filter(Boolean);
      if (c.faltan && c.faltan.length) notas.unshift('Faltan datos para publicar: ' + c.faltan.join(', ') + '.');
      const r = {
        nombre, estado: est.texto, tono: est.tono,
        explica: textoDeHtml(c.explica), lead: textoDeHtml(c.lead), datos,
        cliente: (c.cliente || []).filter(Boolean).map(f => [f.k, f.v, f.nota || (f.ok ? 'Al día' : '')]),
        metricas: (c.metricas || []).filter(Boolean).map(m => ({ v: num(m.valor), t: m.texto })),
        ultimas: c.informeUltimas || [], notas
      };
      if (grafico && grafico.serie && (r.metricas.length || serieCompleta(grafico.serie).length >= 2)) r.grafico = { ...grafico, serie: serieCompleta(grafico.serie) };
      const inf = c.informe;
      if (inf) {
        r.metricas = inf.metricas.map(m => ({ v: num(m.valor), t: m.texto }));
        if (inf.calidad != null) {
          const al100 = inf.calidad >= 99 && !inf.obligatorios.length;
          r.calidad = {
            numeros: [{ v: inf.calidad + '%', t: 'Calidad del aviso según Mercado Libre', destacado: true }, { v: inf.tipo || '—', t: 'Tipo de aviso' }],
            texto: al100 ? '**¡Publicación al 100%!** El aviso tiene la máxima calidad que mide Mercado Libre: mejor posición en los resultados y más visitas.' : '',
            faltanTitulo: inf.obligatorios.length ? 'Datos obligatorios sin completar' : al100 ? 'Datos opcionales que todavía se pueden sumar' : 'Datos que suben la calidad',
            faltan: (inf.obligatorios.length ? inf.obligatorios : inf.opcionales).slice(0, 20)
          };
        }
      }
      return r;
    };
    const portales = [
      portal('ml', 'Mercado Libre', { titulo: 'Visitas por día', serie: d.visitasSerie, color: [30, 158, 106], singular: 'visita', plural: 'visitas' }),
      portal('infocasas', 'InfoCasas', { titulo: 'Consultas por día', serie: ic.serie, color: [29, 78, 216], singular: 'consulta', plural: 'consultas' }),
      portal('casasymas', 'Casas y Más', { titulo: 'Consultas por día', serie: cy.serie, color: [30, 125, 79], singular: 'consulta', plural: 'consultas' }),
      {
        nombre: 'Tu web', mismaHoja: true, estado: (p.status || 'available') === 'available' ? 'Publicada' : 'No disponible',
        tono: (p.status || 'available') === 'available' ? 'ok' : 'off', explica: 'malaveinmobiliaria.com',
        datos: [['Destacado', web.texto]],
        tituloNumeros: 'Desde que se publicó',
        metricas: [{ v: num(p.views || 0), t: 'visitas a la ficha (histórico)' }, { v: num(p.contactClicks || 0), t: 'contactos desde la ficha (histórico)' }]
      }
    ];
    const ml30 = d.visitasSerie ? sumar(d.visitasSerie) : d.visitas;
    const ic30 = ic.consultas30 != null ? ic.consultas30 : null, cy30 = cy.consultas30 != null ? cy.consultas30 : null;
    const activos = ['ml', 'infocasas', 'casasymas'].filter(k => estadoDe(k).tono === 'ok').length;
    return {
      fecha: `${n2(hoy.getDate())}/${n2(hoy.getMonth() + 1)}/${hoy.getFullYear()}`,
      titulo: p.title || 'Propiedad', codigo, agente,
      portalesTexto: 'MERCADO LIBRE · INFOCASAS · CASAS Y MÁS · WEB',
      portadaFilas: [
        ['PROPIEDAD', p.title || 'Propiedad'],
        codigo && ['CÓDIGO', codigo],
        precio && [p.type === 'rent' ? 'ALQUILER' : 'VENTA', precio],
        ['PORTALES', `Activa en ${activos} de 3 portales`]
      ].filter(Boolean),
      datos: [
        ['Propiedad', p.title || ''], ['Código', codigo], ['Operación', p.type === 'rent' ? 'Alquiler' : 'Venta'],
        ['Precio', precio], ['Ubicación', lugar], ['Fotos en la ficha', fotosFicha ? String(fotosFicha) : ''],
        ['Agente', agente.name]
      ].filter(x => x[1]),
      tabla: [
        ['Mercado Libre', estadoDe('ml').texto, nivelDestacado('ml').texto, `${num(d.visitas)} visitas · ${num(preg)} preguntas · ${num(d.contactosWhatsapp)} contactos WhatsApp`],
        ['InfoCasas', estadoDe('infocasas').texto, nivelDestacado('infocasas').texto, `${num(ic30)} consultas` + (ic.consultasTotal != null ? ` (${num(ic.consultasTotal)} en total)` : '')],
        ['Casas y Más', estadoDe('casasymas').texto, nivelDestacado('casasymas').texto, `${num(cy30)} consultas` + (cy.consultas != null ? ` (${num(cy.consultas)} en total)` : '')],
        ['Tu web', portales[3].estado, web.texto, `${num(p.views || 0)} visitas · ${num(p.contactClicks || 0)} contactos (histórico)`]
      ],
      totales: [
        { v: num(ml30), t: 'visitas en Mercado Libre', destacado: true },
        { v: num(ic30 == null && cy30 == null ? null : (ic30 || 0) + (cy30 || 0)), t: 'consultas en InfoCasas y Casas y Más' },
        { v: num(d.contactosWhatsapp), t: 'contactos por WhatsApp (Mercado Libre)' },
        { v: num(preg), t: 'preguntas en Mercado Libre' }
      ],
      comprobado: `Estado de los portales: ${textoComprobado().toLowerCase()}.`,
      portales,
      aclaraciones: [
        'Mercado Libre informa visitas, preguntas y contactos por WhatsApp; InfoCasas y Casas y Más informan las consultas recibidas. Las visitas y contactos de la web son el total desde que se publicó la ficha.',
        '"Sin dato" o una raya significan que el portal no lo informa o no respondió al consultar. Los números son los que cada portal informó el ' + `${n2(hoy.getDate())}/${n2(hoy.getMonth() + 1)}/${hoy.getFullYear()}` + '.'
      ]
    };
  }
  function imprimirInformePortales() {
    const p = properties.find(x => x.id === mlModalPropId);
    if (!p) return;
    const btn = document.querySelector('#mlModal .pm-print');
    const armarYAbrir = () => {
      if (!_mlData || !_portalesData) showToast('Informe', 'Algunos portales todavía se están consultando: salen como "Sin dato".', 'fa-circle-info');
      let pdf;
      try { pdf = window.armarInformePortalesPDF(datosInformePortales(p)); }
      catch (e) { console.error('informe:', e); showToast('Informe', 'No se pudo armar el informe.', 'fa-circle-exclamation'); return; }
      const codigo = (p.ficha || {}).PROPERTY_CODE || (p.features || {}).codigoInterno || '';
      const archivo = 'Informe_portales_' + String(codigo || 'MALAVE').replace(/[^\w-]+/g, '_') + '.pdf';
      try {
        pdf.autoPrint();
        const w = window.open(pdf.output('bloburl'), '_blank');
        if (!w) { pdf.save(archivo); showToast('Informe', 'Se descargó el informe: abrilo e imprimilo desde ahí.', 'fa-file-pdf'); }
      } catch (e) { pdf.save(archivo); }
    };
    // Normalmente ya está cargado (se pide al abrir el modal) y se abre al instante.
    if (window.armarInformePortalesPDF && window.jspdf) { armarYAbrir(); return; }
    if (btn) btn.disabled = true;
    cargarLibInforme().then(armarYAbrir)
      .catch(e => { console.error('informe:', e); showToast('Informe', 'No se pudo cargar el generador del PDF. Revisá la conexión y probá de nuevo.', 'fa-circle-exclamation'); })
      .finally(() => { if (btn) btn.disabled = false; });
  }
  // Estilos del modal de Portales (se inyectan una sola vez).
  function ensureMLStyles() {
    if (document.getElementById('mlUiStyles')) return;
    const s = document.createElement('style');
    s.id = 'mlUiStyles';
    s.textContent = `
      .ml-ui{ font-family:inherit; color:#16273f; }
      .ml-hero{ display:flex; align-items:center; gap:18px; background:linear-gradient(135deg,#16273f,#22395b); border-radius:16px; padding:18px 20px; }
      .ml-hero-info{ flex:1; min-width:0; }
      .ml-pill{ display:inline-flex; align-items:center; gap:7px; font-weight:700; font-size:.8rem; padding:5px 12px; border-radius:999px; background:rgba(255,255,255,.1); }
      .ml-pill .dot{ width:8px; height:8px; border-radius:50%; background:currentColor; box-shadow:0 0 0 3px rgba(255,255,255,.15); }
      .ml-hero h4{ margin:10px 0 2px; font-size:1.16rem; color:#fff; font-weight:700; }
      .ml-hero .sub{ font-size:.8rem; color:#aeb8c6; }
      .ml-ring{ flex:0 0 auto; position:relative; width:64px; height:64px; }
      .ml-ring .pct{ position:absolute; inset:0; display:flex; align-items:center; justify-content:center; font-size:.85rem; font-weight:800; color:#fff; }
      .ml-section{ margin-top:14px; }
      .ml-note{ display:flex; align-items:flex-start; gap:10px; border-radius:12px; padding:12px 14px; font-size:.89rem; line-height:1.5; }
      .ml-note.ok{ background:#eaf7f0; color:#157a52; }
      .ml-note.ok i{ color:#1e9e6a; margin-top:2px; }
      .ml-note.warn{ background:#fff6e8; color:#8a5a00; border:1px solid #ffe2b0; }
      .ml-note.warn i{ color:#e0892a; margin-top:2px; }
      .ml-improve-title{ font-weight:700; font-size:.92rem; margin:4px 2px 8px; color:#16273f; }
      .ml-improve{ list-style:none; padding:0; margin:0; display:flex; flex-direction:column; gap:8px; }
      .ml-improve li{ display:flex; align-items:flex-start; gap:10px; background:#f6f8fa; border-radius:10px; padding:10px 12px; font-size:.86rem; color:#3a4658; }
      .ml-improve li i{ color:#C9A227; margin-top:3px; }
      .ml-stats{ display:flex; gap:10px; flex-wrap:wrap; }
      .ml-stat{ flex:1 1 130px; min-width:130px; display:flex; align-items:center; gap:11px; background:#f6f8fa; border-radius:12px; padding:13px 14px; }
      .ml-stat i{ font-size:1.2rem; flex:0 0 auto; }
      .ml-stat .n{ font-weight:800; font-size:1.25rem; color:#16273f; line-height:1; }
      .ml-stat .t{ font-size:.76rem; color:#6a7280; margin-top:3px; }
      .ml-chart{ margin-top:10px; background:#f6f8fa; border-radius:12px; padding:12px 14px; }
      .ml-chart-head{ display:flex; justify-content:space-between; align-items:baseline; font-size:.82rem; font-weight:700; color:#16273f; margin-bottom:9px; }
      .ml-chart-head small{ font-weight:600; color:#8a93a0; font-size:.72rem; }
      .ml-chart-bars{ display:flex; align-items:flex-end; gap:2px; height:74px; padding-top:16px; }
      .ml-bar{ flex:1; height:100%; display:flex; align-items:flex-end; min-width:0; position:relative; }
      .ml-bar-fill{ width:100%; background:#1e9e6a; border-radius:3px 3px 0 0; opacity:.8; min-height:3px; transition:opacity .12s; }
      .ml-bar:hover .ml-bar-fill{ opacity:1; }
      .ml-bar-num{ position:absolute; left:50%; transform:translateX(-50%); font-size:.68rem; font-weight:800; color:#157a52; white-space:nowrap; }
      .ml-chart-axis{ display:flex; justify-content:space-between; font-size:.68rem; color:#8a93a0; font-weight:600; margin-top:6px; }
      .ml-chart-total{ font-weight:800; color:#16273f; font-size:.95rem; }
      .ml-note.info{ background:#f1f5f9; color:#475569; border:1px solid #e2e8f0; }
      .ml-note.info i{ color:#64748b; margin-top:2px; }
      .ml-note.gold{ background:linear-gradient(135deg,#fdf6e3,#fbf0d0); color:#7a611a; border:1px solid #ecd9a0; }
      .ml-note.gold i{ color:#C9A227; margin-top:2px; }
      .ml-more{ margin-top:10px; }
      .ml-more summary{ cursor:pointer; font-size:.84rem; font-weight:700; color:#6a7280; padding:6px 2px; list-style:none; display:flex; align-items:center; gap:7px; }
      .ml-more summary::-webkit-details-marker{ display:none; }
      .ml-more summary i{ transition:transform .15s; font-size:.7rem; }
      .ml-more[open] summary i{ transform:rotate(90deg); }
      .ml-more ul{ margin-top:8px; }
      .ml-divider{ display:flex; align-items:center; gap:10px; margin:18px 0 10px; }
      .ml-divider .tagchip{ flex:none; padding:3px 9px; border-radius:6px; font-weight:800; font-size:.72rem; letter-spacing:.03em; }
      .ml-divider .line{ flex:1; height:1px; background:#e7eaee; }
      .ml-webline{ margin-top:10px; font-size:.8rem; color:#6a7280; display:flex; gap:14px; flex-wrap:wrap; align-items:center; }
      .ml-webline b{ color:#16273f; }
      .ml-label{ font-size:.74rem; letter-spacing:.04em; color:#8a93a0; font-weight:600; text-transform:uppercase; margin-bottom:7px; }
      .ml-select{ width:100%; padding:12px 13px; border:1.5px solid #e2e6ea; border-radius:11px; font-family:inherit; font-size:.95rem; color:#16273f; background:#fff; }
      .ml-select:focus{ outline:none; border-color:#C9A227; }
      .ml-btns{ display:flex; gap:10px; flex-wrap:wrap; margin-top:18px; }
      .ml-btn{ flex:1; min-width:130px; display:inline-flex; align-items:center; justify-content:center; gap:8px; padding:13px 16px; border-radius:12px; font-family:inherit; font-size:.92rem; font-weight:700; cursor:pointer; border:1.5px solid transparent; text-decoration:none; transition:transform .06s, background .2s, border-color .2s; }
      .ml-btn:active{ transform:translateY(1px); }
      .ml-btn-primary{ background:#C9A227; color:#16273f; }
      .ml-btn-primary:hover{ background:#b8941f; }
      .ml-btn-ghost{ background:#fff; border-color:#dce0e5; color:#16273f; }
      .ml-btn-ghost:hover{ border-color:#16273f; }
      .ml-btn-danger{ background:#fff; border-color:#f0c7c7; color:#c0392b; }
      .ml-btn-danger:hover{ background:#fdeced; }
      .ml-empty{ text-align:center; padding:8px 4px 4px; }
      .ml-empty-ic{ width:72px; height:72px; border-radius:50%; margin:0 auto 14px; display:flex; align-items:center; justify-content:center; font-size:1.7rem; background:linear-gradient(135deg,#16273f,#22395b); color:#ffd400; }
      .ml-empty h4{ font-size:1.12rem; margin:0 0 6px; color:#16273f; }
      .ml-empty p{ font-size:.9rem; color:#6a7280; margin:0; line-height:1.5; }
      .ml-err{ background:#fdeced; color:#c0392b; border-radius:10px; padding:11px 14px; font-size:.86rem; line-height:1.45; margin:12px 0; }
      .ml-loading{ text-align:center; padding:40px 20px; }
      .ml-loading .sp{ width:46px; height:46px; border-radius:50%; border:3px solid #eef0f3; border-top-color:#C9A227; margin:0 auto 14px; animation:mlspin .8s linear infinite; }
      .ml-loading p{ color:#8a93a0; font-size:.9rem; margin:0; }
      @keyframes mlspin{ to{ transform:rotate(360deg); } }
      /* ===== Pestañas: una por portal ===== */
      .pt-tabs{ display:flex; gap:4px; background:#f1f4f8; border-radius:14px; padding:4px; margin-bottom:12px; }
      .pt-tab{ flex:1 1 0; min-width:0; display:flex; align-items:center; justify-content:center; gap:7px; border:0; background:transparent; border-radius:10px; padding:10px 8px; font-family:inherit; font-size:.84rem; font-weight:700; color:#5b6574; cursor:pointer; transition:background .15s, color .15s, box-shadow .15s; }
      .pt-tab:hover{ color:#16273f; }
      .pt-tab.activo{ box-shadow:0 1px 3px rgba(22,39,63,.16); }
      .pt-tab:focus-visible{ outline:2px solid #C9A227; outline-offset:1px; }
      .pt-txt{ white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .pt-dot{ flex:none; width:8px; height:8px; border-radius:50%; background:#94a3b8; }
      .pt-dot.ok{ background:#1e9e6a; }
      .pt-dot.warn{ background:#e0892a; }
      .pt-dot.err{ background:#c0392b; }
      .pt-dot.off{ background:#c3cad4; }
      .pt-dot.busy{ background:#C9A227; animation:ptpulso 1.1s ease-in-out infinite; }
      @keyframes ptpulso{ 50%{ opacity:.3; } }
      .pt-panel{ display:none; }
      .pt-panel.activo{ display:block; }
      .pt-panel > .pc-card{ margin-top:0; }
      .pt-panel .pc-name{ display:none; }
      .pt-panel .pc-head{ justify-content:flex-start; }
      /* ===== Tarjeta de portal ===== */
      .pc-card{ background:#fff; border:1px solid #e7eaee; border-radius:16px; padding:14px; margin-top:14px; }
      .pc-head{ display:flex; align-items:center; justify-content:space-between; gap:10px; margin-bottom:12px; }
      .pc-name{ padding:4px 10px; border-radius:7px; font-weight:800; font-size:.74rem; letter-spacing:.03em; white-space:nowrap; }
      .pc-pill{ display:inline-flex; align-items:center; gap:7px; font-weight:700; font-size:.76rem; padding:4px 11px; border-radius:999px; white-space:nowrap; min-width:0; }
      .pc-pill .dot{ width:7px; height:7px; border-radius:50%; background:currentColor; flex:none; }
      .pc-pill.ok{ background:#eaf7f0; color:#157a52; }
      .pc-pill.warn{ background:#fff6e8; color:#8a5a00; }
      .pc-pill.err{ background:#fdeced; color:#c0392b; }
      .pc-pill.off{ background:#f1f5f9; color:#64748b; }
      .pc-pill.idle{ background:#eef2f7; color:#16273f; }
      .pc-pill.busy{ background:#fdf6e3; color:#7a611a; }
      .pc-lead{ font-size:.88rem; color:#3a4658; line-height:1.5; }
      .pc-meta{ display:flex; flex-direction:column; gap:5px; margin-top:10px; font-size:.79rem; color:#6a7280; }
      .pc-meta i{ width:15px; text-align:center; color:#a8b0ba; margin-right:7px; }
      .pc-faltan{ margin:8px 0 0; padding:0; list-style:none; display:flex; flex-wrap:wrap; gap:6px; }
      .pc-faltan li{ background:#fff; border:1px solid #ffe2b0; color:#8a5a00; border-radius:999px; padding:3px 10px; font-size:.77rem; font-weight:600; line-height:1.35; }
      .pc-card .ml-note{ margin-top:10px; }
      .pc-card .ml-btns{ margin-top:12px; }
      .pc-card .ml-btn{ padding:11px 14px; font-size:.87rem; }
      .pc-card .ml-hero{ padding:16px 18px; }
      .pc-card .ml-section:first-child{ margin-top:0; }
      .ml-btn[disabled]{ opacity:.6; cursor:default; transform:none; }
      .pc-det{ display:block; margin-top:5px; font-size:.72rem; opacity:.75; word-break:break-word; }
      .pc-list{ margin-top:10px; border-top:1px solid #f1f3f5; padding-top:8px; }
      .pc-list div{ font-size:.79rem; color:#6b7480; padding:3px 0; }
      .pc-card .ml-stats{ gap:8px; flex-wrap:nowrap; }
      .pc-card .ml-stat{ flex:1 1 0; min-width:0; flex-direction:column; align-items:flex-start; gap:5px; padding:10px 11px; }
      .pc-card .ml-stat .t{ line-height:1.3; }
      .pc-card .ml-webline{ gap:4px 12px; }
      @media (max-width:420px){ .pc-card{ padding:12px; } .pc-card .ml-btn{ min-width:0; flex:1 1 auto; } .pc-card .ml-stat .n{ font-size:1.1rem; } .pt-tab{ font-size:.76rem; padding:9px 4px; gap:5px; } .pt-dot{ width:7px; height:7px; } }
    `;
    document.head.appendChild(s);
  }
  // Anillo circular de calidad del aviso.
  function mlRing(pct, color) {
    const r = 26, c = 2 * Math.PI * r, off = c * (1 - pct / 100);
    return `<div class="ml-ring"><svg width="64" height="64" viewBox="0 0 64 64">` +
      `<circle cx="32" cy="32" r="${r}" fill="none" stroke="rgba(255,255,255,.16)" stroke-width="6"/>` +
      `<circle cx="32" cy="32" r="${r}" fill="none" stroke="${color}" stroke-width="6" stroke-linecap="round" stroke-dasharray="${c.toFixed(1)}" stroke-dashoffset="${off.toFixed(1)}" transform="rotate(-90 32 32)"/>` +
      `</svg><div class="pct">${pct}%</div></div>`;
  }
  function mlListingTypeName(lt) {
    const m = { free: 'Gratuita', bronze: 'Bronce', silver: 'Plata', gold: 'Oro', gold_special: 'Clásica', gold_pro: 'Oro Premium', gold_premium: 'Oro Premium' };
    return m[lt] || lt || '—'
  }
  function mlStatusName(st) {
    const m = { active: 'Activa', paused: 'Pausada', closed: 'Finalizada', under_review: 'En revisión', inactive: 'Inactiva', payment_required: 'Pendiente de pago' };
    return m[st] || st || '—'
  }
  function mlActionText(a) {
    const m = {
      technical_specification: 'Completá más características del inmueble (ficha técnica).',
      pictures: 'Agregá más fotos o mejorá su calidad.',
      picture_quality: 'Mejorá la calidad de las fotos.',
      description: 'Ampliá la descripción del aviso.',
      title: 'Mejorá el título del aviso.',
      video: 'Agregá un video al aviso.',
      product_identifiers: 'Completá los identificadores del producto.',
      variations: 'Agregá variaciones al aviso.',
      buybox: 'Sumá el aviso al catálogo.',
      premium: 'Subí el aviso a un nivel superior para más exposición.',
      installments_free: 'Subí el aviso a un nivel superior para más exposición.'
    };
    return m[a] || a.replace(/_/g, ' ')
  }
  // Selector del tipo de aviso: gratuita por defecto cuando existe; los tipos
  // pagos los elige el agente a mano y se abonan en Mercado Libre.
  function mlTypeSelector(tipos) {
    // Los tipos vienen de ML (lo que ofrece la cuenta en esa categoría). Si no
    // llegaron, el fallback son los planes reales de esta cuenta: Plata/Oro/Oro Premium.
    const lista = (tipos && tipos.length ? tipos : ['silver', 'gold', 'gold_premium']);
    const opts = lista.map(t => `<option value="${t}">${mlListingTypeName(t)}${t === 'free' ? ' — sin costo' : ' — se abona en Mercado Libre'}</option>`).join('');
    const aviso = '';
    return `<div class="ml-label">Tipo de aviso</div><select id="mlTipoAviso" class="ml-select">${opts}</select>${aviso}`;
  }
  /* ============================================================================
     TARJETA DE PORTAL — componente reutilizable del modal de Portales
     ----------------------------------------------------------------------------
     Cada portal arma una CONFIGURACIÓN y portalCard la dibuja igual para todos:

       { key, nombre, color:{bg,fg},
         estado:{ tono:'ok'|'warn'|'err'|'off'|'idle'|'busy', texto },
         lead, cuerpo, metricas:[{icono,color,valor,texto}], grafico, meta:[{icono,texto}],
         pie, faltan:[texto], faltanPie, notas:[{tono,texto|html}],
         capacidades:{ canPublish, canRepublish, canUpdate, canDeactivate,
                       canViewExternalListing, hasMetrics },
         acciones:[{ id, texto, icono, tipo, href|onclick, cap }] }

     Cada acción declara qué capacidad necesita y solo aparece si el portal la
     tiene. Sumar un portal nuevo = escribir su función de configuración y
     agregarlo a PORTAL_TABS.
     ========================================================================== */
  const PORTAL_COLOR = {
    ml: { bg: '#fff159', fg: '#2d3277' },
    infocasas: { bg: '#dbeafe', fg: '#1d4ed8' },
    casasymas: { bg: '#e0f2e9', fg: '#1e7d4f' }
  };
  const PORTAL_NOMBRE = { ml: 'Mercado Libre', infocasas: 'InfoCasas', casasymas: 'Casas y Más' };
  const _portalBusy = {};    // { casasymas: 'actualizar' } mientras corre una acción
  const _portalFlash = {};   // resultado de la última acción, por portal: { tono, texto }
  const PC_ICONO = { ok: 'fa-circle-check', warn: 'fa-circle-exclamation', err: 'fa-circle-xmark', info: 'fa-circle-info', gold: 'fa-star' };
  const PC_TEXTO_BUSY = { baja: 'Dando de baja…', consultas: 'Buscando…', actualizar: 'Enviando…', pausar: 'Pausando…', desactivar: 'Desactivando…', reactivar: 'Reactivando…' };

  function portalCard(c) {
    const cap = c.capacidades || {};
    const busy = _portalBusy[c.key];
    const textoBusy = PC_TEXTO_BUSY[busy] || 'Publicando…';
    const estado = busy ? { tono: 'busy', texto: textoBusy } : (c.estado || { tono: 'off', texto: '—' });
    _portalTono[c.key] = estado.tono;   // el punto de la pestaña
    _portalResumen[c.key] = { tono: estado.tono, texto: estado.texto, lineas: (c.resumen || []).filter(Boolean).slice(0, 2) };
    _portalCfg[c.key] = c;   // todo lo que muestra la tarjeta: lo usa el informe impreso
    const pill = `<span class="pc-pill ${estado.tono}">${estado.tono === 'busy' ? '<i class="fas fa-spinner fa-spin"></i>' : '<span class="dot"></span>'}${mvEsc(estado.texto)}</span>`;
    const nota = (n) => `<div class="ml-note ${n.tono === 'err' ? 'warn' : n.tono}"${n.tono === 'err' ? ' style="background:#fdeced;border-color:#f5c6c6;color:#a93226"' : ''}><i class="fas ${n.icono || PC_ICONO[n.tono] || 'fa-circle-info'}"${n.tono === 'err' ? ' style="color:#c0392b"' : ''}></i><div>${n.html != null ? n.html : mvEsc(n.texto)}</div></div>`;
    const flash = _portalFlash[c.key];
    // Mientras corre una acción, los avisos viejos (por ejemplo, el error anterior) se ocultan.
    const notas = busy ? '' : [...(flash ? [flash] : []), ...(c.notas || [])].map(nota).join('');
    const faltan = (c.faltan && c.faltan.length)
      ? nota({ tono: 'warn', icono: 'fa-list-check', html: `<strong>Faltan datos para publicar</strong><ul class="pc-faltan">${c.faltan.map(f => `<li>${mvEsc(f)}</li>`).join('')}</ul>${c.faltanPie ? `<div style="margin-top:8px;font-size:.8rem">${c.faltanPie}</div>` : ''}` })
      : '';
    const metricas = (cap.hasMetrics && c.metricas && c.metricas.length)
      ? `<div class="ml-stats">${c.metricas.map(m => `<div class="ml-stat"><i class="${m.icono}" style="color:${m.color || '#6a7280'}"></i><div><div class="n">${m.valor == null ? '—' : mvEsc(String(m.valor))}</div><div class="t">${mvEsc(m.texto)}</div></div></div>`).join('')}</div>`
      : '';
    const meta = (c.meta || []).filter(Boolean);
    const metaHtml = meta.length ? `<div class="pc-metas">${meta.map(m => `<span>${m.icono && /fa-spin/.test(m.icono) ? `<i class="${m.icono}"></i> ` : ''}${mvEsc(m.texto)}</span>`).join('')}</div>` : '';
    const acciones = (c.acciones || []).filter(a => a && (!a.cap || cap[a.cap])).map(a => {
      const cls = `ml-btn ml-btn-${a.tipo || 'ghost'}`;
      if (a.href) return safeUrl(a.href) ? `<a href="${safeUrl(a.href)}" target="_blank" rel="noopener" class="${cls}"><i class="fas ${a.icono}"></i> ${mvEsc(a.texto)}</a>` : '';
      const corriendo = busy && busy === a.id;
      return `<button type="button" class="${cls}"${busy ? ' disabled' : ''} onclick="${a.onclick}">${corriendo ? '<i class="fas fa-spinner fa-spin"></i> ' + textoBusy : `<i class="fas ${a.icono}"></i> ${mvEsc(a.texto)}`}</button>`;
    }).join('');
    // Lo que ve el cliente: lo que el portal muestra hoy, comparado con la ficha.
    const cliente = (c.cliente || []).filter(Boolean);
    const marca = (f) => f.ok === false ? `<span class="mal"><i class="fas fa-circle-exclamation"></i>${mvEsc(f.nota || '')}</span>`
      : f.ok ? `<span class="bien"><i class="fas fa-check"></i>${mvEsc(f.nota || '')}</span>` : `<span class="nota">${mvEsc(f.nota || '')}</span>`;
    const clienteHtml = cliente.length ? `<div class="pc-blk"><h3 class="pc-tit">Lo que ve el cliente</h3>` +
      cliente.map(f => `<div class="pc-fila"><span class="k">${mvEsc(f.k)}</span><span class="v">${mvEsc(f.v)}</span>${marca(f)}</div>`).join('') +
      `${c.clienteNota ? `<p class="pc-hint">${c.clienteNota}</p>` : ''}</div>` : '';
    /* Dos columnas en la compu (en el celular quedan una debajo de la otra):
       a la izquierda el estado y lo que ve el cliente; a la derecha los últimos
       30 días. Así el modal entra entero en una notebook sin bajar. */
    const ultimos = (metricas || c.grafico || c.ultimos) ? `<div class="pc-blk pc-blk-30"><h3 class="pc-tit">Últimos 30 días</h3>${c.ultimos || ''}${metricas}${c.grafico || ''}${c.pie || ''}</div>` : (c.pie || '');
    const accHtml = acciones ? `<div class="pc-blk pc-acc"><div class="ml-btns">${acciones}</div>${c.pieAcciones ? `<p class="pc-hint">${c.pieAcciones}</p>` : ''}</div>` : '';
    const colA = `${metaHtml}${c.lead ? `<div class="pc-lead">${c.lead}</div>` : ''}${notas}${faltan}${clienteHtml}${c.cuerpo || ''}`;
    return `<section class="pc-card" id="pc-${c.key}"><h3 class="pc-tit pc-tit-estado">Estado en ${mvEsc(c.nombre)}</h3>` +
      `<div class="pc-head"><span class="pc-name" style="background:${c.color.bg};color:${c.color.fg}">${mvEsc(c.nombre)}</span>${pill}${c.explica ? `<span class="pc-explica">${c.explica}</span>` : ''}</div>` +
      // Los botones van al pie de la columna de los 30 días (o de la única columna).
      `<div class="pc-cols${ultimos ? '' : ' una'}"><div class="pc-colA">${colA}${ultimos ? '' : accHtml}</div>${ultimos ? `<div class="pc-colB">${ultimos}${accHtml}</div>` : ''}</div></section>`;
  }
  /* Gráfico de barras de los últimos 30 días. Lo usan los tres portales: Mercado
     Libre (visitas) e InfoCasas y Casas y Más (consultas). serie = [{ date:
     'AAAA-MM-DD', total }], el formato que devuelven estadoML y estadoPortales. */
  // Los portales no siempre mandan los días en orden ni todos los días: Mercado
  // Libre devolvió 04/10, 03/10, 02/10, 05/10 y el gráfico salía con las fechas
  // salteadas. Se ordenan, y los días que faltan entre el primero y el último
  // van en cero: cada barra es un día, uno detrás del otro.
  function serieCompleta(cruda) {
    const porDia = {};
    (Array.isArray(cruda) ? cruda : []).forEach(x => {
      const d = String((x && x.date) || '').slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(d)) porDia[d] = (porDia[d] || 0) + (Number(x && x.total) || 0);
    });
    const dias = Object.keys(porDia).sort();
    const serie = [];
    if (dias.length) {
      const fin = new Date(dias[dias.length - 1] + 'T12:00:00Z');
      for (const t = new Date(dias[0] + 'T12:00:00Z'); t <= fin && serie.length < 120; t.setUTCDate(t.getUTCDate() + 1)) {
        const d = t.toISOString().slice(0, 10);
        serie.push({ date: d, total: porDia[d] || 0 });
      }
    }
    return serie;
  }
  function portalGrafico(o) {
    const serie = serieCompleta(o.serie);
    if (serie.length < 2) return '';
    const val = (x) => Number(x && x.total) || 0;
    const fmt = (x) => { const dt = String((x && x.date) || '').slice(0, 10); return dt.length === 10 ? dt.slice(8, 10) + '/' + dt.slice(5, 7) : ''; };
    const tot = serie.reduce((s, x) => s + val(x), 0);
    const cab = `<span><i class="fas fa-chart-column" style="color:${o.color}"></i> ${mvEsc(o.titulo)}</span>`;
    if (!tot) {
      return `<div class="ml-chart"><div class="ml-chart-head">${cab}<small>últimos ${serie.length} días</small></div><div style="font-size:.82rem;color:#8a93a0;padding:6px 0 2px">${mvEsc(o.vacio || 'Todavía sin datos en este período.')}</div></div>`;
    }
    const max = Math.max.apply(null, serie.map(val));
    const pico = serie.findIndex(x => val(x) === max);
    const barras = serie.map((x, i) => {
      const n = val(x);
      const h = Math.max(5, Math.round(n / max * 100));
      const num = (i === pico && n > 0) ? `<span class="ml-bar-num" style="bottom:calc(${h}% + 3px);color:${o.color}">${n}</span>` : '';
      return `<div class="ml-bar" title="${fmt(x)}: ${n} ${n === 1 ? o.singular : o.plural}">${num}<div class="ml-bar-fill" style="height:${h}%;background:${o.color}${n === 0 ? ';opacity:.25' : ''}"></div></div>`;
    }).join('');
    const medio = serie[Math.floor(serie.length / 2)];
    return `<div class="ml-chart"><div class="ml-chart-head">${cab}<span class="ml-chart-total">${tot} <small style="font-weight:600;color:#8a93a0">en ${serie.length} días</small></span></div>` +
      `<div class="ml-chart-bars">${barras}</div><div class="ml-chart-axis"><span>${fmt(serie[0])}</span><span>${fmt(medio)}</span><span>${fmt(serie[serie.length - 1])}</span></div></div>`;
  }
  // El error técnico no se le muestra al agente; a Dirección, chiquito, para diagnosticar.
  function detalleAdmin(det) {
    if (!det || !(typeof isAdminUser === 'function' && isAdminUser())) return '';
    const t = typeof det === 'string' ? det : JSON.stringify(det);
    return `<span class="pc-det">Detalle técnico (solo Dirección): ${mvEsc(t.slice(0, 240))}</span>`;
  }
  const pcFecha = (iso) => iso ? new Date(iso).toLocaleDateString('es-UY', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
  const pcFechaHora = (iso) => iso ? new Date(iso).toLocaleString('es-UY', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
  // Mismo criterio que exigirAgente en el backend: el agente dueño o Dirección.
  function puedeGestionarPortal(p) {
    return (typeof isAdminUser === 'function' && isAdminUser()) || !!(currentUser && p && p.ownerId === currentUser.uid);
  }
  function propiedadPublicable(p) { return !p.status || p.status === 'available' || p.status === 'reserved'; }
  const accionBaja = (portal) => ({ id: 'baja', texto: 'Dar de baja', icono: 'fa-circle-stop', tipo: 'danger', cap: 'canDeactivate', onclick: `portalBaja('${portal}')` });

  /* Arma la URL pública del aviso en InfoCasas: infocasas.com.uy/detalle/{número}
     (formato confirmado por Frank). El número sale, en orden:
       1. icFrPropertyId, guardado al publicar por API;
       2. el que devuelve la consulta en vivo al portal;
       3. el que está al final de la URL que alguien pegó a mano.
     Del pegado se toma SIN la query: las URLs copiadas del navegador traen
     "?time=1788659433451", y ese número largo no es el de la propiedad. */
  function icUrlAviso(p, t) {
    let id = p.icFrPropertyId || (t && t.frPropertyId) || '';
    if (!id && p.infocasasUrl) {
      const sinQuery = String(p.infocasasUrl).split('?')[0].split('#')[0];
      const m = sinQuery.match(/(\d{6,})\/?$/);
      if (m) id = m[1];
    }
    if (id) return 'https://www.infocasas.com.uy/detalle/' + encodeURIComponent(id);
    return (p.infocasasUrl && safeUrl(p.infocasasUrl)) || '';
  }

  /* ---------- InfoCasas ----------
     Desde el 24/09/2026 se maneja entero por API (el feed XML está apagado),
     igual que Casas y Más: se publica sola al crear o editar una propiedad
     Disponible con la ficha completa, los cambios se envían solos, y el agente
     dueño puede publicar, reintentar o actualizar desde acá. InfoCasas procesa
     cada envío en unos minutos y avisa por el webhook: por eso los botones
     mandan y vuelven enseguida, y el resultado aparece después (la pestaña se
     actualiza sola si el modal sigue abierto). */
  const IC_FALTAN_AMIGABLE = [
    [/^pin de ubicaci/i, 'pin de ubicación en el mapa'],
    [/^departamento no reconocido/i, 'departamento'],
    [/^zona\/barrio no mapeado/i, 'barrio (InfoCasas no lo reconoce: avisale a la Dirección)'],
    [/^tipo de propiedad no reconocido/i, 'tipo de propiedad'],
    [/^tipo de operaci[oó]n no reconocido/i, 'tipo de operación (venta o alquiler)'],
    [/^correo del agente/i, 'email del agente (en su perfil)'],
    [/^tel[eé]fono del agente/i, 'WhatsApp del agente (en su perfil)']
  ];
  function icFaltanAmigable(lista) {
    return (lista || []).map(f => { const m = IC_FALTAN_AMIGABLE.find(([re]) => re.test(String(f))); return m ? m[1] : String(f); })
      .filter((f, i, a) => a.indexOf(f) === i);
  }
  // Los mismos requisitos que valida icApiPayload en el servidor (los que dependen
  // solo de la ficha). Si acá dijera otra cosa, el agente corregiría lo que no es.
  function faltanInfocasasLocal(p) {
    const u = p.ubicacion || {};
    const faltan = [];
    if (!(Number(p.price) > 0)) faltan.push('precio');
    if (!(Number(p.builtArea) > 0 || Number(p.totalArea) > 0)) faltan.push('superficie');
    const lat = Number(u.lat != null ? u.lat : p.lat), lng = Number(u.lng != null ? u.lng : p.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) faltan.push('pin de ubicación en el mapa');
    if (!(p.departamento || u.departamento)) faltan.push('departamento');
    if (!String(u.direccionVisible || u.direccion || '').trim()) faltan.push('dirección');
    if (!String(p.description || '').trim()) faltan.push('descripción');
    if (!(p.images || []).filter(Boolean).length) faltan.push('fotos');
    return faltan;
  }
  // Mismo criterio que icPublicable en el backend: solo Disponible y sin cierre confirmado.
  // Tipos de inmueble que un portal NO tiene como categoría (Mercado Libre las
  // tiene todas). La misma tabla está en el formulario (SIN_CATEGORIA) y en el
  // servidor (IC_API_TIPO y CYM_TIPO): si cambia en un lado, cambia en los tres.
  const PORTAL_SIN_CATEGORIA = { infocasas: ['habitacion', 'otro'], casasymas: ['habitacion', 'otro'] };
  function portalSinCategoria(portal, p) {
    if ((PORTAL_SIN_CATEGORIA[portal] || []).indexOf(p.realEstateType) < 0) return '';
    const tipo = { habitacion: 'Habitación', otro: 'Otros inmuebles' }[p.realEstateType] || p.realEstateType;
    return `${portal === 'infocasas' ? 'InfoCasas' : 'Casas y Más'} no tiene la categoría «${tipo}», así que esta propiedad no se publica ahí.`;
  }
  const icPublicableLocal = (p) => (p.status || 'available') === 'available' && p.cierreConfirmado !== true && !portalSinCategoria('infocasas', p);
  function icMotivoNoPublicable(p) {
    const sinCat = portalSinCategoria('infocasas', p);
    if (sinCat) return sinCat;
    if (p.cierreConfirmado === true) return 'Tiene un cierre confirmado: no se publica en portales.';
    if (p.status === 'reserved') return 'Está Reservada: se publica cuando vuelva a Disponible.';
    return 'La propiedad no está Disponible, así que no se publica en portales.';
  }

  function mlSeccionInfocasas() {
    const p = properties.find(pr => pr.id === mlModalPropId);
    if (!p) return '';
    const puede = puedeGestionarPortal(p);
    const admin = typeof isAdminUser === 'function' && isAdminUser();
    const cfg = {
      key: 'infocasas', nombre: 'InfoCasas', color: PORTAL_COLOR.infocasas, notas: [], meta: [],
      capacidades: { canPublish: puede, canRepublish: puede, canUpdate: puede, canDeactivate: admin, canViewExternalListing: true, hasMetrics: true }
    };
    const accion = (id, texto, icono, tipo, cap) => ({ id, texto, icono, tipo, cap, onclick: `portalAccion('infocasas','${id}')` });
    const vivo = _portalesData && _portalesData.infocasas;
    const err = p.icUltimoError || null;

    // ---- Publicada: el aviso existe en el portal ----
    if (p.icListingId && p.icEstado !== 'eliminado') {
      const t = vivo && vivo.tarea;
      const est = t ? String(t.estado || '').toUpperCase() : '';
      const procesando = /READY|PENDING|PROCESS|PROGRESS|QUEUED|RUNNING/.test(est);
      // No se pudo pausar (al reservar) o reactivar (al volver a Disponible): el
      // servidor lo reintenta solo esa noche. No es un problema de la ficha.
      const errPausa = !!(err && err.pausa);
      const fallo = !procesando && !errPausa && (!!err || /ERROR|FAIL|REJECT|CANCEL/.test(est));
      // Lo que InfoCasas tiene publicado hoy: estadoPortales lo lee del portal.
      const real = vivo && vivo.portal;
      // Reservada: el aviso queda desactivado a propósito (se pausa al reservar).
      const reservada = (p.status || 'available') === 'reserved';
      const pausaReserva = reservada && (real && real.estado ? real.estado === 'desactivada' : p.icEstadoPortal === 'desactivada');
      const vuelveSola = !!p.icPausadaPorReserva && String(p.icPausadaPorReserva) === String(p.icListingId);
      const malReal = !pausaReserva && real && IC_REAL[real.estado];
      /* InfoCasas ya no tiene el aviso (no aparece, o al editarlo contestó
         "Property is deleted"): Actualizar no sirve, hay que volver a publicar.
         El servidor usa otro aviso de la propiedad si InfoCasas lo tiene; si no,
         publica uno nuevo. Antes la tarjeta decía "Tocá Actualizar" y no pasaba nada. */
      const textoError = String((err && err.mensaje) || (t && t.motivo) || '');
      const muerto = !procesando && ((real && (real.estado === 'no_esta' || real.estado === 'eliminada')) || /\bis deleted\b/i.test(textoError));
      // InfoCasas no muestra las fotos y el CRM ya agotó los reintentos (lo dice el servidor).
      const sinFotos = !muerto && !!(err && err.fotos);
      if (procesando) cfg.estado = { tono: 'busy', texto: 'Actualizando' };
      else if (muerto) { cfg.estado = { tono: 'err', texto: 'No aparece' }; cfg.explica = 'InfoCasas ya no tiene este aviso.'; }
      else if (pausaReserva) {
        cfg.estado = { tono: 'off', texto: 'Pausada' };
        cfg.explica = vuelveSola ? 'No se ve porque la propiedad está reservada. Vuelve a verse sola cuando pase a Disponible.'
          : 'No se ve: la Dirección desactivó el aviso. No se reactiva sola.';
      }
      else if (malReal) { cfg.estado = { tono: malReal[0], texto: malReal[1] }; cfg.explica = malReal[2]; }
      else if (errPausa) cfg.estado = { tono: 'warn', texto: reservada ? 'Sin pausar' : 'Sin reactivar' };
      else if (fallo) cfg.estado = { tono: 'warn', texto: 'Desactualizada' };
      else { cfg.estado = { tono: 'ok', texto: 'Activa' }; if (real && real.estado === 'activa') cfg.explica = 'Se ve en InfoCasas.'; }
      // Con el aviso borrado en InfoCasas no hay nada que el cliente vea ni adónde mandar cambios.
      if (!muerto) cfg.lead = 'Los cambios de precio, fotos y descripción se envían solos al editar la propiedad.';
      const difs = real && Array.isArray(real.diferencias) ? real.diferencias : [];
      if (real && real.estado && !muerto) {
        const dif = (campo) => difs.find(x => x.campo === campo);
        const num = (n) => n == null ? '—' : Number(n).toLocaleString('es-UY');
        const dp = dif('precio'), df = dif('fotos'), dt = dif('titulo');
        cfg.cliente = [
          real.precio != null && { k: 'Precio', v: num(real.precio), ok: !dp, nota: dp ? `En la ficha: ${num(dp.crm)}` : 'Igual a la ficha' },
          real.fotos != null && { k: 'Fotos', v: `${real.fotos} de ${real.fotosCrm != null ? real.fotosCrm : (p.images || []).length}`, ok: !df, nota: df ? 'Faltan fotos' : 'Todas' },
          { k: 'Título', v: dt ? String(dt.infocasas || '') : 'Igual a la ficha', ok: !dt, nota: dt ? 'Distinto' : 'Al día' },
          (() => {
            // Black, Gold o Común; abajo, los otros productos que tenga (una etiqueta, por ejemplo).
            const nv = nivelDestacado('infocasas'), dq = real.destaque;
            const otros = dq && Array.isArray(dq.otros) && dq.otros.length ? 'También: ' + dq.otros.join(', ') : '';
            return { k: 'Destacado', v: nv.texto, ok: null, nota: otros || (dq ? '' : (nv.nota || 'InfoCasas no lo informó')) };
          })()
        ];
        difs.filter(x => IC_CAMPO[x.campo]).forEach(x => cfg.cliente.push(x.campo === 'descripcion'
          ? { k: 'Descripción', v: 'Distinta a la ficha', ok: false, nota: '' }
          : { k: IC_CAMPO[x.campo], v: x.infocasas == null ? '—' : String(x.infocasas), ok: false, nota: `En la ficha: ${x.crm == null ? '—' : x.crm}` }));
      }
      cfg.resumen = [
        real && real.estado && !malReal ? (difs.length ? `${difs.length} diferencia${difs.length === 1 ? '' : 's'} con la ficha` : 'Igual a la ficha') : '',
        vivo && vivo.consultas30 != null ? `${vivo.consultas30} consulta${vivo.consultas30 === 1 ? '' : 's'} en 30 días` : ''
      ];
      if (vivo && vivo.consultas30 != null) {
        cfg.metricas = [
          { icono: 'fas fa-comments', color: '#1d4ed8', valor: vivo.consultas30, texto: 'consultas · 30 días' },
          { icono: 'fas fa-inbox', color: '#64748b', valor: vivo.consultasTotal, texto: 'consultas en total' }
        ];
      }
      if (vivo && vivo.serie) cfg.grafico = portalGrafico({ titulo: 'Consultas por día', color: '#1d4ed8', serie: vivo.serie, singular: 'consulta', plural: 'consultas', vacio: 'Todavía sin consultas en este período.' });
      const codigo = p.icFrPropertyId || (t && t.frPropertyId);
      cfg.meta = [
        p.icPublicadoAt && { icono: 'far fa-calendar', texto: `Publicada el ${pcFecha(p.icPublicadoAt)}` },
        { icono: 'fas fa-rotate', texto: p.icActualizadoAt ? `Última sincronización: ${pcFechaHora(p.icActualizadoAt)}` : 'Sin sincronizaciones todavía' },
        codigo && { icono: 'fas fa-hashtag', texto: `Código en el portal: ${codigo}` },
        !_portalesData && { icono: 'fas fa-spinner fa-spin', texto: 'Consultando el portal…' }
      ];
      if (muerto) {
        cfg.notas.push({ tono: 'warn', html: 'InfoCasas ya no tiene este aviso (lo borraron en el portal o lo dio de baja InfoCasas), así que <strong>Actualizar</strong> no sirve. ' +
          (puede ? 'Tocá <strong>Volver a publicar</strong>: si InfoCasas tiene otro aviso de esta propiedad se usa ese, y si no, se publica de nuevo.'
                 : 'La puede volver a publicar el agente de la propiedad o la Dirección.') +
          detalleAdmin(textoError) });
      } else if (sinFotos) {
        cfg.notas.push({ tono: 'warn', html: mvEsc(err.mensaje) + ' ' +
          (puede ? 'Tocá <strong>Actualizar</strong> para mandarlas de nuevo; si sigue igual, avisale a la Dirección.' : 'Avisale a la Dirección.') });
      } else if (fallo) {
        /* Si no se mandó porque a la ficha le falta algo, no es que InfoCasas lo
           rechazó: se dice qué falta y dónde se completa. */
        const sinMandar = err && Array.isArray(err.faltan) && err.faltan.length ? icFaltanAmigable(err.faltan) : null;
        cfg.notas.push({ tono: 'warn', html: sinMandar
          ? `Los últimos cambios no se mandaron a InfoCasas porque a la ficha le falta: <strong>${mvEsc(sinMandar.join(', '))}</strong>. ` +
            (puede ? 'Completalo en <strong>Editar propiedad</strong> y guardá: se manda solo.' : 'Lo completa el agente de la propiedad en Editar propiedad.')
          : 'InfoCasas no aceptó los últimos cambios: el aviso sigue publicado con la versión anterior. ' +
            (puede ? 'Tocá <strong>Actualizar</strong> para reintentar.' : 'Lo puede reintentar el agente de la propiedad.') +
            detalleAdmin((err && err.mensaje) || (t && t.motivo) || (t && t.mensajes)) });
      } else if (errPausa) {
        cfg.notas.push({ tono: 'warn', texto: err.mensaje });
      } else if (procesando && !_portalFlash.infocasas) {
        cfg.notas.push({ tono: 'info', texto: 'InfoCasas está procesando los últimos cambios. Se ven en el portal en unos minutos.' });
      }
      /* Las fotos se revisan solas unos minutos después de cada envío: si
         InfoCasas todavía no tiene todas, se dice cuándo se vuelve a mirar. */
      if (!muerto && !sinFotos && p.icFotosRevisarAt && real && real.fotos != null && real.fotosCrm != null && real.fotos < real.fotosCrm) {
        const intento = Number(p.icFotosIntentos) || 0;
        cfg.notas.push({ tono: 'info', texto: `InfoCasas todavía muestra ${real.fotos} de ${real.fotosCrm} fotos. ` +
          `El CRM las vuelve a revisar a las ${new Date(p.icFotosRevisarAt).toLocaleTimeString('es-UY', { hour: '2-digit', minute: '2-digit' })} ` +
          `y, si faltan, las reenvía solo${intento ? ` (ya lo hizo ${intento} de 3 veces)` : ''}.` });
      }
      // Solo Dirección: InfoCasas tiene más de un aviso de esta propiedad.
      const repetidos = Array.isArray(p.icAvisosRepetidos) ? p.icAvisosRepetidos : [];
      if (admin && repetidos.length) {
        const codigos = repetidos.map(x => x.fr || x.listingId).filter(Boolean).join(', ');
        cfg.notas.push({ tono: 'warn', html: `InfoCasas tiene ${repetidos.length === 1 ? 'otro aviso' : repetidos.length + ' avisos más'} de esta propiedad` +
          (codigos ? ` (${mvEsc(codigos)})` : '') + '. El CRM trabaja con uno solo; el repetido conviene borrarlo desde ' +
          `<a href="${location.origin}/auditoria-infocasas.html?id=${encodeURIComponent(p.id)}">Avisos en InfoCasas</a>.` });
      }
      if (muerto) {
        cfg.acciones = [
          accion('republicar', 'Volver a publicar', 'fa-rotate-right', 'primary', 'canRepublish'),
          admin && { texto: 'Comparar', icono: 'fa-scale-balanced', href: location.origin + '/auditoria-infocasas.html?id=' + encodeURIComponent(p.id), cap: 'canViewExternalListing' }
        ];
        return portalCard(cfg);
      }
      cfg.acciones = [
        { texto: 'Ver aviso', icono: 'fa-external-link-alt', href: icUrlAviso(p, t), cap: 'canViewExternalListing' },
        accion('actualizar', 'Actualizar', 'fa-rotate-right', fallo ? 'primary' : 'ghost', 'canUpdate'),
        // Solo Dirección: compara lo que tiene InfoCasas con la ficha (auditoria-infocasas.html).
        admin && { texto: 'Comparar', icono: 'fa-scale-balanced', href: location.origin + '/auditoria-infocasas.html?id=' + encodeURIComponent(p.id), cap: 'canViewExternalListing' },
        // Solo Dirección: desactivar la oculta sin borrarla; se reactiva con un toque.
        real && real.estado === 'activa' && { id: 'desactivar', texto: 'Desactivar', icono: 'fa-eye-slash', tipo: 'ghost', onclick: "icCambiarEstado('DISABLED')", cap: 'canDeactivate' },
        real && real.estado === 'desactivada' && propiedadPublicable(p) && { id: 'reactivar', texto: 'Reactivar', icono: 'fa-eye', tipo: 'primary', onclick: "icCambiarEstado('ACTIVE')", cap: 'canDeactivate' },
        accionBaja('infocasas')
      ];
      if (admin && real && (real.estado === 'activa' || real.estado === 'desactivada')) {
        cfg.pieAcciones = 'Desactivar la oculta sin borrarla: se reactiva con un toque. Dar de baja borra el aviso.';
      }
      return portalCard(cfg);
    }

    // ---- Publicación enviada, esperando que InfoCasas confirme ----
    if (p.icEstado === 'pendiente') {
      const enviadoMs = p.icEnviadoAt ? Date.parse(p.icEnviadoAt) : 0;
      if (enviadoMs && Date.now() - enviadoMs < 15 * 60 * 1000) {
        cfg.estado = { tono: 'busy', texto: 'Publicando…' };
        cfg.lead = `InfoCasas está procesando la publicación (enviada el ${pcFechaHora(p.icEnviadoAt)}). El aviso aparece solo en unos minutos: no hace falta quedarse mirando.`;
        return portalCard(cfg);
      }
      // Más de 15 minutos sin respuesta: se ofrece reintentar. El servidor mira
      // primero cómo terminó la tarea anterior, así que no duplica el aviso.
      cfg.estado = { tono: 'warn', texto: 'Sin confirmar' };
      cfg.lead = `InfoCasas todavía no confirmó la publicación${p.icEnviadoAt ? ` (enviada el ${pcFechaHora(p.icEnviadoAt)})` : ''}. Podés reintentar: si ya se había publicado, no se duplica.`;
      cfg.acciones = [accion('publicar', 'Reintentar', 'fa-rotate-right', 'primary', 'canPublish')];
      return portalCard(cfg);
    }

    const publicable = icPublicableLocal(p);
    // Lo que falta: el servidor sabe más (por ejemplo, si el barrio existe en
    // InfoCasas). Se usa su lista mientras no se haya editado la ficha después.
    const servidorVigente = Array.isArray(p.icFaltan) && p.icFaltan.length && p.icRevisadoAt && (!p.updatedAt || p.icRevisadoAt >= p.updatedAt);
    const faltan = servidorVigente ? icFaltanAmigable(p.icFaltan) : faltanInfocasasLocal(p);
    const pie = puede ? 'Completalos en <strong>Editar propiedad</strong> y guardá: se publica sola.' : 'Los completa el agente de la propiedad en Editar propiedad.';

    // ---- Dada de baja ----
    if (p.icEstado === 'eliminado') {
      cfg.estado = { tono: 'off', texto: 'Dada de baja' };
      const cuando = p.icStatusAt ? ` el ${pcFecha(p.icStatusAt)}` : '';
      if (!publicable) {
        cfg.lead = `El aviso se dio de baja en InfoCasas${cuando}. ${icMotivoNoPublicable(p)}`;
        return portalCard(cfg);
      }
      if (p.icBorradoPorPortal) {
        // No fue desde el CRM: InfoCasas lo borró (o alguien desde su panel).
        cfg.estado = { tono: 'warn', texto: 'Borrada en InfoCasas' };
        cfg.lead = `InfoCasas borró el aviso${cuando} (no fue desde el CRM). Tocá Volver a publicar: si InfoCasas tiene otro aviso de esta propiedad se usa ese, y si no, se publica de nuevo.`;
      } else cfg.lead = `El aviso se dio de baja en InfoCasas${cuando}. No se vuelve a publicar solo.`;
      if (faltan.length) { cfg.faltan = faltan; cfg.faltanPie = pie; }
      else cfg.acciones = [accion('publicar', 'Volver a publicar', 'fa-rotate-right', 'primary', 'canRepublish')];
      return portalCard(cfg);
    }

    // ---- Nunca publicada ----
    if (!publicable) {
      cfg.estado = { tono: 'off', texto: portalSinCategoria('infocasas', p) ? 'No aplica' : 'No publicada' };
      cfg.lead = icMotivoNoPublicable(p);
      return portalCard(cfg);
    }
    if (p.icEstado === 'error') {
      cfg.estado = { tono: 'err', texto: 'Error al publicar' };
      cfg.notas.push({ tono: 'err', html: 'InfoCasas no aceptó la publicación. ' +
        (puede ? 'Podés reintentar; si vuelve a fallar, avisale a la Dirección.' : 'Lo puede reintentar el agente de la propiedad.') + detalleAdmin(err && err.mensaje) });
      if (err && err.at) cfg.meta = [{ icono: 'far fa-clock', texto: `Último intento: ${pcFechaHora(err.at)}` }];
      if (faltan.length) { cfg.faltan = faltan; cfg.faltanPie = pie; }
      else cfg.acciones = [accion('publicar', 'Reintentar publicación', 'fa-rotate-right', 'primary', 'canPublish')];
      return portalCard(cfg);
    }
    if (faltan.length) {
      cfg.estado = { tono: 'warn', texto: 'Faltan datos' };
      cfg.faltan = faltan;
      cfg.faltanPie = pie;
      return portalCard(cfg);
    }
    cfg.estado = { tono: 'idle', texto: 'Lista para publicar' };
    cfg.lead = 'La ficha tiene todo lo que pide InfoCasas. Se publica sola al guardar un cambio, o ahora con este botón.';
    cfg.acciones = [accion('publicar', 'Publicar en InfoCasas', 'fa-upload', 'primary', 'canPublish')];
    return portalCard(cfg);
  }

  // Estados de InfoCasas que dejan el aviso sin verse: [tono, texto, explicación].
  const IC_REAL = {
    desactivada: ['warn', 'Desactivada', 'No se ve: el aviso está desactivado en InfoCasas.'],
    publicandose: ['busy', 'Publicándose', 'InfoCasas la está publicando: se ve en unos minutos.'],
    caducada: ['warn', 'Caducada', 'El aviso venció en InfoCasas.'],
    sin_cupo: ['warn', 'Sin cupo', 'InfoCasas no tiene cupo para mostrarla.'],
    incompleta: ['warn', 'Incompleta', 'A InfoCasas le faltan datos del aviso.'],
    rechazada: ['err', 'Rechazada', 'InfoCasas rechazó el aviso.'],
    con_error: ['err', 'Con error', 'InfoCasas marca un error en el aviso.'],
    eliminada: ['err', 'No aparece', 'InfoCasas ya no tiene este aviso.'],
    no_esta: ['err', 'No aparece', 'InfoCasas ya no tiene este aviso.']
  };
  const IC_CAMPO = { moneda: 'Moneda', operacion: 'Operación', tipo: 'Tipo', dormitorios: 'Dormitorios', banos: 'Baños', area: 'Superficie', descripcion: 'Descripción' };
  // Desactivar o reactivar el aviso de InfoCasas sin borrarlo (Dirección).
  async function icCambiarEstado(status) {
    const pid = mlModalPropId;
    if (!pid || _portalBusy.infocasas) return;
    if (status === 'DISABLED' && !confirm('¿Desactivar el aviso en InfoCasas? Deja de verse, pero no se borra: lo podés reactivar cuando quieras.')) return;
    const _pr = properties.find(x => x.id === pid);
    if (status === 'ACTIVE' && _pr && _pr.status === 'reserved' &&
        !confirm('La propiedad está reservada, por eso el aviso está pausado. ¿Reactivarlo igual? Va a seguir visible mientras esté reservada.')) return;
    _portalBusy.infocasas = status === 'DISABLED' ? 'desactivar' : 'reactivar';
    delete _portalFlash.infocasas;
    repintarPortal('infocasas');
    let flash;
    try {
      const d = (await firebase.functions().httpsCallable('estadoEnInfocasas')({ propertyId: pid, status })).data || {};
      flash = d.ok ? { tono: 'ok', texto: (d.mensaje || 'Listo.') + ' Se aplica en unos minutos.' }
        : { tono: 'err', html: mvEsc(d.mensaje || 'InfoCasas no lo permitió.') + detalleAdmin(d.detalle) };
    } catch (e) {
      console.error('estadoEnInfocasas:', e);
      flash = { tono: 'err', html: 'No pudimos cambiar el aviso en InfoCasas. Probá de nuevo.' + detalleAdmin(e && e.message) };
    }
    delete _portalBusy.infocasas;
    if (mlModalPropId !== pid) return;
    _portalFlash.infocasas = flash;
    showToast('InfoCasas', flash.texto || 'No se pudo completar', flash.tono === 'ok' ? 'fa-circle-check' : 'fa-circle-exclamation');
    await releerPropiedad(pid);
    repintarPortal('infocasas');
    cargarEstadoPortales(pid, true);
  }

  /* ---------- Casas y Más ----------
     Se publica SOLA: al crear la propiedad o al editarla, en cuanto la ficha
     cumple los requisitos (publicarAutoCasasYMas / ...AlCrear en el backend).
     El agente ya no depende de la Dirección: si algo falló o faltaba un dato,
     puede publicar / reintentar / actualizar desde acá. Todo pasa por el mismo
     camino del servidor (cymPublicar), que tiene candado y no duplica avisos. */
  function faltanCasasYMasLocal(p) {
    const u = p.ubicacion || {};
    const fotos = (p.images || []).filter(Boolean).length;
    const faltan = [];
    if (!String(p.title || '').trim()) faltan.push('título');
    if (!(Number(p.price) > 0)) faltan.push('precio');
    if (!String(p.description || '').trim()) faltan.push('descripción');
    if (u.lat == null || u.lng == null) faltan.push('pin de ubicación en el mapa');
    if (!(p.departamento || u.departamento)) faltan.push('departamento');
    if (fotos < 4) faltan.push(`al menos 4 fotos (tiene ${fotos})`);
    return faltan;
  }
  function mlSeccionCasasYMas() {
    const p = properties.find(pr => pr.id === mlModalPropId);
    if (!p) return '';
    const puede = puedeGestionarPortal(p);
    const admin = typeof isAdminUser === 'function' && isAdminUser();
    const cfg = {
      key: 'casasymas', nombre: 'Casas y Más', color: PORTAL_COLOR.casasymas, notas: [], meta: [],
      capacidades: { canPublish: puede, canRepublish: puede, canUpdate: puede, canDeactivate: admin, canViewExternalListing: true, hasMetrics: true }
    };
    const c = _portalesData && _portalesData.casasymas;
    const err = p.cymUltimoError || null;
    const enCurso = p.cymPublicando && p.cymPublicandoAt && (Date.now() - Date.parse(p.cymPublicandoAt) < 4 * 60 * 1000);
    const vivo = p.cymId && p.cymEstado !== 'eliminado' && p.cymEstado !== 'error';
    const accion = (id, texto, icono, tipo, cap) => ({ id, texto, icono, tipo, cap, onclick: `portalAccion('casasymas','${id}')` });

    if (enCurso && !_portalBusy.casasymas) {
      cfg.estado = { tono: 'busy', texto: 'Publicando…' };
      cfg.lead = 'Se está enviando la propiedad a Casas y Más. Tarda unos segundos.';
      return portalCard(cfg);
    }

    if (vivo) {
      // Reservada: el aviso queda inactivo a propósito y vuelve solo al pasar a
      // Disponible. Inactivo no figura en la cartera del portal: no es "no aparece".
      const reservada = (p.status || 'available') === 'reserved';
      const pausaReserva = reservada && !!p.cymPausadaPorReserva;
      const errPausa = !!(err && err.pausa);
      const noAparece = !pausaReserva && !!(c && c.noEncontrada);
      cfg.estado = pausaReserva ? { tono: 'off', texto: 'Pausada' }
        : noAparece ? { tono: 'warn', texto: 'No aparece en el portal' }
        : (err && err.accion === 'fotos') ? { tono: 'warn', texto: 'Fotos sin subir' }
        : errPausa ? { tono: 'warn', texto: reservada ? 'Sin pausar' : 'Sin reactivar' }
        : err ? { tono: 'warn', texto: 'Desactualizada' }
        : { tono: 'ok', texto: 'Activa' };
      cfg.explica = pausaReserva ? 'No se ve porque la propiedad está reservada. Vuelve a verse sola cuando pase a Disponible.'
        : noAparece ? 'No figura en la cartera de Casas y Más.' : (c && c.activaEnPortal ? 'Se ve en Casas y Más.' : '');
      if (c && c.activaEnPortal) {
        const fotosFicha = (p.images || []).length;
        cfg.cliente = [
          c.fotosEnPortal != null && fotosFicha && { k: 'Fotos', v: `${c.fotosEnPortal} de ${fotosFicha}`, ok: c.fotosEnPortal >= fotosFicha ? true : null, nota: c.fotosEnPortal >= fotosFicha ? 'Todas' : '' },
          { k: 'Destacado', v: c.destacada ? 'Destacada' : 'Común (sin destacar)', ok: null, nota: '' }
        ];
      }
      cfg.resumen = [c && c.consultas30 != null ? `${c.consultas30} consulta${c.consultas30 === 1 ? '' : 's'} en 30 días` : ''];
      const quien = p.cymUltimaAccion && p.cymUltimaAccion.por;
      cfg.lead = (p.cymOrigen === 'auto' ? 'Publicada automáticamente desde el CRM.'
        : (p.cymOrigen && quien) ? `Publicada desde el CRM por ${mvEsc(quien)}.` : 'Publicada desde el CRM.') +
        ' Los cambios se envían solos al editar la propiedad.';
      if (c && c.consultas != null) {
        cfg.metricas = [
          c.consultas30 != null && { icono: 'fas fa-comments', color: '#1e7d4f', valor: c.consultas30, texto: 'consultas · 30 días' },
          { icono: 'fas fa-inbox', color: '#64748b', valor: c.consultas, texto: 'consultas en total' },
        ].filter(Boolean);
        const ultimas = (c.ultimas || []).map(x =>
          `<div>${mvEsc(x.nombre || 'Sin nombre')}<span style="color:#a8b0ba"> · ${mvEsc(String(x.fecha || '').slice(0, 10))}</span>` +
          (x.respondida ? '<span style="color:#1e7d4f"> · respondida</span>' : '<span style="color:#c0392b"> · sin responder</span>') + '</div>').join('');
        if (ultimas) cfg.pie = `<div class="pc-list">${ultimas}</div>`;
        cfg.informeUltimas = (c.ultimas || []).map(x => `${x.nombre || 'Sin nombre'} · ${String(x.fecha || '').slice(0, 10)} · ${x.respondida ? 'respondida' : 'sin responder'}`);
      }
      if (c && c.serie) cfg.grafico = portalGrafico({ titulo: 'Consultas por día', color: '#1e7d4f', serie: c.serie, singular: 'consulta', plural: 'consultas', vacio: 'Todavía sin consultas en este período.' });
      cfg.meta = [
        p.cymPublicadoAt && { icono: 'far fa-calendar', texto: `Publicada el ${pcFecha(p.cymPublicadoAt)}` },
        { icono: 'fas fa-rotate', texto: p.cymActualizadoAt ? `Última sincronización: ${pcFechaHora(p.cymActualizadoAt)}` : 'Sin sincronizaciones todavía' },
        !_portalesData && { icono: 'fas fa-spinner fa-spin', texto: 'Consultando el portal…' }
      ];
      if (noAparece) cfg.notas.push({ tono: 'warn', texto: 'El aviso no figura en la cartera de Casas y Más. Tocá Volver a publicar para publicarla de nuevo.' });
      if (err) cfg.notas.push({ tono: 'warn', texto: err.mensaje });
      cfg.acciones = [
        { texto: 'Ver aviso', icono: 'fa-external-link-alt', href: `https://casasymas.com.uy/propiedad/${encodeURIComponent(p.cymId)}`, cap: 'canViewExternalListing' },
        // Actualizar vuelve a mandar la ficha completa y las fotos al MISMO aviso.
        noAparece ? accion('republicar', 'Volver a publicar', 'fa-rotate-right', 'primary', 'canRepublish')
          : accion('actualizar', 'Actualizar', 'fa-rotate-right', err ? 'primary' : 'ghost', 'canUpdate'),
        // Para Dirección: lee las consultas del portal sin esperar los 10 minutos
        // del repaso automático.
        admin && accion('consultas', 'Buscar consultas', 'fa-comments', 'ghost', 'canUpdate'),
        accionBaja('casasymas')
      ].filter(Boolean);
      return portalCard(cfg);
    }

    const sinCat = portalSinCategoria('casasymas', p);
    if (sinCat) {
      cfg.estado = { tono: 'off', texto: 'No aplica' };
      cfg.lead = sinCat;
      return portalCard(cfg);
    }
    if (!propiedadPublicable(p)) {
      cfg.estado = { tono: 'off', texto: p.cymEstado === 'eliminado' ? 'Dada de baja' : 'No publicada' };
      cfg.lead = 'La propiedad no está Disponible, así que no se publica en portales.';
      return portalCard(cfg);
    }

    // Lo que falta: el servidor sabe más (por ejemplo, si el barrio está asociado
    // en Casas y Más). Se usa su lista mientras no se haya editado la ficha después.
    const servidorVigente = Array.isArray(p.cymFaltan) && p.cymFaltan.length && p.cymRevisadoAt && (!p.updatedAt || p.cymRevisadoAt >= p.updatedAt);
    const faltan = servidorVigente ? p.cymFaltan : faltanCasasYMasLocal(p);
    const pie = puede ? 'Completalos en <strong>Editar propiedad</strong> y guardá: se publica sola.' : 'Los completa el agente de la propiedad en Editar propiedad.';

    if (p.cymEstado === 'eliminado') {
      cfg.estado = { tono: 'off', texto: 'Dada de baja' };
      cfg.lead = `El aviso se dio de baja en Casas y Más${p.cymBajaAt ? ' el ' + pcFecha(p.cymBajaAt) : ''}. No se vuelve a publicar solo.`;
      if (faltan.length) { cfg.faltan = faltan; cfg.faltanPie = pie; }
      else cfg.acciones = [accion('publicar', 'Volver a publicar', 'fa-rotate-right', 'primary', 'canRepublish')];
      return portalCard(cfg);
    }

    if (p.cymEstado === 'error' || err) {
      cfg.estado = { tono: 'err', texto: 'Error al publicar' };
      cfg.notas.push({ tono: 'err', texto: (err && err.mensaje) || 'No pudimos publicar la propiedad en Casas y Más. Podés volver a intentarlo.' });
      if (err && err.at) cfg.meta = [{ icono: 'far fa-clock', texto: `Último intento: ${pcFechaHora(err.at)}` }];
      if (faltan.length) { cfg.faltan = faltan; cfg.faltanPie = pie; }
      else cfg.acciones = [accion('publicar', 'Reintentar publicación', 'fa-rotate-right', 'primary', 'canPublish')];
      return portalCard(cfg);
    }

    if (faltan.length) {
      cfg.estado = { tono: 'warn', texto: 'Faltan datos' };
      cfg.faltan = faltan;
      cfg.faltanPie = pie;
      return portalCard(cfg);
    }

    cfg.estado = { tono: 'idle', texto: 'Lista para publicar' };
    cfg.lead = 'La ficha tiene todo lo que pide Casas y Más.';
    cfg.acciones = [accion('publicar', 'Publicar en Casas y Más', 'fa-upload', 'primary', 'canPublish')];
    return portalCard(cfg);
  }

  /* ---------- Acciones por portal ----------
     Mientras corre: la pestaña dice "Publicando…" / "Enviando…" y sus botones
     quedan deshabilitados (no hay doble clic posible). Al terminar: un aviso
     claro dentro de la pestaña, y los datos se releen del servidor. */
  const PORTAL_ACCIONES = {
    casasymas: { publicar: 'publicarEnCasasYMas', republicar: 'publicarEnCasasYMas', actualizar: 'publicarEnCasasYMas', consultas: 'repasarConsultasCYM' },
    infocasas: { publicar: 'publicarEnInfocasas', republicar: 'publicarEnInfocasas', actualizar: 'editarEnInfocasas' }
  };
  const PORTAL_VERBO = { actualizar: 'actualizar el aviso en', consultas: 'buscar las consultas de' };
  function repintarPortal(portal) {
    if (portal === 'ml') { if (_mlData) renderMLStatus(_mlData); return; }
    const el = document.getElementById(portal === 'infocasas' ? 'secIC' : 'secCYM');
    if (el) el.innerHTML = portal === 'infocasas' ? mlSeccionInfocasas() : mlSeccionCasasYMas();
    pintarPestanas();
  }
  async function releerPropiedad(pid) {
    try {
      const d = await db.collection('properties').doc(pid).get();
      if (!d.exists) return;
      const i = properties.findIndex(x => x.id === pid);
      const fresca = { id: d.id, ...d.data() };
      if (i >= 0) properties[i] = fresca; else properties.push(fresca);
      // Ya se repinta quien llamó: que el snapshot con lo mismo no lo vuelva a hacer.
      if (pid === mlModalPropId) _portalesFirma = firmaPortales(fresca);
    } catch (e) { /* el snapshot la trae igual en unos instantes */ }
  }
  async function portalAccion(portal, accion) {
    const pid = mlModalPropId;
    const fn = PORTAL_ACCIONES[portal] && PORTAL_ACCIONES[portal][accion];
    if (!pid || !fn || _portalBusy[portal]) return;
    const nombre = PORTAL_NOMBRE[portal];
    const verbo = PORTAL_VERBO[accion] || 'publicar la propiedad en';
    _portalBusy[portal] = accion;
    delete _portalFlash[portal];
    repintarPortal(portal);
    let flash;
    try {
      const d = (await firebase.functions().httpsCallable(fn)({ propertyId: pid })).data || {};
      /* Buscar consultas no publica nada: lee las que el portal tiene y avisa las
         que no hubieran llegado por el callback. */
      if (accion === 'consultas' && d.ok) flash = d.avisadas
        ? { tono: 'ok', texto: `Encontramos ${d.avisadas} consulta${d.avisadas === 1 ? '' : 's'} que no había llegado. Ya está en la campanita.` }
        : { tono: 'info', texto: d.primera ? 'Primer repaso: quedaron registradas las consultas que ya existían. Las próximas se avisan solas.' : `Sin consultas nuevas. El portal tiene ${d.total || 0} en total.` };
      else if (d.ok && d.fotosOk === false) flash = { tono: 'warn', texto: `Quedó publicada en ${nombre}, pero las fotos no se pudieron subir. Probá Actualizar.` };
      // InfoCasas no responde en el momento: se envió y el resultado llega en unos minutos.
      else if (d.ok && d.enviada) flash = { tono: 'ok', texto: d.mensaje || `Listo: se envió a ${nombre}.` };
      // El mensaje del servidor dice qué pasó (por ejemplo, que se usó un aviso que InfoCasas ya tenía).
      else if (d.ok) flash = { tono: 'ok', texto: d.mensaje || ((accion === 'republicar' || accion === 'actualizar') ? `Listo: el aviso en ${nombre} quedó actualizado.` : `Listo: la propiedad ya está publicada en ${nombre}.`) };
      else if (d.enCurso) flash = { tono: 'info', texto: d.mensaje || `Ya se está publicando en ${nombre}.` };
      else if (d.faltan && d.faltan.length) {
        // Con el aviso publicado la pestaña no muestra la lista de faltantes: va acá.
        const lista = portal === 'infocasas' ? icFaltanAmigable(d.faltan) : d.faltan;
        flash = accion === 'actualizar'
          ? { tono: 'warn', html: `No se envió nada: faltan datos.<ul class="pc-faltan">${lista.map(f => `<li>${mvEsc(f)}</li>`).join('')}</ul>` }
          : { tono: 'warn', texto: 'No se envió nada: faltan datos (abajo te decimos cuáles).' };
      }
      else if (d.omitido && d.mensaje) flash = { tono: 'info', texto: d.mensaje };
      else {
        if (d.detalle || d.status || d.estado) console.error(`portalAccion ${portal}/${accion}:`, d);
        flash = { tono: 'err', html: mvEsc(d.mensaje || `No pudimos ${verbo} ${nombre}. Podés volver a intentarlo.`) + detalleAdmin(d.detalle || d.estado || d.status) };
      }
    } catch (e) {
      console.error(`portalAccion ${portal}/${accion}:`, e);
      const sinPermiso = e && /permission-denied/.test(e.code || '');
      flash = { tono: 'err', html: (sinPermiso ? 'Solo el agente dueño de la propiedad o la Dirección pueden hacer esto.' : `No pudimos ${verbo} ${nombre}. Podés volver a intentarlo.`) + detalleAdmin(e && e.message) };
    }
    delete _portalBusy[portal];
    if (mlModalPropId !== pid) return;
    _portalFlash[portal] = flash;
    showToast(nombre, flash.texto || (flash.tono === 'err' ? 'No se pudo completar' : 'Faltan datos'), flash.tono === 'ok' ? 'fa-circle-check' : 'fa-circle-exclamation');
    await releerPropiedad(pid);
    repintarPortal(portal);
    cargarEstadoPortales(pid, true);
  }

  /* Datos vivos de los portales. Se piden en segundo plano al abrir el modal y
     se repintan cuando llegan: el modal no espera, porque son llamadas a APIs
     externas y bloquearlo lo haría sentir lento. */
  let _portalesData = null, _portalesPid = null, _portalesDataFirma = '', _repasoTareaT = null;

  async function cargarEstadoPortales(pid, forzar) {
    /* Se reusan los datos si son de la misma propiedad y sus campos de portales no
       cambiaron desde que se pidieron. Si cambiaron (por ejemplo, InfoCasas
       confirmó con el modal cerrado), se piden de nuevo: si no, al reabrir
       seguiría diciendo "Actualizando" con la tarea vieja. */
    const firma = firmaPortales(properties.find(x => x.id === pid));
    if (!forzar && _portalesPid === pid && _portalesData && _portalesDataFirma === firma) return;
    _portalesPid = pid; _portalesDataFirma = firma;
    if (!forzar) _portalesData = null;
    _portalesConsultando = pid;
    try {
      const r = await firebase.functions().httpsCallable('estadoPortales')({ propertyId: pid, forzar: !!forzar });
      if (_portalesPid !== pid) return;   // se cambió de propiedad mientras tanto
      _portalesData = r.data || {};
      /* Si InfoCasas sigue procesando, se vuelve a mirar en un minuto mientras el
         modal esté abierto: normalmente avisa por el webhook, pero si ese aviso
         no llegara la pestaña no se quedaría en "Actualizando". */
      clearTimeout(_repasoTareaT);
      const tarea = _portalesData.infocasas && _portalesData.infocasas.tarea;
      if (tarea && /READY|PENDING|PROCESS|PROGRESS|QUEUED|RUNNING/i.test(String(tarea.estado || ''))) {
        _repasoTareaT = setTimeout(() => {
          const m = document.getElementById('mlModal');
          if (mlModalPropId === pid && m && m.classList.contains('active')) cargarEstadoPortales(pid, true);
        }, 60000);
      }
    } catch (e) {
      console.warn('estadoPortales:', e && e.message);
      if (_portalesPid !== pid) return;
      if (!_portalesData) _portalesData = {};   // sin datos vivos: que no quede "Consultando el portal…" para siempre
    } finally {
      if (_portalesConsultando === pid) _portalesConsultando = null;
    }
    if (mlModalPropId === pid) { repintarPortal('infocasas'); repintarPortal('casasymas'); }
  }

  /* Con el modal abierto, las pestañas de InfoCasas y Casas y Más se repintan
     cuando cambia la propiedad (la escucha de propiedades llama acá). Así
     "Publicando…" pasa a "Activa" sola cuando InfoCasas confirma por el webhook,
     sin cerrar y volver a abrir. Solo reacciona a los campos de los portales:
     las visitas o la salud de ML no la disparan. icWebhookAt cambia con cada
     aviso de InfoCasas, también cuando termina una actualización del mismo aviso. */
  const CAMPOS_PORTALES = ['status', 'cierreConfirmado', 'despubPendiente',
    'icListingId', 'icEstado', 'icTaskId', 'icUltimoError', 'icActualizadoAt', 'icFaltan', 'icEnviadoAt', 'icStatusAt', 'icPublicadoAt', 'icFrPropertyId', 'icWebhookAt',
    'icFotosRevisarAt', 'icFotosIntentos', 'icAvisosRepetidos', 'icBorradoPorPortal',
    'cymId', 'cymEstado', 'cymPublicando', 'cymUltimoError', 'cymActualizadoAt', 'cymFaltan', 'cymPublicadoAt', 'cymBajaAt'];
  function firmaPortales(p) { return p ? JSON.stringify(CAMPOS_PORTALES.map(k => (p[k] == null ? null : p[k]))) : ''; }
  let _refrescoPortalesT = null;
  function refrescarPortalesAbiertos() {
    const m = document.getElementById('mlModal');
    if (!mlModalPropId || !m || !m.classList.contains('active')) return;
    const pid = mlModalPropId;
    const firma = firmaPortales(properties.find(x => x.id === pid));
    if (!firma || firma === _portalesFirma) return;
    _portalesFirma = firma;
    repintarPortal('infocasas');
    repintarPortal('casasymas');
    const sb = document.getElementById('secBaja');
    if (sb && _mlData) sb.innerHTML = bloqueBajaHtml(_mlData);
    // Consultas y estado de la última tarea: se piden de nuevo, sin apuro.
    clearTimeout(_refrescoPortalesT);
    _refrescoPortalesT = setTimeout(() => { if (mlModalPropId === pid) cargarEstadoPortales(pid, true); }, 1500);
  }

  /* ---------- Mercado Libre ----------
     Toda la lógica de ML (calidad, faltantes, visitas, tipo de aviso, pagos) queda
     como estaba: solo cambia el envoltorio, que es la misma tarjeta que los
     otros portales. La baja de ML sigue siendo irreversible y solo de la Dirección. */
  function pintarTarjetaML(cfg, d) {
    if (!document.getElementById('secML')) armarModalPortales();
    const sec = document.getElementById('secML');
    if (sec) sec.innerHTML = portalCard(cfg);
    const sb = document.getElementById('secBaja');
    if (sb) sb.innerHTML = bloqueBajaHtml(d);
    pintarPestanas();
  }
  function renderMLStatus(d) {
    ensureMLStyles();
    _mlData = d;
    const puedeML = puedeGestionarPortal(properties.find(pr => pr.id === mlModalPropId) || {});
    const capML = (extra) => ({ canPublish: puedeML, canRepublish: puedeML, canUpdate: true, canDeactivate: isAdminUser(), canViewExternalListing: true, hasMetrics: true, ...(extra || {}) });
    if (!d.publicado) {
      const _esCupo = d.error && /avisos? gratis|gratuita|cupo/i.test(d.error);
      const notas = [];
      if (d.error) {
        if (_esCupo) notas.push({ tono: 'warn', texto: d.error });
        else { console.error('Mercado Libre:', d.error); notas.push({ tono: 'err', html: 'No pudimos publicar la propiedad en Mercado Libre. Podés volver a intentarlo.' + detalleAdmin(d.error) }); }
      }
      pintarTarjetaML({
        key: 'ml', nombre: 'Mercado Libre', color: PORTAL_COLOR.ml,
        estado: d.error && !_esCupo ? { tono: 'err', texto: 'Error al publicar' } : { tono: 'idle', texto: 'No publicada' },
        lead: 'Esta propiedad todavía no está en Mercado Libre.',
        cuerpo: `<div class="ml-section">${mlTypeSelector(d.tiposDisponibles)}</div>`,
        notas, capacidades: capML(),
        acciones: [{ id: 'publicar', texto: d.error && !_esCupo ? 'Reintentar publicación' : 'Publicar en Mercado Libre', icono: d.error && !_esCupo ? 'fa-rotate-right' : 'fa-upload', tipo: 'primary', onclick: 'republicarPropiedad()', cap: 'canPublish' }]
      }, d);
      return
    }
    if (d.error) {
      /* Un problema en Mercado Libre NO debe tapar los otros portales. */
      console.error('Mercado Libre:', d.error);
      pintarTarjetaML({
        key: 'ml', nombre: 'Mercado Libre', color: PORTAL_COLOR.ml,
        estado: { tono: 'err', texto: 'Error' },
        notas: [{ tono: 'err', html: 'No pudimos consultar el aviso en Mercado Libre. Podés volver a intentarlo.' + detalleAdmin(d.error) }],
        capacidades: capML(),
        acciones: [{ id: 'publicar', texto: 'Reintentar', icono: 'fa-rotate-right', tipo: 'primary', onclick: 'republicarPropiedad()', cap: 'canRepublish' }]
      }, d);
      return
    }
    const hp = d.health != null ? Math.round(d.health * 100) : null;
    const _prop = properties.find(pr => pr.id === mlModalPropId) || {};
    const ringColor = hp == null ? '#aeb8c6' : (hp >= 70 ? '#3ddc97' : hp >= 40 ? '#f5b54a' : '#ff7a7a');
    const hero = `<div class="ml-hero">${hp != null ? mlRing(hp, ringColor) : ''}<div class="ml-hero-info"><h4 style="margin-top:0">${mlListingTypeName(d.listingType)}</h4><div class="sub">${hp != null ? 'Calidad del aviso ' + hp + '%' : 'Aviso publicado en Mercado Libre'}</div></div></div>`;
    const _dash = (v) => (v != null ? v : '—');
    const _pregN = (d.preguntas && d.preguntas.total != null) ? d.preguntas.total : null;
    const _pregSR = (d.preguntas && d.preguntas.sinResponder) ? ` · ${d.preguntas.sinResponder} sin responder` : '';
    const _chart = portalGrafico({ titulo: 'Visitas por día', color: '#1e9e6a', serie: d.visitasSerie, singular: 'visita', plural: 'visitas', vacio: 'Todavía sin visitas registradas en este período.' });
    const interaccion = `<div class="ml-section ml-30"><div class="ml-stats"><div class="ml-stat"><i class="fas fa-eye" style="color:#1e9e6a"></i><div><div class="n">${_dash(d.visitas)}</div><div class="t">${d.visitas === 1 ? 'visita' : 'visitas'} · 30 días</div></div></div><div class="ml-stat"><i class="fas fa-circle-question" style="color:#2e86de"></i><div><div class="n">${_dash(_pregN)}</div><div class="t">${_pregN === 1 ? 'pregunta' : 'preguntas'}${_pregSR}</div></div></div><div class="ml-stat"><i class="fab fa-whatsapp" style="color:#25d366"></i><div><div class="n">${_dash(d.contactosWhatsapp)}</div><div class="t">${d.contactosWhatsapp === 1 ? 'contacto' : 'contactos'} WhatsApp · 30 días</div></div></div></div>${_chart}<div class="ml-webline"><span>En tu web:</span><span><i class="fas fa-eye"></i> <b>${_prop.views || 0}</b> visitas</span><span><i class="fab fa-whatsapp" style="color:#25d366"></i> <b>${_prop.contactClicks || 0}</b> contactos</span><span style="color:#a8b0ba">· histórico del sitio</span></div></div>`;
    const pagoHint = d.status === 'payment_required' ? `<div class="ml-section"><div class="ml-note warn"><i class="fas fa-circle-info"></i><div>El aviso está creado pero Mercado Libre exige pagar el tipo <strong>${mlListingTypeName(d.listingType)}</strong> para activarlo (se abona desde tu cuenta de ML, sección Publicaciones). Si no querés pagarlo, dale <strong>Dar de baja</strong> y volvé a publicarlo eligiendo otro tipo. Mientras no lo pagues, no se cobra nada.</div></div></div>` : '';
    // Qué falta para el 100%: lo MÁS confiable es comparar los atributos de la
    // categoría contra los que el aviso tiene cargados (d.faltan, lo calcula el
    // backend y NO depende de la calidad de ML). Si por algo no viene, caemos al
    // detalle de /performance, después a /health, y por último a fotos/descripción.
    // Qué falta: obligatorios SIEMPRE visibles. Al 100% se festeja (nada de listas
    // contradictorias bajo el anillo lleno): los opcionales quedan plegados. El id
    // de ML se muestra chiquito solo al admin, para alinear el formulario sin adivinar.
    let improve = '';
    const _faltan = Array.isArray(d.faltan) ? d.faltan : [];
    const _adm = typeof isAdminUser === 'function' && isAdminUser();
    // Atributos que NO se completan en la ficha sino en otra parte del formulario.
    const _pistas = { HOUSE_NUMBER: 'se completa en Ubicación → Número' };
    const _item = (x, icon, iconStyle) => {
      const extra = _pistas[x.id]
        ? ` <small style="color:#a8b0ba">· ${_pistas[x.id]}</small>`
        : (_adm && x.id ? ` <small style="color:#a8b0ba">· ${mvEsc(x.id)}</small>` : '');
      return `<li><i class="${icon}"${iconStyle ? ` style="${iconStyle}"` : ''}></i><span>${mvEsc(x.nombre)}${extra}</span></li>`;
    };
    const _guia = '<div style="font-size:.8rem;color:#8a7a45;margin-top:8px;line-height:1.4">Completalos en <strong>Editar propiedad → Ficha técnica</strong> y guardá: se actualizan solos en Mercado Libre.</div>';
    const _oro = '<div class="ml-note gold"><i class="fas fa-trophy"></i><div><strong>¡Publicación al 100%!</strong> El aviso tiene la máxima calidad que mide Mercado Libre: mejor posición en los resultados y más visitas.</div></div>';
    const reqs = _faltan.filter(x => x && x.req);
    const opts = _faltan.filter(x => x && !x.req);
    let hImp = '';
    if (reqs.length) {
      hImp += '<div class="ml-improve-title">Datos obligatorios sin completar</div><ul class="ml-improve">' + reqs.map(x => _item(x, 'fas fa-triangle-exclamation', 'color:#e8a33d')).join('') + '</ul>';
    }
    if (hp != null && hp >= 99 && !reqs.length) {
      hImp += _oro;
      if (opts.length) {
        hImp += `<details class="ml-more"><summary><i class="fas fa-chevron-right"></i>Datos opcionales que todavía podés sumar (${opts.length})</summary><ul class="ml-improve">` + opts.slice(0, 20).map(x => _item(x, 'fas fa-arrow-up')).join('') + `</ul>${_guia}</details>`;
      }
      improve = `<div class="ml-section">${hImp}</div>`;
    } else if (reqs.length || opts.length) {
      if (opts.length) {
        const CAP = 14, shown = opts.slice(0, CAP), rest = opts.length - shown.length;
        // Plegado: con la lista abierta el modal ya no entra en la pantalla.
        hImp += `<details class="ml-more"><summary><i class="fas fa-chevron-right"></i>Completá estos datos para subir la calidad (${opts.length})</summary><ul class="ml-improve">`
          + shown.map(x => _item(x, 'fas fa-arrow-up')).join('')
          + (rest > 0 ? `<li style="opacity:.65"><i class="fas fa-ellipsis-h"></i><span>y ${rest} dato${rest === 1 ? '' : 's'} más</span></li>` : '')
          + '</ul></details>';
      }
      improve = `<div class="ml-section">${hImp}${_guia}</div>`;
    } else {
      let _mej = [];
      const _vis = new Set();
      if (d.mejoras && d.mejoras.length) {
        d.mejoras.forEach(m => { const t = ((m && m.titulo) || '').trim(); if (t && !_vis.has(t)) { _vis.add(t); _mej.push(t); } });
      } else if (d.actions && d.actions.length) {
        d.actions.forEach(a => { const t = mlActionText(a); if (t && !_vis.has(t)) { _vis.add(t); _mej.push(t); } });
      }
      const acc = _mej.map(tx => `<li><i class="fas fa-arrow-up"></i><span>${mvEsc(tx)}</span></li>`).join('');
      if (hp != null && hp >= 99) {
        improve = `<div class="ml-section">${_oro}</div>`;
      } else if (acc) {
        improve = `<div class="ml-section"><details class="ml-more"><summary><i class="fas fa-chevron-right"></i>Para llegar al 100%, completá (${_mej.length})</summary><ul class="ml-improve">${acc}</ul>${_guia}</details></div>`;
      } else if (hp != null && hp < 99) {
        improve = `<div class="ml-section"><div class="ml-note warn"><i class="fas fa-circle-info"></i><div>Sumá <strong>más fotos</strong> (al menos 12) y una <strong>descripción</strong> más completa para subir la calidad.</div></div></div>`;
      } else {
        improve = `<div class="ml-section"><div class="ml-note ok"><i class="fas fa-circle-check"></i><div>El aviso está completo, sin mejoras pendientes.</div></div></div>`;
      }
    }
    const selTipo = d.status === 'closed' ? `<div class="ml-section">${mlTypeSelector(d.tiposDisponibles)}</div>` : '';
    const ML_TONO = { active: 'ok', paused: 'warn', closed: 'off', under_review: 'warn', inactive: 'off', payment_required: 'warn' };
    const acciones = [
      d.permalink && { texto: 'Ver aviso', icono: 'fa-external-link-alt', href: d.permalink, cap: 'canViewExternalListing' },
      // Republicar solo donde ML lo permite sin duplicar: reactiva el pausado o
      // crea uno nuevo si está finalizado. Con el aviso activo, la actualización
      // ya es automática al editar (sincronizarEdicionML).
      (d.status === 'paused' || d.status === 'closed') && { id: 'publicar', texto: 'Republicar', icono: 'fa-rotate-right', tipo: 'primary', onclick: 'republicarPropiedad()', cap: 'canRepublish' },
      // Aviso trabado esperando cupo: ML no deja reactivarlo ni cerrarlo. La Dirección puede publicar uno nuevo y dejar ese.
      mlEsperaCupo(d) && isAdminUser() && { id: 'nuevo', texto: 'Publicar uno nuevo', icono: 'fa-plus', tipo: 'ghost', onclick: 'republicarPropiedad(true)', cap: 'canRepublish' },
      // Baja solo de Mercado Libre (Dirección). Es irreversible: portalBaja lo advierte.
      // Pausar (solo Dirección): deja de verse y se deshace con Republicar.
      d.status === 'active' && { id: 'pausar', texto: 'Pausar', icono: 'fa-pause', tipo: 'ghost', onclick: 'pausarAvisoML(true)', cap: 'canDeactivate' },
      d.status && d.status !== 'closed' && !mlEsperaCupo(d) && accionBaja('ml')
    ];
    // Motivo que da Mercado Libre (sub_status). Vacío = la pausa la hizo alguien
    // (CRM o web de ML) y Republicar la levanta. Mismo texto que el backend.
    const ML_SUBSTATUS_TXT = {
      pack_quota_pending: 'Mercado Libre dejó el aviso esperando un lugar del plan y nunca lo activó. Si el plan tiene lugares libres, es una traba de Mercado Libre: pediles en Ayuda que lo destraben, o publicá uno nuevo en su lugar.',
      out_of_stock: 'Tu plan de Mercado Libre no tiene cupo libre. Liberá un lugar o ampliá el plan y después tocá Republicar.',
      expired: 'El aviso venció en Mercado Libre.',
      suspended: 'Mercado Libre lo suspendió (suele ser un pago pendiente o un problema de la cuenta).',
      freezed: 'Mercado Libre lo congeló mientras revisa la cuenta o el aviso.',
      frozen: 'Mercado Libre lo congeló mientras revisa la cuenta o el aviso.',
      forbidden: 'Mercado Libre lo bloqueó por no cumplir sus políticas.',
      banned: 'Mercado Libre lo bloqueó por no cumplir sus políticas.',
      held: 'Mercado Libre lo retuvo para revisarlo.',
      under_review: 'Mercado Libre lo está revisando.',
      waiting_for_patch: 'Mercado Libre pide corregir algo del aviso.',
      warning: 'Advertencia de moderación de Mercado Libre.',
      moderation_penalty: 'Penalización de moderación de Mercado Libre.',
      pending_documentation: 'Mercado Libre pide documentación.',
      picture_download_pending: 'Mercado Libre todavía procesa las fotos.',
      deleted: 'El aviso fue eliminado en Mercado Libre.'
    };
    // Igual que explicarSubStatusML del backend: paused_by_seller solo cuenta si
    // viene solo, y cada motivo se dice una vez.
    const mlPorQue = (subs) => {
      let l = [...new Set((Array.isArray(subs) ? subs : []).filter(Boolean))];
      if (l.length > 1) l = l.filter(x => x !== 'paused_by_seller');
      if (l.length === 1 && l[0] === 'paused_by_seller') return 'Lo pausó alguien desde la cuenta (el CRM o la web de Mercado Libre). Republicar lo vuelve a activar.';
      const t = [...new Set(l.map(x => ML_SUBSTATUS_TXT[x]).filter(Boolean))];
      const raros = l.filter(x => !ML_SUBSTATUS_TXT[x]);
      if (raros.length) t.push(`Mercado Libre informa: ${raros.join(', ')}.`);
      return t.join(' ');
    };
    const ML_EXPLICA = { active: 'Se ve en Mercado Libre.', paused: 'No se ve: el aviso está pausado.', closed: 'Finalizado: ya no se ve en Mercado Libre.',
      under_review: 'Mercado Libre lo está revisando.', inactive: 'Mercado Libre lo marcó como inactivo.', payment_required: 'Falta pagar el tipo de aviso en Mercado Libre.' };
    // Lo que ve el cliente: lo que el aviso muestra hoy, comparado con la ficha.
    const cliente = [];
    const monedaFicha = _prop.currency || 'USD';
    if (d.precio != null) {
      const igual = Math.round(Number(d.precio)) === Math.round(Number(_prop.price)) && (!d.moneda || d.moneda === monedaFicha);
      cliente.push({ k: 'Precio', v: formatPrice(d.precio, d.moneda || monedaFicha) + (_prop.type === 'rent' ? ' por mes' : ''), ok: igual,
        nota: igual ? 'Igual a la ficha' : `En la ficha: ${formatPrice(_prop.price, monedaFicha)}` });
    }
    const fotosFicha = Array.isArray(_prop.images) ? _prop.images.length : 0;
    if (d.fotos != null && fotosFicha) {
      const todas = d.fotos >= Math.min(fotosFicha, 30);   // Mercado Libre acepta hasta 30
      cliente.push({ k: 'Fotos', v: `${d.fotos} de ${fotosFicha}`, ok: todas, nota: todas ? 'Todas' : 'Faltan fotos' });
    }
    const tipoML = d.listingType ? mlListingTypeName(d.listingType) : '';
    if (tipoML) cliente.push({ k: 'Destacado', v: tipoML, ok: null, nota: 'Tipo de aviso' });
    const venceDias = d.vence ? Math.ceil((Date.parse(d.vence) - Date.now()) / 864e5) : null;
    pintarTarjetaML({
      key: 'ml', nombre: 'Mercado Libre', color: PORTAL_COLOR.ml,
      estado: { tono: ML_TONO[d.status] || 'off', texto: mlStatusName(d.status) },
      explica: mvEsc([ML_EXPLICA[d.status] || '', mlPorQue(d.subStatus)].filter(Boolean).join(' ')),
      meta: [
        d.vence && { texto: `Vence el ${pcFecha(d.vence)}` + (venceDias != null && venceDias >= 0 ? `, en ${venceDias} día${venceDias === 1 ? '' : 's'}` : '') },
        _prop.mlItemId && { texto: `Código ${_prop.mlItemId}` }
      ],
      cliente,
      resumen: [hp != null ? `Calidad del aviso ${hp}%` : '',
        d.visitas != null ? `${d.visitas} visita${d.visitas === 1 ? '' : 's'} en 30 días` : ''],
      ultimos: interaccion,
      informe: {
        calidad: hp, tipo: tipoML,
        obligatorios: reqs.map(x => x.nombre).filter(Boolean),
        opcionales: opts.map(x => x.nombre).filter(Boolean),
        metricas: [
          { valor: d.visitas, texto: `${d.visitas === 1 ? 'visita' : 'visitas'} · 30 días` },
          { valor: _pregN, texto: `${_pregN === 1 ? 'pregunta' : 'preguntas'}${_pregSR}` },
          { valor: d.contactosWhatsapp, texto: `${d.contactosWhatsapp === 1 ? 'contacto' : 'contactos'} WhatsApp · 30 días` }
        ]
      },
      cuerpo: `${pagoHint}${cupoHintML(d)}<div class="pc-blk"><h3 class="pc-tit">Calidad del aviso</h3>${hero}${improve}</div>${selTipo}`,
      pieAcciones: mlEsperaCupo(d)
        ? 'Mientras espera cupo, Mercado Libre no deja darlo de baja. No se ve ni se cobra: si no lo querés publicar, alcanza con dejarlo así.'
        : (typeof isAdminUser === 'function' && isAdminUser() && d.status === 'active')
        ? 'Pausar se deshace con Republicar. Dar de baja no: para volver hay que publicar un aviso nuevo y, si es pago, se cobra otra vez.' : '',
      capacidades: capML(), acciones
    }, d);
  }

  // Pausar el aviso de Mercado Libre (Dirección). Se deshace con Republicar.
  async function pausarAvisoML(pausar) {
    const pid = mlModalPropId;
    if (!pid || _portalBusy.ml) return;
    if (pausar && !confirm('¿Pausar el aviso en Mercado Libre? Deja de verse hasta que lo republiques.')) return;
    _portalBusy.ml = 'pausar';
    delete _portalFlash.ml;
    repintarPortal('ml');
    let flash;
    try {
      const d = (await firebase.functions().httpsCallable('pausarML')({ propertyId: pid, pausar: !!pausar })).data || {};
      flash = d.ok ? { tono: 'ok', texto: d.mensaje || 'Listo.' } : { tono: 'err', html: mvEsc(d.mensaje || 'Mercado Libre no lo permitió.') + detalleAdmin(d.detalle) };
    } catch (e) {
      console.error('pausarML:', e);
      flash = { tono: 'err', html: 'No pudimos cambiar el aviso en Mercado Libre. Probá de nuevo.' + detalleAdmin(e && e.message) };
    }
    delete _portalBusy.ml;
    if (mlModalPropId !== pid) return;
    _portalFlash.ml = flash;
    showToast('Mercado Libre', flash.texto || 'No se pudo completar', flash.tono === 'ok' ? 'fa-circle-check' : 'fa-circle-exclamation');
    openMLModal(pid, { conservar: true, portal: 'ml' });
  }

  /* "Sacar de circulación": igual que antes (la Dirección da de baja; el agente
     la pide), pero ahora se muestra aunque Mercado Libre no esté publicada si hay
     avisos vivos en los otros portales, y dice en qué portales va a actuar.

     La baja la EJECUTA el admin; el agente la PIDE. Motivos: en Mercado Libre
     cerrar un aviso es irreversible (no se reabre — hay que crear uno nuevo, y si
     es de pago se vuelve a cobrar), y además no toca el estado de la propiedad en
     el CRM. El pedido del agente le llega al admin a la campanita. */
  // Aviso que nunca se activó por falta de cupo en el plan (ML lo deja en
  // not_yet_active): Mercado Libre no acepta cerrarlo, así que no se ofrece la baja.
  function mlEsperaCupo(d) {
    return !!(d && Array.isArray(d.subStatus) && d.subStatus.includes('pack_quota_pending'));
  }
  // Qué ocupa el cupo del plan de ML (solo llega cuando ML dice pack_quota_pending).
  function cupoHintML(d) {
    const c = d && d.cupo;
    if (!c) return '';
    const li = [];
    const tipos = (c.tipos || []).filter(t => t.libres != null);
    if (tipos.length) li.push('Lugares libres que informa Mercado Libre en esta categoría: ' + tipos.map(t => `${mvEsc(mlListingTypeName(t.id) || t.nombre)}: <strong>${t.libres}</strong>`).join(' · ') + '.');
    else if (c.tipos) li.push('Mercado Libre no ofrece ningún tipo de aviso con lugar libre en esta categoría.');
    if (c.activos != null || c.pausados != null) li.push(`En la cuenta hay <strong>${c.activos ?? '?'}</strong> avisos activos y <strong>${c.pausados ?? '?'}</strong> pausados. Los pausados también pueden ocupar lugar del plan.`);
    if (c.sinCRM) li.push(`<strong>${c.sinCRM}</strong> de esos avisos no están vinculados a ninguna propiedad del CRM (duplicados viejos o cargados a mano). Finalizarlos en Mercado Libre libera lugar` + (isAdminUser() && c.sinCRMIds && c.sinCRMIds.length ? `: ${mvEsc(c.sinCRMIds.join(', '))}${c.sinCRM > c.sinCRMIds.length ? '…' : ''}` : '') + '.');
    li.push('El plan puede repartir el cupo por tipo de aviso (Plata, Oro…): si el de Plata está lleno, este aviso espera aunque el total del plan sea mayor. Si hay lugares libres del tipo del aviso, es una traba de Mercado Libre: reclamá en Ayuda con el código del aviso o usá <strong>Publicar uno nuevo</strong>.');
    return `<div class="ml-section"><div class="ml-note warn"><i class="fas fa-box-open"></i><div><strong>Por qué no hay cupo</strong><ul style="margin:6px 0 0 18px;padding:0">${li.map(x => `<li>${x}</li>`).join('')}</ul></div></div></div>`;
  }
  function portalesVivos(d) {
    const p = properties.find(x => x.id === mlModalPropId) || {};
    const vivos = [];
    if (d && d.publicado && d.status && d.status !== 'closed' && !mlEsperaCupo(d)) vivos.push('ml');
    if (p.icListingId && p.icEstado !== 'eliminado') vivos.push('infocasas');
    if (p.cymId && p.cymEstado !== 'eliminado' && p.cymEstado !== 'error') vivos.push('casasymas');
    return vivos;
  }
  function bloqueBajaHtml(d) {
    const _pB = properties.find(x => x.id === mlModalPropId);
    if (!_pB) return '';
    const vivos = portalesVivos(d);
    if (!vivos.length) return '';
    const _pendiente = !!_pB.despubPendiente;
    const botonesBaja = [];
    let bajaHint = '';
    if (isAdminUser()) {
      botonesBaja.push(`<button class="ml-btn ml-btn-danger" onclick="bajaPropiedad()"><i class="fas fa-circle-stop"></i> Dar de baja de todos</button>`);
      if (_pendiente) bajaHint = `<div class="ml-section"><div class="ml-note warn"><i class="fas fa-hand"></i><div><strong>${mvEsc(_pB.bajaSolicitadaPor || 'Un agente')} pidió dar de baja esta propiedad.</strong>${_pB.bajaSolicitadaMotivo ? ` Motivo: ${mvEsc(_pB.bajaSolicitadaMotivo)}` : ''}<br>Resolvelo desde la campanita: <em>Despublicar</em> la saca de la web y de los portales; <em>Mantener publicada</em> descarta el pedido.</div></div></div>`;
    } else if (_pendiente) {
      botonesBaja.push(`<button class="ml-btn ml-btn-ghost" disabled style="opacity:.65;cursor:default"><i class="fas fa-hourglass-half"></i> Baja solicitada</button>`);
      bajaHint = `<div class="ml-section"><div class="ml-note warn"><i class="fas fa-paper-plane"></i><div>Tu pedido de baja ya está con el administrador. Hasta que lo resuelva, la propiedad sigue publicada. Te va a llegar un aviso con la respuesta.</div></div></div>`;
    } else if (bajaSinAprobacion(_pB.id)) {
      botonesBaja.push(`<button class="ml-btn ml-btn-danger" onclick="pedirBaja()"><i class="fas fa-circle-stop"></i> Dar de baja de todos</button>`);
      bajaHint = `<details class="ml-more"><summary><i class="fas fa-chevron-right"></i>Cómo funciona la baja</summary><div class="ml-note info"><i class="fas fa-circle-info"></i><div>Tus propiedades se despublican al instante, sin esperar aprobación.</div></div></details>`;
    } else {
      botonesBaja.push(`<button class="ml-btn ml-btn-danger" onclick="pedirBaja()"><i class="fas fa-circle-stop"></i> Pedir baja de todos</button>`);
      bajaHint = `<details class="ml-more"><summary><i class="fas fa-chevron-right"></i>Cómo funciona la baja</summary><div class="ml-note info"><i class="fas fa-circle-info"></i><div>La baja la confirma el administrador. Si la operación se cerró con la agencia, no hace falta pedir nada: cerrá la <strong>gestión en Clientes</strong> y la propiedad se da de baja sola.</div></div></details>`;
    }
    const donde = vivos.map(k => PORTAL_NOMBRE[k]).join(', ');
    return `<div class="pm-baja"><div class="pm-baja-txt"><strong>Sacar de circulación:</strong> da de baja el aviso en <strong>${mvEsc(donde)}</strong>.${vivos.includes('ml') ? ' En Mercado Libre es irreversible.' : ''}</div>` +
      `<div class="ml-btns">${botonesBaja.join('')}</div>` + bajaHint + '</div>';
  }
  async function republicarPropiedad(nuevo) {
    if (!mlModalPropId || _portalBusy.ml) return;
    if (nuevo && !confirm('¿Publicar un aviso NUEVO en Mercado Libre para esta propiedad?\n\nEl trabado no se ve, así que no queda duplicado a la vista. Si Mercado Libre lo destraba más adelante, finalizalo desde Mercado Libre para no tener dos.')) return;
    const sel = document.getElementById('mlTipoAviso');
    const listingType = sel ? sel.value : null;
    const id = mlModalPropId;
    _portalBusy.ml = 'publicar';
    delete _portalFlash.ml;
    repintarPortal('ml');
    try {
      await firebase.functions().httpsCallable('republicarML')({ propertyId: id, listingType, nuevo: !!nuevo });
      _portalFlash.ml = { tono: 'ok', texto: 'Listo: el aviso se envió a Mercado Libre.' };
      showToast('Mercado Libre', 'El aviso se envió a Mercado Libre', 'fa-tag');
    } catch (e) {
      console.error('republicarML:', e);
      // failed-precondition trae el motivo ya explicado (p. ej. ML pausó el aviso
      // por cupo o moderación): se le muestra a todos; el detalle de ML, a Dirección.
      const msg = String((e && e.message) || '');
      const motivo = e && e.code && String(e.code).includes('failed-precondition') ? msg.split(' [ML:')[0] : '';
      _portalFlash.ml = { tono: 'err', html: (motivo ? mvEsc(motivo) : 'No pudimos publicar la propiedad en Mercado Libre. Podés volver a intentarlo.') + detalleAdmin(msg) };
      showToast('Mercado Libre', 'No se pudo publicar', 'fa-circle-exclamation');
    }
    delete _portalBusy.ml;
    if (mlModalPropId === id) openMLModal(id, { conservar: true });
  }
  // El agente pide la baja: le llega al admin a la campanita, con el motivo.
  // No toca la propiedad — sigue publicada hasta que el admin decida.
  // Administración y los Agentes Asociados dan de baja sus propias propiedades sin esperar aprobación
  // (el servidor vuelve a verificar rango y dueño en pedirBajaPropiedad).
  function bajaSinAprobacion(id) {
    const p = properties.find(x => x.id === id);
    return !!(userProfile && (userProfile.rank === 'administracion' || userProfile.rank === 'agente_asociado') && currentUser && p && p.ownerId === currentUser.uid);
  }
  async function pedirBaja() {
    if (!mlModalPropId) return;
    const directa = bajaSinAprobacion(mlModalPropId);
    const motivo = prompt(directa
      ? '¿Por qué das de baja esta propiedad?\n\nSe despublica ahora mismo de la web y de los portales.\n\nEj: el propietario la retiró · se cerró por afuera · está duplicada'
      : '¿Por qué hay que dar de baja esta propiedad?\n\nEl pedido le llega al administrador, que decide si la despublica o la mantiene.\n\nEj: el propietario la retiró · se cerró por afuera · está duplicada');
    if (motivo === null) return;
    if (!String(motivo).trim()) { showToast('Falta el motivo', 'Sin motivo el administrador no puede decidir', 'fa-comment-dots'); return; }
    const id = mlModalPropId, body = document.getElementById('mlModalBody');
    ensureMLStyles();
    body.innerHTML = `<div class="ml-ui"><div class="ml-loading"><div class="sp"></div><p>${directa ? 'Despublicando...' : 'Enviando el pedido...'}</p></div></div>`;
    try {
      const r = await firebase.functions().httpsCallable('pedirBajaPropiedad')({ propertyId: id, motivo: String(motivo).trim() });
      if (r && r.data && r.data.despublicada) {
        const pd = properties.find(x => x.id === id);
        if (pd) pd.status = 'archived';
        showToast('Propiedad despublicada', 'Salió del sitio; los portales se sincronizan solos', 'fa-check');
        openMLModal(id);
        return;
      }
      // Se marca al toque en local: el snapshot llega unos instantes después y sin
      // esto el botón volvería a decir "Pedir baja" invitando a mandarlo dos veces.
      const p = properties.find(x => x.id === id);
      if (p) { p.despubPendiente = true; p.bajaSolicitadaMotivo = String(motivo).trim(); }
      showToast('Pedido enviado', 'El administrador va a resolverlo y te avisa', 'fa-paper-plane');
      openMLModal(id)
    } catch (e) {
      console.error('pedirBajaPropiedad:', e);
      body.innerHTML = `<div class="ml-ui"><div class="ml-err">No pudimos enviar el pedido de baja. Podés volver a intentarlo.${detalleAdmin(e && e.message)}</div><div class="ml-btns"><button class="ml-btn ml-btn-ghost" onclick="openMLModal('${escJ(id)}')"><i class="fas fa-arrow-left"></i> Volver</button></div></div>`
    }
  }
  /* La baja de cada portal, en un solo lugar: la usan el botón "Dar de baja" de
     cada pestaña y "Dar de baja de todos los portales". La de ML es la MISMA
     llamada de siempre (bajaML), con sus mismas validaciones. */
  const BAJA_POR_PORTAL = {
    ml: (id) => firebase.functions().httpsCallable('bajaML')({ propertyId: id }).then(() => ({ ok: true })),
    infocasas: (id) => firebase.functions().httpsCallable('estadoEnInfocasas')({ propertyId: id, status: 'DELETED' }).then(r => ({ ok: !!(r.data && r.data.ok), detalle: r.data })),
    casasymas: (id) => firebase.functions().httpsCallable('bajaEnCasasYMas')({ propertyId: id }).then(r => ({ ok: !!(r.data && r.data.ok), detalle: r.data }))
  };
  // Baja de UN portal (solo Dirección): los otros quedan como están.
  async function portalBaja(portal) {
    const id = mlModalPropId;
    if (!id || !BAJA_POR_PORTAL[portal] || _portalBusy[portal]) return;
    if (!isAdminUser()) { showToast('Solo administradores', 'La baja de un aviso la hace la Dirección', 'fa-lock'); return; }
    const nombre = PORTAL_NOMBRE[portal];
    const extra = portal === 'ml'
      ? '\n\nOJO: en Mercado Libre es IRREVERSIBLE. El aviso no se reabre: republicar crea uno NUEVO y, si es de pago, se vuelve a cobrar.'
      : portal === 'infocasas' ? '\n\nSi después la volvés a publicar, InfoCasas crea un aviso nuevo.' : '';
    if (!confirm(`¿Dar de baja el aviso en ${nombre}? Los otros portales quedan como están.${extra}\n\nEsto NO cambia el estado de la propiedad en el CRM.`)) return;
    _portalBusy[portal] = 'baja';
    delete _portalFlash[portal];
    repintarPortal(portal);
    let r;
    try { r = await BAJA_POR_PORTAL[portal](id); } catch (e) { r = { ok: false, detalle: e && e.message }; }
    delete _portalBusy[portal];
    if (r.ok) {
      _portalFlash[portal] = { tono: 'ok', texto: `Dada de baja en ${nombre}.` };
      showToast(nombre, 'El aviso se dio de baja', 'fa-circle-check');
    } else {
      console.error(`baja ${portal}:`, r.detalle);
      _portalFlash[portal] = { tono: 'err', html: `No pudimos dar de baja el aviso en ${nombre}. Podés volver a intentarlo.` + detalleAdmin(r.detalle) };
      showToast(nombre, 'No se pudo dar de baja', 'fa-circle-exclamation');
    }
    _portalesPid = null;   // se fuerza a releer el estado de los portales
    await releerPropiedad(id);
    if (mlModalPropId === id) openMLModal(id, { conservar: true });
  }
  async function bajaPropiedad() {
    if (!mlModalPropId) return;
    if (!isAdminUser()) { showToast('Solo administradores', 'Para sacar la propiedad de circulación, cerrá su gestión en Clientes', 'fa-lock'); return; }
    const vivos = portalesVivos(_mlData);
    if (!vivos.length) { showToast('Nada para dar de baja', 'No hay avisos publicados en ningún portal', 'fa-circle-info'); return; }
    const _donde = vivos.map(k => PORTAL_NOMBRE[k]);
    const avisoML = vivos.includes('ml') ? '\n\nOJO: en Mercado Libre es IRREVERSIBLE. El aviso no se reabre: republicar crea uno NUEVO y, si es de pago, se vuelve a cobrar.' : '';
    if (!confirm(`¿Dar de baja este aviso en ${_donde.join(', ')}?${avisoML}\n\nEsto NO cambia el estado de la propiedad en el CRM: si la operación se cerró, cerrá la gestión en Clientes y los avisos se bajan solos.`)) return;
    const id = mlModalPropId;
    for (const k in _portalFlash) delete _portalFlash[k];
    // Cada pestaña muestra que está trabajando; las acciones quedan bloqueadas.
    vivos.forEach(k => { _portalBusy[k] = 'baja'; });
    ['ml', 'infocasas', 'casasymas'].forEach(repintarPortal);
    document.querySelectorAll('#secBaja button').forEach(b => { b.disabled = true; });

    // Cada portal por separado y en paralelo: que falle uno no frena a los otros,
    // y cada pestaña dice cómo le fue.
    const resultados = await Promise.all(vivos.map(k => BAJA_POR_PORTAL[k](id).catch(e => ({ ok: false, detalle: e && e.message }))));
    const fallos = [];
    vivos.forEach((k, i) => {
      delete _portalBusy[k];
      const r = resultados[i];
      if (r.ok) _portalFlash[k] = { tono: 'ok', texto: `Dada de baja en ${PORTAL_NOMBRE[k]}.` };
      else {
        console.error(`baja ${k}:`, r.detalle);
        fallos.push(PORTAL_NOMBRE[k]);
        _portalFlash[k] = { tono: 'err', html: `No pudimos dar de baja el aviso en ${PORTAL_NOMBRE[k]}. Podés volver a intentarlo.` + detalleAdmin(r.detalle) };
      }
    });
    if (fallos.length) showToast('Baja parcial', `No se pudo en ${fallos.join(', ')}. El detalle está en cada pestaña.`, 'fa-triangle-exclamation');
    else showToast('Dada de baja', 'El aviso se sacó de ' + _donde.join(', '), 'fa-circle-check');
    _portalesPid = null;   // se fuerza a releer el estado de los portales
    await releerPropiedad(id);
    if (mlModalPropId === id) openMLModal(id, { conservar: true });
  }

  // ===== Cuentas de portales: credenciales compartidas de la inmobiliaria =====
  let portalAccounts = [];
  async function openPortalAccounts() {
    document.getElementById('userDropdown')?.classList.remove('active');
    if (!currentUser) { openModal('loginModal'); return }
    openModal('portalAccountsModal');
    document.getElementById('btnAddPortal').classList.toggle('hidden', !isAdminUser());
    const list = document.getElementById('portalAccountsList');
    list.innerHTML = '<div style="text-align:center;padding:20px;color:var(--gray-500,#888)"><i class="fas fa-spinner fa-spin"></i></div>';
    try {
      const q = await db.collection('portalAccounts').get();
      portalAccounts = q.docs.map(d => ({ id: d.id, ...d.data() }));
      renderPortalAccounts()
    } catch (e) {
      list.innerHTML = '<p style="color:#c0392b">No se pudieron cargar las cuentas.</p>'
    }
  }
  function renderPortalAccounts() {
    const list = document.getElementById('portalAccountsList'), admin = isAdminUser();
    const escA = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    const escH = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    if (!portalAccounts.length) {
      list.innerHTML = `<p style="color:var(--gray-500,#888);text-align:center;padding:16px">Todavía no hay cuentas cargadas.${admin ? ' Agregá la primera con el botón de abajo.' : ''}</p>`;
      return;
    }
    // Ícono por defecto según categoría (SVG mask para el encabezado de cada grupo)
    const CATS = [
      { key: 'portal', label: 'Portales inmobiliarios', ic: 'M3 9l9-7 9 7v11a1 1 0 01-1 1h-5v-7H9v7H4a1 1 0 01-1-1z' },
      { key: 'herramienta', label: 'Herramientas', ic: 'M14 6l-1-1a3 3 0 00-4 4l1 1-6 6v3h3l6-6 1 1a3 3 0 004-4z' },
      { key: 'otro', label: 'Otros', ic: 'M4 6h16M4 12h16M4 18h16' }
    ];
    const iconFor = a => {
      const c = a.category || 'portal';
      if (c === 'herramienta') return 'fa-toolbox';
      if (c === 'otro') return 'fa-circle-nodes';
      return 'fa-building';
    };
    const card = a => `<div class="mv-pa-card">
      <div class="mv-pa-top"><div class="mv-pa-ic"><i class="fas ${iconFor(a)}"></i></div>
        <div class="mv-pa-name"><strong>${escH(a.name) || 'Cuenta'}</strong><span>${escH(a.subtitle || (a.category === 'herramienta' ? 'Herramienta' : a.category === 'otro' ? 'Cuenta' : 'Portal inmobiliario'))}</span></div>
        ${a.url ? `<a href="${escA(a.url)}" target="_blank" rel="noopener" class="mv-pa-open"><i class="fas fa-external-link-alt"></i> Abrir</a>` : ''}</div>
      <div class="mv-pa-row"><label>Usuario</label><code id="user-${a.id}" data-val="${escA(a.user)}">${escH(a.user) || '—'}</code><button class="mv-pa-mini" onclick="copyText(document.getElementById('user-${a.id}').dataset.val,event)" title="Copiar"><i class="fas fa-copy"></i></button></div>
      <div class="mv-pa-row"><label>Contraseña</label><code id="pass-${a.id}" data-val="${escA(a.password)}">••••••••••</code><button class="mv-pa-mini" onclick="togglePortalPass('${escJ(a.id)}')" title="Mostrar/ocultar"><i class="fas fa-eye"></i></button><button class="mv-pa-mini" onclick="copyText(document.getElementById('pass-${a.id}').dataset.val,event)" title="Copiar"><i class="fas fa-copy"></i></button></div>
      ${a.notes ? `<p style="font-size:.82rem;color:var(--gray-600,#666);margin-top:8px">${escH(a.notes)}</p>` : ''}
      ${admin ? `<div class="mv-pa-actions"><button class="ed" onclick="openEditPortal('${escJ(a.id)}')"><i class="fas fa-edit"></i> Editar</button><button class="de" onclick="deletePortalAccount('${escJ(a.id)}')"><i class="fas fa-trash"></i> Eliminar</button></div>` : ''}
    </div>`;
    let html = '';
    CATS.forEach(cat => {
      const items = portalAccounts.filter(a => (a.category || 'portal') === cat.key);
      if (!items.length) return;
      html += `<div class="mv-pa-cat" style="--mv-cat-ic:url(&quot;data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='white' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='${cat.ic}'/%3E%3C/svg%3E&quot;)">${cat.label}</div>`;
      html += items.map(card).join('');
    });
    list.innerHTML = html;
  }
  function togglePortalPass(id) {
    const el = document.getElementById('pass-' + id);
    if (!el) return;
    const masked = '•'.repeat(10); el.textContent = (el.textContent === masked) ? (el.dataset.val || '') : masked
  }
  function copyText(t, ev) {
    if (navigator.clipboard) navigator.clipboard.writeText(t).then(() => {
      if (ev && ev.currentTarget) { const i = ev.currentTarget.querySelector('i'); if (i) { const o = i.className; i.className = 'fas fa-check'; setTimeout(() => { i.className = o }, 1200) } }
    }).catch(() => {})
  }
  function openEditPortal(id) {
    if (!isAdminUser()) return;
    const a = id ? portalAccounts.find(x => x.id === id) : null;
    document.getElementById('portalEditId').value = id || '';
    document.getElementById('editPortalTitle').textContent = a ? 'Editar cuenta' : 'Nueva cuenta';
    document.getElementById('portalCategory').value = a ? (a.category || 'portal') : 'portal';
    document.getElementById('portalName').value = a ? (a.name || '') : '';
    document.getElementById('portalUrl').value = a ? (a.url || '') : '';
    document.getElementById('portalUser').value = a ? (a.user || '') : '';
    document.getElementById('portalPass').value = a ? (a.password || '') : '';
    document.getElementById('portalNotes').value = a ? (a.notes || '') : '';
    openModal('editPortalModal')
  }
  async function savePortalAccount() {
    if (!isAdminUser()) return;
    const id = document.getElementById('portalEditId').value;
    const data = {
      category: document.getElementById('portalCategory').value,
      name: document.getElementById('portalName').value.trim(),
      url: document.getElementById('portalUrl').value.trim(),
      user: document.getElementById('portalUser').value.trim(),
      password: document.getElementById('portalPass').value,
      notes: document.getElementById('portalNotes').value.trim(),
      updatedAt: new Date().toISOString()
    };
    if (!data.name) { alert('Poné un nombre para el portal.'); return }
    try {
      if (id) await db.collection('portalAccounts').doc(id).update(data);
      else await db.collection('portalAccounts').add(data);
      closeModal('editPortalModal');
      const q = await db.collection('portalAccounts').get();
      portalAccounts = q.docs.map(d => ({ id: d.id, ...d.data() }));
      if (!document.getElementById('portalAccountsPage')?.classList.contains('hidden')) renderPortalAccountsPage();
      else openPortalAccounts();
    } catch (e) {
      alert('No se pudo guardar: ' + (e.message || e))
    }
  }
  async function deletePortalAccount(id) {
    if (!isAdminUser()) return;
    if (!confirm('¿Eliminar esta cuenta de portal?')) return;
    try {
      await db.collection('portalAccounts').doc(id).delete();
      portalAccounts = portalAccounts.filter(x => x.id !== id);
      if (!document.getElementById('portalAccountsPage')?.classList.contains('hidden')) renderPortalAccountsPage();
      else openPortalAccounts();
    } catch (e) {
      alert('No se pudo eliminar: ' + (e.message || e))
    }
  }

  // ---- Bloqueo del scroll de fondo mientras hay algo abierto encima ----
  // En iPhone, con un modal abierto el dedo movía la página de atrás: en iOS
  // overflow:hidden no alcanza. El método robusto es FIJAR el body
  // (position:fixed) guardando dónde estaba el scroll, y devolverlo al cerrar.
  // El estado se deriva del DOM (¿queda algún .active?) para que el bloqueo
  // jamás quede colgado aunque un modal se cierre por otro camino.
  // Bloqueo del fondo UNIFICADO con el de las pestañas (overflow, no body fijo).
  // Antes el modal usaba position:fixed y, en iOS, eso desancla los elementos
  // fixed hijos: al abrir una consulta desde la campanita la barra saltaba y
  // toda la vista se corría hacia arriba. Con overflow el fondo queda quieto
  // y la posición de scroll se conserva sola, sin saltos.
  function sincronizarBloqueoFondo() {
    const abierto =
      document.querySelector('.modal.active, .lightbox.active') !== null ||
      document.getElementById('notificationDropdown')?.classList.contains('active') ||
      document.getElementById('agentSearch')?.classList.contains('active');
    if (abierto) { _notifLock(); } else { _notifUnlock(); }
  }

  function openModal(i) {
    document.getElementById(i).classList.add('active');
    sincronizarBloqueoFondo();
    if (i === 'loginModal') loadRememberedUser()
  }

  function closeModal(i) {
    const m = document.getElementById(i);
    m.classList.remove('active');
    ocultarPassDe(m);
    sincronizarBloqueoFondo()
  }

  function switchModal(f, t) {
    closeModal(f);
    setTimeout(() => openModal(t), 200)
  }

  function openPropertyModal(pi = null) {
    resetPropertyForm();
    if (pi) {
      const p = properties.find(pr => pr.id === pi);
      if (p) loadPropertyForEdit(p)
    } else {
      if (userProfile && userProfile.whatsapp) document.getElementById('propWhatsapp').value = userProfile.whatsapp
    }
    openModal('propertyModal')
  }

  function loadPropertyForEdit(p) {
    document.getElementById('propertyModalTitle').textContent = 'Editar Propiedad';
    document.getElementById('propertyBtn').innerHTML = '<i class="fas fa-save"></i> Guardar Cambios';
    document.getElementById('editingPropertyId').value = p.id;
    document.getElementById('previousPrice').value = p.price || '';
    document.getElementById('propTitle').value = p.title || '';
    document.getElementById('propDepartamento').value = p.departamento || '';
    updateCiudades();
    setTimeout(() => {
      document.getElementById('propCiudad').value = p.ciudad || ''
    }, 100);
    document.getElementById('propDireccion').value = p.direccion || '';
    document.getElementById('propPrice').value = p.price || '';
    document.getElementById('propCurrency').value = p.currency || 'USD';
    document.getElementById('propType').value = p.type || 'sale';
    togglePropertyType();
    document.getElementById('propPropertyType').value = p.propertyType || 'common';
    document.getElementById('propBedrooms').value = p.bedrooms || '';
    document.getElementById('propBathrooms').value = p.bathrooms || '';
    document.getElementById('propTotalArea').value = p.totalArea || '';
    document.getElementById('propBuiltArea').value = p.builtArea || '';
    document.getElementById('propExpenses').value = p.commonExpenses || '';
    document.getElementById('propGarage').value = p.garage || 'no';
    document.getElementById('propDescription').value = p.description || '';
    document.getElementById('propWhatsapp').value = p.ownerWhatsapp || '';
    selectStatus(p.status || 'available');
    if (p.images && p.images.length > 0) {
      selectedImages = p.images.map(url => ({
        preview: url,
        url: url,
        existing: true
      }));
      renderImagePreviews()
    }
  }

  // ===================================================================
  // CONTRATOS DE ALQUILER (panel en el detalle de la propiedad)
  // Modelo: property.contratos[] es el historial completo; el vigente es el que
  // tiene vigente:true. Cada contrato guarda fechaInicio, fechaFin, el inquilino
  // (nombre/clientId) y los hitos de aviso ya notificados. Renovar NO reemplaza:
  // cierra el vigente y agrega uno nuevo, así queda el historial de renovaciones.
  // Solo el dueño de la propiedad (o admin) ve y edita este panel.
  // ===================================================================
  function fmtFecha(iso){ if(!iso) return '—'; const d=new Date(iso+'T00:00:00'); return isNaN(d)?iso:d.toLocaleDateString('es-UY',{day:'2-digit',month:'2-digit',year:'numeric'}); }
  function diasHastaFin(iso){ if(!iso) return null; const f=new Date(iso+'T00:00:00'); const h=new Date(); h.setHours(0,0,0,0); return Math.round((f-h)/86400000); }
  function contratoVigente(p){ return (p.contratos||[]).find(c=>c&&c.vigente) || null; }

  function renderDetailContrato(p){
    const box = document.getElementById('detailContrato');
    if (!box){ return; }
    // Solo para el dueño/admin y solo si es un alquiler (o ya tiene contratos).
    const puede = canEditProperty(p);
    const esAlquiler = p.type === 'rent' || (p.contratos && p.contratos.length);
    if (!puede || !esAlquiler){ box.innerHTML = ''; return; }

    const cv = contratoVigente(p);
    // Caso 1: alquilada SIN contrato vigente → falta cargarlo. Esto cubre los tres
    // caminos de cierre (perfil, mapa de cierres, cierre de gestión): la fuente de
    // verdad es el estado de la propiedad, no un flag que solo pone un camino.
    if (!cv && (p.status === 'rented' || p.contratoPendiente)){
      box.innerHTML = `<div class="ctr-panel ctr-pending"><div class="ctr-head"><i class="fas fa-file-signature"></i> Falta cargar el contrato</div><p class="ctr-p">Esta propiedad está marcada como alquilada. Cargá la fecha de fin del contrato y el inquilino para activar los avisos de vencimiento a 90, 60 y 30 días.</p><button class="ctr-btn primary" onclick="abrirModalContrato('${escJ(p.id)}',false)"><i class="fas fa-plus"></i> Cargar contrato</button></div>`;
      return;
    }

    // Caso 2: alquilada con contrato vigente.
    if (cv){
      const d = diasHastaFin(cv.fechaFin);
      let alerta = '';
      if (d != null){
        if (d < 0) alerta = `<span class="ctr-chip venc">Venció hace ${-d} día${d===-1?'':'s'}</span>`;
        else if (d <= 30) alerta = `<span class="ctr-chip r30">Vence en ${d} días</span>`;
        else if (d <= 90) alerta = `<span class="ctr-chip r90">Vence en ${d} días</span>`;
        else alerta = `<span class="ctr-chip ok">Vence en ${d} días</span>`;
      }
      const inq = cv.inquilinoNombre ? `<div class="ctr-row"><i class="fas fa-user"></i> Inquilino: <b>${mvEsc(cv.inquilinoNombre)}</b>${cv.inquilinoClientId?` <a href="clientes.html" class="ctr-link">ver ficha</a>`:''}</div>` : '';
      const nRenov = (p.contratos||[]).length;
      const histBtn = nRenov > 1 ? `<button class="ctr-btn ghost" onclick="verHistorialContratos('${escJ(p.id)}')"><i class="fas fa-clock-rotate-left"></i> Historial (${nRenov})</button>` : '';
      box.innerHTML = `<div class="ctr-panel"><div class="ctr-head"><i class="fas fa-key"></i> Contrato de alquiler ${alerta}</div>
        <div class="ctr-row"><i class="fas fa-calendar"></i> Del <b>${fmtFecha(cv.fechaInicio)}</b> al <b>${fmtFecha(cv.fechaFin)}</b></div>
        ${inq}
        <div class="ctr-actions">
          <button class="ctr-btn" onclick="abrirModalContrato('${escJ(p.id)}',true)"><i class="fas fa-pen"></i> Editar</button>
          <button class="ctr-btn primary" onclick="abrirModalRenovar('${escJ(p.id)}')"><i class="fas fa-rotate"></i> Renovar</button>
          <button class="ctr-btn ghost" onclick="finalizarContrato('${escJ(p.id)}')"><i class="fas fa-flag-checkered"></i> Terminó / volver al mercado</button>
          ${histBtn}
        </div></div>`;
      return;
    }

    // Caso 3: alquiler disponible (no rented) que YA tuvo contratos → mostrar el
    // historial. Si nunca tuvo contrato y está disponible, no se muestra nada
    // (todavía no se alquiló): el panel aparecerá recién al marcarla alquilada.
    if ((p.contratos||[]).length){
      const n = p.contratos.length;
      box.innerHTML = `<div class="ctr-panel"><div class="ctr-head"><i class="fas fa-key"></i> Alquiler · disponible</div><p class="ctr-p">No hay un contrato vigente. Esta propiedad tuvo ${n} contrato${n===1?'':'s'} antes.</p><button class="ctr-btn ghost" onclick="verHistorialContratos('${escJ(p.id)}')"><i class="fas fa-clock-rotate-left"></i> Ver historial (${n})</button></div>`;
      return;
    }
    box.innerHTML = '';
  }

  // ---- Modal para cargar / editar el contrato vigente ----
  function abrirModalContrato(pid, editando){
    const p = properties.find(x=>x.id===pid); if(!p) return;
    const cv = editando ? contratoVigente(p) : null;
    const hoy = new Date().toISOString().slice(0,10);
    const finDefault = cv ? cv.fechaFin : '';
    const iniDefault = cv ? cv.fechaInicio : hoy;
    const ov = document.createElement('div');
    ov.className = 'ctr-overlay'; ov.id = 'ctrOverlay';
    ov.onclick = e => { if(e.target===ov) ov.remove(); };
    const inpCss = 'width:100%;padding:10px 12px;border:1px solid var(--gray-200,#e5e7eb);border-radius:10px;font-family:inherit;font-size:.9rem;margin-bottom:12px;box-sizing:border-box';
    const lblCss = 'display:block;font-size:.78rem;font-weight:600;color:var(--gray-600,#555);margin:0 0 4px';
    ov.innerHTML = `<div class="ctr-modal">
      <h3><i class="fas fa-file-signature" style="color:var(--accent,#C9A227)"></i> ${editando?'Editar contrato':'Cargar contrato'}</h3>
      <label style="${lblCss}">Inicio del contrato</label>
      <input type="date" id="ctrInicio" value="${iniDefault}" style="${inpCss}">
      <label style="${lblCss}">Fin del contrato</label>
      <input type="date" id="ctrFin" value="${finDefault}" style="${inpCss}">
      <div class="ctr-quick"><button type="button" onclick="ctrCalcFin(1)">1 año</button><button type="button" onclick="ctrCalcFin(2)">2 años</button></div>
      <label style="${lblCss}">Inquilino (nombre)</label>
      <input type="text" id="ctrInquilino" value="${mvEsc((cv&&cv.inquilinoNombre)||'')}" placeholder="Nombre del inquilino" style="${inpCss}">
      <label style="${lblCss} display:flex;align-items:center;gap:7px;cursor:pointer"><input type="checkbox" id="ctrGuardarCliente" ${cv&&cv.inquilinoClientId?'':'checked'} style="width:auto;margin:0"> Guardarlo como contacto en el CRM</label>
      <div class="ctr-modal-actions">
        <button class="ctr-btn" onclick="document.getElementById('ctrOverlay').remove()">Cancelar</button>
        <button class="ctr-btn primary" onclick="guardarContrato('${escJ(pid)}',${!!editando})">Guardar</button>
      </div></div>`;
    document.body.appendChild(ov);
  }
  function ctrCalcFin(anios){
    const ini = document.getElementById('ctrInicio').value || new Date().toISOString().slice(0,10);
    const d = new Date(ini+'T00:00:00'); d.setFullYear(d.getFullYear()+anios);
    document.getElementById('ctrFin').value = d.toISOString().slice(0,10);
  }
  async function guardarContrato(pid, editando){
    const p = properties.find(x=>x.id===pid); if(!p) return;
    const ini = document.getElementById('ctrInicio').value;
    const fin = document.getElementById('ctrFin').value;
    const inq = (document.getElementById('ctrInquilino').value||'').trim();
    const guardarCli = document.getElementById('ctrGuardarCliente').checked;
    if (!fin){ showToast('Falta la fecha de fin', 'Es la que dispara los avisos de vencimiento', 'fa-exclamation-triangle'); return; }
    if (ini && fin < ini){ showToast('Fechas invertidas', 'El fin no puede ser antes del inicio', 'fa-exclamation-triangle'); return; }
    try {
      let inquilinoClientId = editando ? (contratoVigente(p)||{}).inquilinoClientId || null : null;
      // Vincular / crear el inquilino como contacto si se pidió y hay nombre.
      if (guardarCli && inq && !inquilinoClientId){
        const nuevo = { name: inq, phone: '', status: 'nuevo', source: 'inquilino',
          notes: `Inquilino de: ${p.title||'una propiedad'}`, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        if (currentUser){ nuevo.createdBy = p.ownerId||currentUser.uid; nuevo.agentId = p.ownerId||currentUser.uid; nuevo.ownerId = p.ownerId||currentUser.uid; }
        const ref = await db.collection('clients').add(nuevo);
        inquilinoClientId = ref.id;
      }
      const nuevoContrato = { fechaInicio: ini||new Date().toISOString().slice(0,10), fechaFin: fin,
        inquilinoNombre: inq, inquilinoClientId, vigente: true, hitosAvisados: [], creadoEn: new Date().toISOString() };
      let contratos = (p.contratos||[]).slice();
      if (editando){
        const i = contratos.findIndex(c=>c&&c.vigente);
        if (i>=0) contratos[i] = Object.assign({}, contratos[i], { fechaInicio: nuevoContrato.fechaInicio, fechaFin: fin, inquilinoNombre: inq, inquilinoClientId, hitosAvisados: [] });
        else contratos.push(nuevoContrato);
      } else {
        contratos.forEach(c=>{ if(c) c.vigente=false; });
        contratos.push(nuevoContrato);
      }
      await db.collection('properties').doc(pid).update({
        contratos, status: 'rented',
        contratoPendiente: firebase.firestore.FieldValue.delete(),
        contratoPendienteGestion: firebase.firestore.FieldValue.delete(),
        updatedAt: new Date().toISOString()
      });
      p.contratos = contratos; delete p.contratoPendiente;
      document.getElementById('ctrOverlay')?.remove();
      renderDetailContrato(p);
      showToast('Contrato guardado', 'Los avisos de vencimiento quedan activos', 'fa-check');
    } catch(e){ console.error('contrato:', e); showToast('No se pudo guardar', (e&&e.message)||'', 'fa-exclamation-triangle'); }
  }

  // ---- Renovar: cierra el vigente y abre uno nuevo (conserva historial) ----
  function abrirModalRenovar(pid){
    const p = properties.find(x=>x.id===pid); if(!p) return;
    const cv = contratoVigente(p);
    const iniNuevo = cv && cv.fechaFin ? cv.fechaFin : new Date().toISOString().slice(0,10);
    const ov = document.createElement('div');
    ov.className = 'ctr-overlay'; ov.id = 'ctrOverlay';
    ov.onclick = e => { if(e.target===ov) ov.remove(); };
    const inpCss = 'width:100%;padding:10px 12px;border:1px solid var(--gray-200,#e5e7eb);border-radius:10px;font-family:inherit;font-size:.9rem;margin-bottom:12px;box-sizing:border-box';
    const lblCss = 'display:block;font-size:.78rem;font-weight:600;color:var(--gray-600,#555);margin:0 0 4px';
    ov.innerHTML = `<div class="ctr-modal">
      <h3><i class="fas fa-rotate" style="color:var(--accent,#C9A227)"></i> Renovar contrato</h3>
      <p class="ctr-p" style="margin-top:0">El contrato actual queda en el historial y se crea un período nuevo.</p>
      <label style="${lblCss}">Inicio del nuevo período</label>
      <input type="date" id="ctrInicio" value="${iniNuevo}" style="${inpCss}">
      <label style="${lblCss}">Fin del nuevo período</label>
      <input type="date" id="ctrFin" value="" style="${inpCss}">
      <div class="ctr-quick"><button type="button" onclick="ctrCalcFin(1)">1 año</button><button type="button" onclick="ctrCalcFin(2)">2 años</button></div>
      <label style="${lblCss}">Inquilino</label>
      <input type="text" id="ctrInquilino" value="${mvEsc((cv&&cv.inquilinoNombre)||'')}" placeholder="Mismo inquilino u otro" style="${inpCss}">
      <div class="ctr-modal-actions">
        <button class="ctr-btn" onclick="document.getElementById('ctrOverlay').remove()">Cancelar</button>
        <button class="ctr-btn primary" onclick="confirmarRenovacion('${escJ(pid)}')">Renovar</button>
      </div></div>`;
    document.body.appendChild(ov);
  }
  async function confirmarRenovacion(pid){
    const p = properties.find(x=>x.id===pid); if(!p) return;
    const ini = document.getElementById('ctrInicio').value;
    const fin = document.getElementById('ctrFin').value;
    const inq = (document.getElementById('ctrInquilino').value||'').trim();
    if (!fin){ showToast('Falta la fecha de fin', '', 'fa-exclamation-triangle'); return; }
    if (ini && fin < ini){ showToast('Fechas invertidas', '', 'fa-exclamation-triangle'); return; }
    try {
      const cv = contratoVigente(p);
      let contratos = (p.contratos||[]).slice();
      // Cerrar el vigente (queda en historial con marca de renovado).
      contratos.forEach(c=>{ if(c&&c.vigente){ c.vigente=false; c.renovadoEn=new Date().toISOString(); } });
      contratos.push({ fechaInicio: ini||new Date().toISOString().slice(0,10), fechaFin: fin,
        inquilinoNombre: inq, inquilinoClientId: (cv&&cv.inquilinoClientId)||null,
        vigente: true, hitosAvisados: [], creadoEn: new Date().toISOString(), esRenovacion: true });
      await db.collection('properties').doc(pid).update({ contratos, status:'rented', updatedAt:new Date().toISOString() });
      p.contratos = contratos;
      document.getElementById('ctrOverlay')?.remove();
      renderDetailContrato(p);
      showToast('Contrato renovado', 'Se creó un nuevo período y se guardó el anterior', 'fa-check');
    } catch(e){ console.error('renovar:', e); showToast('No se pudo renovar', '', 'fa-exclamation-triangle'); }
  }

  // ---- Finalizar: el inquilino se fue, la propiedad vuelve al mercado ----
  async function finalizarContrato(pid){
    const p = properties.find(x=>x.id===pid); if(!p) return;
    if (!confirm('¿El contrato terminó y la propiedad vuelve a estar disponible? El inquilino quedará como antiguo inquilino en el historial.')) return;
    try {
      let contratos = (p.contratos||[]).slice();
      contratos.forEach(c=>{ if(c&&c.vigente){ c.vigente=false; c.finalizadoEn=new Date().toISOString(); } });
      await db.collection('properties').doc(pid).update({
        contratos, status:'available',
        finalizadaPorGestion: firebase.firestore.FieldValue.delete(),
        updatedAt:new Date().toISOString()
      });
      p.contratos = contratos; p.status='available';
      renderDetailContrato(p);
      showToast('Propiedad disponible', 'Vuelve al mercado y al feed en la próxima sincronización', 'fa-check');
    } catch(e){ console.error('finalizar:', e); showToast('No se pudo actualizar', '', 'fa-exclamation-triangle'); }
  }

  // ---- Historial de contratos (períodos anteriores) ----
  function verHistorialContratos(pid){
    const p = properties.find(x=>x.id===pid); if(!p) return;
    const lista = (p.contratos||[]).slice().reverse();
    const ov = document.createElement('div');
    ov.className = 'ctr-overlay'; ov.id = 'ctrOverlay';
    ov.onclick = e => { if(e.target===ov) ov.remove(); };
    const filas = lista.map((c,i)=>{
      const estado = c.vigente ? '<span class="ctr-chip ok">Vigente</span>' : (i===0?'':'')+'<span class="ctr-chip" style="background:#f1f5f9;color:#64748b">Finalizado</span>';
      return `<div class="ctr-hist-item"><div><b>${fmtFecha(c.fechaInicio)} → ${fmtFecha(c.fechaFin)}</b> ${estado}</div>${c.inquilinoNombre?`<div class="ctr-hist-sub"><i class="fas fa-user"></i> ${mvEsc(c.inquilinoNombre)}${c.vigente?' (inquilino actual)':' (antiguo inquilino)'}</div>`:''}</div>`;
    }).join('');
    ov.innerHTML = `<div class="ctr-modal"><h3><i class="fas fa-clock-rotate-left" style="color:var(--accent,#C9A227)"></i> Historial de contratos</h3><div class="ctr-hist">${filas||'<p class="ctr-p">Sin contratos registrados.</p>'}</div><div class="ctr-modal-actions"><button class="ctr-btn primary" onclick="document.getElementById('ctrOverlay').remove()">Cerrar</button></div></div>`;
    document.body.appendChild(ov);
  }


  // El tipo de padrón (Común / PH) es un dato del inmueble, no de la operación:
  // aplica igual a venta y a alquiler. Antes se ocultaba en alquiler y el guardado
  // lo forzaba a 'common', así que elegir PH en un alquiler no quedaba registrado.
  function togglePropertyType() {
    const g = document.getElementById('propertyTypeGroup');
    if (g) g.style.display = 'block';
  }
  async function handleLogin(e) {
    e.preventDefault();
    const b = document.getElementById('loginBtn'),
      er = document.getElementById('loginError'),
      em = document.getElementById('loginEmail').value,
      r = document.getElementById('rememberMe').checked;
    b.disabled = true;
    b.textContent = 'Iniciando...';
    er.classList.add('hidden');
    try {
      await auth.signInWithEmailAndPassword(em, document.getElementById('loginPassword').value);
      if (r) localStorage.setItem('rememberedEmail', em);
      else localStorage.removeItem('rememberedEmail');
      closeModal('loginModal');
      document.getElementById('loginEmail').value = '';
      document.getElementById('loginPassword').value = ''
    } catch (err) {
      // El error de RED no es "contraseña incorrecta": con internet lento el
      // mensaje engañoso hacía reintentar a ciegas. Ahora cada causa habla claro.
      const c = (err && err.code) || '';
      er.textContent =
        c === 'auth/network-request-failed' ? 'Sin conexión o internet muy lento. Esperá unos segundos y volvé a intentar.' :
        c === 'auth/too-many-requests' ? 'Demasiados intentos seguidos. Esperá un momento y probá de nuevo.' :
        'Correo o contraseña incorrectos';
      er.classList.remove('hidden')
    } finally {
      b.disabled = false;
      b.textContent = 'Iniciar Sesión'
    }
  }
  // Traduce los códigos de error de Firebase Auth a mensajes claros.
  function mensajeErrorAuth(err) {
    switch (err && err.code) {
      case 'auth/email-already-in-use': return 'Este correo ya está registrado.';
      case 'auth/invalid-email': return 'El correo no es válido.';
      case 'auth/weak-password': return 'La contraseña es muy débil (mínimo 6 caracteres).';
      case 'auth/network-request-failed': return 'Falló la conexión. Revisá tu internet y reintentá.';
      default: return (err && err.message) || 'No se pudo crear la cuenta.';
    }
  }

  // Espera a que la sesión de auth esté realmente lista y con token vigente, para
  // que las reglas de Firestore reciban request.auth != null en la primera escritura.
  function esperarSesion(user) {
    return new Promise((resolve) => {
      let listo = false;
      const finish = async () => {
        if (listo) return; listo = true;
        try { await user.getIdToken(true); } catch (e) { /* seguimos igual */ }
        resolve();
      };
      // Si ya hay currentUser con el mismo uid, listo; si no, esperamos el evento.
      if (auth.currentUser && auth.currentUser.uid === user.uid) { finish(); return; }
      const unsub = auth.onAuthStateChanged((u) => {
        if (u && u.uid === user.uid) { unsub(); finish(); }
      });
      // Red de seguridad: no colgarse más de 4s esperando el evento.
      setTimeout(finish, 4000);
    });
  }

  // Escribe el perfil reintentando si falla por permisos/timing (hasta 3 intentos,
  // con una pausa creciente y refrescando el token entre intentos).
  async function escribirPerfilConReintento(uid, ud) {
    let ultimoError = null;
    for (let intento = 1; intento <= 3; intento++) {
      try {
        await db.collection('users').doc(uid).set(ud);
        return; // éxito
      } catch (err) {
        ultimoError = err;
        console.warn(`Registro: intento ${intento} de escribir el perfil falló:`, err && err.code);
        if (intento < 3) {
          await new Promise(r => setTimeout(r, 700 * intento));
          try { if (auth.currentUser) await auth.currentUser.getIdToken(true); } catch (e) {}
        }
      }
    }
    throw ultimoError; // los 3 intentos fallaron
  }

  async function handleRegister(e) {
    e.preventDefault();
    const b = document.getElementById('registerBtn'),
      er = document.getElementById('registerError'),
      su = document.getElementById('registerSuccess'),
      nm = document.getElementById('registerName').value.trim(),
      em = document.getElementById('registerEmail').value.trim(),
      wh = document.getElementById('registerWhatsapp').value.trim(),
      ig = document.getElementById('registerInstagram').value.trim(),
      pw = document.getElementById('registerPassword').value,
      cf = document.getElementById('registerConfirm').value;
    er.classList.add('hidden');
    su.classList.add('hidden');
    if (!nm || !em) {
      er.textContent = 'Completá tu nombre y correo.';
      er.classList.remove('hidden');
      return
    }
    if (pw !== cf) {
      er.textContent = 'Las contraseñas no coinciden';
      er.classList.remove('hidden');
      return
    }
    b.disabled = true;
    b.textContent = 'Creando...';

    // PASO 1 — crear la cuenta de Firebase Auth.
    let uc;
    try {
      uc = await auth.createUserWithEmailAndPassword(em, pw);
    } catch (err) {
      er.textContent = mensajeErrorAuth(err);
      er.classList.remove('hidden');
      b.disabled = false;
      b.textContent = 'Crear Cuenta';
      return
    }

    // PASO 2 — escribir el perfil en Firestore. Si falla, NO dejamos la cuenta
    // de Auth huérfana: la borramos para que el correo quede libre y se pueda
    // volver a registrar sin el error "este correo ya está registrado".
    try {
      const ia = em.toLowerCase() === ADMIN_EMAIL;
      // Todo el que se registra entra en el rango más bajo. No es elegible desde
      // el formulario y la regla de Firestore clava el valor en el create, así
      // que no se puede forjar otro desde el navegador. El admin lo cambia
      // después desde el panel. Sigue entrando 'pending': un Junior sin aprobar
      // no puede hacer nada igual.
      const ud = {
        uid: uc.user.uid,
        email: em,
        name: nm,
        whatsapp: wh,
        status: ia ? 'approved' : 'pending',
        rank: ia ? 'ceo' : (window.Rangos ? Rangos.RANGO_INICIAL : 'asesor_junior'),
        createdAt: new Date().toISOString()
      };
      if (ig && ig.includes('instagram.com')) ud.instagram = ig;

      // IMPORTANTE (fix registros que no aparecían): tras crear la cuenta, la sesión
      // de auth puede tardar un instante en propagarse. Si escribimos el perfil antes
      // de que esté lista, las reglas ven request.auth == null y RECHAZAN la escritura
      // por permisos: queda la cuenta en Authentication pero SIN doc en Firestore, y el
      // panel no la ve. Por eso: (1) esperamos a que auth.currentUser esté confirmado,
      // (2) forzamos un token fresco, y (3) reintentamos la escritura si falla.
      await esperarSesion(uc.user);
      await escribirPerfilConReintento(uc.user.uid, ud);

      await auth.signOut();
      document.getElementById('registerForm').reset();
      su.textContent = ia ? '¡Cuenta admin creada!' : '¡Cuenta creada! Espera aprobación.';
      su.classList.remove('hidden')
    } catch (err) {
      // Revertimos: borramos la cuenta recién creada (o al menos cerramos sesión).
      try { await uc.user.delete(); }
      catch (delErr) { try { await auth.signOut(); } catch (e2) {} }
      console.error('Registro: falló la escritura del perfil en Firestore:', err);
      er.textContent = 'No se pudo guardar tu perfil: ' + ((err && err.message) || err) +
        '. Si el problema persiste, avisale al administrador. Probá de nuevo.';
      er.classList.remove('hidden')
    } finally {
      b.disabled = false;
      b.textContent = 'Crear Cuenta'
    }
  }

  async function logout() {
    borrarSesionRecordada();
    // Antes de salir (después ya no hay permiso para escribir en el perfil).
    await quitarTokenDeEsteDispositivo();
    auth.signOut();
    showHome();
    document.getElementById('userDropdown')?.classList.remove('active')
  }
  async function handleProfilePhotoChange(e) {
    const f = e.target.files[0];
    if (!f || !currentUser) return;
    try {
      showToast('Subiendo foto...', 'Esperá un momento', 'fa-spinner');
      const pu = await uploadProfilePhoto(f, currentUser.uid);
      await db.collection('users').doc(currentUser.uid).update({
        profilePhoto: pu
      });
      userProfile.profilePhoto = pu;
      allUsers[currentUser.uid].profilePhoto = pu;
      updateUI();
      document.getElementById('profileAvatar').innerHTML = `<img src="${pu}" alt="">`;
      showToast('Perfil actualizado', 'Tu foto ha sido actualizada', 'fa-check')
    } catch (err) {
      console.error('Error uploading profile photo:', err);
      alert('Error al actualizar foto: ' + err.message)
    }
  }

  // Properties
  // ===== Vitrina del inicio =====
  // La vitrina muestra SOLO lo que se puede ofrecer hoy: disponibles.
  // Vendidas, alquiladas y reservadas salen del index — ocupaban lugar arriba
  // compitiendo con lo que sí se puede vender, y el que entra a buscar no puede
  // hacer nada con ellas. Se siguen viendo enteras en el PERFIL DEL AGENTE, que
  // es donde se gestionan y donde funcionan como carta de presentación.
  // Las dadas de baja y las cerradas por afuera nunca fueron vidriera.
  const FUERA_VITRINA = ['archived', 'cerrado_externo', 'sold', 'rented', 'reserved'];
  const enVitrina = p => FUERA_VITRINA.indexOf(p.status) < 0;

  // ===== De dónde salen las propiedades =====
  // El visitante lee "vitrina": una copia de cada propiedad con SOLO lo que se
  // muestra al público. La arma el servidor (ver VITRINA PÚBLICA en
  // functions/index.js). El agente con sesión lee "properties", que además
  // tiene lo interno: cierres, contratos, cliente propietario y portales.
  // Al entrar o salir se cambia sola: alCambiarSesion vuelve a llamar acá.
  let _desuscribirProps = null, _fuenteProps = null;
  function fuentePropiedades() {
    // El agente asociado no lee la cartera interna de MALAVE: ve la vitrina como
    // el público y, aparte, sus propias propiedades completas (ver abajo).
    const uid = uidVisible();
    if (soyAsociado() && uid) return 'asociado:' + uid;
    // Sesión confirmada, o la recordada mientras Firebase todavía no respondió.
    return (currentUser && userProfile) || (!_authResuelto && _sesionPrevia) ? 'properties' : 'vitrina';
  }
  // Para el asociado: la vitrina (lo público de todos) + sus propiedades enteras
  // de "properties" (la regla le deja leer solo las suyas). Las suyas pisan a su
  // copia pública. Devuelve una función para dejar de escuchar las dos.
  function escucharAsociado(uid, alLlegar, alFallar) {
    let pub = null, mias = null;
    const juntar = () => {
      if (!pub || !mias) return;
      const ids = {}; mias.forEach(p => { ids[p.id] = true; });
      const lista = mias.concat(pub.filter(p => !ids[p.id]));
      lista.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
      alLlegar(lista);
    };
    const u1 = db.collection('vitrina').orderBy('createdAt', 'desc').onSnapshot(s => {
      pub = s.docs.map(d => ({ id: d.id, ...d.data() })); juntar();
    }, alFallar);
    const u2 = db.collection('properties').where('ownerId', '==', uid).onSnapshot(s => {
      mias = s.docs.map(d => ({ id: d.id, ...d.data() })); juntar();
    }, alFallar);
    return () => { try { u1(); } catch (e) { } try { u2(); } catch (e) { } };
  }
  function loadProperties(forzada) {
    const fuente = forzada || fuentePropiedades();
    if (_desuscribirProps && fuente === _fuenteProps) return;   // ya escucha la que corresponde
    if (_desuscribirProps) _desuscribirProps();
    _fuenteProps = fuente;
    // Hasta que llegue la lista de la fuente nueva no se conoce el estado real.
    window._propsCargadas = false;
    const alLlegar = lista => {
      properties = lista;
      _vitrinaDeCache = false;
      // Las notificaciones de despublicación leen el estado REAL de la propiedad;
      // hasta que llega este primer snapshot no se puede saber, y no deben adivinar.
      window._propsCargadas = true;
      // Las decisiones de despublicación dependen del estado real de la propiedad:
      // con las propiedades al día se resuelven solas (y el contador baja).
      if (_notifsCargadas) {
        sanearDespublicaciones();
        const _nd = document.getElementById('notificationDropdown');
        if (_nd && _nd.classList.contains('active')) renderNotifications();
      }
      // Respeta la búsqueda que tenga puesta el visitante. Antes cada cambio en
      // cualquier propiedad (una visita nueva suma al contador) repintaba la
      // grilla entera sin filtros y la búsqueda se perdía sola.
      pintarVitrinaActual();
      updateStats();
      pedirSaludML();
      guardarVitrina();
      // Con el modal de Portales abierto, sus pestañas se ponen al día solas.
      refrescarPortalesAbiertos();
      // El perfil abierto se repinta solo dentro de pintarVitrinaActual().
    };
    const alFallar = err => {
      // Del asociado escuchan dos: si ya se reemplazó por otra fuente, no se toca.
      if (_fuenteProps !== fuente) return;
      // Firestore corta la escucha después de un error: se vuelve a armar abajo.
      if (_desuscribirProps) { try { _desuscribirProps(); } catch (e) { } }
      _desuscribirProps = null; _fuenteProps = null;
      console.warn(`No se pudieron leer las propiedades (${fuente}):`, (err && err.code) || err);
      // La sesión recordada ya no vale: se sigue como visitante, con la vitrina.
      if (fuente !== 'vitrina') { loadProperties('vitrina'); return; }
      avisarFallaPropiedades();
    };
    if (fuente.indexOf('asociado:') === 0) {
      _desuscribirProps = escucharAsociado(fuente.slice(9), alLlegar, alFallar);
      return;
    }
    _desuscribirProps = db.collection(fuente).orderBy('createdAt', 'desc').onSnapshot(
      s => alLlegar(s.docs.map(d => ({ id: d.id, ...d.data() }))), alFallar);
  }
  // Sin conexión con la base (una red que bloquea a Google, un bloqueador, una
  // caída): en vez de "Cargando..." para siempre, un aviso con reintento y el
  // WhatsApp. Si ya hay propiedades a la vista (la copia recordada), no molesta.
  function avisarFallaPropiedades() {
    if (window._propsCargadas || _vitrinaDeCache) return;
    const ct = document.getElementById('propertiesCount');
    if (ct) ct.textContent = 'No pudimos cargar las propiedades';
    const g = document.getElementById('propertiesGrid');
    if (g) g.innerHTML = '<div style="grid-column:1/-1;text-align:center;padding:32px 16px">' +
      '<p style="margin:0 0 16px">Revisá tu conexión y probá de nuevo, o escribinos y te ayudamos a encontrar tu propiedad.</p>' +
      '<button type="button" class="btn btn-primary" onclick="reintentarPropiedades()">Reintentar</button> ' +
      '<a class="btn btn-secondary" href="https://wa.me/59894029297" target="_blank" rel="noopener">Escribinos por WhatsApp</a></div>';
  }
  function reintentarPropiedades() {
    const ct = document.getElementById('propertiesCount');
    if (ct) ct.textContent = 'Cargando...';
    loadProperties();
  }
  function pintarVitrinaActual() {
    if (document.getElementById('filterSearch')) filterProperties();
    else renderProperties(properties.filter(enVitrina));
    repintarPerfilSiVisible();
  }

  // ===== Vitrina recordada =====
  // Al volver al inicio, la grilla aparecía recién cuando Firestore respondía
  // (uno o dos segundos con el spinner). Ahora se guarda una copia liviana de lo
  // que está a la vista —solo propiedades disponibles, solo los campos que usan
  // la tarjeta, el buscador y Compartir— y se pinta al instante. Cuando llega la
  // lista real, la reemplaza sin que se note.
  // Son datos públicos (lo mismo que ve cualquier visitante): nada del CRM.
  const MV_VITRINA_KEY = 'mvVitrina1';
  const CAMPOS_VITRINA = ['title', 'price', 'previousPrice', 'currency', 'type', 'propertyType', 'status',
    'ciudad', 'departamento', 'location', 'bedrooms', 'bathrooms', 'totalArea', 'builtArea', 'garage',
    'featured', 'featuredHasta', 'createdAt', 'ownerId', 'ownerName', 'ownerPhoto', 'ownerWhatsapp',
    'views', 'contactClicks', 'clientId', 'mlItemId', 'mlHealth', 'mlHealthAt', 'mlPermalink',
    'codigo', 'PROPERTY_CODE', 'icListingId', 'icEstado', 'icFrPropertyId', 'infocasasUrl', 'cymId', 'cymEstado',
    // Lo que usa la tarjeta del agente: tipo (VENTA · CASA) y la barra de Portales.
    // Sin esto, la tarjeta del primer instante salía más pobre que la real.
    'realEstateType', 'asociado', 'mlStatus', 'mlListingType', 'icEstadoPortal', 'icDestacado',
    'cymEnPortal', 'cymDestacada', 'cymPausadaPorReserva'];
  let _vitrinaDeCache = false, _vitrinaT = null;
  // Nombres de propietarios de la copia recordada: el chip los usa hasta que
  // llegan los clientes de verdad (así no aparece y desaparece al cargar).
  const _clienteRecordado = {};
  // La grilla se pintó con algún agente todavía sin datos (nombre/foto): cuando
  // llegan los perfiles se repinta una vez.
  let _faltanDuenos = false;
  // Las fechas de Firestore (Timestamp) no sobreviven a JSON: se guardan en texto.
  const _planoCache = (v) => (v && typeof v.toMillis === 'function') ? new Date(v.toMillis()).toISOString() : v;
  function guardarVitrina() {
    clearTimeout(_vitrinaT);
    _vitrinaT = setTimeout(() => {
      try {
        const vis = properties.filter(enVitrina).slice(0, 300);
        const props = vis.map(p => {
          const o = { id: p.id };
          CAMPOS_VITRINA.forEach(k => { if (p[k] !== undefined && p[k] !== null && p[k] !== '') o[k] = _planoCache(p[k]); });
          if (p.images && p.images[0]) o.images = [p.images[0]];
          // Se guarda una sola foto, pero la tarjeta muestra cuántas tiene.
          if (Array.isArray(p.images) && p.images.length > 1) o._nFotos = p.images.length;
          // Nombre del propietario (dato interno): solo en la copia del equipo,
          // y se borra al cerrar sesión. Así el chip sale desde el primer cuadro.
          if (p.clientId && esDelEquipo()) {
            const cl = clienteDePropiedad(p);
            if (cl && cl.name) o._cliente = cl.name;
          }
          const cod = p.ficha && (p.ficha.PROPERTY_CODE || p.ficha.property_code);
          if (cod) o.ficha = { PROPERTY_CODE: cod };
          return o;
        });
        const owners = {};
        vis.forEach(p => {
          const u = allUsers[p.ownerId];
          if (u && !owners[p.ownerId]) owners[p.ownerId] = { name: u.name || '', profilePhoto: u.profilePhoto || '', whatsapp: u.whatsapp || '', instagram: u.instagram || '', rank: u.rank || '', _cache: true };
        });
        localStorage.setItem(MV_VITRINA_KEY, JSON.stringify({ t: Date.now(), props, owners }));
      } catch (e) {
        // Sin lugar en el navegador (o modo privado): se sigue sin copia.
        try { localStorage.removeItem(MV_VITRINA_KEY); } catch (e2) { }
      }
    }, 1500);
  }
  function pintarVitrinaRecordada() {
    try {
      const c = JSON.parse(localStorage.getItem(MV_VITRINA_KEY) || 'null');
      if (!c || !Array.isArray(c.props) || !c.props.length) return;
      if (Date.now() - (Number(c.t) || 0) > 14 * 864e5) return;
      if (window._propsCargadas) return;   // la lista real ya llegó
      Object.entries(c.owners || {}).forEach(([uid, o]) => { if (!allUsers[uid]) allUsers[uid] = o; });
      properties = c.props;
      c.props.forEach(p => { if (p.clientId && p._cliente) _clienteRecordado[p.clientId] = p._cliente; });
      _vitrinaDeCache = true;
      renderProperties(properties.filter(enVitrina));
      updateStats();
    } catch (e) { /* copia rota: se espera la lista real */ }
  }

  function getUserInfo(ui) {
    return allUsers[ui] || {
      name: 'Usuario',
      profilePhoto: null
    }
  }

  // Datos del agente dueño de una propiedad. Usa el perfil cargado (allUsers) y,
  // si no está disponible, cae en los datos guardados en la propiedad.
  function getOwnerInfo(p) {
    const u = allUsers[p.ownerId] || {};
    return {
      ...u,
      name: u.name || p.ownerName || 'Usuario',
      profilePhoto: u.profilePhoto || p.ownerPhoto || null,
      whatsapp: u.whatsapp || p.ownerWhatsapp || null
    }
  }

  // Siempre con punto de miles, como se escribe en Uruguay (US$ 245.000). Antes
  // dependía del idioma del navegador y en uno en inglés salía "245,000".
  // (A mano y no con toLocaleString: en español los números de 4 cifras salen
  // sin punto, "US$ 1500", y un alquiler en dólares quedaba distinto al resto.)
  function formatPrice(p, c) {
    const n = Number(p) || 0;
    const txt = Number.isInteger(n) ? String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.') : n.toLocaleString('es-UY', { maximumFractionDigits: 2 });
    return `${c==='UYU'?'$U':'US$'} ${txt}`
  }

  function getLocationString(p) {
    return p.ciudad && p.departamento ? `${p.ciudad}, ${p.departamento}` : p.location || 'Uruguay'
  }

  function canEditProperty(p) {
    // Este era el motivo de que el COO no viera el botón de editar: comparaba el
    // correo del CEO en vez de pasar por isAdminUser(), así que se salteaba todo
    // el sistema de rangos.
    return currentUser && (currentUser.uid === p.ownerId || isAdminUser())
  }

  function renderProperties(ps, tg = 'propertiesGrid') {
    if (tg === 'propertiesGrid') { try { mvSetHeroPhoto(ps); } catch (e) { /* hero sin foto */ } }
    // El contador y el "cargando" son de la vitrina del inicio: la grilla del
    // perfil no los toca (antes pisaba el "N propiedades encontradas").
    const g = document.getElementById(tg),
      ld = tg === 'propertiesGrid' ? document.getElementById('propertiesLoading') : null,
      ct = tg === 'propertiesGrid' ? document.getElementById('propertiesCount') : null;
    if (ld) ld.classList.add('hidden');
    if (ct) ct.textContent = `${ps.length} propiedades encontradas`;
    if (ps.length === 0) {
      g.innerHTML = '<p style="text-align:center;color:var(--gray-500);grid-column:1/-1;padding:60px">No hay propiedades disponibles</p>';
      return
    }
    // Ordenar: 1) Destacadas disponibles, 2) Disponibles, 3) Reservadas/Vendidas/Alquiladas, 4) Archivadas
    const statusPriority = {
      available: 1,
      reserved: 2,
      sold: 3,
      rented: 4,
      archived: 5
    };
    const sorted = [...ps].sort((a, b) => {
      const stA = a.status || 'available',
        stB = b.status || 'available';
      const prioA = statusPriority[stA] || 1,
        prioB = statusPriority[stB] || 1;
      // isEffectivelyFeatured mira tambien featuredHasta: un destacado vencido
      // que el cron todavia no apago NO tiene por que seguir ordenando primero.
      const aFeat = isEffectivelyFeatured(a) ? 0 : 1;
      const bFeat = isEffectivelyFeatured(b) ? 0 : 1;
      if (aFeat !== bFeat) return aFeat - bFeat;
      if (prioA !== prioB) return prioA - prioB;
      return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
    });
    // Quién mira: el usuario confirmado o, mientras Firebase responde, el de la
    // sesión recordada. Así las tarjetas del agente salen con sus botones desde
    // el primer cuadro (todo lo que esos botones hacen pasa igual por Firebase).
    const yo = uidVisible();
    const dirV = currentUser ? isAdminUser() : esDireccionPerfil(perfilVisible());
    if (tg === 'propertiesGrid') _faltanDuenos = sorted.some(p => !allUsers[p.ownerId] || allUsers[p.ownerId]._cache);
    g.innerHTML = sorted.map(p => {
      const o = getOwnerInfo(p),
        oi = (o.name || 'U').charAt(0).toUpperCase(),
        c = p.currency || 'USD',
        l = getLocationString(p),
        ce = !!yo && (yo === p.ownerId || dirV),
        hi = o.instagram && o.instagram.includes('instagram.com'),
        st = p.status || 'available',
        hop = p.previousPrice && p.previousPrice > p.price,
        pdp = hop ? Math.round((1 - p.price / p.previousPrice) * 100) : 0,
        isFeatured = isEffectivelyFeatured(p);
      const stLabels = {
        reserved: 'RESERVADA',
        sold: 'VENDIDA',
        rented: 'ALQUILADA',
        cerrado_externo: 'CERRÓ POR AFUERA',
        archived: 'DADA DE BAJA'
      };
      const stLabel = stLabels[st] || '';
      return tarjetaPropiedad(p, { ce, isFeatured, st, stLabel, hop, pdp, o, oi, c, l, hi });
    }).join('')
  }

  // ===== Tarjeta de propiedad =====
  // Una sola tarjeta para todos, con dos pies distintos:
  //  - Quien gestiona la propiedad (su agente o la Dirección): propietario,
  //    visitas, contactos y días publicada, y abajo la barra de Portales con el
  //    nivel de destacado de cada uno y Editar / Agendar visita / Más acciones.
  //  - El público y los demás agentes: el agente con su foto y Consultar por WhatsApp.
  // Sobre la foto va un solo cartel (operación y tipo), Destacada si corresponde
  // y la cantidad de fotos. La rebaja se muestra una vez: precio anterior
  // tachado y el porcentaje, al lado del precio.
  const PC_TIPO = { casa: 'CASA', apartamento: 'APTO', terreno: 'TERRENO', local: 'LOCAL', oficina: 'OFICINA', galpon: 'GALPÓN', campo: 'CAMPO', chacra: 'CHACRA', cochera: 'COCHERA', llave: 'LLAVE', habitacion: 'HABITACIÓN' };
  function pcDiasPublicada(p) {
    const t = Date.parse(p.createdAt || '');
    if (!Number.isFinite(t)) return null;
    return Math.max(0, Math.floor((Date.now() - t) / 86400000));
  }
  function tarjetaPropiedad(p, k) {
    const { ce, isFeatured, st, stLabel, hop, pdp, o, oi, c, l, hi } = k;
    const id = p.id;
    const fotos = Math.max(Array.isArray(p.images) ? p.images.length : 0, Number(p._nFotos) || 0);
    const op = p.type === 'sale' ? 'VENTA' : 'ALQUILER';
    const tipo = p.propertyType === 'ph' ? 'PH' : (PC_TIPO[p.realEstateType] || '');
    const cartel = ce && tipo ? `${op} · ${tipo}` : op;
    let dest = '';
    if (isFeatured) {
      const d = ce ? (Number(diasDeDestacado(p)) || 0) : 0;
      dest = `<span class="pc-pill pc-oro"><i class="fas fa-star" aria-hidden="true"></i> Destacada${d ? ` · ${d} d` : ''}</span>`;
    }
    const avatar = (cls) => o.profilePhoto ? `<img class="${cls}" src="${safeUrl(o.profilePhoto)}" alt="">` : `<span class="${cls}">${oi}</span>`;
    const foto = `<div class="pc-foto"><img src="${p.images?.[0] || 'https://images.unsplash.com/photo-1560448204-e02f11c3d0e2?w=800'}" alt="${mvEsc(p.title)}" loading="lazy" decoding="async">` +
      (st !== 'available' ? `<div class="property-status-overlay ${st}"><div class="status-ribbon ${st}">${stLabel}</div></div>` : '') +
      `<div class="pc-arriba"><span class="pc-pill">${cartel}</span>${ce ? '' : dest}</div>` +
      (ce && dest ? `<div class="pc-arriba-der">${dest}</div>` : '') +
      (ce ? `<div class="pc-agente" onclick="event.stopPropagation();showProfile('${escJ(p.ownerId)}')">${avatar('pc-av')}<span>${mvEsc(o.name || 'Usuario')}</span></div>` : '') +
      (fotos > 1 ? `<div class="pc-nfotos"><i class="fas fa-camera" aria-hidden="true"></i>${fotos}</div>` : '') +
      `</div>`;
    const precio = `<div class="pc-precio"><span class="pc-v">${formatPrice(p.price, c)}</span>${p.type === 'rent' ? '<span class="pc-mes">/mes</span>' : ''}` +
      (hop ? `<span class="pc-antes">${formatPrice(p.previousPrice, c)}</span><span class="pc-baja" title="Bajó ${pdp}%"><i class="fas fa-arrow-down" aria-hidden="true"></i>${pdp}%</span>` : '') + `</div>`;
    const dato = (v, t) => `<div><b>${v}</b><small>${t}</small></div>`;
    const datos = [
      p.bedrooms ? dato(p.bedrooms, 'dorm.') : '',
      p.bathrooms ? dato(p.bathrooms, Number(p.bathrooms) === 1 ? 'baño' : 'baños') : '',
      p.totalArea ? dato(`${p.totalArea} m²`, 'terreno') : '',
      p.builtArea ? dato(`${p.builtArea} m²`, 'edif.') : '',
      p.garage === 'yes' ? dato('<i class="fas fa-car" aria-hidden="true"></i>', 'garaje') : ''
    ].join('');
    let gest = '';
    if (ce) {
      const v = Number(p.views) || 0, cc = Number(p.contactClicks) || 0, dp = pcDiasPublicada(p);
      gest = `<div class="pc-gest">${chipCliente(p) || '<span></span>'}<span class="pc-met" title="${mvEsc(textoWebTarjeta(p))}">` +
        `<span aria-label="${v} visitas en la web"><i class="fas fa-eye" aria-hidden="true"></i>${v}</span>` +
        `<span aria-label="${cc} contactos"><i class="fab fa-whatsapp" aria-hidden="true"></i>${cc}</span>` +
        (dp != null ? `<span title="Publicada hace ${dp} día${dp === 1 ? '' : 's'}"><i class="far fa-clock" aria-hidden="true"></i>${dp} d</span>` : '') +
        `</span></div>`;
    }
    const cuerpo = `<div class="card-content pc-bd">${precio}` +
      `<h3 class="pc-titulo"><a href="propiedad.html?id=${encodeURIComponent(id)}" onclick="event.preventDefault()">${mvEsc(p.title)}</a></h3>` +
      `<div class="pc-ubic"><i class="fas fa-location-dot" aria-hidden="true"></i>${mvEsc(l)}</div>` +
      (datos ? `<div class="pc-datos">${datos}</div>` : '') + gest + `</div>`;
    const pie = ce ? barraGestion(p) :
      `<div class="pc-pie"><div class="pc-quien" onclick="event.stopPropagation();showProfile('${escJ(p.ownerId)}')">${avatar('pc-av2')}<div><b>${mvEsc(o.name || 'Usuario')}</b><small>Agente Malavé</small></div></div>` +
      `<button class="pc-ib" onclick="event.stopPropagation();openShareModal('${escJ(id)}')" title="Compartir" aria-label="Compartir"><i class="fas fa-share-nodes"></i></button>` +
      (hi ? `<button class="pc-ib" onclick="event.stopPropagation();window.open('${safeUrl(o.instagram)}','_blank')" title="Instagram" aria-label="Instagram"><i class="fab fa-instagram"></i></button>` : '') +
      `<button class="pc-wa" onclick="event.stopPropagation();contactWhatsapp('${escJ(id)}')"><i class="fab fa-whatsapp"></i>Consultar</button></div>`;
    return `<div class="property-card pc ${st !== 'available' ? `status-${st}` : ''} ${isFeatured ? 'featured' : ''}" onclick="openPropertyTab('${escJ(id)}')">${foto}${cuerpo}${pie}</div>`;
  }

  // ===== Cliente dueño de la propiedad (solo para el equipo) =====
  // El nombre del propietario es dato interno: NO va en la web pública ni se le
  // muestra a nadie que no sea del equipo. La regla de Firestore ya bloquea la
  // colección 'clients' para quien no está aprobado, así que si alguien no
  // autorizado llegara a esta pantalla el array vendría vacío y no habría chip;
  // igual se chequea acá para no depender de un solo candado.
  function esDelEquipo() {
    return !!(currentUser && userProfile &&
             (userProfile.status === 'approved' || isAdminUser()));
  }
  function clienteDePropiedad(p) {
    if (!p || !p.clientId || !esDelEquipo()) return null;
    return clients.find(c => c.id === p.clientId) || null;
  }
  // La tarjeta puede dibujarse ANTES de que termine loadClients() (las dos cargas
  // son asíncronas y compiten). Por eso el chip se dibuja igual con el clientId
  // en un data-, y cuando los clientes llegan se completan los nombres que
  // quedaron vacíos. Así no hay que re-renderizar la grilla entera ni se pierden
  // los filtros o el scroll que tenga puesto el agente.
  // Mientras Firebase confirma la sesión, la grilla se pinta con la sesión
  // recordada: también vale para el chip (solo es pintar; los datos de
  // verdad los sigue cuidando Firestore).
  function veoPropietarios() {
    // La ficha recordada solo se guarda para cuentas aprobadas (ver
    // guardarSesionRecordada), así que alcanza con que haya una.
    return esDelEquipo() || (!currentUser && !!perfilVisible());
  }
  function chipCliente(p) {
    if (!p || !p.clientId || !veoPropietarios()) return '';
    const c = clienteDePropiedad(p);
    const nombre = c ? (c.name || 'Sin nombre') : (p._cliente || _clienteRecordado[p.clientId] || '');
    return `<div class="card-client${nombre?'':' vacio'}" data-cid="${mvEsc(p.clientId)}"` +
      ` onclick="event.stopPropagation();irAlCliente('${escJ(p.clientId)}')"` +
      ` title="Ver la ficha del propietario"><i class="fas fa-user-tie"></i>` +
      `<span>${mvEsc(nombre)}</span></div>`;
  }
  function completarChipsCliente() {
    if (!esDelEquipo()) return;
    document.querySelectorAll('.card-client[data-cid]').forEach(el => {
      const c = clients.find(x => x.id === el.dataset.cid);
      const sp = el.querySelector('span');
      if (!c || !sp) return;
      if (!sp.textContent.trim()) {
        sp.textContent = c.name || 'Sin nombre';
        el.classList.remove('vacio');
      }
    });
  }
  function irAlCliente(id) {
    if (!id) return;
    window.location.href = 'clientes.html?cliente=' + encodeURIComponent(id);
  }

  // ===== Nivel del agente en el menú =====
  // Solo para la escalera comercial. Dirección, Operaciones y Finanzas no
  // ascienden por facturar: no tienen barra, y mostrarles el rango suelto era
  // ocupar una fila del menú sin decirles nada que no supieran.
  let _expUSD = 0;
  function pintarNivelMenu(expUSD) {
    _expUSD = Number(expUSD) || 0;
    const caja = document.getElementById('mvNivel');
    if (!caja) return;
    const pr = window.Rangos ? Rangos.progresoRango(userProfile, _expUSD) : null;
    if (!pr) { caja.hidden = true; return; }
    caja.hidden = false;

    const fmt = n => 'US$ ' + Math.round(n).toLocaleString('es-UY');
    const rg = document.getElementById('mvNivelRango');
    const fill = document.getElementById('mvNivelFill');
    const meta = document.getElementById('mvNivelMeta');
    if (rg) rg.textContent = pr.rango.label;
    if (fill) fill.style.width = (pr.tope ? 100 : pr.pct) + '%';
    // Arriba a la derecha va lo mínimo indispensable; la frase larga pasó al
    // atributo title y al modal del botón de información.
    if (meta) {
      if (pr.tope) { meta.textContent = 'Máximo'; }
      else if (pr.listo) { meta.textContent = '¡Listo!'; }
      else { meta.textContent = 'faltan ' + fmt(pr.falta); }
    }
    if (pr.tope) caja.title = 'Llegaste al último escalón de la carrera comercial.';
    else if (pr.listo) caja.title = 'Ya cumplís para ' + pr.siguiente.label + '. La Dirección confirma el ascenso.';
    else caja.title = 'Te faltan ' + fmt(pr.falta) + ' facturados para ' + pr.siguiente.label + '.';
    caja.classList.toggle('listo', !!pr.listo);
  }

  // Qué gana el agente subiendo de nivel. Se arma del propio organigrama, así que
  // si mañana cambian los umbrales o los destacados, el texto acompaña solo.
  function verBeneficiosRango() {
    if (!window.Rangos) return;
    const pr = Rangos.progresoRango(userProfile, _expUSD);
    const fmt = n => 'US$ ' + Math.round(n).toLocaleString('es-UY');
    const filas = Rangos.ESCALERA.map(k => {
      const r = Rangos.rango(k);
      const yo = pr && pr.rango.key === k;
      return `<tr style="${yo?'background:#fffbeb;font-weight:700':''}">
        <td style="padding:7px 9px;border-bottom:1px solid #eef1f5">${mvEsc(r.label)}${yo?' <span style="color:#b45309;font-size:.7rem">· vos</span>':''}</td>
        <td style="padding:7px 9px;border-bottom:1px solid #eef1f5;text-align:center">${r.umbralUSD?fmt(r.umbralUSD):'—'}</td>
        <td style="padding:7px 9px;border-bottom:1px solid #eef1f5;text-align:center">${r.destacados}</td>
      </tr>`;
    }).join('');
    const html = `<div style="text-align:left">
      <p style="margin:0 0 10px;font-size:.86rem;color:#5b6472;line-height:1.5">
        Tu nivel sube con lo que <b>facturás y queda verificado</b> (cierres confirmados).
        Nunca baja: cobrar tu comisión o canjear puntos no te resta nivel.</p>
      <table style="width:100%;border-collapse:collapse;font-size:.8rem">
        <tr style="text-align:left;color:#8a929c;font-size:.72rem;text-transform:uppercase;letter-spacing:.05em">
          <th style="padding:0 9px 6px">Rango</th><th style="padding:0 9px 6px;text-align:center">Facturado</th><th style="padding:0 9px 6px;text-align:center">Destacados</th>
        </tr>${filas}
      </table>
      <p style="margin:12px 0 0;font-size:.8rem;color:#5b6472;line-height:1.5">
        Los <b>destacados</b> ponen una propiedad arriba de todo por 30 días. Cuantos más
        tenés, más avisos podés empujar a la vez. El ascenso lo confirma la Dirección.</p>
    </div>`;
    const m = document.getElementById('nivelInfoModal');
    if (m) { m.querySelector('.ni-body').innerHTML = html; m.classList.add('show'); return; }
    const d = document.createElement('div');
    d.id = 'nivelInfoModal';
    d.className = 'ni-modal show';
    d.innerHTML = `<div class="ni-back" onclick="cerrarBeneficiosRango()"></div>
      <div class="ni-card"><div class="ni-head"><strong><i class="fas fa-medal"></i> Tu nivel</strong>
      <button onclick="cerrarBeneficiosRango()" aria-label="Cerrar"><i class="fas fa-times"></i></button></div>
      <div class="ni-body">${html}</div></div>`;
    document.body.appendChild(d);
  }
  function cerrarBeneficiosRango() {
    const m = document.getElementById('nivelInfoModal');
    if (m) m.classList.remove('show');
  }

  // Mostrar/ocultar contraseña. Se conserva la posición del cursor: si el campo
  // se re-enfoca desde cero, el que estaba corrigiendo una letra en el medio
  // pierde el lugar y termina escribiendo al final.
  function toggleVerPass(btn) {
    const wrap = btn.closest('.pass-wrap');
    const inp = wrap && wrap.querySelector('input');
    if (!inp) return;
    const mostrar = inp.type === 'password';
    const pos = inp.selectionStart;
    inp.type = mostrar ? 'text' : 'password';
    const ic = btn.querySelector('i');
    if (ic) ic.className = mostrar ? 'fas fa-eye-slash' : 'fas fa-eye';
    btn.setAttribute('aria-label', mostrar ? 'Ocultar contraseña' : 'Mostrar contraseña');
    inp.focus();
    try { inp.setSelectionRange(pos, pos); } catch (e) { }
  }
  // Al cerrar el modal, toda contraseña vuelve a ocultarse: no puede quedar
  // visible para el que abra la app después.
  function ocultarPassDe(cont) {
    if (!cont) return;
    cont.querySelectorAll('.pass-wrap input[type="text"]').forEach(inp => {
      inp.type = 'password';
      const b = inp.parentElement.querySelector('.pass-eye i');
      if (b) b.className = 'fas fa-eye';
    });
  }

  // ===== Saldo, puntos y nivel: panel plegable del menú =====
  // Se recuerda abierto o cerrado entre visitas. El que consulta su saldo seguido
  // no tiene que abrirlo cada vez, y el que no lo mira nunca no lo ve más.
  const MV_DATOS_KEY = 'mvDatosAbierto';
  function setMenuDatos(abierto) {
    const panel = document.getElementById('mvSideDatos');
    const btn = document.getElementById('mvSideUser');
    if (!panel || !btn) return;
    panel.hidden = !abierto;
    btn.setAttribute('aria-expanded', abierto ? 'true' : 'false');
    try { localStorage.setItem(MV_DATOS_KEY, abierto ? '1' : '0'); } catch (e) { }
  }
  function toggleMenuDatos() {
    if (soyAsociado()) return;   // el asociado no tiene saldo, puntos ni nivel
    const panel = document.getElementById('mvSideDatos');
    if (panel) setMenuDatos(panel.hidden);
  }
  function initMenuDatos() {
    let abierto = false;
    try { abierto = localStorage.getItem(MV_DATOS_KEY) === '1'; } catch (e) { }
    const panel = document.getElementById('mvSideDatos');
    const btn = document.getElementById('mvSideUser');
    if (!panel || !btn) return;
    // En el arranque se aplica sin animación, para que no "salte" al abrir el menú.
    panel.hidden = !abierto;
    btn.setAttribute('aria-expanded', abierto ? 'true' : 'false');
  }

  // ===== Contraseña =====
  // Recuperación desde el login. Firebase manda el correo con el enlace; nosotros
  // no guardamos ni vemos nada.
  async function recuperarPass() {
    const campo = document.getElementById('loginEmail');
    let em = (campo && campo.value || '').trim();
    if (!em) em = (prompt('¿A qué correo te mandamos el enlace para restablecer la contraseña?') || '').trim();
    if (!em) return;
    try {
      await auth.sendPasswordResetEmail(em);
      // A propósito NO se aclara si el correo existe o no: decirlo permitiría
      // averiguar qué direcciones tienen cuenta en el sistema.
      showToast('Revisá tu correo', 'Si esa dirección tiene cuenta, le llega el enlace en un minuto.', 'fa-envelope');
    } catch (err) {
      console.error('recuperarPass:', err);
      const m = (err && err.code) === 'auth/invalid-email'
        ? 'Ese correo no tiene un formato válido.'
        : 'No se pudo enviar. Probá de nuevo en un momento.';
      showToast('No se pudo enviar', m, 'fa-circle-exclamation');
    }
  }

  // Cambio desde adentro. Firebase exige sesión reciente para cambiar la
  // contraseña, así que primero se re-autentica con la actual: además de cumplir
  // el requisito, evita que alguien cambie la clave en un equipo que quedó abierto.
  async function cambiarPass() {
    if (!currentUser) return;
    const actual = prompt('Para cambiarla, escribí tu contraseña actual:');
    if (!actual) return;
    const nueva = prompt('Nueva contraseña (mínimo 6 caracteres):');
    if (!nueva) return;
    if (String(nueva).length < 6) { showToast('Muy corta', 'Tiene que tener al menos 6 caracteres.', 'fa-circle-exclamation'); return; }
    const repetir = prompt('Repetila para confirmar:');
    if (nueva !== repetir) { showToast('No coinciden', 'La nueva contraseña y su repetición son distintas.', 'fa-circle-exclamation'); return; }
    try {
      const cred = firebase.auth.EmailAuthProvider.credential(currentUser.email, actual);
      await currentUser.reauthenticateWithCredential(cred);
      await currentUser.updatePassword(nueva);
      showToast('Contraseña cambiada', 'Usá la nueva la próxima vez que entres.', 'fa-check');
    } catch (err) {
      console.error('cambiarPass:', err);
      const c = err && err.code;
      const m = c === 'auth/wrong-password' ? 'La contraseña actual no es correcta.'
        : c === 'auth/weak-password' ? 'La nueva es demasiado débil.'
        : c === 'auth/too-many-requests' ? 'Demasiados intentos. Esperá unos minutos.'
        : 'No se pudo cambiar. Probá de nuevo.';
      showToast('No se pudo cambiar', m, 'fa-circle-exclamation');
    }
  }

  function updateStats() {
    // Los contadores tienen que contar EXACTAMENTE lo que la grilla muestra. Antes
    // sumaban las reservadas, que ahora quedaron fuera de la vitrina: el número
    // habría quedado más alto que las tarjetas visibles y parecería un error.
    const av = properties.filter(enVitrina);
    mvContar('statTotal', av.length);
    mvContar('statSale', av.filter(p => p.type === 'sale').length);
    mvContar('statRent', av.filter(p => p.type === 'rent').length);
  }
  // Los números de la portada llegan contando hasta su valor. Solo cuando
  // cambian: si el número es el mismo, no se toca (updateStats se llama seguido).
  // Al abrir la página esperan a que la portada los muestre (aparecen ~0,8 s
  // después que el título): si no, contarían mientras todavía no se ven.
  const _mvContando = {};
  function mvContar(id, hasta) {
    const el = document.getElementById(id);
    if (!el) return;
    cancelAnimationFrame(_mvContando[id]);
    const desde = parseInt(el.textContent, 10) || 0;
    const quieto = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (desde === hasta || quieto || document.hidden) { el.textContent = hasta; return; }
    const ahora = performance.now();
    const t0 = Math.max(ahora, (window._mvPortadaT0 || -1e9) + 850), dur = Math.min(1200, 520 + Math.abs(hasta - desde) * 22);
    const paso = (t) => {
      const k = Math.max(0, Math.min(1, (t - t0) / dur)), e = 1 - Math.pow(1 - k, 3);
      el.textContent = Math.round(desde + (hasta - desde) * e);
      if (k < 1) _mvContando[id] = requestAnimationFrame(paso);
    };
    _mvContando[id] = requestAnimationFrame(paso);
  }

  // Código de la propiedad, normalizado para comparar. Se busca en varios lugares
  // porque según cómo se cargó el aviso puede estar en la ficha o suelto arriba.
  function codigoDePropiedad(p) {
    const c = (p && ((p.ficha && (p.ficha.PROPERTY_CODE || p.ficha.property_code)) || p.codigo || p.PROPERTY_CODE)) || '';
    return String(c).toLowerCase().replace(/[\s-]/g, '');
  }

  function filterProperties() {
    // Sin tildes ni mayúsculas: "malvin" encuentra "Malvín" y "cordon", "Cordón"
    // (en el celular casi nadie escribe los acentos).
    const s = _normTxt(document.getElementById('filterSearch').value.trim()),
      t = document.getElementById('filterType').value,
      b = parseInt(document.getElementById('filterBedrooms').value) || 0,
      mp = parseInt(document.getElementById('filterPrice').value) || Infinity;
    const f = properties.filter(p => {
      if (!enVitrina(p)) return false;
      const l = _normTxt(getLocationString(p));
      // El CÓDIGO también busca. Vive dentro de la ficha (PROPERTY_CODE), así que
      // no se veía desde acá y buscar "MAL-B5CMW" no devolvía nada — justo el dato
      // que el agente tiene a mano cuando el cliente le pasa una referencia.
      // Se comparan sin guiones ni espacios para que "MALB5CMW", "mal-b5cmw" y
      // "B5CMW" encuentren lo mismo.
      const cod = codigoDePropiedad(p);
      const sN = s.replace(/[\s-]/g, '');
      if (s && !_normTxt(p.title).includes(s) && !l.includes(s)
           && !(sN && cod && cod.includes(sN))) return false;
      if (t && p.type !== t) return false;
      if (b && (p.bedrooms || 0) < b) return false;
      if (p.price > mp) return false;
      return true
    });
    renderProperties(f)
  }

  // Profile Functions
  function renderSocialLinks(ud) {
    let html = '';
    const link = (url, cls, title, icon) => {
      const safe = safeUrl(url);
      return safe ? `<a href="${safe}" target="_blank" rel="noopener noreferrer" class="profile-social-link ${cls}" title="${title}"><i class="${icon}"></i></a>` : '';
    };
    if (ud.instagram && ud.instagram.includes('instagram.com')) html += link(ud.instagram, 'instagram', 'Instagram', 'fab fa-instagram');
    if (ud.facebook && ud.facebook.includes('facebook.com')) html += link(ud.facebook, 'facebook', 'Facebook', 'fab fa-facebook-f');
    if (ud.linkedin && ud.linkedin.includes('linkedin.com')) html += link(ud.linkedin, 'linkedin', 'LinkedIn', 'fab fa-linkedin-in');
    if (ud.twitter && (ud.twitter.includes('twitter.com') || ud.twitter.includes('x.com'))) html += link(ud.twitter, 'twitter', 'Twitter/X', 'fab fa-twitter');
    if (ud.tiktok && ud.tiktok.includes('tiktok.com')) html += link(ud.tiktok, 'tiktok', 'TikTok', 'fab fa-tiktok');
    if (ud.youtube && ud.youtube.includes('youtube.com')) html += link(ud.youtube, 'youtube', 'YouTube', 'fab fa-youtube');
    if (ud.website) html += link(ud.website, '', 'Sitio Web', 'fas fa-globe');
    return html
  }

  // ===== PERFIL DEL AGENTE =====
  // Se pinta acá adentro, y no en una página aparte, porque sus tarjetas son las
  // mismas del inicio, con TODAS sus herramientas para el dueño y la Dirección:
  // agendar visita, editar, calidad de Mercado Libre, destacar, eliminar o dar de
  // baja, compartir, contadores y el cliente dueño. En una página aparte había
  // que copiar cada herramienta y mantenerla dos veces.
  // Las propiedades van en pestañas:
  //   · Disponibles: disponibles, reservadas y en tasación. Se abre en esta.
  //   · Vendidas y alquiladas: su carta de presentación.
  //   · Dadas de baja (y las que cerró otra inmobiliaria): solo el dueño y la
  //     Dirección. Antes salían mezcladas con las disponibles, a la vista de todos.
  let _pfGrupo = 'activas';
  let _pfTesti = { uid: null, lista: null };
  function pfGrupoDe(p) {
    const s = p.status || 'available';
    if (s === 'sold' || s === 'rented') return 'cerradas';
    if (s === 'archived' || s === 'cerrado_externo') return 'baja';
    return 'activas';
  }
  // Quién mira. Igual que en las tarjetas: el dueño (también con la sesión
  // recordada, mientras Firebase confirma) o la Dirección. Editar el perfil, la
  // foto y cargar una propiedad nueva, solo con la sesión ya confirmada.
  function pfQuienMira(ui) {
    const yo = uidVisible();
    const dir = !!(currentUser ? isAdminUser() : esDireccionPerfil(perfilVisible()));
    const duenio = !!yo && yo === ui;
    return { duenio: duenio, dir: dir, gestiona: duenio || dir, edita: !!(currentUser && currentUser.uid === ui) };
  }
  function perfilAbierto() {
    const pp = document.getElementById('profilePage');
    return !!(currentProfileUserId && pp && !pp.classList.contains('hidden'));
  }
  // Las herramientas de las tarjetas (destacar, editar, la calidad de ML que llega
  // después) repintan la vitrina; si el perfil está a la vista se repinta también,
  // en la misma pestaña. Antes la estrella del perfil quedaba vieja hasta volver
  // a entrar.
  function repintarPerfilSiVisible() {
    if (!perfilAbierto()) return;
    try { pintarPerfilPropiedades(); } catch (e) { console.warn('perfil:', e); }
  }

  async function showProfile(ui) {
    if (!ui) return;
    const pp = document.getElementById('profilePage');
    const llega = ui !== currentProfileUserId || pp.classList.contains('hidden');
    if (ui !== currentProfileUserId) _pfGrupo = 'activas';
    currentProfileUserId = ui;
    if (window.location.hash !== '#perfil/' + ui) window.location.hash = `perfil/${ui}`;
    document.getElementById('mainContent').classList.add('hidden');
    document.getElementById('adminPanel').classList.add('hidden');
    document.getElementById('crmPage').classList.add('hidden');
    document.getElementById('clientProfilePage')?.classList.add('hidden');
    pp.classList.remove('hidden');
    if (llega) window.scrollTo(0, 0);
    // Barra de abajo (celular): en el perfil propio queda marcada "Perfil". Si la
    // página se abrió directo en el perfil, la barra todavía no se cargó: se marca
    // cuando termina de cargar.
    const marcarBarra = () => {
      if (currentProfileUserId !== ui || !perfilAbierto() || uidVisible() !== ui) return;
      document.querySelectorAll('.bb-item').forEach(b => b.classList.remove('active'));
      document.getElementById('bbPerfil')?.classList.add('active');
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', marcarBarra, { once: true });
    else marcarBarra();
    // Se pinta enseguida con lo que haya (la copia de la vitrina trae nombre y
    // foto) y se completa cuando llega el perfil entero.
    let ud = allUsers[ui] || { name: (properties.find(p => p.ownerId === ui) || {}).ownerName || '', _cache: true };
    pintarPerfilAgente(ui, ud);
    pintarPerfilPropiedades();
    // _cache: datos mínimos de la copia de la vitrina (sin bio, redes ni correo).
    if (!allUsers[ui] || allUsers[ui]._cache) {
      try {
        // Visitante: el perfil público. Agente con sesión: el completo.
        let d;
        try { d = await db.collection(fuenteUsuarios()).doc(ui).get(); }
        catch (e1) { d = await db.collection('perfiles').doc(ui).get(); }
        if (d.exists) { ud = d.data(); allUsers[ui] = ud; }
      } catch (e) { /* se queda con lo que había */ }
      if (currentProfileUserId !== ui) return;     // se abrió otro perfil mientras tanto
      pintarPerfilAgente(ui, ud);
      pintarPerfilPropiedades();
    }
    pintarTestimoniosPerfil(ui, ud);
  }

  function pintarPerfilAgente(ui, ud) {
    const $ = (id) => document.getElementById(id);
    const q = pfQuienMira(ui);
    const nombre = ud.name || 'Agente';
    $('profileAvatar').innerHTML = safeUrl(ud.profilePhoto) ? `<img src="${safeUrl(ud.profilePhoto)}" alt="">` : mvEsc(nombre.trim().charAt(0).toUpperCase() || 'A');
    $('profileAvatarEdit').classList.toggle('hidden', !q.edita);
    let rol = (window.Rangos && Rangos.etiqueta(ud)) || '';
    if (!rol && (ud.email || '').toLowerCase() === ADMIN_EMAIL) rol = 'Dirección';
    $('profileRole').textContent = rol || 'Asesor inmobiliario';
    $('profileName').textContent = nombre;
    $('profileBio').textContent = ud.bio || '';
    $('profileBio').classList.toggle('hidden', !ud.bio);
    $('profileLocation').textContent = ud.location || 'Montevideo, Uruguay';
    const em = $('profileEmailWrap');
    if (ud.email) { em.href = 'mailto:' + ud.email; $('profileEmail').textContent = ud.email; }
    em.classList.toggle('hidden', !ud.email);
    // WhatsApp: el del agente; si no cargó uno, el de la inmobiliaria.
    const wa = $('btnContactWhatsapp');
    wa.href = `https://wa.me/${waNum(ud.whatsapp) || '59894029297'}?text=${encodeURIComponent(`Hola ${nombre}, vi tu perfil en MALAVE y me gustaría consultarte.`)}`;
    wa.classList.toggle('hidden', q.duenio);
    $('btnEditProfile').classList.toggle('hidden', !q.edita);
    $('profileSocialLinks').innerHTML = renderSocialLinks(ud);
    const sobre = ud.about || ud.bio || '';
    $('profileAboutText').innerHTML = sobre
      ? sobre.split(/\n+/).filter(Boolean).map(t => `<p>${mvEsc(t)}</p>`).join('')
      : `<p class="vacio">${q.duenio ? 'Todavía no escribiste nada. Contá tu experiencia desde «Editar perfil».' : 'Este agente todavía no agregó una descripción.'}</p>`;
  }

  function pintarPerfilPropiedades() {
    const ui = currentProfileUserId;
    if (!ui) return;
    const $ = (id) => document.getElementById(id);
    const ud = allUsers[ui] || {};
    const q = pfQuienMira(ui);
    const g = { activas: [], cerradas: [], baja: [] };
    const suyas = properties.filter(p => p.ownerId === ui);
    suyas.forEach(p => g[pfGrupoDe(p)].push(p));
    // Números del encabezado
    const n = (x) => Number(x || 0).toLocaleString('es-UY');
    $('profilePropertiesCount').textContent = n(g.activas.length);
    $('profileSalesCount').textContent = n(ud.salesCount != null && ud.salesCount !== '' ? Number(ud.salesCount) : g.cerradas.length);
    $('profileViewsCount').textContent = n(suyas.reduce((t, p) => t + (Number(p.views) || 0), 0));
    // Pestañas: Vendidas y alquiladas solo si hay; Dadas de baja, además, solo
    // para el dueño y la Dirección.
    $('pfNActivas').textContent = g.activas.length;
    $('pfNCerradas').textContent = g.cerradas.length;
    $('pfNBaja').textContent = g.baja.length;
    const tabs = $('pfTabs');
    const tC = tabs.querySelector('[data-g="cerradas"]'), tB = tabs.querySelector('[data-g="baja"]');
    tC.classList.toggle('hidden', !g.cerradas.length);
    tB.classList.toggle('hidden', !(q.gestiona && g.baja.length));
    if ((_pfGrupo === 'cerradas' && tC.classList.contains('hidden')) || (_pfGrupo === 'baja' && tB.classList.contains('hidden'))) _pfGrupo = 'activas';
    tabs.classList.toggle('hidden', tC.classList.contains('hidden') && tB.classList.contains('hidden'));
    tabs.querySelectorAll('button[data-g]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.g === _pfGrupo)));
    const nombre = String(ud.name || '').trim().split(/\s+/)[0];
    $('pfTitProps').textContent = q.duenio ? 'Mis propiedades' : (nombre ? `Propiedades de ${nombre}` : 'Propiedades');
    $('pfSubProps').textContent = _pfGrupo === 'activas' ? 'En venta y en alquiler hoy.'
      : _pfGrupo === 'cerradas' ? (q.duenio ? 'Las que ya vendiste o alquilaste.' : 'Operaciones que ya cerró con MALAVE.')
      : (q.duenio ? 'Fuera de circulación: solo las ven vos y la Dirección.' : 'Fuera de circulación: solo las ven el agente y la Dirección.');
    const lista = g[_pfGrupo];
    if (!lista.length) {
      $('profilePropertiesGrid').innerHTML = '<div class="pf-vacio"><i class="fas fa-house"></i>' + (_pfGrupo === 'activas'
        ? (q.duenio ? 'No tenés propiedades disponibles ahora.' : 'Por ahora no tiene propiedades disponibles.') +
          (g.cerradas.length ? (q.duenio ? ' Mirá las que ya vendiste o alquilaste.' : ' Mirá las que ya vendió o alquiló.') : '')
        : 'No hay propiedades acá.') + '</div>';
      return;
    }
    // Las mismas tarjetas del inicio, con todas sus herramientas.
    renderProperties(lista, 'profilePropertiesGrid');
  }
  function pfElegirPestania(e) {
    const b = e.target.closest('button[data-g]');
    if (!b || b.classList.contains('hidden')) return;
    _pfGrupo = b.dataset.g;
    pintarPerfilPropiedades();
  }

  // Testimonios: solo los reales y aprobados. Antes, si el agente no tenía
  // ninguno, aparecía uno de ejemplo ("Valeria G.") en todos los perfiles.
  function pintarTestimoniosPerfil(ui, ud) {
    const caja = document.getElementById('pfTestiLista');
    if (!caja) return;
    document.getElementById('pfTestiBtn').classList.toggle('hidden', pfQuienMira(ui).duenio);
    const ms = (v) => !v ? 0 : typeof v.toMillis === 'function' ? v.toMillis() : v.seconds ? v.seconds * 1000 : (Date.parse(v) || 0);
    const pintar = () => {
      if (currentProfileUserId !== ui) return;
      const nombre = String((ud && ud.name) || '').trim().split(/\s+/)[0] || 'este agente';
      const t = (_pfTesti.lista || []).slice(0, 4);
      caja.innerHTML = t.length
        ? t.map(x => `<div class="pf-t"><q>${mvEsc(x.text)}</q><div><b>${mvEsc(x.name || 'Cliente')}</b>${x.role ? ' · ' + mvEsc(x.role) : ''}</div></div>`).join('')
        : `<p class="pf-t-vacio">Todavía no hay testimonios. Si trabajaste con ${mvEsc(nombre)}, contá cómo te fue.</p>`;
    };
    if (_pfTesti.uid === ui && _pfTesti.lista) { pintar(); return; }
    _pfTesti = { uid: ui, lista: null };
    caja.innerHTML = '<p class="pf-t-vacio">Cargando…</p>';
    db.collection('testimonials').where('target', '==', 'agent').where('agentId', '==', ui).where('approved', '==', true).get()
      .then(s => { if (_pfTesti.uid !== ui) return; _pfTesti.lista = s.docs.map(d => d.data()).sort((a, b) => ms(b.createdAt) - ms(a.createdAt)); pintar(); })
      .catch(() => { if (_pfTesti.uid !== ui) return; _pfTesti.lista = []; pintar(); });
  }
  function pfDejarTestimonio() {
    const ud = allUsers[currentProfileUserId] || {};
    if (typeof window.abrirTestimonioModal === 'function') window.abrirTestimonioModal('agent', currentProfileUserId || '', ud.name || 'este agente');
  }

  // ===== Foto del perfil: encuadrarla (mover y acercar) =====
  // Antes la foto se subía tal cual y cada lugar la recortaba por el centro: la
  // cara quedaba cortada o muy abajo. Ahora el agente elige el encuadre y se sube
  // la foto ya recortada (cuadrada, 600×600), así se ve igual en el perfil, en
  // las tarjetas, en la barra de arriba y en el resto del sistema. Se guardan
  // también la original y el encuadre, para poder reajustarla sin volver a elegirla.
  const FOTO_LADO = 600;
  let _foto = null;      // { img, w, h, cx, cy, z, archivo, base } — cx/cy: punto de la foto que queda en el centro
  let _fotoPunteros = new Map(), _fotoGesto = null;
  function _fotoVista() { const el = document.getElementById('pfCrop'); return (el && el.clientWidth) || 300; }
  function _fotoEscala(f, S) { return Math.max(S / f.w, S / f.h) * f.z; }
  // Que el encuadre nunca se salga de la foto (sin bordes vacíos).
  function _fotoLimitar(f, S) {
    const e = _fotoEscala(f, S), mx = S / (2 * e * f.w), my = S / (2 * e * f.h);
    f.cx = Math.min(1 - mx, Math.max(mx, f.cx));
    f.cy = Math.min(1 - my, Math.max(my, f.cy));
  }
  function _fotoPintar() {
    const f = _foto, el = document.getElementById('pfCropImg');
    if (!f || !el) return;
    const S = _fotoVista();
    _fotoLimitar(f, S);
    const e = _fotoEscala(f, S);
    el.style.width = (f.w * e) + 'px';
    el.style.height = (f.h * e) + 'px';
    el.style.left = (S / 2 - f.cx * f.w * e) + 'px';
    el.style.top = (S / 2 - f.cy * f.h * e) + 'px';
  }
  function _fotoEstado(estado, texto) {
    const crop = document.getElementById('pfCrop');
    crop.classList.toggle('lista', estado === 'lista');
    document.getElementById('pfCropVacioTxt').textContent = texto || (estado === 'cargando' ? 'Cargando tu foto…' : 'Elegí una foto para empezar');
    document.getElementById('pfZoom').disabled = estado !== 'lista';
    document.getElementById('pfFotoGuardar').disabled = estado !== 'lista';
    document.getElementById('pfFotoOtraTxt').textContent = estado === 'lista' ? 'Elegir otra foto' : 'Elegir una foto';
  }
  function abrirAjusteFoto() {
    if (!currentUser || currentProfileUserId !== currentUser.uid) return;
    const ud = allUsers[currentUser.uid] || userProfile || {};
    _foto = null;
    _fotoEstado('cargando');
    openModal('fotoPerfilModal');
    _fotoPreparar();
    // Se parte de la original (si hay) para no recortar sobre un recorte.
    const base = safeUrl(ud.profilePhotoOriginal) || safeUrl(ud.profilePhoto);
    if (!base) { _fotoEstado('vacia'); return; }
    const img = new Image();
    img.crossOrigin = 'anonymous';    // para poder recortarla en el navegador
    img.onload = () => _fotoCargar(img, null, base, ud.profilePhotoOriginal === base ? ud.profilePhotoAjuste : null);
    // Si el servidor de fotos no deja leerla desde acá, se pide elegirla de nuevo.
    img.onerror = () => _fotoEstado('vacia', 'Para encuadrar tu foto actual, elegila de nuevo desde tu teléfono o tu compu.');
    img.src = base;
  }
  function cerrarAjusteFoto() {
    closeModal('fotoPerfilModal');
    if (_foto && _foto.archivo && _foto.img && /^blob:/.test(_foto.img.src)) URL.revokeObjectURL(_foto.img.src);
    _foto = null;
  }
  function pfFotoElegida(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (!/^image\//.test(file.type || 'image/')) { showToast('Eso no es una foto', 'Elegí una imagen JPG o PNG', 'fa-circle-exclamation'); return; }
    _fotoEstado('cargando', 'Abriendo la foto…');
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => _fotoCargar(img, file, null, null);
    img.onerror = () => { URL.revokeObjectURL(url); _fotoEstado('vacia', 'No se pudo abrir esa foto. Probá con otra (JPG o PNG).'); };
    img.src = url;
  }
  function _fotoCargar(img, archivo, base, ajuste) {
    if (!document.getElementById('fotoPerfilModal').classList.contains('active')) return;
    _foto = { img: img, w: img.naturalWidth || img.width, h: img.naturalHeight || img.height, cx: .5, cy: .5, z: 1, archivo: archivo, base: base };
    if (ajuste) {
      _foto.cx = Number(ajuste.cx) || .5; _foto.cy = Number(ajuste.cy) || .5;
      _foto.z = Math.min(4, Math.max(1, Number(ajuste.z) || 1));
    } else if (_foto.h > _foto.w * 1.1) {
      _foto.cy = .42;   // foto vertical: un poco más arriba, donde suele estar la cara
    }
    document.getElementById('pfCropImg').src = img.src;
    document.getElementById('pfZoom').value = _foto.z;
    _fotoEstado('lista');
    _fotoPintar();
  }
  function _fotoZoom(z, S) {
    if (!_foto) return;
    _foto.z = Math.min(4, Math.max(1, z));
    document.getElementById('pfZoom').value = _foto.z;
    _fotoPintar();
  }
  function pfZoomBarra(v) { _fotoZoom(Number(v) || 1); }
  function _fotoMover(dx, dy) {
    const f = _foto; if (!f) return;
    const e = _fotoEscala(f, _fotoVista());
    f.cx -= dx / (f.w * e);
    f.cy -= dy / (f.h * e);
    _fotoPintar();
  }
  // Arrastrar con el mouse o el dedo; con dos dedos, acercar o alejar.
  function _fotoPreparar() {
    const crop = document.getElementById('pfCrop');
    if (crop.dataset.listo) return;
    crop.dataset.listo = '1';
    crop.addEventListener('pointerdown', (e) => {
      if (!_foto) return;
      try { crop.setPointerCapture(e.pointerId); } catch (er) { /* puntero que ya no existe */ }
      _fotoPunteros.set(e.pointerId, { x: e.clientX, y: e.clientY });
      crop.classList.add('arrastrando');
      if (_fotoPunteros.size === 2) {
        const [p1, p2] = [..._fotoPunteros.values()];
        _fotoGesto = { d: Math.hypot(p1.x - p2.x, p1.y - p2.y) || 1, z: _foto.z };
      }
    });
    crop.addEventListener('pointermove', (e) => {
      const ant = _fotoPunteros.get(e.pointerId);
      if (!ant || !_foto) return;
      const act = { x: e.clientX, y: e.clientY };
      _fotoPunteros.set(e.pointerId, act);
      if (_fotoPunteros.size >= 2 && _fotoGesto) {
        const [p1, p2] = [..._fotoPunteros.values()];
        _fotoZoom(_fotoGesto.z * (Math.hypot(p1.x - p2.x, p1.y - p2.y) / _fotoGesto.d));
      } else {
        _fotoMover(act.x - ant.x, act.y - ant.y);
      }
    });
    const soltar = (e) => {
      _fotoPunteros.delete(e.pointerId);
      if (_fotoPunteros.size < 2) _fotoGesto = null;
      if (!_fotoPunteros.size) crop.classList.remove('arrastrando');
    };
    crop.addEventListener('pointerup', soltar);
    crop.addEventListener('pointercancel', soltar);
    crop.addEventListener('wheel', (e) => {
      if (!_foto) return;
      e.preventDefault();
      _fotoZoom(_foto.z * (e.deltaY < 0 ? 1.08 : 1 / 1.08));
    }, { passive: false });
    crop.addEventListener('keydown', (e) => {
      if (!_foto) return;
      const paso = 12, m = { ArrowLeft: [paso, 0], ArrowRight: [-paso, 0], ArrowUp: [0, paso], ArrowDown: [0, -paso] }[e.key];
      if (m) { e.preventDefault(); _fotoMover(m[0], m[1]); }
      else if (e.key === '+' || e.key === '=') { e.preventDefault(); _fotoZoom(_foto.z * 1.08); }
      else if (e.key === '-') { e.preventDefault(); _fotoZoom(_foto.z / 1.08); }
    });
    window.addEventListener('resize', () => { if (_foto) _fotoPintar(); });
  }
  function _fotoBlob(canvas, calidad) {
    return new Promise((ok, mal) => canvas.toBlob((b) => b ? ok(b) : mal(new Error('No se pudo preparar la foto')), 'image/jpeg', calidad));
  }
  // La original, achicada, para poder reencuadrar más adelante.
  function _fotoAchicar(img, max) {
    const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
    const k = Math.min(1, max / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.round(w * k); c.height = Math.round(h * k);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(img, 0, 0, c.width, c.height);
    return _fotoBlob(c, .86);
  }
  async function guardarAjusteFoto() {
    const f = _foto;
    if (!f || !currentUser) return;
    const btn = document.getElementById('pfFotoGuardar');
    btn.disabled = true;
    btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Guardando…';
    try {
      const S = _fotoVista();
      _fotoLimitar(f, S);
      const lado = S / _fotoEscala(f, S);                 // lado del recorte, en píxeles de la foto
      const c = document.createElement('canvas');
      c.width = c.height = FOTO_LADO;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, FOTO_LADO, FOTO_LADO);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(f.img, f.cx * f.w - lado / 2, f.cy * f.h - lado / 2, lado, lado, 0, 0, FOTO_LADO, FOTO_LADO);
      const recorte = await _fotoBlob(c, .9);
      const uid = currentUser.uid, ts = Date.now();
      let original = f.base || '';
      if (f.archivo) {
        const ro = await storage.ref(`users/${uid}/profile_orig_${ts}.jpg`).put(await _fotoAchicar(f.img, 1600), { contentType: 'image/jpeg' });
        original = await ro.ref.getDownloadURL();
      }
      const rr = await storage.ref(`users/${uid}/profile_${ts}.jpg`).put(recorte, { contentType: 'image/jpeg' });
      const url = await rr.ref.getDownloadURL();
      // Primero la foto, igual que siempre: es lo que importa.
      await db.collection('users').doc(uid).update({ profilePhoto: url });
      const nuevos = { profilePhoto: url };
      // Después la original y el encuadre, aparte: si las reglas no dejaran
      // guardar estos campos, la foto nueva ya quedó igual.
      try {
        const extra = { profilePhotoAjuste: { cx: +f.cx.toFixed(4), cy: +f.cy.toFixed(4), z: +f.z.toFixed(3) } };
        if (original) extra.profilePhotoOriginal = original;
        await db.collection('users').doc(uid).update(extra);
        Object.assign(nuevos, extra);
      } catch (e2) { console.warn('No se guardó el encuadre de la foto:', e2); }
      Object.assign(userProfile, nuevos);
      allUsers[uid] = Object.assign(allUsers[uid] || {}, nuevos);
      updateUI();
      cerrarAjusteFoto();
      if (perfilAbierto()) pintarPerfilAgente(uid, allUsers[uid]);
      refrescarVitrina();
      showToast('Foto actualizada', 'Ya se ve así en tu perfil y en tus propiedades', 'fa-check');
    } catch (err) {
      console.error('Foto del perfil:', err);
      showToast('No se pudo guardar la foto', (err && err.message) || 'Probá de nuevo', 'fa-circle-exclamation');
    }
    btn.disabled = !_foto;
    btn.innerHTML = '<i class="fas fa-check"></i> Guardar';
  }

  // Compartir el perfil: en el celular abre la ventana de compartir del teléfono;
  // en la compu (o con soloCopiar) copia el enlace.
  function compartirPerfilAgente(soloCopiar) {
    const u = allUsers[currentProfileUserId] || {};
    const url = getProfileLink(), nombre = u.name || 'este agente';
    if (!soloCopiar && navigator.share) {
      navigator.share({ title: nombre + ' | MALAVE', text: 'Mirá las propiedades de ' + nombre, url: url }).catch(() => {});
      return;
    }
    const ok = () => showToast('Enlace copiado', 'Ya lo podés pegar donde quieras', 'fa-link');
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(ok).catch(() => window.prompt('Copiá el enlace:', url));
    else window.prompt('Copiá el enlace:', url);
  }

  function showMyProfile() {
    const uid = uidVisible();
    if (uid) {
      showProfile(uid);
      document.getElementById('userDropdown')?.classList.remove('active')
    }
  }

  function getProfileLink() {
    return `${window.location.origin}${window.location.pathname}#perfil/${currentProfileUserId}`
  }

  function copyProfileLink() {
    navigator.clipboard.writeText(getProfileLink()).then(() => {
      showToast('Enlace copiado', 'El enlace ha sido copiado', 'fa-link')
    })
  }

  function shareProfileWhatsapp() {
    const u = allUsers[currentProfileUserId] || {
      name: 'este usuario'
    };
    window.open(`https://wa.me/?text=${encodeURIComponent(`Mira las propiedades de ${u.name}: ${getProfileLink()}`)}`, '_blank')
  }

  function contactAgentWhatsapp() {
    const u = allUsers[currentProfileUserId];
    if (!u || !u.whatsapp) return;
    const ph = waNum(u.whatsapp);
    window.open(`https://wa.me/${ph}?text=${encodeURIComponent(`Hola ${u.name||''}, vi tu perfil en MALAVE y me gustaría consultarte.`)}`, '_blank')
  }

  function handleHash() {
    const h = window.location.hash;
    if (h.startsWith('#perfil/')) {
      const uid = decodeURIComponent(h.replace('#perfil/', '').split(/[/?&]/)[0]);
      // showProfile pone este mismo hash: si ya está abierto, no se pinta dos veces.
      if (uid && !(uid === currentProfileUserId && perfilAbierto())) showProfile(uid);
    } else if (h.startsWith('#propiedad/')) {
      // Enlaces compartidos: van a la página dedicada, igual que todo lo demás.
      // (Se conserva la ruta vieja para que los links ya enviados sigan andando.)
      const pid = h.replace('#propiedad/', '');
      window.location.replace('propiedad.html?id=' + pid);
    } else if (perfilAbierto()) {
      // Se salió del perfil con "Atrás" o con un enlace del menú (#propiedades,
      // #contacto…): vuelve el inicio. Antes el perfil quedaba a la vista con la
      // dirección del inicio.
      document.getElementById('profilePage').classList.add('hidden');
      currentProfileUserId = null;
      document.getElementById('mainContent').classList.remove('hidden');
      document.querySelectorAll('.bb-item').forEach(b => b.classList.remove('active'));
      document.getElementById('bbInicio')?.classList.add('active');
      const destino = h.length > 1 ? document.getElementById(h.slice(1)) : null;
      if (destino) destino.scrollIntoView(); else window.scrollTo(0, 0);
    }
  }
  window.addEventListener('hashchange', handleHash);

  // Edit Profile
  // ===== Finanzas del agente en el menú (saldo a cobrar + puntos) =====
  // Lee los cierres CONFIRMADOS donde el usuario es el agente, calcula su comisión
  // (misma regla que el mapa de cierres) y los puntos de recompensa (1 por cada
  // US$100 de su ganancia). No duplica datos: es la misma fuente que ya existe.
  let _finBusy = false;
  // Última vez que se calcularon saldo y puntos del menú. Son cinco consultas
  // (propiedades, equipos, referidos, retiros...): antes se repetían cada vez que
  // se abría el menú. Ahora, a lo sumo una vez cada dos minutos.
  let _finUltima = 0;
  // Al volver a la página (la flecha atrás desde Recompensas, o desde otra
  // pestaña) pudo haber un canje o un cobro: la próxima vez que se abre el menú,
  // saldo y puntos se calculan de nuevo. Si el menú está abierto, ya mismo.
  function finanzasMenuVencidas() {
    _finUltima = 0;
    const side = document.getElementById('mvSide');
    if (currentUser && side && side.classList.contains('open')) cargarFinanzasMenu();
  }
  window.addEventListener('pageshow', (e) => { if (e.persisted) finanzasMenuVencidas(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') finanzasMenuVencidas(); });
  // ===== Cierres confirmados: una sola regla para toda la app =====
  // Un cierre suma (saldo, puntos, nivel, comisiones) cuando la Dirección confirmó
  // la firma en el Mapa de cierres. Además del cierre actual de la propiedad cuentan
  // los que pasaron al historial (cierresAnteriores: un alquiler que terminó, o una
  // operación que se reemplazó por otra), que el servidor guarda ya confirmados.
  // El cierre es del AGENTE que lo registró (cierre.agenteUid); el dueño de la
  // propiedad solo cuenta en los cierres viejos que no lo tienen. Es la misma
  // cuenta que hacen el servidor (puntos para canjear), Recompensas y Rentabilidad.
  function cierresConfirmadosDe(p) {
    const l = [], vistos = new Set();
    const sumar = (c) => {
      if (!c || typeof c !== 'object') return;
      const k = String(c.registradoEl || '');
      if (k && vistos.has(k)) return;        // la misma operación archivada dos veces cuenta una
      if (k) vistos.add(k);
      l.push(c);
    };
    if (p && p.cierreConfirmado === true) sumar(p.cierre);
    if (p && Array.isArray(p.cierresAnteriores)) p.cierresAnteriores.forEach(sumar);
    return l;
  }
  function agenteDelCierre(c, p) { return (c && c.agenteUid) || (p && p.ownerId) || ''; }
  // Propiedades con algún cierre confirmado: el actual o en el historial.
  async function propsConCierresConfirmados() {
    const [a, b] = await Promise.all([
      db.collection('properties').where('cierreConfirmado', '==', true).get(),
      db.collection('properties').where('tieneCierresAnteriores', '==', true).get().catch(() => null)
    ]);
    const m = new Map();
    a.forEach(d => m.set(d.id, Object.assign({ id: d.id }, d.data())));
    if (b) b.forEach(d => { if (!m.has(d.id)) m.set(d.id, Object.assign({ id: d.id }, d.data())); });
    return Array.from(m.values());
  }
  // Lo que le quedó al agente: la ganancia cargada en el cierre o, en los cierres
  // viejos que no la tienen, su % de la comisión de la inmobiliaria.
  function gananciaDelCierre(c, perfil) {
    if (c.gananciaAgente != null && c.gananciaAgente !== '' && isFinite(Number(c.gananciaAgente))) return Number(c.gananciaAgente);
    const precio = Number(c.precio) || 0;
    const comAg = (c.tipo === 'venta') ? precio * ((c.agencyPct != null ? Number(c.agencyPct) : 3) / 100) : precio * (c.agencyMonths != null ? Number(c.agencyMonths) : 1);
    const pct = (c.tipo === 'venta') ? Number((perfil || {}).commissionSale) : Number((perfil || {}).commissionRent);
    return pct ? comAg * pct / 100 : 0;
  }

  // Calcula el estado financiero de CUALQUIER agente (saldo USD/UYU y puntos).
  // Cierres propios + participaciones en equipo + referidos − retiros, MÁS los
  // ajustes manuales de la Dirección (correcciones auditables). Los puntos son
  // los que le quedan para canjear: ganados ± ajustes − canjes. Es la cuenta del
  // menú personal y del panel del agente que ve la Dirección. Recibe el uid y su
  // perfil (para las comisiones). Devuelve montos sin redondear; el que muestra
  // decide el formato.
  async function calcularFinanzasAgente(uid, perfil, cfg) {
    perfil = perfil || {};
    if (!cfg) { cfg = { puntosPor100: 1, dolarPesos: 40 }; try { const c = await db.collection('config').doc('recompensas').get(); if (c.exists) cfg = Object.assign(cfg, c.data()); } catch (e) {} }
    let sumUSD = 0, sumUYU = 0, pts = 0;
    const aUSD = (monto, moneda) => moneda === 'UYU' ? (cfg.dolarPesos > 0 ? monto / cfg.dolarPesos : 0) : monto;
    const porCien = Number(cfg.puntosPor100) || 1;
    const props = await propsConCierresConfirmados();

    // 1) Cierres propios (el agente del cierre) y 2) participaciones en equipo
    //    (cierres de otros donde este agente figura con un monto fijo).
    props.forEach(p => cierresConfirmadosDe(p).forEach(c => {
      const moneda = c.moneda === 'UYU' ? 'UYU' : 'USD';
      let monto = 0;
      if (agenteDelCierre(c, p) === uid) monto = gananciaDelCierre(c, perfil);
      else {
        const mia = (Array.isArray(c.participantes) ? c.participantes : []).find(x => x && x.uid === uid);
        monto = mia ? (Number(mia.monto) || 0) : 0;
      }
      if (!monto) return;
      if (moneda === 'UYU') sumUYU += monto; else sumUSD += monto;
      pts += Math.floor(aUSD(monto, moneda) / 100) * porCien;
    }));

    // EXPERIENCIA para el nivel: los cierres propios y la parte en los de equipo.
    // Los referidos no son facturación propia y los ajustes tampoco: no cuentan.
    const expUSD = sumUSD + aUSD(sumUYU, 'UYU');

    // 3) Referidos: este agente refirió a otros y cobra su % de lo que ganó cada
    //    uno en SUS cierres confirmados (los del agente del cierre).
    try {
      const refSnap = await db.collection('referidos').where('referrerUid', '==', uid).get();
      refSnap.docs.forEach(rd => {
        const refInfo = rd.data();
        const pctS = Number(refInfo.pctSale) || 0, pctR = Number(refInfo.pctRent) || 0;
        if (!pctS && !pctR) return;
        props.forEach(p => cierresConfirmadosDe(p).forEach(c => {
          if (agenteDelCierre(c, p) !== rd.id) return;
          const ganRef = (c.gananciaAgente != null && c.gananciaAgente !== '' && isFinite(Number(c.gananciaAgente))) ? Number(c.gananciaAgente) : 0;
          const rfPct = (c.tipo === 'venta') ? pctS : pctR;
          if (!ganRef || !rfPct) return;
          const miParte = ganRef * rfPct / 100;
          if (c.moneda === 'UYU') sumUYU += miParte; else sumUSD += miParte;
        }));
      });
    } catch (e) { console.warn('[finanzas agente] referidos', e && e.message); }

    // Guardar el bruto ganado (antes de retiros/ajustes) para mostrarlo desglosado
    const ganadoUSD = sumUSD, ganadoUYU = sumUYU, ganadoPts = pts;

    // 4) Ajustes manuales de la Dirección (correcciones auditables). Suman o restan
    //    a saldo y/o puntos según su signo. Cada uno guarda motivo, autor y fecha.
    let ajUSD = 0, ajUYU = 0, ajPts = 0;
    try {
      const aj = await db.collection('ajustesFinancieros').where('agenteUid', '==', uid).get();
      aj.forEach(d => {
        const a = d.data();
        ajUSD += Number(a.montoUSD) || 0;
        ajUYU += Number(a.montoUYU) || 0;
        ajPts += Number(a.puntos) || 0;
      });
    } catch (e) { console.warn('[finanzas agente] ajustes', e && e.message); }
    sumUSD += ajUSD; sumUYU += ajUYU; pts += ajPts;

    // 5) Canjes: los premios del catálogo y los destacados extra pagados con
    //    puntos salen del saldo de puntos (los rechazados se devuelven). Es la
    //    misma cuenta que Recompensas y que el servidor al cobrar un canje.
    let canjPts = 0;
    try {
      const cs = await db.collection('canjes').where('agenteUid', '==', uid).get();
      cs.forEach(d => {
        const c = d.data();
        if (c.status !== 'rechazado') canjPts += Number(c.costoPuntos) || 0;
      });
    } catch (e) { console.warn('[finanzas agente] canjes', e && e.message); }
    pts -= canjPts;

    // 6) Retiros: los pagados ya salieron y los pendientes/aprobados están
    //    comprometidos (bajan el saldo, no los puntos).
    let retUSD = 0, retUYU = 0;
    try {
      const rs = await db.collection('retiros').where('agenteUid', '==', uid).get();
      rs.forEach(d => {
        const r = d.data();
        if (r.status === 'pagado' || r.status === 'pendiente' || r.status === 'aprobado') {
          const m = Number(r.monto) || 0;
          if (r.moneda === 'UYU') retUYU += m; else retUSD += m;
        }
      });
    } catch (e) { console.warn('[finanzas agente] retiros', e && e.message); }
    sumUSD -= retUSD; sumUYU -= retUYU;
    sumUSD = Math.max(0, sumUSD); sumUYU = Math.max(0, sumUYU); pts = Math.max(0, pts);

    return { usd: sumUSD, uyu: sumUYU, pts, expUSD, ganadoUSD, ganadoUYU, ganadoPts, ajUSD, ajUYU, ajPts, canjPts, retUSD, retUYU, cfg };
  }

  async function cargarFinanzasMenu() {
    if (_finBusy || !currentUser || soyAsociado()) return;
    if (Date.now() - _finUltima < 120000) return;
    _finBusy = true;
    try {
      // La misma cuenta que ve la Dirección en el panel del agente: cierres
      // confirmados propios y en equipo, referidos, ajustes y retiros.
      const f = await calcularFinanzasAgente(currentUser.uid, userProfile);
      const usdEl = document.getElementById('mvFinUsd');
      const uyuEl = document.getElementById('mvFinUyu');
      const puntosEl = document.getElementById('mvFinPuntos');
      const rUsd = Math.round(f.usd), rUyu = Math.round(f.uyu);
      if (usdEl) usdEl.textContent = 'US$ ' + rUsd.toLocaleString('es-UY');
      if (uyuEl) {
        uyuEl.textContent = '$U ' + rUyu.toLocaleString('es-UY');
        // Mostrar la línea de pesos solo si hay saldo en pesos (evita "$U 0" al pedo).
        uyuEl.style.display = rUyu ? '' : 'none';
      }
      if (puntosEl) puntosEl.textContent = f.pts.toLocaleString('es-UY');
      pintarNivelMenu(f.expUSD);
      _finUltima = Date.now();
    } catch (e) {
      console.warn('[finanzas menú]', e && e.message);
      ['mvFinUsd','mvFinUyu','mvFinPuntos'].forEach(function(id){ var e=document.getElementById(id); if(e) e.textContent='—'; });
    } finally {
      _finBusy = false;
    }
  }

  // Cuenta usuarios pendientes de aprobación leyendo la colección directamente.
  // Es a prueba de fallos: no depende de la Cloud Function ni del push. Aunque la
  // notificación no llegue, el admin ve acá cuántos registros esperan aprobación.
  async function actualizarBadgePendientes() {
    try {
      const s = await db.collection('users').where('status', '==', 'pending').get();
      pintarBadgePendientes(s.size);
    } catch (e) { console.warn('[pendientes]', e && e.message); }
  }
  function pintarBadgePendientes(n) {
    ['mvPendBadge', 'mvPendBadgeTab'].forEach(id => {
      const badge = document.getElementById(id);
      if (!badge) return;
      badge.textContent = n;
      badge.style.display = n > 0 ? 'inline-flex' : 'none';
    });
  }

  function openEditProfileModal() {
    if (!currentUser || !userProfile) return;
    document.getElementById('editProfileError').classList.add('hidden');
    document.getElementById('editProfileSuccess').classList.add('hidden');
    document.getElementById('editName').value = userProfile.name || '';
    document.getElementById('editLocation').value = userProfile.location || '';
    document.getElementById('editBio').value = userProfile.bio || '';
    document.getElementById('editAbout').value = userProfile.about || '';
    document.getElementById('editWhatsapp').value = userProfile.whatsapp || '';
    document.getElementById('editInstagram').value = userProfile.instagram || '';
    document.getElementById('editFacebook').value = userProfile.facebook || '';
    document.getElementById('editLinkedin').value = userProfile.linkedin || '';
    document.getElementById('editTwitter').value = userProfile.twitter || '';
    document.getElementById('editTiktok').value = userProfile.tiktok || '';
    document.getElementById('editYoutube').value = userProfile.youtube || '';
    document.getElementById('editWebsite').value = userProfile.website || '';
    // Los datos de cobro ya no están acá: se cargan en Mis finanzas, en un lugar
    // privado que ven solo el agente y la Dirección.
    document.getElementById('userDropdown')?.classList.remove('active');
    openModal('editProfileModal')
  }

  async function handleSaveProfile(e) {
    e.preventDefault();
    if (!currentUser) return;
    const b = document.getElementById('editProfileBtn'),
      er = document.getElementById('editProfileError'),
      su = document.getElementById('editProfileSuccess');
    b.disabled = true;
    b.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Guardando...';
    er.classList.add('hidden');
    su.classList.add('hidden');
    try {
      const updateData = {
        name: document.getElementById('editName').value.trim(),
        location: document.getElementById('editLocation').value.trim(),
        bio: document.getElementById('editBio').value.trim(),
        about: document.getElementById('editAbout').value.trim(),
        whatsapp: document.getElementById('editWhatsapp').value.trim(),
        instagram: document.getElementById('editInstagram').value.trim(),
        facebook: document.getElementById('editFacebook').value.trim(),
        linkedin: document.getElementById('editLinkedin').value.trim(),
        twitter: document.getElementById('editTwitter').value.trim(),
        tiktok: document.getElementById('editTiktok').value.trim(),
        youtube: document.getElementById('editYoutube').value.trim(),
        website: document.getElementById('editWebsite').value.trim(),
        updatedAt: new Date().toISOString()
      };
      await db.collection('users').doc(currentUser.uid).update(updateData);
      Object.assign(userProfile, updateData);
      allUsers[currentUser.uid] = userProfile;
      updateUI();
      if (currentProfileUserId === currentUser.uid) {
        showProfile(currentUser.uid)
      }
      su.textContent = '¡Perfil actualizado correctamente!';
      su.classList.remove('hidden');
      showToast('Perfil actualizado', 'Tus datos han sido guardados', 'fa-check');
      setTimeout(() => closeModal('editProfileModal'), 1500)
    } catch (err) {
      console.error('Error updating profile:', err);
      er.textContent = 'Error al guardar: ' + err.message;
      er.classList.remove('hidden')
    } finally {
      b.disabled = false;
      b.innerHTML = '<i class="fas fa-save"></i> Guardar Cambios'
    }
  }

  // Abre la propiedad en su página dedicada.
  // En computadora, pestaña nueva (no perdés dónde estabas).
  // En celular, misma pestaña: así el gesto de "atrás" del teléfono te
  // devuelve a la app en vez de acumular pestañas en Safari.
  function openPropertyTab(id) {
    const url = 'propiedad.html?id=' + id;
    if (window.matchMedia('(max-width: 640px)').matches) { window.location.href = url; }
    else { window.open(url, '_blank'); }
  }

  // Abre el formulario de crear/editar propiedad en una pestaña nueva
  function openPropertyFormTab(id, clientId) {
    let url = 'propiedad-form.html';
    if (id) url += '?id=' + encodeURIComponent(id);
    else if (clientId) url += '?clientId=' + encodeURIComponent(clientId);
    window.open(url, '_blank');
  }

  // Detail View
  let visitsCache = null;
  const EVP_LAB = { visit:['visita','visitas'], meeting:['reunión','reuniones'], delivery:['entrega','entregas'], review:['revisión','revisiones'], other:['evento','eventos'] };
  const EVP_ICO = { visit:'home', meeting:'handshake', delivery:'box', review:'clipboard-check', other:'star' };
  async function getVisitsForProperty(id) {
    if (visitsCache === null) {
      try {
        const q = isAdminUser() ? db.collection('visits') : db.collection('visits').where('userId', '==', currentUser.uid);
        const s = await q.get();
        visitsCache = s.docs.map(d => d.data());
      } catch (e) { console.warn('No se pudieron cargar eventos:', e); visitsCache = []; }
    }
    return visitsCache.filter(v => v.propertyId === id);
  }
  async function renderPropEventCount(id) {
    let host = document.getElementById('detailEventStats');
    if (!host) {
      const feat = document.getElementById('detailFeatures');
      if (!feat || !feat.parentNode) return;
      host = document.createElement('div');
      host.id = 'detailEventStats';
      host.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;margin:14px 0';
      feat.parentNode.insertBefore(host, feat.nextSibling);
    }
    host.style.display = 'none';
    host.innerHTML = '';
    let evs = [];
    try { evs = await getVisitsForProperty(id); } catch (e) { return; }
    if (!evs.length) return;
    const counts = {};
    evs.forEach(v => { const t = v.eventType || 'other'; counts[t] = (counts[t] || 0) + 1; });
    const chips = ['visit','meeting','delivery','review','other'].filter(t => counts[t]).map(t => {
      const n = counts[t], lab = EVP_LAB[t] || ['evento','eventos'];
      return `<span style="background:#f3f4f6;color:#374151;font-size:.78rem;font-weight:600;padding:5px 11px;border-radius:20px;white-space:nowrap"><i class="fas fa-${EVP_ICO[t]||'star'}" style="color:var(--accent,#C9A227);margin-right:5px"></i>${n} ${n===1?lab[0]:lab[1]}</span>`;
    });
    host.innerHTML = `<span style="width:100%;font-size:.74rem;color:#9ca3af;font-weight:700;text-transform:uppercase;letter-spacing:.3px"><i class="fas fa-calendar-check"></i> Agenda de esta propiedad</span>` + chips.join('');
    host.style.display = 'flex';
  }
  // Qué propiedad generó la consulta, para Google Analytics (ver analytics.js).
  function datosMedicion(p) {
    return {
      propiedad_codigo: String((p.ficha || {}).PROPERTY_CODE || (p.features || {}).codigoInterno || p.id || '').slice(0, 100),
      propiedad_titulo: String(p.title || '').slice(0, 100)
    };
  }
  function contactWhatsapp(id) {
    const p = properties.find(pr => pr.id === id);
    if (!p) return;
    try { db.collection('properties').doc(id).update({ contactClicks: firebase.firestore.FieldValue.increment(1) }); } catch (e) {}
    p.contactClicks = (p.contactClicks || 0) + 1;
    if (typeof mvMedir === 'function') mvMedir('consulta_whatsapp', datosMedicion(p));
    const o = getOwnerInfo(p),
      ph = waNum(p.ownerWhatsapp || o.whatsapp || '59899000000'),
      m = `Hola, me interesa: ${p.title} - ${formatPrice(p.price,p.currency||'USD')} en ${getLocationString(p)}`;
    window.open(`https://wa.me/${ph}?text=${encodeURIComponent(m)}`, '_blank')
  }

  function showHome() {
    document.getElementById('mainContent').classList.remove('hidden');
    document.getElementById('adminPanel').classList.add('hidden');
    document.getElementById('profilePage').classList.add('hidden');
    document.getElementById('crmPage').classList.add('hidden');
    document.getElementById('clientProfilePage')?.classList.add('hidden');
    currentProfileUserId = null;
    window.location.hash = ''
  }
  // ===== (Cuentas y herramientas se movió a cuentas.html) =====

  // Admin
  function showAdmin() {
    if (!currentUser || !isAdminUser()) return;
    document.getElementById('mainContent').classList.add('hidden');
    document.getElementById('profilePage').classList.add('hidden');
    document.getElementById('crmPage').classList.add('hidden');
    document.getElementById('clientProfilePage')?.classList.add('hidden');
    document.getElementById('adminPanel').classList.remove('hidden');
    showAdminTab('bandeja')
  }
  // ===== Editor de datos del agente (solo admin) =====
  // El sitio público resuelve el nombre desde el perfil (getOwnerInfo prefiere
  // allUsers), así que ahí alcanza con editar users/{uid}. Pero clientes y
  // propiedades guardan COPIAS (createdByName / ownerName): al cambiar el
  // nombre, el guardado las propaga para que no queden nombres viejos en el CRM.
  // El email no se toca acá: es el usuario de ingreso y vive en Authentication.
  let _edAgenteUid = null;
  async function abrirEditorAgente(uid) {
    cerrarEditorAgente();
    let u = allUsers[uid];
    try { const d = await db.collection('users').doc(uid).get(); if (d.exists) u = { id: d.id, ...d.data() }; } catch (e) { /* uso la copia en memoria */ }
    if (!u) { showToast('No se encontró el perfil', '', 'fa-exclamation-triangle'); return; }
    _edAgenteUid = uid;
    const ov = document.createElement('div');
    ov.id = 'agenteEditorOverlay';
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(15,25,40,.55);z-index:3000;display:flex;align-items:center;justify-content:center;padding:16px';
    ov.addEventListener('click', (e) => { if (e.target === ov) cerrarEditorAgente(); });
    const lbl = 'display:block;font-size:.78rem;font-weight:600;color:var(--gray-600,#555);margin:0 0 4px';
    const inp = 'width:100%;padding:10px 12px;border:1px solid var(--gray-200,#e5e7eb);border-radius:10px;font-family:inherit;font-size:.9rem;margin-bottom:12px;box-sizing:border-box';
    ov.innerHTML = `<div style="background:#fff;border-radius:16px;max-width:420px;width:100%;padding:22px;box-shadow:0 20px 60px rgba(10,20,35,.35)">
      <h3 style="margin:0 0 4px;font-size:1.05rem;color:var(--primary,#16273f)"><i class="fas fa-pen" style="color:var(--accent,#C9A227)"></i> Editar agente</h3>
      <p style="margin:0 0 14px;font-size:.78rem;color:var(--gray-500,#8a93a0)">${mvEsc(u.email || '')} · el email es el usuario de ingreso y no se edita desde acá</p>
      <label style="${lbl}">Nombre y apellido</label>
      <input id="edAgNombre" type="text" value="${mvEsc(u.name || '')}" style="${inp}">
      <label style="${lbl}">WhatsApp</label>
      <input id="edAgWhatsapp" type="text" value="${mvEsc(u.whatsapp || '')}" placeholder="598 99 123 456" style="${inp}">
      <label style="${lbl}">Instagram (sin @)</label>
      <input id="edAgInstagram" type="text" value="${mvEsc(u.instagram || '')}" placeholder="usuario" style="${inp}">
      <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:6px">
        <button onclick="cerrarEditorAgente()" style="border:1px solid var(--gray-200,#e5e7eb);background:#fff;border-radius:10px;padding:9px 16px;font-family:inherit;font-size:.85rem;font-weight:600;color:var(--gray-600,#555);cursor:pointer">Cancelar</button>
        <button onclick="guardarEditorAgente()" style="border:none;background:var(--primary,#16273f);color:#fff;border-radius:10px;padding:9px 18px;font-family:inherit;font-size:.85rem;font-weight:600;cursor:pointer">Guardar</button>
      </div></div>`;
    document.body.appendChild(ov);
  }
  function cerrarEditorAgente() { const ov = document.getElementById('agenteEditorOverlay'); if (ov) ov.remove(); }
  async function guardarEditorAgente() {
    const uid = _edAgenteUid; if (!uid) return;
    const nombre = (document.getElementById('edAgNombre').value || '').trim();
    const whatsapp = (document.getElementById('edAgWhatsapp').value || '').trim();
    const instagram = (document.getElementById('edAgInstagram').value || '').trim().replace(/^@/, '');
    if (!nombre) { showToast('Falta el nombre', 'El agente necesita un nombre visible', 'fa-exclamation-triangle'); return; }
    const previo = (allUsers[uid] && allUsers[uid].name) || '';
    try {
      await db.collection('users').doc(uid).update({ name: nombre, whatsapp, instagram, updatedAt: new Date().toISOString() });
      // Propagar el nombre a las copias desnormalizadas (propiedades y clientes).
      // Escala actual: decenas de docs por agente, entra cómodo en un batch (tope 500).
      if (nombre !== previo) {
        const [ps, cs1, cs2] = await Promise.all([
          db.collection('properties').where('ownerId', '==', uid).get(),
          db.collection('clients').where('createdBy', '==', uid).get(),
          db.collection('clients').where('ownerId', '==', uid).get(),
        ]);
        const batch = db.batch();
        let ops = 0;
        ps.docs.forEach(d => { batch.update(d.ref, { ownerName: nombre }); ops++; });
        const vistos = {};
        cs1.docs.concat(cs2.docs).forEach(d => {
          if (vistos[d.id]) return; vistos[d.id] = true;
          const c = d.data(), upd = {};
          if (c.createdByName != null) upd.createdByName = nombre;
          if (c.ownerName != null) upd.ownerName = nombre;
          if (Object.keys(upd).length) { batch.update(d.ref, upd); ops++; }
        });
        if (ops) await batch.commit();
        properties.forEach(p => { if (p.ownerId === uid) p.ownerName = nombre; });
      }
      if (allUsers[uid]) Object.assign(allUsers[uid], { name: nombre, whatsapp, instagram });
      cerrarEditorAgente();
      const tabU = document.getElementById('tabUsers');
      if (tabU && tabU.classList.contains('active')) showAdminTab('users');
      showToast('Agente actualizado', nombre !== previo ? 'El nombre se propagó a sus propiedades y clientes' : '', 'fa-check');
    } catch (e) {
      console.error('No se pudo guardar el agente:', e);
      showToast('No se pudo guardar', (e && e.message) || '', 'fa-exclamation-triangle');
    }
  }

  // ===== Panel financiero del agente (solo admin) =====
  // Muestra el saldo (USD/UYU) y los puntos calculados, con el desglose (ganado −
  // retiros ± ajustes), el historial de ajustes, y un formulario para registrar
  // una corrección. Los ajustes NO sobrescriben nada: son movimientos que entran
  // en el mismo cálculo, con motivo/autor/fecha, así queda auditoría de todo.
  let _finAgenteUid = null;
  async function abrirFinanzasAgente(uid) {
    cerrarFinanzasAgente();
    let u = allUsers[uid];
    try { const d = await db.collection('users').doc(uid).get(); if (d.exists) u = { id: d.id, ...d.data() }; } catch (e) {}
    if (!u) { showToast('No se encontró el perfil', '', 'fa-exclamation-triangle'); return; }
    _finAgenteUid = uid;
    const ov = document.createElement('div');
    ov.id = 'finAgenteOverlay';
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(15,25,40,.55);z-index:3000;display:flex;align-items:center;justify-content:center;padding:16px';
    ov.addEventListener('click', e => { if (e.target === ov) cerrarFinanzasAgente(); });
    ov.innerHTML = `<div id="finAgenteBox" style="background:#fff;border-radius:16px;max-width:460px;width:100%;max-height:88vh;overflow-y:auto;box-shadow:0 20px 60px rgba(10,20,35,.35);padding:22px">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">
        <h3 style="margin:0;font-size:1.05rem;color:var(--primary,#16273f)"><i class="fas fa-wallet" style="color:var(--accent,#C9A227)"></i> ${mvEsc(u.name||'Agente')}</h3>
        <button onclick="cerrarFinanzasAgente()" style="border:none;background:var(--gray-100,#f1f5f9);width:30px;height:30px;border-radius:50%;cursor:pointer;color:var(--gray-500)"><i class="fas fa-times"></i></button>
      </div>
      <p style="font-size:.78rem;color:var(--gray-500,#8a93a0);margin:0 0 16px">${mvEsc(u.email||'')}</p>
      <div id="finAgenteBody"><div class="loading" style="padding:30px"><div class="spinner"></div></div></div>
    </div>`;
    document.body.appendChild(ov);
    await renderFinanzasAgente(uid, u);
  }
  function cerrarFinanzasAgente() { const o = document.getElementById('finAgenteOverlay'); if (o) o.remove(); }

  async function renderFinanzasAgente(uid, u) {
    const body = document.getElementById('finAgenteBody');
    if (!body) return;
    let f;
    try { f = await calcularFinanzasAgente(uid, u); }
    catch (e) { body.innerHTML = '<p style="color:var(--danger)">No se pudo calcular. ' + mvEsc((e&&e.message)||'') + '</p>'; return; }
    const vPunto = Number(f.cfg.valorPunto) || 0;
    const money = (n) => Math.round(n).toLocaleString('es-UY');
    // Historial de ajustes
    let ajustes = [];
    try { const aj = await db.collection('ajustesFinancieros').where('agenteUid','==',uid).get(); ajustes = aj.docs.map(d=>({id:d.id,...d.data()})).sort((a,b)=>(b.fecha||'').localeCompare(a.fecha||'')); } catch(e){}
    const histHtml = ajustes.length ? ajustes.map(a=>{
      const partes = [];
      if (a.montoUSD) partes.push((a.montoUSD>0?'+':'')+'US$ '+money(a.montoUSD));
      if (a.montoUYU) partes.push((a.montoUYU>0?'+':'')+'$U '+money(a.montoUYU));
      if (a.puntos) partes.push((a.puntos>0?'+':'')+a.puntos+' pts');
      return `<div style="padding:9px 0;border-bottom:1px solid var(--gray-100,#f1f5f9);font-size:.82rem"><div style="display:flex;justify-content:space-between;gap:8px"><b style="color:${(a.montoUSD||a.montoUYU||a.puntos)>=0?'#15803d':'#b91c1c'}">${partes.join(' · ')||'—'}</b><button onclick="borrarAjuste('${escJ(a.id)}','${escJ(uid)}')" style="border:none;background:transparent;color:var(--gray-400);cursor:pointer" title="Quitar ajuste"><i class="fas fa-times"></i></button></div><div style="color:var(--gray-500);margin-top:2px">${mvEsc(a.motivo||'Sin motivo')} · ${a.fecha?new Date(a.fecha).toLocaleDateString('es-UY'):''}</div></div>`;
    }).join('') : '<p style="font-size:.8rem;color:var(--gray-400);margin:4px 0">Sin ajustes registrados.</p>';

    body.innerHTML = `
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:8px">
        <div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:12px;padding:14px;text-align:center"><div style="font-size:1.35rem;font-weight:800;color:#15803d">US$ ${money(f.usd)}</div><div style="font-size:.72rem;color:#166534;margin-top:2px">Saldo a cobrar</div></div>
        <div style="background:#eff6ff;border:1px solid #bfdbfe;border-radius:12px;padding:14px;text-align:center"><div style="font-size:1.35rem;font-weight:800;color:#1d4ed8">$U ${money(f.uyu)}</div><div style="font-size:.72rem;color:#1e40af;margin-top:2px">Saldo a cobrar</div></div>
      </div>
      <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:12px;padding:12px 14px;text-align:center;margin-bottom:16px"><div style="font-size:1.25rem;font-weight:800;color:#b45309">${f.pts.toLocaleString('es-UY')} puntos</div>${vPunto?`<div style="font-size:.72rem;color:#92400e;margin-top:2px">≈ US$ ${money(f.pts*vPunto)}</div>`:''}</div>

      <div style="font-size:.72rem;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:var(--gray-400);margin-bottom:8px">Desglose</div>
      <div style="font-size:.82rem;color:var(--gray-600);line-height:1.9;margin-bottom:16px">
        <div style="display:flex;justify-content:space-between"><span>Ganado (cierres)</span><span>US$ ${money(f.ganadoUSD)} · $U ${money(f.ganadoUYU)}</span></div>
        ${(f.ajUSD||f.ajUYU||f.ajPts)?`<div style="display:flex;justify-content:space-between;color:#b45309"><span>Ajustes del admin</span><span>${f.ajUSD?(f.ajUSD>0?'+':'')+'US$ '+money(f.ajUSD):''} ${f.ajUYU?(f.ajUYU>0?'+':'')+'$U '+money(f.ajUYU):''} ${f.ajPts?(f.ajPts>0?'+':'')+f.ajPts+'pts':''}</span></div>`:''}
        <div style="display:flex;justify-content:space-between;color:#b91c1c"><span>Retiros</span><span>− US$ ${money(f.retUSD)} · $U ${money(f.retUYU)}</span></div>
        ${f.canjPts ? `<div style="display:flex;justify-content:space-between;color:#b91c1c"><span>Canjeados</span><span>− ${f.canjPts.toLocaleString('es-UY')} pts</span></div>` : ''}
      </div>

      <details style="margin-bottom:14px"><summary style="cursor:pointer;font-size:.82rem;font-weight:600;color:var(--gray-600)">Historial de ajustes (${ajustes.length})</summary><div style="margin-top:8px">${histHtml}</div></details>

      <div style="font-size:.72rem;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:var(--gray-400);margin-bottom:10px">Registrar ajuste / corrección</div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
        <input id="ajUSD" type="number" step="any" placeholder="USD (±)" style="padding:9px 11px;border:1px solid var(--gray-200,#e5e7eb);border-radius:9px;font-family:inherit;font-size:.85rem">
        <input id="ajUYU" type="number" step="any" placeholder="UYU (±)" style="padding:9px 11px;border:1px solid var(--gray-200,#e5e7eb);border-radius:9px;font-family:inherit;font-size:.85rem">
      </div>
      <input id="ajPts" type="number" step="1" placeholder="Puntos (±)" style="width:100%;padding:9px 11px;border:1px solid var(--gray-200,#e5e7eb);border-radius:9px;font-family:inherit;font-size:.85rem;margin-top:8px;box-sizing:border-box">
      <input id="ajMotivo" type="text" placeholder="Motivo (obligatorio)" style="width:100%;padding:9px 11px;border:1px solid var(--gray-200,#e5e7eb);border-radius:9px;font-family:inherit;font-size:.85rem;margin-top:8px;box-sizing:border-box">
      <p style="font-size:.72rem;color:var(--gray-400);margin:8px 0 12px">Usá números negativos para descontar. Ej: <b>-200</b> en USD para restar saldo. Los puntos y el dinero se ajustan por separado.</p>
      <button onclick="guardarAjuste('${escJ(uid)}')" style="width:100%;border:none;background:var(--primary,#16273f);color:#fff;border-radius:10px;padding:11px;font-family:inherit;font-size:.88rem;font-weight:600;cursor:pointer">Guardar ajuste</button>`;
  }

  async function guardarAjuste(uid) {
    const usd = Number(document.getElementById('ajUSD').value) || 0;
    const uyu = Number(document.getElementById('ajUYU').value) || 0;
    const pts = Math.round(Number(document.getElementById('ajPts').value) || 0);
    const motivo = (document.getElementById('ajMotivo').value || '').trim();
    if (!usd && !uyu && !pts) { showToast('Ingresá un monto o puntos', '', 'fa-exclamation-triangle'); return; }
    if (!motivo) { showToast('El motivo es obligatorio', 'Queda registrado para auditoría', 'fa-exclamation-triangle'); return; }
    try {
      await db.collection('ajustesFinancieros').add({
        agenteUid: uid, montoUSD: usd, montoUYU: uyu, puntos: pts, motivo,
        autor: (userProfile && userProfile.name) || (currentUser && currentUser.email) || 'Admin',
        autorUid: currentUser ? currentUser.uid : null, fecha: new Date().toISOString()
      });
      let u = allUsers[uid]; try { const d = await db.collection('users').doc(uid).get(); if (d.exists) u = {id:d.id,...d.data()}; } catch(e){}
      await renderFinanzasAgente(uid, u);
      showToast('Ajuste registrado', 'El saldo y los puntos se recalcularon', 'fa-check');
    } catch (e) { console.error('ajuste:', e); showToast('No se pudo guardar', (e&&e.message)||'', 'fa-exclamation-triangle'); }
  }
  async function borrarAjuste(ajId, uid) {
    if (!confirm('¿Quitar este ajuste? El saldo volverá a calcularse sin él.')) return;
    try {
      await db.collection('ajustesFinancieros').doc(ajId).delete();
      let u = allUsers[uid]; try { const d = await db.collection('users').doc(uid).get(); if (d.exists) u = {id:d.id,...d.data()}; } catch(e){}
      await renderFinanzasAgente(uid, u);
      showToast('Ajuste quitado', '', 'fa-check');
    } catch (e) { console.error(e); showToast('No se pudo quitar', '', 'fa-exclamation-triangle'); }
  }


  // ==========================================================================
  // BANDEJA DEL ADMIN
  // --------------------------------------------------------------------------
  // Ya existían 16 tipos de notificación funcionando, pero para saber qué te
  // espera hoy había que entrar pestaña por pestaña a ver si había algo. Acá se
  // junta todo lo que necesita una decisión, ordenado por urgencia.
  // ==========================================================================

  // Cada entrada define cómo se ve y a dónde lleva. `urgencia`: 0 alta, 1 media, 2 baja.
  const BANDEJA_TIPOS = {
    despublicar_confirmar: { urgencia:0, icono:'fa-circle-stop', accion:'Resolver', ir:n => abrirCampana() },
    ml_error:              { urgencia:0, icono:'fa-triangle-exclamation', accion:'Ver', ir:n => n.propertyId && openMLModal(n.propertyId, { portal: 'ml' }) },
    refresh_token:         { urgencia:0, icono:'fa-key', accion:'Reconectar', ir:() => abrirCampana() },
    authorization_code:    { urgencia:0, icono:'fa-key', accion:'Reconectar', ir:() => abrirCampana() },
    retiro:                { urgencia:0, icono:'fa-money-bill-transfer', accion:'Ver', ir:() => location.href='retiros-admin.html' },
    canje:                 { urgencia:1, icono:'fa-gift', accion:'Revisar', ir:() => location.href='recompensas.html#canjes' },
    admin_pendiente:       { urgencia:1, icono:'fa-user-clock', accion:'Aprobar', ir:() => showAdminTab('users') },
    new_user:              { urgencia:1, icono:'fa-user-plus', accion:'Aprobar', ir:() => showAdminTab('users') },
    ml_lead:               { urgencia:1, icono:'fa-comment-dots', accion:'Ver', ir:n => n.propertyId && openPropertyTab(n.propertyId) },
    consulta_infocasas:    { urgencia:1, icono:'fa-comment-dots', accion:'Ver', ir:n => n.propertyId && openPropertyTab(n.propertyId) },
    ficha_incompleta:      { urgencia:1, icono:'fa-clipboard-list', accion:'Completar', ir:n => n.propertyId && openPropertyFormTab(n.propertyId) },
    vencimiento_alquiler:  { urgencia:1, icono:'fa-calendar-xmark', accion:'Ver', ir:n => n.propertyId && openPropertyTab(n.propertyId) },
    crm_seguimiento:       { urgencia:2, icono:'fa-address-book', accion:'Ver', ir:() => location.href='clientes.html' },
    crm_pausa:             { urgencia:2, icono:'fa-circle-pause', accion:'Ver', ir:() => location.href='clientes.html' },
    crm_consultas:         { urgencia:1, icono:'fa-inbox', accion:'Responder', ir:() => location.href='clientes.html?vista=consultas' },
    baja_resuelta:         { urgencia:2, icono:'fa-circle-check', accion:'Ver', ir:() => abrirCampana() },
    retiro_estado:         { urgencia:2, icono:'fa-receipt', accion:'Ver', ir:() => location.href='retiros-admin.html' }
  };
  const BANDEJA_DEF = { urgencia:2, icono:'fa-bell', accion:'Ver', ir:() => abrirCampana() };

  function abrirCampana(){ abrirPanelNotif(); }

  // Cuenta lo que espera decisión, para el globito de la pestaña.
  function bandejaPendientes(){
    return (notifications || []).filter(n => !n.read);
  }
  function pintarContadorBandeja(){
    const el = document.getElementById('bandejaCount');
    if (!el) return;
    const n = bandejaPendientes().length;
    el.textContent = n ? `(${n})` : '';
  }

  async function renderBandeja(c){
    // Además de las notificaciones sin leer, se buscan las cosas que esperan
    // decisión aunque nadie haya generado un aviso: agentes sin aprobar,
    // tasaciones sin revisar y testimonios sin publicar.
    let extras = [];
    try {
      const [pend, testi] = await Promise.all([
        db.collection('users').where('status','==','pending').get(),
        db.collection('testimonials').where('approved','==',false).get()
      ]);
      if (pend.size) extras.push({ _sint:true, urgencia:1, icono:'fa-user-clock',
        titulo: `${pend.size} agente${pend.size===1?'':'s'} esperando aprobación`,
        sub: pend.docs.map(d => d.data().email || d.data().name).slice(0,3).join(' · '),
        accion:'Aprobar', ir:() => showAdminTab('users') });
      if (testi.size) extras.push({ _sint:true, urgencia:2, icono:'fa-comment-dots',
        titulo: `${testi.size} testimonio${testi.size===1?'':'s'} sin publicar`,
        sub:'Desde el sitio público', accion:'Revisar', ir:() => showAdminTab('sitio') });
    } catch(e){ console.warn('bandeja extras:', e); }

    const items = bandejaPendientes().map(n => {
      const t = BANDEJA_TIPOS[n.type] || BANDEJA_DEF;
      return { urgencia:t.urgencia, icono:t.icono, accion:t.accion,
        titulo: n.userName ? `${n.userName}${n.propertyTitle ? ' · ' + n.propertyTitle : ''}` : (n.propertyTitle || 'Aviso'),
        sub: (n.text || '').slice(0,110), fecha: n.createdAt, _n:n, ir:() => t.ir(n) };
    }).concat(extras);

    // Primero por urgencia, después lo más reciente.
    items.sort((a,b) => (a.urgencia - b.urgencia) || String(b.fecha||'').localeCompare(String(a.fecha||'')));

    if (!items.length){
      c.innerHTML = '<div class="empty-state"><i class="fas fa-circle-check" style="color:var(--success)"></i><h3>Todo al día</h3><p style="color:var(--gray-500)">No hay nada esperando una decisión tuya.</p></div>';
      pintarContadorBandeja();
      return;
    }
    const COLOR = ['alta','media','baja'];
    c.innerHTML = '<div class="bnd">' + items.map((x,i) => {
      return `<div class="bnd-row ${COLOR[x.urgencia]}">
          <span class="bnd-dot"></span>
          <i class="fas ${x.icono} bnd-ico"></i>
          <div class="bnd-txt">
            <b>${mvEsc(x.titulo)}</b>
            <span>${mvEsc(x.sub)}${x.fecha ? ' · ' + relTime(x.fecha) : ''}</span>
          </div>
          <button class="bnd-btn" onclick="bandejaIr(${i})">${mvEsc(x.accion)}</button>
        </div>`;
    }).join('') + '</div>';
    _bandejaItems = items;
    pintarContadorBandeja();
  }
  let _bandejaItems = [];
  function bandejaIr(i){
    const x = _bandejaItems[i];
    if (!x) return;
    // Se marca leída al resolverla: si no, la bandeja nunca se vacía.
    if (x._n && x._n.id){
      const datos = _datosLeida(x._n);
      db.collection('notifications').doc(x._n.id).update(datos).catch(()=>{});
      Object.assign(x._n, datos);
    }
    try { x.ir(); } catch(e){ console.warn('bandeja ir:', e); }
  }

  // Estilos de la bandeja
  (function(){
    if (document.getElementById('bndCss')) return;
    const st = document.createElement('style');
    st.id = 'bndCss';
    st.textContent = `
.sitio-sw{display:flex;gap:8px;margin-bottom:18px;flex-wrap:wrap}
.sitio-b{border:1px solid #dfe1e5;background:#fff;border-radius:10px;padding:9px 16px;font-family:inherit;font-size:.86rem;font-weight:600;color:#5b6472;cursor:pointer;display:inline-flex;align-items:center;gap:8px;transition:all .13s}
.sitio-b:hover{border-color:#16273f;color:#16273f}
.sitio-b.active{background:#16273f;color:#fff;border-color:#16273f}
@media(max-width:600px){.sitio-b{flex:1;justify-content:center;padding:10px 8px;font-size:.82rem}}
.eq-sec{display:flex;align-items:center;gap:9px;margin:22px 0 10px}
.eq-sec:first-child{margin-top:4px}
.eq-sec span{font-size:.7rem;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#8a8f96}
.eq-sec b{font-size:.7rem;font-weight:600;color:#a8adb4}
.eq-sec i{flex:1;height:1px;background:#e7eaef}
.user-card.pend{border-left:3px solid #C9A227}
.eq-cfg{background:#fff;border:1px solid #e7eaef;border-radius:14px;padding:16px 18px}
.eq-cfg p{font-size:.83rem;color:#8a8f96;margin:0 0 13px;line-height:1.5}
.eq-cfg-row{display:flex;align-items:center;gap:16px;flex-wrap:wrap}
.eq-cfg-row label{display:inline-flex;align-items:center;gap:8px;font-size:.86rem;font-weight:600;color:#16273f}
.eq-cfg-row input{width:76px;padding:8px 10px;border:1px solid #dfe1e5;border-radius:8px;font-family:inherit;font-size:.9rem}
@media(max-width:600px){.eq-cfg-row{gap:11px}.eq-cfg-row label{flex:1 1 100%}.eq-cfg-row button{width:100%}}
.bnd{background:#fff;border:1px solid #e7eaef;border-radius:14px;overflow:hidden}
.bnd-row{display:flex;align-items:center;gap:12px;padding:13px 16px;border-bottom:1px solid #f0f2f5}
.bnd-row:last-child{border-bottom:none}
.bnd-dot{width:7px;height:7px;border-radius:50%;flex:none}
.bnd-row.alta .bnd-dot{background:#dc2626}
.bnd-row.media .bnd-dot{background:#f59e0b}
.bnd-row.baja .bnd-dot{background:#94a3b8}
.bnd-ico{flex:none;width:30px;height:30px;border-radius:9px;background:#f4f6f9;color:#5b6472;display:flex;align-items:center;justify-content:center;font-size:.8rem}
.bnd-row.alta .bnd-ico{background:#fef2f2;color:#dc2626}
.bnd-txt{flex:1;min-width:0}
.bnd-txt b{display:block;font-size:.9rem;font-weight:600;color:#16273f;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bnd-txt span{display:block;font-size:.78rem;color:#8a8f96;line-height:1.4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bnd-btn{flex:none;border:1px solid #dfe1e5;background:#fff;border-radius:9px;padding:7px 14px;font-family:inherit;font-size:.82rem;font-weight:600;color:#16273f;cursor:pointer;transition:border-color .13s}
.bnd-btn:hover{border-color:#16273f}
@media(max-width:600px){
  .bnd-row{flex-wrap:wrap;padding:12px 13px;gap:9px}
  .bnd-txt{flex:1 1 calc(100% - 60px)}
  .bnd-txt b,.bnd-txt span{white-space:normal}
  .bnd-btn{flex:1 1 100%;padding:10px}
}`;
    document.head.appendChild(st);
  })();

  // Pinta una de las dos vistas del Sitio sin perder el selector de arriba.
  // Reusa las ramas que ya existían: se les pasa el contenedor interno.
  async function sitioVer(cual){
    document.getElementById('swTesti').classList.toggle('active', cual==='testimonials');
    document.getElementById('swSolic').classList.toggle('active', cual==='solicitudes');
    const body = document.getElementById('sitioBody');
    if (!body) return;
    body.innerHTML = '<div class="loading"><div class="spinner"></div></div>';
    _sitioDestino = body;
    try { await showAdminTab(cual); } finally { _sitioDestino = null; }
  }
  let _sitioDestino = null;

  // ===== Datos de cobro de los agentes (pestaña Comisiones) =====
  // Viven en "users/{uid}/privado/banco", que ven solo el agente y la Dirección
  // (ver CUENTAS BANCARIAS PRIVADAS en functions/index.js). Mientras no se haga
  // la mudanza, se muestran los que todavía estén en el perfil.
  async function leerCuentasAgentes(uids) {
    const bancos = {};
    await Promise.all(uids.map(uid => db.collection('users').doc(uid).collection('privado').doc('banco').get()
      .then(d => { if (d.exists && Array.isArray(d.data().cuentas)) bancos[uid] = d.data().cuentas; })
      .catch(() => { })));
    return bancos;
  }
  function cuentasDeAgente(u, bancos) {
    if (bancos[u._uid]) return bancos[u._uid];
    if (Array.isArray(u.cuentasBancarias)) return u.cuentasBancarias;
    if (u.bancoNombre || u.cuentaNumero) return [{ banco: u.bancoNombre, tipo: u.cuentaTipo, moneda: u.cuentaMoneda, numero: u.cuentaNumero, titular: u.cuentaTitular, ci: u.cuentaCI }];
    return [];
  }
  function htmlCobro(ctas) {
    if (!ctas.length) return `<div class="com-cobro falta"><i class="fas fa-circle-info"></i> Sin datos de cobro cargados</div>`;
    return ctas.map(c => {
      const linea = [c.banco, c.tipo, c.moneda ? (c.moneda === 'UYU' ? '$U' : 'US$') : '', c.numero ? ('Nº ' + c.numero) : '']
        .filter(Boolean).join(' · ');
      const tit = [c.titular, c.ci].filter(Boolean).join(' — ');
      return `<div class="com-cobro"><i class="fas fa-university"></i> ${mvEsc(linea)}${tit ? '<br><span class="com-cobro-tit">' + mvEsc(tit) + '</span>' : ''}</div>`;
    }).join('');
  }

  async function showAdminTab(tb) {
    document.querySelectorAll('.admin-tab').forEach(t => t.classList.remove('active'));
    // Varias ramas viven bajo una misma pestaña: pending y comisiones son parte
    // de Equipo, y testimonials/solicitudes son parte de Sitio.
    const PESTANA = { pending:'Users', comisiones:'Users', users:'Users',
      testimonials:'Sitio', solicitudes:'Sitio', sitio:'Sitio',
      bandeja:'Bandeja', revisiones:'Revisiones' };
    const idTab = 'tab' + (PESTANA[tb] || (tb.charAt(0).toUpperCase()+tb.slice(1)));
    const elTab = document.getElementById(idTab);
    if (elTab) elTab.classList.add('active');
    // Cuando la rama se llama desde el Sitio, escribe adentro de su contenedor
    // y no reemplaza el panel entero: si no, se perdería el selector.
    const c = _sitioDestino || document.getElementById('adminContent');
    if (!_sitioDestino) c.innerHTML = '<div class="loading"><div class="spinner"></div></div>';
    try {
      if (tb === 'bandeja') {
        await renderBandeja(c);
        return;
      } else if (tb === 'sitio') {
        // Testimonios y solicitudes juntos: los dos llegan del sitio público.
        // Antes eran dos pestañas, y al fusionarlas las solicitudes quedaban sin
        // acceso: acá se muestran las dos, con un selector arriba.
        c.innerHTML = `<div class="sitio-sw">
            <button class="sitio-b active" id="swTesti" onclick="sitioVer('testimonials')"><i class="fas fa-comment-dots"></i> Testimonios</button>
            <button class="sitio-b" id="swSolic" onclick="sitioVer('solicitudes')"><i class="fas fa-inbox"></i> Solicitudes de venta</button>
          </div><div id="sitioBody"></div>`;
        await sitioVer('testimonials');
        return;
      } else if (tb === 'pending') {
        console.log('Buscando usuarios pendientes...');
        const s = await db.collection('users').where('status', '==', 'pending').get();
        console.log('Encontrados:', s.docs.length);
        const us = s.docs.map(d => ({
          id: d.id,
          ...d.data()
        }));
        document.getElementById('pendingCount').textContent = us.length > 0 ? `(${us.length})` : '';
        c.innerHTML = us.length === 0 ? `<div class="empty-state"><i class="fas fa-check-circle" style="color:var(--success)"></i><h3>Sin pendientes</h3><p style="color:var(--gray-500);margin-top:8px">No hay usuarios esperando aprobación</p></div>` : us.map(u => `<div class="user-card"><div class="user-card-avatar"><i class="fas fa-user"></i></div><div class="user-card-info"><h4>${mvEsc(u.name||'Sin nombre')}</h4><p>${mvEsc(u.email||'')}</p><small>WhatsApp: ${mvEsc(u.whatsapp||'-')}</small><br><small style="color:var(--gray-400)">Registrado: ${u.createdAt?new Date(u.createdAt).toLocaleDateString('es-UY'):'N/A'}</small></div><div class="user-card-actions"><button class="btn-approve" onclick="approveUser('${escJ(u.id)}')"><i class="fas fa-check"></i> Aprobar</button><button class="btn-reject" onclick="rejectUser('${escJ(u.id)}')"><i class="fas fa-times"></i> Rechazar</button></div></div>`).join('')
      } else if (tb === 'users') {
        // ===== EQUIPO =====
        // Antes eran tres pestañas leyendo la misma colección: aprobar un agente
        // en una, verlo en otra, configurarle la comisión en una tercera. Es la
        // misma persona: una sola vista, con los pendientes arriba de todo.
        const s = await db.collection('users').get();
        const us = s.docs.map(d => ({ id: d.id, ...d.data() }));
        const pendientes = us.filter(u => u.status === 'pending');
        const equipo = us.filter(u => u.status !== 'pending')
          .sort((a,b) => ((a.email||'').toLowerCase()===ADMIN_EMAIL ? -1 : (b.email||'').toLowerCase()===ADMIN_EMAIL ? 1 : (a.name||'').localeCompare(b.name||'', 'es', {sensitivity:'base'})));
        document.getElementById('pendingCount').textContent = pendientes.length ? `(${pendientes.length})` : '';

        const tarjeta = (u) => `<div class="user-card"><div class="user-card-avatar">${u.profilePhoto?`<img src="${safeUrl(u.profilePhoto)}" alt="" loading="lazy">`:'<i class="fas fa-user"></i>'}</div><div class="user-card-info"><h4>${mvEsc(u.name||'Sin nombre')} ${(u.email||'').toLowerCase()===ADMIN_EMAIL?'<span class="admin-badge">Admin</span>':''}</h4><p>${mvEsc(u.email||'')}</p><small style="color:var(--gray-500)"><i class="fas fa-id-badge" style="color:var(--accent,#C9A227)"></i> ${mvEsc(u.role||'Asesor Inmobiliario')}</small>${u.commissionSale!=null||u.commissionRent!=null||u.commissionPct!=null?`<br><small style="color:#8a6d12"><i class="fas fa-percent"></i> Venta: ${u.commissionSale!=null?u.commissionSale:(u.commissionPct!=null?u.commissionPct:'—')}% · Alq: ${u.commissionRent!=null?u.commissionRent:(u.commissionPct!=null?u.commissionPct:'—')}%</small>`:'<br><small style="color:var(--gray-400)"><i class="fas fa-percent"></i> Sin comisión propia · usa la de la agencia</small>'}</div><div class="user-card-actions"><button class="btn-edit" onclick="abrirEditorAgente('${escJ(u.id)}')" title="Editar datos"><i class="fas fa-pen"></i></button><button class="btn-edit" onclick="abrirFinanzasAgente('${escJ(u.id)}')" title="Dinero y puntos"><i class="fas fa-wallet"></i></button><button class="btn-edit" onclick="openComisionAgente('${escJ(u.id)}')" title="Comisión"><i class="fas fa-percent"></i></button><button class="btn-edit" onclick="showProfile('${escJ(u.id)}')" title="Ver perfil"><i class="fas fa-eye"></i></button>${(u.email||'').toLowerCase()!==ADMIN_EMAIL?`<button class="btn-reject" onclick="deleteUser('${escJ(u.id)}')"><i class="fas fa-trash"></i></button>`:''}</div></div>`;

        // Los pendientes van primero y con sus propios botones: es lo único que
        // requiere una decisión, el resto es consulta.
        const bloquePend = pendientes.length ? `<div class="eq-sec"><span>Esperando aprobación</span><b>${pendientes.length}</b><i></i></div>` +
          pendientes.map(u => `<div class="user-card pend"><div class="user-card-avatar">${u.profilePhoto?`<img src="${safeUrl(u.profilePhoto)}" alt="" loading="lazy">`:'<i class="fas fa-user"></i>'}</div><div class="user-card-info"><h4>${mvEsc(u.name||'Sin nombre')}</h4><p>${mvEsc(u.email||'')}</p><small style="color:var(--gray-500)">${u.createdAt?'Solicitó el '+new Date(u.createdAt).toLocaleDateString('es-UY'):''}</small></div><div class="user-card-actions"><button class="btn-approve" onclick="approveUser('${escJ(u.id)}')"><i class="fas fa-check"></i> Aprobar</button><button class="btn-reject" onclick="rejectUser('${escJ(u.id)}')"><i class="fas fa-xmark"></i></button></div></div>`).join('') : '';

        const cfg = await db.collection('adminData').doc('comisiones').get().catch(() => null);
        const d = (cfg && cfg.exists) ? cfg.data() : {};
        // La configuración global vivía en su propia pestaña. Va al pie de Equipo:
        // es el valor por defecto de todos, así que se lee después de ver a quiénes aplica.
        const bloqueCfg = `<div class="eq-sec"><span>Comisión de la agencia</span><i></i></div>
          <div class="eq-cfg">
            <p>Se aplica a los agentes que no tengan una comisión propia configurada.</p>
            <div class="eq-cfg-row">
              <label>Venta <input type="number" id="cfgAgencyPctSale" value="${d.agencyPctSale != null ? d.agencyPctSale : 3}" step="0.1"> %</label>
              <label>Alquiler <input type="number" id="cfgAgencyMonthsRent" value="${d.agencyMonthsRent != null ? d.agencyMonthsRent : 1}" step="0.1"> meses</label>
              <button class="btn-edit" onclick="saveComisionesConfig()"><i class="fas fa-floppy-disk"></i> Guardar</button>
            </div>
          </div>`;

        c.innerHTML = bloquePend +
          (equipo.length ? `<div class="eq-sec"><span>Equipo</span><b>${equipo.length}</b><i></i></div>` + equipo.map(tarjeta).join('')
                         : '<div class="empty-state"><i class="fas fa-users"></i><h3>Sin usuarios</h3></div>') +
          bloqueCfg;
      } else if (tb === 'testimonials') {
        const s = await db.collection('testimonials').get();
        const ts = s.docs.map(d => ({ id: d.id, ...d.data() }));
        ts.sort((a,b) => (a.approved===b.approved) ? 0 : (a.approved ? 1 : -1));
        const pend = ts.filter(t => !t.approved);
        const pc = document.getElementById('testiPendCount'); if (pc) pc.textContent = pend.length ? `(${pend.length})` : '';
        if (ts.length === 0) {
          c.innerHTML = '<div class="empty-state"><i class="fas fa-comment-dots"></i><h3>Sin testimonios</h3><p style="color:var(--gray-500);margin-top:8px">Cuando un cliente deje un testimonio, aparecerá acá para que lo apruebes.</p></div>';
        } else {
          c.innerHTML = ts.map(t => {
            const donde = t.target === 'agent' ? `Perfil de ${t.agentName || 'agente'}` : 'Inicio';
            const estado = t.approved
              ? '<span style="color:var(--success)">✓ Publicado</span>'
              : '<span style="color:var(--gold,#C9A227)">⏳ Pendiente</span>';
            return `<div class="user-card"><div class="user-card-avatar"><i class="fas fa-quote-left"></i></div><div class="user-card-info"><h4>${mvEsc(t.name||'Anónimo')} ${t.role?`<small style="color:var(--gray-500);font-weight:normal">· ${mvEsc(t.role)}</small>`:''}</h4><p style="font-style:italic">"${mvEsc((t.text||'').slice(0,160))}${(t.text||'').length>160?'…':''}"</p><small style="color:var(--gray-400)"><i class="fas fa-map-pin"></i> ${mvEsc(donde)} · ${estado}</small></div><div class="user-card-actions">${!t.approved?`<button class="btn-approve" onclick="approveTestimonial('${escJ(t.id)}')" title="Aprobar y publicar"><i class="fas fa-check"></i></button>`:`<button class="btn-edit" onclick="unpublishTestimonial('${escJ(t.id)}')" title="Despublicar"><i class="fas fa-eye-slash"></i></button>`}<button class="btn-reject" onclick="deleteTestimonial('${escJ(t.id)}')" title="Eliminar"><i class="fas fa-trash"></i></button></div></div>`;
          }).join('');
        }
      } else if (tb === 'comisiones') {
        const [cfgSnap, refSnap, propsConf] = await Promise.all([
          db.collection('adminData').doc('comisionesConfig').get(),
          db.collection('referidos').get(),
          propsConCierresConfirmados()
        ]);
        const cfg = Object.assign({ agencyPctSale: 3, agencyMonthsRent: 1 }, cfgSnap.exists ? cfgSnap.data() : {});
        const refDocs = {};
        refSnap.docs.forEach(d => { refDocs[d.id] = d.data(); });
        // Cierres confirmados de cada agente: el del cierre (no el dueño de la
        // propiedad), incluidos los que pasaron al historial.
        const cierresPorAgente = {};
        propsConf.forEach(p => cierresConfirmadosDe(p).forEach(cc => {
          const ag = agenteDelCierre(cc, p);
          if (ag) (cierresPorAgente[ag] = cierresPorAgente[ag] || []).push(cc);
        }));
        const nom = uid => (allUsers[uid] && (allUsers[uid].name || allUsers[uid].email)) || 'Agente';
        const num = v => { const n = Number(v); return isNaN(n) ? 0 : n; };
        // Comisión de la inmobiliaria en UNA operación (base de toda la cadena).
        // Usa lo negociado en ese cierre; si el cierre no lo tiene, cae al valor por defecto.
        function comAgencia(cc) {
          const price = num(cc.precio);
          if (cc.tipo === 'venta') {
            const pct = (cc.agencyPct != null) ? num(cc.agencyPct) : num(cfg.agencyPctSale);
            return price * pct / 100;
          }
          const meses = (cc.agencyMonths != null) ? num(cc.agencyMonths) : num(cfg.agencyMonthsRent);
          return price * meses;
        }
        const addTo = (s, cc, monto) => { s[(cc.moneda === 'UYU') ? 'UYU' : 'USD'] += monto; };
        // Comisión que gana el AGENTE (su % de la comisión inmobiliaria)
        function comAgente(agenteUid) {
          const u = allUsers[agenteUid] || {}, s = { USD: 0, UYU: 0 };
          (cierresPorAgente[agenteUid] || []).forEach(cc => {
            const pct = (cc.tipo === 'venta') ? num(u.commissionSale) : num(u.commissionRent);
            if (pct) addTo(s, cc, comAgencia(cc) * pct / 100);
          });
          return s;
        }
        // Comisión que gana el REFERENTE (su % de la comisión del referido)
        function comReferente(referidoUid, refPctSale, refPctRent) {
          const u = allUsers[referidoUid] || {}, s = { USD: 0, UYU: 0 };
          (cierresPorAgente[referidoUid] || []).forEach(cc => {
            const agPct = (cc.tipo === 'venta') ? num(u.commissionSale) : num(u.commissionRent);
            const rfPct = (cc.tipo === 'venta') ? num(refPctSale) : num(refPctRent);
            if (agPct && rfPct) addTo(s, cc, comAgencia(cc) * agPct / 100 * rfPct / 100);
          });
          return s;
        }
        function fmtSums(s) {
          const parts = [];
          if (Math.round(s.USD)) parts.push('US$ ' + Math.round(s.USD).toLocaleString('es-UY'));
          if (Math.round(s.UYU)) parts.push('$U ' + Math.round(s.UYU).toLocaleString('es-UY'));
          return parts.length ? parts.join(' · ') : '—';
        }
        const agentes = Object.keys(allUsers)
          .filter(uid => (allUsers[uid].email || '').toLowerCase() !== ADMIN_EMAIL)
          .map(uid => Object.assign({ _uid: uid }, allUsers[uid]))
          .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
        const bancos = await leerCuentasAgentes(agentes.map(u => u._uid));

        let html = '';
        html += `<style>
          .com-kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:0 0 18px}
          @media(max-width:760px){.com-kpis{grid-template-columns:repeat(2,1fr)}}
          .com-kpi{background:#fff;border:1px solid #e9e6dd;border-radius:12px;padding:13px 15px}
          .com-kpi .n{font-size:1.55rem;font-weight:800;color:#16273f;line-height:1;font-variant-numeric:tabular-nums}
          .com-kpi .l{font-size:.7rem;text-transform:uppercase;letter-spacing:.05em;color:#94a3b8;font-weight:600;margin-top:5px}
          .com-kpi.good .n{color:#15803d}.com-kpi.warn .n{color:#C9A227}
          .com-sec{font-family:'Cormorant Garamond',serif;font-size:1.4rem;color:#16273f;margin:24px 0 12px;display:flex;align-items:center;gap:8px}
          .com-tools{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 14px}
          .com-search{flex:1;min-width:190px;position:relative}
          .com-search i{position:absolute;left:12px;top:50%;transform:translateY(-50%);color:#b6bcc6;font-size:.85rem}
          .com-search input{width:100%;padding:9px 12px 9px 32px;border:1px solid #e2ded3;border-radius:10px;font-family:inherit;font-size:.9rem;background:#fff}
          .com-search input:focus{outline:none;border-color:#C9A227;box-shadow:0 0 0 3px rgba(201,162,39,.13)}
          .com-chip{border:1px solid #e2ded3;background:#fff;border-radius:20px;padding:8px 15px;font-size:.82rem;font-weight:600;color:#6b7280;cursor:pointer;white-space:nowrap}
          .com-chip.on{background:#16273f;color:#fff;border-color:#16273f}
          .com-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:12px}
          @media(max-width:820px){.com-grid{grid-template-columns:1fr}}
          .com-agent{background:#fff;border:1px solid #e9e6dd;border-radius:14px;padding:13px 14px;display:flex;gap:12px;align-items:flex-start;transition:border-color .15s, box-shadow .15s}
          .com-agent:hover{border-color:#C9A227;box-shadow:0 3px 14px rgba(0,0,0,.05)}
          .com-agent.nocom{background:#fffdf4;border-color:#efe3bd}
          .com-av{width:46px;height:46px;border-radius:50%;overflow:hidden;flex:0 0 46px;background:#eef1f6;display:flex;align-items:center;justify-content:center;color:#9aa4b2}
          .com-av img{width:100%;height:100%;object-fit:cover}
          .com-body{flex:1;min-width:0}
          .com-name{font-weight:700;color:#16273f;font-size:.98rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
          .com-rank{font-size:.72rem;color:#9aa4b2;margin-top:1px}
          .com-pills{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}
          .com-pill{font-size:.72rem;font-weight:600;padding:3px 9px;border-radius:8px;background:#f2f0ea;color:#5b6472;display:inline-flex;align-items:center;gap:4px;max-width:100%;overflow:hidden;text-overflow:ellipsis}
          .com-pill.sale{background:#eef4ff;color:#2b5cae}.com-pill.rent{background:#eafaf0;color:#1b7a45}
          .com-pill.ref{background:#f7f1e2;color:#8a6d12}.com-pill.none{background:#fdf3d6;color:#8a6d12}
          .com-earn{font-size:.76rem;color:#15803d;font-weight:600;margin-top:7px}
          .com-cobro{font-size:.74rem;color:#5b6472;margin-top:6px;line-height:1.4;background:#f6f7f9;border-radius:8px;padding:6px 9px}
          .com-cobro i{color:#16273f;margin-right:4px}
          .com-cobro-tit{color:#8a94a2}
          .com-cobro.falta{background:#fdf3d6;color:#8a6d12}.com-cobro.falta i{color:#8a6d12}
          .com-edit{flex:0 0 auto;border:1px solid #dfe3ea;background:#fff;color:#16273f;border-radius:9px;padding:7px 11px;cursor:pointer;font-size:.85rem;align-self:center}
          .com-edit:hover{background:#16273f;color:#fff;border-color:#16273f}
          .com-refcard{background:#fff;border:1px solid #e9e6dd;border-radius:14px;padding:14px 16px;margin-bottom:10px}
          .com-refhead{display:flex;justify-content:space-between;align-items:center;gap:10px}
          .com-refhead b{color:#16273f;font-size:1rem}
          .com-refrow{display:flex;justify-content:space-between;gap:10px;padding:7px 0;border-top:1px solid #f0efe9;font-size:.85rem}
          .com-empty{background:#fff;border:1px dashed #dcd8cd;border-radius:12px;padding:22px;text-align:center;color:#9aa4b2;font-size:.9rem}
        </style>`;

        // ---- Config de la inmobiliaria (por defecto) ----
        html += `<div style="background:#0f1f33;color:#fff;border-radius:14px;padding:18px 20px;margin-bottom:18px"><div style="font-weight:600;margin-bottom:4px"><i class="fas fa-building" style="color:#C9A227"></i> Comisión de la inmobiliaria — por defecto</div><div style="font-size:.8rem;color:#aeb7c2;margin-bottom:14px">La comisión real se define <b>en cada cierre</b> (se negocia con el dueño). Esto es solo el valor por defecto para cierres que no tengan su propio dato.</div><div style="display:flex;gap:16px;flex-wrap:wrap;align-items:flex-end"><div><label style="font-size:.75rem;color:#aeb7c2;display:block;margin-bottom:5px">Venta (% del precio)</label><input id="cfgAgencyPctSale" type="number" min="0" max="100" step="0.1" value="${num(cfg.agencyPctSale)}" style="width:130px;padding:9px 11px;border:1px solid rgba(255,255,255,.2);border-radius:9px;background:rgba(255,255,255,.08);color:#fff;font-family:inherit"></div><div><label style="font-size:.75rem;color:#aeb7c2;display:block;margin-bottom:5px">Alquiler (meses de renta)</label><input id="cfgAgencyMonthsRent" type="number" min="0" step="0.1" value="${num(cfg.agencyMonthsRent)}" style="width:150px;padding:9px 11px;border:1px solid rgba(255,255,255,.2);border-radius:9px;background:rgba(255,255,255,.08);color:#fff;font-family:inherit"></div><button onclick="saveComisionesConfig()" style="padding:9px 18px;border-radius:9px;border:none;background:#C9A227;color:#0f1f33;font-family:inherit;font-weight:700;cursor:pointer">Guardar</button></div></div>`;

        // ---- KPIs ----
        const _conCom = agentes.filter(u => u.commissionSale != null || u.commissionRent != null).length;
        const _conRef = agentes.filter(u => refDocs[u._uid] && refDocs[u._uid].referrerUid).length;
        html += `<div class="com-kpis"><div class="com-kpi"><div class="n">${agentes.length}</div><div class="l">Agentes</div></div><div class="com-kpi good"><div class="n">${_conCom}</div><div class="l">Con comisión</div></div><div class="com-kpi ${_conCom < agentes.length ? 'warn' : ''}"><div class="n">${agentes.length - _conCom}</div><div class="l">Falta comisión</div></div><div class="com-kpi"><div class="n">${_conRef}</div><div class="l">Con referente</div></div></div>`;
        html += `<div style="margin-bottom:6px;color:#94a3b8;font-size:.82rem"><i class="fas fa-circle-info"></i> Cadena: <b>precio</b> → comisión inmobiliaria → <b>comisión del agente</b> (% de esa) → <b>comisión del referente</b> (% de la del agente). Sobre cierres <b>confirmados</b>.</div>`;

        // ---- Resumen de ganancias por referidos ----
        const porReferente = {};
        Object.keys(refDocs).forEach(refUid => {
          const r = refDocs[refUid];
          if (!r.referrerUid) return;
          (porReferente[r.referrerUid] = porReferente[r.referrerUid] || []).push({ uid: refUid, pctSale: r.pctSale, pctRent: r.pctRent });
        });
        const referentes = Object.keys(porReferente).map(refUid => {
          const total = { USD: 0, UYU: 0 };
          const hijos = porReferente[refUid].map(h => {
            const g = comReferente(h.uid, h.pctSale, h.pctRent);
            total.USD += g.USD; total.UYU += g.UYU;
            return Object.assign({}, h, { g });
          });
          return { refUid, hijos, total };
        }).sort((a, b) => (b.total.USD + b.total.UYU) - (a.total.USD + a.total.UYU));
        if (referentes.length) {
          html += '<div class="com-sec"><i class="fas fa-trophy" style="color:#C9A227"></i> Ganancias por referidos</div>';
          html += referentes.map(rf => {
            const rows = rf.hijos.map(h => `<div class="com-refrow"><span>${mvEsc(nom(h.uid))} <small style="color:#aab">· ${num(h.pctSale)}% / ${num(h.pctRent)}% de su comisión</small></span><span style="font-weight:600;color:#15803d">${fmtSums(h.g)}</span></div>`).join('');
            return `<div class="com-refcard"><div class="com-refhead"><b><i class="fas fa-user-tie" style="color:#C9A227"></i> ${mvEsc(nom(rf.refUid))}</b><span style="font-weight:700;color:#15803d">${fmtSums(rf.total)}</span></div><div style="font-size:.75rem;color:#9aa4b2;margin-top:2px">${rf.hijos.length} referido${rf.hijos.length === 1 ? '' : 's'}</div>${rows}</div>`;
          }).join('');
        }

        // ---- Comisión por agente ----
        html += '<div class="com-sec"><i class="fas fa-users" style="color:#C9A227"></i> Comisión por agente</div>';
        if (!agentes.length) {
          html += '<div class="empty-state"><i class="fas fa-users"></i><h3>Sin agentes</h3></div>';
        } else {
          html += `<div class="com-tools"><div class="com-search"><i class="fas fa-search"></i><input id="comSearch" type="text" placeholder="Buscar agente…" oninput="filtrarComisiones()"></div><button class="com-chip on" data-f="todos" onclick="setComFilter(this)">Todos</button><button class="com-chip" data-f="sincom" onclick="setComFilter(this)">Falta comisión</button><button class="com-chip" data-f="conref" onclick="setComFilter(this)">Con referente</button></div>`;
          html += '<div class="com-grid" id="comGrid">';
          html += agentes.map(u => {
            const r = refDocs[u._uid];
            const hasCom = (u.commissionSale != null || u.commissionRent != null);
            const hasRef = !!(r && r.referrerUid);
            const photo = u.profilePhoto ? `<img src="${safeUrl(u.profilePhoto)}" alt="" loading="lazy">` : '<i class="fas fa-user"></i>';
            const pills = hasCom
              ? `<span class="com-pill sale">Venta ${u.commissionSale != null ? u.commissionSale : 0}%</span><span class="com-pill rent">Alq ${u.commissionRent != null ? u.commissionRent : 0}%</span>`
              : '<span class="com-pill none"><i class="fas fa-triangle-exclamation"></i> Falta comisión</span>';
            const refPill = hasRef ? `<span class="com-pill ref" title="Gana ${num(r.pctSale)}% venta / ${num(r.pctRent)}% alquiler de su comisión"><i class="fas fa-user-tie"></i> ${mvEsc(nom(r.referrerUid))}</span>` : '';
            const ganado = comAgente(u._uid);
            const earn = (Math.round(ganado.USD) || Math.round(ganado.UYU)) ? `<div class="com-earn"><i class="fas fa-sack-dollar"></i> Ganó ${fmtSums(ganado)}</div>` : '';
            // Datos de cobro del agente (para que el admin transfiera): todas sus cuentas.
            const cobro = htmlCobro(cuentasDeAgente(u, bancos));
            const rank = u.role ? `<div class="com-rank">${mvEsc(u.role)}</div>` : '';
            return `<div class="com-agent ${hasCom ? '' : 'nocom'}" data-name="${mvEsc((u.name || '').toLowerCase())}" data-com="${hasCom ? 1 : 0}" data-ref="${hasRef ? 1 : 0}"><div class="com-av">${photo}</div><div class="com-body"><div class="com-name">${mvEsc(u.name || 'Sin nombre')}</div>${rank}<div class="com-pills">${pills}${refPill}</div>${earn}${cobro}</div><button class="com-edit" onclick="openComisionAgente('${escJ(u._uid)}')" title="Editar comisión y referente"><i class="fas fa-sliders-h"></i></button></div>`;
          }).join('');
          html += '<div class="com-empty" id="comEmpty" style="display:none;grid-column:1/-1">No hay agentes con ese filtro.</div>';
          html += '</div>';
        }
        c.innerHTML = html;
      } else if (tb === 'solicitudes') {
        try {
          const snap = await db.collection('leadsVenta').get();
          _solLeads = snap.docs.map(d => Object.assign({ id: d.id }, d.data()));
        } catch (e) {
          c.innerHTML = '<div class="empty-state"><i class="fas fa-lock"></i><h3>No se pudieron cargar las solicitudes</h3><p>' + mvEsc(e.code === 'permission-denied' ? 'Sin permiso para leer "leadsVenta" (regla de Firestore).' : (e.message || e)) + '</p></div>';
          return;
        }
        _solLeads.sort((a, b) => _solMs(b.createdAt) - _solMs(a.createdAt));
        _solFiltro = 'nuevo';
        c.innerHTML = `<style>
          .sol-countbar{background:#fffdf5;border:1px solid #eee6cf;border-left:4px solid #C9A227;border-radius:12px;padding:12px 16px;font-weight:700;display:flex;align-items:center;gap:9px;margin-bottom:14px;color:#9a7d12}
          .sol-countbar.none{border-left-color:#2ecc71;color:#27ae60;background:#fff;border-color:#e4e6ea}
          .sol-toolrow{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:16px}
          .sol-chips{display:flex;gap:6px;background:#fff;border:1px solid #e4e6ea;border-radius:12px;padding:4px;width:fit-content;flex-wrap:wrap}
          .sol-chip{border:none;background:transparent;cursor:pointer;border-radius:9px;padding:7px 14px;font-size:.85rem;font-weight:600;color:#666;font-family:inherit}
          .sol-chip.active{background:#16273f;color:#fff}
          .sol-refresh{border:1px solid #e4e6ea;background:#fff;color:#444;border-radius:10px;padding:8px 13px;cursor:pointer;font-family:inherit;font-size:.85rem;font-weight:600;display:inline-flex;align-items:center;gap:7px}
          .sol-card{background:#fff;border:1px solid #e4e6ea;border-radius:14px;padding:16px;margin-bottom:12px}
          .sol-h{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:12px}
          .sol-nombre{font-weight:700;font-size:1.05rem;color:#16273f}
          .sol-when{color:#999;font-size:.82rem}
          .sol-badge{margin-left:auto;font-size:.72rem;font-weight:700;padding:4px 10px;border-radius:20px}
          .sol-badge.nuevo{background:#fff4e0;color:#b9770f}
          .sol-badge.contactado{background:#e7f7ec;color:#1f9d54}
          .sol-badge.archivado{background:#eef0f3;color:#888}
          .sol-rows{display:flex;flex-direction:column;gap:7px}
          .sol-row{display:flex;gap:10px;font-size:.9rem;align-items:flex-start}
          .sol-row i{color:#C9A227;width:18px;text-align:center;margin-top:3px}
          .sol-row .lbl{color:#888;min-width:74px}
          .sol-row .val{color:#1c1c1c;flex:1}
          .sol-row a{color:#2e86de;text-decoration:none}
          .sol-msg{background:#f8f9fb;border:1px solid #e4e6ea;border-radius:10px;padding:10px 12px;font-size:.9rem;color:#444;margin-top:4px;line-height:1.5}
          .sol-f{display:flex;gap:8px;justify-content:flex-end;margin-top:14px;padding-top:12px;border-top:1px solid #e4e6ea;flex-wrap:wrap}
          .sol-act{border:none;cursor:pointer;border-radius:9px;padding:8px 13px;font-size:.83rem;font-weight:600;display:inline-flex;align-items:center;gap:6px;text-decoration:none;font-family:inherit}
          .sol-act.wa{background:#25d366;color:#fff}
          .sol-act.ok{background:#27ae60;color:#fff}
          .sol-act.arch{background:#eef0f3;color:#666}
          .sol-empty{text-align:center;color:#999;padding:40px 20px;background:#fff;border:1px solid #e4e6ea;border-radius:14px}
        </style>
        <div id="solCountBar" class="sol-countbar"></div>
        <div class="sol-toolrow">
          <div class="sol-chips">
            <button class="sol-chip active" id="solChip-nuevo" onclick="solSetFiltro('nuevo')">Nuevas</button>
            <button class="sol-chip" id="solChip-contactado" onclick="solSetFiltro('contactado')">Contactadas</button>
            <button class="sol-chip" id="solChip-archivado" onclick="solSetFiltro('archivado')">Archivadas</button>
            <button class="sol-chip" id="solChip-todos" onclick="solSetFiltro('todos')">Todas</button>
          </div>
          <button class="sol-refresh" onclick="showAdminTab('solicitudes')"><i class="fas fa-rotate-right"></i> Actualizar</button>
        </div>
        <div id="solLista"></div>`;
        solRender();
      } else if (tb === 'revisiones') {
        try {
          const q = await db.collection('users').get();
          _revRecords = [];
          q.docs.forEach(d => {
            const u = d.data();
            Object.keys(_REV_TIPOS).forEach(tipo => {
              _revToList(u[_REV_TIPOS[tipo].field]).forEach(rec => {
                _revRecords.push(Object.assign({}, rec, {
                  _uid: d.id, _field: _REV_TIPOS[tipo].field,
                  tipo: rec.tipo || tipo,
                  _agente: rec.agenteNombre || u.name || u.email || 'Agente'
                }));
              });
            });
          });
        } catch (e) {
          c.innerHTML = '<div class="empty-state"><i class="fas fa-triangle-exclamation"></i><h3>No se pudieron cargar las revisiones</h3><p>' + mvEsc(e.message || e) + '</p></div>';
          return;
        }
        _revRecords.sort((a, b) => String(b.fecha || '').localeCompare(String(a.fecha || '')));
        _revPage = 1; _revFTipo = 'todas'; _revFEstado = 'todas';
        c.innerHTML = `<style>
          .rev-toolrow{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:14px}
          .rev-filters{display:flex;gap:10px;flex-wrap:wrap}
          .rev-sel{position:relative}
          .rev-sel i.lead{position:absolute;left:13px;top:50%;transform:translateY(-50%);color:#6b7480;font-size:.8rem;pointer-events:none}
          .rev-sel i.caret{position:absolute;right:13px;top:50%;transform:translateY(-50%);color:#6b7480;font-size:.7rem;pointer-events:none}
          .rev-sel select{-webkit-appearance:none;appearance:none;border:1px solid #e7eaef;border-radius:12px;padding:10px 34px 10px 36px;font-size:.9rem;background:#fff;color:#3a4350;cursor:pointer;font-family:inherit;min-width:190px}
          .rev-btn{border:1px solid #e7eaef;background:#fff;color:#3a4350;cursor:pointer;border-radius:11px;padding:9px 14px;font-size:.86rem;font-weight:600;display:inline-flex;align-items:center;gap:8px;font-family:inherit}
          .rev-btn.danger{background:#fdecee;border-color:#f6d6da;color:#dc3545}
          .rev-banner{position:relative;overflow:hidden;border-radius:16px;padding:18px 22px;margin-bottom:16px;display:flex;align-items:center;gap:14px}
          .rev-banner.ok{background:#e8f7ee;border:1px solid #cdeed8}
          .rev-banner.alert{background:#fff6e3;border:1px solid #f4e2b8}
          .rev-banner .bic{width:38px;height:38px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:1.1rem;flex:0 0 auto;color:#fff}
          .rev-banner.ok .bic{background:#15a05a}
          .rev-banner.alert .bic{background:#C9A227}
          .rev-banner h3{font-size:1.02rem;font-weight:700;margin:0}
          .rev-banner.ok h3{color:#127a45}
          .rev-banner.alert h3{color:#b9770f}
          .rev-banner p{font-size:.85rem;color:#6b7480;margin:2px 0 0}
          .rev-banner .bart{position:absolute;right:18px;top:50%;transform:translateY(-50%);font-size:4rem;opacity:.12}
          .rev-banner.ok .bart{color:#15a05a}
          .rev-banner.alert .bart{color:#C9A227}
          .rev-card{background:#fff;border:1px solid #e7eaef;border-radius:16px;padding:16px 18px;margin-bottom:14px;box-shadow:0 1px 3px rgba(20,30,50,.04)}
          .rev-h{display:flex;align-items:center;gap:11px;flex-wrap:wrap}
          .rev-tipo{font-size:.76rem;font-weight:700;padding:5px 11px;border-radius:8px;display:inline-flex;align-items:center;gap:6px}
          .rev-who{font-weight:700;font-size:1rem;color:#1f2733}
          .rev-when{color:#9aa2ad;font-size:.82rem}
          .rev-badge{margin-left:auto;font-size:.74rem;font-weight:700;padding:5px 11px;border-radius:20px;display:inline-flex;align-items:center;gap:6px}
          .rev-badge.pend{background:#fff6e3;color:#b9770f}
          .rev-badge.ok{background:#e8f7ee;color:#127a45}
          .rev-kwrap{position:relative}
          .rev-kebab{background:none;border:none;cursor:pointer;color:#aab2bd;font-size:1rem;padding:6px 8px;border-radius:8px}
          .rev-kebab:hover{background:#f3f5f8;color:#1f2733}
          .rev-menu{position:absolute;right:0;top:34px;background:#fff;border:1px solid #e7eaef;border-radius:12px;box-shadow:0 10px 30px rgba(20,30,50,.14);padding:6px;min-width:190px;z-index:30;display:none}
          .rev-menu.open{display:block}
          .rev-menu button{width:100%;text-align:left;background:none;border:none;cursor:pointer;font-family:inherit;font-size:.86rem;color:#3a4350;padding:9px 11px;border-radius:8px;display:flex;align-items:center;gap:9px}
          .rev-menu button:hover{background:#f3f5f8}
          .rev-menu button.danger{color:#dc3545}
          .rev-metrics{display:grid;grid-template-columns:1.4fr 1fr 1fr 1fr;gap:8px;background:#f8fafb;border:1px solid #eef1f5;border-radius:13px;padding:13px 15px;margin-top:14px}
          .rev-metric .lbl{font-size:.66rem;text-transform:uppercase;letter-spacing:.6px;color:#9aa2ad;font-weight:700}
          .rev-metric .val{font-size:1rem;font-weight:700;color:#1f2733;margin-top:5px}
          .rev-metric.big .val{font-size:1.45rem;font-weight:800;color:#15a05a}
          .rev-metric.unc .val{color:#15a05a}
          .rev-feats{display:flex;flex-wrap:wrap;gap:10px 24px;padding:13px 4px;border-bottom:1px solid #e7eaef;margin-top:4px}
          .rev-feat{display:flex;align-items:center;gap:10px}
          .rev-feat .fic{width:30px;height:30px;border-radius:9px;background:#f0f3f7;color:#5a6470;display:flex;align-items:center;justify-content:center;font-size:.8rem;flex:0 0 auto}
          .rev-feat b{font-size:.9rem;font-weight:700;display:block;line-height:1.1}
          .rev-feat small{font-size:.72rem;color:#9aa2ad}
          .rev-dets{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:12px 18px;padding:14px 4px 4px}
          .rev-det .dl{font-size:.72rem;color:#9aa2ad;font-weight:600;margin-bottom:3px}
          .rev-det .dv{font-size:.9rem;font-weight:600;color:#1f2733}
          .rev-stars i{font-size:.78rem;color:#e2c45a}
          .rev-stars i.off{color:#dfe3e9}
          .rev-more{display:none;margin-top:13px;padding-top:13px;border-top:1px dashed #e7eaef}
          .rev-more.open{display:block}
          .rev-kvgrid{display:grid;grid-template-columns:1fr 1fr;gap:16px}
          .rev-kvg h4{font-size:.7rem;text-transform:uppercase;letter-spacing:.5px;color:#9aa2ad;margin:0 0 7px}
          .rev-kv{display:flex;justify-content:space-between;gap:12px;padding:5px 0;border-bottom:1px dashed #eef1f5;font-size:.85rem}
          .rev-kv span{color:#7c848f}
          .rev-kv b{color:#1f2733;text-align:right}
          .rev-f{display:flex;align-items:center;gap:10px;margin-top:15px;padding-top:13px;border-top:1px solid #e7eaef;flex-wrap:wrap}
          .rev-lnk{display:inline-flex;align-items:center;gap:8px;border-radius:10px;padding:9px 14px;font-size:.85rem;font-weight:600;cursor:pointer;text-decoration:none;border:1px solid transparent;font-family:inherit;background:#fff}
          .rev-lnk.green{background:#e8f7ee;color:#127a45}
          .rev-lnk.ghost{border-color:#e7eaef;color:#3a4350}
          .rev-lnk.disabled{opacity:.5;cursor:not-allowed}
          /* Rechazada: tercer estado, con el motivo a la vista. */
.rev-badge.bad{background:#fee2e2;color:#991b1b}
.rev-rechazo{display:flex;align-items:flex-start;gap:9px;background:#fef2f2;border:1px solid #fecaca;border-radius:11px;padding:11px 13px;margin-top:12px;font-size:.85rem;color:#991b1b;line-height:1.45}
.rev-rechazo i{margin-top:2px;flex:none}
.rev-rechazar{background:#fff;color:#c0392b;border:1px solid #f5c6c0;cursor:pointer;border-radius:10px;padding:9px 14px;font-size:.85rem;font-weight:600;display:inline-flex;align-items:center;gap:7px;transition:background .13s}
.rev-rechazar:hover{background:#fef2f2}
/* ===== Compacto en celular =====
   La tarjeta ocupaba una pantalla entera: cuatro métricas apiladas, cinco
   características y siete detalles, todo a lo ancho. */
@media(max-width:680px){
  .rev-card{padding:13px 14px;border-radius:13px;margin-bottom:11px}
  .rev-metrics{padding:11px 12px;gap:6px}
  .rev-feats{gap:8px 14px;padding:11px 2px}
  .rev-dets{grid-template-columns:1fr 1fr;gap:9px 12px;padding:11px 2px 2px}
  .rev-f{flex-wrap:wrap;gap:7px}
  .rev-f .rev-lnk,.rev-f .rev-mark,.rev-f .rev-rechazar{flex:1 1 calc(50% - 4px);justify-content:center;padding:10px 8px;font-size:.82rem}
  .rev-trash{flex:none}
  /* El menú se abría encima del valor estimado, que es el dato principal. */
  .rev-menu{right:0;left:auto;max-width:min(84vw,260px)}
}
.rev-mark{background:#15a05a;color:#fff;border:none;cursor:pointer;border-radius:10px;padding:9px 14px;font-size:.85rem;font-weight:600;display:inline-flex;align-items:center;gap:7px;font-family:inherit}
          .rev-trash{margin-left:auto;background:#fdecee;color:#dc3545;border:1px solid #f6d6da;cursor:pointer;border-radius:10px;width:38px;height:38px;display:inline-flex;align-items:center;justify-content:center}
          .rev-pager{display:flex;justify-content:center;align-items:center;gap:7px;margin-top:20px;flex-wrap:wrap}
          .rev-pg{min-width:38px;height:38px;border-radius:10px;border:1px solid #e7eaef;background:#fff;color:#3a4350;cursor:pointer;font-size:.88rem;font-weight:600;font-family:inherit;display:inline-flex;align-items:center;justify-content:center;padding:0 10px}
          .rev-pg.active{background:#15a05a;color:#fff;border-color:#15a05a}
          .rev-pg:disabled{opacity:.4;cursor:not-allowed}
          .rev-pg.dots{border:none;background:none;cursor:default}
          .rev-empty{text-align:center;color:#9aa2ad;padding:42px 20px;background:#fff;border:1px solid #e7eaef;border-radius:16px}
          .rev-empty i{font-size:1.6rem;display:block;margin-bottom:10px;color:#ccd2da}
          @media(max-width:680px){.rev-metrics{grid-template-columns:1fr 1fr}.rev-metric.big{grid-column:1/-1}.rev-kvgrid{grid-template-columns:1fr}}
        </style>
        <div class="rev-toolrow">
          <div class="rev-filters">
            <div class="rev-sel"><i class="fas fa-filter lead"></i><select id="revFTipo" onchange="revSetFiltro('tipo', this.value)"><option value="todas">Todos los tipos</option><option value="tasacion">Tasaciones</option><option value="gastos">Gastos y comisiones</option><option value="terreno">Cálculo de terrenos</option></select><i class="fas fa-chevron-down caret"></i></div>
            <div class="rev-sel"><i class="fas fa-list-check lead"></i><select id="revFEstado" onchange="revSetFiltro('estado', this.value)"><option value="todas">Todos</option><option value="pend">Sin revisar</option><option value="rev">Revisadas</option></select><i class="fas fa-chevron-down caret"></i></div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="rev-btn" onclick="showAdminTab('revisiones')"><i class="fas fa-rotate-right"></i> Actualizar</button>
            <button class="rev-btn danger" onclick="revLimpiarRevisadas()"><i class="fas fa-trash-can"></i> Limpiar revisadas</button>
          </div>
        </div>
        <div id="revBanner"></div>
        <div id="revList"></div>
        <div id="revPager" class="rev-pager"></div>`;
        revRender();
      }
    } catch (err) {
      console.error('Error panel admin:', err);
      c.innerHTML = `<div class="empty-state"><i class="fas fa-exclamation-triangle" style="color:var(--danger)"></i><h3>Error al cargar</h3><p style="color:var(--gray-500);margin-top:8px">${err.message}</p></div>`
    }
  }

  // ===== Comisiones (solo admin): config de la inmobiliaria + comisión y referente por agente =====
  async function saveComisionesConfig() {
    if (!isAdminUser()) return;
    const agencyPctSale = parseFloat(document.getElementById('cfgAgencyPctSale').value) || 0;
    const agencyMonthsRent = parseFloat(document.getElementById('cfgAgencyMonthsRent').value) || 0;
    try {
      await db.collection('adminData').doc('comisionesConfig').set({ agencyPctSale, agencyMonthsRent, updatedAt: new Date().toISOString() }, { merge: true });
      showToast('Guardado', 'Comisión de la inmobiliaria actualizada.', 'fa-check');
      showAdminTab('comisiones');
    } catch (e) {
      showToast('Error', 'No se pudo guardar: ' + (e.message || e), 'fa-triangle-exclamation');
    }
  }

  function setComFilter(el){
    const chips = el.parentElement.querySelectorAll('.com-chip');
    chips.forEach(x => x.classList.toggle('on', x === el));
    filtrarComisiones();
  }
  function filtrarComisiones(){
    const inp = document.getElementById('comSearch');
    const s = (inp ? inp.value : '').toLowerCase().trim();
    const chip = document.querySelector('.com-chip.on');
    const f = chip ? chip.getAttribute('data-f') : 'todos';
    let visibles = 0;
    document.querySelectorAll('.com-agent').forEach(el => {
      const name = el.getAttribute('data-name') || '';
      const hasCom = el.getAttribute('data-com') === '1';
      const hasRef = el.getAttribute('data-ref') === '1';
      let ok = name.indexOf(s) !== -1;
      if (ok && f === 'sincom') ok = !hasCom;
      if (ok && f === 'conref') ok = hasRef;
      el.style.display = ok ? '' : 'none';
      if (ok) visibles++;
    });
    const em = document.getElementById('comEmpty');
    if (em) em.style.display = visibles ? 'none' : 'block';
  }

  // ===== Panel admin: Solicitudes de venta (leadsVenta) =====
  let _solLeads = [], _solFiltro = 'nuevo';
  const _SOL_TIPO_LBL = { casa: 'Casa', apartamento: 'Apartamento', terreno: 'Terreno', local: 'Local', oficina: 'Oficina', galpon: 'Galpón', campo: 'Campo', otro: 'Otro' };
  function _solMs(v) { if (!v) return 0; if (typeof v === 'object' && typeof v.toDate === 'function') return v.toDate().getTime(); if (typeof v === 'object' && v.seconds) return v.seconds * 1000; const d = new Date(v); return isNaN(d.getTime()) ? 0 : d.getTime(); }
  function _solFecha(v) { const ms = _solMs(v); return ms ? new Date(ms).toLocaleString('es-UY', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : ''; }
  function _solWa(tel) { let d = String(tel || '').replace(/\D/g, ''); if (!d) return ''; if (d.indexOf('598') === 0) return d; if (d.charAt(0) === '0') d = d.slice(1); if (d.length <= 9) return '598' + d; return d; }
  function _solCard(l) {
    const est = l.estado || 'nuevo';
    const wa = _solWa(l.telefono);
    let rows = '<div class="sol-row"><i class="fas fa-phone"></i><span class="lbl">Teléfono</span><span class="val">' + mvEsc(l.telefono || '—') + '</span></div>';
    if (l.email) rows += '<div class="sol-row"><i class="fas fa-envelope"></i><span class="lbl">Email</span><span class="val"><a href="mailto:' + mvEsc(l.email) + '">' + mvEsc(l.email) + '</a></span></div>';
    if (l.tipo) rows += '<div class="sol-row"><i class="fas fa-building"></i><span class="lbl">Quiere</span><span class="val">' + mvEsc(_SOL_TIPO_LBL[l.tipo] || l.tipo) + '</span></div>';
    if (l.zona) rows += '<div class="sol-row"><i class="fas fa-location-dot"></i><span class="lbl">Zona</span><span class="val">' + mvEsc(l.zona) + '</span></div>';
    if (l.mensaje) rows += '<div class="sol-row"><i class="fas fa-comment"></i><span class="lbl">Mensaje</span><span class="val"><div class="sol-msg">' + mvEsc(l.mensaje) + '</div></span></div>';
    let foot = '';
    if (wa) foot += '<a class="sol-act wa" href="https://wa.me/' + wa + '" target="_blank" rel="noopener"><i class="fab fa-whatsapp"></i> WhatsApp</a>';
    if (est !== 'contactado') foot += '<button class="sol-act ok" onclick="solMarcar(\'' + escJ(l.id) + '\',\'contactado\')"><i class="fas fa-check"></i> Marcar contactada</button>';
    if (est !== 'archivado') foot += '<button class="sol-act arch" onclick="solMarcar(\'' + escJ(l.id) + '\',\'archivado\')"><i class="fas fa-box-archive"></i> Archivar</button>';
    else foot += '<button class="sol-act arch" onclick="solMarcar(\'' + escJ(l.id) + '\',\'nuevo\')"><i class="fas fa-rotate-left"></i> Reabrir</button>';
    return '<div class="sol-card"><div class="sol-h"><span class="sol-nombre">' + mvEsc(l.nombre || '(sin nombre)') + '</span><span class="sol-when">' + mvEsc(_solFecha(l.createdAt)) + '</span><span class="sol-badge ' + mvEsc(est) + '">' + (est === 'nuevo' ? 'Nueva' : est === 'contactado' ? 'Contactada' : 'Archivada') + '</span></div><div class="sol-rows">' + rows + '</div><div class="sol-f">' + foot + '</div></div>';
  }
  function solRender() {
    const cb = document.getElementById('solCountBar'), list = document.getElementById('solLista');
    if (!cb || !list) return;
    const recs = _solLeads.filter(l => _solFiltro === 'todos' || (l.estado || 'nuevo') === _solFiltro);
    const nuevas = _solLeads.filter(l => (l.estado || 'nuevo') === 'nuevo').length;
    cb.className = 'sol-countbar' + (nuevas > 0 ? '' : ' none');
    cb.innerHTML = nuevas > 0
      ? '<i class="fas fa-bell"></i> ' + nuevas + (nuevas === 1 ? ' solicitud nueva sin contactar' : ' solicitudes nuevas sin contactar')
      : '<i class="fas fa-circle-check"></i> No hay solicitudes nuevas pendientes';
    list.innerHTML = recs.length ? recs.map(_solCard).join('') : '<div class="sol-empty">No hay solicitudes en esta categoría.</div>';
  }
  function solSetFiltro(f) {
    _solFiltro = f;
    ['nuevo', 'contactado', 'archivado', 'todos'].forEach(x => { const el = document.getElementById('solChip-' + x); if (el) el.classList.toggle('active', x === f); });
    solRender();
  }
  async function solMarcar(id, estado) {
    try {
      await db.collection('leadsVenta').doc(id).update({ estado: estado });
      const l = _solLeads.find(x => x.id === id); if (l) l.estado = estado;
      solRender();
      showToast('Solicitudes', estado === 'contactado' ? 'Marcada como contactada' : estado === 'archivado' ? 'Archivada' : 'Reabierta', 'fa-check');
    } catch (e) { alert('No se pudo actualizar: ' + (e.message || e)); }
  }

  // ===== Panel admin: Revisiones (tasaciones / gastos / terrenos en users) =====
  let _revRecords = [], _revFTipo = 'todas', _revFEstado = 'todas', _revPage = 1;
  const _REV_PAGE_SIZE = 5;
  const _REV_TIPOS = {
    tasacion: { field: 'tasaciones', label: 'Tasación', icon: 'fa-calculator', color: '#c9a227' },
    gastos: { field: 'calcGastos', label: 'Gastos y comisiones', icon: 'fa-file-invoice-dollar', color: '#2e86de' },
    terreno: { field: 'calcTerrenos', label: 'Cálculo de terreno', icon: 'fa-mountain-sun', color: '#27ae60' }
  };
  const _REV_LBL = {
    m2: 'm² construidos', construccion: 'Construcción', ubicacion: 'Ubicación', dormitorios: 'Dormitorios', banos: 'Baños', antecedentes: 'Comparables',
    cliente: 'Cliente', tipoInm: 'Tipo inmueble', direccion: 'Dirección', barrio: 'Barrio', departamento: 'Departamento', padron: 'Padrón',
    valor: 'Valor estimado', min: 'Mínimo', max: 'Máximo', incertidumbre: 'Incertidumbre',
    operacion: 'Operación', precio: 'Precio', moneda: 'Moneda', comision: 'Comisión', honorarios: 'Honorarios', iva: 'IVA', total: 'Total',
    area: 'Superficie', precioM2: 'Precio m²', costo: 'Costo', utilidad: 'Utilidad'
  };
  const _REV_MONEY = new Set(['valor', 'min', 'max', 'precio', 'comision', 'honorarios', 'iva', 'total', 'precioM2', 'costo', 'utilidad']);
  function _revToList(v) { if (Array.isArray(v)) return v; if (v && typeof v === 'object') return Object.values(v); return []; }
  function _revFecha(iso) { if (!iso) return ''; const d = new Date(iso); if (isNaN(d.getTime())) return iso; return d.toLocaleString('es-UY', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }); }
  function _revMoney(v) { return 'US$ ' + Number(v || 0).toLocaleString('es-UY'); }
  function _revStars(n) { n = Math.max(0, Math.min(5, Math.round(Number(n) || 0))); let h = '<span class="rev-stars">'; for (let i = 1; i <= 5; i++) h += '<i class="fas fa-star' + (i <= n ? '' : ' off') + '"></i>'; return h + '</span>'; }
  function _revNum(v) { return (v === '' || v == null) ? '—' : v; }
  function _revKv(obj) {
    if (!obj || typeof obj !== 'object') return '';
    return Object.keys(obj).map(k => {
      let v = obj[k];
      if (v === '' || v === null || v === undefined) return '';
      if (_REV_MONEY.has(k)) v = _revMoney(v);
      else if (k === 'incertidumbre') v = v + ' %';
      return '<div class="rev-kv"><span>' + mvEsc(_REV_LBL[k] || k) + '</span><b>' + mvEsc(String(v)) + '</b></div>';
    }).filter(Boolean).join('');
  }
  function _revFeat(ic, val, lbl) { return '<div class="rev-feat"><div class="fic"><i class="fas ' + ic + '"></i></div><div><b>' + val + '</b><small>' + lbl + '</small></div></div>'; }
  function _revDet(lbl, val) { return '<div class="rev-det"><div class="dl">' + lbl + '</div><div class="dv">' + val + '</div></div>'; }
  function _revCardTasacion(r) {
    const d = r.datos || {}, res = r.resultado || {};
    const metrics = '<div class="rev-metrics">'
      + '<div class="rev-metric big"><div class="lbl">Valor estimado</div><div class="val">' + _revMoney(res.valor) + '</div></div>'
      + '<div class="rev-metric"><div class="lbl">Mínimo</div><div class="val">' + _revMoney(res.min) + '</div></div>'
      + '<div class="rev-metric"><div class="lbl">Máximo</div><div class="val">' + _revMoney(res.max) + '</div></div>'
      + '<div class="rev-metric unc"><div class="lbl">Incertidumbre</div><div class="val">' + (res.incertidumbre != null ? res.incertidumbre + ' %' : '—') + '</div></div>'
      + '</div>';
    const feats = '<div class="rev-feats">'
      + _revFeat('fa-up-right-and-down-left-from-center', _revNum(d.m2) + ' m²', 'Construidos')
      + _revFeat('fa-house', _revNum(d.tipoInm), 'Tipo inmueble')
      + _revFeat('fa-bed', _revNum(d.dormitorios), 'Dormitorios')
      + _revFeat('fa-bath', _revNum(d.banos), 'Baños')
      + _revFeat('fa-location-dot', _revNum(d.barrio), 'Barrio')
      + '</div>';
    const dets = '<div class="rev-dets">'
      + _revDet('Cliente', mvEsc(_revNum(d.cliente)))
      + _revDet('Padrón', mvEsc(_revNum(d.padron)))
      + _revDet('Dirección', mvEsc(_revNum(d.direccion)))
      + _revDet('Departamento', mvEsc(_revNum(d.departamento)))
      + _revDet('Comparables', mvEsc(_revNum(d.antecedentes)))
      + _revDet('Calidad construcción', _revStars(d.construccion))
      + _revDet('Calidad zona', _revStars(d.ubicacion))
      + '</div>';
    return metrics + feats + dets;
  }
  function _revCardGen(r) {
    const res = r.resultado || {};
    const keys = Object.keys(res).slice(0, 4);
    let mh = '<div class="rev-metrics">';
    keys.forEach((k, i) => {
      let v = res[k]; if (_REV_MONEY.has(k)) v = _revMoney(v); else if (k === 'incertidumbre') v = v + ' %';
      mh += '<div class="rev-metric' + (i === 0 ? ' big' : '') + '"><div class="lbl">' + mvEsc(_REV_LBL[k] || k) + '</div><div class="val">' + mvEsc(String(v)) + '</div></div>';
    });
    return mh + '</div>';
  }
  function _revCard(r) {
    const t = _REV_TIPOS[r.tipo] || { label: r.tipo, icon: 'fa-file', color: '#888' };
    // Tres estados: sin revisar · revisada · rechazada. La rechazada bloquea el
    // PDF hasta que el agente corrija, y lleva el motivo a la vista.
    const badge = r.rechazada
      ? '<span class="rev-badge bad"><i class="fas fa-circle-xmark"></i> Rechazada</span>'
      : (r.revisado ? '<span class="rev-badge ok"><i class="fas fa-circle-check"></i> Revisada</span>'
                    : '<span class="rev-badge pend"><i class="fas fa-clock"></i> Sin revisar</span>');
    const cuerpo = r.tipo === 'tasacion' ? _revCardTasacion(r) : _revCardGen(r);
    const pdfUrl = r.pdfUrl ? safeUrl(r.pdfUrl) : '';
    // El admin siempre puede abrir el PDF, incluso rechazado: lo necesita para
    // revisar qué estuvo mal. Al agente se lo bloquea el propio tasador.
    const verInf = pdfUrl
      ? '<a class="rev-lnk green" href="' + pdfUrl + '" target="_blank" rel="noopener"><i class="fas fa-file-pdf"></i> Ver informe</a>'
      : '<span class="rev-lnk green disabled"><i class="fas fa-file-pdf"></i> Sin PDF</span>';
    const motivo = r.rechazada && r.motivoRechazo
      ? '<div class="rev-rechazo"><i class="fas fa-circle-exclamation"></i><div><b>Rechazada</b> — ' + mvEsc(r.motivoRechazo) + '</div></div>'
      : '';
    const toggleTxt = (r.revisado || r.rechazada)
      ? '<i class="fas fa-rotate-left"></i> Volver a sin revisar'
      : '<i class="fas fa-check"></i> Aprobar';
    const markBtn = (r.revisado || r.rechazada) ? '' :
      '<button class="rev-mark" onclick="revMarcar(\'' + escJ(r._uid) + '\',\'' + r._field + '\',\'' + escJ(r.id) + '\',true)"><i class="fas fa-check"></i> Aprobar</button>'
      + '<button class="rev-rechazar" onclick="revRechazar(\'' + escJ(r._uid) + '\',\'' + r._field + '\',\'' + escJ(r.id) + '\')"><i class="fas fa-xmark"></i> Rechazar</button>';
    return '<div class="rev-card">'
      + '<div class="rev-h">'
      + '<span class="rev-tipo" style="background:' + t.color + '1f; color:' + t.color + '"><i class="fas ' + t.icon + '"></i> ' + mvEsc(t.label) + '</span>'
      + '<span class="rev-who">' + mvEsc(r._agente) + '</span>'
      + '<span class="rev-when">' + mvEsc(_revFecha(r.fecha)) + '</span>'
      + badge
      + '<div class="rev-kwrap">'
      + '<button class="rev-kebab" onclick="revToggleMenu(event,\'' + escJ(r.id) + '\')"><i class="fas fa-ellipsis-vertical"></i></button>'
      + '<div class="rev-menu" id="revMenu-' + mvEsc(r.id) + '">'
      + '<button onclick="revMarcar(\'' + escJ(r._uid) + '\',\'' + r._field + '\',\'' + escJ(r.id) + '\',' + (!r.revisado) + ')">' + toggleTxt + '</button>'
      + (r.rechazada ? '' : '<button onclick="revRechazar(\'' + escJ(r._uid) + '\',\'' + r._field + '\',\'' + escJ(r.id) + '\')"><i class="fas fa-xmark"></i> Rechazar con motivo</button>')
      + '<button class="danger" onclick="revEliminar(\'' + escJ(r._uid) + '\',\'' + r._field + '\',\'' + escJ(r.id) + '\')"><i class="fas fa-trash"></i> Eliminar</button>'
      + '</div>'
      + '</div>'
      + '</div>'
      + motivo
      + cuerpo
      + '<div class="rev-more" id="revMore-' + mvEsc(r.id) + '"><div class="rev-kvgrid">'
      + '<div class="rev-kvg"><h4>Datos</h4>' + (_revKv(r.datos) || '<div class="rev-kv"><span>—</span></div>') + '</div>'
      + '<div class="rev-kvg"><h4>Resultado</h4>' + (_revKv(r.resultado) || '<div class="rev-kv"><span>—</span></div>') + '</div>'
      + '</div></div>'
      + '<div class="rev-f">'
      + verInf
      + '<button class="rev-lnk ghost" onclick="revToggleMore(\'' + escJ(r.id) + '\',this)"><i class="fas fa-list"></i> Ver detalles <i class="fas fa-chevron-down" style="font-size:.7rem"></i></button>'
      + markBtn
      + '<button class="rev-trash" title="Eliminar" onclick="revEliminar(\'' + escJ(r._uid) + '\',\'' + r._field + '\',\'' + escJ(r.id) + '\')"><i class="fas fa-trash"></i></button>'
      + '</div>'
      + '</div>';
  }
  function revToggleMore(id, btn) {
    const m = document.getElementById('revMore-' + id); if (!m) return;
    const open = m.classList.toggle('open');
    const chev = btn.querySelector('.fa-chevron-down, .fa-chevron-up');
    if (chev) { chev.classList.toggle('fa-chevron-down', !open); chev.classList.toggle('fa-chevron-up', open); }
  }
  function revToggleMenu(ev, id) {
    ev.stopPropagation();
    document.querySelectorAll('.rev-menu.open').forEach(m => { if (m.id !== 'revMenu-' + id) m.classList.remove('open'); });
    const m = document.getElementById('revMenu-' + id); if (m) m.classList.toggle('open');
  }
  document.addEventListener('click', () => document.querySelectorAll('.rev-menu.open').forEach(m => m.classList.remove('open')));
  function revRender() {
    const b = document.getElementById('revBanner'), list = document.getElementById('revList'), pager = document.getElementById('revPager');
    if (!b || !list || !pager) return;
    const recs = _revRecords.filter(r =>
      (_revFTipo === 'todas' || r.tipo === _revFTipo) &&
      (_revFEstado === 'todas' || (_revFEstado === 'pend' ? !r.revisado : r.revisado))
    );
    const pend = _revRecords.filter(r => !r.revisado).length;
    if (pend > 0) {
      b.innerHTML = '<div class="rev-banner alert"><div class="bic"><i class="fas fa-bell"></i></div><div><h3>' + pend + ' ' + (pend === 1 ? 'tasación sin revisar' : 'tasaciones sin revisar') + '</h3><p>Revisá los informes pendientes para que los agentes puedan descargarlos.</p></div><i class="fas fa-clipboard-list bart"></i></div>';
    } else {
      b.innerHTML = '<div class="rev-banner ok"><div class="bic"><i class="fas fa-check"></i></div><div><h3>No hay nada pendiente de revisar</h3><p>Todas las revisiones están al día.</p></div><i class="fas fa-clipboard-check bart"></i></div>';
    }
    if (!recs.length) {
      list.innerHTML = '<div class="rev-empty"><i class="fas fa-inbox"></i>No hay registros para mostrar con este filtro.</div>';
      pager.innerHTML = ''; return;
    }
    const totalPages = Math.ceil(recs.length / _REV_PAGE_SIZE);
    if (_revPage > totalPages) _revPage = totalPages;
    if (_revPage < 1) _revPage = 1;
    const start = (_revPage - 1) * _REV_PAGE_SIZE;
    list.innerHTML = recs.slice(start, start + _REV_PAGE_SIZE).map(_revCard).join('');
    pager.innerHTML = _revPagerHTML(totalPages);
  }
  function _revPagerHTML(total) {
    if (total <= 1) return '';
    let h = '<button class="rev-pg" onclick="revGoPage(' + (_revPage - 1) + ')" ' + (_revPage === 1 ? 'disabled' : '') + '><i class="fas fa-chevron-left"></i></button>';
    const win = [];
    win.push(1);
    if (_revPage > 3) win.push('...');
    for (let n = Math.max(2, _revPage - 1); n <= Math.min(total - 1, _revPage + 1); n++) win.push(n);
    if (_revPage < total - 2) win.push('...');
    if (total > 1) win.push(total);
    const seen = new Set();
    win.forEach(n => {
      if (n === '...') { h += '<span class="rev-pg dots">…</span>'; return; }
      if (seen.has(n)) return; seen.add(n);
      h += '<button class="rev-pg' + (n === _revPage ? ' active' : '') + '" onclick="revGoPage(' + n + ')">' + n + '</button>';
    });
    h += '<button class="rev-pg" onclick="revGoPage(' + (_revPage + 1) + ')" ' + (_revPage === total ? 'disabled' : '') + '><i class="fas fa-chevron-right"></i></button>';
    return h;
  }
  function revGoPage(n) { _revPage = n; revRender(); const p = document.getElementById('adminPanel'); if (p) p.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
  function revSetFiltro(cual, val) { if (cual === 'tipo') _revFTipo = val; else _revFEstado = val; _revPage = 1; revRender(); }
  async function revMarcar(uid, field, id, valor) {
    try {
      const ref = db.collection('users').doc(uid);
      const d = await ref.get();
      const cur = d.exists ? d.data()[field] : null;
      let nuevo;
      if (Array.isArray(cur)) {
        // Aprobar o volver a sin revisar limpia el rechazo: si no, quedaría una
        // tasación aprobada arrastrando el motivo del rechazo anterior.
        const parche = { revisado: valor, rechazada: false, motivoRechazo: '' };
        nuevo = cur.map(x => (x && x.id === id) ? Object.assign({}, x, parche) : x);
      } else if (cur && typeof cur === 'object') {
        nuevo = Object.assign({}, cur);
        const parche = { revisado: valor, rechazada: false, motivoRechazo: '' };
        Object.keys(nuevo).forEach(k => { if (nuevo[k] && (nuevo[k].id === id || k === id)) nuevo[k] = Object.assign({}, nuevo[k], parche); });
      } else { return; }
      await ref.update({ [field]: nuevo });
      _revRecords.forEach(r => { if (r._uid === uid && r._field === field && r.id === id) { r.revisado = valor; r.rechazada = false; r.motivoRechazo = ''; } });
      revRender();
      showToast('Revisiones', valor ? 'Marcada como revisada · el agente ya puede descargarla' : 'Vuelta a sin revisar', 'fa-check');
    } catch (e) { alert('No se pudo actualizar: ' + (e.message || e)); }
  }
  // Rechazar con motivo. El motivo NO es opcional: sin él el agente no sabe qué
  // corregir y el rechazo se vuelve un rebote sin información.
  async function revRechazar(uid, field, id) {
    const motivo = prompt('¿Por qué se rechaza?\n\nEl agente va a recibir este mensaje y no va a poder descargar el informe hasta corregirlo.\n\nEj: la superficie no coincide con el padrón · faltan comparables de la zona');
    if (motivo === null) return;
    if (!String(motivo).trim()) { showToast('Revisiones', 'Sin motivo el agente no sabe qué corregir', 'fa-comment-dots'); return; }
    try {
      const ref = db.collection('users').doc(uid);
      const d = await ref.get();
      const cur = d.exists ? d.data()[field] : null;
      const parche = { revisado: false, rechazada: true, motivoRechazo: String(motivo).trim(), rechazadaAt: new Date().toISOString() };
      let nuevo;
      if (Array.isArray(cur)) {
        nuevo = cur.map(x => (x && x.id === id) ? Object.assign({}, x, parche) : x);
      } else if (cur && typeof cur === 'object') {
        nuevo = Object.assign({}, cur);
        Object.keys(nuevo).forEach(k => { if (nuevo[k] && (nuevo[k].id === id || k === id)) nuevo[k] = Object.assign({}, nuevo[k], parche); });
      } else { return; }
      await ref.update({ [field]: nuevo });
      _revRecords.forEach(r => { if (r._uid === uid && r._field === field && r.id === id) Object.assign(r, parche); });
      revRender();
      showToast('Revisiones', 'Rechazada · el agente recibe el motivo', 'fa-xmark');
    } catch (e) { alert('No se pudo rechazar: ' + (e.message || e)); }
  }
  // Una tasación guarda aparte las fotos del anexo ({id}_0 a {id}_8) y el teléfono, el
  // email y las consideraciones del cliente: al eliminarla se borran también. Si algo
  // falla, la tasación igual quedó eliminada.
  function borrarAparteTasacion(uid, id) {
    const u = db.collection('users').doc(uid), ops = [u.collection('tasacionPrivado').doc(id).delete()];
    for (let n = 0; n < 9; n++) ops.push(u.collection('tasacionFotos').doc(id + '_' + n).delete());
    return Promise.all(ops).catch(e => console.warn('lo guardado aparte de la tasación:', e));
  }
  async function revEliminar(uid, field, id) {
    if (!confirm('¿Eliminar este registro? Se borra también su PDF y el agente no podrá descargarlo.')) return;
    try {
      const ref = db.collection('users').doc(uid);
      const d = await ref.get();
      const cur = d.exists ? d.data()[field] : null;
      let nuevo;
      if (Array.isArray(cur)) {
        nuevo = cur.filter(x => !(x && x.id === id));
      } else if (cur && typeof cur === 'object') {
        nuevo = Object.assign({}, cur);
        Object.keys(nuevo).forEach(k => { if (nuevo[k] && (nuevo[k].id === id || k === id)) delete nuevo[k]; });
      } else { return; }
      await ref.update({ [field]: nuevo });
      try { await firebase.storage().ref('tasacionesPDF/' + id + '.pdf').delete(); } catch (e) { }
      if (field === 'tasaciones') borrarAparteTasacion(uid, id);
      _revRecords = _revRecords.filter(r => !(r._uid === uid && r._field === field && r.id === id));
      revRender();
      showToast('Revisiones', 'Registro eliminado', 'fa-trash');
    } catch (e) { alert('No se pudo eliminar: ' + (e.message || e)); }
  }
  async function revLimpiarRevisadas() {
    const revs = _revRecords.filter(r => r.revisado);
    if (!revs.length) { showToast('Revisiones', 'No hay revisiones revisadas para limpiar', 'fa-circle-info'); return; }
    if (!confirm('Esto elimina las ' + revs.length + ' revisión(es) ya revisadas y sus PDF de forma permanente. Asegurate de que los agentes ya las hayan descargado. ¿Continuar?')) return;
    try {
      const porDoc = {};
      revs.forEach(r => { const key = r._uid + '|' + r._field; (porDoc[key] = porDoc[key] || []).push(r.id); });
      for (const key of Object.keys(porDoc)) {
        const parts = key.split('|'); const uid = parts[0], field = parts[1];
        const ids = new Set(porDoc[key]);
        const ref = db.collection('users').doc(uid);
        const d = await ref.get();
        const cur = d.exists ? d.data()[field] : null;
        let nuevo;
        if (Array.isArray(cur)) nuevo = cur.filter(x => !(x && ids.has(x.id)));
        else if (cur && typeof cur === 'object') { nuevo = Object.assign({}, cur); Object.keys(nuevo).forEach(k => { if (nuevo[k] && (ids.has(nuevo[k].id) || ids.has(k))) delete nuevo[k]; }); }
        else continue;
        await ref.update({ [field]: nuevo });
        for (const id of ids) { try { await firebase.storage().ref('tasacionesPDF/' + id + '.pdf').delete(); } catch (e) { } }
        if (field === 'tasaciones') for (const id of ids) borrarAparteTasacion(uid, id);
      }
      _revRecords = _revRecords.filter(r => !r.revisado);
      _revPage = 1; revRender();
      showToast('Revisiones', 'Revisiones revisadas eliminadas', 'fa-check');
    } catch (e) { alert('No se pudo limpiar: ' + (e.message || e)); }
  }
  function showAdminAt(tb) {
    if (!currentUser || !isAdminUser()) return;
    document.getElementById('mainContent').classList.add('hidden');
    document.getElementById('profilePage').classList.add('hidden');
    document.getElementById('crmPage').classList.add('hidden');
    document.getElementById('clientProfilePage')?.classList.add('hidden');
    document.getElementById('adminPanel').classList.remove('hidden');
    showAdminTab(tb);
  }

  function openComisionAgente(agentId) {
    if (!isAdminUser()) { showToast('Solo administradores', 'Solo el administrador gestiona comisiones.', 'fa-lock'); return; }
    const agente = allUsers[agentId] || {};
    const posibles = Object.keys(allUsers)
      .filter(uid => uid !== agentId)
      .map(uid => Object.assign({ _uid: uid }, allUsers[uid]))
      .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    let modal = document.getElementById('comisionModal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'comisionModal';
      modal.style.cssText = 'position:fixed;inset:0;z-index:9999;display:none;align-items:center;justify-content:center;background:rgba(16,39,63,.55);padding:20px;overflow:auto';
      modal.innerHTML =
        '<div style="background:#fff;border-radius:16px;max-width:480px;width:100%;padding:24px;box-shadow:0 20px 50px rgba(0,0,0,.25);max-height:90vh;overflow:auto">' +
          '<h3 style="font-family:\'Cormorant Garamond\',serif;font-size:1.5rem;color:#16273f;margin-bottom:4px"><i class="fas fa-percent" style="color:#C9A227;margin-right:8px"></i>Comisión del agente</h3>' +
          '<p id="comWho" style="font-size:.85rem;color:#64748b;margin-bottom:18px"></p>' +
          '<div style="font-weight:600;color:#16273f;margin-bottom:8px;font-size:.9rem">Comisión del agente <span style="font-weight:400;color:#94a3b8">(% de la comisión de la inmobiliaria)</span></div>' +
          '<div style="display:flex;gap:12px">' +
            '<div style="flex:1"><label style="font-size:.75rem;color:#64748b;display:block;margin-bottom:5px">Venta %</label><input id="comSale" type="number" min="0" max="100" step="0.1" placeholder="0" style="width:100%;padding:11px 12px;border:1px solid #cbd5e1;border-radius:10px;font-family:inherit"></div>' +
            '<div style="flex:1"><label style="font-size:.75rem;color:#64748b;display:block;margin-bottom:5px">Alquiler %</label><input id="comRent" type="number" min="0" max="100" step="0.1" placeholder="0" style="width:100%;padding:11px 12px;border:1px solid #cbd5e1;border-radius:10px;font-family:inherit"></div>' +
          '</div>' +
          '<hr style="border:none;border-top:1px solid #eef2f7;margin:20px 0">' +
          '<div style="font-weight:600;color:#16273f;margin-bottom:8px;font-size:.9rem">Referente <span style="font-weight:400;color:#94a3b8">(quién lo refirió y qué gana de su comisión)</span></div>' +
          '<label style="font-size:.75rem;color:#64748b;display:block;margin-bottom:5px">¿Quién lo refirió?</label>' +
          '<select id="comReferrer" style="width:100%;padding:11px 12px;border:1px solid #cbd5e1;border-radius:10px;font-family:inherit;background:#fff"></select>' +
          '<div style="display:flex;gap:12px;margin-top:12px">' +
            '<div style="flex:1"><label style="font-size:.75rem;color:#64748b;display:block;margin-bottom:5px">Gana % (venta)</label><input id="comRefSale" type="number" min="0" max="100" step="0.1" placeholder="0" style="width:100%;padding:11px 12px;border:1px solid #cbd5e1;border-radius:10px;font-family:inherit"></div>' +
            '<div style="flex:1"><label style="font-size:.75rem;color:#64748b;display:block;margin-bottom:5px">Gana % (alquiler)</label><input id="comRefRent" type="number" min="0" max="100" step="0.1" placeholder="0" style="width:100%;padding:11px 12px;border:1px solid #cbd5e1;border-radius:10px;font-family:inherit"></div>' +
          '</div>' +
          '<p style="font-size:.72rem;color:#94a3b8;margin-top:8px">El referente gana ese % de la comisión que le queda al agente en cada operación confirmada.</p>' +
          '<div style="display:flex;gap:10px;justify-content:space-between;margin-top:22px">' +
            '<button id="comRemoveRef" style="padding:10px 14px;border-radius:9px;border:1px solid #fecaca;background:#fff;color:#b91c1c;font-family:inherit;font-weight:600;cursor:pointer">Quitar referente</button>' +
            '<div style="display:flex;gap:10px"><button id="comCancel" style="padding:10px 18px;border-radius:9px;border:1px solid #cbd5e1;background:#fff;color:#475569;font-family:inherit;font-weight:600;cursor:pointer">Cancelar</button>' +
            '<button id="comSave" style="padding:10px 18px;border-radius:9px;border:none;background:#16273f;color:#fff;font-family:inherit;font-weight:600;cursor:pointer">Guardar</button></div>' +
          '</div>' +
        '</div>';
      document.body.appendChild(modal);
      modal.querySelector('#comCancel').addEventListener('click', () => { modal.style.display = 'none'; });
      modal.querySelector('#comRemoveRef').addEventListener('click', () => {
        modal.querySelector('#comReferrer').value = '';
        modal.querySelector('#comRefSale').value = '';
        modal.querySelector('#comRefRent').value = '';
      });
      modal.addEventListener('click', e => { if (e.target === modal) modal.style.display = 'none'; });
    }
    const sel = modal.querySelector('#comReferrer');
    sel.innerHTML = '<option value="">— Sin referente —</option>' + posibles.map(u => `<option value="${u._uid}">${mvEsc(u.name || u.email || 'Agente')}</option>`).join('');
    modal.querySelector('#comWho').innerHTML = 'Agente: <b>' + mvEsc(agente.name || agente.email || 'Agente') + '</b>';
    modal.querySelector('#comSale').value = (agente.commissionSale != null) ? agente.commissionSale : '';
    modal.querySelector('#comRent').value = (agente.commissionRent != null) ? agente.commissionRent : '';
    sel.value = ''; modal.querySelector('#comRefSale').value = ''; modal.querySelector('#comRefRent').value = '';
    db.collection('referidos').doc(agentId).get().then(d => {
      const r = d.exists ? d.data() : {};
      sel.value = r.referrerUid || '';
      modal.querySelector('#comRefSale').value = (r.pctSale != null) ? r.pctSale : '';
      modal.querySelector('#comRefRent').value = (r.pctRent != null) ? r.pctRent : '';
    }).catch(() => {});
    modal.querySelector('#comSave').onclick = async function () {
      const referrerUid = sel.value;
      if (referrerUid === agentId) { showToast('No válido', 'Un agente no puede referirse a sí mismo.', 'fa-triangle-exclamation'); return; }
      const commissionSale = parseFloat(modal.querySelector('#comSale').value) || 0;
      const commissionRent = parseFloat(modal.querySelector('#comRent').value) || 0;
      const pctSale = parseFloat(modal.querySelector('#comRefSale').value) || 0;
      const pctRent = parseFloat(modal.querySelector('#comRefRent').value) || 0;
      const btn = this; btn.disabled = true; btn.textContent = 'Guardando...';
      try {
        await db.collection('users').doc(agentId).update({ commissionSale, commissionRent });
        if (allUsers[agentId]) { allUsers[agentId].commissionSale = commissionSale; allUsers[agentId].commissionRent = commissionRent; }
        if (referrerUid) {
          await db.collection('referidos').doc(agentId).set({ referredUid: agentId, referrerUid, pctSale, pctRent, updatedAt: new Date().toISOString() });
        } else {
          await db.collection('referidos').doc(agentId).delete().catch(() => {});
        }
        modal.style.display = 'none';
        showAdminTab('comisiones');
        showToast('Guardado', 'Comisión y referente actualizados.', 'fa-check');
      } catch (e) {
        showToast('Error', 'No se pudo guardar: ' + (e.message || e), 'fa-triangle-exclamation');
      } finally { btn.disabled = false; btn.textContent = 'Guardar'; }
    };
    modal.style.display = 'flex';
  }

  // ===== Moderación de testimonios (solo admin) =====
  async function approveTestimonial(id) {
    if (!isAdminUser()) return;
    try { await db.collection('testimonials').doc(id).update({ approved: true }); showToast('Publicado', 'El testimonio ya se muestra en el sitio.', 'fa-check'); showAdminTab('testimonials'); }
    catch (e) { showToast('Error', 'No se pudo aprobar.', 'fa-triangle-exclamation'); }
  }
  async function unpublishTestimonial(id) {
    if (!isAdminUser()) return;
    try { await db.collection('testimonials').doc(id).update({ approved: false }); showToast('Despublicado', 'El testimonio dejó de mostrarse.', 'fa-eye-slash'); showAdminTab('testimonials'); }
    catch (e) { showToast('Error', 'No se pudo despublicar.', 'fa-triangle-exclamation'); }
  }
  async function deleteTestimonial(id) {
    if (!isAdminUser()) return;
    if (!confirm('¿Eliminar este testimonio definitivamente?')) return;
    try { await db.collection('testimonials').doc(id).delete(); showToast('Eliminado', 'El testimonio fue borrado.', 'fa-trash'); showAdminTab('testimonials'); }
    catch (e) { showToast('Error', 'No se pudo eliminar.', 'fa-triangle-exclamation'); }
  }
  window.approveTestimonial = approveTestimonial;
  window.unpublishTestimonial = unpublishTestimonial;
  window.deleteTestimonial = deleteTestimonial;

  // El cargo/título es oficial de la inmobiliaria: SOLO el admin lo asigna.
  // Asignar rango/cargo. El select usa el organigrama (RANKS); guarda 'rank' (clave,
  // para permisos) y 'role' (etiqueta visible). La opción "Otro" deja un título libre.
  function setUserRole(id) {
    if (!isAdminUser()) { showToast('Solo administradores', 'Solo el administrador puede asignar cargos.', 'fa-lock'); return; }
    const u = allUsers[id] || {};
    const rankActual = u.rank || '';
    const roleActual = u.role || '';
    // Si el cargo guardado no es un rango conocido, lo tratamos como "Otro".
    const esConocido = !!rankActual && RANKS.some(r => r.key === rankActual);

    let modal = document.getElementById('rankModal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'rankModal';
      modal.style.cssText = 'position:fixed;inset:0;z-index:9999;display:none;align-items:center;justify-content:center;background:rgba(16,39,63,.55);padding:20px';
      // Optgroups por área del organigrama
      const grupos = {};
      RANKS.forEach(r => { (grupos[r.grupo] = grupos[r.grupo] || []).push(r); });
      let opts = '<option value="">— Sin cargo —</option>';
      Object.keys(grupos).forEach(g => {
        opts += '<optgroup label="' + g + '">';
        grupos[g].forEach(r => { opts += '<option value="' + r.key + '">' + r.label + '</option>'; });
        opts += '</optgroup>';
      });
      opts += '<option value="__otro__">Otro (personalizado)…</option>';
      modal.innerHTML =
        '<div style="background:#fff;border-radius:16px;max-width:440px;width:100%;padding:24px;box-shadow:0 20px 50px rgba(0,0,0,.25)">' +
          '<h3 style="font-family:\'Cormorant Garamond\',serif;font-size:1.5rem;color:#16273f;margin-bottom:4px"><i class="fas fa-id-badge" style="color:#C9A227;margin-right:8px"></i>Cargo del agente</h3>' +
          '<p style="font-size:.85rem;color:#64748b;margin-bottom:16px">El cargo aparece en el perfil del agente. <b>El COO y el CEO</b> pueden ver la agenda de todo el equipo.</p>' +
          '<label style="font-size:.8rem;font-weight:600;color:#16273f;display:block;margin-bottom:6px">Rango</label>' +
          '<select id="rankSelect" style="width:100%;padding:11px 12px;border:1px solid #cbd5e1;border-radius:10px;font-family:inherit;font-size:.95rem;background:#fff">' + opts + '</select>' +
          '<div id="rankCustomWrap" style="display:none;margin-top:12px">' +
            '<label style="font-size:.8rem;font-weight:600;color:#16273f;display:block;margin-bottom:6px">Título personalizado</label>' +
            '<input id="rankCustom" type="text" placeholder="Ej: Corredor Público" style="width:100%;padding:11px 12px;border:1px solid #cbd5e1;border-radius:10px;font-family:inherit;font-size:.95rem">' +
          '</div>' +
          '<div style="display:flex;gap:10px;justify-content:flex-end;margin-top:22px">' +
            '<button id="rankCancel" style="padding:10px 18px;border-radius:9px;border:1px solid #cbd5e1;background:#fff;color:#475569;font-family:inherit;font-weight:600;cursor:pointer">Cancelar</button>' +
            '<button id="rankSave" style="padding:10px 18px;border-radius:9px;border:none;background:#16273f;color:#fff;font-family:inherit;font-weight:600;cursor:pointer">Guardar</button>' +
          '</div>' +
        '</div>';
      document.body.appendChild(modal);
      const sel = modal.querySelector('#rankSelect');
      const wrap = modal.querySelector('#rankCustomWrap');
      sel.addEventListener('change', function(){ wrap.style.display = (sel.value === '__otro__') ? 'block' : 'none'; });
      modal.querySelector('#rankCancel').addEventListener('click', function(){ modal.style.display = 'none'; });
      modal.addEventListener('click', function(e){ if (e.target === modal) modal.style.display = 'none'; });
    }

    const sel = modal.querySelector('#rankSelect');
    const wrap = modal.querySelector('#rankCustomWrap');
    const custom = modal.querySelector('#rankCustom');
    if (esConocido) { sel.value = rankActual; wrap.style.display = 'none'; custom.value = ''; }
    else if (roleActual) { sel.value = '__otro__'; wrap.style.display = 'block'; custom.value = roleActual; }
    else { sel.value = ''; wrap.style.display = 'none'; custom.value = ''; }

    const saveBtn = modal.querySelector('#rankSave');
    saveBtn.onclick = async function(){
      let rank = sel.value, role;
      if (rank === '__otro__') { rank = ''; role = (custom.value || '').trim(); }
      else if (rank === '') { role = ''; }
      else { role = rankLabel(rank); }
      saveBtn.disabled = true; saveBtn.textContent = 'Guardando...';
      try {
        await db.collection('users').doc(id).update({ rank: rank, role: role });
        if (allUsers[id]) { allUsers[id].rank = rank; allUsers[id].role = role; }
        modal.style.display = 'none';
        if (currentProfileUserId === id) showProfile(id);
        showAdminTab('users');
        showToast('Cargo actualizado', role ? `Ahora figura como "${role}".` : 'Se quitó el cargo.', 'fa-id-badge');
      } catch (e) {
        showToast('Error', 'No se pudo guardar el cargo: ' + (e.message || e), 'fa-triangle-exclamation');
      } finally {
        saveBtn.disabled = false; saveBtn.textContent = 'Guardar';
      }
    };
    modal.style.display = 'flex';
  }
  // La comision del agente (% de la comision que cobra la inmobiliaria): SOLO el admin la fija.
  async function setUserComision(id) {
    if (!isAdminUser()) { showToast('Solo administradores', 'Solo el administrador puede fijar la comisión.', 'fa-lock'); return; }
    const u = allUsers[id] || {};
    const curV = (u.commissionSale != null && u.commissionSale !== '') ? u.commissionSale : ((u.commissionPct != null && u.commissionPct !== '') ? u.commissionPct : '');
    const curA = (u.commissionRent != null && u.commissionRent !== '') ? u.commissionRent : ((u.commissionPct != null && u.commissionPct !== '') ? u.commissionPct : '');
    const sv = prompt('Comisión en VENTA para este agente (% de la comisión que cobra MALAVE).\nEj: 40 = se lleva el 40% de la comisión.', curV);
    if (sv === null) return;
    const av = prompt('Comisión en ALQUILER para este agente (% de la comisión que cobra MALAVE).', curA);
    if (av === null) return;
    const pctV = parseFloat(String(sv).trim().replace(',', '.'));
    const pctA = parseFloat(String(av).trim().replace(',', '.'));
    if (isNaN(pctV) || pctV < 0 || pctV > 100 || isNaN(pctA) || pctA < 0 || pctA > 100) { showToast('Valor inválido', 'Ingresá números entre 0 y 100 en las dos.', 'fa-triangle-exclamation'); return; }
    try {
      await db.collection('users').doc(id).update({ commissionSale: pctV, commissionRent: pctA });
      if (allUsers[id]) { allUsers[id].commissionSale = pctV; allUsers[id].commissionRent = pctA; }
      showAdminTab('users');
      showToast('Comisión actualizada', `${u.name || 'El agente'}: venta ${pctV}% · alquiler ${pctA}%.`, 'fa-percent');
    } catch (e) {
      showToast('Error', 'No se pudo guardar la comisión: ' + (e.message || e), 'fa-triangle-exclamation');
    }
  }
  async function approveUser(id) {
    await db.collection('users').doc(id).update({
      status: 'approved'
    });
    allUsers[id] = {
      ...allUsers[id],
      status: 'approved'
    };
    showAdminTab('pending');
    showToast('Usuario aprobado', 'El usuario ya puede acceder', 'fa-user-check')
  }
  async function rejectUser(id) {
    await db.collection('users').doc(id).update({
      status: 'rejected'
    });
    showAdminTab('pending')
  }
  async function deleteUser(id) {
    if (!confirm('¿Eliminar?')) return;
    await db.collection('users').doc(id).delete();
    delete allUsers[id];
    showAdminTab('users')
  }
  // Trae la calidad de los avisos que le faltan a la grilla, en UNA sola llamada.
  // Sin esto, el anillo solo aparecía después de abrir el modal de esa propiedad
  // o de esperar al cron de las 5:30 — o sea, había que hacer justo lo que el
  // anillo viene a evitar.
  const _saludPedida = new Set();
  let _saludT = null;
  function pedirSaludML() {
    // El snapshot puede dispararse varias veces seguidas; se espera a que se calme.
    if (_saludT) clearTimeout(_saludT);
    _saludT = setTimeout(async () => {
      const seisHoras = Date.now() - 6 * 3600 * 1000;
      const faltan = properties.filter(p =>
        p.mlItemId && !_saludPedida.has(p.id) &&
        (!p.mlHealthAt || Date.parse(p.mlHealthAt) < seisHoras)
      ).slice(0, 80);
      if (!faltan.length) return;
      // El indicador de calidad es para el equipo: la función exige agente
      // aprobado. Sin esta guarda, el temporizador disparaba igual para un
      // visitante sin sesión y la llamada volvía con 401 en la consola.
      if (!currentUser || !userProfile) return;
      if (userProfile.status !== 'approved' && !isAdminUser()) return;
      // Se marcan ANTES de llamar: la escritura del backend vuelve por el snapshot
      // y volvería a entrar acá, pidiendo lo mismo en bucle.
      faltan.forEach(p => _saludPedida.add(p.id));
      try {
        const r = await firebase.functions().httpsCallable('saludMLLote')({ propertyIds: faltan.map(p => p.id) });
        const salud = (r.data && r.data.salud) || {};
        if (!Object.keys(salud).length) return;
        // Se aplica en local para que el anillo aparezca ya, sin esperar el snapshot.
        properties.forEach(p => { if (salud[p.id] != null) { p.mlHealth = salud[p.id]; p.mlHealthAt = r.data.medidoEn; } });
        renderProperties(properties.filter(enVitrina));
        repintarPerfilSiVisible();
      } catch (e) {
        console.warn('No se pudo traer la calidad de los avisos:', e.message || e);
      }
    }, 400);
  }

  // ===== TARJETA: BARRA DE GESTIÓN =====
  // Va debajo de la tarjeta y solo la ve quien gestiona la propiedad (su agente
  // o la Dirección): cómo está el aviso en cada portal, Editar, Agendar visita y
  // "Más acciones". Reemplaza a la columna de íconos que aparecía sobre la foto.
  // El estado de los portales sale de lo que la propiedad ya tiene guardado (lo
  // ponen al día el modal de Portales, el espejo de estado y el repaso diario):
  // la grilla no le consulta nada a los portales. El público y los demás agentes
  // siguen viendo la tarjeta de siempre, con Contactar.
  const TG_PUNTO = { ok: '#1e9e6a', ojo: '#d68910', mal: '#c0392b', pausa: '#8a96a6', nada: '#b8c1cc' };
  // Disponible o reservada (y sin cierre confirmado): sus avisos tienen que verse.
  // Es la misma regla que usa el servidor en la auditoría de InfoCasas.
  function tgEnMercado(p) {
    const st = p.status || 'available';
    return (st === 'available' || st === 'reserved') && p.cierreConfirmado !== true;
  }
  // Cada estado devuelve el texto del chip, su tono (el color del punto) y, si
  // hay algo que resolver, la frase del aviso de la tarjeta (prob).
  function tgEstadoML(p) {
    if (!p.mlItemId) return { txt: 'No publicada', tono: 'nada' };
    const en = tgEnMercado(p), s = p.mlStatus || '';
    if (s === 'paused') return { txt: 'Pausada', tono: 'pausa' };
    if (s === 'closed') return en ? { txt: 'Finalizada', tono: 'mal', prob: 'El aviso de Mercado Libre está finalizado' } : { txt: 'Dada de baja', tono: 'nada' };
    if (s === 'under_review') return en ? { txt: 'En revisión', tono: 'ojo', prob: 'Mercado Libre está revisando el aviso' } : { txt: 'En revisión', tono: 'nada' };
    if (s === 'inactive') return en ? { txt: 'Inactiva', tono: 'ojo', prob: 'Mercado Libre marcó el aviso como inactivo' } : { txt: 'Inactiva', tono: 'nada' };
    if (!en) return s === 'active' ? { txt: 'Sigue activa', tono: 'ojo', prob: 'Dada de baja en el CRM, sigue activa en Mercado Libre' } : { txt: 'Sin revisar', tono: 'nada' };
    if (p.mlHealth != null) {
      const pct = Math.round(p.mlHealth * 100);
      return { txt: `Calidad ${pct}%`, tono: pct >= 80 ? 'ok' : (pct >= 50 ? 'ojo' : 'mal'), aria: `activa, calidad ${pct}%` };
    }
    return { txt: 'Activa', tono: 'ok' };
  }
  // Estado del aviso en InfoCasas tal como lo guarda el servidor (icEstadoPortal).
  const TG_IC = {
    activa: ['Activa', 'ok'],
    publicandose: ['Publicándose', 'ojo'],
    desactivada: ['Desactivada', 'ojo', 'InfoCasas la muestra desactivada'],
    caducada: ['Caducada', 'ojo', 'El aviso de InfoCasas caducó'],
    sin_cupo: ['Sin cupo', 'ojo', 'InfoCasas no tiene cupo para mostrarla'],
    incompleta: ['Incompleta', 'ojo', 'A InfoCasas le faltan datos del aviso'],
    rechazada: ['Rechazada', 'mal', 'InfoCasas rechazó el aviso'],
    con_error: ['Con error', 'mal', 'InfoCasas marca un error en el aviso'],
    eliminada: ['Eliminada', 'mal', 'InfoCasas ya no tiene el aviso'],
    no_esta: ['No aparece', 'mal', 'InfoCasas ya no tiene el aviso']
  };
  function tgEstadoIC(p) {
    const en = tgEnMercado(p), est = p.icEstado || '';
    if (est === 'error') return en ? { txt: 'Con error', tono: 'mal', prob: 'InfoCasas no aceptó el aviso' } : { txt: 'Con error', tono: 'nada' };
    if (est === 'pendiente') return { txt: 'Enviando', tono: 'ojo' };
    if (!p.icListingId || est === 'eliminado') return { txt: en ? 'No publicada' : 'Dada de baja', tono: 'nada' };
    const k = p.icEstadoPortal;
    if (!en) {
      if (k === 'activa' || k === 'publicandose') return { txt: 'Sigue activa', tono: 'ojo', prob: 'Dada de baja en el CRM, sigue activa en InfoCasas' };
      return { txt: k ? 'Dada de baja' : 'Sin revisar', tono: 'nada' };
    }
    // Reservada: el aviso se pausa a propósito y vuelve solo al pasar a Disponible.
    if ((p.status || 'available') === 'reserved' && k === 'desactivada') return { txt: 'Pausada', tono: 'pausa' };
    if (!k) return { txt: 'Publicada', tono: 'ok' };
    const m = TG_IC[k] || [String(k), 'ojo', 'InfoCasas muestra el aviso como ' + k];
    return { txt: m[0], tono: m[1], prob: m[2] || '' };
  }
  function tgEstadoCM(p) {
    const en = tgEnMercado(p), est = p.cymEstado || '';
    if (est === 'error') return en ? { txt: 'Con error', tono: 'mal', prob: 'Casas y Más no aceptó el aviso' } : { txt: 'Con error', tono: 'nada' };
    if (est === 'pendiente') return { txt: 'Enviando', tono: 'ojo' };
    if (!p.cymId || est === 'eliminado') return { txt: en ? 'No publicada' : 'Dada de baja', tono: 'nada' };
    if (!en) {
      if (p.cymEnPortal === true) return { txt: 'Sigue activa', tono: 'ojo', prob: 'Dada de baja en el CRM, sigue activa en Casas y Más' };
      return { txt: p.cymEnPortal === false ? 'Dada de baja' : 'Sin revisar', tono: 'nada' };
    }
    // Reservada: queda inactiva en Casas y Más (por eso no figura en su cartera).
    if ((p.status || 'available') === 'reserved' && p.cymPausadaPorReserva) return { txt: 'Pausada', tono: 'pausa' };
    if (p.cymEnPortal === false) return { txt: 'No aparece', tono: 'mal', prob: 'Casas y Más no la muestra' };
    if (p.cymEnPortal === true) return { txt: 'Activa', tono: 'ok' };
    return { txt: 'Publicada', tono: 'ok' };
  }
  // Nivel de destacado de cada portal con lo que la propiedad ya tiene guardado
  // (el mismo criterio que el modal de Portales). El de InfoCasas (Black, Gold o
  // Común) lo guarda el servidor al consultar el aviso y cada madrugada.
  function tgNivel(p, clave) {
    if (clave === 'ml') {
      if (!p.mlItemId || p.mlStatus === 'closed' || !p.mlListingType) return null;
      return { texto: mlListingTypeName(p.mlListingType), tono: ML_NIVEL_TONO[p.mlListingType] || 'plata' };
    }
    if (clave === 'infocasas') {
      const n = IC_NIVEL[p.icDestacado];
      if (!n || !p.icListingId || p.icEstado === 'eliminado' || p.icEstadoPortal === 'no_esta' || p.icEstadoPortal === 'eliminada') return null;
      return { texto: n.corto, tono: n.tono };
    }
    if (clave === 'casasymas') {
      if (!p.cymId || p.cymEstado === 'eliminado' || p.cymEstado === 'error' || typeof p.cymDestacada !== 'boolean') return null;
      return p.cymDestacada ? { texto: 'Destacada', tono: 'si' } : { texto: 'Común', tono: 'no' };
    }
    return null;
  }
  // Cada chip abre el modal de Portales en la pestaña de ese portal.
  function tgChip(id, clave, sigla, nombre, e, n) {
    const marca = e.prob ? ' ' + e.tono : '';
    const apagado = !e.prob && (e.tono === 'nada' || e.tono === 'pausa') ? ' apagado' : '';
    const aria = `${nombre}: ${e.aria || e.txt.toLowerCase()}${n ? ', ' + n.texto.toLowerCase() : ''}. Abre Portales`;
    return `<button type="button" class="tg-chip${marca}" onclick="openMLModal('${escJ(id)}',{portal:'${clave}'})" aria-label="${mvEsc(aria)}" title="${nombre}">` +
      `<span class="tg-sig"><span class="tg-sg ${sigla.toLowerCase()}">${sigla}</span><span class="tg-punto" style="background:${TG_PUNTO[e.tono] || TG_PUNTO.nada}"></span></span>` +
      `<span class="tg-est${marca}${apagado}">${mvEsc(e.txt)}</span>` +
      (n ? `<span class="tg-nivel ${n.tono}">${iconoNivel(n.tono) ? `<i class="fas ${iconoNivel(n.tono)}" aria-hidden="true"></i>` : ''}${mvEsc(n.texto)}</span>` : '') +
      `</button>`;
  }
  // La flechita de "Portales" pliega o despliega los chips de los portales. Vale
  // para todas las tarjetas y se recuerda en este navegador. Plegados, quedan tres
  // puntos de color y, si hay algo que resolver, el aviso sigue a la vista.
  function tgPlegado() { return document.documentElement.classList.contains('tg-plegado'); }
  function alternarPortalesTarjeta() {
    const plegar = !tgPlegado();
    document.documentElement.classList.toggle('tg-plegado', plegar);
    document.querySelectorAll('.tg-lab').forEach(b => b.setAttribute('aria-expanded', plegar ? 'false' : 'true'));
    try { localStorage.setItem('mvTarjetaPortales', plegar ? 'plegado' : 'abierto'); } catch (e) { /* sin almacenamiento: dura hasta recargar */ }
  }
  try { if (localStorage.getItem('mvTarjetaPortales') === 'plegado') document.documentElement.classList.add('tg-plegado'); } catch (e) { /* sin almacenamiento */ }
  // "Mi plan": cuántas propiedades tiene publicadas de las que le permite su plan
  // y hasta cuándo está paga la cuota.
  function pintarPlanAsociado(perfil) {
    const el = document.getElementById('mvPlanAsociado'); if (!el || !perfil) return;
    const uid = uidVisible();
    const max = (window.Rangos && Rangos.ASOCIADO_MAX_PROPIEDADES) || 50;
    const usadas = properties.filter(p => p.ownerId === uid && p.asociado === true &&
      ['available', 'reserved', 'tasacion', 'tasado'].indexOf(p.status || 'available') >= 0).length;
    let hasta = '';
    const h = perfil.asociadoHasta;
    if (h) {
      const d = typeof h.toDate === 'function' ? h.toDate() : new Date(h);
      if (!isNaN(d.getTime())) hasta = d.toLocaleDateString('es-UY', { day: 'numeric', month: 'long', year: 'numeric' });
    }
    const vencido = window.Rangos && Rangos.asociadoVencido(perfil);
    const num = document.getElementById('mvPlanNum');
    if (num) num.textContent = `${usadas} de ${max}`;
    const fill = document.getElementById('mvPlanFill');
    if (fill) { fill.style.width = Math.min(100, Math.round(usadas / max * 100)) + '%'; fill.classList.toggle('lleno', usadas >= max); }
    const libres = Math.max(0, max - usadas);
    el.innerHTML = (usadas >= max ? 'Llegaste al tope de tu plan: dá de baja una para subir otra.'
        : `Te ${libres === 1 ? 'queda' : 'quedan'} <b>${libres}</b> ${libres === 1 ? 'lugar' : 'lugares'} para publicar.`) +
      (hasta ? `<br>${vencido ? '<b class="venc">Cuota vencida</b> el' : 'Cuota paga hasta el'} <b>${mvEsc(hasta)}</b>.` : '') +
      (vencido ? '<br>Hasta que se renueve no podés subir ni editar propiedades.' : '');
  }
  // El asociado da de baja (o vuelve a publicar) su propiedad él mismo.
  async function cambiarBajaAsociado(id) {
    const p = properties.find(x => x.id === id); if (!p) return;
    const baja = (p.status || 'available') !== 'archived';
    const ok = confirm(baja
      ? '¿Dar de baja "' + (p.title || 'esta propiedad') + '"?\n\nDeja de verse en la web y en los portales, y libera un lugar de tu plan. La podés volver a publicar cuando quieras.'
      : '¿Volver a publicar "' + (p.title || 'esta propiedad') + '" en la web y los portales?');
    if (!ok) return;
    try {
      await db.collection('properties').doc(id).update({ status: baja ? 'archived' : 'available', updatedAt: new Date().toISOString() });
      showToast(baja ? 'Dada de baja' : 'Publicada', baja ? 'Sale de la web y de los portales' : 'Vuelve a la web y a los portales', 'fa-check');
    } catch (e) {
      console.error('cambiarBajaAsociado:', e);
      showToast('No se pudo', (e && e.code) === 'permission-denied' ? 'Revisá que tu cuota esté al día' : 'Probá de nuevo en un rato', 'fa-circle-exclamation');
    }
  }
  function textoWebTarjeta(p) {
    const v = Number(p.views) || 0, c = Number(p.contactClicks) || 0;
    return `En la web: ${v} visita${v === 1 ? '' : 's'} y ${c} contacto${c === 1 ? '' : 's'}`;
  }
  function barraGestion(p) {
    const id = p.id;
    const ml = tgEstadoML(p), ic = tgEstadoIC(p), cm = tgEstadoCM(p);
    // Un solo aviso por tarjeta: el primero que haya que resolver.
    const prob = [['infocasas', ic], ['casasymas', cm], ['ml', ml]].find(x => x[1].prob);
    let aviso = '';
    if (prob) {
      aviso = `<div class="tg-alerta${prob[1].tono === 'mal' ? ' mal' : ''}"><span>${mvEsc(prob[1].prob)}</span>` +
        `<button type="button" onclick="openMLModal('${escJ(id)}',{portal:'${prob[0]}'})">Ver y arreglar</button></div>`;
    } else if ((p.status || 'available') === 'reserved') {
      // Reservada: cada portal pausa su aviso solo y lo vuelve a mostrar si se libera.
      const pz = [['Mercado Libre', ml], ['InfoCasas', ic], ['Casas y Más', cm]].filter(x => x[1].txt === 'Pausada').map(x => x[0]);
      if (pz.length) aviso = '<div class="tg-nota">Reservada: ' + (pz.length === 1 ? `${pz[0]} se pausó solo y vuelve`
        : `${pz.slice(0, -1).join(', ')} y ${pz[pz.length - 1]} se pausaron solos y vuelven`) + ' si se libera.</div>';
    }
    // El clic dentro de la barra no abre la propiedad (la tarjeta entera es un link).
    return `<div class="tg-barra" onclick="event.stopPropagation()">` +
      `<div class="tg-cab"><button type="button" class="tg-lab" aria-expanded="${tgPlegado() ? 'false' : 'true'}" onclick="alternarPortalesTarjeta()">Portales` +
      `<i class="fas fa-chevron-down" aria-hidden="true"></i>` +
      `<span class="tg-mini" aria-hidden="true">${[ml, ic, cm].map(e => `<span style="background:${TG_PUNTO[e.tono] || TG_PUNTO.nada}"></span>`).join('')}</span></button>` +
      `<button type="button" class="tg-ver" onclick="openMLModal('${escJ(id)}')">Ver detalle<i class="fas fa-chevron-right" aria-hidden="true"></i></button></div>` +
      `<div class="tg-chips">${tgChip(id, 'ml', 'ML', 'Mercado Libre', ml, tgNivel(p, 'ml'))}${tgChip(id, 'infocasas', 'IC', 'InfoCasas', ic, tgNivel(p, 'infocasas'))}${tgChip(id, 'casasymas', 'CM', 'Casas y Más', cm, tgNivel(p, 'casasymas'))}</div>` +
      aviso +
      `<div class="tg-acts">` +
      `<button type="button" class="tg-b tg-pri" onclick="openPropertyFormTab('${escJ(id)}')"><i class="fas fa-pen" aria-hidden="true"></i>Editar</button>` +
      `<button type="button" class="tg-b" onclick="openVisitModal('${escJ(id)}')"><i class="fas fa-calendar-plus" aria-hidden="true"></i>Agendar visita</button>` +
      `<button type="button" class="tg-b tg-mas" aria-label="Más acciones" aria-haspopup="menu" aria-expanded="false" onclick="abrirMasAcciones('${escJ(id)}',this)"><i class="fas fa-ellipsis" aria-hidden="true"></i></button>` +
      `</div></div>`;
  }

  // ----- "Más acciones" -----
  // En la computadora es un menú junto al botón; en el celular, una hoja que sube
  // desde abajo. Cada opción llama a lo mismo que llamaban los íconos de antes:
  // no cambia lo que hace ninguna acción, solo dónde está.
  const MAS_ACCIONES = {
    destacar: (id) => toggleFeatured(id),
    compartir: (id) => openShareModal(id),
    portales: (id) => openMLModal(id),
    ficha: (id) => openPropertyTab(id),
    baja: (id) => irAGestion(id),
    eliminar: (id) => deleteProperty(id),
    bajaAsociado: (id) => cambiarBajaAsociado(id),
    boost: (id) => window.BoostsIC && BoostsIC.abrir(id)
  };
  let _masAcc = null;
  // Boosts de InfoCasas (boosts-infocasas.js): solo sobre una propiedad propia
  // en el mercado y si la Dirección le asignó boosts.
  function puedePedirBoost(p) {
    return !!(currentUser && p && p.ownerId === currentUser.uid && window.BoostsIC && BoostsIC.tieneBoosts() &&
      ['available', 'reserved', 'tasacion', 'tasado'].indexOf(p.status || 'available') >= 0);
  }
  function abrirMasAcciones(id, btn) {
    if (_masAcc && _masAcc.btn === btn) { cerrarMasAcciones(true); return; }
    cerrarMasAcciones(false);
    const p = properties.find(x => x.id === id);
    if (!p) return;
    const dirV = currentUser ? isAdminUser() : esDireccionPerfil(perfilVisible());
    const st = p.status || 'available';
    const dest = isEffectivelyFeatured(p);
    const dias = dest ? (Number(diasDeDestacado(p)) || 0) : 0;
    const op = (acc, ic, txt, sub, cls) => `<button type="button" class="ma-op${cls ? ' ' + cls : ''}" role="menuitem" data-acc="${acc}">` +
      `<i class="${ic}" aria-hidden="true"></i><span>${txt}<small>${sub}</small></span></button>`;
    let html = `<div class="ma-cab"><div class="ma-asa" aria-hidden="true"></div><div class="ma-tit">Más acciones</div><div class="ma-sub">${mvEsc(p.title || '')}</div></div>`;
    if (p.asociado === true && !dirV) {
      // Agente asociado: sin destacados; la baja la hace él (los portales la bajan solos).
      // La venta o el alquiler los registra y confirma en el Mapa de cierres.
      html += op('compartir', 'fas fa-share-nodes', 'Compartir', 'Con foto en WhatsApp y redes');
      html += op('portales', 'fas fa-bullhorn', 'Portales', 'Mercado Libre, InfoCasas y Casas y Más');
      html += op('ficha', 'fas fa-arrow-up-right-from-square', 'Ver ficha pública', 'Como la ve el cliente');
      if (puedePedirBoost(p)) html += op('boost', 'fas fa-rocket', 'Pedir boost en InfoCasas', 'Destacado, Asciende o Etiqueta de tu paquete', 'oro');
      html += '<div class="ma-sep" role="separator"></div>';
      html += st === 'archived'
        ? op('bajaAsociado', 'fas fa-rotate-left', 'Volver a publicar', 'Ocupa un lugar de tu plan')
        : op('bajaAsociado', 'fas fa-circle-stop', 'Dar de baja', 'Sale de la web y de los portales');
    } else {
    html += op('destacar', 'fas fa-star', dest ? 'Cambiar o quitar el destacado' : 'Destacar en la web',
      dest ? `Destacada: vence en ${dias} día${dias === 1 ? '' : 's'}` : 'Aparece primero en la web', 'oro');
    html += op('compartir', 'fas fa-share-nodes', 'Compartir', 'Con foto en WhatsApp y redes');
    html += op('portales', 'fas fa-bullhorn', 'Portales', 'Mercado Libre, InfoCasas y Casas y Más');
    html += op('ficha', 'fas fa-arrow-up-right-from-square', 'Ver ficha pública', 'Como la ve el cliente');
    if (puedePedirBoost(p)) html += op('boost', 'fas fa-rocket', 'Pedir boost en InfoCasas', 'Destacado, Asciende o Etiqueta de tu paquete');
    const cierre = [];
    // Dar de baja solo tiene sentido mientras la propiedad está en el mercado.
    if (st === 'available' || st === 'reserved') cierre.push(op('baja', 'fas fa-circle-stop', 'Dar de baja', 'Se hace cerrando la gestión del cliente'));
    if (dirV) cierre.push(op('eliminar', 'fas fa-trash-can', 'Eliminar propiedad', 'Solo Dirección. Pide confirmación', 'peligro'));
    if (cierre.length) html += '<div class="ma-sep" role="separator"></div>' + cierre.join('');
    }
    const el = document.createElement('div');
    el.className = 'ma';
    el.setAttribute('role', 'menu');
    el.setAttribute('aria-label', 'Más acciones');
    el.innerHTML = html;
    const movil = window.matchMedia('(max-width: 640px)').matches;
    let fondo = null;
    if (movil) {
      el.classList.add('hoja');
      fondo = document.createElement('div');
      fondo.className = 'ma-fondo';
      fondo.addEventListener('click', (e) => { e.stopPropagation(); cerrarMasAcciones(true); });
      document.body.appendChild(fondo);
    }
    document.body.appendChild(el);
    el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-acc]');
      if (!b) return;
      cerrarMasAcciones(false);
      const f = MAS_ACCIONES[b.dataset.acc];
      if (f) f(id);
    });
    el.addEventListener('keydown', masAccTeclas);
    btn.setAttribute('aria-expanded', 'true');
    _masAcc = { el, fondo, btn };
    masAccUbicar();
    document.addEventListener('pointerdown', masAccAfuera, true);
    if (!movil) {
      // Si la página se mueve, el menú acompaña al botón (y se cierra cuando el
      // botón sale de la pantalla).
      window.addEventListener('resize', masAccUbicar);
      window.addEventListener('scroll', masAccUbicar, true);
    }
    const primera = el.querySelector('.ma-op');
    if (primera) primera.focus({ preventScroll: true });
  }
  function masAccTeclas(e) {
    if (!_masAcc) return;
    const ops = [..._masAcc.el.querySelectorAll('.ma-op')];
    const i = ops.indexOf(document.activeElement);
    if (e.key === 'Escape') { e.preventDefault(); cerrarMasAcciones(true); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); ops[(i + 1) % ops.length].focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); ops[(i - 1 + ops.length) % ops.length].focus(); }
    else if (e.key === 'Home') { e.preventDefault(); ops[0].focus(); }
    else if (e.key === 'End') { e.preventDefault(); ops[ops.length - 1].focus(); }
    else if (e.key === 'Tab') { cerrarMasAcciones(false); }
  }
  function masAccAfuera(e) {
    if (!_masAcc) return;
    const t = e.target;
    // En el celular el fondo oscuro se cierra con su propio clic: si se cerrara
    // acá, ese mismo toque terminaría abriendo la tarjeta que queda debajo.
    if (_masAcc.el.contains(t) || _masAcc.btn.contains(t) || t === _masAcc.fondo) return;
    cerrarMasAcciones(false);
  }
  // En la computadora: debajo del botón, alineado a su borde derecho; si no
  // entra, arriba. La hoja del celular no se mueve. Al abrir se ubica siempre;
  // después (al mover la página) se cierra si el botón sale de la pantalla.
  function masAccUbicar(e) {
    if (!_masAcc || _masAcc.fondo) return;
    const { el, btn } = _masAcc;
    const r = btn.getBoundingClientRect();
    if (e && (!btn.isConnected || r.bottom < 0 || r.top > window.innerHeight)) { cerrarMasAcciones(false); return; }
    const w = el.offsetWidth, h = el.offsetHeight;
    let top = r.bottom + 6;
    if (top + h > window.innerHeight - 8) top = r.top - h - 6;
    el.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w)) + 'px';
    el.style.top = Math.max(8, Math.min(top, window.innerHeight - h - 8)) + 'px';
  }
  function cerrarMasAcciones(devolverFoco) {
    if (!_masAcc) return;
    const { el, fondo, btn } = _masAcc;
    _masAcc = null;
    el.remove();
    if (fondo) fondo.remove();
    document.removeEventListener('pointerdown', masAccAfuera, true);
    window.removeEventListener('resize', masAccUbicar);
    window.removeEventListener('scroll', masAccUbicar, true);
    btn.setAttribute('aria-expanded', 'false');
    if (devolverFoco && btn.isConnected) btn.focus({ preventScroll: true });
  }

  // ===== ANILLO DE CALIDAD DE MERCADO LIBRE =====
  // Reemplaza a la etiqueta amarilla, que solo abría el modal sin decir nada. El
  // porcentaje sale de `mlHealth`, cacheado en la propiedad: lo escribe estadoML
  // cada vez que alguien abre el modal y lo refresca un cron diario para toda la
  // cartera. Así la grilla no le pega a la API de Mercado Libre por cada tarjeta.
  function anilloML(p) {
    const abrir = `event.stopPropagation();openMLModal('${p.id}')`;
    if (!p.mlItemId) {
      // Sin publicar: el botón mantiene su significado viejo (abrir para publicar).
      return `<button class="card-action-btn ml-sin" onclick="${abrir}" title="No está publicada en Mercado Libre"><i class="fas fa-tag"></i></button>`;
    }
    if (p.mlHealth == null) {
      return `<button class="card-action-btn ml-sin" onclick="${abrir}" title="Publicada — calidad todavía sin medir"><i class="fas fa-tag"></i></button>`;
    }
    const pct = Math.round(p.mlHealth * 100);
    const col = pct >= 80 ? '#1e9e6a' : (pct >= 50 ? '#C9A227' : '#c0392b');
    // Circunferencia de un radio 13 = 81.68. El trazo se recorta con dasharray.
    const arco = (81.68 * pct / 100).toFixed(1);
    const cuando = p.mlHealthAt ? ` (medida el ${new Date(p.mlHealthAt).toLocaleDateString('es-UY')})` : '';
    return `<button class="card-action-btn ml-anillo" onclick="${abrir}" title="Calidad del aviso en Mercado Libre: ${pct}%${cuando}">
        <svg viewBox="0 0 32 32" aria-hidden="true"><circle class="pista" cx="16" cy="16" r="13"></circle><circle class="arco" cx="16" cy="16" r="13" stroke="${col}" stroke-dasharray="${arco} 81.68"></circle></svg>
        <span style="color:${col}">${pct}</span>
      </button>`;
  }

  // ===== UNA SOLA PUERTA PARA DAR DE BAJA =====
  // Una propiedad no se saca de circulación por sí sola: se saca como CONSECUENCIA
  // de cerrar la gestión del cliente (Cerrado / Cerró por afuera / Perdido). El
  // backend hace el resto solo: mueve el estado de la propiedad, pide confirmación
  // al admin si hay que despublicar, y el espejo de estado baja el aviso de los
  // portales. Este atajo NO cambia nada: solo lleva al agente a la gestión correcta.
  async function irAGestion(propId) {
    showToast('Buscando la gestión', 'La baja se hace desde el cliente', 'fa-arrow-right-long');
    try {
      const q = await db.collection('gestiones').where('propertyId', '==', propId).get();
      if (!q.empty) {
        // Si la propiedad tiene más de una gestión (varios interesados), va a la
        // que se tocó último: es la que el agente está trabajando.
        const g = q.docs
          .map(d => ({ id: d.id, ...d.data() }))
          .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))[0];
        window.location.href = 'clientes.html?gestion=' + encodeURIComponent(g.id);
        return;
      }
      // Sin gestión todavía: propiedad de las viejas, asociada por clientId.
      const p = properties.find(x => x.id === propId);
      if (p && p.clientId) { window.location.href = 'clientes.html?cliente=' + encodeURIComponent(p.clientId); return; }
      showToast('Sin cliente asociado', 'Asociala a un cliente desde Clientes → Nueva gestión y cerrala desde ahí', 'fa-user-slash');
    } catch (e) {
      console.error('irAGestion:', e);
      showToast('No se pudo abrir la gestión', 'Entrá a Clientes y cerrá la gestión de esta propiedad', 'fa-exclamation-triangle');
    }
  }
  async function deleteProperty(id) {
    if (!isAdminUser()) { showToast('Solo administradores', 'La baja se hace cerrando la gestión del cliente en Clientes.', 'fa-lock'); return; }
    if (!confirm('¿Eliminar esta propiedad DEFINITIVAMENTE? Esta acción no se puede deshacer.\n\nOjo: para sacarla de circulación NO hace falta borrarla — alcanza con cerrar su gestión en Clientes (Cerrado / Cerró por afuera / Perdido) y la propiedad se da de baja sola, conservando toda su historia.')) return;
    await db.collection('properties').doc(id).delete()
  }
  // Repinta la vitrina después de destacar. No llama directo a filterProperties()
  // porque esa función lee los inputs de filtro, y si estás en una vista donde no
  // existen, revienta — y como el repintado va dentro del try del destacado, el
  // agente vería "No se pudo destacar" cuando en realidad sí se destacó.
  function refrescarVitrina() {
    try {
      if (document.getElementById('filterSearch')) { filterProperties(); }
      else { renderProperties(properties.filter(enVitrina)); }
    } catch (e) {
      console.warn('refrescarVitrina:', e);
      try { renderProperties(properties.filter(enVitrina)); } catch (e2) { }
    }
    try { updateStats(); } catch (e) { }
    repintarPerfilSiVisible();
  }

  // ==========================================================================
  // DESTACADOS
  // --------------------------------------------------------------------------
  // El tiempo pertenece al DESTACADO, no a la propiedad. Cambiar de propiedad
  // NO reinicia el vencimiento: el backend conserva validUntil del entitlement.
  // Antes, sacar y volver a poner regalaba 30 dias nuevos cada vez.
  //
  // Nada de esto se escribe desde el navegador: lo hace una Cloud Function que
  // valida rango, cupo, estado y ficha. La regla de Firestore bloquea 'featured'
  // para el cliente, asi que un update directo fallaria igual.
  //
  // No hay barra fija en la vitrina: el estado se ve al tocar la estrella de una
  // propiedad. Asi el dato aparece donde el agente lo necesita y no ocupa lugar
  // en la grilla. estadoDestacados se llama al abrir el modal, no al cargar la
  // pagina: es una Cloud Function y no vale gastarla en cada visita.
  // ==========================================================================

  function cerrarModalDest() { document.getElementById('destOverlay')?.remove(); }

  function modalDest(html) {
    cerrarModalDest();
    const ov = document.createElement('div');
    ov.className = 'ctr-overlay'; ov.id = 'destOverlay';
    ov.onclick = e => { if (e.target === ov) ov.remove(); };
    ov.innerHTML = `<div class="ctr-modal">${html}</div>`;
    document.body.appendChild(ov);
    return ov;
  }

  async function estadoDestacadosFresco() {
    try {
      const res = await firebase.functions().httpsCallable('estadoDestacados')({});
      return (res && res.data) || null;
    } catch (e) {
      console.warn('estadoDestacados:', e);
      return null;
    }
  }

  function fechaCorta(iso) {
    const d = parseFeaturedDate(iso);
    return d ? d.toLocaleDateString('es-UY', { day: '2-digit', month: '2-digit', year: 'numeric' }) : '—';
  }

  // Estrella de una propiedad YA destacada: informa y deja liberarla.
  async function abrirModalDestacado(id) {
    const p = properties.find(pr => pr.id === id);
    if (!p) return;
    modalDest(`<h3><i class="fas fa-star" style="color:#f5b301"></i> Destacado</h3>
      <p style="font-size:.86rem;color:var(--gray-600,#555)">Cargando…</p>`);
    const est = await estadoDestacadosFresco();
    const slot = est && (est.slots || []).find(sl => sl.propertyId === id);
    const dias = diasDeDestacado(p);
    const tipo = slot && slot.tipo === 'comprado' ? 'Destacado extra (comprado con puntos)' : 'Lugar de tu rango';

    modalDest(`<h3><i class="fas fa-star" style="color:#f5b301"></i> Destacado activo</h3>
      <p style="font-size:.9rem;margin:0 0 10px"><strong>${mvEsc(p.title || 'Propiedad')}</strong></p>
      <div style="background:var(--gray-50,#f8fafc);border-radius:10px;padding:12px;font-size:.84rem;line-height:1.6;margin-bottom:12px">
        <div>${tipo}</div>
        <div>Vence el <strong>${fechaCorta(slot ? slot.validUntil : p.featuredHasta)}</strong> · quedan ${dias} d&iacute;a${dias === 1 ? '' : 's'}</div>
        ${est ? `<div>Estás usando ${est.usados} de ${est.cupo} lugares</div>` : ''}
      </div>
      <p style="font-size:.79rem;color:var(--gray-600,#555);margin:0 0 12px">
        Si lo liberás, conservás esos ${dias} d&iacute;a${dias === 1 ? '' : 's'} para usarlos en otra propiedad.
        Cambiar de propiedad <strong>no renueva</strong> el per&iacute;odo.
      </p>
      <div class="ctr-modal-actions">
        <button class="ctr-btn" onclick="cerrarModalDest()">Cerrar</button>
        <button class="ctr-btn primary" onclick="liberarDestacado('${escJ(id)}')">Liberar destacado</button>
      </div>`);
  }

  // Estrella de una propiedad SIN destacar cuando no queda ningun lugar libre.
  // Antes el backend ofrecia "sumar uno extra por 2 puntos" y no existia forma
  // de aceptarlo: el mensaje ofrecia algo que el agente no podia hacer.
  async function abrirModalSinLugar(id, mensaje) {
    const p = properties.find(pr => pr.id === id);
    const est = await estadoDestacadosFresco();
    const ocupados = est ? (est.slots || []).filter(sl => sl.propertyId) : [];
    const lista = ocupados.map(sl => {
      const pr = properties.find(x => x.id === sl.propertyId);
      const d = parseFeaturedDate(sl.validUntil);
      const dd = d ? Math.max(0, Math.ceil((d.getTime() - Date.now()) / 86400000)) : 0;
      return `<div style="display:flex;justify-content:space-between;gap:10px;padding:7px 0;border-bottom:1px solid var(--gray-200,#e5e7eb)">
        <span>${mvEsc((pr && pr.title) || 'Propiedad')}</span>
        <span style="white-space:nowrap;opacity:.7">${dd} d.</span>
      </div>`;
    }).join('');

    const extra = est && est.puedeComprarExtra
      ? `<button class="ctr-btn primary" onclick="destacarPropiedad('${escJ(id)}', true)">
           Sumar extra por ${est.costoExtra} puntos</button>`
      : '';

    modalDest(`<h3><i class="fas fa-star" style="color:#f5b301"></i> No te quedan lugares</h3>
      <p style="font-size:.86rem;margin:0 0 10px">${mvEsc(mensaje || 'Ya tenés todos tus destacados en uso.')}</p>
      ${ocupados.length ? `<div style="font-size:.84rem;margin-bottom:12px">${lista}</div>` : ''}
      <p style="font-size:.79rem;color:var(--gray-600,#555);margin:0 0 12px">
        Podés liberar uno desde su estrella y ponerlo acá conservando los días que le quedan,
        ${est && est.puedeComprarExtra
          ? `o sumar un destacado extra por ${est.costoExtra} puntos. El extra dura 30 días, no se renueva y los puntos no se devuelven.`
          : 'o esperar a que alguno venza.'}
      </p>
      <div class="ctr-modal-actions">
        <button class="ctr-btn" onclick="cerrarModalDest()">Cerrar</button>
        ${extra}
      </div>`);
  }

  async function destacarPropiedad(id, conExtra) {
    const p = properties.find(pr => pr.id === id);
    if (!p) return;
    try {
      cerrarModalDest();
      showToast(conExtra ? 'Comprando el extra…' : 'Destacando…', '', 'fa-spinner');
      const res = await firebase.functions().httpsCallable('activarDestacado')({
        propertyId: id, conExtra: !!conExtra,
      });
      p.featured = true;
      if (res && res.data) p.featuredHasta = res.data.hasta;
      // El extra se pagó con puntos: el menú tiene que mostrar los que quedan.
      if (conExtra) finanzasMenuVencidas();
      refrescarVitrina();
      const dias = diasDeDestacado(p);
      showToast('Propiedad destacada',
        `Va arriba ${dias} día${dias === 1 ? '' : 's'} más · ${res.data.usados} de ${res.data.cupo} en uso`, 'fa-star');
    } catch (err) {
      console.error('destacado:', err);
      // Cupo lleno no es un error a secas: es el momento de ofrecer el extra.
      if (err && err.code === 'resource-exhausted' && !conExtra) {
        abrirModalSinLugar(id, err.message);
        return;
      }
      // El resto de los mensajes de la funcion ya vienen explicados (falta de
      // fotos, propiedad no disponible), asi que se muestran tal cual.
      showToast('No se pudo destacar', (err && err.message) || 'Probá de nuevo', 'fa-circle-exclamation');
    }
  }

  async function liberarDestacado(id) {
    const p = properties.find(pr => pr.id === id);
    if (!p) return;
    const dias = diasDeDestacado(p);
    try {
      cerrarModalDest();
      showToast('Liberando…', '', 'fa-spinner');
      await firebase.functions().httpsCallable('quitarDestacado')({ propertyId: id });
      p.featured = false; p.featuredHasta = '';
      refrescarVitrina();
      showToast('Destacado liberado', `Te quedan ${dias} día${dias === 1 ? '' : 's'} para usarlo en otra propiedad`, 'fa-star');
    } catch (err) {
      console.error('liberar destacado:', err);
      showToast('No se pudo liberar', (err && err.message) || 'Probá de nuevo', 'fa-circle-exclamation');
    }
  }

  async function toggleFeatured(id) {
    // Con la copia guardada de la vitrina a la vista todavía no están los datos
    // completos (ni la sesión confirmada): destacar espera a la lista real.
    if (!window._propsCargadas || !currentUser) { showToast('Un segundo…', 'Estamos terminando de cargar las propiedades', 'fa-spinner'); return; }
    const p = properties.find(pr => pr.id === id);
    if (!p) return;
    if (isEffectivelyFeatured(p)) return abrirModalDestacado(id);
    return destacarPropiedad(id, false);
  }

  // ===== Compartir una propiedad =====
  // La ventana muestra la ficha (foto, precio, zona), las redes y el link de la
  // web. Para el equipo suma los LINKS DIRECTOS de cada portal, que ahora salen
  // solos de lo que guarda cada publicación:
  //   · Mercado Libre: el permalink que guarda el servidor al publicar.
  //   · InfoCasas: infocasas.com.uy/detalle/{número} con el número que guarda la
  //     publicación por API (icUrlAviso). Antes había que pegarlo a mano; pegar
  //     queda solo como último recurso para avisos viejos sin ese número.
  //   · Casas y Más: casasymas.com.uy/propiedad/{id}.
  let currentShareProperty = null;

  // Link para compartir una propiedad. Pasa por la función "ver" del servidor:
  // a WhatsApp, Facebook y compañía les muestra la foto de portada, el precio y
  // la zona (las redes no ejecutan JavaScript, así que propiedad.html sola no les
  // puede mostrar nada), y a las personas las lleva a la página de siempre.
  function urlCompartirPropiedad(id) {
    const pid = (typeof firebaseConfig !== 'undefined' && firebaseConfig && firebaseConfig.projectId) || 'mi-cartera-inmobiliaria';
    return `https://us-central1-${pid}.cloudfunctions.net/ver/${encodeURIComponent(id)}`;
  }

  function openShareModal(id) {
    const p = properties.find(pr => pr.id === id);
    if (!p) return;
    currentShareProperty = p;
    const url = urlCompartirPropiedad(id);
    document.getElementById('shareTitle').textContent = p.title || 'Propiedad';
    document.getElementById('sharePrice').textContent = formatPrice(p.price, p.currency || 'USD') + (p.type === 'rent' ? '/mes' : '');
    document.getElementById('shareLocation').textContent = getLocationString(p);
    const img = document.getElementById('shareImg');
    if (img) {
      const f = p.images && p.images[0] ? safeUrl(p.images[0]) : '';
      img.innerHTML = f ? `<img src="${f}" alt="">` : '<i class="fas fa-house"></i>';
    }
    const op = document.getElementById('shareOp');
    if (op) { op.textContent = p.type === 'rent' ? 'Alquiler' : 'Venta'; op.className = 'shr-op ' + (p.type === 'rent' ? 'rent' : 'sale'); }
    document.getElementById('shareUrlInput').value = url;
    // "Más apps" (Instagram, Mensajes, Telegram...) = la hoja de compartir del
    // teléfono. Solo aparece donde el navegador la ofrece.
    const nat = document.getElementById('shareNativo');
    if (nat) nat.hidden = !navigator.share;
    _icEditando = false;
    renderSharePortales(p);
    prepararFichaPDF(p);
    openModal('shareModal')
  }

  // ===== Ficha en PDF y link para un colega de otra inmobiliaria =====
  // El PDF lo arma public-compartir/ficha-pdf.js. El link para colegas lleva a una
  // página sin marca ni contacto nuestro (función fichaColega): el colega pone su
  // nombre y su WhatsApp y comparte la ficha con sus datos.
  let _fichaLib = null;
  function cargarLibFicha() {
    if (_fichaLib) return _fichaLib;
    const cargar = (src) => new Promise((ok, mal) => {
      const s = document.createElement('script');
      s.src = src; s.onload = ok; s.onerror = () => mal(new Error('No se pudo cargar ' + src));
      document.head.appendChild(s);
    });
    _fichaLib = Promise.all([cargar('public-compartir/ficha-datos.js?v=20261223a'), cargar('public-compartir/ficha-pdf.js?v=20261223c')])
      .catch(e => { _fichaLib = null; throw e; });
    return _fichaLib;
  }
  function urlColega(id) { return `${FichaPDF.SITIO}/c/${encodeURIComponent(id)}`; }
  async function prepararFichaPDF(p) {
    const pdf = document.getElementById('sharePdf'), colega = document.getElementById('shareColega');
    pdf.hidden = true; colega.hidden = true;
    try {
      await cargarLibFicha();
      const hay = await FichaPDF.disponible();
      if (currentShareProperty !== p) return;   // ya se abrió otra
      const st = p.status || 'available';
      pdf.hidden = !hay || st === 'archived' || st === 'cerrado_externo';
      // Solo el equipo, y solo mientras está en el mercado (igual que la función).
      colega.hidden = !hay || !currentUser || ['available', 'reserved'].indexOf(st) < 0;
      document.getElementById('shareColegaVer').href = urlColega(p.id);
    } catch (e) { console.warn('Ficha PDF:', e && e.message); }
  }
  async function descargarFichaPDF() {
    const p = currentShareProperty, btn = document.getElementById('sharePdf');
    if (!p || btn.disabled) return;
    const antes = btn.innerHTML;
    btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Armando el PDF…';
    try {
      // La copia pública y no la del CRM: así el PDF nunca lleva datos internos.
      const [v, a] = await Promise.all([db.collection('vitrina').doc(p.id).get(), p.ownerId ? db.collection('perfiles').doc(p.ownerId).get() : null]);
      if (!v.exists) throw new Error('la propiedad no está en la web');
      await FichaPDF.descargarMalave({ id: p.id, ...v.data() }, a && a.exists ? a.data() : null);
    } catch (e) {
      console.error('Ficha PDF:', e);
      showToast('No se pudo armar el PDF', 'Probá de nuevo en un momento', 'fa-exclamation-triangle');
    }
    btn.disabled = false; btn.innerHTML = antes;
  }
  function mandarLinkColega() {
    const p = currentShareProperty; if (!p) return;
    window.open(`https://wa.me/?text=${encodeURIComponent(`Te paso la ficha para tu cliente: ${p.title}\nPoné tu nombre y tu WhatsApp, y la compartís con tu contacto:\n${urlColega(p.id)}`)}`, '_blank');
  }
  function copiarLinkColega() {
    const p = currentShareProperty; if (!p) return;
    _copiarTexto(urlColega(p.id), 'Link para el colega copiado', 'Él pone su contacto y lo comparte con su cliente');
  }

  // Links de cada portal para una propiedad. estado: 'ok' (hay link), 'espera'
  // (publicándose), 'no' (no está publicada), 'sinlink' (publicada, sin link).
  function linksPortales(p) {
    const out = [];
    // Mercado Libre
    let mlUrl = safeUrl(p.mlPermalink);
    if (!mlUrl && p.mlItemId) {
      const m = String(p.mlItemId).match(/^([A-Z]{3})(\d+)$/);
      if (m) mlUrl = `https://articulo.mercadolibre.com.uy/${m[1]}-${m[2]}`;
    }
    out.push({ key: 'ml', nombre: 'Mercado Libre', sigla: 'ML', url: mlUrl, estado: mlUrl ? 'ok' : 'no', nota: mlUrl ? '' : 'No está publicada en Mercado Libre' });
    // InfoCasas
    const icVivo = p.icListingId && p.icEstado !== 'eliminado' && p.icEstado !== 'error';
    const icUrl = icUrlAviso(p);
    if (icVivo && p.icEstado === 'pendiente' && !p.icFrPropertyId) {
      out.push({ key: 'ic', nombre: 'InfoCasas', sigla: 'IC', url: '', estado: 'espera', nota: 'Publicándose: el link aparece solo cuando InfoCasas la confirma' });
    } else if ((icVivo || p.infocasasUrl) && icUrl) {
      out.push({ key: 'ic', nombre: 'InfoCasas', sigla: 'IC', url: icUrl, estado: 'ok', nota: '' });
    } else if (icVivo) {
      out.push({ key: 'ic', nombre: 'InfoCasas', sigla: 'IC', url: '', estado: 'sinlink', nota: 'Publicada, pero sin el número del aviso' });
    } else {
      out.push({ key: 'ic', nombre: 'InfoCasas', sigla: 'IC', url: '', estado: 'no', nota: 'No está publicada en InfoCasas' });
    }
    // Casas y Más
    const cymVivo = p.cymId && p.cymEstado !== 'eliminado' && p.cymEstado !== 'error';
    out.push(cymVivo
      ? { key: 'cym', nombre: 'Casas y Más', sigla: 'CM', url: `https://casasymas.com.uy/propiedad/${encodeURIComponent(p.cymId)}`, estado: 'ok', nota: '' }
      : { key: 'cym', nombre: 'Casas y Más', sigla: 'CM', url: '', estado: 'no', nota: 'No está publicada en Casas y Más' });
    return out;
  }

  let _icEditando = false;
  function renderSharePortales(p){
    const box = document.getElementById('sharePortales');
    if (!box) return;
    // Solo el equipo: es una herramienta de trabajo, no algo del visitante.
    if (!currentUser){ box.hidden = true; box.innerHTML = ''; return; }
    const puedeEditar = (p.ownerId === currentUser.uid) || isAdminUser();
    const links = [{ key: 'web', nombre: 'Web MALAVE', sigla: 'M', url: urlCompartirPropiedad(p.id), estado: 'ok', nota: '' }].concat(linksPortales(p));
    const acciones = (l) => `<div class="shr-pl-acc">
        <button type="button" onclick="copiarLinkPortal('${l.key}')" title="Copiar el link" aria-label="Copiar el link de ${l.nombre}"><i class="fas fa-copy"></i></button>
        <button type="button" class="wa" onclick="compartirPortalWhatsApp('${l.key}')" title="Mandar por WhatsApp" aria-label="Mandar por WhatsApp el link de ${l.nombre}"><i class="fab fa-whatsapp"></i></button>
        <a href="${l.url}" target="_blank" rel="noopener" title="Abrir el aviso" aria-label="Abrir el aviso en ${l.nombre}"><i class="fas fa-arrow-up-right-from-square"></i></a>
      </div>`;
    const filas = links.map(l => {
      let cuerpo, extra = '';
      if (l.estado === 'ok') {
        const corto = l.url.replace(/^https?:\/\/(www\.)?/, '');
        cuerpo = `<span class="shr-pl-url" title="${mvEsc(l.url)}">${mvEsc(corto)}</span>`;
      } else {
        cuerpo = `<span class="shr-pl-nota">${mvEsc(l.nota)}</span>`;
      }
      // InfoCasas sin número (avisos viejos): se puede pegar a mano, y el que ya
      // se pegó se puede corregir.
      if (l.key === 'ic' && puedeEditar && (l.estado === 'sinlink' || (l.estado === 'ok' && p.infocasasUrl && !p.icFrPropertyId))) {
        extra = _icEditando
          ? `<div class="shr-pl-pegar"><input id="icUrlInput" type="url" placeholder="Pegá el link del aviso en InfoCasas" value="${mvEsc(p.infocasasUrl||'')}"><button type="button" onclick="guardarLinkInfocasas()">Guardar</button></div>`
          : `<button type="button" class="shr-pl-mini" onclick="editarLinkInfocasas()"><i class="fas fa-pen"></i> ${p.infocasasUrl ? 'Corregir link' : 'Pegar link'}</button>`;
      }
      return `<div class="shr-pl ${l.estado === 'ok' ? '' : 'off'}">
          <span class="shr-pl-logo ${l.key}">${l.sigla}</span>
          <div class="shr-pl-tx"><strong>${l.nombre}${l.estado === 'espera' ? ' <i class="fas fa-spinner fa-spin"></i>' : ''}</strong>${cuerpo}${extra}</div>
          ${l.estado === 'ok' ? acciones(l) : ''}
        </div>`;
    }).join('');
    const hayVarios = links.filter(l => l.estado === 'ok').length > 1;
    box.innerHTML = `<div class="shr-sec">Links directos <span>para el equipo</span></div>${filas}` +
      (hayVarios ? `<button type="button" class="shr-todos" onclick="copiarTodosLosLinks()"><i class="fas fa-clone"></i> Copiar todos los links</button>` : '');
    box.hidden = false;
  }

  function _linkPortal(cual) {
    const p = currentShareProperty; if (!p) return null;
    if (cual === 'web') return { nombre: 'la web', url: urlCompartirPropiedad(p.id) };
    const l = linksPortales(p).find(x => x.key === cual);
    return l && l.url ? { nombre: l.nombre, url: l.url } : null;
  }
  function _copiarTexto(texto, titulo, detalle) {
    const ok = () => showToast(titulo, detalle, 'fa-link');
    const aMano = () => {
      const t = document.createElement('textarea');
      t.value = texto; t.setAttribute('readonly', ''); t.style.position = 'fixed'; t.style.opacity = '0';
      document.body.appendChild(t); t.select();
      try { document.execCommand('copy'); ok(); }
      catch (e) { showToast('No se pudo copiar', 'Mantené apretado el link para copiarlo', 'fa-exclamation-triangle'); }
      t.remove();
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(texto).then(ok).catch(aMano);
    else aMano();
  }
  function copiarLinkPortal(cual){
    const l = _linkPortal(cual); if (!l) return;
    _copiarTexto(l.url, 'Link copiado', cual === 'web' ? 'El link de la web está listo para pegar' : 'El aviso de ' + l.nombre + ' está listo para pegar');
  }
  function compartirPortalWhatsApp(cual) {
    const l = _linkPortal(cual); if (!l) return;
    window.open(`https://wa.me/?text=${encodeURIComponent(getShareText() + '\n' + l.url)}`, '_blank');
  }
  function copiarTodosLosLinks() {
    const p = currentShareProperty; if (!p) return;
    const filas = [`MALAVE: ${urlCompartirPropiedad(p.id)}`].concat(linksPortales(p).filter(l => l.url).map(l => `${l.nombre}: ${l.url}`));
    _copiarTexto(getShareText() + '\n' + filas.join('\n'), 'Links copiados', 'La ficha y los links de cada portal, listos para pegar');
  }

  function editarLinkInfocasas(){ _icEditando = true; if (currentShareProperty) renderSharePortales(currentShareProperty); setTimeout(() => document.getElementById('icUrlInput')?.focus(), 50); }

  async function guardarLinkInfocasas(){
    const p = currentShareProperty; if (!p) return;
    const inp = document.getElementById('icUrlInput');
    const v = ((inp && inp.value) || '').trim();
    if (v && (v.indexOf('infocasas.com') === -1 || !safeUrl(v))){
      showToast('Ese link no parece de InfoCasas', 'Pegá la URL completa del aviso publicado (empieza con https://www.infocasas.com.uy/...)', 'fa-exclamation-triangle');
      return;
    }
    try {
      await db.collection('properties').doc(p.id).update({ infocasasUrl: v });
      p.infocasasUrl = v;
      _icEditando = false;
      renderSharePortales(p);
      showToast(v ? 'Link de InfoCasas guardado' : 'Link de InfoCasas quitado', v ? 'Ahora todos los agentes lo pueden copiar desde Compartir' : '', 'fa-check');
    } catch (e) {
      console.error('No se pudo guardar el link de InfoCasas:', e);
      showToast('No se pudo guardar', (e && e.message) || 'Probá de nuevo', 'fa-exclamation-triangle');
    }
  }

  function getShareText() {
    if (!currentShareProperty) return '';
    const p = currentShareProperty;
    const det = [p.bedrooms ? `🛏 ${p.bedrooms} dormitorio${p.bedrooms == 1 ? '' : 's'}` : '', p.bathrooms ? `🚿 ${p.bathrooms} baño${p.bathrooms == 1 ? '' : 's'}` : '', p.totalArea ? `📐 ${p.totalArea} m²` : ''].filter(Boolean).join(' · ');
    return `${p.type==='sale'?'🏠 EN VENTA':'🔑 EN ALQUILER'}: ${p.title}\n💰 ${formatPrice(p.price,p.currency||'USD')}${p.type==='rent'?'/mes':''}\n📍 ${getLocationString(p)}` + (det ? `\n${det}` : '') + '\n';
  }
  const _urlCompartir = () => document.getElementById('shareUrlInput').value;

  function shareToWhatsApp() {
    window.open(`https://wa.me/?text=${encodeURIComponent(getShareText() + '\n' + _urlCompartir())}`, '_blank')
  }
  function shareToFacebook() {
    window.open(`https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(_urlCompartir())}`, '_blank')
  }
  function shareToTwitter() {
    window.open(`https://twitter.com/intent/tweet?text=${encodeURIComponent(getShareText())}&url=${encodeURIComponent(_urlCompartir())}`, '_blank')
  }
  function shareToTelegram() {
    window.open(`https://t.me/share/url?url=${encodeURIComponent(_urlCompartir())}&text=${encodeURIComponent(getShareText())}`, '_blank')
  }
  function shareToLinkedin() {
    window.open(`https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(_urlCompartir())}`, '_blank')
  }
  function shareToEmail() {
    const p = currentShareProperty || {};
    window.location.href = `mailto:?subject=${encodeURIComponent((p.title || 'Propiedad') + ' | MALAVE')}&body=${encodeURIComponent(getShareText() + '\n' + _urlCompartir())}`;
  }
  // La hoja de compartir del teléfono: Instagram, Mensajes, Telegram, Gmail…
  function compartirNativo() {
    const p = currentShareProperty || {};
    if (!navigator.share) { copyShareLink(); return; }
    navigator.share({ title: (p.title || 'Propiedad') + ' | MALAVE', text: getShareText(), url: _urlCompartir() }).catch(() => {});
  }
  function copyShareLink() {
    _copiarTexto(_urlCompartir(), 'Enlace copiado', 'El link está listo para compartir');
  }
  // "Borrar leídas": borra SOLO lo que ya se leyó. Antes "Limpiar" borraba TODO
  // —también lo sin leer y las decisiones de despublicación pendientes, que tienen
  // los botones adentro— y con más de 500 avisos fallaba entero (es el máximo de
  // un lote de Firestore). Ahora va en lotes y deja lo importante.
  async function clearAllNotifications(e) {
    if (e && e.stopPropagation) e.stopPropagation();
    if (!currentUser) return;
    if (!confirm('¿Borrar las notificaciones que ya leíste?\n\nLas que no leíste y las decisiones pendientes se quedan.')) return;
    const ids = new Set(notifications.filter(n => !esNueva(n) && !_esDecisionPendiente(n)).map(n => n.id));
    try {
      // También las leídas que no están cargadas (más viejas que las de la lista).
      const s = await db.collection('notifications').where('ownerId', '==', currentUser.uid).where('read', '==', true).get();
      s.docs.forEach(d => { const n = { id: d.id, ...d.data() }; if (!esNueva(n) && !_esDecisionPendiente(n)) ids.add(d.id); });
    } catch (err) { console.warn('No se pudieron buscar las anteriores leídas:', err && err.message); }
    if (!ids.size) { showToast('Nada para borrar', 'No hay notificaciones leídas', 'fa-info-circle'); return; }
    const lista = [...ids];
    quitarAvisosLocales(lista);   // se van de la pantalla al instante
    renderNotifications();
    const fallidos = await escribirEnLotes(lista, (b, ref) => b.delete(ref));
    const ok = lista.length - fallidos.length;
    if (fallidos.length) showToast('No se pudieron borrar todas', `Se borraron ${ok}; quedaron ${fallidos.length}.`, 'fa-exclamation-triangle');
    else showToast('Listo', ok === 1 ? 'Se borró 1 notificación leída' : `Se borraron ${ok} notificaciones leídas`, 'fa-trash-can');
  }

  // Image Handling
  const uploadArea = document.getElementById('imageUploadArea');
  uploadArea.addEventListener('dragover', e => {
    e.preventDefault();
    uploadArea.classList.add('dragover')
  });
  uploadArea.addEventListener('dragleave', () => {
    uploadArea.classList.remove('dragover')
  });
  uploadArea.addEventListener('drop', e => {
    e.preventDefault();
    uploadArea.classList.remove('dragover');
    addImagesToPreview(Array.from(e.dataTransfer.files).filter(f => f.type.startsWith('image/')))
  });

  function handleImageSelect(e) {
    addImagesToPreview(Array.from(e.target.files));
    e.target.value = ''
  }
  async function addImagesToPreview(fs) {
    for (const f of fs) {
      if (f.size > 5 * 1024 * 1024) {
        alert(`La imagen ${f.name} excede 5MB`);
        continue
      }
      const pr = await compressImageForPreview(f);
      selectedImages.push({
        preview: pr,
        file: f,
        existing: false
      });
      renderImagePreviews()
    }
  }

  function renderImagePreviews() {
    document.getElementById('imagePreviewGrid').innerHTML = selectedImages.map((im, i) => `<div class="image-preview-item ${i===0?'main':''}" draggable="true" ondragstart="handleDragStart(event,${i})" ondragover="handleDragOver(event)" ondragenter="handleDragEnter(event)" ondragleave="handleDragLeave(event)" ondrop="handleDropImage(event,${i})" ondragend="handleDragEnd(event)"><img src="${im.preview}" alt=""><div class="drag-handle"><i class="fas fa-grip-vertical"></i></div><div class="remove-image" onclick="event.stopPropagation();removeImage(${i})"><i class="fas fa-times"></i></div></div>`).join('')
  }

  function handleDragStart(e, i) {
    draggedImageIndex = i;
    e.target.classList.add('dragging')
  }

  function handleDragOver(e) {
    e.preventDefault()
  }

  function handleDragEnter(e) {
    e.preventDefault();
    if (e.target.closest('.image-preview-item')) e.target.closest('.image-preview-item').classList.add('drag-over')
  }

  function handleDragLeave(e) {
    if (e.target.closest('.image-preview-item')) e.target.closest('.image-preview-item').classList.remove('drag-over')
  }

  function handleDropImage(e, ti) {
    e.preventDefault();
    const it = e.target.closest('.image-preview-item');
    if (it) it.classList.remove('drag-over');
    if (draggedImageIndex !== null && draggedImageIndex !== ti) {
      const di = selectedImages[draggedImageIndex];
      selectedImages.splice(draggedImageIndex, 1);
      selectedImages.splice(ti, 0, di);
      renderImagePreviews()
    }
  }

  function handleDragEnd(e) {
    e.target.classList.remove('dragging');
    draggedImageIndex = null;
    document.querySelectorAll('.image-preview-item').forEach(it => it.classList.remove('drag-over'))
  }

  function removeImage(i) {
    selectedImages.splice(i, 1);
    renderImagePreviews()
  }

  function resetPropertyForm() {
    document.getElementById('propertyForm').reset();
    document.getElementById('editingPropertyId').value = '';
    document.getElementById('previousPrice').value = '';
    document.getElementById('propertyModalTitle').textContent = 'Nueva Propiedad';
    document.getElementById('propertyBtn').innerHTML = '<i class="fas fa-check"></i> Publicar Propiedad';
    selectedImages = [];
    renderImagePreviews();
    togglePropertyType();
    selectStatus('available');
    document.getElementById('propCiudad').innerHTML = '<option value="">Primero elegí el departamento</option>';
    document.getElementById('uploadProgress').classList.add('hidden')
  }

  function updateUploadProgress(c, t) {
    const p = document.getElementById('uploadProgress'),
      f = document.getElementById('uploadProgressFill'),
      tx = document.getElementById('uploadProgressText');
    p.classList.remove('hidden');
    const pc = Math.round((c / t) * 100);
    f.style.width = `${pc}%`;
    tx.textContent = `Subiendo imagen ${c} de ${t}...`
  }

  async function handleSaveProperty(e) {
    e.preventDefault();
    if (!currentUser) {
      alert('Debes iniciar sesión');
      return
    }
    if (selectedImages.length === 0) {
      alert('Sube al menos una imagen');
      return
    }
    const b = document.getElementById('propertyBtn'),
      er = document.getElementById('propertyError'),
      ei = document.getElementById('editingPropertyId').value,
      pp = document.getElementById('previousPrice').value;
    b.disabled = true;
    b.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Guardando...';
    er.classList.add('hidden');
    try {
      const pi = ei || db.collection('properties').doc().id,
        iu = [];
      const itu = selectedImages.filter(im => !im.existing);
      let uc = 0;
      const tt = itu.length;
      for (let i = 0; i < selectedImages.length; i++) {
        const im = selectedImages[i];
        if (im.existing) {
          iu.push(im.url)
        } else {
          uc++;
          updateUploadProgress(uc, tt);
          const url = await uploadImageToStorage(im.file, pi, i);
          iu.push(url)
        }
      }
      const ty = document.getElementById('propType').value,
        dp = document.getElementById('propDepartamento').value,
        cd = document.getElementById('propCiudad').value,
        np = parseInt(document.getElementById('propPrice').value);
      const pd = {
        title: document.getElementById('propTitle').value,
        departamento: dp,
        ciudad: cd,
        direccion: document.getElementById('propDireccion').value,
        location: `${cd}, ${dp}`,
        price: np,
        currency: document.getElementById('propCurrency').value,
        type: ty,
        propertyType: document.getElementById('propPropertyType').value,
        bedrooms: parseInt(document.getElementById('propBedrooms').value) || 0,
        bathrooms: parseInt(document.getElementById('propBathrooms').value) || 0,
        totalArea: parseInt(document.getElementById('propTotalArea').value) || 0,
        builtArea: parseInt(document.getElementById('propBuiltArea').value) || 0,
        commonExpenses: parseInt(document.getElementById('propExpenses').value) || 0,
        garage: document.getElementById('propGarage').value,
        status: document.getElementById('propStatus').value,
        images: iu,
        description: document.getElementById('propDescription').value,
        ownerWhatsapp: document.getElementById('propWhatsapp').value || userProfile.whatsapp,
        updatedAt: new Date().toISOString()
      };
      if (ei && pp && parseInt(pp) !== np) {
        pd.previousPrice = parseInt(pp);
        pd.priceChangedAt = new Date().toISOString()
      }
      if (ei) {
        await db.collection('properties').doc(ei).update(pd);
        showToast('Propiedad actualizada', 'Los cambios han sido guardados', 'fa-check')
      } else {
        pd.ownerId = currentUser.uid;
        pd.ownerName = userProfile.name;
        pd.views = 0;
        pd.createdAt = new Date().toISOString();
        await db.collection('properties').doc(pi).set(pd);
        showToast('Propiedad publicada', 'Tu propiedad ya está visible', 'fa-home')
      }
      closeModal('propertyModal');
      resetPropertyForm()
    } catch (err) {
      console.error('Error saving property:', err);
      er.textContent = 'Error: ' + err.message;
      er.classList.remove('hidden')
    } finally {
      b.disabled = false;
      b.innerHTML = "<i class=\"fas fa-check\"></i> Publicar Propiedad"
    }
  }
  let clients = [];

  // SOLO EL CEO. Se separa de isAdminUser() a propósito: la Dirección comparte lo
  // operativo (agenda del equipo, propiedades, clientes) pero NO lo financiero ni
  // lo destructivo — aprobar retiros es autorizar un pago, y la papelera borra
  // definitivo. Esas tres pantallas quedan del dueño.
  function esCEO() {
    if (!userProfile) return false;
    if ((userProfile.email || '').toLowerCase() === ADMIN_EMAIL) return true;
    return userProfile.rank === 'ceo';
  }

  // "Admin" del lado de la interfaz = DIRECCIÓN (CEO y COO), no un correo suelto.
  // El correo del CEO queda como red de seguridad: si su perfil se quedara sin
  // rango, seguiría entrando igual y podría arreglarlo desde el panel.
  // Esto es sólo la UI. El permiso de verdad lo hacen cumplir las reglas de
  // Firestore y las Cloud Functions; si algo se abre acá, hay que abrirlo allá.
  function isAdminUser() {
    if (!userProfile) return false;
    if ((userProfile.email || '').toLowerCase() === ADMIN_EMAIL) return true;
    return !!(window.Rangos && Rangos.esDireccion(userProfile));
  }
  async function loadClients() {
    if (!currentUser || soyAsociado()) {
      clients = [];
      return
    }
    try {
      // CRM compartido: todos los agentes ven todos los clientes de la inmobiliaria
      const q = await db.collection('clients').get();
      clients = q.docs.map(d => ({
        id: d.id,
        ...d.data()
      }));
      // Propiedades por cliente: se cuentan con las que ya están en memoria (el
      // listener de la vitrina trae TODAS). Antes se volvía a descargar la
      // colección entera de propiedades solo para contar.
      contarPropiedadesPorCliente();
      renderClients();
      completarChipsCliente()
    } catch (e) {
      console.error('Error cargando clientes:', e)
    }
  }
  function contarPropiedadesPorCliente() {
    const counts = {};
    properties.forEach(p => { if (p.clientId) counts[p.clientId] = (counts[p.clientId] || 0) + 1 });
    clients.forEach(c => { c._propCount = counts[c.id] || 0 });
  }
  // Los clientes solo le ponen el nombre del propietario a las tarjetas del
  // equipo. Se piden UNA vez por visita y después de lo que se ve primero
  // (encabezado y propiedades): antes se descargaban todos los clientes (y otra
  // vez todas las propiedades) cada vez que se pintaba el encabezado.
  let _clientesCargados = false, _clientesT = null;
  function programarCargaClientes() {
    if (_clientesCargados || _clientesT) return;
    const correr = () => {
      _clientesT = null;
      if (!currentUser || _clientesCargados) return;
      _clientesCargados = true;
      loadClients();
    };
    _clientesT = setTimeout(() => {
      if ('requestIdleCallback' in window) requestIdleCallback(correr, { timeout: 2500 });
      else correr();
    }, 900);
  }

  function showCRM() {
    if (!currentUser) {
      openModal('loginModal');
      return
    }
    document.getElementById('mainContent').classList.add('hidden');
    document.getElementById('adminPanel').classList.add('hidden');
    document.getElementById('profilePage').classList.add('hidden');
    document.getElementById('clientProfilePage')?.classList.add('hidden');
    document.getElementById('crmPage').classList.remove('hidden');
    window.location.hash = 'clientes';
    const sub = document.getElementById('crmSubtitle');
    if (sub) sub.textContent = isAdminUser() ? 'Todos los clientes de la inmobiliaria' : 'Gestioná tus clientes y prospectos';
    loadClients()
  }

  function normalizePhone(raw) {
    let d = String(raw || '').replace(/[^\d+]/g, '');
    if (d.startsWith('+')) d = d.slice(1);
    if (d.startsWith('598')) d = d.slice(3);
    d = d.replace(/^0+/, '');
    return d ? '+598' + d : '';
  }
  const CLIENT_STATUS = { nuevo: 'Nuevo', contactado: 'Contactado', seguimiento: 'En seguimiento', visita: 'Visita agendada', negociacion: 'En negociación', cerrado: 'Cerrado', perdido: 'Perdido' };
  function renderClients() {
    const g = document.getElementById('crmGrid');
    if (!g) return;
    const term = (document.getElementById('clientSearch').value || '').toLowerCase(),
      sf = document.getElementById('clientStatusFilter').value,
      inf = document.getElementById('clientInterestFilter').value;
    const st = {
      total: clients.length,
      nuevo: clients.filter(c => c.status === 'nuevo').length,
      proceso: clients.filter(c => ['contactado', 'seguimiento', 'visita', 'negociacion'].includes(c.status)).length,
      cerrado: clients.filter(c => c.status === 'cerrado').length
    };
    const se = document.getElementById('crmStats');
    if (se) se.innerHTML = `<div class="crm-stat"><div class="crm-stat-num">${st.total}</div><div class="crm-stat-label">Total clientes</div></div><div class="crm-stat"><div class="crm-stat-num">${st.nuevo}</div><div class="crm-stat-label">Nuevos</div></div><div class="crm-stat"><div class="crm-stat-num">${st.proceso}</div><div class="crm-stat-label">En proceso</div></div><div class="crm-stat"><div class="crm-stat-num">${st.cerrado}</div><div class="crm-stat-label">Cerrados</div></div>`;
    let list = clients.filter(c => {
      const m = !term || (c.name || '').toLowerCase().includes(term) || (c.phone || '').includes(term) || (c.phoneNormalized || '').includes(term) || (c.email || '').toLowerCase().includes(term);
      return m && (!sf || c.status === sf) && (!inf || c.interest === inf)
    });
    list.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    if (list.length === 0) {
      g.innerHTML = `<div class="crm-empty" style="grid-column:1/-1"><i class="fas fa-user-friends"></i><h3>${clients.length===0?'Todavía no tenés clientes':'Sin resultados'}</h3><p>${clients.length===0?'Agregá tu primer cliente con el botón Nuevo Cliente':'Probá con otros filtros de búsqueda'}</p></div>`;
      return
    }
    const il = {
      comprar: '<i class="fas fa-key"></i> Quiere comprar',
      alquilar: '<i class="fas fa-home"></i> Busca alquilar',
      vender: '<i class="fas fa-tag"></i> Quiere vender'
    };
    g.innerHTML = list.map(c => {
      const ini = (c.name || '?').charAt(0).toUpperCase(),
        ph = waNum(c.phoneNormalized || c.phone || ''),
        so = c.createdByName || c.ownerName;
      return `<div class="client-card" onclick="showClientProfile('${escJ(c.id)}')" style="cursor:pointer"><div class="client-card-top"><div class="client-avatar">${ini}</div><div class="client-card-name"><h3>${mvEsc(c.name||'Sin nombre')}</h3>${so?`<div class="client-owner"><i class="fas fa-user-tie"></i> ${mvEsc(c.createdByName||c.ownerName)}</div>`:''}<div style="font-size:.74rem;color:var(--gray-500,#999);margin-top:3px"><i class="fas fa-home"></i> ${(c._propCount||0)>0?`${c._propCount} propiedad${c._propCount===1?'':'es'}`:'Sin propiedades'}</div></div><span class="client-status ${c.status||'nuevo'}">${CLIENT_STATUS[c.status]||c.status||'Nuevo'}</span></div>${c.interest&&il[c.interest]?`<div class="client-interest-tag">${il[c.interest]}</div>`:''}<div class="client-meta"><div class="client-meta-row"><i class="fas fa-phone"></i> ${c.phoneNormalized||((c.areaCode||'')+(c.phone||''))||'—'}</div>${c.email?`<div class="client-meta-row"><i class="fas fa-envelope"></i> ${mvEsc(c.email)}</div>`:''}${c.budget?`<div class="client-meta-row"><i class="fas fa-coins"></i> ${mvEsc(c.budget)}</div>`:''}${c.link?`<div class="client-meta-row"><i class="fas fa-link"></i> <a href="${c.link}" target="_blank" rel="noopener" style="color:var(--primary)" onclick="event.stopPropagation()">Ver link</a></div>`:''}</div>${c.notes?`<div class="client-notes-preview">${mvEsc(c.notes)}</div>`:''}<div class="client-actions">${ph?`<a class="ca-wa" href="https://wa.me/${ph}" target="_blank" onclick="event.stopPropagation()"><i class="fab fa-whatsapp"></i> WhatsApp</a>`:''}<button class="ca-edit" onclick="event.stopPropagation();openClientModal('${escJ(c.id)}')"><i class="fas fa-edit"></i> Editar</button><button class="ca-del" onclick="event.stopPropagation();deleteClient('${escJ(c.id)}')"><i class="fas fa-trash"></i></button></div></div>`
    }).join('')
  }

  let currentClientProfileId = null;
  async function showClientProfile(id) {
    const c = clients.find(x => x.id === id);
    if (!c) { showCRM(); return }
    currentClientProfileId = id;
    document.getElementById('mainContent').classList.add('hidden');
    document.getElementById('adminPanel').classList.add('hidden');
    document.getElementById('profilePage').classList.add('hidden');
    document.getElementById('crmPage').classList.add('hidden');
    document.getElementById('clientProfilePage').classList.remove('hidden');
    window.scrollTo(0, 0);
    document.getElementById('cpAvatar').textContent = (c.name || '?').charAt(0).toUpperCase();
    document.getElementById('cpName').textContent = c.name || 'Cliente';
    const stEl = document.getElementById('cpStatus');
    stEl.textContent = CLIENT_STATUS[c.status] || 'Nuevo';
    stEl.className = 'client-status ' + (c.status || 'nuevo');
    const phoneFull = c.phoneNormalized || ((c.areaCode || '') + (c.phone || ''));
    const meta = [];
    if (phoneFull) meta.push(`<i class="fas fa-phone"></i> ${phoneFull}`);
    if (c.email) meta.push(`<i class="fas fa-envelope"></i> ${c.email}`);
    if (c.createdByName || c.ownerName) meta.push(`<i class="fas fa-user-tie"></i> Creado por ${c.createdByName || c.ownerName}`);
    if (c.createdAt) meta.push(`<i class="fas fa-calendar"></i> ${new Date(c.createdAt).toLocaleDateString('es-UY')}`);
    document.getElementById('cpMeta').innerHTML = meta.join(' &nbsp;·&nbsp; ');
    const wa = document.getElementById('cpWhatsapp'), ph = waNum(phoneFull || '');
    if (ph) { wa.href = 'https://wa.me/' + ph; wa.style.display = '' } else { wa.style.display = 'none' }
    document.getElementById('cpNotes').innerHTML = c.notes ? `<div class="client-notes-preview">${mvEsc(c.notes)}</div>` : '';
    renderClientProfileProperties(id)
  }
  async function renderClientProfileProperties(clientId) {
    const grid = document.getElementById('cpPropsGrid'), cnt = document.getElementById('cpPropsCount');
    grid.innerHTML = '<div class="crm-empty" style="grid-column:1/-1"><i class="fas fa-spinner fa-spin"></i><p>Cargando propiedades...</p></div>';
    try {
      const q = await db.collection('properties').where('clientId', '==', clientId).get();
      const props = q.docs.map(d => ({ id: d.id, ...d.data() }));
      props.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
      cnt.textContent = props.length === 0 ? 'Sin propiedades aún' : `${props.length} propiedad${props.length === 1 ? '' : 'es'}`;
      if (props.length === 0) {
        grid.innerHTML = `<p style="grid-column:1/-1;color:var(--gray-500,#999);padding:6px 2px;font-size:.92rem">Este cliente todavía no tiene propiedades. Agregá una con el botón de arriba.</p>`;
        return
      }
      grid.innerHTML = props.map(p => {
        const img = p.images && p.images[0] ? p.images[0] : 'https://images.unsplash.com/photo-1560448204-e02f11c3d0e2?w=400';
        const agent = p.ownerName || 'Agente';
        return `<div class="property-card" onclick="openPropertyTab('${escJ(p.id)}')" style="cursor:pointer"><div class="card-image"><img src="${img}" alt="${p.title||''}" loading="lazy"></div><div class="card-content"><div class="card-price">${formatPrice(p.price, p.currency||'USD')}${p.type==='rent'?'<span>/mes</span>':''}</div><h3 class="card-title">${mvEsc(p.title||'Propiedad')}</h3><div class="card-location"><i class="fas fa-map-marker-alt"></i> ${getLocationString(p)}</div><div class="client-meta-row" style="margin-top:8px;color:var(--gray-500,#777)"><i class="fas fa-user-tie"></i> Cargada por ${mvEsc(agent)}</div></div><div class="card-footer"><span class="card-views"><i class="fas fa-eye"></i> ${p.views||0}</span><button class="ca-edit" onclick="event.stopPropagation();openPropertyFormTab('${escJ(p.id)}')"><i class="fas fa-edit"></i> Editar</button></div></div>`
      }).join('')
    } catch (e) {
      console.error('Error cargando propiedades del cliente:', e);
      cnt.textContent = '';
      grid.innerHTML = `<div class="crm-empty" style="grid-column:1/-1"><i class="fas fa-exclamation-triangle"></i><p>No se pudieron cargar las propiedades.</p></div>`
    }
  }
  function openClientModal(id) {
    const f = document.getElementById('clientForm');
    f.reset();
    document.getElementById('editingClientId').value = id || '';
    document.getElementById('clientError').classList.add('hidden');
    document.getElementById('clientModalTitle').textContent = id ? 'Editar Cliente' : 'Nuevo Cliente';
    if (id) {
      const c = clients.find(x => x.id === id);
      if (c) {
        document.getElementById('clientName').value = c.name || '';
        let _ac = c.areaCode || '+598', _loc = c.phone || '';
        if (!c.areaCode && _loc) { const m = _loc.replace(/\D/g, ''); _loc = m.startsWith('598') ? m.slice(3) : m.replace(/^0+/, ''); }
        document.getElementById('clientAreaCode').value = _ac;
        document.getElementById('clientPhone').value = _loc;
        document.getElementById('clientEmail').value = c.email || '';
        document.getElementById('clientInterest').value = c.interest || '';
        document.getElementById('clientStatus').value = c.status || 'nuevo';
        document.getElementById('clientBudget').value = c.budget || '';
        document.getElementById('clientLink').value = c.link || '';
        document.getElementById('clientNotes').value = c.notes || ''
      }
    }
    openModal('clientModal')
  }
  async function handleSaveClient(e) {
    e.preventDefault();
    if (!currentUser) return;
    const b = document.getElementById('clientBtn'),
      er = document.getElementById('clientError'),
      id = document.getElementById('editingClientId').value;
    const areaCode = document.getElementById('clientAreaCode').value || '+598';
    const local = String(document.getElementById('clientPhone').value || '').replace(/\D/g, '').replace(/^0+/, '');
    const phoneFull = local ? areaCode + local : '';
    er.classList.add('hidden');

    // CRM compartido: un número = un solo cliente. Si ya existe, te llevo a su ficha.
    if (phoneFull && !id) {
      const dup = clients.find(c => (c.phoneNormalized || normalizePhone(c.phone)) === phoneFull);
      if (dup) {
        er.innerHTML = `Este número ya está cargado como <b>${dup.name || 'un cliente'}</b>${dup.createdByName ? ` (lo creó ${dup.createdByName})` : ''}. Te abro su ficha para que trabajes sobre ese.`;
        er.classList.remove('hidden');
        setTimeout(() => openClientModal(dup.id), 1400);
        return;
      }
    }

    b.disabled = true;
    b.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Guardando...';
    try {
      const data = {
        name: document.getElementById('clientName').value.trim(),
        areaCode: areaCode,
        phone: local,
        phoneNormalized: phoneFull,
        email: document.getElementById('clientEmail').value.trim(),
        interest: document.getElementById('clientInterest').value,
        status: document.getElementById('clientStatus').value,
        budget: document.getElementById('clientBudget').value.trim(),
        link: document.getElementById('clientLink').value.trim(),
        notes: document.getElementById('clientNotes').value.trim(),
        updatedAt: new Date().toISOString()
      };
      if (id) {
        await db.collection('clients').doc(id).update(data);
        showToast('Cliente actualizado', 'Los cambios se guardaron', 'fa-user-check')
      } else {
        data.createdBy = currentUser.uid;
        data.createdByName = userProfile.name || '';
        data.createdAt = new Date().toISOString();
        await db.collection('clients').add(data);
        showToast('Cliente agregado', 'Nuevo cliente registrado', 'fa-user-plus')
      }
      closeModal('clientModal');
      await loadClients()
    } catch (err) {
      console.error('Error guardando cliente:', err);
      er.textContent = 'Error: ' + err.message;
      er.classList.remove('hidden')
    } finally {
      b.disabled = false;
      b.innerHTML = '<i class="fas fa-save"></i> Guardar Cliente'
    }
  }
  async function deleteClient(id) {
    if (!confirm('¿Eliminar este cliente? Esta acción no se puede deshacer.')) return;
    try {
      await db.collection('clients').doc(id).delete();
      showToast('Cliente eliminado', '', 'fa-trash');
      await loadClients()
    } catch (err) {
      alert('Error al eliminar: ' + err.message)
    }
  }
  initDepartamentos();
  // Arranque del inicio, en este orden:
  // 1) La cara de agente con la sesión recordada (sin esperar a Firebase).
  pintarSesionProvisoria();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', pintarSesionProvisoria);
  // 2) La grilla con la copia guardada, al instante.
  pintarVitrinaRecordada();
  // 3) Propiedades y agentes EN PARALELO. Antes las propiedades esperaban a que
  //    terminara la lista de agentes: dos viajes al servidor uno detrás del otro.
  //    La tarjeta ya tiene el nombre del agente guardado en la propiedad; cuando
  //    llegan los perfiles (foto, Instagram) se repinta si hacía falta.
  loadProperties();
  _usersReady.then(() => {
    if (_faltanDuenos && (window._propsCargadas || _vitrinaDeCache)) refrescarVitrina();
    if (window._propsCargadas) guardarVitrina();
  }).catch(() => {});
  handleHash();


// ===== Inicio v2: foto del hero =====
// (Los "favoritos" con corazón se eliminaron: no aportaban nada porque el
// visitante no tiene cuenta ni una vista donde consultarlos.)
function mvSetHeroPhoto(ps) {
  // La imagen del hero ahora es una foto fija profesional definida en index.html
  // (antes tomaba la primera propiedad y no se integraba bien). No se toca.
}


// ===== Bloqueo de zoom en iOS =====
// Safari ignora user-scalable=no: hay que frenar los gestos a mano.
(function () {
  // Pellizco (gestos propietarios de Safari)
  ['gesturestart', 'gesturechange', 'gestureend'].forEach(ev =>
    document.addEventListener(ev, e => e.preventDefault(), { passive: false })
  );
  // Doble toque para acercar
  let _ultimoToque = 0;
  document.addEventListener('touchend', e => {
    const ahora = Date.now();
    if (ahora - _ultimoToque < 320) e.preventDefault();
    _ultimoToque = ahora;
  }, { passive: false });
  // Pellizco con dos dedos
  document.addEventListener('touchmove', e => {
    if (e.touches && e.touches.length > 1) e.preventDefault();
  }, { passive: false });
})();



