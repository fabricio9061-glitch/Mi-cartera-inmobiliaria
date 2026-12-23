/* =====================================================================
   FICHA PARA COLEGAS: los datos y la página, sin el contacto de MALAVE
   ---------------------------------------------------------------------
   Un agente de otra inmobiliaria quiere mostrarle la propiedad a su
   cliente sin que ese cliente llegue directo al agente que la tiene.
   Estas funciones arman esa versión: la misma propiedad, sin nombres,
   teléfonos, código, dirección ni marca. La sirve "fichaColega"
   (index.js) en el dominio neutro de Firebase Hosting.

   Acá no se lee ni se escribe nada: entra una propiedad, sale la copia.
   ===================================================================== */

// Lista CERRADA: un campo nuevo no llega a esta ficha hasta sumarlo acá.
const CAMPOS = ["price", "previousPrice", "currency", "type", "propertyType", "realEstateType", "status",
  "ciudad", "departamento", "bedrooms", "bathrooms", "totalArea", "builtArea", "garage",
  "commonExpenses", "commonExpensesCurrency"];
// Datos de la ficha técnica que identifican la casa, al agente o el aviso.
const FICHA_FUERA = /^(PROPERTY_CODE|APARTMENT_NUMBER|TOWER_NUMBER|HOUSE_NUMBER|IC_UBICACION|IC_TOUR3D|WITH_VIRTUAL_TOUR)$|CONTACT|SCHEDULE|URL|VIDEO/;
const FEATURES_FUERA = ["codigoInterno", "numeroPuerta"];
// Solo se muestra lo que está en el mercado.
const ESTADOS = ["available", "reserved"];

const sinTildes = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

// Renglones que delatan de quién es la propiedad (se comparan sin tildes).
const DELATA = [
  /malave/, /bienes raices/, /negocios inmobiliarios/, /\binmobiliaria [a-z]+\s*[.!]?$/,
  /https?:|www\.|\b[a-z0-9-]+\.(com|uy|net|org)\b/, /@/, /instagram|facebook|tiktok/,
  /\b(asesor|asesora|asesores|asesoras|agente|corredor|corredora)\b(?! de seguro)/,
  /^\W*ventas\W+alquileres\W+tasaciones\W*$/, /\bcodigo\b|\bref(erencia)?\s*[.:]/,
  /(?:\+?\s*598[\s.-]*)?\b0?9[1-9](?:[\s.-]*\d){6}\b/,                 // celular
  /(?:tel|telefono|cel|celular|whatsapp|wsp|wpp)\b[^a-z]*\d/, /\b[24]\d{3}[\s-]\d{4}\b/,
  // Invitaciones a escribirle al agente de MALAVE.
  /\b(contact|consult|comunic|escrib|llam)[a-z]*\b.*\b(informacion|visita|visitas|coordinar|agendar|whatsapp|nosotros)\b/,
  /\bcoordin[a-z]*\b.*\bvisitas?\b/, /\bagend[a-z]*\b.*\bvisitas?\b/, /^\W*(contacto|consultas|contactame|contactanos)\W*$/,
];

/** ¿El texto nombra a alguno de los agentes? (nombre y apellido) */
function nombraAgente(t, agentes) {
  return agentes.some((a) => {
    const n = sinTildes(a).trim().split(/\s+/);
    return n.length > 1 && t.includes(n.join(" "));
  });
}
function delata(texto, agentes) {
  const t = sinTildes(texto);
  return nombraAgente(t, agentes) || DELATA.some((r) => r.test(t));
}

