/* ============================================================================
 * ficha-datos.js: qué se muestra de una propiedad y cómo se escribe.
 *
 * Lo usan la ficha pública (propiedad.html), la ficha para colegas
 * (colega/colega.js) y el PDF (ficha-pdf.js), así las tres dicen lo mismo.
 *
 * Vive en public-compartir/ porque esa carpeta se publica en los dos lugares:
 * GitHub Pages (malaveinmobiliaria.com/public-compartir/) y Firebase Hosting
 * (mi-cartera-inmobiliaria.web.app/). Todo cuelga de window.FichaDatos para no
 * pisar funciones con el mismo nombre de app.js.
 *
 * SI CAMBIÁS ESTE ARCHIVO: subí el ?v= en propiedad.html, app.js y
 * functions/ficha-colega.js.
 * ==========================================================================*/
window.FichaDatos = (function () {
  'use strict';

  // Campos de la ficha técnica que se muestran: [etiqueta, grupo, tipo, unidad].
  // Grupos: d datos · a ambientes · e equipamiento · m amenities · s seguridad ·
  // c condiciones · r alquiler · i otros datos. Tipos: n número · l lista ·
  // t texto · f fecha · b sí/no. Sale del catálogo del formulario (FICHA_TIPOS).
  const FICHA = {"PROPERTY_AGE":["Antigüedad","d","n","años"],"GARAGE_TYPE":["Tipo de cochera","d","l"],"GARAGE_ACCESS":["Acceso de cochera","d","l"],"COVERAGE_TYPE":["Tipo de cobertura","d","l"],"BEDS":["Camas","d","n"],"HAS_STABLE":["Caballeriza","e","b"],"HAS_FOOTBALL_PITCH":["Cancha de fútbol","m","b"],"LAND_AREA":["Superficie del terreno","d","n","m²"],"BALCONY_AREA":["Superficie del balcón","d","n","m²"],"ROOMS":["Ambientes","d","n"],"WAREHOUSES":["Bodegas","d","n"],"FLOORS":["Plantas","d","n"],"HOUSE_PROPERTY_SUBTYPE":["Tipo","d","l"],"FACING":["Orientación","d","l"],"HAS_ATTIC":["Altillo","a","b"],"HAS_BALCONY":["Balcón","a","b"],"HAS_KITCHEN":["Cocina","a","b"],"HAS_DINNING_ROOM":["Comedor","a","b"],"HAS_MAID_ROOM":["Dormitorio de servicio","a","b"],"HAS_BEDROOM_SUITE":["Dormitorio en suite","a","b"],"HAS_STUDY":["Estudio","a","b"],"HAS_GARDEN":["Jardín","a","b"],"HAS_LIVING_ROOM":["Living","a","b"],"HAS_PATIO":["Patio","a","b"],"HAS_CLOSETS":["Placards","a","b"],"HAS_PLAYROOM":["Cuarto de juegos","a","b"],"HAS_TERRACE":["Terraza","a","b"],"HAS_HALF_BATH":["Baño social","a","b"],"HAS_DRESSING_ROOM":["Vestidor","a","b"],"HAS_LAUNDRY":["Lavadero","a","b"],"HAS_BREAKFAST_BAR":["Desayunador","a","b"],"HAS_INTERNET_ACCESS":["Acceso a internet","e","b"],"HAS_AIR_CONDITIONING":["Aire acondicionado","e","b"],"HAS_HEATING":["Calefacción","e","b"],"HAS_INDOOR_FIREPLACE":["Chimenea","e","b"],"HAS_NATURAL_GAS":["Gas natural","e","b"],"HAS_TELEPHONE_LINE":["Línea telefónica","e","b"],"HAS_GRILL":["Parrillero","e","b"],"HAS_CABLE_TV":["TV por cable","e","b"],"HAS_FRIDGE":["Heladera","e","b"],"WITH_SOLAR_ENERGY":["Energía solar","e","b"],"WITH_LAUNDRY_CONNECTION":["Conexión para lavarropas","e","b"],"FURNISHED":["Amoblado","e","b"],"HAS_TAP_WATER":["Agua corriente","e","b"],"HAS_CISTERN":["Cisterna","e","b"],"HAS_BOILER":["Caldera","e","b"],"HAS_GYM":["Gimnasio","m","b"],"HAS_JACUZZI":["Jacuzzi","m","b"],"HAS_SWIMMING_POOL":["Piscina","m","b"],"HAS_CINEMA_HALL":["Área de cine","m","b"],"HAS_PLAYGROUND":["Área de juegos infantiles","m","b"],"WITH_GREEN_AREA":["Área verde","m","b"],"HAS_LIFT":["Ascensor","m","b"],"HAS_BASKETBALL_COURT":["Cancha de básquetbol","m","b"],"WITH_SOCCER_FIELD":["Cancha de fútbol","m","b"],"HAS_PADDLE_COURT":["Cancha de paddle","m","b"],"HAS_TENNIS_COURT":["Cancha de tenis","m","b"],"WITH_MULTIPURPOSE_SPORT_COURT":["Cancha polideportiva","m","b"],"HAS_ELECTRIC_GENERATOR":["Grupo electrógeno","m","b"],"HAS_PARTY_ROOM":["Salón de fiestas","m","b"],"HAS_SAUNA":["Sauna","m","b"],"HAS_ALARM":["Alarma","s","b"],"HAS_ELECTRIC_GATE_OPENER":["Portón automático","s","b"],"HAS_SECURITY":["Cámaras de seguridad","s","b"],"HAS_GUEST_PARKING":["Estacionamiento para visitas","s","b"],"SECURITY_TYPE":["Seguridad","s","l"],"IN_GATED_COMMUNITY":["En barrio cerrado","s","b"],"HAS_CONTROLLED_ACCESS":["Acceso controlado","s","b"],"PROPERTY_OWNERSHIP":["Tipo de propiedad","c","l"],"PROFESSIONAL_USE_ALLOWED":["Uso comercial","c","b"],"SUITABLE_FOR_MORTGAGE_LOAN":["Acepta crédito hipotecario","c","b"],"MONTHLY_RENT_FACTOR":["Factor de renta","r","n"],"ENDORSEMENT_REQUIRED":["Requiere garantía","r","b"],"ONLY_FAMILIES":["Solo familias","r","b"],"AVAILABLE":["Disponible desde","r","f"],"PROPERTY_CONDITION":["Estado","i","l"],"VIEW_TYPE":["Vista","i","l"],"IC_SOBRE":["Sobre","i","l"],"IC_DISTANCIA_MAR":["Distancia al mar","i","l"],"APARTMENTS_PER_FLOOR":["Apartamentos por piso","d","n"],"UNIT_FLOOR":["Piso","d","n"],"APARTMENT_PROPERTY_SUBTYPE":["Tipo","d","l"],"DISPOSITION":["Disposición","d","l"],"WHEELCHAIR_RAMP":["Rampa para silla de ruedas","e","b"],"HAS_MULTIPLE_USE_COURT":["Canchas de usos múltiples","m","b"],"HAS_FRONT_DESK":["Recepción","m","b"],"HAS_BUSINESS_CENTER":["Cowork","m","b"],"HAS_COMMON_LAUNDRY":["Área de lavandería","m","b"],"HAS_ROOF_GARDEN":["Azotea","m","b"],"HAS_MULTIPURPOSE_ROOM":["Salón de usos múltiples","m","b"],"IS_SUITABLE_FOR_PETS":["Admite mascotas","c","b"],"LAND_ACCESS":["Acceso","d","l"],"LOT_WIDTH":["Frente","d","n","m"],"LOT_DEPTH":["Fondo","d","n","m"],"LOT_SHAPE":["Forma del terreno","d","l"],"LOT_DISPOSITION":["Disposición del lote","d","l"],"HAS_DRAINAGE":["Saneamiento","d","b"],"HAS_FORESTATION":["Forestación","d","b"],"HAS_ELECTRIC_LIGHT":["Luz eléctrica","d","b"],"HAS_FIRE_SYSTEM":["Sistema contra incendio","d","b"],"HAS_FITTING_ROOM":["Probador","d","b"],"OFFICES":["Número de oficinas","d","n"],"OFFICES_PER_FLOOR":["Oficinas por piso","d","n"],"BATHS_PER_FLOOR":["Baños por piso","d","n"],"HAS_MEETING_ROOM":["Sala de reuniones","d","b"],"HAS_DINNING_AREA":["Área de comedor","d","b"],"HAS_OPEN_SPACES":["Áreas verdes","d","b"],"HAS_LOBBY":["Portería","d","b"],"VALET_PARKING_SERVICE":["Valet parking","d","b"],"TYPE_OF_WAREHOUSE":["Tipo de bodega","d","l"],"HEIGHT":["Altura","d","n","m"],"SUPPORTED_WEIGHT":["Soporte de piso","d","n"],"PLATFORM_TRAILERS":["Remolques de plataforma","d","n"],"HAS_BASCULE":["Báscula","d","b"],"VENTILATION_SYSTEM":["Sistema de ventilación","d","b"],"FARM_TYPE":["Tipo de campo","d","l"],"PAVED_ROAD_DISTANCE":["Distancia al asfalto","d","n"],"FARM_HOUSE_AREA":["Superficie del casco","d","n","m²"],"FARM_HOUSE_ROOMS_NUMBER":["Habitaciones del casco","d","n"],"HAS_WATERERS":["Bebederos","d","b"],"FARM_HOUSE":["Casco","d","b"],"HAS_FARMYARD":["Corral","d","b"],"HAS_FARM_SHED":["Galpón","d","b"],"HAS_MILLS":["Molinos","d","b"],"HAS_SILO":["Silos","d","b"],"HAS_WATER_TANK":["Tanque de agua","d","b"]};
  const NOMBRE_GRUPO = { a: 'Ambientes', e: 'Equipamiento y servicios', m: 'Amenities', s: 'Seguridad', d: 'Instalaciones', c: 'Condiciones' };
  const NOMBRE_TIPO = { casa: 'Casa', apartamento: 'Apartamento', terreno: 'Terreno', local: 'Local comercial', oficina: 'Oficina', galpon: 'Galpón', campo: 'Campo',
    chacra: 'Chacra', cochera: 'Cochera', llave: 'Llave de negocio', habitacion: 'Habitación', otro: 'Inmueble' };

  function num(n) { return Number(n || 0).toLocaleString('es-UY'); }
  function formatPrice(p, c) { return `${c === 'UYU' ? '$U' : 'US$'} ${num(p)}` }
  function getLocationString(p) { return p.ciudad && p.departamento ? (p.ciudad === p.departamento ? p.ciudad : `${p.ciudad}, ${p.departamento}`) : p.location || 'Uruguay' }
  function formatDate(d) {
    if (!d) return '';
    const parts = String(d).slice(0, 10).split('-');
    return parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : d;
  }
  function hayDato(v) { return v !== undefined && v !== null && v !== '' && v !== 0 && v !== '0' && v !== false; }

  // ===== Datos que salen de la ficha (y de las propiedades viejas, "features") =====
  // Las propiedades cargadas antes de la ficha técnica guardaban sus comodidades
  // en `features`: se siguen mostrando igual.
  const AMEN_VIEJAS = {
    Ambientes: { altillo: 'Altillo', balcon: 'Balcón', cocina: 'Cocina', comedor: 'Comedor', dormitorioSuite: 'Dormitorio en suite', estudio: 'Estudio', living: 'Living', patio: 'Patio', placards: 'Placards', cuartoJuegos: 'Cuarto de juegos', lavadero: 'Lavadero', vestidor: 'Vestidor', dormitorioServicio: 'Dormitorio de servicio', jardin: 'Jardín', parrillero: 'Parrillero', piscina: 'Piscina', terraza: 'Terraza', banoSocial: 'Baño social', desayunador: 'Desayunador' },
    'Equipamiento y servicios': { internet: 'Acceso a internet', gasNatural: 'Gas natural', lineaTelefonica: 'Línea telefónica', aireAcondicionado: 'Aire acondicionado', calefaccion: 'Calefacción', grupoElectrogeno: 'Grupo electrógeno', energiaSolar: 'Energía solar', conexionLavarropas: 'Conexión lavarropas', aguaCorriente: 'Agua corriente', caldera: 'Caldera', tvCable: 'TV por cable', tvSatelital: 'TV satelital', jardinero: 'Jardinero' },
    Amenities: { chimenea: 'Chimenea', gimnasio: 'Gimnasio', jacuzzi: 'Jacuzzi', estacionamientoVisitas: 'Estacionamiento para visitas', areaCine: 'Área de cine', areaJuegos: 'Área de juegos', areaVerde: 'Área verde', ascensor: 'Ascensor', canchaBasquet: 'Cancha de básquet', canchaFutbol: 'Cancha de fútbol', canchaPaddle: 'Cancha de paddle', canchaTenis: 'Cancha de tenis', canchaPolideportiva: 'Cancha polideportiva', salonFiestas: 'Salón de fiestas', sauna: 'Sauna', heladera: 'Heladera', cisterna: 'Cisterna' },
    Seguridad: { alarma: 'Alarma', portonAutomatico: 'Portón automático', camaras: 'Cámaras de seguridad', barrioCerrado: 'Barrio cerrado', accesoControlado: 'Acceso controlado' }
  };
  const GRUPO_VIEJO = { Ambientes: 'ambientes', 'Equipamiento y servicios': 'servicios', Amenities: 'comodidades', Seguridad: 'seguridad' };

  function datosClave(p) {
    const fc = p.ficha || {}, ft = p.features || {};
    const t = p.realEstateType;
    const L = [];
    const coch = Number(fc.PARKING_LOTS || ft.cocheras || 0);
    if (p.bedrooms) L.push(['fa-bed', p.bedrooms, p.bedrooms == 1 ? 'dormitorio' : 'dormitorios']);
    else if (t === 'apartamento' && p.bedrooms === 0) L.push(['fa-bed', 'Monoambiente', 'un solo ambiente']);
    if (p.bathrooms) L.push(['fa-bath', p.bathrooms, p.bathrooms == 1 ? 'baño' : 'baños']);
    if (p.builtArea) L.push(['fa-ruler-combined', num(p.builtArea) + ' m²', t === 'terreno' ? 'edificados' : 'área privada']);
    if (p.totalArea && p.totalArea !== p.builtArea) L.push(['fa-vector-square', num(p.totalArea) + ' m²', 'superficie total']);
    const terreno = Number(fc.LAND_AREA || ft.superficieTerreno || 0);
    if (terreno && terreno !== p.totalArea) L.push(['fa-mountain-sun', num(terreno) + ' m²', 'de terreno']);
    if (coch) L.push(['fa-car', coch, coch == 1 ? 'cochera' : 'cocheras']);
    else if (p.garage === 'yes') L.push(['fa-car', 'Garaje', 'incluido']);
    return L.slice(0, 6);
  }
  // La dirección con número de puerta solo si el agente eligió mostrar el punto
  // exacto en la ficha ("Pin en InfoCasas: Punto exacto"). Si no, la calle sola:
  // no tendría sentido esconder el punto en el mapa y escribir el número.
  function puntoExacto(p) { return (p.ficha || {}).IC_UBICACION === 'Punto exacto'; }
  function direccionPublica(p) {
    const u = p.ubicacion || {}, ft = p.features || {};
    const exacto = puntoExacto(p);
    const calle = String(u.calle || '').trim(), nro = String(u.numero || '').trim();
    if (calle) return exacto && nro ? `${calle} ${nro}` : calle;
    // Propiedades viejas: la calle en "direccion" y el número aparte.
    const d = String(p.direccion || '').trim(), n = String(ft.numeroPuerta || '').trim();
    return exacto && n && d && d.indexOf(n) < 0 ? `${d} ${n}` : d;
  }
  // Características: etiqueta y valor de lo que tenga dato.
  function datosTabla(p) {
    const fc = p.ficha || {}, ft = p.features || {};
    const filas = [];
    if (p.realEstateType) filas.push(['Tipo de inmueble', NOMBRE_TIPO[p.realEstateType] + (p.propertyType === 'ph' ? ' (PH)' : '')]);
    if (p.totalArea) filas.push(['Superficie total', num(p.totalArea) + ' m²']);
    if (p.builtArea) filas.push(['Área privada', num(p.builtArea) + ' m²']);
    const orden = Object.keys(FICHA).filter(id => ['n', 'l', 't'].includes(FICHA[id][2]) && ['d', 'i', 'c', 's'].includes(FICHA[id][1]));
    orden.forEach(id => {
      const [etq, , tipo, uni] = FICHA[id];
      const v = fc[id];
      if (!hayDato(v) || ['MONTHLY_RENT_FACTOR'].includes(id)) return;
      let txt = tipo === 'n' ? num(v) + (uni ? ' ' + (id === 'PROPERTY_AGE' && Number(v) === 1 ? 'año' : uni) : '') : String(v);
      filas.push([etq, txt]);
    });
    // Propiedades viejas
    [['tipoCasa', 'Tipo'], ['orientacion', 'Orientación'], ['bodegas', 'Bodegas'], ['cantidadAmbientes', 'Ambientes'], ['pisos', 'Pisos']].forEach(([k, etq]) => {
      if (hayDato(ft[k]) && !filas.some(f => f[0] === etq)) filas.push([etq, String(ft[k])]);
    });
    if (hayDato(ft.antiguedad) && !filas.some(f => f[0] === 'Antigüedad')) filas.push(['Antigüedad', ft.antiguedad + (ft.antiguedad == 1 ? ' año' : ' años')]);
    if (p.commonExpenses) filas.push(['Gastos comunes', formatPrice(p.commonExpenses, p.commonExpensesCurrency === 'USD' ? 'USD' : 'UYU') + ' por mes']);
    return filas;
  }
  // Comodidades: lo marcado en la ficha, por grupo.
  function comodidades(p) {
    const fc = p.ficha || {}, ft = p.features || {};
    const grupos = {};
    const sumar = (g, etq) => { (grupos[g] = grupos[g] || []).indexOf(etq) < 0 && grupos[g].push(etq); };
    Object.keys(FICHA).forEach(id => {
      const [etq, g, tipo] = FICHA[id];
      if (tipo === 'b' && fc[id] === true && NOMBRE_GRUPO[g]) sumar(NOMBRE_GRUPO[g], etq);
    });
    Object.keys(AMEN_VIEJAS).forEach(g => {
      const datos = ft[GRUPO_VIEJO[g]] || {};
      Object.keys(AMEN_VIEJAS[g]).forEach(k => { if (datos[k]) sumar(g, AMEN_VIEJAS[g][k]); });
    });
    if (ft.amoblado) sumar('Equipamiento y servicios', 'Amoblado');
    if (ft.tipoSeguridad) sumar('Seguridad', 'Seguridad ' + ft.tipoSeguridad);
    return grupos;
  }
  // Condiciones del alquiler
  function condicionesAlquiler(p) {
    const fc = p.ficha || {}, ft = p.features || {};
    const L = [];
    const desde = fc.AVAILABLE || ft.disponibleDesde;
    if (desde) L.push('Disponible desde ' + formatDate(desde));
    if (fc.ENDORSEMENT_REQUIRED) L.push('Requiere garantía');
    if (hayDato(fc.MONTHLY_RENT_FACTOR) || ft.factorRenta) L.push('Factor de renta: ' + (fc.MONTHLY_RENT_FACTOR || ft.factorRenta));
    if (fc.ONLY_FAMILIES || ft.soloFamilias) L.push('Solo familias');
    if (ft.admiteMascotas) L.push('Admite mascotas');
    if (ft.usoComercial) L.push('Uso comercial');
    return L;
  }

  // wa.me necesita el número en formato internacional: sin "+", sin espacios y
  // sin el 0 del celular. Antes solo se borraban los símbolos y "097 955 261"
  // salía como wa.me/097955261: WhatsApp lo tomaba como un nombre de usuario
  // ("@097955261 no está en WhatsApp") y el cliente no podía escribir. Ahora
  // sale wa.me/59897955261. Los del exterior se respetan si vienen con su
  // código ("+54 9 11…"). Si en el campo hay dos números, se usa el primero.
  function waNum(tel) {
    const partes = String(tel == null ? '' : tel).split(/[\/,;|]|\s+(?:y|o)\s+/i);
    for (const parte of partes) {
      const s = parte.trim();
      let d = s.replace(/\D/g, '');
      if (!d) continue;
      const intl = s.charAt(0) === '+' || d.indexOf('00') === 0;
      if (d.indexOf('00') === 0) d = d.slice(2);
      if (d.indexOf('598') === 0 && (intl || d.length >= 11)) {
        const r = d.slice(3).replace(/^0+/, '');
        if (r.length >= 7) return '598' + r;
        continue;
      }
      if (intl) { if (d.length >= 8) return d; continue; }
      d = d.replace(/^0+/, '');
      if (d.length === 8) return '598' + d;      // celular o fijo de Uruguay
      if (d.length >= 10) return d;               // del exterior, escrito sin el "+"
    }
    return '';
  }

  return { FICHA, NOMBRE_GRUPO, NOMBRE_TIPO, num, formatPrice, getLocationString, formatDate, hayDato, datosClave, puntoExacto, direccionPublica, datosTabla, comodidades, condicionesAlquiler, waNum };
})();