/** Descripción sin la firma, los contactos ni el nombre de la inmobiliaria. */
function limpiarDescripcion(texto, agentes = []) {
  const lineas = String(texto || "").replace(/\r/g, "").split("\n").map((l) => {
    if (!delata(l, agentes)) return l;
    // En un párrafo se quita solo la oración que delata; una línea suelta, entera.
    const oraciones = l.match(/[^.!?]+(?:[.!?]+(?=\s|$)|[.!?](?=\S)|$)/g) || [];
    // "1.309 m²" o "www.x.com" parten mal: se vuelven a unir si no hay espacio.
    const unidas = [];
    oraciones.forEach((o) => {
      if (unidas.length && !/^\s/.test(o)) unidas[unidas.length - 1] += o;
      else unidas.push(o);
    });
    return unidas.filter((o) => !delata(o, agentes)).join("").trim() || null;
  }).filter((l) => l !== null);
  // La firma suele ser el nombre solo, al final ("Paola Falero"), a veces con
  // la comisión abajo o al lado: de una persona que no está entre los agentes no
  // hay otra forma de darse cuenta.
  const NOMBRE = /^\s*\p{Lu}\p{Ll}+(?: (?:de |da |del )?\p{Lu}\p{Ll}+){1,3}\s*\.?\s*$/u;
  const llenas = lineas.map((l, i) => i).filter((i) => lineas[i].trim()).slice(-2);
  llenas.forEach((i) => {
    if (NOMBRE.test(lineas[i])) lineas[i] = "";
    else lineas[i] = lineas[i].replace(/^\s*\p{Lu}\p{Ll}+ \p{Lu}\p{Ll}+\s*[-–:|]?\s*(?=\d+ mes|\d+ ?%|honorarios|comisi[oó]n)/iu, (m) => (/^\s*(comisi|honorario)/i.test(m) ? m : ""));
  });
  return lineas.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
function limpiarTitulo(p, agentes = []) {
  const partes = String(p.title || "").split(/\s*\|\s*/).filter((x) => x.trim() && !delata(x, agentes));
  return partes.join(" | ").trim() || "Propiedad en " + (p.type === "rent" ? "alquiler" : "venta");
}

const redondear = (x) => (x === null || x === undefined || x === "" || !isFinite(Number(x)) ? null : Math.round(Number(x) * 1000) / 1000);

/**
 * La copia neutra de una propiedad, o null si no está en el mercado.
 * No lleva dueño, calle, código, video ni recorrido 3D (los videos suelen estar
 * en el canal del agente). La ubicación va redondeada a unos 100 metros.
 */
function neutra(p, agentes = []) {
  if (!p || !ESTADOS.includes(p.status || "available")) return null;
  const v = {};
  CAMPOS.forEach((k) => { if (p[k] !== undefined && p[k] !== null) v[k] = p[k]; });
  v.title = limpiarTitulo(p, agentes);
  v.description = limpiarDescripcion(p.description, agentes);
  v.ficha = {};
  Object.entries(p.ficha || {}).forEach(([k, val]) => {
    if (FICHA_FUERA.test(k) || (val && typeof val === "object")) return;
    if (typeof val === "string" && (val.length > 80 || delata(val, agentes))) return;
    v.ficha[k] = val;
  });
  v.features = { ...(p.features || {}) };
  FEATURES_FUERA.forEach((k) => delete v.features[k]);
  const u = p.ubicacion || {};
  const lat = redondear(u.lat), lng = redondear(u.lng);
  if (lat !== null && lng !== null) v.ubicacion = { lat, lng };
  return v;
}

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));

/**
 * La página. Los datos van adentro (window.FICHA_COLEGA) y la dibuja
 * colega/colega.js. Las etiquetas og:* son la vista previa de WhatsApp. No lleva
 * og:url: las redes lo usarían en lugar del link, sin el contacto del colega.
 */
function pagina({ datos, titulo, descripcion, imagen }) {
  const V = "20261223a";
  const json = JSON.stringify(datos || null).replace(/</g, "\\u003c").replace(/\u2028|\u2029/g, " ");
  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(titulo)}</title>
<meta name="description" content="${esc(descripcion)}">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<meta property="og:type" content="website">
<meta property="og:locale" content="es_UY">
<meta property="og:title" content="${esc(titulo)}">
<meta property="og:description" content="${esc(descripcion)}">
${imagen ? `<meta property="og:image" content="${esc(imagen)}">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">` : ""}
<meta name="theme-color" content="#16273f">
<link rel="icon" type="image/png" href="/colega/icono.png">
<link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@600;700&family=Jost:wght@400;500;600&display=swap" rel="stylesheet">
<link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.5.1/css/all.min.css">
<link rel="stylesheet" href="/colega/colega.css?v=${V}">
</head>
<body>
<div id="app"></div>
<script>window.FICHA_COLEGA=${json};</script>
<script src="/ficha-datos.js?v=${V}"></script>
<script src="/ficha-pdf.js?v=${V}"></script>
<script src="/colega/colega.js?v=${V}"></script>
</body>
</html>`;
}

module.exports = { neutra, pagina, limpiarDescripcion, limpiarTitulo };
