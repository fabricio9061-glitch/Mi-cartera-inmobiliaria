/**
 * MALAVE — Integración con Mercado Libre
 * Cloud Functions (Firebase, 2da generación)
 *
 * Piezas:
 *  1) iniciarAuthML          -> abrís esta URL UNA vez para conectar tu cuenta de ML.
 *  2) callbackML             -> Mercado Libre vuelve acá con el código; guardamos los tokens.
 *  3) publicarEnML           -> se dispara al crear una propiedad y la publica en ML.
 *  3b) sincronizarEdicionML  -> al editar: actualiza el aviso y espeja el ESTADO
 *                               (Disponible→activo, Reservada→pausado, Vendida/Alquilada/
 *                               Archivada→cerrado). Si la publicación había fallado y la
 *                               propiedad se edita, REINTENTA publicar sola.
 *  3c) cerrarMLAlBorrar      -> al borrar una propiedad, cierra su aviso en ML
 *                               (antes quedaban avisos huérfanos publicados para siempre).
 *  5) notificarNuevoUsuario  -> cuando alguien se registra, le avisa al admin
 *                               (campanita + push FCM) que hay una cuenta para aprobar.
 *
 * Los tokens se guardan en Firestore: ml_config/tokens
 * Cada acción contra ML deja rastro en la colección ml_logs.
 */

const { onRequest, onCall, HttpsError } = require("firebase-functions/v2/https");
const { onDocumentCreated, onDocumentUpdated, onDocumentDeleted, onDocumentWritten } = require("firebase-functions/v2/firestore");
const { onSchedule } = require("firebase-functions/v2/scheduler");
// La API v2 no tiene triggers de Auth (onCreate/onDelete de usuarios): se usan
// los de v1, que conviven sin problema con las funciones v2 de este archivo.
const functionsV1 = require("firebase-functions/v1");
const { setGlobalOptions } = require("firebase-functions/v2");
const crypto = require("crypto");   // firma HMAC del callback de Casas y Más
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");
const axios = require("axios");
const ICD = require("./ic-destacados");   // destacados de InfoCasas (Black, Gold) y Boosts

admin.initializeApp();

// =====================================================================
// CRM — Chequeo de teléfono duplicado entre clientes de TODOS los agentes.
// Se ejecuta en el backend para poder ver clientes de otros agentes sin
// exponer sus datos al frontend (solo devuelve nombre del agente y del cliente).
// =====================================================================
function normalizarTel(raw) {
  let d = String(raw || "").replace(/[^\d+]/g, "");
  if (d.startsWith("+")) d = d.slice(1);
  if (d.startsWith("598")) d = d.slice(3);
  d = d.replace(/^0+/, "");
  return d ? "+598" + d : "";
}

exports.checkClientPhone = onCall(async (request) => {
  const phone = normalizarTel(request.data && request.data.phone);
  const uid = request.auth && request.auth.uid;
  const excludeId = (request.data && request.data.excludeId) || null;
  if (!phone || !uid) return { exists: false };
  // Solo cuentas APROBADAS. Cualquiera puede registrarse (queda 'pending'), y
  // sin este chequeo una cuenta recién creada podía preguntar teléfonos y
  // obtener el nombre del cliente y del agente que lo tiene.
  const yo = await admin.firestore().doc(`users/${uid}`).get();
  const esCeo = String((request.auth.token && request.auth.token.email) || "").toLowerCase() ===
    String(process.env.ADMIN_EMAIL || "fabricio9061@gmail.com").toLowerCase();
  if (!esCeo && !(yo.exists && yo.data().status === "approved")) {
    throw new HttpsError("permission-denied", "Tu cuenta no está aprobada.");
  }
  /* AGENTE ASOCIADO: no ve los clientes de MALAVE, pero puede preguntar si un
     teléfono ya es cliente. Recibe solo sí o no: ni el nombre del cliente ni el
     del agente. Y con tope de consultas por día, para que no pueda recorrer
     números de a uno hasta armarse la lista. */
  const asociado = !esCeo && yo.exists && yo.data().rank === "agente_asociado";
  if (asociado) {
    const hoy = new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);   // día de Uruguay
    const lim = admin.firestore().doc(`limitesConsultas/${uid}`);
    const TOPE = 60;
    await admin.firestore().runTransaction(async (tx) => {
      const l = await tx.get(lim);
      const d = l.exists ? l.data() : {};
      const usadas = d.dia === hoy ? (Number(d.telefonos) || 0) : 0;
      if (usadas >= TOPE) {
        throw new HttpsError("resource-exhausted", `Llegaste a las ${TOPE} consultas de hoy. Mañana podés seguir.`);
      }
      tx.set(lim, { dia: hoy, telefonos: usadas + 1, actualizado: new Date().toISOString() });
    });
  }
  const snap = await admin.firestore().collection("clients").get();
  for (const doc of snap.docs) {
    if (doc.id === excludeId) continue;
    const c = doc.data();
    // Los clientes del propio asociado no son "de MALAVE".
    if (asociado && (c.createdBy === uid || c.agentId === uid)) continue;
    // El número se guarda partido (areaCode + phone) y también entero
    // (phoneNormalized); los clientes viejos o de portales pueden tener solo uno.
    const claves = [c.phoneNormalized, c.phone, String(c.areaCode || "") + String(c.phone || "")].map(normalizarTel);
    if (claves.includes(phone)) {
      if (asociado) return { exists: true };
      return {
        exists: true,
        isOwn: c.ownerId === uid,
        ownerName: c.ownerName || "otro agente",
        clientName: c.name || "un cliente",
      };
    }
  }
  return { exists: false };
});

/* AGENTE ASOCIADO — Mapa de cierres: además de los suyos, ve los puntos de las
   ventas y alquileres que cerró MALAVE, como referencia de precios por barrio.
   Las reglas no le dejan leer esas propiedades, así que se le mandan desde acá
   y solo lo que sirve de referencia: dónde, qué, cuánto y cuándo. Nada del
   agente, la comisión, el cliente, la seña ni los recibos. */
exports.cierresDeReferencia = onCall(async (request) => {
  const uid = request.auth && request.auth.uid;
  if (!uid) throw new HttpsError("unauthenticated", "Tenés que iniciar sesión.");
  const yo = await admin.firestore().doc(`users/${uid}`).get();
  if (!(yo.exists && yo.data().status === "approved")) {
    throw new HttpsError("permission-denied", "Tu cuenta no está aprobada.");
  }
  const num = (v) => (v != null && v !== "" && isFinite(Number(v)) ? Number(v) : null);
  const snap = await admin.firestore().collection("properties").where("cierre.lat", ">=", -90).get();
  const cierres = [];
  snap.docs.forEach((d, i) => {
    const p = d.data();
    if (p.cierreConfirmado !== true || p.asociado === true) return;
    const c = p.cierre || {};
    const lat = num(c.lat), lng = num(c.lng);
    if (lat == null || lng == null) return;
    cierres.push({
      ref: "ref" + i,
      title: String(p.title || "").slice(0, 140),
      foto: (Array.isArray(p.images) && typeof p.images[0] === "string") ? p.images[0] : "",
      cierre: {
        lat, lng,
        tipo: c.tipo === "alquiler" ? "alquiler" : "venta",
        precio: num(c.precio),
        moneda: c.moneda === "UYU" ? "UYU" : "USD",
        fecha: String(c.fecha || "").slice(0, 10),
        barrio: String(c.barrio || "").slice(0, 80),
        realEstateType: String(c.realEstateType || "").slice(0, 60),
        m2: num(c.m2),
        dormitorios: num(c.dormitorios),
        banos: num(c.banos),
      },
    });
  });
  return { cierres };
});
const db = admin.firestore();
setGlobalOptions({ region: "us-central1", maxInstances: 10 });

// ---- Configuración (viene del archivo .env) ----
const CLIENT_ID = process.env.ML_CLIENT_ID;
const CLIENT_SECRET = process.env.ML_CLIENT_SECRET;
const REDIRECT_URI = process.env.ML_REDIRECT_URI;
const SITE = process.env.ML_SITE || "MLU";
const AUTH_DOMAIN = process.env.ML_AUTH_DOMAIN || "https://auth.mercadolibre.com.uy";
const CAT_SALE = process.env.ML_CAT_SALE || "";
const CAT_RENT = process.env.ML_CAT_RENT || "";
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "fabricio9061@gmail.com").toLowerCase();

// ===== Dirección (CEO y COO) =====
// Espejo de rangos.js del lado del navegador. Va duplicado a propósito: las
// Functions no comparten bundle con el front, y bajar el permiso a mano acá es
// preferible a que el backend confíe en algo que dice el cliente.
//
// OJO con la distinción, que es la que evita romper los avisos: ADMIN_EMAIL se
// usa para DOS cosas distintas en este archivo. Como PERMISO (quién puede hacer
// algo) pasa a ser Dirección. Como DESTINATARIO (a quién le avisamos de un
// retiro o de un alta) sigue siendo el CEO y sólo el CEO: si eso se ampliara,
// el sistema dejaría de saber a quién mandarle la notificación.
const RANGOS_DIRECCION = ["ceo", "coo"];

/** ¿El que llama es Dirección? Por correo (CEO) o por rango en su perfil. */
async function esDireccion(uid, email) {
  if (String(email || "").toLowerCase() === ADMIN_EMAIL) return true;
  if (!uid) return false;
  try {
    const s = await db.doc(`users/${uid}`).get();
    const d = s.exists ? s.data() : null;
    if (!d || d.status !== "approved") return false;
    return RANGOS_DIRECCION.includes(String(d.rank || ""));
  } catch (e) {
    // Ante la duda, NO se concede: un error de lectura no puede volverse un permiso.
    logger.warn("esDireccion: no se pudo leer el perfil", e);
    return false;
  }
}

// ===== Niveles del organigrama (espejo de rangos.js) =====
// Sirven para UNA sola regla: la Dirección no toca a nadie de nivel igual o
// mayor al suyo. Así la COO administra al equipo, pero no al CEO ni a sí misma.
// Si se agrega un rango en rangos.js, hay que sumarlo acá también.
const NIVEL_RANGO = {
  ceo: 100, coo: 90, gerente_comercial: 70,
  asesor_elite: 50, asesor_senior: 40, asesor_semi_senior: 30, asesor_junior: 20,
  finanzas: 40, administracion: 35, marketing: 35,
  agente_asociado: 10,
};

// ===== Agente asociado (espejo de rangos.js) =====
// Agente de afuera que paga una cuota para publicar. Sus propiedades llevan
// asociado: true (lo exige firestore.rules al crearlas). Van a la web y a los
// tres portales como las demás, con su nombre y su contacto, pero las consultas
// le llegan SOLO a él: ni a la Dirección ni al CRM de MALAVE (no se crean
// clientes ni gestiones). Tiene su propio CRM (solo sus clientes) y confirma él
// mismo la firma de sus operaciones, que no suman en los números de MALAVE.
// Tiene un tope de propiedades en el mercado a la vez.
const RANGO_ASOCIADO = "agente_asociado";
const ASOCIADO_MAX_PROPIEDADES = 50;
function esPropiedadDeAsociado(p) { return !!p && p.asociado === true; }
function esPerfilCEO(u) {
  return !!u && (String(u.email || "").toLowerCase() === ADMIN_EMAIL || u.rank === "ceo");
}
function nivelDePerfil(u) {
  if (!u) return 0;
  if (esPerfilCEO(u)) return 100;
  return NIVEL_RANGO[String(u.rank || "")] || 0;
}

/** Quién llama, siempre que sea Dirección: { uid, email, esCEO, nivel, nombre }.
    Si no es Dirección, corta con permiso denegado. */
async function exigirDireccion(request, mensaje) {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const uid = request.auth.uid;
  const email = String(request.auth.token.email || "").toLowerCase();
  let perfil = null;
  try {
    const s = await db.doc(`users/${uid}`).get();
    perfil = s.exists ? s.data() : null;
  } catch (e) {
    // Ante la duda, NO se concede (igual que esDireccion).
    logger.warn("exigirDireccion: no se pudo leer el perfil", e);
  }
  const aprobado = !!perfil && perfil.status === "approved";
  const esCEO = email === ADMIN_EMAIL || (aprobado && perfil.rank === "ceo");
  const esDir = esCEO || (aprobado && RANGOS_DIRECCION.includes(String(perfil.rank || "")));
  if (!esDir) throw new HttpsError("permission-denied", mensaje || "Solo la Dirección.");
  return {
    uid, email, esCEO,
    nivel: esCEO ? 100 : nivelDePerfil(perfil),
    nombre: (perfil && perfil.name) || email,
  };
}

/** ¿El actor puede administrar a ese usuario? Nadie a sí mismo ni al CEO; el
    CEO a todos los demás, y el resto solo a niveles menores al suyo. Un usuario
    que ya no existe (se borró) cuenta como nivel 0: su cartera quedó huérfana y
    hay que poder repartirla. */
function puedeAdministrarA(actor, objetivoUid, objetivo) {
  if (!objetivoUid || objetivoUid === actor.uid) return false;
  if (esPerfilCEO(objetivo)) return false;
  if (actor.esCEO) return true;
  return actor.nivel > nivelDePerfil(objetivo);
}

/** El destino de un traspaso tiene que poder trabajar: cuenta aprobada (o el CEO). */
function destinoValido(u) {
  return !!u && (u.status === "approved" || esPerfilCEO(u));
}
// Datos de la inmobiliaria que se muestran como contacto en los avisos de ML.
const NOMBRE_INMOBILIARIA = process.env.ML_NOMBRE_INMOBILIARIA || "Inmobiliaria Malave";
const EMAIL_INMOBILIARIA = process.env.ML_EMAIL_INMOBILIARIA || "inmobiliariamalave@gmail.com";

const API = "https://api.mercadolibre.com";
const TOKENS_DOC = db.collection("ml_config").doc("tokens");

// =====================================================================
// Bitácora — cada acción contra ML queda registrada en ml_logs para poder
// auditar qué pasó con cada propiedad sin bucear en los logs de Cloud Functions.
// =====================================================================
async function registrarLog(propertyId, accion, ok, detalle) {
  try {
    await db.collection("ml_logs").add({
      propertyId: propertyId || "",
      accion,
      ok: !!ok,
      detalle: String(detalle || "").slice(0, 800),
      at: new Date().toISOString(),
    });
  } catch (e) { /* la bitácora nunca debe tirar el flujo principal */ }
}

// Resume el error crudo de ML en una frase legible para mostrar al agente.
function resumirErrorML(detail) {
  if (!detail) return "Error desconocido.";
  if (typeof detail === "string") return detail.slice(0, 300);
  const causas = Array.isArray(detail.cause)
    ? detail.cause.map((c) => c.message || c.code).filter(Boolean)
    : [];
  const msg = [detail.message, ...causas].filter(Boolean).join(" · ");
  return (msg || JSON.stringify(detail)).slice(0, 300);
}

// Por qué Mercado Libre tiene un aviso pausado o bloqueado (item.sub_status).
// Cuando el sub_status viene vacío, la pausa la hizo alguien (el CRM o una
// persona desde la web de ML) y se puede reactivar. Cuando trae algo de esto,
// la pausa la puso Mercado Libre y no se levanta desde la API: hay que
// resolverlo en Mercado Libre (o, si es el cupo, liberar lugar en el plan).
const ML_SUBSTATUS_TXT = {
  pack_quota_pending: "Mercado Libre dejó el aviso esperando un lugar del plan y nunca lo activó. Si el plan tiene lugares libres, es una traba de Mercado Libre: pediles en Ayuda que lo destraben, o publicá uno nuevo en su lugar.",
  out_of_stock: "Tu plan de Mercado Libre no tiene cupo libre. Liberá un lugar o ampliá el plan y después tocá Republicar.",
  expired: "El aviso venció en Mercado Libre.",
  suspended: "Mercado Libre suspendió el aviso (suele ser por un pago pendiente o un problema de la cuenta).",
  freezed: "Mercado Libre congeló el aviso mientras revisa la cuenta o el aviso.",
  frozen: "Mercado Libre congeló el aviso mientras revisa la cuenta o el aviso.",
  forbidden: "Mercado Libre bloqueó el aviso por no cumplir sus políticas.",
  banned: "Mercado Libre bloqueó el aviso por no cumplir sus políticas.",
  held: "Mercado Libre retuvo el aviso para revisarlo.",
  under_review: "Mercado Libre está revisando el aviso.",
  waiting_for_patch: "Mercado Libre pide corregir algo del aviso antes de reactivarlo.",
  warning: "Mercado Libre marcó el aviso con una advertencia de moderación.",
  moderation_penalty: "Mercado Libre penalizó el aviso por moderación.",
  pending_documentation: "Mercado Libre pide documentación para habilitar el aviso.",
  picture_download_pending: "Mercado Libre todavía está procesando las fotos.",
  deleted: "El aviso fue eliminado en Mercado Libre.",
};
// paused_by_seller solo dice que la pausa figura a nombre de la cuenta; si viene
// junto a otro motivo, el que importa es el otro y no se repite.
const ML_PAUSA_VENDEDOR = "Lo pausó alguien desde la cuenta (el CRM o la web de Mercado Libre). Republicar lo vuelve a activar.";
function explicarSubStatusML(subs) {
  let lista = [...new Set((Array.isArray(subs) ? subs : [subs]).map((x) => String(x || "").trim()).filter(Boolean))];
  if (lista.length > 1) lista = lista.filter((x) => x !== "paused_by_seller");
  if (lista.length === 1 && lista[0] === "paused_by_seller") return ML_PAUSA_VENDEDOR;
  const textos = [...new Set(lista.map((x) => ML_SUBSTATUS_TXT[x]).filter(Boolean))];
  const raros = lista.filter((x) => !ML_SUBSTATUS_TXT[x]);
  if (raros.length) textos.push(`Mercado Libre informa: ${raros.join(", ")}.`);
  return textos.join(" ");
}

// =====================================================================
// Admin — se busca UNA vez (y se cachea) el perfil del administrador para
// poder mandarle notificaciones (campanita + push FCM).
// =====================================================================
let _adminCache = { at: 0, data: null };
async function getAdminUser() {
  if (_adminCache.data && Date.now() - _adminCache.at < 5 * 60 * 1000) return _adminCache.data;
  let data = null;
  try {
    // Se busca por la cuenta con la que inicia sesión, no por el correo escrito en
    // el perfil: el de la cuenta es único y lo garantiza Authentication.
    const cuenta = await admin.auth().getUserByEmail(ADMIN_EMAIL);
    const s = await db.doc(`users/${cuenta.uid}`).get();
    if (s.exists) data = { ...s.data(), uid: cuenta.uid };
  } catch (e) {
    logger.warn("No se pudo buscar al admin por su cuenta:", e.message);
  }
  if (!data) {
    // Respaldo si Authentication no contesta: el perfil aprobado con rango de CEO.
    // Ninguno de los dos datos los puede escribir el propio usuario.
    try {
      const q = await db.collection("users").where("rank", "==", "ceo").get();
      const d = q.docs.find((x) => x.data().status === "approved");
      if (d) data = { ...d.data(), uid: d.id };
    } catch (e) {
      logger.warn("No se pudo buscar al admin por rango:", e.message);
    }
  }
  if (data) _adminCache = { at: Date.now(), data };
  else logger.warn(`No se encontró al admin (${ADMIN_EMAIL}) en la colección users.`);
  return data;
}

/* ============================================================================
   DESTINATARIOS DE DIRECCIÓN (CEO + COO)
   ----------------------------------------------------------------------------
   getAdminUser() de arriba devuelve UN usuario y hay 16 lugares que lo usan así
   (`crearNotificacion(adm, ...)`). Cambiarlo para devolver varios rompería los
   16 en silencio: crearNotificacion recibiría un arreglo donde espera un objeto
   y escribiría documentos inválidos, sin que nadie se entere hasta notar que no
   llega nada. Por eso NO se toca y se agrega esto al lado.

   Cada aviso se migra de a uno cambiando `crearNotificacion(adm, ...)` por
   `notificarDireccion(...)`. Lo que no se migra sigue funcionando igual.
   ========================================================================== */
let _dirCache = { at: 0, data: null };
const RANGOS_QUE_RECIBEN = ["ceo", "coo"];

/** CEO y COO aprobados. Nunca devuelve vacío si existe el admin por correo. */
async function getDireccion() {
  if (_dirCache.data && Date.now() - _dirCache.at < 5 * 60 * 1000) return _dirCache.data;
  const porUid = new Map();
  try {
    const q = await db.collection("users").where("rank", "in", RANGOS_QUE_RECIBEN).get();
    q.docs.forEach((d) => {
      const u = d.data();
      if (u.status === "approved") porUid.set(d.id, { uid: d.id, ...u });
    });
  } catch (e) {
    logger.warn("getDireccion: no se pudo consultar por rango:", e.message);
  }
  // RED DE SEGURIDAD: el CEO va SIEMPRE, aunque su documento no tenga el rango
  // cargado o la consulta de arriba haya fallado. Un error acá no puede dejar al
  // sistema sin avisarle a nadie.
  const adm = await getAdminUser();
  if (adm && !porUid.has(adm.uid)) porUid.set(adm.uid, adm);

  const lista = Array.from(porUid.values());
  if (lista.length) _dirCache = { at: Date.now(), data: lista };
  else logger.error("getDireccion: no se encontró NINGÚN destinatario de Dirección.");
  return lista;
}

/** Crea la notificación para cada uno de Dirección. Un documento por persona,
    así cada uno marca leído por su cuenta sin apagarle el aviso al otro. */
async function notificarDireccion(datos, push, opts = {}) {
  const destinos = await getDireccion();
  if (!destinos.length) return false;
  for (const u of destinos) {
    // 'excluir' evita avisarle a quien generó el hecho: no tiene sentido que te
    // llegue una notificación de algo que acabás de hacer vos.
    if (opts.excluir && u.uid === opts.excluir) continue;
    try {
      await crearNotificacion(u, datos, push);
    } catch (e) {
      // Que le falle a uno no puede impedir que le llegue al otro.
      logger.warn(`notificarDireccion: falló para ${u.uid}:`, e.message);
    }
  }
  return true;
}

// Crea una notificación en la campanita (colección notifications) y, si hay
// token FCM, manda también un push. Nunca tira error hacia afuera.
//
// 'idUnico' (opcional) hace la creación IDEMPOTENTE: en vez de .add() -que genera
// un id nuevo en cada llamada- se usa .doc(id).create(), que falla si el documento
// ya existe. Sirve para los avisos que pueden dispararse dos veces por el mismo
// hecho (reintentos de Cloud Functions, webhooks repetidos de un portal).
//
// Importante: si el documento ya existía NO se manda el push. Sin ese corte
// tendrías una sola campanita pero dos push en el teléfono, que es peor.
//
// Los llamadores que no pasan 'idUnico' se comportan exactamente igual que antes.
async function crearNotificacion(destino, campos, push, idUnico) {
  if (!destino || !destino.uid) return;
  const doc = {
    ownerId: destino.uid,
    read: false,
    createdAt: new Date().toISOString(),
    ...campos,
  };
  let notifId = idUnico || "";
  if (idUnico) {
    try {
      await db.collection("notifications").doc(idUnico).create(doc);
    } catch (e) {
      // ALREADY_EXISTS (código 6) = entrega repetida del mismo hecho. No es un
      // error: es exactamente lo que queremos frenar. Se corta acá, sin push.
      if (e && (e.code === 6 || String(e.message).includes("ALREADY_EXISTS"))) {
        logger.info(`crearNotificacion: duplicado ignorado (${idUnico}).`);
        return;
      }
      logger.warn("No se pudo crear la notificación:", e.message);
      return;
    }
  } else {
    try {
      const ref = await db.collection("notifications").add(doc);
      notifId = ref.id;
    } catch (e) { logger.warn("No se pudo crear la notificación:", e.message); }
  }
  if (push) await enviarPush(destino, campos, push, notifId);
}

// Tokens de TODOS los dispositivos del usuario (celular, compu…). Se leen del
// perfil en el momento y no del objeto que trae cada llamador: muchos copian solo
// fcmToken, y ese es el de UN dispositivo (el último que se abrió). Por eso antes
// el push llegaba solo a ese: si el agente usaba el celular y la compu, al otro
// no le llegaba nada.
async function tokensPushDe(destino) {
  let perfil = null, leido = false;
  try {
    const s = await db.doc(`users/${destino.uid}`).get();
    leido = true;
    if (s.exists) perfil = s.data() || {};
  } catch (e) { logger.warn(`tokensPushDe: no se pudo leer el perfil de ${destino.uid}:`, e.message); }
  const lista = [];
  const sumar = (t) => { if (t && typeof t === "string" && !lista.includes(t)) lista.push(t); };
  if (leido) {
    // Lo que dice el perfil AHORA manda: si alguien cerró sesión en un dispositivo
    // y sacó su token, no se le manda aunque el llamador traiga una copia vieja.
    if (perfil && Array.isArray(perfil.fcmTokens)) perfil.fcmTokens.forEach(sumar);
    if (perfil) sumar(perfil.fcmToken);
    return { lista, principal: perfil ? perfil.fcmToken : null };
  }
  // No se pudo leer el perfil: se usa el token que trajo el llamador (como antes).
  sumar(destino.fcmToken);
  return { lista, principal: destino.fcmToken };
}

// Manda el push a cada dispositivo. Los tokens que FCM da por muertos (la app
// se desinstaló, se borraron los datos del navegador, se revocó el permiso) se
// sacan del perfil para no seguir intentando.
async function enviarPush(destino, campos, push, notifId) {
  const { lista, principal } = await tokensPushDe(destino);
  if (!lista.length) return;
  const base = {
    notification: { title: push.title, body: push.body },
    data: {
      type: campos.type || "info",
      // El service worker necesita estos datos para armar la notificación
      // cuando la app está CERRADA: en segundo plano no tiene acceso al
      // bloque 'notification', solo a 'data'.
      title: String(push.title || ""),
      body: String(push.body || ""),
      propertyId: String(campos.propertyId || ""),
      // Con esto el clic en la notificación abre ESE aviso (y lo marca leído),
      // y la página no lo repite si también lo avisa ella.
      notifId: String(notifId || ""),
      subtipo: String(campos.subtipo || ""),
      // Adónde lleva el clic, si el aviso trae su propia dirección (por ejemplo,
      // la agenda en el día del turno). El service worker la respeta.
      url: String(campos.url || ""),
    },
    // Sin 'webpush.headers.Urgency: high' los navegadores pueden retrasar o
    // directamente descartar el push cuando la pestaña no está activa. Es la
    // causa habitual de que solo lleguen con la app abierta.
    webpush: {
      headers: { Urgency: "high", TTL: "86400" },
      notification: {
        title: push.title,
        body: push.body,
        icon: "/icon-192.png",
        badge: "/iso-malave-white.png",
        requireInteraction: false,
      },
      fcmOptions: { link: "https://malaveinmobiliaria.com/index.html" + (notifId ? "?aviso=" + encodeURIComponent(notifId) : "") },
    },
    android: { priority: "high" },
    apns: { headers: { "apns-priority": "10" } },
  };
  let res;
  try {
    res = await admin.messaging().sendEach(lista.map((token) => ({ ...base, token })));
  } catch (e) {
    logger.warn("No se pudo enviar el push FCM:", e.message);
    return;
  }
  const muertos = [];
  res.responses.forEach((r, i) => {
    if (r.success) return;
    const code = r.error && r.error.code;
    if (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token") muertos.push(lista[i]);
    else logger.warn(`Push a ${destino.uid} falló:`, (r.error && r.error.message) || code);
  });
  if (!muertos.length) return;
  const upd = { fcmTokens: admin.firestore.FieldValue.arrayRemove(...muertos) };
  if (principal && muertos.includes(principal)) {
    const vivos = lista.filter((t) => !muertos.includes(t));
    upd.fcmToken = vivos.length ? vivos[vivos.length - 1] : admin.firestore.FieldValue.delete();
  }
  try {
    await db.doc(`users/${destino.uid}`).update(upd);
    logger.info(`enviarPush: ${muertos.length} dispositivo(s) sin push quitados de ${destino.uid}.`);
  } catch (e) { logger.warn("No se pudieron limpiar los tokens muertos:", e.message); }
}

// Avisa de un error de Mercado Libre al agente dueño de la propiedad y al admin.
async function notificarErrorML(p, propertyId, titulo, resumen) {
  const texto = `${titulo}: ${resumen}`;
  const aviso = {
    type: "ml_error",
    propertyId: propertyId,
    propertyTitle: p.title || "Propiedad",
    userName: "Mercado Libre",
    userPhoto: null,
    text: texto,
  };
  const push = { title: "⚠️ Mercado Libre", body: `${p.title || "Propiedad"} — ${titulo}` };
  const destinos = [];
  if (p.ownerId) {
    try {
      const u = await db.doc(`users/${p.ownerId}`).get();
      if (u.exists) destinos.push({ uid: u.id, fcmToken: u.data().fcmToken });
    } catch (e) { /* sin perfil, solo admin */ }
  }
  const adm = await getAdminUser();
  if (adm && !destinos.some((d) => d.uid === adm.uid)) destinos.push(adm);
  for (const d of destinos) await crearNotificacion(d, aviso, push);
}

// =====================================================================
// WEBHOOK DE NOTIFICACIONES DE MERCADO LIBRE
// Registrá esta URL en https://developers.mercadolibre.com.uy/devcenter
// (tu aplicación -> editar -> campo "Notificaciones callbacks URL"):
//   https://us-central1-mi-cartera-inmobiliaria.cloudfunctions.net/mlNotificaciones
// Tópicos a tildar: "questions" y los de leads de inmuebles (vis_leads / leads).
// ML exige HTTP 200 en menos de 500 ms o desactiva los tópicos: acá SOLO se
// guarda el evento y se responde; el trigger de abajo hace el trabajo pesado.
// =====================================================================
/* ¿Es una ruta válida de la API de ML? ("/questions/123", "/vis/leads/abc").
   El "resource" llega en un POST público y después se pide como
   `${API}${resource}` CON el token de la inmobiliaria. Sin esta validación,
   un resource como "@otro-sitio.com/x" convierte la URL en
   https://api.mercadolibre.com@otro-sitio.com/x y el token viaja a ese sitio.
   Por eso se exige que empiece con "/" y que tenga solo caracteres de ruta. */
function mlRecursoValido(r) {
  return typeof r === "string" && r.length > 1 && r.length <= 300 &&
    /^\/[A-Za-z0-9_\-\/.:]+(\?[A-Za-z0-9_\-=&.:]*)?$/.test(r) &&
    !r.startsWith("//") && !r.includes("..");
}

exports.mlNotificaciones = onRequest(async (req, res) => {
  try {
    if (req.method !== "POST") { res.status(200).send("mlNotificaciones OK"); return; }
    const ev = req.body || {};
    const topic = String(ev.topic || "");
    const resource = String(ev.resource || "");
    if (!resource || !["questions", "vis_leads", "leads", "messages"].some((t) => topic.startsWith(t))) {
      res.status(200).send("ignorado"); return;
    }
    if (!mlRecursoValido(resource)) {
      logger.warn("[mlNotificaciones] resource rechazado:", resource.slice(0, 120));
      res.status(200).send("ignorado"); return;
    }
    // Dedupe por id determinístico: los reintentos de ML no crean eventos nuevos.
    const evId = (topic + "_" + resource).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 400);
    try {
      await db.collection("mlEventos").doc(evId).create({
        topic, resource, mlUserId: ev.user_id || null,
        recibido: new Date().toISOString(), estado: "pendiente",
      });
    } catch (e) { /* ya existía: reintento de ML, se ignora */ }
    res.status(200).send("OK");
  } catch (e) {
    logger.error("[mlNotificaciones]", e.message);
    res.status(200).send("error registrado");
  }
});

// Procesa cada evento guardado: resuelve el recurso en la API de ML, encuentra la
/* El detalle de contacto de un lead de Mercado Libre no siempre llega con la
   misma forma: a veces el teléfono es un texto, a veces un objeto
   {area_code, number}, y a veces todo viene anidado dentro de "contact" o
   "contact_info". Leer solo el nivel de arriba hacía que en algunos avisos el
   teléfono quedara vacío y la notificación saliera sin los botones de WhatsApp y
   Llamar, aunque el dato estuviera. Esto lo busca en todas esas formas. */
function mlValorContacto(obj, claves) {
  const cajas = [obj, obj && obj.contact, obj && obj.contact_info, obj && obj.lead,
    obj && obj.buyer, obj && obj.sender, obj && obj.client].filter((c) => c && typeof c === "object");
  for (const caja of cajas) {
    for (const k of claves) {
      const v = caja[k];
      if (v == null || v === "") continue;
      if (typeof v === "string" || typeof v === "number") return String(v).trim();
      if (typeof v === "object") {
        // Teléfono partido: { area_code: "98", number: "660754" }.
        const num = [v.area_code, v.number, v.phone, v.value].filter(Boolean).join("");
        if (num) return String(num).trim();
      }
    }
  }
  return "";
}
function mlContactoDeLead(l) {
  const tel = mlValorContacto(l, ["phone", "contact_phone", "telephone", "cellphone", "mobile", "alternative_phone"]);
  return {
    nombre: mlValorContacto(l, ["name", "contact_name", "full_name", "first_name", "nickname"]),
    telefono: tel.replace(/[^\d+]/g, "").length >= 8 ? tel : "",
    email: mlValorContacto(l, ["email", "contact_email", "mail"]),
  };
}

/* El detalle de un lead (/vis/leads/{id}) no siempre trae el teléfono, pero el
   listado de interesados (/vis/users/{id}/leads/buyers) agrupa por COMPRADOR y ahí
   sí suele venir. Cuando el detalle viene sin número, se busca ahí por email (o por
   nombre + aviso) antes de dar la consulta por incompleta.
   Solo se consulta cuando falta el dato: no agrega llamadas al caso normal. */
let _mlUserId = null;
async function mlTelefonoDelComprador(contacto, itemId, headers) {
  try {
    if (!_mlUserId) _mlUserId = (await axios.get(`${API}/users/me`, { headers })).data.id;
    const f = (d) => d.toISOString().slice(0, 10);
    const url = `${API}/vis/users/${_mlUserId}/leads/buyers?limit=50&offset=0` +
                `&date_from=${f(new Date(Date.now() - 3 * 24 * 3600 * 1000))}&date_to=${f(new Date())}&include_guest=true`;
    const r = (await axios.get(url, { headers })).data || {};
    const mail = String(contacto.email || "").toLowerCase();
    const nom = String(contacto.nombre || "").toLowerCase();
    const cand = (r.results || []).find((b) => {
      if (!b.phone) return false;
      if (mail && String(b.email || "").toLowerCase() === mail) return true;
      if (nom && String(b.name || "").toLowerCase() === nom) {
        return !itemId || b.item_id === itemId || (b.leads || []).some((l) => l.item_id === itemId);
      }
      return false;
    });
    return cand ? { telefono: String(cand.phone).trim(), via: mail && String(cand.email || "").toLowerCase() === mail ? "email" : "nombre" } : null;
  } catch (e) {
    logger.info(`[mlTelefonoDelComprador] no disponible: ${e.response ? e.response.status : e.message}`);
    return null;
  }
}

/* ---------------------------------------------------------------------------
   VERIFICAR QUÉ MANDÓ MERCADO LIBRE EN CADA LEAD
   Cuando una consulta llega sin teléfono hay dos explicaciones posibles: que la
   persona no lo dejó, o que nosotros no lo leímos. Sin esto es imposible saber
   cuál: el detalle del lead no queda guardado en ninguna parte.

   Consulta /vis/users/{id}/leads/buyers, que devuelve los interesados con sus
   datos de contacto, y muestra CRUDO qué campos vinieron con valor. Es solo de
   lectura: no crea ni cambia nada.
   --------------------------------------------------------------------------- */
exports.mlVerificarLeads = onCall({ timeoutSeconds: 120 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const dias = Math.min(Math.max(Number((request.data && request.data.dias) || 7), 1), 60);
  const token = await getValidToken();
  const headers = { Authorization: `Bearer ${token}` };

  /* Si se pasa el "resource" de un evento concreto (está guardado en mlEventos),
     se vuelve a pedir ESE lead y se devuelve la respuesta tal cual. Es la forma
     directa de responder "¿mandaron el teléfono o no?" para una consulta puntual,
     sin conjeturas: lo que se ve es lo que contesta Mercado Libre. */
  const recurso = String((request.data && request.data.resource) || "").trim();
  if (recurso && !mlRecursoValido(recurso.startsWith("/") ? recurso : "/" + recurso)) {
    throw new HttpsError("invalid-argument", "El resource no es una ruta válida de Mercado Libre.");
  }
  if (recurso) {
    try {
      const l = (await axios.get(`${API}${recurso.startsWith("/") ? "" : "/"}${recurso}`, { headers })).data || {};
      return {
        ok: true, recurso,
        // Cómo lo lee el CRM hoy.
        leidoPorElCRM: mlContactoDeLead(l),
        // Y la respuesta cruda, para comparar contra lo anterior.
        respuesta: l,
        campos: Object.keys(l),
      };
    } catch (e) {
      const det = e.response ? JSON.stringify(e.response.data).slice(0, 400) : String(e.message);
      return { ok: false, recurso, status: e.response ? e.response.status : null, detalle: det };
    }
  }
  const me = (await axios.get(`${API}/users/me`, { headers })).data;
  const hasta = new Date(), desde = new Date(Date.now() - dias * 24 * 3600 * 1000);
  const f = (d) => d.toISOString().slice(0, 10);
  const url = `${API}/vis/users/${me.id}/leads/buyers?limit=50&offset=0` +
              `&date_from=${f(desde)}&date_to=${f(hasta)}&include_guest=true`;
  try {
    const r = (await axios.get(url, { headers })).data || {};
    const filas = (r.results || []).map((b) => ({
      nombre: b.name || null,
      email: b.email || null,
      // Lo que importa: si ML entregó el teléfono o no. Se muestra tal cual vino.
      telefono: b.phone || null,
      tieneTelefono: !!b.phone,
      tipos: (b.leads || []).map((l) => l.contact_type || l.channel).filter(Boolean),
      fechas: (b.leads || []).map((l) => l.created_at).filter(Boolean),
      itemIds: (b.leads || []).map((l) => l.item_id).filter(Boolean),
      // Por si algún día mandan el dato con otro nombre.
      camposDelBuyer: Object.keys(b),
    }));
    return {
      ok: true, desde: f(desde), hasta: f(hasta), total: r.paging ? r.paging.total : filas.length,
      conTelefono: filas.filter((x) => x.tieneTelefono).length,
      sinTelefono: filas.filter((x) => !x.tieneTelefono).length,
      leads: filas,
    };
  } catch (e) {
    const det = e.response ? JSON.stringify(e.response.data).slice(0, 400) : String(e.message);
    logger.warn("[mlVerificarLeads]", det);
    // El 403 acá es el mismo permiso de inmobiliaria que ya falta para métricas.
    return { ok: false, status: e.response ? e.response.status : null, detalle: det };
  }
});

// propiedad por su aviso y le crea la notificación (app + push) al agente dueño.
exports.procesarEventoML = onDocumentCreated("mlEventos/{id}", async (event) => {
  const snap = event.data;
  if (!snap) return;
  const ev = snap.data() || {};
  const topic = String(ev.topic || ""), resource = String(ev.resource || "");
  if (!mlRecursoValido(resource)) {
    try { await snap.ref.update({ estado: "resource_invalido" }); } catch (e) { /* nada */ }
    return;
  }

  // GUARDIA DE ENTRADA. Los triggers de Firestore son "al menos una vez": la misma
  // creación puede entregarse dos veces y antes eso significaba dos consultas a la
  // API de ML y dos notificaciones por destinatario.
  //
  // 'event.data' es la foto del documento AL CREARSE, así que mirar ev.estado no
  // sirve: en la segunda entrega también diría "pendiente". Hay que releerlo, y
  // hacerlo dentro de una transacción para que dos entregas simultáneas no pasen
  // las dos.
  //
  // Contrapartida asumida: si la función se cae de forma dura (timeout, OOM) el
  // evento queda en "procesando" y ningún reintento lo retoma. Queda visible en
  // mlEventos para reprocesarlo a mano. Es preferible a seguir duplicando.
  try {
    const tomado = await db.runTransaction(async (tx) => {
      const d = await tx.get(snap.ref);
      if (!d.exists) return false;
      const est = String(d.data().estado || "pendiente");
      if (est !== "pendiente") return false;
      tx.update(snap.ref, { estado: "procesando", tomadoAt: new Date().toISOString() });
      return true;
    });
    if (!tomado) {
      logger.info(`[procesarEventoML] entrega repetida ignorada: ${topic} ${resource}`);
      return;
    }
  } catch (e) {
    logger.warn("[procesarEventoML] no se pudo reclamar el evento:", e.message);
    return;
  }

  try {
    const token = await getValidToken();
    const headers = { Authorization: `Bearer ${token}` };

    let itemId = null, texto = "", titulo = "", contacto = { nombre: "", telefono: "", email: "" };
    let camposLead = null, tipoContacto = null, telRecuperado = null;
    if (topic.startsWith("questions")) {
      const q = (await axios.get(`${API}${resource}`, { headers })).data || {};
      itemId = q.item_id;
      texto = q.text || "";
      titulo = "Nueva pregunta en Mercado Libre";
    } else {
      // Leads de inmuebles ("persona interesada"). El detalle del contacto exige el
      // permiso de inmobiliaria (el mismo del 403 de métricas): si ML lo niega,
      // igual se avisa al agente, sin el detalle.
      titulo = "Persona interesada en Mercado Libre";
      try {
        const l = (await axios.get(`${API}${resource}`, { headers })).data || {};
        itemId = l.item_id || (l.item && l.item.id) || null;
        contacto = mlContactoDeLead(l);
        // El tipo dice de dónde salió: whatsapp, call, question, schedule, quotation.
        // Es lo que explica que unas consultas traigan teléfono y otras no.
        tipoContacto = l.contact_type || l.channel || null;
        if (!contacto.telefono) {
          /* Segundo intento: el listado de interesados agrupa por comprador y suele
             tener el teléfono aunque el detalle del lead no lo traiga. */
          const rec = await mlTelefonoDelComprador(contacto, itemId, headers);
          if (rec) {
            contacto.telefono = rec.telefono;
            telRecuperado = rec.via;
            logger.info(`[procesarEventoML] teléfono recuperado del listado (por ${rec.via}).`);
          } else {
            /* Queda registrado con qué campos vino, para distinguir "la persona no
               dejó teléfono" de "lo mandaron con otro nombre". */
            camposLead = Object.keys(l).slice(0, 40);
            logger.info(`[procesarEventoML] lead sin teléfono (tipo ${tipoContacto || "?"}). Campos: ${camposLead.join(", ")}`);
          }
        }
        const quien = [contacto.nombre, contacto.telefono, contacto.email].filter(Boolean).join(" · ");
        if (quien) texto = `Contacto: ${quien}`;
      } catch (e) { /* sin permiso todavía: se notifica sin detalle */ }
    }
    if (!itemId) { const m = resource.match(/MLU\d+/); if (m) itemId = m[0]; }
    if (!itemId) { await snap.ref.update({ estado: "sin_item" }); return; }

    const qs = await db.collection("properties").where("mlItemId", "==", itemId).limit(1).get();
    if (qs.empty) { await snap.ref.update({ estado: "sin_propiedad", itemId }); return; }
    const pDoc = qs.docs[0], p = pDoc.data();

    const aviso = {
      type: "ml_lead",
      propertyId: pDoc.id,
      propertyTitle: p.title || "Propiedad",
      userName: "Mercado Libre",
      userPhoto: null,
      text: `${titulo}${texto ? " — " + texto : ""}. Respondé desde la cuenta de Mercado Libre.`,
      // Campos sueltos: la campanita arma los botones con esto y no leyendo el texto.
      leadNombre: contacto.nombre || null,
      userPhone: contacto.telefono || null,
      leadEmail: contacto.email || null,
    };
    const push = { title: "📩 " + titulo, body: `${p.title || "Propiedad"}${texto ? " — " + texto.slice(0, 90) : ""}` };
    const destinos = [];
    if (p.ownerId) {
      try { const u = await db.doc(`users/${p.ownerId}`).get(); if (u.exists) destinos.push({ uid: u.id, fcmToken: u.data().fcmToken }); } catch (e) {}
    }
    // La consulta va al agente dueño Y a la Dirección (CEO y COO), que supervisan
    // que nadie quede sin responder. Antes acá solo se sumaba getAdminUser(), o sea
    // el CEO: por eso al COO no le llegaban las consultas de los demás agentes.
    // Propiedad de un agente asociado: la consulta es solo suya.
    if (!esPropiedadDeAsociado(p)) for (const u of await getDireccion()) {
      if (!destinos.some((d) => d.uid === u.uid)) destinos.push(u);
    }
    // Segunda red, independiente de la guardia de arriba: el id de la notificación
    // se deriva del RECURSO de ML y del destinatario. Aunque este bloque llegara a
    // correr dos veces, el segundo intento choca contra un documento existente y
    // no crea nada ni manda push.
    const claveRecurso = ("ml_" + resource).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 200);
    for (const d of destinos) {
      await crearNotificacion(d, aviso, push, `${claveRecurso}__${d.uid}`);
    }
    await snap.ref.update({
      estado: "procesado", itemId, propertyId: pDoc.id, agente: p.ownerId || null,
      contacto, camposLead: camposLead || null,
      tipoContacto, telRecuperado,
    });
    logger.info(`[procesarEventoML] ${topic} -> ${itemId} -> "${p.title || pDoc.id}" (${destinos.length} destinos)`);
  } catch (e) {
    const detail = e.response ? JSON.stringify(e.response.data) : e.message;
    logger.error("[procesarEventoML]", detail);
    try { await snap.ref.update({ estado: "error", error: String(detail).slice(0, 500) }); } catch (_e) {}
  }
});

// =====================================================================
// 1) INICIAR AUTORIZACIÓN  — abrí esta URL en el navegador una sola vez
// =====================================================================
/* CONEXIÓN CON "state". Antes esta URL era pública y el callback guardaba el
   código de CUALQUIER cuenta: cualquiera que la abriera y entrara con SU cuenta
   de Mercado Libre reemplazaba los tokens de la inmobiliaria (los avisos se
   empezaban a publicar en la cuenta de esa persona, o dejaban de publicarse).
   Ahora la URL de autorización la arma urlConexionML, que solo puede pedir el
   CEO con sesión iniciada (desde conectar-ml.html), con un "state" de un solo
   uso que vence en 15 minutos. El callback rechaza cualquier código sin ese state. */
const ML_OAUTH_STATE_DOC = db.collection("adminData").doc("mlOAuthState");

exports.urlConexionML = onCall(async (request) => {
  const quien = await exigirDireccion(request, "Solo el CEO conecta la cuenta de Mercado Libre.");
  if (!quien.esCEO) throw new HttpsError("permission-denied", "Solo el CEO conecta la cuenta de Mercado Libre.");
  if (!CLIENT_ID || !REDIRECT_URI) {
    throw new HttpsError("failed-precondition", "Faltan credenciales (ML_CLIENT_ID / ML_REDIRECT_URI) en el archivo .env");
  }
  const state = crypto.randomBytes(24).toString("hex");
  await ML_OAUTH_STATE_DOC.set({ state, expira: Date.now() + 15 * 60 * 1000, por: quien.uid, creado: new Date().toISOString() });
  const url = `${AUTH_DOMAIN}/authorization?response_type=code` +
    `&client_id=${encodeURIComponent(CLIENT_ID)}` +
    `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
    `&state=${encodeURIComponent(state)}`;
  return { url };
});

exports.iniciarAuthML = onRequest(async (req, res) => {
  // Ya no redirige directo a Mercado Libre: la conexión se inicia con sesión del CEO.
  const destino = `${String(process.env.SITIO_WEB || "https://malaveinmobiliaria.com").replace(/\/+$/, "")}/conectar-ml.html`;
  res.redirect(302, destino);
});

/** Valida y CONSUME el state (un solo uso). */
async function mlConsumirState(recibido) {
  recibido = String(recibido || "");
  if (!recibido) return false;
  return db.runTransaction(async (tx) => {
    const d = await tx.get(ML_OAUTH_STATE_DOC);
    if (!d.exists) return false;
    const { state, expira } = d.data() || {};
    const a = Buffer.from(String(state || "")), b = Buffer.from(recibido);
    const igual = a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
    if (!igual || !(Number(expira) > Date.now())) return false;
    tx.delete(ML_OAUTH_STATE_DOC);
    return true;
  });
}

// =====================================================================
// 2) CALLBACK  — Mercado Libre vuelve acá con ?code=...; guardamos tokens
// =====================================================================
exports.callbackML = onRequest(async (req, res) => {
  const code = req.query.code;
  if (!code) {
    res.status(400).send("No llegó el código de autorización.");
    return;
  }
  let stateOk = false;
  try { stateOk = await mlConsumirState(req.query.state); } catch (e) { logger.warn("[callbackML] state:", e.message); }
  if (!stateOk) {
    logger.warn("[callbackML] código rechazado: state ausente, vencido o distinto.");
    res.status(403).send("<h2>Conexión rechazada</h2><p>El enlace venció o no se inició desde el CRM. Volvé a entrar a conectar-ml.html con la cuenta del CEO.</p>");
    return;
  }
  try {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      code: String(code),
      redirect_uri: REDIRECT_URI,
    });
    const r = await axios.post(`${API}/oauth/token`, body.toString(), {
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    });
    const d = r.data;
    await TOKENS_DOC.set({
      access_token: d.access_token,
      refresh_token: d.refresh_token,
      user_id: d.user_id,
      expires_at: Date.now() + (d.expires_in - 120) * 1000, // margen de 2 min
      updated_at: new Date().toISOString(),
    });
    logger.info("Tokens de Mercado Libre guardados. user_id:", d.user_id);
    res.send("<h2>✅ Cuenta de Mercado Libre conectada correctamente.</h2><p>Ya podés cerrar esta pestaña.</p>");
  } catch (e) {
    logger.error("Error obteniendo token:", e.response?.data || e.message);
    res.status(500).send("Error al conectar con Mercado Libre. El detalle quedó en los logs de Functions.");
  }
});

// =====================================================================
// Helper: devuelve un access_token válido (renueva si está por vencer).
//
// IMPORTANTE: el refresh_token de Mercado Libre es de UN SOLO USO. Si dos
// funciones renuevan a la vez (dos agentes publicando al mismo tiempo, o un
// trigger duplicado), ML invalida el token de una de las dos y a partir de
// ahí TODAS las publicaciones fallan con "invalid_grant" hasta reconectar la
// cuenta a mano. Por eso el refresco se serializa con un candado atómico en
// el propio documento de tokens: renueva UNO solo y los demás esperan y usan
// el token nuevo. Este era el motivo más probable de que las propiedades de
// algunos agentes "no se publicaran".
// =====================================================================
async function getValidToken() {
  const snap = await TOKENS_DOC.get();
  if (!snap.exists) throw new Error("No hay cuenta de Mercado Libre conectada. Abrí la función iniciarAuthML primero.");
  let t = snap.data();
  if (Date.now() < t.expires_at) return t.access_token; // todavía válido

  const LOCK_MS = 30000; // un candado más viejo que esto se considera colgado
  let renuevoYo = false;
  await db.runTransaction(async (tx) => {
    const s = await tx.get(TOKENS_DOC);
    const d = s.data() || {};
    if (Date.now() < (d.expires_at || 0)) { t = d; return; }                       // otro ya renovó
    if (d.refreshing_at && Date.now() - d.refreshing_at < LOCK_MS) { t = d; return; } // otro está renovando
    tx.update(TOKENS_DOC, { refreshing_at: Date.now() });
    t = d;
    renuevoYo = true;
  });

  if (!renuevoYo) {
    // Otro proceso está renovando: esperar a que termine y usar su token.
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const d = (await TOKENS_DOC.get()).data() || {};
      if (Date.now() < (d.expires_at || 0)) return d.access_token;
    }
    throw new Error("El token de Mercado Libre se está renovando; reintentá en unos segundos.");
  }

  try {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: t.refresh_token,
    });
    const r = await axios.post(`${API}/oauth/token`, body.toString(), {
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    });
    const d = r.data;
    // set() SIN merge: pisa todo el documento y de paso limpia el candado refreshing_at.
    await TOKENS_DOC.set({
      access_token: d.access_token,
      refresh_token: d.refresh_token || t.refresh_token,
      user_id: d.user_id || t.user_id,
      expires_at: Date.now() + (d.expires_in - 120) * 1000,
      updated_at: new Date().toISOString(),
    });
    logger.info("Token de Mercado Libre renovado.");
    return d.access_token;
  } catch (e) {
    const detail = e.response?.data || e.message;
    // Liberar el candado para que el próximo intento pueda reintentar.
    try {
      await TOKENS_DOC.update({
        refreshing_at: admin.firestore.FieldValue.delete(),
        last_refresh_error: resumirErrorML(detail),
        last_refresh_error_at: new Date().toISOString(),
      });
    } catch (e2) { /* nada */ }
    logger.error("Error renovando token de ML:", JSON.stringify(detail));
    if (detail && (detail.error === "invalid_grant" || /invalid_grant/.test(JSON.stringify(detail)))) {
      throw new Error("La conexión con Mercado Libre se invalidó (invalid_grant). Volvé a conectar la cuenta desde conectar-ml.html (sesión del CEO).");
    }
    throw new Error("No se pudo renovar el token de Mercado Libre: " + resumirErrorML(detail));
  }
}

// =====================================================================
// DIAGNÓSTICO — abrí esta URL en el navegador para ver, en texto claro,
// por qué Mercado Libre no te deja publicar.
// =====================================================================
exports.diagnosticoML = onRequest(async (req, res) => {
  try {
    const token = await getValidToken();
    const headers = { Authorization: `Bearer ${token}` };

    const me = (await axios.get(`${API}/users/me`, { headers })).data;
    const userId = me.id;

    let addresses = [];
    try {
      addresses = (await axios.get(`${API}/users/${userId}/addresses`, { headers })).data || [];
    } catch (e) {
      addresses = [{ error: JSON.stringify(e.response?.data || e.message) }];
    }

    const list = me.status?.list || {};
    const puede = list.allow === true;
    const motivos = list.codes || [];

    const traducir = (c) => {
      const map = {
        address_pending: "Falta completar la dirección de tu cuenta (calle, número, ciudad y departamento).",
        phone_pending: "Falta verificar tu número de teléfono.",
        phone_number_pending: "Falta verificar tu número de teléfono.",
        identification_pending: "Falta validar tu identidad (documento de identidad).",
        identification_no_score: "Tu identidad necesita validación adicional.",
        identification_min_length_not_satisfied: "El número de documento cargado está incompleto.",
        rejected_by_regulations: "Tu cuenta necesita completar la validación de datos (KYC) de Mercado Libre.",
        billing_pending: "Faltan completar datos de facturación.",
        user_not_allowed_to_list_in_category:
          "Tu cuenta no está habilitada para publicar en esta categoría (puede requerir activación de Mercado Libre).",
      };
      return map[c] || c;
    };

    const motivosHtml = motivos.length
      ? motivos.map((c) => `<li><b>${c}</b><br><span style="color:#555">${traducir(c)}</span></li>`).join("")
      : '<li class="ok">Mercado Libre no reporta ningún impedimento explícito.</li>';

    const dirHtml =
      Array.isArray(addresses) && addresses.length
        ? addresses
            .map((a) => {
              if (a.error) return `<li class="no">Error al leer direcciones: ${a.error}</li>`;
              return `<li>
                Calle: <b>${a.address_line || a.street_name || "(vacío)"}</b><br>
                Ciudad: <b>${a.city?.name || "(vacío)"}</b><br>
                Estado/Depto: <b>${a.state?.name || "(vacío)"}</b><br>
                Código postal: <b>${a.zip_code || "(vacío)"}</b>
              </li>`;
            })
            .join("")
        : '<li class="no">Tu cuenta NO tiene ninguna dirección guardada.</li>';

    res.set("Content-Type", "text/html; charset=utf-8");
    res.send(`<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
      <style>body{font-family:system-ui,Arial,sans-serif;max-width:720px;margin:24px auto;padding:0 16px;line-height:1.5;color:#222}
      h1{font-size:20px}h2{font-size:16px;margin-top:24px}li{margin:8px 0}
      .ok{color:#0a7a0a;font-weight:bold}.no{color:#b00020;font-weight:bold}
      .box{background:#f6f6f6;border-radius:8px;padding:12px 16px}
      pre{white-space:pre-wrap;font-size:12px}</style></head><body>
      <h1>Diagnóstico de tu cuenta de Mercado Libre</h1>
      <div class="box">
        <p>Cuenta: <b>${me.nickname || ""}</b> (ID ${userId})</p>
        <p>¿Puede publicar avisos?: <span class="${puede ? "ok" : "no"}">${puede ? "SÍ ✅" : "NO ❌"}</span></p>
      </div>
      <h2>Motivos por los que Mercado Libre bloquea la publicación</h2>
      <ul>${motivosHtml}</ul>
      <h2>Direcciones guardadas en tu cuenta</h2>
      <ul>${dirHtml}</ul>
      <h2>Estado general (técnico)</h2>
      <div class="box"><pre>${JSON.stringify(me.status || {}, null, 2)}</pre></div>
      </body></html>`);
  } catch (e) {
    res.status(500).send("Error en el diagnóstico: " + JSON.stringify(e.response?.data || e.message));
  }
});

// Diagnóstico: devuelve la ficha (atributos) de la categoría de un tipo de inmueble,
// para alinear el formulario sin depender de publicaciones. Abrí en el navegador:
//   /fichaCategoriaML?tipo=apartamento           (op opcional: venta|alquiler)
//   /fichaCategoriaML?tipo=local&op=alquiler
//   /fichaCategoriaML?cat=MLU1472                (categoría directa por ID)
exports.fichaCategoriaML = onRequest(async (req, res) => {
  res.set("Content-Type", "text/plain; charset=utf-8");
  try {
    const token = await getValidToken();
    const headers = { Authorization: `Bearer ${token}` };
    let catId = req.query.cat;
    const tipo = req.query.tipo;
    const op = req.query.op === "alquiler" ? "rent" : "sale";
    // ?tipo=nuevos → baja un archivo con la ficha (venta y alquiler) de los tipos
    // agregados después, para armar su lista exacta en el formulario. ?tipo=todos
    // hace lo mismo con los doce. Son datos públicos de Mercado Libre.
    if (tipo === "nuevos" || tipo === "todos") {
      const tipos = tipo === "todos" ? Object.keys(NOMBRE_TIPO_INMUEBLE) : Object.keys(ML_CATEGORIA_POR_NOMBRE);
      const out = {};
      for (const t of tipos) {
        out[t] = {};
        for (const o of ["sale", "rent"]) {
          try {
            const id = await getRealEstateCategory({ realEstateType: t, type: o }, token);
            if (!id) { out[t][o] = { error: "Mercado Libre no devolvió esta categoría" }; continue; }
            const c = (await axios.get(`${API}/categories/${id}`, { headers })).data || {};
            const at = (await axios.get(`${API}/categories/${id}/attributes`, { headers })).data || [];
            out[t][o] = {
              categoria_hoja: id, nombre_hoja: c.name || "", ruta: (c.path_from_root || []).map((x) => x.name).join(" > "),
              atributos: (Array.isArray(at) ? at : []).map((a) => ({
                id: a.id, name: a.name, value_type: a.value_type, tags: a.tags || {},
                values: (a.values || []).map((v) => v.name), unidades: (a.allowed_units || []).map((u) => u.name),
                grupo: a.attribute_group_name || "", ayuda: a.hint || a.tooltip || "",
              })),
            };
          } catch (e) { out[t][o] = { error: e.response ? JSON.stringify(e.response.data) : e.message }; }
        }
      }
      res.set("Content-Type", "application/json; charset=utf-8");
      res.set("Content-Disposition", `attachment; filename="ml-ficha-tipos-${tipo}.json"`);
      res.status(200).send(JSON.stringify(out, null, 2));
      return;
    }
    if (!catId && tipo) {
      catId = await getRealEstateCategory({ realEstateType: tipo, type: op }, token);
    }
    if (!catId) {
      res.status(400).send("Pasá ?tipo=apartamento (o ?cat=MLU1472).\nTipos: casa, apartamento, terreno, local, oficina, galpon, campo, chacra, cochera, habitacion, llave, otro.\nOpcional ?op=venta (o alquiler).");
      return;
    }
    const cat = (await axios.get(`${API}/categories/${catId}`, { headers })).data || {};
    const attrs = (await axios.get(`${API}/categories/${catId}/attributes`, { headers })).data || [];
    const linea = attrs.map((a) => {
      const r = (a.tags && (a.tags.required ? "*" : (a.tags.conditional_required ? "?" : ""))) || "";
      const vals = (a.value_type === "list" && Array.isArray(a.values) && a.values.length) ? `{${a.values.map((v) => v.name).join("/")}}` : "";
      return `${a.id}=${a.name}[${a.value_type}]${r}${vals}`;
    }).join(" | ");
    res.status(200).send(`[CAT ${catId}] ${cat.name || ""} (${attrs.length})\n\n${linea}`);
  } catch (e) {
    res.status(500).send("Error: " + (e.response ? JSON.stringify(e.response.data) : e.message));
  }
});

// =====================================================================
// Helper: arma el aviso de Mercado Libre a partir de la propiedad
// =====================================================================
// Tipos del CRM que se ubican por el nombre de la categoría de Mercado Libre
// (texto sin acentos y en minúsculas que tiene que aparecer en el nombre).
const ML_CATEGORIA_POR_NOMBRE = { chacra: "chacra", cochera: "cochera", habitacion: "habitaci", llave: "llave", otro: "otros inmuebles" };
// Cómo se llama cada tipo del CRM (para mensajes y para el atributo PROPERTY_TYPE).
const NOMBRE_TIPO_INMUEBLE = {
  casa: "Casa", apartamento: "Apartamento", terreno: "Terreno", local: "Local comercial", oficina: "Oficina", galpon: "Galpón", campo: "Campo",
  chacra: "Chacra", cochera: "Cochera", habitacion: "Habitación", llave: "Llave de negocio", otro: "Otro",
};
// Tipos que InfoCasas y Casas y Más no tienen como categoría: ahí no se publican.
// (La misma tabla está en el formulario y en la ventana Portales de la app.)
const PORTAL_SIN_CATEGORIA = { habitacion: "Habitación", otro: "Otros inmuebles" };

// Busca la categoría correcta dentro de Inmuebles (MLU1459), navegando el árbol
// hasta una categoría hoja, según el tipo de propiedad y la operación.
async function getRealEstateCategory(p, token) {
  // El tipo de inmueble real (casa, apartamento, terreno...). Para propiedades viejas
  // sin este dato, lo aproximamos desde el padrón (PH suele ser apartamento).
  const ret = p.realEstateType || (p.propertyType === "ph" ? "apartamento" : "casa");
  // Mapa fijo de categorías de Inmuebles (MLU1459), verificado contra el árbol de ML.
  // Lo usamos como punto de partida (determinístico, sin depender del nombre/predictor);
  // después igual bajamos hasta la hoja. Los tipos desconocidos caen a la navegación.
  const CAT_MLU = {
    casa: "MLU1466",        // Casas
    apartamento: "MLU1472", // Apartamentos
    terreno: "MLU1493",     // Terrenos y Lotes
    local: "MLU1478",       // Locales
    oficina: "MLU50633",    // Oficinas
    galpon: "MLU455466",    // Depósitos y Galpones
    campo: "MLU1496",       // Campos
    chacra: "MLU50547",     // Chacras
    cochera: "MLU50636",    // Cocheras
    habitacion: "MLU211280" // Habitaciones
  };
  const typeMap = { casa: "casas", apartamento: "apartamento", terreno: "terreno", local: "local", oficina: "oficina", galpon: "galp", campo: "campo" };
  const want = typeMap[ret] || "casas";
  // Tipos agregados después (chacra, cochera, habitación, llave de negocio, otros
  // inmuebles): se ubican por el NOMBRE de la categoría dentro de Inmuebles, que
  // es lo que ve el agente en Mercado Libre. Los ids fijos de arriba quedan de
  // respaldo por si esa consulta falla. Si no aparece ni por nombre ni por id se
  // devuelve null y buildItem corta con un error claro: estos tipos NO caen a
  // "Casas" ni a la categoría genérica, porque el aviso saldría donde no va.
  const POR_NOMBRE = ML_CATEGORIA_POR_NOMBRE;
  const opWord = p.type === "rent" ? "alquiler" : "venta";
  // Evitamos categorías de emprendimientos/proyectos: exigen atributos de desarrollo
  // (DEVELOPMENT_NAME, UNIT_NAME, MODEL_NAME) que no aplican a una propiedad individual.
  const avoid = ["emprendimiento", "proyecto", "pozo", "desarrollo", "loteo"];
  const isAvoided = (name) => avoid.some((w) => (name || "").toLowerCase().includes(w));
  const headers = { Authorization: `Bearer ${token}` };
  try {
    // Punto de partida: el mapa fijo si el tipo es conocido; si no, navegar desde MLU1459.
    let catId, catName;
    if (POR_NOMBRE[ret]) {
      let hijos = [];
      try { hijos = (await axios.get(`${API}/categories/MLU1459`, { headers })).data.children_categories || []; }
      catch (e) { logger.warn("No se pudo leer el árbol de Inmuebles:", e.response?.data || e.message); }
      const cat = hijos.find((c) => norm(c.name).includes(POR_NOMBRE[ret]));
      if (cat) { catId = cat.id; catName = cat.name; }
      else if (CAT_MLU[ret]) { catId = CAT_MLU[ret]; catName = ret; }
      else {
        logger.warn(`Mercado Libre no devolvió una categoría que contenga "${POR_NOMBRE[ret]}" (tipo ${ret}).`);
        return null;
      }
    } else if (CAT_MLU[ret]) {
      catId = CAT_MLU[ret];
      catName = ret;
    } else {
      const root = await axios.get(`${API}/categories/MLU1459`, { headers });
      const children = (root.data.children_categories || []).filter((c) => !isAvoided(c.name));
      const cat =
        children.find((c) => c.name.toLowerCase().includes(want)) ||
        children.find((c) => c.name.toLowerCase().includes("casas")) ||
        children[0];
      if (!cat) return null;
      catId = cat.id;
      catName = cat.name;
    }
    // IMPORTANTE: ML exige publicar en una categoría HOJA. Bajamos hasta una sin
    // subcategorías, eligiendo la de la operación (venta/alquiler) y esquivando
    // emprendimientos. Para Apartamentos/Casas (ya son hoja) el bucle no hace nada;
    // para Locales/Oficinas/Terrenos baja al nivel correcto (p. ej. MLU1478 no es hoja).
    for (let i = 0; i < 6; i++) {
      const cr = await axios.get(`${API}/categories/${catId}`, { headers });
      const sub = (cr.data.children_categories || []).filter((c) => !isAvoided(c.name));
      if (sub.length === 0) break;
      const next = sub.find((c) => c.name.toLowerCase().includes(opWord)) || sub[0];
      catId = next.id;
      catName = next.name;
    }
    logger.info(`Categoría ML elegida: ${catId} (${catName}) para ${ret}/${opWord}`);
    return catId;
  } catch (e) {
    logger.warn("Error obteniendo categoría de inmuebles:", e.response?.data || e.message);
    return null;
  }
}

// Condición que acepta la categoría (los inmuebles suelen exigir "new").
async function pickCondition(categoryId, token) {
  try {
    const r = await axios.get(`${API}/categories/${categoryId}`, { headers: { Authorization: `Bearer ${token}` } });
    const conds = (r.data.settings && r.data.settings.item_conditions) || [];
    if (conds.includes("new")) return "new";
    if (conds.length) return conds[0];
  } catch (e) { /* usar el valor por defecto */ }
  return "new";
}

// =====================================================================
// Tipo de publicación — "free" tiene CUPO limitado y no existe en todas las
// categorías ("Listing type free is not available for category MLU1467").
// Se consulta a ML qué tipos tiene disponibles ESTA cuenta en ESTA categoría
// y se elige el primero según el orden de preferencia (configurable en .env
// con ML_LISTING_TYPE, ej: "free,bronze,silver"). Ojo: los tipos pagos pueden
// tener costo por aviso; el tipo usado queda guardado en mlListingType.
// =====================================================================
// =====================================================================
// Tipo de publicación.
// REGLA DE LA CASA: la publicación AUTOMÁTICA usa SOLO los tipos permitidos
// en ML_LISTING_TYPE del .env (por defecto "silver": la cuenta inmobiliaria
// no tiene avisos gratis, así que se publica directo en Plata). El agente
// puede cambiar el tipo a mano desde el selector del botón de Mercado Libre.
// =====================================================================
// Tipos que ofrece ESTA cuenta inmobiliaria: Plata (silver), Oro (gold) y Oro
// Premium (gold_premium). NO tiene avisos gratis ni Bronce, así que esos quedan
// fuera: la publicación automática usa "silver" (Plata) por defecto. Igual se
// consulta a ML qué hay disponible en cada categoría; esta lista es el universo
// permitido y el orden de preferencia. Configurable con ML_LISTING_TYPE del .env.
const TIPOS_AVISO_VALIDOS = ["silver", "gold", "gold_premium"];
const LISTING_TYPE_PREF = (process.env.ML_LISTING_TYPE || "silver")
  .split(",").map((s) => s.trim()).filter((s) => TIPOS_AVISO_VALIDOS.includes(s));
const _ltCache = new Map();   // categoryId -> { at, ids } disponibles de la cuenta (cache 10 min)
const _ltVetados = new Map(); // categoryId -> Map(tipo -> timestamp) de tipos rechazados por ML

// Marca un tipo como rechazado por ML para esa categoría durante 6 horas
// (p. ej. "free" en MLU1467) para no volver a tropezar con él en cada publicación.
function vetarListingType(categoryId, tipo) {
  if (!_ltVetados.has(categoryId)) _ltVetados.set(categoryId, new Map());
  _ltVetados.get(categoryId).set(tipo, Date.now());
}
function estaVetado(categoryId, tipo) {
  const ts = _ltVetados.get(categoryId) && _ltVetados.get(categoryId).get(tipo);
  return !!(ts && Date.now() - ts < 6 * 60 * 60 * 1000);
}

// Tipos que la CUENTA tiene disponibles en esta categoría según ML, excluyendo
// cupo agotado (remaining_listings = 0), ordenados de barato a caro. Esta lista
// también alimenta el selector manual del modal de Mercado Libre.
async function listingTypesCuenta(categoryId, token) {
  const c = _ltCache.get(categoryId);
  if (c && Date.now() - c.at < 10 * 60 * 1000) return c.ids;
  let ids = [];
  try {
    const t = (await TOKENS_DOC.get()).data() || {};
    if (t.user_id) {
      const r = await axios.get(`${API}/users/${t.user_id}/available_listing_types?category_id=${categoryId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const lista = (r.data && r.data.available) || (Array.isArray(r.data) ? r.data : []);
      ids = lista
        .filter((x) => x && x.id && x.remaining_listings !== 0) // 0 = cupo agotado; null = sin límite informado
        .map((x) => x.id);
      ids = [...TIPOS_AVISO_VALIDOS.filter((t2) => ids.includes(t2)), ...ids.filter((t2) => !TIPOS_AVISO_VALIDOS.includes(t2))];
      logger.info(`Listing types de la cuenta en ${categoryId}: ${ids.join(", ") || "ninguno informado"}`);
    }
  } catch (e) {
    logger.warn(`No se pudieron consultar los listing types de ${categoryId}:`, e.response?.data || e.message);
  }
  _ltCache.set(categoryId, { at: Date.now(), ids });
  return ids;
}

// Candidatos para la publicación AUTOMÁTICA: únicamente los permitidos en
// ML_LISTING_TYPE (primero los confirmados por la cuenta), sin los vetados.
// Un tipo pago jamás entra acá salvo que lo agregues vos al .env.
async function listingTypesDisponibles(categoryId, token) {
  const cuenta = await listingTypesCuenta(categoryId, token);
  const orden = [
    ...LISTING_TYPE_PREF.filter((t) => cuenta.includes(t)),
    ...LISTING_TYPE_PREF.filter((t) => !cuenta.includes(t)),
  ];
  const sinVetados = orden.filter((t) => !estaVetado(categoryId, t));
  return [...new Set(sinVetados.length ? sinVetados : orden)];
}

async function pickListingType(categoryId, token) {
  return (await listingTypesDisponibles(categoryId, token))[0] || "silver";
}

/* Moneda de los gastos comunes. Desde el 26/09/2026 el formulario la pide aparte
   (commonExpensesCurrency): en Uruguay casi siempre son en pesos aunque la
   propiedad se venda en dólares, y antes Mercado Libre los publicaba en la moneda
   del precio (una venta en US$ con $U 6.500 de gastos salía con US$ 6.500).
   Las propiedades que todavía no tienen el dato siguen como antes. */
function monedaGastos(p) {
  const m = String((p && (p.commonExpensesCurrency || p.currency)) || "").toUpperCase();
  return m === "UYU" ? "UYU" : "USD";
}

// Valor razonable para un atributo obligatorio que no mapeamos explícitamente.
function defaultAttrValue(a, p) {
  const id = a.id;
  const numMap = {
    BEDROOMS: p.bedrooms, ROOMS: p.bedrooms,
    FULL_BATHROOMS: p.bathrooms, BATHROOMS: p.bathrooms,
    PARKING_LOTS: p.garage === "yes" ? 1 : 0,
    TOTAL_AREA: p.totalArea, COVERED_AREA: p.builtArea, MAINTENANCE_FEE: p.commonExpenses,
  };
  if (id in numMap && numMap[id] != null && numMap[id] !== "") {
    if (a.value_type === "number_unit") {
      let unit = (a.allowed_units && a.allowed_units[0] && a.allowed_units[0].id) || a.default_unit || "";
      // MAINTENANCE_FEE: unidad = moneda de los gastos (USD/UYU), no la primera unidad.
      if (id === "MAINTENANCE_FEE" && a.allowed_units && a.allowed_units.length) {
        const wanted = monedaGastos(p);
        const match = a.allowed_units.find((u) => u.id === wanted || norm(u.name) === norm(wanted));
        if (match) unit = match.id;
      }
      const num = Number(numMap[id]);
      // value_name "80 m²" en vez de value_struct: cuando la unidad viene vacía,
      // ML descarta el atributo ("value_id and value_name are null...").
      return { id, value_name: unit ? `${num} ${unit}` : String(num) };
    }
    return { id, value_name: String(numMap[id]) };
  }
  // Atributo de lista: preferir un valor NEUTRO (Otro / No informado / A definir)
  // antes que inventar el primero de la lista (p. ej. LAND_ACCESS no debería
  // afirmar "Asfalto" si el agente no lo cargó).
  if (Array.isArray(a.values) && a.values.length) {
    const neutro = a.values.find((v) => /^(otro|otra|no informado|a definir|sin definir|ninguno|ninguna)$/.test(norm(v.name)));
    return { id, value_id: (neutro || a.values[0]).id };
  }
  const vt = a.value_type;
  if (vt === "number" || vt === "number_unit") return { id, value_name: "0" };
  if (vt === "boolean") return null;
  // Texto libre (p. ej. nombres de emprendimiento/unidad cuando la categoría los pide).
  return { id, value_name: (p.title || "Consultar").slice(0, 40) };
}

// Completa los atributos OBLIGATORIOS de la categoría que falten, leyéndolos en vivo
// desde ML. Así la publicación no falla aunque la categoría pida atributos nuevos.
// (catAttrs es opcional: si buildItem ya los leyó, se reutilizan sin otra llamada.)
async function fillRequiredAttributes(categoryId, p, baseAttributes, token, catAttrs) {
  const out = baseAttributes.slice();
  const have = new Set(out.map((a) => a.id));
  try {
    const data = catAttrs || (await axios.get(`${API}/categories/${categoryId}/attributes`, { headers: { Authorization: `Bearer ${token}` } })).data;
    for (const a of data || []) {
      const tags = a.tags || {};
      if (tags.read_only || tags.fixed || tags.hidden) continue; // la categoría lo fija: no se envía
      if (!(tags.required || tags.catalog_required)) continue;
      if (have.has(a.id)) continue;
      const v = defaultAttrValue(a, p);
      if (v) { out.push(v); have.add(a.id); }
    }
  } catch (e) {
    logger.warn(`No se pudieron leer atributos de la categoría ${categoryId}:`, e.response?.data || e.message);
  }
  return out;
}

// Saca el ID de un video de YouTube desde cualquier formato de link.
// Video institucional de la agencia: se usa en ML cuando la propiedad no tiene
// uno propio (igual que en la ficha web). Mantener igual al VIDEO_DEFAULT del front.
const VIDEO_DEFAULT_ML = "https://youtube.com/shorts/KcGr0S0Yx9A";
function videoIdParaML(p) {
  return extractYouTubeId(p && p.videoUrl) || extractYouTubeId(VIDEO_DEFAULT_ML);
}
function extractYouTubeId(url) {
  if (!url) return null;
  const m = String(url).match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|embed\/|shorts\/|v\/))([A-Za-z0-9_-]{11})/);
  return m ? m[1] : null;
}

// La descripción se carga en un paso aparte: Mercado Libre NO la toma del POST del item.
// PUT actualiza una descripción existente (necesario para las EDICIONES); si el aviso
// todavía no tiene descripción, el PUT falla y se crea con POST.
async function setItemDescription(itemId, text, token) {
  if (!text) return;
  const headers = { Authorization: `Bearer ${token}`, "content-type": "application/json" };
  try {
    await axios.put(`${API}/items/${itemId}/description`, { plain_text: text }, { headers });
    return;
  } catch (e) { /* todavía no tiene descripción: crearla */ }
  try {
    await axios.post(`${API}/items/${itemId}/description`, { plain_text: text }, { headers });
  } catch (e) {
    logger.warn(`No se pudo cargar la descripción de ${itemId}:`, e.response?.data || e.message);
  }
}

// Normaliza texto para comparar: separa camelCase, saca acentos y pasa a minúsculas.
function norm(s) {
  return String(s || "").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
}

// Cada comodidad del formulario apuntando a su atributo booleano en Mercado Libre.
// Mapea la ficha técnica de la propiedad (p.ficha, con los IDs de atributos de ML)
// a los atributos del item, validando contra los atributos REALES de la categoría y
// usando el tipo de cada atributo para darle el formato correcto. Defensivo: si un
// atributo no existe en la categoría o el valor no matchea, simplemente no se manda.
// (catAttrs es opcional: si buildItem ya los leyó, se reutilizan sin otra llamada.)
async function addFeatureAttributes(categoryId, p, baseAttributes, token, catAttrs) {
  const out = baseAttributes.slice();
  const have = new Set(out.map((a) => a.id));
  const ficha = Object.assign({}, p.ficha || {});
  // HOUSE_NUMBER ("Número de la casa") se toma SOLO de Ubicación → Número: es el
  // mismo dato y no se le pide dos veces al agente. Ubicación manda incluso si un
  // resto viejo quedó en la ficha. Solo viaja si la categoría lo acepta (el filtro
  // byId de abajo se encarga de eso).
  const _nroPuerta = String((p.ubicacion && p.ubicacion.numero) || "").trim();
  if (_nroPuerta) ficha.HOUSE_NUMBER = _nroPuerta;
  if (!Object.keys(ficha).length) return out;
  let attrsData = catAttrs;
  if (!attrsData) {
    try {
      const r = await axios.get(`${API}/categories/${categoryId}/attributes`, { headers: { Authorization: `Bearer ${token}` } });
      attrsData = r.data || [];
    } catch (e) {
      logger.warn(`No se pudo leer atributos de ${categoryId}:`, e.response?.data || e.message);
      return out;
    }
  }
  const byId = {};
  attrsData.forEach((a) => { byId[a.id] = a; });

  // === DIAGNÓSTICO TEMPORAL (sacar después de revisar) ===========================
  // Imprime en los logs de Functions: (1) TODOS los atributos booleanos/lista que ML
  // acepta para esta categoría (id=nombre) y (2) los IDs de la ficha que ML NO reconoce
  // (esos son los que "no se marcan"). Con esto alineamos el formulario sin adivinar.
  try {
    const _all = attrsData.map((a) => {
      const req = (a.tags && (a.tags.required ? "*" : (a.tags.conditional_required ? "?" : ""))) || "";
      const vals = (a.value_type === "list" && Array.isArray(a.values) && a.values.length) ? `{${a.values.map((v) => v.name).join("/")}}` : "";
      return `${a.id}=${a.name}[${a.value_type}]${req}${vals}`;
    });
    logger.info(`[ATRIBUTOS ${categoryId}] (${_all.length}) ${_all.join(" | ")}`);
    const _drop = Object.keys(ficha).filter((id) => !byId[id] && !id.startsWith("IC_"));
    logger.info(`[FICHA-DESCARTADOS ${categoryId}] ${_drop.join(", ") || "(ninguno)"}`);
    // Diagnóstico por campo: qué tipo espera ML y qué valor tiene en la ficha.
    // Ayuda a ver por qué un 0 no se toma (ej: el campo es 'list', no 'number').
    const _detalle = Object.keys(ficha).filter((id) => byId[id]).map((id) => `${id}[${byId[id].value_type}]=${JSON.stringify(ficha[id])}`);
    logger.info(`[FICHA-VALORES ${categoryId}] ${_detalle.join(" | ")}`);
  } catch (_e) {}
  // ===============================================================================

  // Los ids IC_* son extras de InfoCasas cargados desde el form: no existen en ML,
  // los consume únicamente el feed (feedInfocasas). Se saltean acá a propósito.

  for (const [id, val] of Object.entries(ficha)) {
    const attr = byId[id];
    // Saltear solo si el atributo no existe, ya está, o el valor es vacío/nulo.
    // OJO: el número 0 es un valor VÁLIDO (0 cocheras, torre 0, etc.) — antes se
    // colaba en filtros tipo "!val" y no se enviaba. Acá se compara explícito
    // contra "" y null/undefined, nunca contra 0.
    if (!attr || have.has(id)) continue;
    // Si la categoría fija el atributo (lo calcula ella, o lo tiene oculto), no se
    // manda: en el mejor caso lo ignora y en el peor rechaza la publicación. Los
    // otros dos lugares del archivo que arman atributos ya hacían este chequeo;
    // este se lo había salteado.
    const _tg = attr.tags || {};
    if (_tg.read_only || _tg.fixed || _tg.hidden) continue;
    if (val === "" || val === null || val === undefined) continue;
    const vt = attr.value_type;
    if (vt === "boolean") {
      const siVal = val === true || val === "true" || val === 1;
      const noVal = val === false || val === "false" || val === 0;
      if (siVal || noVal) {
        const vlist = attr.values || [];
        if (siVal) {
          const si = vlist.find((x) => /^s[ií]$/.test(norm(x.name)));
          out.push({ id, value_id: si ? si.id : "242085" });
        } else {
          const no = vlist.find((x) => /^no$/.test(norm(x.name)));
          out.push({ id, value_id: no ? no.id : "242084" });
        }
        have.add(id);
      }
    } else if (vt === "list") {
      const t = norm(val);
      const vals = attr.values || [];
      const v = vals.find((x) => norm(x.name) === t) || vals.find((x) => norm(x.name).includes(t) || t.includes(norm(x.name)));
      if (v) { out.push({ id, value_id: v.id }); have.add(id); }
    } else if (vt === "number_unit") {
      let unit = (attr.allowed_units && attr.allowed_units[0] && attr.allowed_units[0].id) || attr.default_unit || "";
      // Gastos comunes y precio por área: la unidad es una MONEDA, no la primera
      // unidad de la lista. Los gastos van en su propia moneda; el precio por
      // área, en la de la propiedad.
      if ((id === "MAINTENANCE_FEE" || id === "PRICE_PER_AREA_UNIT") && attr.allowed_units && attr.allowed_units.length) {
        const wanted = id === "MAINTENANCE_FEE" ? monedaGastos(p) : ((p && p.currency === "UYU") ? "UYU" : "USD");
        const match = attr.allowed_units.find((u) => u.id === wanted || norm(u.name) === norm(wanted));
        if (match) unit = match.id;
      }
      const num = Number(val);
      // value_name "5 m²" en vez de value_struct: con la unidad vacía ML descartaba el
      // atributo (el caso BALCONY_AREA: "value_id and value_name are null... not sent").
      if (!isNaN(num)) { out.push({ id, value_name: unit ? `${num} ${unit}` : String(num) }); have.add(id); }
    } else if (vt === "number") {
      // Numérico puro: incluye el 0 (torre 0, apto 0, etc.). Number("") es 0, pero
      // el "" ya se filtró arriba, así que acá solo llegan valores reales.
      const num = Number(val);
      if (!isNaN(num)) { out.push({ id, value_name: String(num) }); have.add(id); }
    } else {
      out.push({ id, value_name: String(val) }); // string u otros
      have.add(id);
    }
  }
  return out;
}

// Normaliza un teléfono uruguayo a dígitos nacionales (sin +598 ni 0 inicial).
function parsePhone(raw) {
  return String(raw || "").replace(/\D/g, "").replace(/^598/, "").replace(/^0/, "");
}

// Arma el contacto del aviso. El NOMBRE de contacto es SIEMPRE la inmobiliaria
// (para que en Mercado Libre nunca aparezca el nombre del agente); el TELÉFONO,
// en cambio, es el del agente dueño, para que cada consulta le llegue a él.
async function buildSellerContact(p) {
  let tel = "";        // teléfono del agente dueño (del perfil)
  let waPerfil = "";   // whatsapp del perfil del agente
  if (p.ownerId) {
    try {
      const u = await admin.firestore().doc(`users/${p.ownerId}`).get();
      const d = u.exists ? u.data() : {};
      tel = parsePhone(d.whatsapp || d.phone); // teléfono del agente dueño
      waPerfil = parsePhone(d.whatsapp || d.phone);
    } catch (e) { logger.warn("No se pudo leer el perfil del agente:", e.message); }
  }
  if (!tel) tel = parsePhone(p.ownerWhatsapp); // respaldo si el perfil no tiene número
  // WhatsApp del aviso: el "WhatsApp de Contacto" puntual si se cargó; si no, el del perfil.
  const wa = parsePhone(p.ownerWhatsapp) || waPerfil || tel;
  const sc = {
    contact: NOMBRE_INMOBILIARIA, // SIEMPRE la inmobiliaria, nunca el agente
    area_code: "",
    phone: tel,
    country_code: "598",
    email: EMAIL_INMOBILIARIA,
  };
  // Botón de WhatsApp del aviso: Mercado Libre guarda el número de WhatsApp en
  // country_code2 / area_code2 / phone2 (con un número válido aparece el botón).
  if (wa) {
    sc.country_code2 = "598";
    sc.area_code2 = "598";
    sc.phone2 = wa;
  }
  return sc;
}

// =====================================================================
// UBICACIÓN — traduce departamento / ciudad / barrio a los IDs oficiales de
// Mercado Libre (API classified_locations) y agrega las coordenadas si existen.
//
// Clave para Montevideo: el campo "Ciudad/Barrio" del formulario guarda un
// BARRIO (Pocitos, Cordón...). Antes se mandaba como city por nombre y ML no
// lo podía resolver -> ubicación mal interpretada. Ahora: si el valor no es
// una ciudad real del departamento, se usa la ciudad homónima del departamento
// y el valor pasa a ser el barrio (neighborhood), que es lo correcto.
//
// Compatible hacia adelante: si la propiedad trae p.ubicacion
// { calle, numero, barrio, ciudad, departamento, lat, lng } (formulario con
// mapa, fase siguiente), se usa eso con prioridad. Si algo falla, cae al
// comportamiento por nombre de siempre: nunca rompe una publicación.
// =====================================================================
const _locCache = { states: null, cities: new Map(), barrios: new Map() };

async function resolveMLLocation(p, token) {
  const u = p.ubicacion || {};
  const calle = u.calle || p.direccion || "";
  const numero = u.numero || "";
  const departamento = u.departamento || p.departamento || "";
  const ciudadCampo = u.ciudad || p.ciudad || "";
  let barrio = u.barrio || "";

  const loc = {
    address_line: [calle, numero].filter(Boolean).join(" ").trim(),
    country: { id: "UY", name: "Uruguay" },
    state: { name: departamento },
    city: { name: ciudadCampo },
  };
  const lat = u.lat != null ? u.lat : p.lat;
  const lng = u.lng != null ? u.lng : p.lng;
  if (lat != null && lng != null && !isNaN(Number(lat)) && !isNaN(Number(lng))) {
    loc.latitude = Number(lat);
    loc.longitude = Number(lng);
  }

  const headers = { Authorization: `Bearer ${token}` };
  try {
    if (!_locCache.states) {
      _locCache.states = (await axios.get(`${API}/classified_locations/countries/UY`, { headers })).data.states || [];
    }
    const st = _locCache.states.find((s) => norm(s.name) === norm(departamento));
    if (!st) return loc;
    loc.state = { id: st.id };

    if (!_locCache.cities.has(st.id)) {
      _locCache.cities.set(st.id, (await axios.get(`${API}/classified_locations/states/${st.id}`, { headers })).data.cities || []);
    }
    const cities = _locCache.cities.get(st.id);

    // 1) ¿El campo "ciudad" es una ciudad real del departamento?
    let city = cities.find((c) => norm(c.name) === norm(ciudadCampo));
    // 2) Si no (caso Montevideo: el campo trae el BARRIO), usar la ciudad homónima
    //    del departamento y tratar el valor del campo como barrio.
    if (!city) {
      city = cities.find((c) => norm(c.name) === norm(departamento)) || (cities.length === 1 ? cities[0] : null);
      /* Lo que escribió el AGENTE manda sobre el barrio del geocodificador.
         Antes era `if (!barrio) barrio = ciudadCampo`: el valor del agente solo
         se usaba si NO había barrio del mapa, y casi siempre lo hay. Y el del
         mapa se equivoca: una propiedad de la Unión venía como "Malvín Norte".
         Es el mismo error que se corrigió en icZona y cymResolverZona. */
      if (city && ciudadCampo) barrio = ciudadCampo;
    }
    if (!city) return loc;
    loc.city = { id: city.id };

    if (barrio) {
      if (!_locCache.barrios.has(city.id)) {
        _locCache.barrios.set(city.id, (await axios.get(`${API}/classified_locations/cities/${city.id}`, { headers })).data.neighborhoods || []);
      }
      const bs = _locCache.barrios.get(city.id);
      /* Coincidencia exacta primero. La búsqueda por parecido se deja solo si
         el nombre del portal CONTIENE al nuestro (La Paloma -> La Paloma
         Tomkinson), no al revés: "puerto buceo".includes("buceo") mandaba una
         propiedad de Puerto Buceo al barrio Buceo, que es otro. */
      const b =
        bs.find((x) => norm(x.name) === norm(barrio)) ||
        bs.find((x) => norm(x.name).startsWith(norm(barrio) + " "));
      loc.neighborhood = b ? { id: b.id } : { name: barrio };
    }
    return loc;
  } catch (e) {
    logger.warn("No se pudo resolver la ubicación con IDs de ML:", e.response?.data || e.message);
    return loc;
  }
}

// Ajusta el atributo PROPERTY_TYPE según la categoría de Mercado Libre:
//  - Si la categoría lo fija (read_only/fixed/hidden o trae un valor por defecto), NO se
//    envía: ML lo descarta y da "Validation error ... category fixed-value" (caso "Local").
//  - Si la categoría tiene lista cerrada de valores, se manda el value_id correcto (antes
//    iba el nombre con id nulo -> "(null:Local comercial)", que ML rechazaba).
//  - Si es de texto libre, se deja el value_name.
function reconcilePropertyType(attributes, catAttrs) {
  const idx = attributes.findIndex((a) => a.id === "PROPERTY_TYPE");
  if (idx === -1) return attributes;
  if (!Array.isArray(catAttrs)) return attributes; // sin datos de categoría: dejamos lo que había
  const attr = catAttrs.find((a) => a.id === "PROPERTY_TYPE");
  const tags = (attr && attr.tags) || {};
  if (!attr || tags.read_only || tags.fixed || tags.hidden || attr.value_id || attr.default_value) {
    attributes.splice(idx, 1); // la categoría lo fija -> no enviarlo
    return attributes;
  }
  const vals = attr.values || [];
  if (vals.length) {
    const want = norm(attributes[idx].value_name);
    const hit = vals.find((v) => norm(v.name) === want) ||
                vals.find((v) => norm(v.name).includes(want) || want.includes(norm(v.name)));
    if (hit) attributes[idx] = { id: "PROPERTY_TYPE", value_id: hit.id, value_name: hit.name };
    else attributes.splice(idx, 1); // lista cerrada sin coincidencia -> mejor no forzarlo
  }
  return attributes;
}

async function buildItem(p, token) {
  /* Mercado Libre solo tiene Habitaciones en ALQUILER (la categoría de venta no
     existe). El formulario ya no deja elegir Venta; esto frena las que se hayan
     cargado antes, que si no saldrían en alquiler con precio de venta. */
  if (p.realEstateType === "habitacion" && p.type !== "rent") {
    throw new Error("Mercado Libre solo publica habitaciones en alquiler. Abrí la propiedad, cambiá la operación a Alquiler y guardá.");
  }
  // Elegir la categoría correcta dentro de Inmuebles (MLU1459)
  let categoryId = await getRealEstateCategory(p, token);
  if (!categoryId && ML_CATEGORIA_POR_NOMBRE[p.realEstateType]) {
    throw new Error(`No se pudo ubicar en Mercado Libre la categoría para "${NOMBRE_TIPO_INMUEBLE[p.realEstateType]}". Volvé a intentar en un rato.`);
  }
  if (!categoryId) categoryId = p.type === "rent" ? CAT_RENT : CAT_SALE;
  if (!categoryId) throw new Error("No se pudo determinar la categoría de inmuebles de Mercado Libre.");

  const operation = p.type === "rent" ? "Alquiler" : "Venta";
  const ret = p.realEstateType || (p.propertyType === "ph" ? "apartamento" : "casa");
  const propType = NOMBRE_TIPO_INMUEBLE[ret] || "Casa";

  let attributes = [
    { id: "OPERATION", value_name: operation },
    { id: "PROPERTY_TYPE", value_name: propType },
  ];
  if (p.bedrooms) attributes.push({ id: "BEDROOMS", value_name: String(p.bedrooms) });
  if (p.bathrooms) attributes.push({ id: "FULL_BATHROOMS", value_name: String(p.bathrooms) });
  if (p.totalArea) attributes.push({ id: "TOTAL_AREA", value_name: `${p.totalArea} m²` });
  if (p.builtArea) attributes.push({ id: "COVERED_AREA", value_name: `${p.builtArea} m²` });
  // MAINTENANCE_FEE: NO lo forzamos acá con value_struct (ML lo descartaba en algunas
  // categorías). Lo dejamos para addFeatureAttributes/fillRequiredAttributes, que leen
  // la unidad real (allowed_units) de la categoría y usan el formato value_name correcto.
  // Lo metemos en la ficha para que esos pasos lo procesen igual que el resto.
  if (p.commonExpenses != null && p.commonExpenses !== "" && Number(p.commonExpenses) > 0) {
    p.ficha = p.ficha || {};
    if (p.ficha.MAINTENANCE_FEE == null || p.ficha.MAINTENANCE_FEE === "") {
      p.ficha.MAINTENANCE_FEE = Number(p.commonExpenses);
    }
  }
  // Horario de contacto: la inmobiliaria atiende siempre, así que si el agente no
  // cargó otro horario, TODOS los avisos van con "24 horas". Cubre también los
  // avisos viejos: lo toman en la próxima edición/sincronización.
  p.ficha = p.ficha || {};
  if (p.ficha.CONTACT_SCHEDULE == null || p.ficha.CONTACT_SCHEDULE === "") {
    p.ficha.CONTACT_SCHEDULE = "24 horas";
  }

  // Precio por unidad de área: es precio ÷ superficie, un dato que el sistema ya
  // tiene. Pedírselo al agente era trabajo al pedo y encima una fuente de
  // contradicciones (escribía 900 cuando la cuenta daba 1066, y el aviso se
  // desmentía solo). Como MAINTENANCE_FEE, se deja en la ficha y que
  // addFeatureAttributes le ponga la unidad correcta de la categoría.
  const _sup = Number(p.totalArea) || 0;
  const _precio = Number(p.price) || 0;
  if (_sup > 0 && _precio > 0) {
    p.ficha.PRICE_PER_AREA_UNIT = Math.round((_precio / _sup) * 100) / 100;
  }

  // Los atributos de la categoría se leen UNA sola vez y se comparten entre el
  // mapeo de la ficha y el relleno de obligatorios (antes eran dos llamadas).
  let catAttrs = null;
  try {
    catAttrs = (await axios.get(`${API}/categories/${categoryId}/attributes`, { headers: { Authorization: `Bearer ${token}` } })).data || [];
  } catch (e) { catAttrs = null; }

  // Límites REALES de la categoría. Inmuebles permite títulos de hasta 200 y hasta
  // 30 fotos; antes estaban hardcodeados en 60/12 y recortaban título y fotos.
  let maxTitle = 60, maxPics = 12;
  try {
    const _cat = (await axios.get(`${API}/categories/${categoryId}`, { headers: { Authorization: `Bearer ${token}` } })).data || {};
    if (_cat.settings) {
      if (_cat.settings.max_title_length) maxTitle = _cat.settings.max_title_length;
      if (_cat.settings.max_pictures_per_item) maxPics = _cat.settings.max_pictures_per_item;
    }
  } catch (e) { /* si falla, quedan los límites por defecto */ }

  // PROPERTY_TYPE según la categoría: en las que lo fijan (p. ej. "Local", "Oficina")
  // ML lo rechaza si se lo enviás, así que ahí lo quitamos; si la categoría tiene una
  // lista cerrada de valores, mandamos el value_id correcto en vez de un nombre con id
  // nulo (que ML descartaba -> "(null:Local comercial)").
  attributes = reconcilePropertyType(attributes, catAttrs);

  // Mapear todos los datos del formulario (ambientes, cocheras, antigüedad, pisos,
  // bodegas, orientación, tipo, seguridad, gastos comunes y todas las comodidades)
  // a sus atributos de Mercado Libre. Va ANTES del relleno de obligatorios para que,
  // por ejemplo, las cocheras lleven el número real y no el 1/0 por defecto.
  attributes = await addFeatureAttributes(categoryId, p, attributes, token, catAttrs);
  // Completar cualquier atributo obligatorio que la categoría exija y todavía falte.
  attributes = await fillRequiredAttributes(categoryId, p, attributes, token, catAttrs);

  // Seguridad: no enviar atributos que la categoría no reconoce (ej.: dormitorios o
  // área cubierta en un terreno). Evita rechazos de ML en tipos no residenciales.
  if (Array.isArray(catAttrs) && catAttrs.length) {
    const validos = new Set(catAttrs.map((a) => a.id));
    attributes = attributes.filter((a) => a && validos.has(a.id));
  }

  const condition = await pickCondition(categoryId, token);
  // Mercado Libre DEDUPLICA las fotos por URL: si la misma imagen aparece dos
  // veces (caso típico: suben 8 fotos pero 4 están repetidas), ML se queda con
  // una sola y el aviso muestra menos fotos que la web. Para forzar que las tome
  // todas, a cada repetición se le agrega un parámetro único en la URL (mismo
  // archivo, URL distinta => ML la trata como otra foto).
  const vistas = {};
  const pictures = (p.images || []).slice(0, maxPics).map((url) => {
    const u = String(url || "");
    if (!u) return null;
    vistas[u] = (vistas[u] || 0) + 1;
    if (vistas[u] === 1) return { source: u };
    const sep = u.indexOf("?") >= 0 ? "&" : "?";
    return { source: `${u}${sep}mldup=${vistas[u]}` };
  }).filter(Boolean);

  return {
    title: (p.title || "Propiedad").slice(0, maxTitle),
    category_id: categoryId,
    price: p.price,
    currency_id: p.currency || "USD",
    available_quantity: 1,
    buying_mode: "classified",
    listing_type_id: await pickListingType(categoryId, token),
    condition,
    channels: ["marketplace"],
    description: { plain_text: p.description || p.title || "" },
    video_id: videoIdParaML(p),
    pictures,
    location: await resolveMLLocation(p, token),
    seller_contact: await buildSellerContact(p),
    attributes,
  };
}

// =====================================================================
// CIERRE — cierra (o elimina) un aviso en Mercado Libre contemplando el caso
// especial de "pendiente de pago": ML no le acepta cambios de estado
// ("Cannot update item ... [status:payment_required]"). El procedimiento
// oficial para esos avisos es marcarlos como eliminados (PUT deleted:"true"),
// reintentando si ML devuelve el conflicto de "optimistic locking".
// Devuelve: { ok:true } cerrado · { ok:true, eliminado:true } impago eliminado
//           { ok:false, impago:true } no se pudo ni eliminar (se abandona)
//           { ok:false, error } cualquier otro error real.
// =====================================================================
async function cerrarAvisoEnML(itemId, headers) {
  let st = "";
  try { st = ((await axios.get(`${API}/items/${itemId}`, { headers })).data || {}).status || ""; } catch (e) { /* se intenta igual */ }
  if (st === "closed") return { ok: true }; // ya estaba cerrado
  if (st !== "payment_required") {
    try {
      // Mercado Libre exige pausar antes de cerrar.
      try { await axios.put(`${API}/items/${itemId}`, { status: "paused" }, { headers }); } catch (e) { /* puede ya estar pausado */ }
      await axios.put(`${API}/items/${itemId}`, { status: "closed" }, { headers });
      return { ok: true };
    } catch (e) {
      const txt = JSON.stringify(e.response?.data || e.message || "");
      if (!/payment_required/i.test(txt)) return { ok: false, error: e };
      // El estado real era pendiente de pago: seguir por la vía de eliminación.
    }
  }
  for (let intento = 0; intento < 3; intento++) {
    try {
      await axios.put(`${API}/items/${itemId}`, { deleted: "true" }, { headers });
      return { ok: true, eliminado: true };
    } catch (e) {
      const txt = JSON.stringify(e.response?.data || e.message || "");
      if (/optimistic locking|conflict/i.test(txt) && intento < 2) {
        await new Promise((r) => setTimeout(r, 3000)); // ML pide esperar unos segundos
        continue;
      }
      logger.warn(`No se pudo eliminar el aviso impago ${itemId}:`, txt.slice(0, 300));
      return { ok: false, impago: true, error: e };
    }
  }
  return { ok: false, impago: true };
}

// =====================================================================
// RESCATE — busca un aviso NUESTRO ya creado para esta propiedad que quedó
// sin vincular en Firestore. Pasa cuando ML crea el aviso pero lo devuelve
// dentro de una respuesta de error (quirk real de la API: el "error" trae el
// item entero), o cuando una ejecución murió antes de guardar el mlItemId.
// Fuentes: 1) un id de item dentro del último mlError guardado,
//          2) el SKU (los avisos nuevos llevan seller_custom_field = id de la
//             propiedad, lo que vuelve la publicación idempotente).
// Si lo encuentra (no cerrado y de nuestra cuenta), se ADOPTA en vez de
// crear un duplicado.
// =====================================================================
async function rescatarAvisoPerdido(p, propertyId, token) {
  const headers = { Authorization: `Bearer ${token}` };
  let userId = null;
  try { userId = ((await TOKENS_DOC.get()).data() || {}).user_id || null; } catch (e) { /* sin user_id igual sirve la vía 1 */ }
  // Avisos abandonados a propósito (impagos que ML descarta solo): no readoptar.
  const abandonados = new Set(Array.isArray(p.mlAbandonados) ? p.mlAbandonados : []);
  // 1) ¿El último error guardado contiene un id de aviso? (caso MLU695091061)
  const m = String(p.mlError || "").match(/MLU\d{6,}/);
  if (m && !abandonados.has(m[0])) {
    try {
      const it = (await axios.get(`${API}/items/${m[0]}`, { headers })).data;
      if (it && it.status !== "closed" && (!userId || String(it.seller_id) === String(userId))) return it;
    } catch (e) { /* no existe o no es nuestro: seguir */ }
  }
  // 2) Por SKU = id de la propiedad
  if (userId) {
    try {
      const r = await axios.get(`${API}/users/${userId}/items/search?seller_sku=${encodeURIComponent(propertyId)}`, { headers });
      const ids = (r.data && r.data.results) || [];
      for (const itemId of ids) {
        if (abandonados.has(itemId)) continue; // abandonado a propósito (impago)
        try {
          const it = (await axios.get(`${API}/items/${itemId}`, { headers })).data;
          if (it && it.status !== "closed") return it;
        } catch (e) { /* probar el siguiente */ }
      }
    } catch (e) { /* el filtro por SKU puede no estar disponible: no es grave */ }
  }
  return null;
}

// =====================================================================
// NÚCLEO DE PUBLICACIÓN — un único camino para crear el aviso, usado por:
//   - publicarEnML (al crear la propiedad)
//   - sincronizarEdicionML (reintento automático si la publicación había fallado)
//   - republicarML (botón del panel) y la vuelta a "Disponible" de un aviso cerrado
//
// Reclamo atómico para NO publicar dos veces: Cloud Functions puede entregar el
// mismo evento más de una vez (o ejecutarlo en paralelo); sin esto, dos ejecuciones
// verían mlItemId vacío a la vez y crearían DOS avisos en Mercado Libre.
// El candado tiene vencimiento (mlPublishingAt + 3 min): si una ejecución muere
// sin liberarlo, la propiedad no queda bloqueada para siempre.
// =====================================================================
// Tras publicar/actualizar: revisa qué atributos de calidad le faltan al aviso y,
// si hay, le avisa al agente (campanita + push) para que complete la ficha. NO
// bloquea la publicación: el aviso ya está en línea; esto solo empuja a mejorarlo.
// Se evita repetir el mismo aviso guardando la firma de lo que faltaba (mlFaltaHash).
async function notificarFichaIncompleta(ref, id, p, item, token) {
  try {
    const headers = { Authorization: `Bearer ${token}` };
    const catAttrs = (await axios.get(`${API}/categories/${item.category_id}/attributes`, { headers })).data || [];
    const lleno = new Set();
    (item.attributes || []).forEach((a) => {
      const tiene = (a.value_name != null && String(a.value_name) !== "") || (a.value_id != null && String(a.value_id) !== "") || (Array.isArray(a.values) && a.values.length > 0);
      if (tiene) lleno.add(a.id);
    });
    const noVa = new Set(["OPERATION", "PROPERTY_TYPE", "ITEM_CONDITION"]);
    if (!(Number(p.commonExpenses) > 0)) noVa.add("MAINTENANCE_FEE");
    const faltan = [];
    catAttrs.forEach((a) => {
      if (lleno.has(a.id) || noVa.has(a.id)) return;
      const t = a.tags || {};
      if (t.hidden || t.read_only || t.fixed) return;
      // Solo listas y datos que suman calidad; los checkboxes sin tildar significan
      // "no lo tiene", no "falta". Reclamamos listas/números y los required.
      if (a.value_type === "boolean" && !(t.required || t.conditional_required)) return;
      faltan.push({ nombre: a.name, req: !!(t.required || t.conditional_required) });
    });
    if (!faltan.length) {
      // Ficha completa: limpiar la marca por si antes estaba incompleta.
      await ref.update({ mlFaltaHash: admin.firestore.FieldValue.delete() }).catch(() => {});
      return;
    }
    // Evitar repetir el MISMO aviso: firma de los campos que faltan.
    const hash = faltan.map((f) => f.nombre).sort().join("|");
    if (p.mlFaltaHash === hash) return;

    const nombres = faltan.slice(0, 4).map((f) => f.nombre).join(", ");
    const extra = faltan.length > 4 ? ` y ${faltan.length - 4} más` : "";
    const texto = `"${p.title || "Tu propiedad"}" se publicó, pero le faltan datos para llegar al 100% de calidad en Mercado Libre: ${nombres}${extra}. Completalos en Editar propiedad → Ficha técnica.`;

    // Destinatario: el agente dueño; si no tiene perfil, el admin.
    let destino = null;
    if (p.ownerId) {
      try { const u = await db.doc(`users/${p.ownerId}`).get(); if (u.exists) destino = { uid: u.id, fcmToken: u.data().fcmToken }; } catch (e) {}
    }
    if (!destino) destino = await getAdminUser();
    if (destino) {
      await crearNotificacion(destino, {
        type: "ficha_incompleta",
        propertyId: id,
        propertyTitle: p.title || "una propiedad",
        userName: "Ficha incompleta",
        userPhoto: null,
        text: texto,
      }, {
        title: "📝 Ficha incompleta en Mercado Libre",
        body: `${p.title || "Tu propiedad"} — faltan ${faltan.length} dato${faltan.length === 1 ? "" : "s"} para el 100%`,
      });
    }
    await ref.update({ mlFaltaHash: hash }).catch(() => {});
    logger.info(`[fichaIncompleta] ${id}: ${faltan.length} campos faltantes avisados.`);
  } catch (e) { logger.warn(`[fichaIncompleta] ${e.response ? e.response.status : e.message}`); }
}

// ============================================================
// MAPEO DE FOTOS  url de origen -> id de la foto en Mercado Libre
// ------------------------------------------------------------
// Por qué existe: ML CACHEA LAS IMÁGENES POR SU URL DE ORIGEN. Si en una
// actualización le volvés a mandar `{source: url}` de una foto que ya tiene, la
// reconoce y no toca nada — por eso "edito y guardo" no refrescaba la galería,
// mientras que dar de baja y republicar sí (ahí las URLs le son todas nuevas).
//
// El método documentado para actualizar es: mandar el ID de las fotos que se
// conservan, y el source SOLO de las nuevas. Pero ML no devuelve la URL de
// origen de cada foto, así que no hay con qué emparejar: hay que guardarse el
// mapeo nosotros. Eso es `mlPics`.
// ============================================================
async function guardarMapaPics(ref, itemId, fuentes, headers) {
  try {
    const r = await axios.get(`${API}/items/${itemId}`, { headers, params: { attributes: "pictures" } });
    const pics = (r.data && r.data.pictures) || [];
    // ML respeta el orden en que se mandan, así que la correspondencia es posicional.
    // Si devuelve MENOS de las que mandamos, descartó alguna (típicamente por
    // repetida) y de ahí en adelante el emparejamiento ya no es confiable.
    if (pics.length !== fuentes.length) {
      logger.warn(`[FOTOS ${itemId}] se enviaron ${fuentes.length} y Mercado Libre guardó ${pics.length}.`);
    }
    const mlPics = [];
    for (let i = 0; i < Math.min(pics.length, fuentes.length); i++) {
      if (pics[i] && pics[i].id) mlPics.push({ src: fuentes[i], id: pics[i].id });
    }
    await ref.update({ mlPics, mlPicsAt: new Date().toISOString() });
    return pics.length;
  } catch (e) {
    logger.warn(`No se pudo guardar el mapeo de fotos de ${itemId}:`, e.message);
    return null;
  }
}

// Arma el arreglo `pictures` de una ACTUALIZACIÓN: id para las conocidas, source
// para las nuevas. Sin esto ML ignora el PUT por completo.
function picturesParaUpdate(prop, pictures) {
  const mapa = new Map((prop.mlPics || []).map((x) => [x.src, x.id]));
  return pictures.map((pic) => {
    const id = mapa.get(pic.source);
    return id ? { id } : { source: pic.source };
  });
}

async function crearAvisoML(ref, id, extra = {}, opciones = {}) {
  const LOCK_MS = 3 * 60 * 1000;
  let p = null;
  try {
    await db.runTransaction(async (tx) => {
      const fresh = await tx.get(ref);
      if (!fresh.exists) return;
      const d = fresh.data();
      if (d.status && d.status !== "available") return; // no disponible
      if (d.mlItemId) return;                            // ya publicada
      const lockAt = d.mlPublishingAt ? new Date(d.mlPublishingAt).getTime() : 0;
      if (d.mlPublishing && Date.now() - lockAt < LOCK_MS) return; // otra ejecución la está publicando
      tx.update(ref, { mlPublishing: true, mlPublishingAt: new Date().toISOString() });
      p = d;
    });
  } catch (e) {
    logger.error(`No se pudo reservar la publicación de ${id}:`, e.message);
    return { ok: false, error: e.message };
  }
  if (!p) {
    logger.info(`Propiedad ${id}: no se publica (ya publicada, en curso o no disponible).`);
    return { ok: false, omitido: true };
  }

  try {
    const token = await getValidToken();
    const item = await buildItem(p, token);
    const headers = { Authorization: `Bearer ${token}`, "content-type": "application/json" };
    let r = null;

    // ¿Quedó un aviso ya creado y sin vincular de un intento anterior? Adoptarlo.
    const perdido = await rescatarAvisoPerdido(p, id, token);
    if (perdido) {
      r = { data: perdido };
      logger.info(`Propiedad ${id}: se recuperó el aviso existente ${perdido.id} en vez de crear un duplicado.`);
      await registrarLog(id, "publicar (aviso existente recuperado)", true, perdido.id);
    } else {
      // SKU = id de la propiedad: vuelve idempotente la publicación y permite
      // rescatar el aviso si alguna vez se pierde el vínculo.
      item.seller_custom_field = id;
      // Tipos a intentar: si el agente eligió uno A MANO en el modal, SOLO ese
      // (sin fallback). En automático, SOLO los permitidos del .env (por defecto,
      // gratuita y nada más): un tipo pago jamás se elige solo.
      let tipos;
      if (opciones.listingType) {
        tipos = [opciones.listingType];
      } else {
        const candidatos = await listingTypesDisponibles(item.category_id, token);
        tipos = [...new Set([item.listing_type_id, ...candidatos])].slice(0, 4);
      }
      for (let i = 0; i < tipos.length; i++) {
        item.listing_type_id = tipos[i];
        try {
          r = await axios.post(`${API}/items`, item, { headers });
          break;
        } catch (e2) {
          const data = e2.response?.data;
          // Quirk real de ML: a veces el "error" trae EL AVISO YA CREADO adentro.
          // Si el cuerpo tiene un id de item, el aviso existe: se adopta como éxito.
          if (data && typeof data === "object" && /^MLU\d+/.test(String(data.id || ""))) {
            r = { data };
            logger.warn(`El POST devolvió error pero el aviso ${data.id} quedó creado; se adopta.`);
            await registrarLog(id, "publicar (aviso creado dentro de respuesta de error)", true, data.id);
            break;
          }
          const txt = JSON.stringify(data || e2.message || "");
          const errorDeTipo = /listing[ _]?type/i.test(txt) && /not available|run out/i.test(txt);
          if (errorDeTipo) {
            vetarListingType(item.category_id, tipos[i]);
            if (i < tipos.length - 1) {
              logger.warn(`Listing type "${tipos[i]}" rechazado en ${item.category_id}; reintentando con "${tipos[i + 1]}".`);
              await registrarLog(id, "publicar (cambio de listing type)", false, `"${tipos[i]}" no disponible en ${item.category_id} -> probando "${tipos[i + 1]}"`);
              continue;
            }
            // No quedan tipos permitidos para probar: error claro y accionable.
            const msj = opciones.listingType
              ? `Mercado Libre no acepta el tipo de aviso "${opciones.listingType}" en esta categoría (${item.category_id}). Elegí otro tipo desde el botón de Mercado Libre.`
              : (tipos.length === 1 && tipos[0] === "free"
                ? `Llegaste al límite de avisos gratis de Mercado Libre, o esta categoría no tiene opción gratuita. Es normal en inmuebles: para publicarla, elegí abajo un tipo de aviso pago.`
                : `Mercado Libre no aceptó ninguno de los tipos automáticos (${tipos.join(", ")}) en ${item.category_id}. Elegí el tipo a mano desde el botón de Mercado Libre.`);
            throw new Error(msj);
          }
          throw e2; // otro tipo de error: lo maneja el catch general
        }
      }
    }
    await setItemDescription(r.data.id, p.description, token);
    // Se guarda el mapeo de fotos ya mismo: es lo que va a permitir que la próxima
    // edición pueda mandar ids en vez de sources y que ML sí actualice la galería.
    await guardarMapaPics(ref, r.data.id, (item.pictures || []).map((x) => x.source), { Authorization: `Bearer ${token}` });
    await ref.update({
      mlItemId: r.data.id,
      mlPermalink: r.data.permalink || "",
      mlStatus: r.data.status || "active",
      mlListingType: r.data.listing_type_id || item.listing_type_id || "",
      mlError: admin.firestore.FieldValue.delete(),
      mlErrorAt: admin.firestore.FieldValue.delete(),
      mlPublishing: admin.firestore.FieldValue.delete(),
      mlPublishingAt: admin.firestore.FieldValue.delete(),
      ...extra,
    });
    logger.info(`Propiedad ${id} publicada en ML: ${r.data.id} (${r.data.permalink})`);
    await registrarLog(id, "publicar", true, `${r.data.id} ${r.data.permalink || ""} [${r.data.listing_type_id || item.listing_type_id || ""}] ${r.data.status || ""}`);
    // Aviso publicado: si la ficha quedó incompleta, avisar al agente para que la complete.
    await notificarFichaIncompleta(ref, id, Object.assign({}, p, extra), item, token);
    // Tipo de publicación pago sin abonar: el aviso existe pero no se ve hasta pagarlo.
    if ((r.data.status || "") === "payment_required") {
      await notificarErrorML(p, id, "Aviso creado pero pendiente de pago en Mercado Libre",
        `Quedó con tipo de publicación "${r.data.listing_type_id || item.listing_type_id}". Para activarlo, pagalo desde tu cuenta de Mercado Libre (sección Publicaciones).`);
    }
    return { ok: true, mlItemId: r.data.id, permalink: r.data.permalink || "" };
  } catch (e) {
    const detail = e.response?.data || e.message;
    const guardado = typeof detail === "string" ? detail : JSON.stringify(detail);
    const resumen = resumirErrorML(detail);
    logger.error(`Error publicando ${id} en ML:`, guardado);
    // Guardamos el error y liberamos el candado para poder reintentar
    await ref.update({
      mlError: guardado,
      mlErrorAt: new Date().toISOString(),
      mlPublishing: admin.firestore.FieldValue.delete(),
      mlPublishingAt: admin.firestore.FieldValue.delete(),
    });
    await registrarLog(id, "publicar", false, resumen);
    // Avisar al agente y al admin (solo si el error es nuevo, para no spamear).
    if (p.mlError !== guardado) {
      await notificarErrorML(p, id, "No se pudo publicar en Mercado Libre", resumen);
    }
    return { ok: false, error: resumen };
  }
}

// =====================================================================
// 3) PUBLICAR  — se dispara solo al crear una propiedad
// =====================================================================
const publicarEnML = async (event) => {   // corre dentro de alCambiarPropiedad
  const snap = event.data;
  if (!snap) return;
  const p = snap.data() || {};
  // RESTAURACIÓN desde la papelera: si el doc ya trae un aviso de ML, no se crea
  // otro. Si ese aviso sigue vivo en ML se re-engancha tal cual; si quedó cerrado,
  // se publica uno nuevo (ML no permite reabrir avisos cerrados).
  if (p.mlItemId) {
    try {
      const token = await getValidToken();
      const live = (await axios.get(`${API}/items/${p.mlItemId}`, { headers: { Authorization: `Bearer ${token}` } })).data;
      if (live && live.status !== "closed") {
        await registrarLog(event.params.id, "restaurar: aviso re-enganchado", true, `${p.mlItemId} (${live.status})`);
        return;
      }
    } catch (e) { /* si el aviso no se puede leer, se publica de nuevo abajo */ }
  }
  await crearAvisoML(snap.ref, event.params.id, { mlPublishedAt: new Date().toISOString() });
};

// =====================================================================
// 3b) SINCRONIZACIÓN al EDITAR una propiedad.
//     - Espeja el ESTADO en ML: Disponible→activo, Reservada→pausado,
//       Vendida/Alquilada/Archivada→cerrado. Si vuelve a Disponible y el aviso
//       estaba cerrado, se crea uno nuevo (ML no permite reabrir cerrados).
//     - Actualiza el contenido del aviso (PUT) cuando cambian los datos.
//     - Si la publicación había FALLADO, al editar la propiedad se reintenta
//       sola: el agente corrige el dato y no tiene que tocar nada más.
// =====================================================================

// Campos de CONTENIDO de la propiedad. Si cambia alguno, hay que re-sincronizar.
// Los metadatos internos (mlItemId, mlStatus, mlSyncedAt, mlError, mlPublishing...)
// quedan fuera a propósito: así nuestras propias escrituras NO disparan un bucle.
const CONTENT_FIELDS = ["title", "price", "currency", "description", "videoUrl", "images", "departamento", "ciudad", "direccion", "ubicacion", "bedrooms", "bathrooms", "totalArea", "builtArea", "commonExpenses", "commonExpensesCurrency", "garage", "type", "propertyType", "realEstateType", "ownerWhatsapp", "ownerName", "ficha"];
function contentChanged(before, after) {
  if (!before) return true;
  return CONTENT_FIELDS.some((f) => JSON.stringify(before[f]) !== JSON.stringify(after[f]));
}

// Estado interno de la app -> estado del aviso en Mercado Libre.
const ML_STATUS_MAP = { available: "active", reserved: "paused", sold: "closed", rented: "closed", archived: "closed" };
// Estados que NO deben tocar el aviso: la decisión de publicación todavía no está
// tomada. 'cerrado_externo' espera la confirmación del admin desde la campanita
// ("lo publicado se asume con permiso"), y tasación es previa a publicar. Antes
// caían en el `|| "active"` de más abajo: una propiedad RESERVADA (aviso pausado)
// cuya gestión cerraba por afuera terminaba REACTIVANDO el aviso justo en el
// momento en que la operación se había hecho sin la agencia.
const ML_ESTADOS_SIN_ESPEJO = ["cerrado_externo", "tasacion", "tasado"];

const sincronizarEdicionML = async (event) => {   // corre dentro de alCambiarPropiedad
  const before = event.data.before.data();
  const after = event.data.after.data();
  const ref = event.data.after.ref;
  const id = event.params.id;

  if (!after) return;
  if (after.mlPublishing) return; // se está creando el aviso en este momento

  const stBefore = (before && before.status) || "available";
  const stAfter = after.status || "available";
  const cambioEstado = stAfter !== stBefore;
  const cambioContenido = contentChanged(before, after);
  if (!cambioEstado && !cambioContenido) return; // solo cambiaron metadatos de ML -> nada que hacer

  // ---- (A) Sin aviso en ML todavía: si está Disponible, (re)intentar publicar.
  //      Cubre el caso "la publicación falló": el agente edita/corrige y sale sola.
  if (!after.mlItemId) {
    if (stAfter === "available") {
      await crearAvisoML(ref, id, { mlPublishedAt: new Date().toISOString() });
    }
    return;
  }

  let token;
  try {
    token = await getValidToken();
  } catch (e) {
    logger.error(`Sin token para sincronizar ${id}:`, e.message);
    await ref.update({ mlError: e.message, mlErrorAt: new Date().toISOString() });
    await registrarLog(id, "sincronizar", false, e.message);
    return;
  }
  const headers = { Authorization: `Bearer ${token}`, "content-type": "application/json" };
  let mlStatusActual = after.mlStatus || "";

  // ---- (B) Cambio de estado en la app -> espejarlo en Mercado Libre.
  //      Salvo los estados en limbo (ver ML_ESTADOS_SIN_ESPEJO): ahí el aviso se
  //      deja como está y se espera la decisión del admin.
  if (cambioEstado && !ML_ESTADOS_SIN_ESPEJO.includes(stAfter)) {
    const objetivo = ML_STATUS_MAP[stAfter] || "active";
    try {
      const live = (await axios.get(`${API}/items/${after.mlItemId}`, { headers })).data;
      mlStatusActual = live.status;

      if (objetivo === "closed" && live.status !== "closed") {
        const cierre = await cerrarAvisoEnML(after.mlItemId, headers);
        if (cierre.ok && cierre.eliminado) {
          // Impago eliminado: ya no existe en ML; se limpia el vínculo.
          await ref.update({
            mlItemId: admin.firestore.FieldValue.delete(),
            mlStatus: admin.firestore.FieldValue.delete(),
            mlPermalink: admin.firestore.FieldValue.delete(),
            mlBajaAt: new Date().toISOString(),
          });
          await registrarLog(id, `estado ${stAfter} -> impago eliminado en ML`, true, after.mlItemId);
        } else if (cierre.ok) {
          await ref.update({ mlStatus: "closed", mlBajaAt: new Date().toISOString() });
          await registrarLog(id, `estado ${stAfter} -> cerrado en ML`, true, after.mlItemId);
        } else if (cierre.impago) {
          // Ni cerrar ni eliminar: se abandona (ML lo descarta solo al vencer, sin costo).
          await ref.update({
            mlItemId: admin.firestore.FieldValue.delete(),
            mlStatus: admin.firestore.FieldValue.delete(),
            mlPermalink: admin.firestore.FieldValue.delete(),
            mlAbandonados: admin.firestore.FieldValue.arrayUnion(after.mlItemId),
            mlBajaAt: new Date().toISOString(),
          });
          await registrarLog(id, `estado ${stAfter} (impago abandonado)`, true, after.mlItemId);
        } else {
          throw cierre.error; // lo toma el catch de este bloque de estado
        }
        return; // dado de baja: no hay contenido que sincronizar
      }

      if (objetivo === "paused") {
        if (live.status === "active") {
          await axios.put(`${API}/items/${after.mlItemId}`, { status: "paused" }, { headers });
          await ref.update({ mlStatus: "paused" });
          mlStatusActual = "paused";
          await registrarLog(id, `estado ${stAfter} -> pausado en ML`, true, after.mlItemId);
        } else if (live.status === "closed") {
          const msj = "El aviso está cerrado en Mercado Libre; pasá la propiedad a Disponible para volver a publicarla.";
          await ref.update({ mlStatus: "closed", mlError: msj, mlErrorAt: new Date().toISOString() });
          await registrarLog(id, `estado ${stAfter}`, false, msj);
          return;
        }
      }

      if (objetivo === "active") {
        if (live.status === "paused") {
          await axios.put(`${API}/items/${after.mlItemId}`, { status: "active" }, { headers });
          await ref.update({ mlStatus: "active", mlError: admin.firestore.FieldValue.delete(), mlErrorAt: admin.firestore.FieldValue.delete() });
          mlStatusActual = "active";
          await registrarLog(id, "estado available -> reactivado en ML", true, after.mlItemId);
        } else if (live.status === "closed") {
          // ML no permite reabrir un aviso cerrado: se limpia la referencia y se crea uno nuevo.
          await ref.update({
            mlItemId: admin.firestore.FieldValue.delete(),
            mlStatus: admin.firestore.FieldValue.delete(),
            mlPermalink: admin.firestore.FieldValue.delete(),
          });
          await registrarLog(id, "estado available con aviso cerrado -> se recrea", true, after.mlItemId);
          await crearAvisoML(ref, id, { mlRepublishedAt: new Date().toISOString() });
          return;
        }
      }
    } catch (e) {
      const detail = e.response?.data || e.message;
      const resumen = resumirErrorML(detail);
      logger.error(`Error espejando estado de ${id} en ML:`, JSON.stringify(detail));
      await ref.update({ mlError: typeof detail === "string" ? detail : JSON.stringify(detail), mlErrorAt: new Date().toISOString() });
      await registrarLog(id, `estado ${stAfter}`, false, resumen);
      await notificarErrorML(after, id, "No se pudo actualizar el estado en Mercado Libre", resumen);
      return;
    }
  }

  // ---- (C) Cambio de contenido -> actualizar el aviso (PUT).
  if (!cambioContenido) return;
  if (mlStatusActual === "closed" || after.mlStatus === "closed") return; // aviso dado de baja

  try {
    const item = await buildItem(after, token);
    // En un aviso ya creado no se pueden cambiar estos campos; se quitan del PUT.
    // currency_id tampoco es modificable: si cambió la moneda, se avisa y no se toca el precio.
    const { category_id, listing_type_id, buying_mode, condition, channels, available_quantity, description, pictures, video_id, ...updatable } = item;
    const cambioMoneda = before && before.currency && before.currency !== after.currency;
    // ANTES: currency_id se quitaba siempre del PUT y, si había cambio de moneda,
    // tampoco se mandaba el precio. O sea que ni se intentaba, y el agente recibía
    // "dalo de baja y volvé a publicarlo" aunque Mercado Libre lo aceptara.
    // AHORA se intenta de verdad. Si ML lo rechaza, el catch de abajo reporta el
    // motivo REAL que devuelve ML en vez de una suposición nuestra.
    // Nota: el precio viaja junto con la moneda, porque cambiar una sin la otra
    // dejaría el aviso con el número viejo en la moneda nueva.

    // El resto del contenido (precio, título, atributos) en un PUT.
    await axios.put(`${API}/items/${after.mlItemId}`, updatable, { headers });

    // El VIDEO en su propio PUT: algunas categorías/avisos activos rechazan el
    // cambio de video_id y no queremos que eso tumbe el resto de la edición.
    if (video_id) {
      try { await axios.put(`${API}/items/${after.mlItemId}`, { video_id }, { headers }); }
      catch (ev) { logger.warn(`Video no actualizado en ML ${after.mlItemId}:`, JSON.stringify(ev.response?.data || ev.message)); }
    }

    // Las FOTOS se actualizan en su PROPIO PUT. Mercado Libre es especialmente
    // quisquilloso con las fotos de avisos activos: si mandara todo junto y ML
    // rechazara las fotos, se perdían TODOS los cambios (ese era el bug de
    // "edito y no se actualiza"). Separado, el precio/título/etc. se guardan sí
    // o sí, y si las fotos fallan queda avisado sin tumbar lo demás.
    let fotosError = null;
    if (Array.isArray(pictures) && pictures.length) {
      const fuentes = pictures.map((x) => x.source);
      const carga = picturesParaUpdate(after, pictures);
      const nuevas = carga.filter((x) => x.source).length;
      try {
        await axios.put(`${API}/items/${after.mlItemId}`, { pictures: carga }, { headers });
        logger.info(`[FOTOS ${after.mlItemId}] ${carga.length} en la galería (${nuevas} nuevas, ${carga.length - nuevas} ya conocidas).`);
        // Se relee para dejar el mapeo al día: las nuevas ahora tienen id, y si
        // ML descartó alguna, el conteo queda registrado en el log.
        await guardarMapaPics(ref, after.mlItemId, fuentes, headers);
      } catch (ef) {
        fotosError = resumirErrorML(ef.response?.data || ef.message);
        logger.error(`Fotos no actualizadas en ML ${after.mlItemId}:`, JSON.stringify(ef.response?.data || ef.message));
      }
    }
    await setItemDescription(after.mlItemId, after.description, token);

    const cambios = { mlSyncedAt: new Date().toISOString() };
    if (cambioMoneda) {
      // Llegar hasta acá con cambio de moneda significa que el PUT NO falló: ML lo
      // aceptó. Se limpia cualquier error viejo en vez de inventar uno nuevo.
      cambios.mlError = "";
      cambios.mlErrorAt = "";
      logger.info(`ML ${after.mlItemId}: moneda ${before.currency} -> ${after.currency} aceptada`);
    } else if (fotosError) {
      cambios.mlError = "Las fotos no se pudieron actualizar en Mercado Libre (el resto de los cambios sí se guardó): " + fotosError;
      cambios.mlErrorAt = new Date().toISOString();
      if (before.mlError !== cambios.mlError) {
        await notificarErrorML(after, id, "Fotos no actualizadas en Mercado Libre", "El resto de los cambios se guardó. Para renovar las fotos, puede que necesites dar de baja y volver a publicar.");
      }
    } else {
      cambios.mlError = admin.firestore.FieldValue.delete();
      cambios.mlErrorAt = admin.firestore.FieldValue.delete();
    }
    await ref.update(cambios);
    logger.info(`Propiedad ${id} sincronizada con ML (${after.mlItemId})${fotosError ? " [fotos con error]" : ""}.`);
    await registrarLog(id, "sincronizar", !fotosError, after.mlItemId);
    // Tras editar: si la ficha sigue incompleta, recordarle al agente qué falta.
    await notificarFichaIncompleta(ref, id, after, item, token);
  } catch (e) {
    const detail = e.response?.data || e.message;
    const guardado = typeof detail === "string" ? detail : JSON.stringify(detail);
    const resumen = resumirErrorML(detail);
    logger.error(`Error sincronizando ${id} con ML:`, guardado);
    await ref.update({ mlError: guardado, mlErrorAt: new Date().toISOString() });
    await registrarLog(id, "sincronizar", false, resumen);
    if ((before && before.mlError) !== guardado) {
      await notificarErrorML(after, id, "No se pudo sincronizar la edición con Mercado Libre", resumen);
    }
  }
};

// =====================================================================
// 3c) BORRADO — al eliminar una propiedad de la app, su aviso se CIERRA en ML.
//     Antes el documento se borraba y el aviso quedaba huérfano, publicado y
//     activo para siempre en Mercado Libre.
// =====================================================================
const cerrarMLAlBorrar = async (event) => {   // corre dentro de alCambiarPropiedad
  const p = event.data ? event.data.data() : null;
  const id = event.params.id;
  if (!p) return;
  // PAPELERA: antes de tocar ML se guarda una copia entera del documento en
  // 'papelera/{id}'. Desde papelera.html el admin puede restaurar la propiedad
  // (vuelve con el mismo ID) o eliminarla definitivamente.
  try {
    await db.collection("papelera").doc(id).set(Object.assign({}, p, { _borradaEl: new Date().toISOString() }));
  } catch (e) { logger.error(`No se pudo copiar ${id} a la papelera:`, e.message); }
  // GESTIONES: las gestiones ABIERTAS que apuntaban a esta propiedad pasan a
  // "prop_eliminada" — un estado propio que conserva toda la historia (notas,
  // avances) y NO dispara el aviso de despublicación (la propiedad ya no existe;
  // "perdido" ensuciaría las estadísticas de clientes que dijeron que no).
  // Las terminales (cerrado / externo / perdido) no se tocan: su historia ya cerró.
  try {
    const gs = await db.collection("gestiones").where("propertyId", "==", id).get();
    const terminales = ["cerrado", "perdido", "externo", "prop_eliminada"];
    const nota = { tipo: "avance", valor: "Propiedad eliminada", autor: "Sistema", fecha: new Date().toISOString() };
    for (const gd of gs.docs) {
      const g = gd.data();
      if (terminales.includes(g.estadoGestion)) continue;
      await gd.ref.update({
        estadoGestion: "prop_eliminada",
        propTituloEliminada: p.title || "",
        updatedAt: new Date().toISOString(),
        historial: admin.firestore.FieldValue.arrayUnion(nota),
      });
    }
    if (!gs.empty) logger.info(`[borrado ${id}] gestiones abiertas marcadas como prop_eliminada.`);
  } catch (e) { logger.error(`[borrado ${id}] no se pudieron marcar las gestiones:`, e.message); }
  if (!p.mlItemId) return;
  try {
    const token = await getValidToken();
    const headers = { Authorization: `Bearer ${token}`, "content-type": "application/json" };
    // Si el aviso ya estaba cerrado, no hay nada que hacer (y no se molesta a nadie).
    try {
      const live = (await axios.get(`${API}/items/${p.mlItemId}`, { headers })).data;
      if (live.status === "closed") {
        await registrarLog(id, "cerrar al borrar (ya estaba cerrado)", true, p.mlItemId);
        return;
      }
    } catch (e) { /* si no se puede leer, se intenta cerrar igual */ }
    const cierre = await cerrarAvisoEnML(p.mlItemId, headers);
    if (cierre.ok) {
      logger.info(`Propiedad ${id} borrada: aviso ${p.mlItemId} ${cierre.eliminado ? "eliminado (impago)" : "cerrado"} en ML.`);
      await registrarLog(id, "cerrar al borrar", true, `${p.mlItemId}${cierre.eliminado ? " (impago eliminado)" : ""}`);
    } else if (cierre.impago) {
      // Impago que no se pudo eliminar: ML lo descarta solo al vencer, sin costo.
      await registrarLog(id, "cerrar al borrar (impago abandonado)", true, p.mlItemId);
    } else {
      throw cierre.error;
    }
  } catch (e) {
    const detail = e.response?.data || e.message;
    const resumen = resumirErrorML(detail);
    logger.error(`No se pudo cerrar el aviso ${p.mlItemId} de la propiedad borrada ${id}:`, JSON.stringify(detail));
    await registrarLog(id, "cerrar al borrar", false, `${p.mlItemId} · ${resumen}`);
    await notificarErrorML(p, id, `La propiedad se borró pero su aviso ${p.mlItemId} sigue en Mercado Libre`, resumen);
  }
};

// =====================================================================
// 5) USUARIOS NUEVOS — cuando alguien se registra (status: 'pending'), el
//    admin recibe una notificación en la campanita y un push FCM para
//    entrar al panel y aprobarlo o rechazarlo.
// =====================================================================
// Notifica al admin cuando un agente solicita un retiro de dinero.
exports.notificarRetiro = onDocumentCreated("retiros/{id}", async (event) => {
  const snap = event.data;
  if (!snap) return;
  const r = snap.data();
  if (!r || r.status !== "pendiente") return;
  const adm = await getAdminUser();
  if (!adm) { await registrarLog("", "solicitud de retiro SIN notificar", false, `No se encontró al admin (${ADMIN_EMAIL}) en users.`); return; }
  if (adm.uid === r.agenteUid) return;
  const simb = r.moneda === "UYU" ? "$U" : "US$";
  const monto = simb + " " + (Number(r.monto) || 0).toLocaleString("es-UY");
  const nombre = r.agenteNombre || "Un agente";
  await crearNotificacion(
    adm,
    {
      type: "retiro",
      propertyId: "",
      propertyTitle: "un retiro — confirmalo en el Panel de Administración",
      userName: `💸 ${nombre}`,
      userPhoto: null,
      text: `${nombre} solicitó retirar ${monto}${r.cuentaBanco ? " a " + r.cuentaBanco : ""}. Revisalo y confirmá el pago.`,
    },
    { title: "💸 Solicitud de retiro", body: `${nombre} pidió cobrar ${monto}.` }
  );
});

// Avisa AL AGENTE cuando su solicitud de retiro cambia de estado: aprobada
// (la plata quedó comprometida) o pagada (el dinero entró a su cuenta). Un solo
// trigger de actualización que mira la transición del status.
exports.notificarEstadoRetiro = onDocumentUpdated("retiros/{id}", async (event) => {
  const before = event.data && event.data.before ? event.data.before.data() : null;
  const after = event.data && event.data.after ? event.data.after.data() : null;
  if (!before || !after) return;
  if (before.status === after.status) return; // no cambió el estado
  if (!after.agenteUid) return;

  // Buscar al agente destinatario (para su fcmToken).
  let agente = null;
  try { const u = await db.doc(`users/${after.agenteUid}`).get(); if (u.exists) agente = { uid: u.id, ...u.data() }; } catch (e) {}
  if (!agente) return;
  if (agente.uid === (await getAdminUser().then((a) => a && a.uid).catch(() => null))) return; // no auto-notificar al admin

  const simb = after.moneda === "UYU" ? "$U" : "US$";
  const monto = simb + " " + (Number(after.monto) || 0).toLocaleString("es-UY");

  if (after.status === "aprobado") {
    await crearNotificacion(
      agente,
      {
        type: "retiro_estado",
        propertyId: "",
        propertyTitle: "tu solicitud de retiro",
        userName: "✅ Retiro aprobado",
        userPhoto: null,
        text: `Tu solicitud de retiro de ${monto} fue aprobada. La transferencia está en curso; te avisamos cuando se acredite.`,
      },
      { title: "✅ Retiro aprobado", body: `Tu retiro de ${monto} fue aprobado.` }
    );
  } else if (after.status === "pagado") {
    await crearNotificacion(
      agente,
      {
        type: "retiro_estado",
        propertyId: "",
        propertyTitle: "tu solicitud de retiro",
        userName: "💰 Dinero acreditado",
        userPhoto: null,
        text: `¡Listo! Se acreditó tu retiro de ${monto}${after.cuentaBanco ? " en tu cuenta de " + after.cuentaBanco : ""}. Ya podés descargar el recibo desde Mis Finanzas.`,
      },
      { title: "💰 Dinero acreditado", body: `Se pagó tu retiro de ${monto}.` }
    );
  } else if (after.status === "rechazado") {
    await crearNotificacion(
      agente,
      {
        type: "retiro_estado",
        propertyId: "",
        propertyTitle: "tu solicitud de retiro",
        userName: "Retiro rechazado",
        userPhoto: null,
        text: `Tu solicitud de retiro de ${monto} fue rechazada${after.motivo ? ": " + after.motivo : ""}. Consultá con la administración.`,
      },
      { title: "Retiro rechazado", body: `Tu retiro de ${monto} fue rechazado.` }
    );
  }
});

// =====================================================================
// CANJES DE RECOMPENSAS — antes, cuando un agente pedía un canje, quedaba
// guardado en silencio: nadie se enteraba hasta entrar a Recompensas.
//   - notificarCanje: avisa al admin (campanita + push) que hay un pedido.
//   - notificarEstadoCanje: le avisa al agente cuando se aprueba, se entrega o
//     se rechaza.
// Los destacados que se pagan con puntos los crea el servidor ya aprobados
// (tipo 'destacado'): esos no avisan, porque no esperan ninguna decisión.
// El aviso va al admin porque es quien aprueba los canjes en Recompensas.
// =====================================================================
const ptsTxt = (n) => `${n} ${n === 1 ? "punto" : "puntos"}`;

/* ============================================================================
   DOCUMENTOS GENERADOS: AVISO DE UNA CORRECCIÓN
   ----------------------------------------------------------------------------
   La Dirección corrige un documento desde Generar documentos → Documentos
   generados → Corregir: se agrega una versión nueva y la anterior queda
   guardada. Si la corrigió otra persona que quien lo generó, y se pidió
   avisarle, a quien lo generó le llega el aviso (campanita y celular) con el
   motivo y el enlace a esa versión. Una entrega repetida del mismo evento no
   avisa dos veces (el id del aviso es fijo por documento y versión).
   ========================================================================== */
exports.avisarDocumentoCorregido = onDocumentUpdated("documentosGenerados/{id}", async (event) => {
  const before = event.data && event.data.before ? event.data.before.data() : null;
  const after = event.data && event.data.after ? event.data.after.data() : null;
  if (!before || !after) return;
  const antes = Array.isArray(before.versiones) ? before.versiones.length : 0;
  const vs = Array.isArray(after.versiones) ? after.versiones : [];
  if (vs.length <= antes) return;
  const v = vs[vs.length - 1] || {};
  // Una versión que vuelve a generar el mismo autor no es una corrección.
  if (!after.autorUid || !v.porUid || v.porUid === after.autorUid || v.avisar === false) return;
  let autor = null;
  try {
    const u = await db.doc(`users/${after.autorUid}`).get();
    if (u.exists) autor = { uid: u.id, ...u.data() };
  } catch (e) {
    logger.warn(`avisarDocumentoCorregido ${event.params.id}: no se pudo leer al autor`, e.message);
  }
  if (!autor) return;
  const quien = String(v.porNombre || "La Dirección");
  const doc = String(after.nombre || "un documento");
  const donde = after.propiedad ? ` de ${after.propiedad}` : "";
  const motivo = String(v.motivo || "").trim();
  await crearNotificacion(
    autor,
    {
      type: "documento_corregido",
      propertyId: "",
      propertyTitle: String(after.propiedad || ""),
      userName: "Corrigieron un documento tuyo",
      userPhoto: null,
      text: `${quien} corrigió «${doc}»${donde}: ahora vale la versión ${v.n}.${motivo ? " Motivo: " + motivo : ""}`,
      url: `generar-documentos.html#registro=${event.params.id}`,
    },
    { title: "Corrigieron un documento tuyo", body: `${doc}${donde}: versión ${v.n}.${motivo ? " " + motivo : ""}` },
    `doccorr_${event.params.id}_${v.n}`
  );
});

exports.notificarCanje = onDocumentCreated("canjes/{id}", async (event) => {
  const snap = event.data;
  if (!snap) return;
  const c = snap.data();
  if (!c || c.status !== "pendiente" || c.tipo === "destacado") return;
  const adm = await getAdminUser();
  if (!adm) { await registrarLog("", "pedido de canje SIN notificar", false, `No se encontró al admin (${ADMIN_EMAIL}) en users.`); return; }
  if (adm.uid === c.agenteUid) return;
  const nombre = c.agenteNombre || "Un agente";
  const premio = c.recompensaNombre || "una recompensa";
  const puntos = Number(c.costoPuntos) || 0;
  await crearNotificacion(
    adm,
    {
      type: "canje",
      propertyId: "",
      propertyTitle: "",
      userName: `🎁 ${nombre}`,
      userPhoto: null,
      text: `${nombre} pidió canjear "${premio}" por ${ptsTxt(puntos)}. Aprobalo o rechazalo en Recompensas.`,
      url: "recompensas.html#canjes",
    },
    { title: "🎁 Pedido de canje", body: `${nombre} pidió "${premio}" (${ptsTxt(puntos)}).` },
    // Un aviso por canje: si la función se repite, no llega dos veces.
    `canje_${event.params.id}`
  );
});

exports.notificarEstadoCanje = onDocumentUpdated("canjes/{id}", async (event) => {
  const before = event.data && event.data.before ? event.data.before.data() : null;
  const after = event.data && event.data.after ? event.data.after.data() : null;
  if (!before || !after) return;
  if (before.status === after.status) return; // no cambió el estado
  if (!after.agenteUid || after.tipo === "destacado") return;

  const premio = after.recompensaNombre || after.concepto || "una recompensa";
  const puntos = Number(after.costoPuntos) || 0;
  const MENSAJES = {
    aprobado: { titulo: "✅ Canje aprobado", texto: `La Dirección aprobó tu canje de "${premio}".`, push: `Se aprobó tu canje de "${premio}".` },
    entregado: { titulo: "🎁 Canje entregado", texto: `Tu canje de "${premio}" figura como entregado. ¡Que lo disfrutes!`, push: `Tu canje de "${premio}" figura como entregado.` },
    rechazado: { titulo: "Canje rechazado", texto: `La Dirección rechazó tu canje de "${premio}". Recuperaste ${ptsTxt(puntos)}.`, push: `Se rechazó tu canje de "${premio}". Recuperaste ${ptsTxt(puntos)}.` },
  };
  const m = MENSAJES[after.status];
  if (!m) return;

  // Buscar al agente destinatario (para sus dispositivos).
  let agente = null;
  try { const u = await db.doc(`users/${after.agenteUid}`).get(); if (u.exists) agente = { uid: u.id, ...u.data() }; } catch (e) {}
  if (!agente) return;
  if (agente.uid === (await getAdminUser().then((a) => a && a.uid).catch(() => null))) return; // no auto-notificar al admin

  await crearNotificacion(
    agente,
    {
      type: "canje_estado",
      subtipo: after.status,
      propertyId: "",
      propertyTitle: "",
      userName: m.titulo,
      userPhoto: null,
      text: m.texto,
      url: "recompensas.html#miscanjes",
    },
    { title: m.titulo, body: m.push },
    `canje_${event.params.id}_${after.status}`
  );
});

// NOTA: acá vivía notificarNuevoUsuario, que escuchaba users/{uid} y avisaba de
// los registros pendientes. Hacía EXACTAMENTE lo mismo que notificarAltaAgente
// (más abajo): mismo disparador, mismo filtro de status, mismo destinatario. El
// resultado era que por cada agente que se registraba llegaban dos avisos a la
// campanita y dos push al celular.
// Se eliminó esta y quedó notificarAltaAgente, porque su tipo 'admin_pendiente'
// tiene plantilla propia en la app (ícono y botón de aprobar); 'new_user' caía en
// la plantilla genérica y salía con el avatar "?" y el texto metido en el campo
// del título de la propiedad.
// El registro en el log de diagnóstico se conservó, movido a notificarAltaAgente.

// =====================================================================
// Permisos de las funciones llamables — antes alcanzaba con tener CUALQUIER
// sesión de Firebase (incluso una cuenta pendiente o rechazada) para republicar
// o dar de baja el aviso de CUALQUIER propiedad. Ahora se exige:
//   - sesión iniciada,
//   - cuenta aprobada (o ser el admin),
//   - y ser el agente dueño de la propiedad (o el admin).
// =====================================================================
async function exigirAgente(request, p) {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const uid = request.auth.uid;
  const email = String(request.auth.token.email || "").toLowerCase();
  // Antes acá sólo pasaba el correo del CEO. Ahora pasa Dirección (CEO y COO):
  // por eso el COO puede gestionar el aviso de cualquier agente.
  const esAdmin = await esDireccion(uid, email);
  if (!esAdmin) {
    const u = await db.doc(`users/${uid}`).get();
    const d = u.exists ? u.data() : null;
    if (!d || d.status !== "approved") throw new HttpsError("permission-denied", "Tu cuenta no está aprobada.");
    if (p && p.ownerId && p.ownerId !== uid) throw new HttpsError("permission-denied", "Solo el agente dueño o la Dirección pueden gestionar este aviso.");
  }
  return { uid, esAdmin };
}

// =====================================================================
// 4) GESTIÓN del aviso desde el panel del agente (requieren login).
//    - estadoML:      estado, nivel y qué falta para mejorar la calidad.
//    - republicarML:  reactiva el aviso (o lo vuelve a crear si estaba cerrado).
//    - bajaML:        da de baja (cierra) el aviso en Mercado Libre.
// =====================================================================
exports.estadoML = onCall(async (request) => {
  const propertyId = request.data && request.data.propertyId;
  if (!propertyId) throw new HttpsError("invalid-argument", "Falta el id de la propiedad.");
  const doc = await admin.firestore().collection("properties").doc(propertyId).get();
  if (!doc.exists) throw new HttpsError("not-found", "La propiedad no existe.");
  const p = doc.data();
  await exigirAgente(request, p);
  if (!p.mlItemId) {
    // El error guardado es del ÚLTIMO intento: se antepone la fecha para que se
    // note en el modal si el mensaje es viejo (anterior a la última corrección).
    let err;
    if (p.mlError) {
      const cuando = p.mlErrorAt
        ? new Date(p.mlErrorAt).toLocaleString("es-UY", { timeZone: "America/Montevideo", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })
        : "";
      err = (cuando ? `[Último intento ${cuando}] ` : "") + resumirErrorML(safeParse(p.mlError));
    }
    // Tipos de aviso que la cuenta puede usar en la categoría de esta propiedad,
    // para que el selector del modal muestre opciones REALES (mejor esfuerzo).
    let tiposDisponibles = null;
    try {
      const token = await getValidToken();
      const cat = await getRealEstateCategory(p, token);
      if (cat) {
        const cuenta = await listingTypesCuenta(cat, token);
        if (cuenta && cuenta.length) tiposDisponibles = cuenta;
      }
    } catch (e) { /* sin token o sin categoría: el modal usa la lista fija */ }
    return { publicado: false, error: err, tiposDisponibles };
  }
  const token = await getValidToken();
  const headers = { Authorization: `Bearer ${token}` };
  let item;
  try {
    const r = await axios.get(`${API}/items/${p.mlItemId}`, { headers });
    item = r.data;
  } catch (e) {
    return { publicado: true, mlItemId: p.mlItemId, error: "No se pudo leer el aviso en Mercado Libre (puede haber sido eliminado)." };
  }
  let health = item.health != null ? item.health : null;
  let actions = [];
  try {
    const h = await axios.get(`${API}/items/${p.mlItemId}/health/actions`, { headers });
    if (h.data.health != null) health = h.data.health;
    actions = (h.data.actions || []).map((a) => a.id || a.name).filter(Boolean);
  } catch (e) { /* algunos avisos no exponen health/actions todavía */ }
  // Detalle de qué falta para subir la calidad: endpoint nuevo y agregado de ML
  // (OJO: ruta singular /item/.../performance). Trae buckets/variables con título
  // en español y estado COMPLETED/PENDING. Listamos solo lo PENDING.
  let mejoras = [];
  try {
    const perf = await axios.get(`${API}/item/${p.mlItemId}/performance`, { headers });
    const pd = perf.data || {};
    if (health == null && pd.score != null) health = pd.score / 100;
    const vistos = new Set();
    (pd.buckets || []).forEach((b) => {
      const vars = Array.isArray(b.variables) ? b.variables : [];
      const pend = vars.filter((v) => v && v.status && String(v.status).toUpperCase() !== "COMPLETED");
      if (pend.length) {
        pend.forEach((v) => {
          const titulo = String(v.title || v.key || "").trim();
          if (titulo && !vistos.has(titulo)) { vistos.add(titulo); mejoras.push({ titulo, grupo: b.title || "" }); }
        });
      } else if (!vars.length && b.status && String(b.status).toUpperCase() !== "COMPLETED") {
        const titulo = String(b.title || b.key || "").trim();
        if (titulo && !vistos.has(titulo)) { vistos.add(titulo); mejoras.push({ titulo, grupo: "" }); }
      }
    });
  } catch (e) { /* /performance puede no estar disponible para este aviso */ }
  // QUÉ FALTA DE VERDAD: comparamos los atributos que ESTA categoría de ML ofrece
  // contra los que el aviso ya tiene cargados. No depende del endpoint de calidad
  // (que en avisos gratuitos/clasificados no da detalle). Además logueamos la lista
  // COMPLETA de atributos de la categoría para alinear el formulario; esto se imprime
  // cada vez que se ABRE el modal (no hace falta publicar para verlo en los logs).
  let faltan = [];
  try {
    const catAttrs = (await axios.get(`${API}/categories/${item.category_id}/attributes`, { headers })).data || [];
    logger.info(`[CAT ${item.category_id}] (${catAttrs.length}) ` + catAttrs.map((a) => {
      const req = (a.tags && (a.tags.required ? "*" : (a.tags.conditional_required ? "?" : ""))) || "";
      const vals = (a.value_type === "list" && Array.isArray(a.values) && a.values.length) ? `{${a.values.map((v) => v.name).join("/")}}` : "";
      return `${a.id}=${a.name}[${a.value_type}]${req}${vals}`;
    }).join(" | "));
    const lleno = new Set();
    (item.attributes || []).forEach((a) => {
      const tiene = (a.value_name != null && String(a.value_name) !== "") || (a.value_id != null && String(a.value_id) !== "") || (Array.isArray(a.values) && a.values.length > 0);
      if (tiene) lleno.add(a.id);
    });
    const noVa = new Set(["OPERATION", "PROPERTY_TYPE", "ITEM_CONDITION"]);
    // Casas/terrenos sin gastos comunes: 0 es lo correcto, no lo marcamos como faltante.
    if (!(Number(p.commonExpenses) > 0)) noVa.add("MAINTENANCE_FEE");
    const reqM = [], optM = [];
    catAttrs.forEach((a) => {
      if (lleno.has(a.id) || noVa.has(a.id)) return;
      const t = a.tags || {};
      if (t.hidden || t.read_only || t.fixed) return;
      // Checkboxes (Sí/No): sin tildar significa que la propiedad NO lo tiene, no
      // que falte completarlo. Solo se reclama un booleano si ML lo exige obligatorio.
      if (a.value_type === "boolean" && !(t.required || t.conditional_required)) return;
      (t.required || t.conditional_required ? reqM : optM).push({ nombre: a.name, id: a.id });
    });
    faltan = reqM.map((x) => ({ ...x, req: true })).concat(optM.map((x) => ({ ...x, req: false })));
  } catch (e) { logger.warn(`[estadoML faltan] ${e.response ? e.response.status : e.message}`); }
  // Interacción del aviso (estadísticas de Inmuebles de ML), últimos 30 días.
  const _hasta = new Date().toISOString();
  const _desde = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const _total = (data) => {
    if (data == null) return null;
    if (typeof data === "number") return data;
    if (Array.isArray(data)) return data.reduce((s, r) => s + ((r && r.total != null) ? r.total : 0), 0);
    if (data.total != null) return data.total;
    if (data.total_visits != null) return data.total_visits;
    if (data.quantity != null) return data.quantity;
    for (const k of ["results", "visits_detail", "detail", "contacts"]) {
      if (Array.isArray(data[k])) return data[k].reduce((s, r) => s + ((r && (r.total != null ? r.total : r.quantity)) || 0), 0);
    }
    return null;
  };
  const _fetchTotal = async (intentos, etiqueta, onData) => {
    for (const it of intentos) {
      try {
        const r = await axios.get(`${API}${it.url}`, { headers, params: it.params });
        logger.info(`[metricaML ${etiqueta || ""}] ${it.url} OK ${JSON.stringify(r.data).slice(0, 250)}`);
        const t = _total(r.data);
        if (t != null) { if (onData) { try { onData(r.data); } catch (e) { } } return t; }
      } catch (e) {
        const _st = e.response ? e.response.status : "";
        const _body = e.response && e.response.data ? JSON.stringify(e.response.data).slice(0, 220) : String(e.message || "").slice(0, 120);
        logger.warn(`[metricaML ${etiqueta || ""}] ${it.url} ERR ${_st} ${_body}`);
      }
    }
    return null;
  };
  let _visSerie = null;
  const visitas = await _fetchTotal([
    { url: `/items/${p.mlItemId}/visits/time_window`, params: { last: 30, unit: "day" } },
  ], "visitas", (data) => {
    if (data && Array.isArray(data.results)) {
      _visSerie = data.results.map((r) => ({ date: r.date, total: Number(r.total) || 0 }));
    }
  });
  const _pregTotal = await _fetchTotal([
    { url: `/items/${p.mlItemId}/contacts/questions`, params: { date_from: _desde, date_to: _hasta } },
    { url: `/items/${p.mlItemId}/contacts/questions/time_window`, params: { last: 30, unit: "day" } },
  ], "preguntas");
  const preguntas = _pregTotal != null ? { total: _pregTotal, sinResponder: null } : null;
  const contactosWa = await _fetchTotal([
    { url: `/items/${p.mlItemId}/contacts/whatsapp`, params: { date_from: _desde, date_to: _hasta } },
    { url: `/items/${p.mlItemId}/contacts/whatsapp/time_window`, params: { last: 30, unit: "day" } },
    { url: `/items/contacts/whatsapp/time_window`, params: { ids: p.mlItemId, last: 30, unit: "day" } },
  ], "whatsapp");
  // Se guarda en la propiedad para que la grilla pueda mostrarla sin pegarle a la
  // API de Mercado Libre por cada tarjeta. Se hace sin await a propósito: si la
  // escritura falla, el modal igual tiene que responder.
  // El estado del aviso y su vencimiento también: la tarjeta los muestra sin
  // consultar a Mercado Libre. Solo se escribe lo que cambió.
  const cacheML = {};
  if (health != null) { cacheML.mlHealth = health; cacheML.mlHealthAt = new Date().toISOString(); }
  if (item.status && item.status !== p.mlStatus) cacheML.mlStatus = item.status;
  if (item.stop_time && item.stop_time !== p.mlVence) cacheML.mlVence = item.stop_time;
  if (Object.keys(cacheML).length) {
    admin.firestore().collection("properties").doc(propertyId)
      .update(cacheML)
      .catch((e) => logger.warn("No se pudo cachear la salud ML:", e.message));
  }
  return {
    publicado: true,
    mlItemId: p.mlItemId,
    status: item.status,
    subStatus: item.sub_status || [],
    // Solo si ML dice que falta cupo: cuánto cupo queda y qué lo está ocupando.
    cupo: (item.sub_status || []).includes("pack_quota_pending") ? await diagnosticoCupoML(item, headers) : null,
    listingType: item.listing_type_id || "",
    permalink: item.permalink || p.mlPermalink || "",
    health,
    actions,
    mejoras,
    faltan,
    visitas: visitas,
    visitasSerie: _visSerie,
    preguntas: preguntas,
    contactosWhatsapp: contactosWa,
    // Lo que ve el cliente en Mercado Libre, para compararlo con la ficha.
    vence: item.stop_time || null,
    precio: item.price != null ? Number(item.price) : null,
    moneda: item.currency_id || null,
    fotos: Array.isArray(item.pictures) ? item.pictures.length : null,
    titulo: item.title || null,
  };
});

/* Por qué ML dice que no hay cupo (pack_quota_pending) si el plan es grande.
   Mejor esfuerzo, cada parte por separado:
   - tipos: lo que ML informa que queda libre por tipo de aviso en esta
     categoría (el plan reparte el cupo por tipo: Plata, Oro...).
   - activos / pausados: avisos de la cuenta en cada estado. Los pausados
     también pueden ocupar lugar del plan.
   - sinCRM: avisos activos o pausados en ML que ninguna propiedad del CRM
     tiene vinculados (duplicados viejos, impagos abandonados, cargados a mano).
     Son los primeros candidatos a finalizar para liberar lugar. */
async function diagnosticoCupoML(item, headers) {
  const out = { tipos: null, activos: null, pausados: null, sinCRM: null, sinCRMIds: [] };
  let userId = null;
  try { userId = ((await TOKENS_DOC.get()).data() || {}).user_id || null; } catch (e) { /* sin user_id */ }
  if (!userId) return out;
  try {
    const r = await axios.get(`${API}/users/${userId}/available_listing_types?category_id=${item.category_id}`, { headers });
    const lista = (r.data && r.data.available) || (Array.isArray(r.data) ? r.data : []);
    out.tipos = lista.filter((x) => x && x.id).map((x) => ({ id: x.id, nombre: x.name || x.id, libres: x.remaining_listings != null ? Number(x.remaining_listings) : null }));
  } catch (e) { logger.warn("[cupoML tipos]", e.response?.data || e.message); }
  const idsVivos = [];
  for (const st of ["active", "paused"]) {
    try {
      let offset = 0, total = 0;
      do {
        const r = await axios.get(`${API}/users/${userId}/items/search`, { headers, params: { status: st, limit: 100, offset } });
        total = Number((r.data.paging || {}).total) || 0;
        (r.data.results || []).forEach((id) => idsVivos.push(id));
        offset += 100;
      } while (offset < total && offset < 1000);
      out[st === "active" ? "activos" : "pausados"] = total;
    } catch (e) { logger.warn(`[cupoML ${st}]`, e.response?.data || e.message); }
  }
  if (idsVivos.length) {
    try {
      const vinculados = new Set();
      const snap = await db.collection("properties").select("mlItemId").get();
      snap.forEach((d) => { const m = d.get("mlItemId"); if (m) vinculados.add(String(m)); });
      const sueltos = idsVivos.filter((id) => !vinculados.has(String(id)));
      out.sinCRM = sueltos.length;
      out.sinCRMIds = sueltos.slice(0, 30);
    } catch (e) { logger.warn("[cupoML sinCRM]", e.message); }
  }
  logger.info(`[cupoML] ${item.id} ${JSON.stringify(out)}`);
  return out;
}

// Intenta parsear el mlError guardado (suele ser JSON de ML en texto).
function safeParse(s) {
  try { return JSON.parse(s); } catch (e) { return s; }
}

exports.republicarML = onCall(async (request) => {
  const propertyId = request.data && request.data.propertyId;
  if (!propertyId) throw new HttpsError("invalid-argument", "Falta el id de la propiedad.");
  // Tipo de aviso elegido A MANO por el agente en el modal (opcional).
  const ltRaw = request.data && request.data.listingType;
  const listingType = TIPOS_AVISO_VALIDOS.includes(ltRaw) ? ltRaw : null;
  const ref = admin.firestore().collection("properties").doc(propertyId);
  const doc = await ref.get();
  if (!doc.exists) throw new HttpsError("not-found", "La propiedad no existe.");
  const p = doc.data();
  const { esAdmin } = await exigirAgente(request, p);
  // "Publicar uno nuevo" (solo Dirección): para un aviso que ML dejó trabado
  // esperando cupo (pack_quota_pending) y que no deja ni reactivar ni cerrar.
  const nuevo = !!(request.data && request.data.nuevo);
  const token = await getValidToken();
  const headers = { Authorization: `Bearer ${token}`, "content-type": "application/json" };
  // Si ya hay aviso, decidir según su estado y el tipo elegido.
  if (p.mlItemId) {
    let recrear = false;
    try {
      const r = await axios.get(`${API}/items/${p.mlItemId}`, { headers });
      const st = r.data.status;
      const tipoActual = r.data.listing_type_id;
      if (st === "closed") {
        recrear = true; // se recrea más abajo
      } else if (nuevo && (r.data.sub_status || []).includes("pack_quota_pending")) {
        if (!esAdmin) throw new HttpsError("permission-denied", "Publicar un aviso nuevo en lugar del trabado lo hace la Dirección.");
        // El trabado queda anotado como abandonado: así el rescate por SKU no lo
        // vuelve a adoptar y queda registro por si ML lo activa más adelante
        // (en ese caso hay que finalizarlo a mano para no tener dos).
        await ref.update({
          mlAbandonados: admin.firestore.FieldValue.arrayUnion(p.mlItemId),
          mlTrabados: admin.firestore.FieldValue.arrayUnion(p.mlItemId),
        });
        await registrarLog(propertyId, "aviso trabado (pack_quota_pending) reemplazado por uno nuevo", true, p.mlItemId);
        recrear = true;
      } else if (listingType && listingType !== tipoActual) {
        // El agente eligió OTRO tipo de aviso: se cierra (o elimina, si está
        // impago) el actual y se crea uno nuevo con el tipo elegido.
        const cierre = await cerrarAvisoEnML(p.mlItemId, headers);
        if (cierre.ok) {
          await registrarLog(propertyId, "baja para cambiar tipo de aviso", true, `${p.mlItemId}: ${tipoActual} -> ${listingType}${cierre.eliminado ? " (impago eliminado)" : ""}`);
        } else if (cierre.impago) {
          await ref.update({ mlAbandonados: admin.firestore.FieldValue.arrayUnion(p.mlItemId) });
          await registrarLog(propertyId, "baja para cambiar tipo de aviso (impago abandonado)", true, p.mlItemId);
        } else {
          const d2 = cierre.error && (cierre.error.response?.data || cierre.error.message);
          throw new HttpsError("internal", "No se pudo cerrar el aviso actual para cambiar el tipo: " + resumirErrorML(d2));
        }
        recrear = true;
      } else if (st === "paused") {
        // Si ML no deja reactivarlo (lo pausó Mercado Libre: cupo, moderación,
        // pago...), se avisa el motivo. ANTES el error caía en el catch de abajo,
        // que lo tomaba como "no se pudo leer" y desvinculaba el aviso para crear
        // otro nuevo: un duplicado (y, si es de pago, otro cobro).
        try {
          await axios.put(`${API}/items/${p.mlItemId}`, { status: "active" }, { headers });
        } catch (e2) {
          const det = e2.response?.data || e2.message;
          const porQue = explicarSubStatusML(r.data.sub_status);
          await registrarLog(propertyId, "republicar (reactivar)", false, `${p.mlItemId} sub_status=${JSON.stringify(r.data.sub_status || [])} ${resumirErrorML(det)}`);
          throw new HttpsError("failed-precondition",
            (porQue || "Mercado Libre no dejó reactivar el aviso.") + " Hay que resolverlo en Mercado Libre. [ML: " + resumirErrorML(det) + "]");
        }
        await ref.update({ mlStatus: "active" });
        await registrarLog(propertyId, "republicar (reactivado)", true, p.mlItemId);
        return { ok: true, reactivado: true, mlItemId: p.mlItemId, permalink: r.data.permalink || "" };
      } else {
        // active, payment_required, under_review...: el aviso YA existe con ese
        // mismo tipo; no se recrea (evita duplicados).
        await ref.update({ mlStatus: st });
        return { ok: true, yaExiste: true, status: st, mlItemId: p.mlItemId, permalink: r.data.permalink || "" };
      }
    } catch (e) { if (e instanceof HttpsError) throw e; recrear = true; /* no se pudo leer; se recrea */ }
    if (recrear) {
      await ref.update({
        mlItemId: admin.firestore.FieldValue.delete(),
        mlStatus: admin.firestore.FieldValue.delete(),
        mlPermalink: admin.firestore.FieldValue.delete(),
      });
    }
  }
  // Crear el aviso, pasando por el MISMO candado que la publicación automática
  // (un doble clic en el botón ya no puede crear dos avisos).
  const res = await crearAvisoML(ref, propertyId, { mlRepublishedAt: new Date().toISOString() }, { listingType });
  if (res.ok) return { ok: true, recreado: true, mlItemId: res.mlItemId, permalink: res.permalink };
  if (res.omitido) throw new HttpsError("failed-precondition", "La propiedad no está Disponible o ya hay una publicación en curso.");
  throw new HttpsError("internal", res.error || "No se pudo republicar.");
});


// =====================================================================
// TRASPASO DE CARTERA — mueve todo lo de un agente a otro.
// ---------------------------------------------------------------------
// Cuando un agente deja la agencia no alcanza con reasignar en el CRM: el
// teléfono del aviso de Mercado Libre se graba DENTRO del aviso al publicarlo,
// así que los avisos ya publicados seguirían mostrando el número del que se
// fue. Por eso, además de reasignar, acá se empuja a ML el contacto nuevo de
// cada aviso vivo.
// InfoCasas y el propio CRM no necesitan nada: leen el dueño en cada consulta.
// Lo usan el traspaso de Equipo y la baja de un agente (eliminarAgente), que
// ya no deja nada a nombre de una cuenta que no existe.
// =====================================================================

// Hoy en Uruguay (AAAA-MM-DD), el mismo formato con que la agenda guarda la fecha.
function hoyUruguay() {
  try { return new Date().toLocaleDateString("en-CA", { timeZone: "America/Montevideo" }); }
  catch (e) { return new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10); }
}

// Pasa a `aUid` lo que está a nombre de `deUid`.
//   quiere: { propiedades, clientes, gestiones, agenda } — qué se mueve.
//   op.de / op.a: perfiles de origen y destino (op.de vacío si la cuenta del que
//   se fue ya no existe: cartera huérfana; el nombre sale entonces de lo que movió).
//   op.limpiar: además, sacarlo de donde figura como ayudante en lo ajeno. Solo
//   en la baja: si sigue en la agencia, esos lugares siguen siendo suyos.
async function moverCartera(actor, deUid, aUid, quiere, op) {
  // Una sola mudanza por cartera a la vez: si el panel se reintenta mientras la
  // primera sigue andando (con muchos avisos puede tardar minutos), dos traspasos
  // de lo mismo a destinos distintos se pisarían documento por documento.
  const soltar = await tomarCandadoCartera(deUid);
  try {
    return await moverCarteraSinCandado(actor, deUid, aUid, quiere, op);
  } finally {
    await soltar();
  }
}

// El candado vence solo a los 6 minutos (la función corta a los 5): si algo
// se colgó, no queda trabado para siempre.
async function tomarCandadoCartera(deUid) {
  const ref = db.collection("traspasosEnCurso").doc(String(deUid));
  const ahora = Date.now();
  await db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    if (s.exists && ahora - (Number(s.data().t) || 0) < 6 * 60 * 1000) {
      throw new HttpsError("aborted", "Esa cartera ya se está pasando a otro agente. Esperá un momento a que termine.");
    }
    tx.set(ref, { t: ahora, fecha: new Date(ahora).toISOString() });
  });
  return async () => { try { await ref.delete(); } catch (e) { /* vence solo */ } };
}

async function moverCarteraSinCandado(actor, deUid, aUid, quiere, op) {
  op = op || {};
  const de = op.de || {};
  const a = op.a || {};
  const FV = admin.firestore.FieldValue;
  const aNombre = a.name || a.email || "Agente";
  let deNombre = de.name || de.email || "";
  const por = actor.email || actor.nombre || "";
  const motivo = op.motivo || "traspaso de cartera";
  const ahora = new Date().toISOString();
  // Registro del traspaso en cada cosa movida: de quién era, a quién pasó y
  // quién lo hizo. El Desempeño le sigue contando la captación a quien la cargó.
  const registro = (nombreViejo) => ({
    de: deUid, deNombre: deNombre || nombreViejo || "", a: aUid, aNombre, fecha: ahora, por, motivo,
  });
  const resumen = { propiedades: 0, clientes: 0, gestiones: 0, agenda: 0, avisosActualizados: 0, avisosConError: [] };

  // ---- Propiedades ----
  const propsConAviso = [];
  if (quiere.propiedades) {
    const q = await db.collection("properties").where("ownerId", "==", deUid).get();
    for (const doc of q.docs) {
      const p = doc.data();
      if (!deNombre && p.ownerName) deNombre = p.ownerName;
      const agentes = Array.isArray(p.agents) ? p.agents.filter((x) => x !== deUid) : [];
      if (!agentes.includes(aUid)) agentes.push(aUid);
      await doc.ref.update({
        ownerId: aUid,
        ownerName: aNombre,
        agents: agentes,
        // El WhatsApp propio de la propiedad pisa al del perfil: si queda el del
        // agente que se fue, el traspaso no serviría de nada.
        ownerWhatsapp: FV.delete(),
        traspasoAt: ahora,
        updatedAt: ahora,
        traspasos: FV.arrayUnion(registro(p.ownerName)),
      });
      resumen.propiedades++;
      if (p.mlItemId) propsConAviso.push({ id: doc.id, mlItemId: p.mlItemId });
    }
  }

  // ---- Clientes ----
  if (quiere.clientes) {
    const q = await db.collection("clients").where("createdBy", "==", deUid).get();
    for (const doc of q.docs) {
      const c = doc.data();
      if (!deNombre && c.createdByName) deNombre = c.createdByName;
      const lista = (Array.isArray(c.enLista) ? c.enLista : []).filter((x) => x && x.uid !== deUid && x.uid !== aUid);
      lista.push({ uid: aUid, nombre: aNombre, desde: ahora });
      const cambios = {
        createdBy: aUid,
        createdByName: aNombre,
        enLista: lista,
        updatedAt: ahora,
        traspasos: FV.arrayUnion(registro(c.createdByName)),
      };
      // Los que entraron por un portal guardan el agente en dos campos más.
      if (c.agentId === deUid) cambios.agentId = aUid;
      if (c.ownerId === deUid) { cambios.ownerId = aUid; cambios.ownerName = aNombre; }
      await doc.ref.update(cambios);
      resumen.clientes++;
    }
  }

  // ---- Gestiones ----
  if (quiere.gestiones) {
    // La gestión guarda el agente en varios campos y la tarjeta del CRM muestra
    // agentName: si solo se cambia createdBy, en pantalla sigue figurando el que
    // se fue. Se buscan por los tres campos porque no todas las gestiones viejas
    // tienen agentId.
    const vistos = new Set();
    for (const campo of ["createdBy", "agentId", "ownerId"]) {
      const q = await db.collection("gestiones").where(campo, "==", deUid).get();
      for (const doc of q.docs) {
        if (vistos.has(doc.id)) continue;
        vistos.add(doc.id);
        await doc.ref.update({
          createdBy: aUid, createdByName: aNombre,
          agentId: aUid, agentName: aNombre, ownerId: aUid,
          updatedAt: ahora,
        });
        resumen.gestiones++;
      }
    }
  }

  // ---- Agenda: lo que tenía por delante ----
  // Las visitas y reuniones ya agendadas no pueden quedar en el calendario de
  // alguien que no las va a atender. Lo pasado queda como historia de quien lo
  // hizo. Los recordatorios se vuelven a mandar, ahora al que la recibe.
  if (quiere.agenda) {
    const hoy = hoyUruguay();
    const q = await db.collection("visits").where("userId", "==", deUid).get();
    for (const doc of q.docs) {
      const v = doc.data();
      if (!v.date || String(v.date) < hoy) continue;
      await doc.ref.update({
        userId: aUid,
        updatedAt: ahora,
        reminded24h: false,
        reminded2h: false,
        traspaso: { de: deUid, deNombre: deNombre || "", fecha: ahora },
      });
      resumen.agenda++;
    }
  }

  // ---- Lo ajeno donde figuraba (solo en la baja) ----
  if (op.limpiar) resumen.rastros = await limpiarRastros(deUid);

  // ---- Mercado Libre: contacto nuevo en cada aviso vivo ----
  if (propsConAviso.length) {
    let token = null;
    try { token = await getValidToken(); }
    catch (e) { logger.warn("moverCartera: sin token de ML —", e.message); }
    if (token) {
      const headers = { Authorization: `Bearer ${token}` };
      for (const item of propsConAviso) {
        try {
          const doc = await db.collection("properties").doc(item.id).get();
          const contacto = await buildSellerContact(doc.data());
          await axios.put(`${API}/items/${item.mlItemId}`, { seller_contact: contacto }, { headers });
          resumen.avisosActualizados++;
        } catch (e) {
          const detalle = (e.response && e.response.data && (e.response.data.message || e.response.data.error)) || e.message;
          resumen.avisosConError.push({ itemId: item.mlItemId, error: String(detalle).slice(0, 120) });
          logger.warn(`moverCartera: no se pudo actualizar ${item.mlItemId} —`, detalle);
        }
      }
    } else {
      resumen.avisosConError.push({ itemId: "-", error: "No hay conexión con Mercado Libre" });
    }
  }

  // ---- Registro del traspaso (si se movió algo) ----
  if (resumen.propiedades + resumen.clientes + resumen.gestiones + resumen.agenda > 0) {
    await db.collection("traspasos").add({
      de: deUid, deNombre: deNombre || "", a: aUid, aNombre,
      por, fecha: ahora, motivo, resumen,
    });
  }

  logger.info(`Traspaso ${deNombre || deUid} -> ${aNombre} (${motivo}): ${resumen.propiedades} propiedades, ${resumen.clientes} clientes, ${resumen.gestiones} gestiones, ${resumen.agenda} eventos, ${resumen.avisosActualizados} avisos actualizados`);
  return resumen;
}

// Saca a un agente que se va de lo AJENO donde figura: co-agente de propiedades
// de otros y "también lo trabajan" de clientes de otros. Sin esto, su nombre
// seguía apareciendo en fichas de clientes después de borrado.
async function limpiarRastros(uid) {
  const FV = admin.firestore.FieldValue;
  let n = 0;
  const qa = await db.collection("properties").where("agents", "array-contains", uid).get();
  for (const doc of qa.docs) {
    await doc.ref.update({ agents: FV.arrayRemove(uid) });
    n++;
  }
  // enLista guarda objetos ({ uid, nombre, desde }): no se puede consultar por
  // uid, así que se recorre. Pasa una sola vez, al borrar una cuenta.
  const qc = await db.collection("clients").get();
  for (const doc of qc.docs) {
    const l = doc.data().enLista;
    if (!Array.isArray(l) || !l.some((x) => x && x.uid === uid)) continue;
    await doc.ref.update({ enLista: l.filter((x) => !(x && x.uid === uid)) });
    n++;
  }
  return n;
}

// ¿Qué tiene todavía a su nombre? Solo interesa si hay algo (limit 1): es el
// control que impide borrar una cuenta y dejar su cartera a nombre de nadie.
async function carteraPendiente(uid) {
  const hay = async (q) => !(await q.limit(1).get()).empty;
  const r = {
    propiedades: await hay(db.collection("properties").where("ownerId", "==", uid)),
    clientes: await hay(db.collection("clients").where("createdBy", "==", uid)),
    gestiones: false,
    agenda: false,
  };
  for (const campo of ["createdBy", "agentId", "ownerId"]) {
    if (r.gestiones) break;
    r.gestiones = await hay(db.collection("gestiones").where(campo, "==", uid));
  }
  const hoy = hoyUruguay();
  const vs = await db.collection("visits").where("userId", "==", uid).get();
  r.agenda = vs.docs.some((d) => String(d.data().date || "") >= hoy);
  return r;
}

// Hasta 5 minutos: con muchos avisos publicados, cada uno se actualiza en
// Mercado Libre por separado y el minuto de siempre no alcanzaba.
exports.traspasarCartera = onCall({ timeoutSeconds: 300 }, async (request) => {
  // Dirección (CEO y COO). La COO no mueve la cartera de alguien de su rango o
  // superior: la regla se aplica acá, no solo escondiendo el botón del panel.
  const actor = await exigirDireccion(request, "Solo la Dirección puede traspasar una cartera.");

  const { deUid, aUid, mueve } = request.data || {};
  if (!deUid || !aUid) throw new HttpsError("invalid-argument", "Faltan los agentes.");
  if (deUid === aUid) throw new HttpsError("invalid-argument", "El origen y el destino son el mismo agente.");
  // La agenda solo se mueve si se pide: un panel viejo (sin esa opción) no la toca.
  const quiere = Object.assign({ propiedades: true, clientes: true, gestiones: true, agenda: false }, mueve || {});

  const [deSnap, aSnap] = await Promise.all([
    db.collection("users").doc(deUid).get(),
    db.collection("users").doc(aUid).get(),
  ]);
  if (!aSnap.exists) throw new HttpsError("not-found", "El agente destino no existe.");
  const de = deSnap.exists ? deSnap.data() : {};
  const a = aSnap.data();
  // Si la cuenta de origen ya no existe (se borró antes de que la baja obligara
  // a pasar la cartera), su cartera quedó huérfana y hay que poder repartirla.
  if (!puedeAdministrarA(actor, deUid, deSnap.exists ? de : null)) {
    throw new HttpsError("permission-denied", "No podés mover la cartera de alguien de tu mismo rango o superior.");
  }
  if (!destinoValido(a)) throw new HttpsError("failed-precondition", "El agente destino no tiene la cuenta aprobada.");

  // Si su cuenta ya no existe, además se lo saca de lo ajeno donde figuraba
  // (co-agente, "también lo trabajan"), como hace la baja de ahora.
  return await moverCartera(actor, deUid, aUid, quiere, {
    de, a, motivo: deSnap.exists ? "traspaso de cartera" : "cartera de un agente eliminado",
    limpiar: !deSnap.exists,
  });
});


// =====================================================================
// TRASPASO DE PROPIEDADES SUELTAS — mismo criterio que el traspaso de cartera,
// pero para un puñado de propiedades elegidas (por ejemplo, las de un cliente
// que se reasigna). Actualiza el dueño, limpia el WhatsApp propio y empuja a
// Mercado Libre el contacto nuevo de cada aviso vivo.
// =====================================================================
exports.traspasarPropiedades = onCall(async (request) => {
  const actor = await exigirDireccion(request, "Solo la Dirección puede traspasar propiedades.");

  const { propertyIds, aUid, soloDe } = request.data || {};
  if (!Array.isArray(propertyIds) || !propertyIds.length) throw new HttpsError("invalid-argument", "No se indicaron propiedades.");
  if (!aUid) throw new HttpsError("invalid-argument", "Falta el agente destino.");

  const aSnap = await db.collection("users").doc(aUid).get();
  if (!aSnap.exists) throw new HttpsError("not-found", "El agente destino no existe.");
  if (!destinoValido(aSnap.data())) throw new HttpsError("failed-precondition", "El agente destino no tiene la cuenta aprobada.");
  const aNombre = aSnap.data().name || aSnap.data().email || "Agente";
  const ahora = new Date().toISOString();
  const resumen = { propiedades: 0, omitidas: 0, bloqueadas: 0, avisosActualizados: 0, avisosConError: [] };

  // La COO mueve lo suyo y lo de quien está por debajo de ella; lo del CEO no.
  // El CEO mueve todo, como siempre.
  const duenos = new Map();
  async function puedeMoverDe(ownerUid) {
    if (actor.esCEO || !ownerUid || ownerUid === actor.uid) return true;
    if (!duenos.has(ownerUid)) {
      let u = null;
      try {
        const s = await db.collection("users").doc(ownerUid).get();
        u = s.exists ? s.data() : null;
      } catch (e) {
        u = { rank: "ceo" };   // si no se pudo leer, no se concede
      }
      duenos.set(ownerUid, u);
    }
    return puedeAdministrarA(actor, ownerUid, duenos.get(ownerUid));
  }

  let token = null;
  try { token = await getValidToken(); } catch (e) { logger.warn("traspasarPropiedades: sin token de ML —", e.message); }
  const headers = token ? { Authorization: `Bearer ${token}` } : null;

  for (const pid of propertyIds) {
    const ref = db.collection("properties").doc(String(pid));
    const doc = await ref.get();
    if (!doc.exists) continue;
    const p = doc.data();
    if (p.ownerId === aUid) continue;            // ya es de ese agente
    // Un cliente puede tener varias propiedades con distintos agentes. Si se
    // indica de quién se está traspasando, no se tocan las de los demás.
    if (soloDe && p.ownerId !== soloDe) { resumen.omitidas = (resumen.omitidas || 0) + 1; continue; }
    if (!(await puedeMoverDe(p.ownerId))) { resumen.bloqueadas++; continue; }
    const agentes = Array.isArray(p.agents) ? p.agents.filter((x) => x !== p.ownerId) : [];
    if (!agentes.includes(aUid)) agentes.push(aUid);
    await ref.update({
      ownerId: aUid, ownerName: aNombre, agents: agentes,
      ownerWhatsapp: admin.firestore.FieldValue.delete(),
      traspasoAt: ahora, updatedAt: ahora,
      // De quién era: el Desempeño le sigue contando la captación a quien la
      // cargó, no al que la recibió.
      traspasos: admin.firestore.FieldValue.arrayUnion({
        de: p.ownerId || null, deNombre: p.ownerName || "", a: aUid, aNombre,
        fecha: ahora, por: actor.email || actor.nombre || "", motivo: "traspaso de propiedades",
      }),
    });
    resumen.propiedades++;

    if (p.mlItemId && headers) {
      try {
        const fresco = await ref.get();
        const contacto = await buildSellerContact(fresco.data());
        await axios.put(`${API}/items/${p.mlItemId}`, { seller_contact: contacto }, { headers });
        resumen.avisosActualizados++;
      } catch (e) {
        const detalle = (e.response && e.response.data && (e.response.data.message || e.response.data.error)) || e.message;
        resumen.avisosConError.push({ itemId: p.mlItemId, error: String(detalle).slice(0, 120) });
      }
    } else if (p.mlItemId) {
      resumen.avisosConError.push({ itemId: p.mlItemId, error: "No hay conexión con Mercado Libre" });
    }
  }

  logger.info(`Traspaso de ${resumen.propiedades} propiedades a ${aNombre}, ${resumen.avisosActualizados} avisos actualizados`);
  return resumen;
});

exports.bajaML = onCall(async (request) => {
  const propertyId = request.data && request.data.propertyId;
  if (!propertyId) throw new HttpsError("invalid-argument", "Falta el id de la propiedad.");
  const ref = admin.firestore().collection("properties").doc(propertyId);
  const doc = await ref.get();
  if (!doc.exists) throw new HttpsError("not-found", "La propiedad no existe.");
  const p = doc.data();
  // SOLO ADMIN. La baja manual es irreversible en ML (el aviso no se reabre: hay
  // que crear uno nuevo, y si es de pago se vuelve a cobrar) y no toca el estado
  // de la propiedad en el CRM, así que dejaría el aviso muerto en ML con la
  // propiedad figurando "Disponible" acá y en el feed de InfoCasas. El camino del
  // agente es cerrar la gestión del cliente: el espejo de estado (ML_STATUS_MAP)
  // baja el aviso solo y queda registrado el motivo. Se valida en el backend
  // además de en la UI: el botón oculto no alcanza si alguien llama la función.
  const { esAdmin } = await exigirAgente(request, p);
  if (!esAdmin) {
    throw new HttpsError(
      "permission-denied",
      "La baja de un aviso la hace el administrador. Para sacar esta propiedad de circulación, cerrá su gestión en Clientes (Cerrado / Cerró por afuera / Perdido).",
    );
  }
  if (!p.mlItemId) throw new HttpsError("failed-precondition", "Esta propiedad no está publicada en Mercado Libre.");
  const token = await getValidToken();
  const headers = { Authorization: `Bearer ${token}`, "content-type": "application/json" };
  const cierre = await cerrarAvisoEnML(p.mlItemId, headers);
  if (cierre.ok && cierre.eliminado) {
    // Impago eliminado: ya no existe en ML; la propiedad queda libre para republicar.
    await ref.update({
      mlItemId: admin.firestore.FieldValue.delete(),
      mlStatus: admin.firestore.FieldValue.delete(),
      mlPermalink: admin.firestore.FieldValue.delete(),
      mlBajaAt: new Date().toISOString(),
    });
    await registrarLog(propertyId, "baja (impago eliminado)", true, p.mlItemId);
    return { ok: true, eliminado: true };
  }
  if (cierre.ok) {
    await ref.update({ mlStatus: "closed", mlBajaAt: new Date().toISOString() });
    await registrarLog(propertyId, "baja manual", true, p.mlItemId);
    return { ok: true };
  }
  if (cierre.impago) {
    // Ni cerrar ni eliminar lo dejó ML: se abandona. Los avisos impagos se
    // descartan solos al vencer, sin costo. Queda anotado para que el rescate
    // no lo readopte, y la propiedad queda libre al instante.
    await ref.update({
      mlItemId: admin.firestore.FieldValue.delete(),
      mlStatus: admin.firestore.FieldValue.delete(),
      mlPermalink: admin.firestore.FieldValue.delete(),
      mlAbandonados: admin.firestore.FieldValue.arrayUnion(p.mlItemId),
      mlBajaAt: new Date().toISOString(),
    });
    await registrarLog(propertyId, "baja (impago abandonado)", true, `${p.mlItemId}: ML lo descarta solo al vencer, sin costo`);
    return { ok: true, abandonado: true };
  }
  const detail = cierre.error && (cierre.error.response?.data || cierre.error.message);
  logger.error(`Error dando de baja ${propertyId}:`, JSON.stringify(detail));
  // Si ML tiene el aviso bloqueado (sub_status), ese es el motivo real del
  // "Validation error": se agrega para que se entienda qué hacer.
  let porQue = "";
  try { porQue = explicarSubStatusML(((await axios.get(`${API}/items/${p.mlItemId}`, { headers })).data || {}).sub_status); } catch (e) { /* sin motivo extra */ }
  await registrarLog(propertyId, "baja manual", false, (porQue ? porQue + " " : "") + resumirErrorML(detail));
  throw new HttpsError("internal", (porQue ? porQue + " " : "") + resumirErrorML(detail));
});

// ============================================================
// PEDIDO DE BAJA (el agente pide, el admin decide)
// ------------------------------------------------------------
// El agente no da de baja: la PIDE. El pedido le llega al admin a la campanita
// (con push) usando la MISMA notificación que el flujo automático de "cerró por
// afuera", así el admin resuelve todo desde un solo lugar y con los dos botones
// que ya conoce: Despublicar / Mantener publicada.
//
// Mientras tanto la propiedad NO se toca: sigue publicada hasta que el admin
// decida. Es la misma regla de siempre — lo publicado se asume con permiso.
// ============================================================
exports.pedirBajaPropiedad = onCall(async (request) => {
  const propertyId = request.data && request.data.propertyId;
  if (!propertyId) throw new HttpsError("invalid-argument", "Falta el id de la propiedad.");
  const motivo = String((request.data && request.data.motivo) || "").trim().slice(0, 300);
  const ref = db.collection("properties").doc(propertyId);
  const doc = await ref.get();
  if (!doc.exists) throw new HttpsError("not-found", "La propiedad no existe.");
  const p = doc.data();
  const { uid } = await exigirAgente(request, p); // agente dueño del aviso, o admin
  if (p.despubPendiente === true) {
    throw new HttpsError("already-exists", "Ya hay un pedido de baja esperando la decisión del administrador.");
  }
  if (p.status === "archived") throw new HttpsError("failed-precondition", "Esta propiedad ya está dada de baja.");

  let quien = "Un agente";
  let perfil = null;
  try {
    const u = await db.doc(`users/${uid}`).get();
    if (u.exists) { perfil = u.data(); quien = perfil.name || perfil.email || quien; }
  } catch (e) { logger.warn("pedirBajaPropiedad: no se pudo leer el nombre del agente:", e.message); }

  const titulo = p.title || "sin título";

  // Administración y los Agentes Asociados no necesitan aprobación: cuando dan de
  // baja UNA DE SUS propiedades
  // (exigirAgente ya verificó que es la dueña), se despublica al instante, igual
  // que si la Dirección hubiera tocado "Despublicar" en la campanita. El espejo de
  // estado la baja de Mercado Libre y los feeds de los portales la excluyen.
  // Los demás agentes siguen pidiendo la baja como siempre.
  if (perfil && perfil.status === "approved" && ["administracion", RANGO_ASOCIADO].includes(perfil.rank) && p.ownerId === uid) {
    const ahora = new Date().toISOString();
    await ref.update({
      status: "archived",
      archivedAt: ahora,
      updatedAt: ahora,
      despubResolucion: { resultado: "despublicada", por: quien, uid, at: ahora, sinAprobacion: true },
      motivoBaja: "pedido_agente",
      motivoBajaTexto: motivo ? `${quien}: ${motivo}` : `${quien} la dio de baja`,
    });
    logger.info(`[baja directa] ${propertyId}: ${quien} (${perfil.rank})${motivo ? ` — ${motivo}` : ""}`);
    return { ok: true, despublicada: true };
  }

  const adm = await getAdminUser();
  if (!adm) throw new HttpsError("failed-precondition", "No se encontró al administrador para avisarle. Avisale por otra vía.");

  await notificarDireccion({
    type: "despublicar_confirmar",
    propertyId,
    propertyTitle: titulo,
    userName: "Pedido de baja",
    userPhoto: null,
    text: `${quien} pide dar de baja "${titulo}"${motivo ? `. Motivo: ${motivo}` : "."} Confirmá si hay que despublicarla o mantenerla.`,
  }, {
    title: "🏠 Un agente pide dar de baja",
    body: `${titulo} — ${quien}`,
  });

  // statusPrevioDespub se guarda aunque el estado no cambie: es lo que lee
  // "Mantener publicada" para restaurar. Sin esto, una propiedad Reservada
  // volvería como Disponible al rechazarse el pedido.
  await ref.update({
    despubPendiente: true,
    statusPrevioDespub: p.status || "available",
    bajaSolicitadaPor: quien,
    bajaSolicitadaUid: uid,
    bajaSolicitadaAt: new Date().toISOString(),
    bajaSolicitadaMotivo: motivo || null,
  });
  logger.info(`[pedido de baja] ${propertyId}: ${quien}${motivo ? ` — ${motivo}` : ""}`);
  return { ok: true };
});

// El agente que pidió la baja tiene derecho a una respuesta. Cuando el admin
// resuelve (despubPendiente deja de estar), se le avisa cómo salió. Sin esto el
// pedido se siente como un pozo: se manda y nunca se sabe en qué quedó.
const avisarResolucionBaja = async (event) => {   // corre dentro de alCambiarPropiedad
  const antes = event.data.before.data() || {};
  const ahora = event.data.after.data() || {};
  if (antes.despubPendiente !== true || ahora.despubPendiente === true) return;
  const r = ahora.despubResolucion || {};
  // Dirección eligió "Mantener publicada" (la resolución la escribe la campanita,
  // sin 'motivo'; las que trae 'motivo' las escribe el propio sistema). Si el pedido
  // venía de un propietario que cerró por afuera o se perdió, su gestión vuelve a
  // "En cartera": la propiedad sigue con la agencia.
  if (r.resultado === "mantenida" && !r.motivo && ahora.status !== "archived" && ahora.status !== "cerrado_externo") {
    try { await reactivarGestionesPropietario(event.params.id, r.por || null, antes.despubGestionId || null); }
    catch (e) { logger.warn("avisarResolucionBaja: no se pudo reactivar la gestión del propietario:", e.message); }
  }
  // El dato de qué gestión la había sacado de circulación ya cumplió su función.
  if (ahora.despubGestionId) {
    try { await event.data.after.ref.update({ despubGestionId: admin.firestore.FieldValue.delete() }); } catch (e) { /* se limpia la próxima vez */ }
  }
  // Si la operación se cerró con la agencia mientras esperaba, el pedido de baja
  // quedó sin objeto: no se le avisa "baja rechazada" a nadie.
  if (r.motivo === "gestion_cerrada") return;
  const uid = antes.bajaSolicitadaUid;
  if (!uid) return; // pedido automático (cerró por afuera), no lo pidió nadie a mano
  const titulo = ahora.title || antes.title || "una propiedad";
  const dadaDeBaja = ahora.status === "archived";
  let destino = null;
  try {
    const u = await db.doc(`users/${uid}`).get();
    if (u.exists) destino = { uid, ...u.data() };
  } catch (e) { logger.warn("avisarResolucionBaja:", e.message); }
  if (!destino) return;
  await crearNotificacion(destino, {
    type: "baja_resuelta",
    propertyId: event.params.id,
    propertyTitle: titulo,
    userName: dadaDeBaja ? "Baja aprobada" : "Baja rechazada",
    userPhoto: null,
    resultado: dadaDeBaja ? "despublicada" : "mantenida",
    text: dadaDeBaja
      ? `El administrador dio de baja "${titulo}". Ya salió de la web y de los portales.`
      : `El administrador decidió mantener publicada "${titulo}". Si hay algo que no cuadra, hablalo con él.`,
  }, {
    title: dadaDeBaja ? "✅ Baja aprobada" : "↩️ La propiedad se mantiene",
    body: titulo,
  });
  // Los datos del pedido ya cumplieron su función.
  try {
    await event.data.after.ref.update({
      bajaSolicitadaUid: admin.firestore.FieldValue.delete(),
      bajaSolicitadaPor: admin.firestore.FieldValue.delete(),
      bajaSolicitadaAt: admin.firestore.FieldValue.delete(),
      bajaSolicitadaMotivo: admin.firestore.FieldValue.delete(),
    });
  } catch (e) { logger.warn("avisarResolucionBaja limpieza:", e.message); }
};

// ============================================================
// SALUD DE VARIOS AVISOS DE UNA (lo que usa la grilla)
// ------------------------------------------------------------
// El cron diario mantiene la cartera al día, pero un aviso publicado hoy no
// tendría anillo hasta mañana — o hasta que alguien le abriera el modal, que es
// justo lo que el anillo viene a evitar. Esto lo resuelve: la grilla pide de una
// sola vez las que le faltan y Mercado Libre las devuelve de a veinte.
// ============================================================
exports.saludMLLote = onCall(async (request) => {
  await exigirAgente(request, null); // basta con ser agente aprobado: no es dato sensible
  const pedidos = (request.data && request.data.propertyIds) || [];
  if (!Array.isArray(pedidos) || !pedidos.length) return { salud: {} };
  // Tope duro: una grilla grande no debe poder disparar cien llamadas a ML.
  const ids = pedidos.slice(0, 80);

  const docs = await Promise.all(ids.map((id) => db.collection("properties").doc(id).get()));
  const porItem = new Map();
  docs.forEach((d) => { if (d.exists && d.data().mlItemId) porItem.set(d.data().mlItemId, d.id); });
  if (!porItem.size) return { salud: {} };

  let token;
  try { token = await getValidToken(); } catch (e) {
    logger.warn("saludMLLote: sin token —", e.message);
    return { salud: {} };
  }
  const headers = { Authorization: `Bearer ${token}` };
  const itemIds = [...porItem.keys()];
  const ahora = new Date().toISOString();
  const salud = {};
  const escrituras = [];

  for (let i = 0; i < itemIds.length; i += 20) {
    const lote = itemIds.slice(i, i + 20);
    try {
      const r = await axios.get(`${API}/items`, {
        headers, params: { ids: lote.join(","), attributes: "id,health" },
      });
      (r.data || []).forEach((row) => {
        const c = row && row.body;
        if (!c || !c.id || c.health == null) return;
        const propId = porItem.get(c.id);
        if (!propId) return;
        salud[propId] = c.health;
        escrituras.push(
          db.collection("properties").doc(propId)
            .update({ mlHealth: c.health, mlHealthAt: ahora })
            .catch(() => {}),
        );
      });
    } catch (e) {
      logger.warn(`saludMLLote: falló un lote de ${lote.length} —`, e.message);
    }
  }
  await Promise.all(escrituras);
  return { salud, medidoEn: ahora };
});

// ============================================================
// REFRESCO DIARIO DE LA CALIDAD DE LOS AVISOS
// ------------------------------------------------------------
// La grilla muestra un anillo con el porcentaje de calidad de cada aviso. Ese dato
// solo existe en la API de Mercado Libre, y no se le puede pegar una vez por
// tarjeta. Acá se trae de a veinte avisos por llamada (multiget) y se guarda en
// cada propiedad, así la grilla lo lee de lo que ya tiene cargado.
// ============================================================
exports.refrescarSaludML = onSchedule(
  { schedule: "30 5 * * *", timeZone: "America/Montevideo" },
  async () => {
    let token;
    try { token = await getValidToken(); } catch (e) {
      logger.warn("refrescarSaludML: sin token de Mercado Libre —", e.message); return;
    }
    const headers = { Authorization: `Bearer ${token}` };
    const snap = await db.collection("properties").where("mlItemId", "!=", null).get();
    const items = snap.docs.filter((d) => d.data().mlItemId);
    if (!items.length) { logger.info("refrescarSaludML: no hay avisos publicados"); return; }

    const porId = new Map(items.map((d) => [d.data().mlItemId, d.id]));
    const datosDe = new Map(items.map((d) => [d.id, d.data()]));
    const ids = [...porId.keys()];
    const ahora = new Date().toISOString();
    let ok = 0, fallos = 0;

    for (let i = 0; i < ids.length; i += 20) {
      const lote = ids.slice(i, i + 20);
      try {
        const r = await axios.get(`${API}/items`, {
          headers, params: { ids: lote.join(","), attributes: "id,health,status,stop_time" },
        });
        const escrituras = [];
        (r.data || []).forEach((row) => {
          const cuerpo = row && row.body;
          if (!cuerpo || !cuerpo.id) return;
          const propId = porId.get(cuerpo.id);
          if (!propId) return;
          const antes = datosDe.get(propId) || {};
          const cambios = {};
          // health puede venir null en avisos que ML todavía no evaluó: en ese caso
          // se deja el valor anterior en vez de pisarlo con nada.
          if (cuerpo.health != null) { cambios.mlHealth = cuerpo.health; cambios.mlHealthAt = ahora; }
          // Estado y vencimiento: los muestra la tarjeta de la propiedad.
          if (cuerpo.status && cuerpo.status !== antes.mlStatus) cambios.mlStatus = cuerpo.status;
          if (cuerpo.stop_time && cuerpo.stop_time !== antes.mlVence) cambios.mlVence = cuerpo.stop_time;
          if (!Object.keys(cambios).length) return;
          escrituras.push(
            db.collection("properties").doc(propId)
              .update(cambios)
              .then(() => { ok++; })
              .catch(() => { fallos++; }),
          );
        });
        await Promise.all(escrituras);
      } catch (e) {
        fallos += lote.length;
        logger.warn(`refrescarSaludML: falló un lote de ${lote.length} —`, e.message);
      }
    }
    logger.info(`refrescarSaludML: ${ok} avisos actualizados, ${fallos} con problemas.`);
  },
);

// ============================================================
// FEED XML PARA INFOCASAS
// InfoCasas lee esta URL periódicamente y sincroniza los avisos
// (alta, edición y baja automáticas). Se incluyen todas las
// propiedades activas con geolocalización, precio y fotos.
// URL: https://us-central1-mi-cartera-inmobiliaria.cloudfunctions.net/feedInfocasas
// ============================================================

const IC_DEPTOS = { artigas: 1, canelones: 2, "cerro largo": 3, colonia: 4, durazno: 5, flores: 6, florida: 7, lavalleja: 8, maldonado: 9, montevideo: 10, paysandu: 11, "rio negro": 12, rivera: 13, rocha: 14, salto: 15, "san jose": 16, soriano: 17, tacuarembo: 18, "treinta y tres": 19 };

// Zona por defecto de cada departamento (ciudad principal) cuando el barrio no matchea.
const IC_ZONA_DEFAULT = { 1: 188, 2: 140, 3: 201, 4: 213, 5: 238, 6: 242, 7: 246, 8: 257, 9: 84, 10: 21, 11: 263, 12: 271, 13: 287, 14: 303, 15: 309, 16: 318, 17: 328, 18: 337, 19: 340 };

// Zonas de InfoCasas (Anexo 3 del doc), claves normalizadas (minúsculas, sin acentos).
const IC_ZONAS = {
  10: { "buceo": 1, "parque batlle": 2, "parque rodo": 3, "pocitos": 4, "pocitos nuevo": 5, "puerto buceo": 6, "punta carretas": 7, "villa biarritz": 8, "villa dolores": 9, "banados de carrasco": 10, "barra de carrasco": 11, "barrios privados": 12, "carrasco": 13, "carrasco este": 14, "carrasco norte": 15, "malvin": 16, "parque miramar": 17, "punta gorda": 18, "aguada": 19, "barrio sur": 20, "centro": 21, "ciudad vieja": 22, "cordon": 23, "la comercial": 24, "palermo": 25, "puerto": 26, "tres cruces": 27, "villa munoz": 28, "aires puros": 29, "arroyo seco": 30, "atahualpa": 31, "bella vista": 32, "brazo oriental": 33, "capurro": 34, "capurro bella vista": 35, "cerrito": 36, "cerrito de la victoria": 36, "goes": 37, "jacinto vera": 38, "paso molino": 39, "prado": 40, "prado nueva savona": 41, "reducto": 42, "perez castellanos": 43, "la figurita": 44, "bella italia": 45, "bolivar": 46, "flor de maronas": 47, "ituzaingo": 48, "jardines del hipodromo": 49, "la blanqueada": 50, "larranaga": 51, "las canteras": 52, "malvin norte": 53, "manga": 54, "maronas": 55, "mercado modelo": 56, "piedras blancas": 57, "punta rieles": 58, "union": 59, "villa espanola": 60, "villa garcia manga rural": 61, "villa garcia": 61, "casavalle": 62, "colon": 63, "conciliacion": 64, "las acacias": 65, "lezica": 66, "melilla": 67, "penarol": 68, "penarol lavalleja": 69, "sayago": 70, "marconi": 71, "belvedere": 72, "casabo": 73, "casabo pajas blancas": 74, "cerro": 75, "la teja": 76, "nuevo paris": 77, "paso de la arena": 78, "tres ombues pblo victoria": 79, "tres ombues": 79, "la paloma tomkinson": 80, "pajas blancas": 81, "golf": 343, "la caleta": 347, "barrio san nicolas": 4753, "barrio parques": 4754, "los olivos": 4755, "zen pueblo jardin": 4756, "jardines de carrasco": 4757, "la paloma": 80 },
  2: { "atlantida": 2177, "atlantida sur": 2177, "atlantida norte": 2178, "estacion atlantida": 2178, "balneario argentino": 137, "barra de carrasco": 138, "paso carrasco": 2547, "bello horizonte": 139, "canelones": 140, "ciudad de la costa": 141, "colinas de solymar": 142, "costa azul": 143, "cuchilla alta": 144, "el bosque": 145, "el pinar": 146, "empalme olmos": 147, "fortin de santa rosa": 148, "guazu vira": 149, "guazuvira": 149, "jaureguiberry": 150, "la floresta": 151, "la paz": 152, "la tuna": 153, "lagomar": 154, "las piedras": 155, "las toscas": 156, "lomas de solymar": 157, "los cerrillos": 158, "los titanes": 159, "marindia": 160, "medanos de solymar": 161, "migues": 162, "montes de solymar": 163, "neptunia": 164, "pando": 165, "parque de solymar": 166, "parque del plata": 2228, "parque del plata sur": 2228, "parque del plata norte": 2227, "las vegas": 2173, "pinamar": 168, "pinares de solymar": 169, "progreso": 170, "salinas": 171, "san antonio": 172, "san cristobal": 173, "san jacinto": 174, "san luis": 175, "san ramon": 176, "santa ana": 177, "santa lucia": 178, "santa lucia del este": 179, "santa rosa": 180, "sauce": 181, "shangrila": 182, "solymar": 183, "tala": 184, "toledo": 185, "villa argentina": 186, "barrios privados": 187, "la tahona": 4736, "lomas de la tahona": 4737, "altos de la tahona": 4738, "vinedos de la tahona": 4739, "mirador de la tahona": 4740, "huertas de los horneros": 4741, "pilar de los horneros": 4742, "camino de los horneros": 4743, "la juana": 4744, "carlotta": 4745, "cumbres de carrasco": 4746, "colinas de carrasco": 4747, "las higueritas": 4748, "lomas de carrasco": 4749, "carmel": 4750, "haras del lago": 4751, "la asuncion": 4752, "san jose de carrasco": 345, "colonia nicolich": 355, "barros blancos": 2546, "joaquin suarez": 2902, "suarez": 2902 },
  9: { "aigua": 82, "gregorio aznares": 83, "gregorio aznarez": 83, "maldonado": 84, "pan de azucar": 85, "piriapolis": 86, "beaulieu": 87, "bella vista": 88, "cerro del toro": 90, "cerro san antonio": 91, "fuente venus": 92, "las flores": 93, "los angeles": 94, "playa grande": 95, "playa hermosa": 96, "playa verde": 97, "proa al mar": 99, "proa del mar": 99, "punta colorada": 101, "punta fria": 102, "punta negra": 103, "rinconada": 104, "san francisco": 105, "solis": 106, "portezuelo": 107, "punta ballena": 129, "lagunas del diario": 119, "laguna del diario": 2242, "laguna del sauce": 2243, "solanas": 344, "chihuahua": 2238, "ocean park": 2245, "sauce de portezuelo": 2251, "las cumbres": 2244, "el pejerrey": 2240, "la barra": 117, "la pastora": 118, "lugano": 121, "manantiales": 122, "montoya": 123, "punta piedras": 130, "balneario buenos aires": 2168, "punta del este": 108, "peninsula": 124, "pinares": 125, "playa brava": 126, "playa mansa": 127, "puerto": 128, "punta shopping": 131, "rincon del indio": 132, "roosevelt": 133, "san rafael": 134, "cantegril": 113, "golf": 115, "las delicias": 120, "beverly hills": 112, "arcobaleno": 110, "barrio cordoba": 111, "san carlos": 135, "jose ignacio": 2186, "arenas de jose ignacio": 2186, "la juanita": 2191, "laguna garzon": 2193, "pueblo garzon": 2195, "garzon": 2195, "san vicente": 2197, "santa monica": 2199, "el tesoro": 2814, "el chorro": 114, "pueblo eden": 2802 },
  14: { "aguas dulces": 290, "barra de valizas": 291, "valizas": 650, "cabo polonio": 2181, "castillos": 294, "chuy": 295, "barra del chuy": 2176, "dieciocho de julio": 296, "18 de julio": 296, "rocha": 303, "lascano": 656, "la coronilla": 655, "la esmeralda": 653, "el palmar": 297, "vuelta del palmar": 297, "punta del diablo": 302, "la paloma": 2206, "costa azul": 646, "la aguada": 647, "arachania": 645, "antoniopolis": 644, "santa maria de rocha": 651, "la pedrera": 2219, "punta rubia": 649, "san antonio": 2224, "oceania del polonio": 648 },
  1: { "artigas": 188, "baltasar brum": 189, "bella union": 190, "bernabe rivera": 191, "cuaro": 192, "javier de viana": 193, "pintadito": 194, "tomas gomensoro": 195, "topador": 196 },
  3: { "acegua": 197, "cerro de las cuentas": 198, "fraile muerto": 199, "isidoro noblia": 200, "melo": 201, "rio branco": 202, "tres islas": 203 },
  4: { "arrivillaga": 204, "artilleros": 205, "barker": 206, "blanca arena": 207, "boca del rosario": 208, "brisas del plata": 209, "carmelo": 210, "cerros de san juan": 211, "colonia cosmopolita": 212, "colonia del sacramento": 213, "colonia miguelete": 214, "colonia valdense": 215, "conchillas": 216, "cufre": 217, "el semillero": 218, "el solado": 219, "estanzuela": 220, "juan lacaze": 221, "la paz": 222, "los pinos": 223, "nueva helvecia": 224, "nueva palmira": 225, "ombues de lavalle": 226, "paraje minuano": 227, "paso minuano": 228, "paso antolin": 229, "pastoreo": 230, "playa azul": 231, "playa britopolis": 232, "playa parant": 233, "puerto ingles": 234, "rosario": 235, "santa regina": 236, "tarariras": 237 },
  5: { "durazno": 238, "san jorge": 239, "santa bernardita": 240 },
  6: { "san gregorio carrio": 241, "trinidad": 242 },
  7: { "25 de agosto": 243, "veinticinco de agosto": 243, "cardal": 244, "cerro colorado": 245, "florida": 246, "fray marcos": 247, "independencia": 248, "la cruz": 249, "pintado": 250, "sarandi grande": 251 },
  8: { "colon": 252, "illescas": 253, "jose pedro varela": 254, "la mariscala": 255, "maria albina": 256, "minas": 257, "piraraja": 258, "solis de mataojo": 259, "zapican": 260, "villa del cerro": 346, "villa serrana": 2845 },
  11: { "chapicuy": 261, "guaviyu": 262, "paysandu": 263, "piedra sola": 264, "quebracho": 265, "guichon": 4701, "termas de guaviyu": 262 },
  12: { "algorta": 266, "andresito": 267, "barrio anglo": 268, "cardozo": 269, "carlos reyles": 270, "fray bentos": 271, "general borges": 272, "grecco": 273, "las canas": 274, "nuevo berlin": 275, "pueblo orgoroso": 276, "rincon del bonete": 277, "san javier": 278, "villa maria": 279, "young": 280 },
  13: { "la pedrera": 281, "lagunon": 282, "mandubi": 283, "masoller": 284, "minas de corrales": 285, "paso campamento": 286, "rivera": 287, "santa teresa": 288, "tranqueras": 289 },
  15: { "arenitas blancas": 304, "belen": 306, "colonia 18 de julio": 307, "constitucion": 308, "salto": 309, "termas del arapey": 310, "termas del dayman": 311, "dayman": 311 },
  16: { "boca del cufre": 312, "delta del tigre": 313, "ecilda paullier": 314, "ituzaingo": 315, "libertad": 316, "playa pascual": 317, "san jose": 318, "san jose de mayo": 319, "scavino": 320, "villa rodriguez": 321, "ciudad del plata": 2811, "rodriguez": 321 },
  17: { "canada nieto": 322, "cardona": 323, "dolores": 324, "egana": 325, "florencio sanchez": 326, "jose enrique rodo": 327, "mercedes": 328, "palmitas": 329, "risso": 330, "santa catalina": 331 },
  18: { "clara": 332, "paso bonilla": 333, "paso de los toros": 334, "paso del cerro": 335, "san gregorio de polanco": 336, "tacuarembo": 337, "villa ansina": 338 },
  19: { "isla patrulla": 339, "treinta y tres": 340, "tupambae": 341, "vergara": 342 }
};

// realEstateType de la app -> tipoPropiedad de InfoCasas
const IC_TIPO_PROP = { casa: 1, apartamento: 2, apto: 2, terreno: 3, local: 4, oficina: 5, campo: 6, chacra: 6, garaje: 8, cochera: 8, edificio: 10, hotel: 11, galpon: 12 };

// Comodidades de InfoCasas (Anexo 1 del spec): el MISMO amenity tiene un ID distinto
// según el tipo de propiedad. Mapeo booleano de la ficha ML -> ID de IC por tipoProp.
// _DEPOSITO se agrega aparte cuando la ficha trae WAREHOUSES > 0.
const IC_COMODIDADES = {
  1: { HAS_AIR_CONDITIONING: 39, HAS_ATTIC: 40, HAS_BALCONY: 41, HAS_HEATING: 45, HAS_MAID_ROOM: 49, HAS_INDOOR_FIREPLACE: 50, HAS_NATURAL_GAS: 52, HAS_GYM: 53, HAS_CABLE_TV: 54, HAS_JACUZZI: 55, HAS_GRILL: 59, HAS_SWIMMING_POOL: 60, HAS_CLOSETS: 62, HAS_PLAYROOM: 63, HAS_TERRACE: 66, HAS_DRESSING_ROOM: 68, FURNISHED: 69, HAS_GARDEN: 70, HAS_PATIO: 72, HAS_LAUNDRY: 74, HAS_SAUNA: 76, _DEPOSITO: 48 },
  2: { HAS_BALCONY: 1, HAS_HEATING: 3, HAS_MAID_ROOM: 7, HAS_INDOOR_FIREPLACE: 8, HAS_JACUZZI: 10, HAS_GRILL: 13, HAS_CLOSETS: 15, HAS_TERRACE: 16, HAS_DRESSING_ROOM: 18, FURNISHED: 19, HAS_LIFT: 20, HAS_GYM: 23, HAS_COMMON_LAUNDRY: 25, HAS_SWIMMING_POOL: 27, HAS_PLAYROOM: 28, HAS_PARTY_ROOM: 29, HAS_CABLE_TV: 34, HAS_AIR_CONDITIONING: 36, HAS_NATURAL_GAS: 37, HAS_GARDEN: 71, HAS_PATIO: 73, HAS_LAUNDRY: 75, HAS_SAUNA: 77, _DEPOSITO: 6 },
  4: { HAS_BALCONY: 79, HAS_HEATING: 81, HAS_GRILL: 91, HAS_TERRACE: 94, FURNISHED: 97, HAS_GARDEN: 98, HAS_PATIO: 99, HAS_LAUNDRY: 100, HAS_SAUNA: 101, _DEPOSITO: 84 },
  5: { HAS_AIR_CONDITIONING: 103, HAS_ATTIC: 104, HAS_BALCONY: 105, HAS_HEATING: 109 },
};

/* ============================================================================
   CASAS Y MÁS — integración por API
   ----------------------------------------------------------------------------
   Módulo aparte del de InfoCasas a propósito: las dos APIs no se parecen en
   nada y compartir código las ataría sin ganancia. InfoCasas es asíncrona (POST
   devuelve task_id y hay que consultar el estado); Casas y Más responde en el
   momento con un código numérico.

   Códigos de respuesta (lista completa confirmada por Casas y Más, 07/09/2026;
   la documentación solo tenía 1, 2 y 5):
     1 = OK
     2 = error al crear la propiedad
     3 = error al modificar
     4 = la propiedad no existe
     5 = key incorrecta
     6 = error al responder consulta
     7 = sin publicaciones disponibles (CUPO LLENO)
     8 = sin destacados disponibles
    24 = error inesperado / genérico
    25 = datos inválidos
    26 = inmobiliaria inactiva
   404 = ruta indefinida

   ⚠️  NO HAY AMBIENTE DE PRUEBAS. El de ellos está en reestructuración y nos
   pidieron hacer la primera publicación directo en producción. Por eso todas
   las funciones que escriben tienen modo de ensayo (dryRun) y hay que revisar
   el payload antes de mandar la primera.
   ========================================================================== */

const CYM_API_BASE = (process.env.CYM_API_BASE || "https://api.casasymas.com.uy").replace(/\/+$/, "");
const CYM_API_KEY = process.env.CYM_API_KEY || "";
const CYM_CALLBACK_URL = process.env.CYM_CALLBACK_URL || "";

const CYM_CODIGOS = {
  1: "OK",
  2: "Error al crear la propiedad",
  3: "Error al modificar",
  4: "La propiedad no existe en Casas y Más",
  5: "La API Key es incorrecta",
  6: "Error al responder la consulta",
  7: "Sin publicaciones disponibles: el plan está lleno",
  8: "Sin destacados disponibles: no hay cupo de destacados",
  24: "Error inesperado. Suele ser por emojis u otros caracteres de 4 bytes",
  25: "Datos inválidos en el envío",
  26: "La inmobiliaria está inactiva en el portal",
  404: "Ruta inexistente",
};
function cymMotivo(codigo) {
  return CYM_CODIGOS[Number(codigo)] || `Código ${codigo} desconocido`;
}

/* La clave viaja en el CUERPO como campo "key", no en un header. Ellos avisaron
   que están migrando a header; cuando pase, se cambia acá y en ningún otro lado. */
async function cymFetch(ruta, extra, method) {
  if (!CYM_API_KEY) throw new HttpsError("failed-precondition", "Falta CYM_API_KEY en el .env.");
  const url = CYM_API_BASE + (ruta.startsWith("/") ? ruta : "/" + ruta);
  const body = { key: CYM_API_KEY, ...(extra || {}) };
  try {
    const res = await axios({
      url, method: method || "POST",
      headers: { "Content-Type": "application/json" },
      data: body, timeout: 30000, validateStatus: () => true,
    });
    const d = res.data || {};
    const codigo = Number(d.codigo);
    return {
      ok: res.status >= 200 && res.status < 300 && codigo === 1,
      httpStatus: res.status, codigo,
      // Si ellos no mandan mensaje, se traduce el código: "Error al crear" a
      // secas no le decía nada a nadie.
      mensaje: d.mensaje || (codigo ? cymMotivo(codigo) : ""),
      data: d,
    };
  } catch (e) {
    logger.warn(`cymFetch ${method || "POST"} ${ruta}`, e.message);
    return { ok: false, httpStatus: 0, codigo: null, mensaje: String(e.message || e), data: null };
  }
}

/* realEstateType del CRM -> id de tipo de Casas y Más.
   Los ids salen del comentario del endpoint de alta. Ojo que NO coinciden con
   los de InfoCasas ni con los del feed XML: acá casa es 3, allá es "house". */
const CYM_TIPO = {
  apartamento: 1, apto: 1,
  campo: 2, quinta: 2,
  casa: 3,
  local: 4,
  terreno: 5,
  oficina: 6,
  chacra: 7,
  galpon: 8, deposito: 8, tinglado: 8,
  garaje: 9, cochera: 9,
  edificio: 10,
  negocio: 11, llave: 11,
};

/* Trae el catálogo de departamentos y zonas y lo guarda en Firestore.
   Es el paso previo obligatorio: sin la equivalencia de barrios no se puede
   publicar nada, porque la zona debe pertenecer al departamento indicado.
   Solo lee. */
exports.cymZonas = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const r = await cymFetch("/zonas", null, "GET");
  if (!r.ok) {
    return {
      ok: false, httpStatus: r.httpStatus, codigo: r.codigo, mensaje: r.mensaje,
      pista: r.codigo === 5
        ? "Código 5: la key es inválida. Revisá CYM_API_KEY en el .env."
        : "Revisá CYM_API_BASE o si cambió la ruta.",
      crudo: r.data,
    };
  }
  const locs = Array.isArray(r.data.localidades) ? r.data.localidades : [];
  const deptos = [], zonas = [];
  for (const L of locs) {
    const depId = String(L.id), depNombre = String(L.nombre_departamento || "").trim();
    deptos.push({ id: depId, nombre: depNombre });
    for (const z of (Array.isArray(L.zonas) ? L.zonas : [])) {
      zonas.push({ id: String(z.id), nombre: String(z.nombre_zona || "").trim(),
                   depId, depNombre });
    }
  }
  try {
    const base = db.doc("adminData/cymZonas");
    await base.set({
      actualizado: new Date().toISOString(),
      departamentos: deptos.length, zonas: zonas.length,
      catalogoDeptos: deptos,
    });
    // En lotes, igual que el catálogo de InfoCasas: un documento tope en 1 MB.
    const lotes = base.collection("lotes");
    const previos = await lotes.get();
    for (const d of previos.docs) await d.ref.delete();
    for (let i = 0; i < zonas.length; i += 400) {
      await lotes.doc(String(i / 400).padStart(3, "0")).set({ items: zonas.slice(i, i + 400) });
    }
  } catch (e) { logger.warn("cymZonas: no se pudo guardar", e.message); }

  return {
    ok: true, departamentos: deptos.length, zonas: zonas.length,
    deptos,
    muestraZonas: zonas.slice(0, 20),
  };
});

/* Compara nuestros departamentos y barrios contra el catálogo de Casas y Más.
   Con InfoCasas los ids coincidían con los del feed XML y nos ahorramos el
   mapeo; acá arrancamos de cero, así que esta función es la que dice cuánto
   trabajo manual queda.
   Solo lee y compara. */
exports.cymCobertura = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const base = db.doc("adminData/cymZonas");
  const cab = await base.get();
  if (!cab.exists) throw new HttpsError("failed-precondition", "Corré cymZonas primero.");
  const lotes = await base.collection("lotes").get();
  const zonas = [];
  for (const d of lotes.docs) for (const z of (d.data().items || [])) zonas.push(z);
  const deptos = cab.data().catalogoDeptos || [];

  // Departamentos: se comparan por NOMBRE porque los ids no tienen por qué
  // coincidir con los nuestros (en Casas y Más Montevideo es 1, en InfoCasas 10).
  const porNombreDep = {};
  for (const d of deptos) porNombreDep[icNorm(d.nombre)] = d;
  const depsOk = [], depsFaltan = [];
  for (const nuestro of Object.keys(IC_DEPTOS)) {
    const c = porNombreDep[icNorm(nuestro)];
    if (c) depsOk.push({ nuestro, cymId: c.id, cymNombre: c.nombre });
    else depsFaltan.push(nuestro);
  }

  // Zonas: mismo criterio, por nombre dentro del departamento.
  const porDep = {};
  for (const z of zonas) {
    (porDep[z.depId] = porDep[z.depId] || {})[icNorm(z.nombre)] = z;
  }
  const zonasOk = [], zonasFaltan = [];
  for (const [depIdNuestro, misZonas] of Object.entries(IC_ZONAS)) {
    const dep = depsOk.find((d) => String(IC_DEPTOS[d.nuestro]) === String(depIdNuestro));
    if (!dep) continue;
    const mapa = porDep[dep.cymId] || {};
    const vistos = new Set();
    for (const nombre of Object.keys(misZonas)) {
      if (vistos.has(nombre)) continue;
      vistos.add(nombre);
      const c = mapa[icNorm(nombre)];
      if (c) zonasOk.push({ nuestra: nombre, dep: dep.nuestro, cymId: c.id });
      else zonasFaltan.push({ nuestra: nombre, dep: dep.nuestro });
    }
  }

  return {
    catalogo: { departamentos: deptos.length, zonas: zonas.length },
    departamentosOk: depsOk.length,
    departamentosSinEquivalente: depsFaltan,
    zonasOk: zonasOk.length,
    zonasSinEquivalente: zonasFaltan.length,
    muestraFaltantes: zonasFaltan.slice(0, 40),
    equivalenciaDeptos: depsOk,
    veredicto: (depsFaltan.length || zonasFaltan.length)
      ? "Faltan equivalencias: revisá las listas antes de publicar."
      : "Todos los departamentos y zonas tienen equivalente en Casas y Más.",
  };
});

/* Busca zonas en el catálogo de Casas y Más por nombre o por id.

   Existe por lo mismo que icBuscarUbicacion: las zonas se guardan en la
   subcolección "lotes" y las subcolecciones NO heredan la regla de
   adminData/{doc}, así que desde el navegador dan permission-denied.
   Solo lee. */
exports.cymBuscarZona = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const q = icNorm((request.data && request.data.q) || "");
  const id = String((request.data && request.data.id) || "").trim();
  const depId = request.data && request.data.depId != null ? String(request.data.depId) : null;
  const todos = !!(request.data && request.data.todos);
  if (!q && !id && !todos) throw new HttpsError("invalid-argument", "Pasá q, id, o todos:true con depId.");

  const base = db.doc("adminData/cymZonas");
  const cab = await base.get();
  if (!cab.exists) throw new HttpsError("failed-precondition", "Corré cymZonas primero.");
  const lotes = await base.collection("lotes").get();
  let items = [];
  for (const d of lotes.docs) for (const z of (d.data().items || [])) items.push(z);

  if (depId) items = items.filter((z) => String(z.depId) === depId);
  if (id) items = items.filter((z) => String(z.id) === id);
  if (q) {
    items = items.filter((z) => {
      const n = icNorm(z.nombre);
      return n.includes(q) || q.includes(n);
    });
  }
  items.sort((a, b) => String(a.nombre).localeCompare(String(b.nombre)));
  return {
    cantidad: items.length,
    resultados: items.slice(0, 200).map((z) => ({
      id: z.id, nombre: z.nombre, depId: Number(z.depId), departamento: z.depNombre,
    })),
  };
});

/* Casas y Más NO acepta caracteres de cuatro bytes: los emojis hacen fallar el
   alta con el código 24 y el mensaje genérico "Ocurrió un error inesperado".
   Verificado el 04/09/2026: la misma propiedad con emojis daba 24 y sin ellos
   dio código 1.

   Las descripciones de la agencia los usan bastante (🏡 ✔️ 📍 💰), así que no se
   pueden mandar tal cual. Se traducen los que aportan sentido -las viñetas pasan
   a guiones- y el resto se quita. Nunca se recorta la descripción: el texto
   completo se mantiene, solo cambian los símbolos.

   Los acentos y la ñ SÍ pasan: son de dos bytes y funcionaron sin problema. */
function cymTexto(t) {
  let x = String(t == null ? "" : t);
  // Viñetas y marcas que hacen de lista -> guion.
  x = x.replace(/[\u2714\u2705\u27A1\u2022\u25AA\u25CF\u2B50]\uFE0F?/g, "-");
  // Cualquier otro símbolo de 4 bytes (pares suplentes) se elimina.
  x = x.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "");
  /* Y los pictogramas de 3 bytes: ✨ ☀ ★ ➤ y compañía. No hacen fallar el alta
     -son de 3 bytes, no de 4- pero quedan raros mezclados con las viñetas ya
     convertidas, así que se sacan por coherencia. */
  x = x.replace(/[\u2190-\u21FF\u2300-\u23FF\u2460-\u24FF\u25A0-\u27BF\u2900-\u29FF\u2B00-\u2BFF]/g, "");
  // Selectores de variación y espacios de ancho cero que quedan sueltos.
  x = x.replace(/[\uFE0E\uFE0F\u200D\u200B]/g, "");
  // Limpieza de lo que dejó atrás: guiones solos, espacios al inicio de línea,
  // espacios dobles y saltos de más.
  x = x.replace(/^[ \t]*-[ \t]*$/gm, "");
  x = x.replace(/[ \t]{2,}/g, " ");
  x = x.split("\n").map((l) => l.replace(/^[ \t]+/, "").replace(/[ \t]+$/, "")).join("\n");
  x = x.replace(/\n{3,}/g, "\n\n");
  return x.trim();
}

/* Cotejo por similitud de nombres de zona.

   De las 50 zonas nuestras sin equivalente exacto en Casas y Más, la mayoría no
   son zonas distintas: son la misma escrita de otra forma
   ("veinticinco de agosto" / "25 de Agosto", "gregorio aznares" / "Gregorio
   Aznárez"). Resolverlas a mano es tedioso y propenso a errores.

   Se usa distancia de Levenshtein normalizada, más dos reglas baratas que
   cubren la mayoría de los casos reales: números escritos con letra, y nombres
   donde uno contiene al otro ("cerrito" dentro de "Cerrito de la Victoria").

   NO se aplica automáticamente al publicar: esto solo PROPONE. Publicar en la
   zona equivocada es peor que no publicar, así que las sugerencias se revisan y
   recién ahí se guardan. */
const CYM_NUMEROS = {
  "veinticinco": "25", "dieciocho": "18", "diecinueve": "19", "treinta": "30",
  "veinte": "20", "quince": "15", "doce": "12", "ocho": "8", "siete": "7",
  "seis": "6", "cinco": "5", "cuatro": "4", "tres": "3", "dos": "2", "uno": "1",
};

function cymNormZona(s) {
  let x = icNorm(s);
  for (const [letra, num] of Object.entries(CYM_NUMEROS)) {
    x = x.replace(new RegExp("\\b" + letra + "\\b", "g"), num);
  }
  // Palabras que no aportan a la identidad del lugar.
  x = x.replace(/\b(barrio|villa|pueblo|balneario|ciudad|zona|de|del|al|la|el|los|las)\b/g, " ");
  return x.replace(/\s+/g, " ").trim();
}

/* Levenshtein acotado: si la diferencia supera el umbral se corta antes de
   terminar. Con 679 zonas contra 407 nuestras son muchas comparaciones. */
function cymDistancia(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 6) return 99;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const fila = [i];
    for (let j = 1; j <= n; j++) {
      fila[j] = Math.min(
        prev[j] + 1,
        fila[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    prev = fila;
  }
  return prev[n];
}

/* Propone equivalencias para las zonas que no matchearon exacto.
   Devuelve tres grupos: seguras (para aplicar), dudosas (para revisar) y sin
   candidato. Solo lee: no guarda nada. */
exports.cymSugerirZonas = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const base = db.doc("adminData/cymZonas");
  const cab = await base.get();
  if (!cab.exists) throw new HttpsError("failed-precondition", "Corré cymZonas primero.");
  const lotes = await base.collection("lotes").get();
  const catalogo = [];
  for (const d of lotes.docs) for (const z of (d.data().items || [])) catalogo.push(z);

  const deptos = cab.data().catalogoDeptos || [];
  const porNombreDep = {};
  for (const d of deptos) porNombreDep[icNorm(d.nombre)] = d.id;

  const seguras = [], dudosas = [], sinCandidato = [];

  for (const [depIdNuestro, misZonas] of Object.entries(IC_ZONAS)) {
    // Nuestro id de departamento -> nombre -> id de Casas y Más.
    const depNombre = Object.keys(IC_DEPTOS).find((k) => String(IC_DEPTOS[k]) === String(depIdNuestro));
    const cymDepId = depNombre ? porNombreDep[icNorm(depNombre)] : null;
    if (!cymDepId) continue;

    const delDep = catalogo.filter((z) => String(z.depId) === String(cymDepId));
    const exactas = {};
    for (const z of delDep) exactas[icNorm(z.nombre)] = z;

    const vistos = new Set();
    for (const nuestra of Object.keys(misZonas)) {
      if (vistos.has(nuestra)) continue;
      vistos.add(nuestra);
      if (exactas[icNorm(nuestra)]) continue;   // ya matcheaba exacto

      const na = cymNormZona(nuestra);
      let mejor = null, mejorD = 99, porContencion = false;

      for (const z of delDep) {
        const nb = cymNormZona(z.nombre);
        if (!na || !nb) continue;
        /* Uno contiene al otro: "cerrito" dentro de "cerrito victoria".
           Pero la contención sola no alcanza: "puerto buceo" contiene "buceo" y
           son barrios DISTINTOS y vecinos. Se exige que la parte sobrante sea
           corta -un calificativo, no otro nombre-, así "cerrito victoria" pasa
           y "puerto buceo" no. */
        if (na === nb) { mejor = z; mejorD = 0; porContencion = false; break; }
        const largo = na.length > nb.length ? na : nb;
        const corto = na.length > nb.length ? nb : na;
        if (largo.includes(corto) && (largo.length - corto.length) <= 10 &&
            corto.length >= Math.ceil(largo.length * 0.55)) {
          mejor = z; mejorD = 0; porContencion = true;
          break;
        }
        const d = cymDistancia(na, nb);
        if (d < mejorD) { mejorD = d; mejor = z; porContencion = false; }
      }

      const item = {
        nuestra, dep: depNombre, cymDepId,
        sugerida: mejor ? mejor.nombre : null,
        cymZonaId: mejor ? mejor.id : null,
        distancia: mejorD, porContencion,
      };
      // Umbral por largo: en nombres cortos una letra de diferencia ya es mucho.
      const tope = na.length <= 6 ? 1 : na.length <= 12 ? 2 : 3;
      if (mejor && mejorD === 0) seguras.push(item);
      else if (mejor && mejorD <= tope) dudosas.push(item);
      else sinCandidato.push({ ...item, sugerida: mejor ? mejor.nombre : null });
    }
  }

  return {
    seguras: seguras.length, dudosas: dudosas.length, sinCandidato: sinCandidato.length,
    listaSeguras: seguras,
    listaDudosas: dudosas,
    listaSinCandidato: sinCandidato.slice(0, 40),
    nota: "Nada se guarda todavía. Revisá las dudosas antes de aplicar.",
  };
});

/* Guarda las equivalencias aprobadas en adminData/cymZonasManual.
   cymResolverZona las consulta ANTES de buscar por nombre, así que una vez
   guardada la equivalencia manda sobre cualquier coincidencia automática. */
exports.cymGuardarZonas = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const pares = (request.data && request.data.pares) || [];
  if (!Array.isArray(pares) || !pares.length) {
    throw new HttpsError("invalid-argument", "Pasá 'pares': [{ nuestra, cymDepId, cymZonaId }]");
  }
  const ref = db.doc("adminData/cymZonasManual");
  const prev = await ref.get();
  const mapa = prev.exists ? (prev.data().mapa || {}) : {};
  let guardadas = 0;
  for (const p of pares) {
    const k = icNorm(p.nuestra);
    if (!k || !p.cymZonaId || !p.cymDepId) continue;
    mapa[k] = { depId: String(p.cymDepId), zonaId: String(p.cymZonaId), nombre: p.sugerida || "" };
    guardadas++;
  }
  await ref.set({ mapa, actualizado: new Date().toISOString(), por: request.auth.uid });
  return { ok: true, guardadas, total: Object.keys(mapa).length };
});

/* Zona de Casas y Más para una propiedad. Los departamentos coinciden con
   IC_DEPTOS (verificado: los 19 con el mismo id), así que se reusa esa tabla.
   Las zonas NO: hay que buscarlas por nombre en el catálogo guardado, porque
   los ids son distintos a los de InfoCasas. */
async function cymResolverZona(depNombre, ciudad, barrio) {
  const depId = IC_DEPTOS[icNorm(depNombre)];
  if (!depId) return { error: `departamento no reconocido: "${depNombre || ""}"` };
  /* El mapa manual manda sobre la coincidencia por nombre: si alguien revisó y
     aprobó una equivalencia, esa gana. Es lo que resuelve los casos donde el
     nombre no coincide ("25 de Agosto" vs "veinticinco de agosto"). */
  try {
    const man = await db.doc("adminData/cymZonasManual").get();
    if (man.exists) {
      const mapa = man.data().mapa || {};
      for (const cand of [ciudad, barrio]) {
        const k = icNorm(cand);
        if (k && mapa[k] && String(mapa[k].depId) === String(depId)) {
          return { depId: String(depId), zonaId: String(mapa[k].zonaId) };
        }
      }
    }
  } catch (e) { logger.warn("cymResolverZona: mapa manual", e.message); }

  const base = db.doc("adminData/cymZonas");
  const cab = await base.get();
  if (!cab.exists) return { error: "falta el catálogo de zonas: corré cymZonas" };
  const lotes = await base.collection("lotes").get();
  const mapa = {};
  for (const d of lotes.docs) {
    for (const z of (d.data().items || [])) {
      if (String(z.depId) === String(depId)) mapa[icNorm(z.nombre)] = z.id;
    }
  }
  /* CIUDAD PRIMERO, barrio después. El campo "Ciudad/Barrio" del formulario es
     lo que ESCRIBE el agente y llega en 'ciudad'; 'barrio' lo estima el
     geocodificador al buscar la dirección en el mapa, y en Montevideo falla
     seguido: una dirección de la Unión devolvió "Malvín Norte", que está a tres
     kilómetros. Probar el barrio primero publicaba en el lugar equivocado. */
  for (const cand of [ciudad, barrio]) {
    const k = icNorm(cand);
    if (k && mapa[k]) return { depId: String(depId), zonaId: String(mapa[k]) };
  }
  return { error: `zona no encontrada en Casas y Más: "${barrio || ciudad || ""}"` };
}

/* Arma el cuerpo del alta. Devuelve { ok, payload, faltan }.
   Diferencia con InfoCasas: acá venta y alquiler son BANDERAS independientes con
   su precio y moneda cada una, así que una propiedad podría publicarse en las
   dos operaciones. El CRM hoy maneja una sola (p.type), así que se activa la que
   corresponda. */
async function cymPayload(p, propId, agente) {
  const F = p.ficha || {}, u = p.ubicacion || {};
  const faltan = [];

  const tipo = CYM_TIPO[icNorm(p.realEstateType)];
  if (!tipo) {
    const sinCat = PORTAL_SIN_CATEGORIA[icNorm(p.realEstateType)];
    faltan.push(sinCat ? `Casas y Más no tiene la categoría "${sinCat}"` : `tipo de propiedad no reconocido: "${p.realEstateType || ""}"`);
  }

  const precio = Number(p.price) || 0;
  if (!(precio > 0)) faltan.push("precio");

  // cymTexto saca los emojis: con ellos el alta falla con el código 24.
  const titulo = cymTexto(p.title).slice(0, 200);   // máx 200 según la doc
  if (!titulo) faltan.push("título");
  const descripcion = cymTexto(p.description).slice(0, 65000);
  if (!descripcion) faltan.push("descripción");

  const estado = String(p.status || "available");
  if (estado !== "available" && estado !== "reserved") {
    faltan.push(`la propiedad está en estado "${estado}" y no debería publicarse`);
  }

  const lat = Number(u.lat != null ? u.lat : p.lat);
  const lng = Number(u.lng != null ? u.lng : p.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) faltan.push("pin de ubicación (lat/lng)");

  const z = await cymResolverZona(p.departamento || u.departamento, p.ciudad || u.ciudad, u.barrio);
  if (z.error) faltan.push(z.error);

  // Entre 4 y 25 fotos. Menos de 4 lo rechaza la API.
  const imgs = (p.images || []).filter(Boolean).slice(0, 25);
  if (imgs.length < 4) faltan.push(`hacen falta al menos 4 fotos (tiene ${imgs.length})`);

  if (faltan.length) return { ok: false, faltan };

  const esVenta = String(p.type || "").toLowerCase() === "sale";
  const moneda = String(p.currency || "").toUpperCase() === "UYU" ? "UYU" : "USD";
  const ta = Number(p.totalArea) || 0, ca = Number(p.builtArea) || 0;

  const payload = {
    id_orig: String(F.PROPERTY_CODE || propId || ""),
    // Reservada: inactiva (pausada). Cualquier envío respeta el estado, así que
    // editar una propiedad reservada no la vuelve a mostrar.
    activa: PORTAL_ESTADOS_PAUSA.includes(estado) ? "0" : "1",
    // Venta y alquiler son excluyentes acá porque el CRM maneja una sola
    // operación por propiedad. Si algún día se permite ambas, se prenden las dos.
    venta: esVenta ? 1 : 0,
    precio_venta: esVenta ? Math.round(precio) : 0,
    moneda_venta: esVenta ? moneda : "USD",
    ocultar_venta: 0,
    alquiler: esVenta ? 0 : 1,
    precio_alquiler: esVenta ? 0 : Math.round(precio),
    moneda_alquiler: esVenta ? "UYU" : moneda,
    ocultar_alquiler: 0,
    departamento: String(z.depId),
    zona: String(z.zonaId),
    coordenadas: `${lat},${lng}`,
    tipo,
    titulo,
    titulo_venta: esVenta ? titulo : "",
    titulo_alquiler: esVenta ? "" : titulo,
    descripcion,
    superficie: String(ta || ca || 0),
    superficie_unidad: "m2",
    superficie_construida: String(ca || 0),
    superficie_terreno: String(Number(F.LAND_AREA || 0) || 0),
    dormitorios: String(Number(p.bedrooms) || 0),
    banios: String(Number(p.bathrooms) || 0),
    garage: (Number(F.PARKING_LOTS || 0) > 0 || p.garage === "yes") ? 1 : 0,
    contacto: {
      nombre: String((agente && agente.name) || ""),
      email: String((agente && agente.email) || ""),
      telefono: icApiTelefono(p.ownerWhatsapp || (agente && (agente.whatsapp || agente.phone))),
      whatsapp: icApiTelefono(p.ownerWhatsapp || (agente && (agente.whatsapp || agente.phone))),
    },
  };

  // Gastos comunes, solo en alquiler.
  if (!esVenta) {
    const gc = Number(p.commonExpenses) || 0;
    if (gc > 0) {
      payload.gastos_comunes = String(Math.round(gc));
      payload.moneda_gastos_comunes = String(p.commonExpensesCurrency || "UYU").toUpperCase();
    }
  }

  if (typeof F.PROPERTY_AGE === "number" && F.PROPERTY_AGE > 0) {
    payload.anio = String(new Date().getFullYear() - Math.round(F.PROPERTY_AGE));
  }
  if (F.HAS_SWIMMING_POOL === true) payload.piscina = 1;
  if (F.HAS_GRILL === true) payload.parillero = "Si";
  if (F.HAS_HEATING === true) payload.calefaccion = 1;
  if (F.FURNISHED === true) payload.muebles = 1;
  if (F.HAS_LIFT === true) payload.asensor = 1;          // así lo escriben ellos
  if (F.HAS_LAUNDRY === true) payload.lavadero = 1;
  if (F.IS_SUITABLE_FOR_PETS === true) payload.mascotas = 1;
  if (F.HAS_SECURITY === true) payload.seguridad = "1";
  if (Number(F.FLOORS || 0) > 0) payload.plantas = String(F.FLOORS);
  if (Number(F.UNIT_FLOOR || 0) > 0) payload.piso = Number(F.UNIT_FLOOR);

  const video = String(p.videoUrl || "");
  const m = video.match(/(?:v=|youtu\.be\/)([A-Za-z0-9_-]{6,})/);
  if (m) payload.videos = [{ id_video: m[1], plataforma: "2" }];

  if (CYM_CALLBACK_URL) payload.url_callback_consultas = CYM_CALLBACK_URL;

  return { ok: true, payload, fotos: imgs };
}

/* Prueba acotada del alta: manda SOLO los campos que la documentación lista
   como obligatorios (key, títulos y precios según operación, departamento,
   zona, tipo) y nada más.

   Existe porque el alta completa devolvió el código 24, que no está
   documentado, con mensaje vacío. Sin ambiente de pruebas la única forma de
   encontrar el campo que molesta es ir sumando de a poco: si el mínimo pasa, se
   agregan grupos hasta que falle; si el mínimo también falla, el problema no es
   ningún campo opcional.

   ⚠️ Si el mínimo funciona, CREA la propiedad de verdad en el portal. Por eso
   por defecto hace dryRun y hay que pedir explícitamente que envíe. */
exports.cymAltaMinima = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const propertyId = String((request.data && request.data.propertyId) || "");
  if (!propertyId) throw new HttpsError("invalid-argument", "Falta la propiedad.");
  const enviar = !!(request.data && request.data.enviar);
  const extras = (request.data && request.data.extras) || {};

  const pSnap = await db.doc(`properties/${propertyId}`).get();
  if (!pSnap.exists) throw new HttpsError("not-found", "La propiedad no existe.");
  const p = pSnap.data();
  const uSnap = p.ownerId ? await db.doc(`users/${p.ownerId}`).get() : null;
  const agente = uSnap && uSnap.exists ? uSnap.data() : {};

  const completo = await cymPayload(p, pSnap.id, agente);
  if (!completo.ok) return { ok: false, faltan: completo.faltan };
  const c = completo.payload;

  // Solo los obligatorios, más lo que se pida sumar en 'extras'.
  const minimo = {
    venta: c.venta, precio_venta: c.precio_venta, moneda_venta: c.moneda_venta,
    alquiler: c.alquiler, precio_alquiler: c.precio_alquiler, moneda_alquiler: c.moneda_alquiler,
    departamento: c.departamento, zona: c.zona, tipo: c.tipo,
    titulo: c.titulo, titulo_venta: c.titulo_venta, titulo_alquiler: c.titulo_alquiler,
    descripcion: c.descripcion,
    ...extras,
  };
  if (!enviar) return { ok: true, dryRun: true, payload: minimo, camposDelCompleto: Object.keys(c) };

  const r = await cymFetch("/alta_propiedad", minimo);
  return {
    ok: r.ok, codigo: r.codigo, mensaje: r.mensaje,
    httpStatus: r.httpStatus,
    // El crudo completo: la respuesta puede traer detalle que no estamos leyendo.
    crudo: r.data,
    id: r.ok ? String(r.data.id || "") : null,
    enviado: minimo,
  };
});

/* ============================================================================
   CASAS Y MÁS — UN SOLO CAMINO PARA PUBLICAR Y REPUBLICAR
   ----------------------------------------------------------------------------
   Había cuatro lugares que daban de alta en Casas y Más, cada uno con su copia
   de la lógica: el alta automática, el botón de Dirección, la publicación por
   lote y (para editar) la sincronización. Ninguno tenía candado: dos ediciones
   seguidas de una ficha recién completa disparaban dos altas y quedaban DOS
   avisos. Y ninguno guardaba el error en la propiedad, así que el modal de
   Portales no podía mostrar qué pasó.

   cymPublicar es ahora la única puerta, con tres garantías:
   1. CANDADO (transacción sobre la propiedad, igual que crearAvisoML): una sola
      ejecución a la vez por propiedad. Un doble clic o dos triggers juntos no
      pueden crear dos avisos.
   2. IDEMPOTENCIA: si ya hay cymId, se ACTUALIZA ese aviso (modificar_propiedad).
      Si no hay cymId pero el portal ya tiene un aviso con nuestro código
      (id_orig), se ADOPTA en vez de crear otro: cubre el caso de un alta que
      salió bien pero no llegó a guardarse acá.
   3. ESTADO VISIBLE: el resultado queda en la propiedad (cymEstado,
      cymUltimoError con un mensaje para el agente, cymFaltan, fechas, quién lo
      hizo). El error técnico completo va a la bitácora (ml_logs) y al log de
      Cloud Functions, nunca a la pantalla del agente.
   ========================================================================== */
const CYM_LOCK_MS = 4 * 60 * 1000;
/* Solo Disponible se publica de cero (igual que InfoCasas y Mercado Libre). Una
   reservada ya publicada se pausa (PORTAL_ESTADOS_PAUSA) y vuelve al reactivarse. */
const CYM_PUBLICABLE = ["available"];

// Lo que devuelve cymPayload está pensado para el log; esto es para el agente.
function cymFaltanAmigables(faltan) {
  return (faltan || []).map((f) => {
    const t = String(f || "");
    if (/^tipo de propiedad/.test(t)) return "tipo de propiedad";
    if (/^pin de ubicación/.test(t)) return "pin de ubicación en el mapa";
    if (/^departamento no reconocido/.test(t)) return "departamento";
    if (/^zona no encontrada/.test(t)) return "zona: el barrio no está asociado en Casas y Más (lo resuelve la Dirección)";
    if (/catálogo de zonas/.test(t)) return "catálogo de zonas de Casas y Más (lo resuelve la Dirección)";
    if (/^hacen falta al menos 4 fotos/.test(t)) return t.replace(/^hacen falta /, "");
    if (/^la propiedad está en estado/.test(t)) return "que la propiedad esté Disponible o Reservada";
    return t;
  });
}
function cymErrorAmigable(codigo) {
  if (codigo === 7) return "Casas y Más no tiene cupo: el plan de publicaciones está lleno. Ya le avisamos a la Dirección.";
  if (codigo === 26) return "La cuenta de la inmobiliaria figura inactiva en Casas y Más. Ya le avisamos a la Dirección.";
  if (codigo === 24) return "Casas y Más rechazó algún carácter del título o la descripción. Revisalos y volvé a intentar.";
  return "No pudimos publicar la propiedad en Casas y Más. Podés volver a intentarlo.";
}

/* origen: "auto" (triggers), "manual" (botón Publicar), "republicar", "lote".
   usuario: { uid, nombre } cuando la acción es manual. */
async function cymPublicar(ref, id, { origen = "auto", usuario = null } = {}) {
  const FV = admin.firestore.FieldValue;
  const ahora = () => new Date().toISOString();
  let p = null;
  try {
    await db.runTransaction(async (tx) => {
      const fresh = await tx.get(ref);
      if (!fresh.exists) return;
      const d = fresh.data();
      if (origen === "auto") {
        // Lo automático solo DA DE ALTA lo que nunca estuvo. Una baja la decidió
        // alguien: no se deshace sola. Y lo ya publicado lo actualiza sincronizarPortales.
        if (d.cymId || d.cymEstado === "eliminado") return;
        if (!CYM_PUBLICABLE.includes(d.status || "available")) return;
      }
      const lockAt = d.cymPublicandoAt ? Date.parse(d.cymPublicandoAt) : 0;
      if (d.cymPublicando && Date.now() - lockAt < CYM_LOCK_MS) { p = { _enCurso: true }; return; }
      tx.update(ref, { cymPublicando: true, cymPublicandoAt: ahora() });
      p = d;
    });
  } catch (e) {
    logger.error(`cymPublicar ${id}: no se pudo tomar el candado`, e.message);
    return { ok: false, mensaje: cymErrorAmigable() };
  }
  if (!p) return { ok: false, omitido: true };
  if (p._enCurso) return { ok: false, enCurso: true, mensaje: "Ya se está publicando en Casas y Más. Esperá unos segundos." };

  const base = { cymPublicando: FV.delete(), cymPublicandoAt: FV.delete() };
  if (usuario) base.cymUltimaAccion = { tipo: origen, por: usuario.nombre || "", uid: usuario.uid || "", at: ahora() };

  try {
    const uSnap = p.ownerId ? await db.doc(`users/${p.ownerId}`).get() : null;
    const agente = uSnap && uSnap.exists ? uSnap.data() : {};
    const armado = await cymPayload(p, id, agente);
    if (!armado.ok) {
      const faltan = cymFaltanAmigables(armado.faltan);
      await ref.update({ ...base, cymFaltan: faltan, cymRevisadoAt: ahora() });
      if (origen !== "auto") await registrarLog(id, `Casas y Más: ${origen} sin enviar`, false, armado.faltan.join(", "));
      return { ok: false, faltan };
    }

    const vivo = p.cymId && p.cymEstado !== "eliminado";
    let cymId = vivo ? String(p.cymId) : "";
    let nuevo = false, adoptado = false, r = null;

    if (!cymId) {
      // ¿Ya existe allá un aviso con nuestro código? Se adopta (solo si hay UNO).
      const lista = await cymFetch("/propiedades", null, "GET");
      if (lista.ok && Array.isArray(lista.data.propiedades)) {
        const iguales = lista.data.propiedades.filter((x) => String(x.id_orig || "") === String(armado.payload.id_orig));
        if (iguales.length === 1 && iguales[0].id_propiedad) {
          cymId = String(iguales[0].id_propiedad);
          adoptado = true;
          await registrarLog(id, "Casas y Más: aviso existente recuperado", true, `id ${cymId}`);
        }
      }
    }
    if (cymId) {
      r = await cymFetch("/modificar_propiedad", { id: cymId, ...armado.payload }, "PUT");
      if (!r.ok && r.codigo === 4) cymId = "";   // allá ya no existe: se da de alta de nuevo
    }
    if (!cymId) {
      r = await cymFetch("/alta_propiedad", armado.payload);
      if (r.ok) {
        cymId = String((r.data && r.data.id) || "");
        nuevo = true;
        if (!cymId) r = { ok: false, codigo: null, mensaje: "respondió OK pero sin id", data: r.data };
      }
    }

    if (!r.ok) {
      const upd = {
        ...base,
        cymUltimoError: { mensaje: cymErrorAmigable(r.codigo), codigo: r.codigo || null, accion: origen, at: ahora() },
        cymFaltan: FV.delete(),
      };
      // Si nunca quedó publicada, el estado pasa a error. Si estaba publicada y
      // falló la actualización, el aviso viejo sigue vivo: no se pisa el estado.
      if (!vivo) upd.cymEstado = "error";
      await ref.update(upd);
      await registrarLog(id, `Casas y Más: ${origen}`, false,
        `código ${r.codigo}: ${r.mensaje} · ${JSON.stringify(r.data || {}).slice(0, 500)}`);
      logger.warn(`cymPublicar ${id} (${origen}) -> código ${r.codigo}`, r.data);
      // Cupo lleno o cuenta inactiva: son problemas de la cuenta, no de la ficha.
      if (r.codigo === 7 || r.codigo === 26) {
        for (const u of await getDireccion()) {
          await crearNotificacion(u, {
            type: "portal_sin_cupo", propertyId: id, propertyTitle: p.title || "",
            userName: "Casas y Más",
            text: `No se pudo publicar "${p.title || "una propiedad"}": ${r.mensaje}.`,
          }, { title: "Casas y Más", body: r.mensaje }, `cymcupo_${id}`);
        }
      }
      return { ok: false, codigo: r.codigo || null, mensaje: cymErrorAmigable(r.codigo) };
    }

    // Fotos: siempre en el alta; en la republicación también, porque republicar
    // es justamente "mandá todo de nuevo".
    const rf = await cymFetch("/subir_fotos", {
      id_propiedad: cymId,
      fotos: armado.fotos.map((u, i) => ({ foto: u, orden: String(i + 1) })),
    });
    const upd = {
      ...base,
      cymId, cymEstado: "publicado",
      cymActualizadoAt: ahora(),
      // Publicada estando reservada: sale inactiva (cymPayload) y se reactiva
      // sola cuando vuelva a Disponible. La marca refleja lo que se mandó.
      cymPausadaPorReserva: PORTAL_ESTADOS_PAUSA.includes(String(p.status || "available")) ? true : FV.delete(),
      cymOrigen: (nuevo || !p.cymOrigen) ? origen : p.cymOrigen,
      cymFotosOk: !!rf.ok,
      cymFaltan: FV.delete(),
      cymUltimoError: rf.ok ? FV.delete()
        : { mensaje: "El aviso quedó publicado, pero las fotos no se pudieron subir. Probá republicar.", codigo: rf.codigo || null, accion: "fotos", at: ahora(), parcial: true },
      // Invalida la caché de estadoPortales: el modal tiene que ver el aviso nuevo.
      portalesAt: FV.delete(),
    };
    if (nuevo || adoptado || !p.cymPublicadoAt || p.cymEstado === "eliminado") upd.cymPublicadoAt = ahora();
    await ref.update(upd);
    await registrarLog(id, `Casas y Más: ${nuevo ? "alta" : "actualización"} (${origen})`, true,
      `id ${cymId}${rf.ok ? " · " + armado.fotos.length + " fotos" : " · FOTOS FALLARON: código " + rf.codigo}`);

    if (nuevo && origen === "auto" && p.ownerId && uSnap && uSnap.exists) {
      await crearNotificacion({ uid: p.ownerId, ...uSnap.data() }, {
        type: "portal_publicada", propertyId: id, propertyTitle: p.title || "",
        userName: "Casas y Más",
        text: `Tu propiedad "${p.title || ""}" ya está publicada en Casas y Más.`,
      }, { title: "Publicada en Casas y Más", body: p.title || "" }, `cympub_${id}`);
    }
    return { ok: true, cymId, nuevo, adoptado, fotos: rf.ok ? armado.fotos.length : 0, fotosOk: !!rf.ok };
  } catch (e) {
    logger.error(`cymPublicar ${id} (${origen})`, e);
    await registrarLog(id, `Casas y Más: ${origen}`, false, String((e && e.message) || e));
    try {
      await ref.update({ ...base, cymUltimoError: { mensaje: cymErrorAmigable(), codigo: null, accion: origen, at: ahora() } });
    } catch (e2) { /* si ni esto se puede, el candado vence solo en CYM_LOCK_MS */ }
    return { ok: false, mensaje: cymErrorAmigable() };
  }
}

/* Publica una propiedad en Casas y Más.
   Son DOS llamadas: alta_propiedad devuelve el id, y con ese id se suben las
   fotos. Se guarda cymId en la propiedad porque las consultas llegan
   identificadas con el id DE ELLOS, no con el nuestro: sin guardarlo, un lead
   no se puede asignar al agente dueño. */
exports.publicarEnCasasYMas = onCall({ timeoutSeconds: 300 }, async (request) => {
  const propertyId = String((request.data && request.data.propertyId) || "");
  if (!propertyId) throw new HttpsError("invalid-argument", "Falta la propiedad.");
  const pSnap = await db.doc(`properties/${propertyId}`).get();
  if (!pSnap.exists) throw new HttpsError("not-found", "La propiedad no existe.");
  const p = pSnap.data();
  // Antes era solo Dirección: la publicación en Casas y Más era un paso manual
  // suyo. Ahora la puede disparar el agente dueño (Publicar / Republicar /
  // Reintentar desde el modal), igual que en Mercado Libre.
  const { uid } = await exigirAgente(request, p);

  if (request.data && request.data.dryRun) {
    const uSnap = p.ownerId ? await db.doc(`users/${p.ownerId}`).get() : null;
    const armado = await cymPayload(p, pSnap.id, uSnap && uSnap.exists ? uSnap.data() : {});
    if (!armado.ok) return { ok: false, faltan: cymFaltanAmigables(armado.faltan) };
    return { ok: true, dryRun: true, payload: armado.payload, fotos: armado.fotos.length };
  }

  let nombre = "";
  try { const u = await db.doc(`users/${uid}`).get(); nombre = (u.exists && (u.data().name || u.data().email)) || ""; } catch (e) { /* sin nombre */ }
  const vivo = p.cymId && p.cymEstado !== "eliminado";
  return await cymPublicar(pSnap.ref, propertyId, {
    origen: vivo ? "republicar" : "manual",
    usuario: { uid, nombre: nombre || String(request.auth.token.email || "") },
  });
});

/* Actualiza una propiedad ya publicada. Reusa el mismo armado que el alta. */
exports.editarEnCasasYMas = onCall({ timeoutSeconds: 300 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const propertyId = String((request.data && request.data.propertyId) || "");
  if (!propertyId) throw new HttpsError("invalid-argument", "Falta la propiedad.");
  const pSnap = await db.doc(`properties/${propertyId}`).get();
  if (!pSnap.exists) throw new HttpsError("not-found", "La propiedad no existe.");
  const p = pSnap.data();
  const cymId = String(p.cymId || "");
  if (!cymId) return { ok: false, pista: "No está publicada en Casas y Más (falta cymId)." };

  const uSnap = p.ownerId ? await db.doc(`users/${p.ownerId}`).get() : null;
  const agente = uSnap && uSnap.exists ? uSnap.data() : {};
  const armado = await cymPayload(p, pSnap.id, agente);
  if (!armado.ok) return { ok: false, faltan: armado.faltan };
  if (request.data && request.data.dryRun) {
    return { ok: true, dryRun: true, payload: { id: cymId, ...armado.payload } };
  }

  const r = await cymFetch("/modificar_propiedad", { id: cymId, ...armado.payload }, "PUT");
  if (r.ok) {
    await pSnap.ref.update({ cymActualizadoAt: new Date().toISOString() });
    await registrarLog(propertyId, "Casas y Más: actualizado", true, `id ${cymId}`);
  }
  return { ok: r.ok, codigo: r.codigo, mensaje: r.mensaje, detalle: r.ok ? null : r.data };
});

/* Da de baja el aviso. */
exports.bajaEnCasasYMas = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const propertyId = String((request.data && request.data.propertyId) || "");
  if (!propertyId) throw new HttpsError("invalid-argument", "Falta la propiedad.");
  const pSnap = await db.doc(`properties/${propertyId}`).get();
  if (!pSnap.exists) throw new HttpsError("not-found", "La propiedad no existe.");
  const cymId = String((pSnap.data() || {}).cymId || "");
  if (!cymId) return { ok: false, pista: "No está publicada en Casas y Más." };

  const r = await cymFetch("/eliminar_propiedad", { id: cymId });
  // Código 4 = el aviso ya no existe en el portal: el resultado buscado ya está.
  const ok = r.ok || r.codigo === 4;
  if (ok) {
    await pSnap.ref.update({
      cymEstado: "eliminado", cymBajaAt: new Date().toISOString(),
      cymUltimoError: admin.firestore.FieldValue.delete(), portalesAt: admin.firestore.FieldValue.delete(),
    });
    await registrarLog(propertyId, "Casas y Más: baja", true, `id ${cymId}${r.ok ? "" : " (ya no existía)"}`);
  } else {
    await registrarLog(propertyId, "Casas y Más: baja", false, `código ${r.codigo}: ${r.mensaje}`);
  }
  return { ok, codigo: r.codigo, mensaje: ok ? "" : "No pudimos dar de baja el aviso en Casas y Más. Podés volver a intentarlo." };
});

/* Receptor de consultas de Casas y Más. Se configura como
   url_callback_consultas DENTRO del alta de cada propiedad.

   La consulta identifica la propiedad con id_propiedad, que es el id DE ELLOS.
   Por eso se busca por el campo cymId que guardamos al publicar; sin ese id el
   lead entraría sin poder asignarse al agente dueño.

   Público por necesidad. Guarda siempre el crudo en leadsPortales aunque el
   procesamiento falle, igual que el de InfoCasas. */
/* ============================================================================
   CONSULTAS DE CASAS Y MÁS — UN SOLO PROCESADOR, DOS FUENTES
   ----------------------------------------------------------------------------
   Hasta ahora las consultas dependían SOLO del callback (leadCasasYMas). Si el
   callback no llega -porque la propiedad se publicó antes de que existiera la
   URL, porque la firma no valida, o porque ellos no lo dispararon- la consulta
   se pierde sin dejar rastro: el agente nunca se entera.

   Ahora hay dos caminos que terminan en la MISMA función:
     · el callback, que avisa al instante;
     · un repaso programado (revisarConsultasCYM) que lee GET /consultas cada 10
       minutos y levanta lo que el callback no trajo.

   La deduplicación es por id_consulta y se hace con create() sobre
   cymConsultasVistas/{id}: si el documento ya existe, la consulta ya se avisó.
   Es atómico, así que el callback y el repaso pueden cruzarse sin duplicar nada.
   ========================================================================== */

// La respuesta del callback y la de GET /consultas no traen los mismos nombres.
function cymNormalizarConsulta(c) {
  const x = c || {};
  return {
    idConsulta: String(x.id_consulta || x.id || "").trim(),
    cymId: String(x.id_propiedad || "").trim(),
    idOrig: String(x.id_orig || "").trim(),
    nombre: String(x.nombre || "").trim() || "Consulta sin nombre",
    telefono: String(x.telefono || "").trim(),
    email: String(x.email || "").trim(),
    mensaje: String(x.mensaje || "").trim(),
    operacion: String(x.operacion || "").trim(),
    fecha: String(x.fecha || "").trim(),
    respondida: !!(x.respuesta && x.respuesta.mensaje),
  };
}

/* Clave con la que se recuerda cada consulta. Sin id no se puede deduplicar: se
   arma una estable con lo que haya, para que dos entregas del mismo hecho no
   avisen dos veces. */
function cymClaveDeConsulta(n) {
  return n.idConsulta || `sinid_${n.cymId}_${n.fecha}_${n.email || n.telefono || n.nombre}`.slice(0, 300).replace(/[/\s]+/g, "_");
}

/* La fecha de una consulta como "AAAA-MM-DD ...". Casas y Más la manda así, pero
   el repaso compara las fechas como texto: si un día llegara "07/10/2026",
   quedaría SIEMPRE fuera de la ventana y ninguna consulta se avisaría. */
function cymFechaISO(f) {
  const t = String(f || "").trim();
  const m = t.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(.*)$/);
  return m ? `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}${m[4]}` : t;
}

/* Qué pasó con una consulta, según su marca en cymConsultasVistas. */
function cymEstadoDeVista(snap, ahoraMs) {
  if (!snap || !snap.exists) return "pendientes";
  const d = snap.data() || {};
  if (d.propertyId) return "avisadas";
  if (d.sinPropiedad) return "sinPropiedad";
  if (d.origen === "inicial") return "alActivar";
  // Marca sin resultado: o se está procesando en este momento, o quedó a medias.
  const t = Date.parse(d.at || "");
  return (!isNaN(t) && ahoraMs - t < 3 * 60 * 1000) ? "avisadas" : "aMedias";
}

/* Busca la propiedad del CRM a la que corresponde una consulta.
   Primero por cymId (el id que devolvió el alta). Si no aparece -por ejemplo, un
   aviso cargado a mano en el portal, o uno que se republicó y cambió de id- se
   intenta por nuestro propio código de referencia, que viaja en el alta como
   id_orig y es el que se ve en el aviso (#MAL-XXXXX). */
async function cymBuscarPropiedad(n) {
  if (n.cymId) {
    const q = await db.collection("properties").where("cymId", "==", n.cymId).limit(1).get();
    if (!q.empty) return q.docs[0];
  }
  for (const code of [n.idOrig, n.cymId]) {
    if (!code) continue;
    const q = await db.collection("properties").where("ficha.PROPERTY_CODE", "==", code).limit(1).get();
    if (!q.empty) return q.docs[0];
    // id_orig puede ser directamente el id del documento (propiedades sin código).
    const d = await db.doc(`properties/${code}`).get().catch(() => null);
    if (d && d.exists) return d;
  }
  return null;
}

/* Procesa una consulta. Devuelve qué pasó, para que el llamador lo registre.
   origen: "callback" | "repaso". */
async function cymProcesarConsulta(crudo, origen) {
  const n = cymNormalizarConsulta(crudo);
  const clave = cymClaveDeConsulta(n);

  /* Candado de una sola consulta (ver consultaTomarCandado). Uno que quedó SIN
     resultado es de una ejecución que murió a mitad de camino: se retoma. Antes
     se daba por "duplicada" para siempre, y como el callback respondía antes de
     procesar, eso pasaba: la consulta quedaba vista sin haberse avisado nunca, y
     el repaso de los 10 minutos ya no la levantaba. */
  const toma = await consultaTomarCandado(db.doc(`cymConsultasVistas/${clave}`), {
    idConsulta: n.idConsulta || null, cymId: n.cymId || null,
    fecha: n.fecha || null, origen, at: new Date().toISOString(),
  }, (d) => !!(d.propertyId || d.sinPropiedad || d.origen === "inicial"));
  if (toma === "hecha") return { estado: "duplicada", clave };
  if (toma === "en_curso") return { estado: "en_curso", clave };

  try {
    return await cymAvisarConsulta(n, clave, origen);
  } catch (e) {
    /* Falló a mitad de camino: el candado se suelta para que el próximo repaso
       la tome enseguida. Los avisos llevan id propio: reintentar no duplica. */
    await db.doc(`cymConsultasVistas/${clave}`).delete().catch(() => {});
    throw e;
  }
}

async function cymAvisarConsulta(n, clave, origen) {
  const propDoc = await cymBuscarPropiedad(n);
  if (!propDoc) {
    /* La consulta existe pero no sabemos de qué propiedad es. Antes esto quedaba
       en un log que nadie mira y el interesado se perdía. Ahora se le avisa a la
       Dirección con los datos de contacto, que es lo que importa. */
    logger.warn(`Casas y Más: consulta ${n.idConsulta || "(sin id)"} sin propiedad (id_propiedad ${n.cymId || "-"}, id_orig ${n.idOrig || "-"})`);
    let avisadosSp = 0;
    const direccionSp = await getDireccion();
    for (const u of direccionSp) {
      if (await avisarConsulta(u, {
        type: "lead_portal", propertyId: null, propertyTitle: "",
        userName: "Casas y Más",
        text: `Consulta sin propiedad identificada (${n.cymId || "sin id"}) — ` +
              `Contacto: ${[n.nombre, n.telefono, n.email].filter(Boolean).join(" · ")}` +
              (n.mensaje ? `\n${n.mensaje}` : ""),
        leadNombre: n.nombre, userPhone: n.telefono || null, leadEmail: n.email || null,
      }, { title: "Consulta de Casas y Más", body: n.nombre }, `cymsp_${clave}_${u.uid}`)) avisadosSp++;
    }
    // Tiene que quedar escrito para todos: si no, no figura como avisada y se reintenta.
    if (!direccionSp.length || avisadosSp < direccionSp.length) throw new Error(`No se pudo escribir el aviso de la consulta para todos (${avisadosSp} de ${direccionSp.length}).`);
    await db.doc(`cymConsultasVistas/${clave}`).update({ sinPropiedad: true }).catch(() => {});
    return { estado: "sin_propiedad", clave, cymId: n.cymId };
  }

  const p = propDoc.data();
  /* MISMO formato que las consultas de Mercado Libre ("Contacto: Nombre · tel ·
     mail"). La campanita saca de ahí el nombre para el titular y arma los botones
     de WhatsApp, Llamar y Mail. Con el formato viejo (el nombre suelto al
     principio) no lo reconocía: el aviso decía "Casas y Más" y no traía botones.
     Los campos sueltos (leadNombre, userPhone...) van además del texto: son los
     que manda el que no depende de adivinar con expresiones regulares. */
  const texto = `Consulta de Casas y Más — Contacto: ${[n.nombre, n.telefono, n.email].filter(Boolean).join(" · ")}` +
                (n.operacion ? ` · ${n.operacion}` : "") + (n.mensaje ? `\n${n.mensaje}` : "");

  /* Le llega al agente dueño y a la Dirección. Antes era solo al dueño: si el
     agente no entraba al CRM en el día, la consulta quedaba sin responder y
     nadie más se enteraba. Las consultas de portal son plata sobre la mesa. */
  const destinos = [];
  if (p.ownerId) {
    const dueno = await db.doc(`users/${p.ownerId}`).get();
    if (dueno.exists) destinos.push({ uid: p.ownerId, ...dueno.data() });
  }
  // Propiedad de un agente asociado: la consulta es solo suya.
  if (!esPropiedadDeAsociado(p)) for (const u of await getDireccion()) {
    if (!destinos.some((d) => d.uid === u.uid)) destinos.push(u);
  }
  let avisados = 0;
  for (const u of destinos) {
    if (await avisarConsulta(u, {
      type: "lead_portal", propertyId: propDoc.id, propertyTitle: p.title || "",
      userName: "Casas y Más", text: texto,
      leadNombre: n.nombre, userPhone: n.telefono || null, leadEmail: n.email || null,
      leadMensaje: n.mensaje || null, leadFecha: n.fecha || null,
    }, { title: "Consulta de Casas y Más", body: `${n.nombre} — ${p.title || ""}` },
    `cym_${clave}_${u.uid}`)) avisados++;
  }
  if (!destinos.length || avisados < destinos.length) throw new Error(`No se pudo escribir el aviso de la consulta para todos (${avisados} de ${destinos.length}).`);
  await db.doc(`cymConsultasVistas/${clave}`).update({ propertyId: propDoc.id }).catch(() => {});
  await registrarLog(propDoc.id, `Casas y Más: consulta (${origen})`, true,
    `${n.nombre}${n.telefono ? " · " + n.telefono : ""}`);
  return { estado: "avisada", clave, propertyId: propDoc.id };
}

exports.leadCasasYMas = onRequest(async (req, res) => {
  if (req.method === "GET") { res.status(200).send("OK — receptor de consultas de Casas y Más activo (usar POST)"); return; }
  if (req.method !== "POST") { res.status(405).send("Método no permitido"); return; }

  const body = (typeof req.body === "object" && req.body) || {};

  /* VALIDACIÓN DE FIRMA (Casas y Más, 12/09/2026).
     Mandan dos headers: X-CasasYMas-Timestamp y X-CasasYMas-Signature, este
     último con formato sha256=<hash>. Se firma HMAC-SHA256 sobre el string
     "{timestamp}.{body}" con el callback_secret.

     Se usa req.rawBody y NO JSON.stringify(req.body): Cloud Functions ya parseó
     el cuerpo, y volver a serializarlo puede cambiar el orden de las claves o
     los espacios, con lo cual la firma NUNCA coincidiría. rawBody es el buffer
     original tal cual llegó, que es sobre lo que ellos firmaron.

     Es OPCIONAL: mientras CYM_CALLBACK_SECRET esté vacío, las consultas se
     aceptan igual que antes. Así configurarlo no interrumpe el servicio. */
  const secret = String(process.env.CYM_CALLBACK_SECRET || "");
  if (secret) {
    const firma = String(req.get("X-CasasYMas-Signature") || "");
    const ts = String(req.get("X-CasasYMas-Timestamp") || "");
    const crudo = req.rawBody ? req.rawBody.toString("utf8") : JSON.stringify(body);
    if (!firma || !ts) { await cymRegistrarRechazo(req, "sin_firma"); res.status(401).send("Falta la firma"); return; }

    // Ventana de 5 minutos: sin esto, alguien que capture un callback válido
    // puede reenviarlo indefinidamente y crearía consultas falsas.
    // Viene en segundos; si algún día lo mandan en milisegundos, se convierte
    // (si no, todos los callbacks se rechazarían por "vencidos").
    const tsSeg = Number(ts) > 1e12 ? Number(ts) / 1000 : Number(ts);
    const edad = Math.abs(Date.now() / 1000 - tsSeg);
    if (!Number.isFinite(edad) || edad > 300) {
      logger.warn(`leadCasasYMas: timestamp fuera de ventana (${Math.round(edad)}s)`);
      await cymRegistrarRechazo(req, "timestamp_vencido");
      res.status(401).send("Timestamp vencido");
      return;
    }

    const esperado = crypto.createHmac("sha256", secret)
      .update(`${ts}.${crudo}`).digest("hex");
    const recibida = firma.replace(/^sha256=/, "");
    // Comparación en tiempo constante: comparar con === filtra información sobre
    // el hash por el tiempo que tarda en fallar.
    const a = Buffer.from(esperado, "utf8"), b = Buffer.from(recibida, "utf8");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      logger.warn("leadCasasYMas: firma inválida");
      await cymRegistrarRechazo(req, "firma_invalida");
      res.status(401).send("Firma inválida");
      return;
    }
  }

  // Clave por query o cuerpo: quedó de antes de que existiera la firma. Se
  // mantiene por si se prefiere ese método, pero la firma es lo bueno.
  const clave = String(process.env.CYM_LEAD_KEY || "");
  if (clave) {
    const recibida = String((req.query && req.query.clave) || body.key || "");
    if (recibida !== clave) { await cymRegistrarRechazo(req, "clave_invalida"); res.status(401).send("Clave inválida"); return; }
  }

  let rawRef = null;
  try {
    rawRef = await db.collection("leadsPortales").add({
      fuente: "casasymas", recibido: new Date().toISOString(), body,
      query: req.query || {}, procesado: false,
    });
  } catch (e) { logger.warn("leadCasasYMas: no se pudo guardar el crudo", e.message); }

  /* Se procesa ANTES de responder. Antes se respondía primero ("200, gracias") y
     recién después se avisaba: en funciones de 2.ª generación lo que queda
     corriendo después de responder puede frenarse y no terminar nunca. La
     consulta quedaba marcada como vista sin haberse avisado. */
  try {
    /* El callback NO tiene la misma forma que GET /consultas (confirmado por
       Casas y Más, 07/09/2026): el identificador viene como "id_consulta" y no
       como "id". Las dos formas las contempla cymNormalizarConsulta. */
    const c = body.consultas || body.consulta || body;
    const r = await cymProcesarConsulta(c, "callback");
    if (rawRef) {
      await rawRef.update({
        procesado: true, resultado: r.estado,
        propertyId: r.propertyId || null, idConsulta: r.clave || null,
      });
    }
  } catch (e) {
    logger.error("leadCasasYMas: error al procesar", e);
    if (rawRef) { try { await rawRef.update({ error: String(e.message || e) }); } catch (e2) { /* nada */ } }
  }
  // 200 también si falló: el repaso de cada 10 minutos la vuelve a levantar.
  res.status(200).json({ ok: true });
});

/* Un callback rechazado tiene que DEJAR RASTRO. Si no, un problema de firma se
   ve exactamente igual que "nadie consultó todavía": silencio. Se guarda el
   intento -sin procesarlo- y se le avisa a la Dirección una vez por día, porque
   significa que hay consultas reales que no están entrando. */
async function cymRegistrarRechazo(req, motivo) {
  try {
    const crudo = req.rawBody ? req.rawBody.toString("utf8").slice(0, 4000) : "";
    await db.collection("leadsPortales").add({
      fuente: "casasymas", recibido: new Date().toISOString(),
      rechazado: true, motivo, procesado: false,
      headers: {
        firma: String(req.get("X-CasasYMas-Signature") || ""),
        timestamp: String(req.get("X-CasasYMas-Timestamp") || ""),
        // Sirve para ver si mandan los headers con OTRO nombre.
        presentes: Object.keys(req.headers || {}).filter((h) => /casas|sign|token|hmac/i.test(h)),
      },
      crudo,
    });
    const hoy = new Date().toISOString().slice(0, 10);
    for (const u of await getDireccion()) {
      await crearNotificacion(u, {
        type: "portal_error", subtipo: "consultas", userName: "Casas y Más",
        text: `Llegó una consulta de Casas y Más y el CRM la rechazó (${motivo}). ` +
              "No se está avisando al agente por esta vía. Revisá CYM_CALLBACK_SECRET.",
      }, { title: "Casas y Más", body: "Consulta rechazada por validación" },
      `cymrech_${hoy}_${motivo}_${u.uid}`);
    }
  } catch (e) { logger.warn("cymRegistrarRechazo:", e.message); }
}

/* ---------------------------------------------------------------------------
   REPASO PROGRAMADO DE CONSULTAS
   Red de seguridad del callback. Lee GET /consultas y avisa lo que no se avisó.

   La PRIMERA corrida avisa solo las consultas de los últimos días
   (CYM_PRIMERA_DIAS) y marca como vistas las anteriores. Si no, al desplegar
   esto saldrían de golpe avisos de todas las consultas históricas del portal.
   (Antes la primera corrida no avisaba NINGUNA: si el repaso nunca había
   corrido, las consultas de ayer quedaban marcadas como vistas sin avisarse.)
   --------------------------------------------------------------------------- */
const CYM_REPASO_DIAS = 15;   // ventana de consultas a mirar en cada corrida
const CYM_PRIMERA_DIAS = 3;   // en la primera corrida, de cuántos días para acá se avisa

async function cymRepasarConsultas(origen) {
  if (!CYM_API_KEY) return { ok: false, mensaje: "Falta CYM_API_KEY." };
  const r = await cymFetch("/consultas", null, "GET");
  if (!r.ok) {
    logger.warn(`cymRepasarConsultas: ${r.codigo} ${r.mensaje}`);
    return { ok: false, codigo: r.codigo, mensaje: r.mensaje };
  }
  const c = r.data && r.data.consultas;
  const lista = Array.isArray(c) ? c : (c ? [c] : []);

  const marcaRef = db.doc("adminData/cymRepasoConsultas");
  const marca = await marcaRef.get();
  const primera = !marca.exists;

  // Solo las recientes: las viejas ya se avisaron o quedaron marcadas.
  const desde = new Date(Date.now() - CYM_REPASO_DIAS * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const recientes = lista.filter((x) => cymFechaISO(x && x.fecha).slice(0, 10) >= desde);
  const desdePrimera = new Date(Date.now() - CYM_PRIMERA_DIAS * 24 * 3600 * 1000).toISOString().slice(0, 10);

  const res = { ok: true, total: lista.length, revisadas: recientes.length, avisadas: 0, duplicadas: 0, sinPropiedad: 0, primera };
  for (const x of recientes) {
    try {
      if (primera && cymFechaISO(x && x.fecha).slice(0, 10) < desdePrimera) {
        // Silenciosa: las de hace más de CYM_PRIMERA_DIAS días se marcan como vistas sin notificar.
        const n = cymNormalizarConsulta(x);
        const clave = cymClaveDeConsulta(n);
        await db.doc(`cymConsultasVistas/${clave}`).create({
          idConsulta: n.idConsulta || null, cymId: n.cymId || null, fecha: n.fecha || null,
          origen: "inicial", at: new Date().toISOString(),
        }).catch(() => {});
        continue;
      }
      const out = await cymProcesarConsulta(x, origen || "repaso");
      if (out.estado === "avisada") res.avisadas++;
      else if (out.estado === "duplicada") res.duplicadas++;
      else if (out.estado === "sin_propiedad") res.sinPropiedad++;
    } catch (e) {
      logger.error("cymRepasarConsultas: consulta con error", e);
    }
  }
  const marcaAt = new Date().toISOString();
  await marcaRef.set({
    ultimoAt: marcaAt, ultimoTotal: lista.length,
    ultimoAvisadas: res.avisadas, ultimoOrigen: origen || "repaso",
    // Cuándo corrió por última vez el repaso PROGRAMADO: con esto el diagnóstico
    // distingue "anda solo" de "alguien apretó el botón hace un rato".
    ...((origen || "repaso") === "repaso" ? { ultimoProgramadoAt: marcaAt } : {}),
  }, { merge: true });
  if (res.avisadas) {
    logger.info(`cymRepasarConsultas: ${res.avisadas} consulta(s) que el callback no trajo.`);
  }
  return res;
}

/* Cada 10 minutos. Es una sola llamada a la API del portal por corrida.
   Hace cuatro repasos (consultas de Casas y Más y de InfoCasas, publicaciones
   y fotos de InfoCasas) con topes propios de 2 minutos y 90 segundos: con 300
   segundos de límite, un día lento cortaba la corrida a la mitad. 540 sigue por
   debajo de los 10 minutos que hay entre corridas. */
exports.revisarConsultasCYM = onSchedule(
  { schedule: "*/10 * * * *", timeZone: "America/Montevideo", timeoutSeconds: 540 },
  async () => {
    // Cada portal por separado: que falle uno no deja al otro sin repasar.
    try { await cymRepasarConsultas("repaso"); } catch (e) { logger.error("revisarConsultasCYM (Casas y Más):", e); }
    try { await icRepasarPendientes(); } catch (e) { logger.error("revisarConsultasCYM (InfoCasas):", e); }
    // Publicaciones de InfoCasas que siguen sin confirmar: se mira cómo terminó su tarea.
    try { await icRepasarPublicaciones(); } catch (e) { logger.error("revisarConsultasCYM (publicaciones IC):", e); }
    // Avisos de InfoCasas con la revisión de fotos vencida: si faltan, se reenvían.
    try { await icRepasarFotos(); } catch (e) { logger.error("revisarConsultasCYM (fotos IC):", e); }
  },
);

/* Mismo repaso, a pedido de la Dirección desde el CRM. */
exports.repasarConsultasCYM = onCall({ timeoutSeconds: 300 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  return await cymRepasarConsultas("manual");
});

/* ---------------------------------------------------------------------------
   DIAGNÓSTICO: por qué no llegan las consultas
   Responde las tres preguntas de una, sin tener que mirar logs:
     1. ¿Hay consultas en el portal?
     2. ¿Llegó alguna vez un callback? ¿Se rechazó alguno?
     3. ¿Los avisos publicados tienen registrada la URL del callback?
   --------------------------------------------------------------------------- */
exports.cymDiagnostico = onCall({ timeoutSeconds: 300 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const out = {
    configuracion: {
      callbackUrl: CYM_CALLBACK_URL || null,
      secretoConfigurado: !!process.env.CYM_CALLBACK_SECRET,
      claveConfigurada: !!process.env.CYM_LEAD_KEY,
    },
  };

  // 1. Consultas que el portal tiene registradas.
  const r = await cymFetch("/consultas", null, "GET");
  if (r.ok) {
    const c = r.data && r.data.consultas;
    const lista = Array.isArray(c) ? c : (c ? [c] : []);
    const ult = lista.slice().sort((a, b) => String(b.fecha || "").localeCompare(String(a.fecha || "")));
    out.portal = {
      consultas: lista.length,
      ultima: ult[0] ? { fecha: ult[0].fecha || null, propiedad: ult[0].id_propiedad || null, nombre: ult[0].nombre || null } : null,
      // Nombres de campo reales de la respuesta: si cambian, se ve acá.
      camposDeUna: ult[0] ? Object.keys(ult[0]) : null,
    };
  } else {
    out.portal = { error: r.mensaje, codigo: r.codigo };
  }

  // 2. Qué recibió nuestro endpoint.
  const leads = await db.collection("leadsPortales").where("fuente", "==", "casasymas").get();
  const rech = leads.docs.filter((d) => d.data().rechazado);
  const ok = leads.docs.filter((d) => !d.data().rechazado);
  const fechas = (arr) => arr.map((d) => d.data().recibido || "").sort();
  out.callbacks = {
    recibidos: ok.length,
    ultimoRecibido: fechas(ok).slice(-1)[0] || null,
    rechazados: rech.length,
    ultimoRechazo: rech.length ? { at: fechas(rech).slice(-1)[0], motivo: rech[rech.length - 1].data().motivo } : null,
    // Qué headers de firma llegaron: si viene vacío, no están firmando.
    headersDelUltimoRechazo: rech.length ? rech[rech.length - 1].data().headers || null : null,
  };

  // 3. Avisos publicados y si el portal los tiene con callback.
  const props = await db.collection("properties").where("cymEstado", "==", "publicado").get();
  out.propiedades = { publicadas: props.size, conCymId: props.docs.filter((d) => d.data().cymId).length };

  const marca = await db.doc("adminData/cymRepasoConsultas").get();
  out.repaso = marca.exists ? marca.data() : { pendiente: "todavía no corrió" };

  out.pista = !out.portal.consultas
    ? "El portal no registra ninguna consulta: por ahí las visitas usan los botones de teléfono y WhatsApp, que NO generan consulta."
    : out.callbacks.rechazados
      ? "Llegaron callbacks y se rechazaron por validación: revisá CYM_CALLBACK_SECRET."
      : out.callbacks.recibidos
        ? "El callback funciona."
        : "Hay consultas en el portal pero nunca llegó un callback: el repaso programado las levanta igual.";
  return out;
});

/* Obtiene el callback_secret de Casas y Más.

   Se consigue haciendo POST /modificar_inmobiliaria con la url_callback_consultas
   ya configurada: la respuesta trae el secreto.

   ⚠️  ES FIJO Y NO SE REGENERA. Aunque se vuelva a llamar al endpoint, sigue
   siendo el mismo, así que hay que guardarlo bien la primera vez. Por eso esta
   función además lo deja en adminData/cymSecret: si se pierde el .env, el valor
   no se perdió.

   Solo la Dirección, y el secreto vuelve completo una sola vez para copiarlo. */
exports.cymObtenerSecret = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const url = String((request.data && request.data.url) || CYM_CALLBACK_URL || "");
  if (!url) {
    throw new HttpsError("failed-precondition",
      "Falta la URL del callback. Cargá CYM_CALLBACK_URL en el .env o pasala como 'url'.");
  }
  const r = await cymFetch("/modificar_inmobiliaria", { url_callback_consultas: url });
  if (!r.ok) {
    return { ok: false, codigo: r.codigo, mensaje: r.mensaje, detalle: r.data };
  }
  const secret = String(r.data.callback_secret || "");
  if (secret) {
    try {
      await db.doc("adminData/cymSecret").set({
        secret, url, obtenidoAt: new Date().toISOString(), por: request.auth.uid,
      });
    } catch (e) { logger.warn("cymObtenerSecret: no se pudo guardar", e.message); }
  }
  return {
    ok: true, url, secret,
    pista: secret
      ? "Copiá el secreto a CYM_CALLBACK_SECRET en functions/.env y redesplegá leadCasasYMas."
      : "La respuesta no trajo callback_secret. Revisá el crudo.",
    crudo: r.data,
  };
});

/* Explorador de solo lectura para Casas y Más, equivalente a icGet.

   Se agregó porque el modal mostraba "En el portal: Inactiva" para avisos que
   estaban perfectamente publicados: la lectura de GET /propiedades asumía una
   estructura ({propiedades:[{activa:"1"}]}) que nunca verificamos contra la
   respuesta real.

   Solo GET. La ruta se pasa entera, y se rechaza cualquier cosa que escriba. */
exports.cymGet = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  let ruta = String((request.data && request.data.path) || "").trim();
  if (!ruta) throw new HttpsError("invalid-argument", "Falta 'path' (por ejemplo: /propiedades).");
  if (!ruta.startsWith("/")) ruta = "/" + ruta;
  if (/alta|modificar|eliminar|destacar|subir/i.test(ruta)) {
    throw new HttpsError("permission-denied", "Esa ruta escribe. Desde acá solo se lee.");
  }
  const extra = (request.data && request.data.body) || {};
  const r = await cymFetch(ruta, extra, "GET");
  const d = r.data;
  return {
    ruta, ok: r.ok, codigo: r.codigo, mensaje: r.mensaje, httpStatus: r.httpStatus,
    claves: d && typeof d === "object" ? Object.keys(d) : null,
    crudo: d,
  };
});

/* Vincula cada agente del CRM con su código de agente en InfoCasas.

   GET /client/{id}/agent devuelve los agentes dados de alta en el portal con su
   id numérico. Se cruzan con los usuarios del CRM por CORREO (sin distinguir
   mayúsculas: en el portal figura "Fabricio9061@gmail.com") y se guarda el
   código en users/{uid}.icAgentId. Con eso cada aviso sale con el contacto de
   quien lo captó.

   Los ids son distintos entre QA y producción, así que esto se corre una vez
   por ambiente. Por defecto hace ensayo: con aplicar:true escribe. */
exports.icVincularAgentes = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const aplicar = !!(request.data && request.data.aplicar);
  /* Equivalencias a mano: { "correo en el CRM": "correo en InfoCasas" }.
     Hace falta cuando un agente no pudo registrarse en el portal con su correo
     de siempre -por ejemplo porque ya lo usaba otra inmobiliaria- y quedó con
     uno distinto. El correo del CRM es el de inicio de sesión y no se toca. */
  const alias = {};
  const ali = (request.data && request.data.alias) || {};
  for (const [crm, portal] of Object.entries(ali)) {
    alias[String(crm).trim().toLowerCase()] = String(portal).trim().toLowerCase();
  }
  const clientId = await icClientId();
  const r = await icFetch(`/client/${encodeURIComponent(clientId)}/agent`);
  if (!r.ok) return { ok: false, status: r.status, detalle: r.data };
  const agentes = Array.isArray(r.data) ? r.data : (r.data && (r.data.data || r.data.results)) || [];

  const porMail = {};
  for (const a of agentes) {
    const m = String(a.email || "").trim().toLowerCase();
    if (m) porMail[m] = a;
  }

  const usuarios = await db.collection("users").get();
  const vinculados = [], sinCodigo = [];
  for (const d of usuarios.docs) {
    const u = d.data() || {};
    if (u.status !== "approved") continue;
    const m = String(u.email || "").trim().toLowerCase();
    const ag = porMail[alias[m] || m];
    if (ag) {
      vinculados.push({ nombre: u.name || m, email: m, icAgentId: Number(ag.id),
                        anterior: u.icAgentId || null });
      if (aplicar) await d.ref.update({ icAgentId: Number(ag.id) });
      delete porMail[alias[m] || m];
    } else {
      sinCodigo.push({ nombre: u.name || m, email: m });
    }
  }
  // Agentes del portal que no se encontraron en el CRM: correo distinto o de baja.
  const sobrantes = Object.values(porMail).map((a) => ({ nombre: a.name, email: a.email, id: a.id }));

  return {
    ok: true, aplicado: aplicar, clientId,
    agentesEnPortal: agentes.length,
    vinculados, sinCodigo, sobrantes,
    pista: aplicar ? "Listo: los códigos quedaron guardados."
                   : "Ensayo: no se escribió nada. Revisá la lista y corré con aplicar:true.",
  };
});

/* ============================================================================
   TOMAR EL CONTROL DE LOS AVISOS DE INFOCASAS
   ----------------------------------------------------------------------------
   La API edita y da de baja por listing_id, no por nuestro código. Los avisos
   actuales los creó el feed XML, así que el CRM nunca recibió esos listing_id:
   sincronizarPortales solo actúa sobre las propiedades que lo tienen guardado,
   y hoy no lo tiene ninguna. Mientras sea así, ningún cambio de precio ni baja
   sale por la API.

   Esto lee TODOS los avisos de GET /listing (página por página), los cruza con
   las propiedades del CRM y dice cuáles se pueden controlar y cuáles no.

   Cruce, en este orden:
     1. integrator_code = id del documento (lo que el feed manda en <id>)
     2. integrator_code = código de la ficha (MAL-XXXXX), si ese código es único
        (hay fichas con códigos de relleno como "000" repetidos)
     3. número del aviso = icFrPropertyId, o el número al final de la URL de
        InfoCasas que pegó un agente

   Por defecto es un ENSAYO: no escribe nada y devuelve el informe.
   Con aplicar:true, además:
     · guarda icListingId, icFrPropertyId e icIntegratorCode en cada propiedad
       que tiene UN solo aviso (las repetidas se deciden a mano);
     · limpia los restos de las pruebas en QA: icListingId que no existen en
       producción y harían fallar las ediciones.
   En ningún caso escribe en InfoCasas: solo en nuestro Firestore.
   ========================================================================== */

const IC_ESTADO_CRM = {
  available: "disponible", reserved: "reservada", sold: "vendida",
  rented: "alquilada", archived: "archivada",
};

/* Estado de cada aviso en InfoCasas (documentación de GET /listing). */
const IC_ESTADO_AVISO = {
  "0": "incompleto", "1": "desactivado", "2": "sin cupo", "4": "activo",
  "5": "caducado", "7": "eliminado", "9": "con error", "10": "publicándose",
  "11": "rechazado",
};
/* Desactivado, caducado y eliminado no se ven en el portal: no hay nada que
   controlar ahí. Son los avisos viejos que no tienen listing_id. */
const IC_ESTADOS_INACTIVOS = ["1", "5", "7"];

/* Lee todos los avisos. Según la documentación de InfoCasas, "next" es el
   NÚMERO de la página siguiente (no una dirección) y page_size cambia cuántos
   vienen por página. La primera versión esperaba una dirección y se quedaba en
   la primera página: leía 10 de 44.
   conProductos: cada aviso trae sus productos activos (destacados, etiquetas)
   con show-products=1, como explicó InfoCasas (ver ic-destacados.js). */
async function icLeerTodosLosAvisos({ conProductos = false } = {}) {
  const TAM = 100;
  const PROD = conProductos ? "show-products=1&" : "";
  const avisos = [];
  const vistos = new Set();
  let total = null;
  let conTam = true;
  let ruta = `/listing?${PROD}page_size=${TAM}`;
  for (let pagina = 0; ruta && pagina < 60; pagina++) {
    // Con reintento si la API pide esperar (429): esta lista la usa también la
    // publicación para no duplicar avisos, y un 429 ahí la frenaría.
    let r = await icFetchConReintento(ruta, { conCookie: true });
    if (!r.ok && pagina === 0 && conTam && r.status !== 429) {
      // Si no aceptan page_size, se sigue con el tamaño de página de ellos.
      conTam = false;
      ruta = conProductos ? "/listing?show-products=1" : "/listing";
      r = await icFetchConReintento(ruta, { conCookie: true });
    }
    if (!r.ok) {
      throw new HttpsError("unavailable", `InfoCasas respondió ${r.status} al leer ${ruta}.`);
    }
    const d = r.data || {};
    const lista = Array.isArray(d) ? d : (d.results || d.data || []);
    if (total == null) {
      total = Array.isArray(d) || d.count == null ? null : Number(d.count);
    }
    let nuevos = 0;
    for (const x of lista) {
      const fr = String(x.frPropertyId || x.fr_property_id || "");
      const listingId = String(x.id || x.listing_id || "");
      const clave = fr || listingId || JSON.stringify(x);
      if (vistos.has(clave)) continue;
      vistos.add(clave);
      nuevos++;
      // El código puede venir con cualquiera de estos nombres según el endpoint.
      const cod = [x.integratorCode, x.integrator_code, x.external_code, x.externalCode]
        .find((v) => v != null && String(v).trim() !== "");
      avisos.push({
        fr,
        listingId: listingId || null,
        codigo: cod != null && String(cod).trim() ? String(cod).trim() : null,
        estado: x.status != null ? String(x.status) : "",
        ...(conProductos ? { productos: ICD.productosDe(x) } : {}),
      });
    }
    ruta = null;
    // Una página sin nada nuevo corta el ciclo: si "next" apuntara siempre a la
    // misma página, esto daría vueltas para siempre.
    const sig = Array.isArray(d) ? null : d.next;
    if (sig != null && sig !== false && String(sig) !== "" && nuevos) {
      if (/^\d+$/.test(String(sig))) {
        ruta = "/listing?" + PROD + (conTam ? `page_size=${TAM}&` : "") + `page=${sig}`;
      } else if (String(sig).includes("?")) {
        // Por si algún día devuelven una dirección completa en vez del número.
        try {
          const u = new URL(String(sig), IC_API_BASE);
          u.searchParams.delete("_");
          if (conProductos) u.searchParams.set("show-products", "1");
          ruta = "/listing?" + u.searchParams.toString();
        } catch (e) { ruta = null; }
      }
      // Respiro entre páginas: la API corta con 429 si se le pide muy seguido.
      if (ruta) await new Promise((res) => setTimeout(res, 300));
    }
  }
  return { avisos, total: total == null ? avisos.length : total };
}

/* Cruza avisos con propiedades. No lee ni escribe nada. props: [{ id, data }]. */
function icCruzarAvisos(avisos, props) {
  const agregar = (mapa, k, v) => { if (!mapa.has(k)) mapa.set(k, []); mapa.get(k).push(v); };
  const porId = new Map(), porCodigo = new Map(), porNumero = new Map();
  for (const prop of props) {
    const p = prop.data || {};
    porId.set(prop.id, prop);
    const cod = String((p.ficha && p.ficha.PROPERTY_CODE) || "").trim();
    if (cod) agregar(porCodigo, cod, prop);
    const numeros = new Set();
    if (p.icFrPropertyId) numeros.add(String(p.icFrPropertyId));
    if (p.infocasasUrl) {
      // Sin la query: las URLs copiadas del navegador traen "?time=178…".
      const m = String(p.infocasasUrl).split("?")[0].split("#")[0].match(/(\d{6,})\/?$/);
      if (m) numeros.add(m[1]);
    }
    for (const n of numeros) agregar(porNumero, n, prop);
  }

  const filas = avisos.map((a) => {
    let prop = null, via = null;
    if (a.codigo && porId.has(a.codigo)) { prop = porId.get(a.codigo); via = "id"; }
    else if (a.codigo && (porCodigo.get(a.codigo) || []).length === 1) { prop = porCodigo.get(a.codigo)[0]; via = "código"; }
    else if (a.fr && (porNumero.get(a.fr) || []).length === 1) { prop = porNumero.get(a.fr)[0]; via = "número"; }
    return { ...a, prop, via };
  });

  // Solo cuentan los avisos que se ven: uno desactivado no publica nada.
  const inactivo = (f) => IC_ESTADOS_INACTIVOS.includes(String(f.estado));
  const porPropiedad = new Map();
  for (const f of filas) if (f.prop && !inactivo(f)) agregar(porPropiedad, f.prop.id, f);

  const grupos = { listos: [], aBajar: [], sinNumero: [], sinPropiedad: [], repetidos: [], sinAviso: [], inactivos: [] };
  for (const f of filas) {
    const st = f.prop ? ((f.prop.data || {}).status || "available") : null;
    if (inactivo(f)) grupos.inactivos.push(f);
    else if (!f.listingId) grupos.sinNumero.push(f);
    else if (!f.prop) grupos.sinPropiedad.push(f);
    else if (porPropiedad.get(f.prop.id).length > 1) grupos.repetidos.push(f);
    else if (PORTAL_ESTADOS_FUERA.includes(st)) grupos.aBajar.push(f);
    else grupos.listos.push(f);
  }
  grupos.repetidos.sort((a, b) => a.prop.id.localeCompare(b.prop.id));
  for (const prop of props) {
    const p = prop.data || {};
    if ((p.status || "available") !== "available" || p.cierreConfirmado === true) continue;
    if (!porPropiedad.has(prop.id)) grupos.sinAviso.push(prop);
  }
  return { filas, grupos, porPropiedad };
}

function icLineaAviso(f) {
  const est = IC_ESTADO_AVISO[String(f.estado)] || `estado ${f.estado || "?"}`;
  const partes = [`aviso ${f.fr || "?"} (${est})`, f.codigo ? `código ${f.codigo}` : "sin código"];
  if (f.prop) {
    const p = f.prop.data || {};
    const cod = (p.ficha && p.ficha.PROPERTY_CODE) || f.prop.id;
    const est = IC_ESTADO_CRM[p.status || "available"] || p.status;
    partes.push(`→ ${cod} "${String(p.title || "").slice(0, 38)}" (${est}, por ${f.via})`);
  } else {
    partes.push("→ ninguna propiedad del CRM");
  }
  return partes.join(" · ");
}

exports.icTomarControl = onCall({ timeoutSeconds: 300 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const aplicar = !!(request.data && request.data.aplicar);

  /* Si un aviso se agrega o se borra mientras se lee, las páginas se corren y
     alguno queda repetido o salteado. Se vuelve a leer una vez antes de dar la
     lista por incompleta. */
  let lectura = await icLeerTodosLosAvisos();
  if (lectura.avisos.length < lectura.total) {
    const otra = await icLeerTodosLosAvisos();
    if (otra.avisos.length > lectura.avisos.length) lectura = otra;
  }
  const { avisos, total } = lectura;
  const snap = await db.collection("properties").get();
  const props = snap.docs.map((d) => ({ id: d.id, data: d.data() || {}, ref: d.ref }));
  const { filas, grupos } = icCruzarAvisos(avisos, props);

  let guardadas = 0, limpiadas = 0;
  if (aplicar) {
    /* Con la lista incompleta no se escribe nada: la limpieza de restos de QA
       le borraría el listing_id a una propiedad cuyo aviso quedó sin leer. */
    if (avisos.length < total) {
      throw new HttpsError("failed-precondition",
        `Solo se pudieron leer ${avisos.length} de ${total} avisos. No se guardó nada: volvé a correrlo.`);
    }
    const FV = admin.firestore.FieldValue;
    const ahora = new Date().toISOString();
    const escritas = new Set();
    /* Las que ya no están en el mercado también se guardan: con el listing_id
       se pueden dar de baja por la API. Ninguno de estos campos es contenido,
       así que no dispara sincronizarPortales ni la sincronización con ML. */
    for (const f of [...grupos.listos, ...grupos.aBajar]) {
      await f.prop.ref.update({
        icListingId: f.listingId,
        icFrPropertyId: f.fr || FV.delete(),
        icIntegratorCode: f.codigo || FV.delete(),
        icEstado: "publicado",
        icTaskId: FV.delete(),
        icTomadoAt: ahora,
      });
      escritas.add(f.prop.id);
      guardadas++;
    }
    const enProduccion = new Set(avisos.map((a) => a.listingId).filter(Boolean));
    for (const prop of props) {
      const actual = prop.data.icListingId ? String(prop.data.icListingId) : "";
      if (!actual || enProduccion.has(actual) || escritas.has(prop.id)) continue;
      await prop.ref.update({
        icListingId: FV.delete(), icFrPropertyId: FV.delete(), icTaskId: FV.delete(),
        icEstado: FV.delete(), icPublicadoAt: FV.delete(), icQaLimpiadoAt: ahora,
      });
      limpiadas++;
    }
    await registrarLog("", "InfoCasas: tomar el control", true,
      `${guardadas} con listing_id guardado, ${limpiadas} limpiadas de QA`);
  }

  const conNumero = avisos.filter((a) => a.listingId).length;
  const conCodigo = avisos.filter((a) => a.codigo).length;
  const estados = {}, vias = {};
  for (const a of avisos) {
    const k = IC_ESTADO_AVISO[String(a.estado)] || `estado ${a.estado || "?"}`;
    estados[k] = (estados[k] || 0) + 1;
  }
  for (const f of filas) if (f.via) vias[f.via] = (vias[f.via] || 0) + 1;

  return {
    aplicado: aplicar,
    resumen: `InfoCasas: ${total} avisos (leídos ${avisos.length}) · con listing_id: ${conNumero} · ` +
      `con código: ${conCodigo} · estados: ${Object.entries(estados).map(([k, v]) => `${k}×${v}`).join(", ")} · ` +
      `cruzados por id ${vias.id || 0}, por código ${vias["código"] || 0}, por número ${vias["número"] || 0}`,
    grupos: {
      "Listos para controlar por API": grupos.listos.map(icLineaAviso),
      "Publicados pero la propiedad ya no está en el mercado (hay que bajarlos)": grupos.aBajar.map(icLineaAviso),
      "Activos sin listing_id: InfoCasas todavía no les dio número": grupos.sinNumero.map(icLineaAviso),
      "Activos que no corresponden a ninguna propiedad del CRM (hay que bajarlos)": grupos.sinPropiedad.map(icLineaAviso),
      "Más de un aviso para la misma propiedad": grupos.repetidos.map(icLineaAviso),
      "Disponibles en el CRM sin aviso en InfoCasas (hay que publicarlas)": grupos.sinAviso.map((prop) => {
        const p = prop.data || {};
        return `${(p.ficha && p.ficha.PROPERTY_CODE) || prop.id} "${String(p.title || "").slice(0, 45)}" (${p.ownerName || "sin agente"})`;
      }),
      "Desactivados o vencidos en InfoCasas (no se ven, no hace falta tocarlos)": grupos.inactivos.map(icLineaAviso),
    },
    ...(aplicar ? { guardadas, limpiadas } : {}),
    pista: aplicar
      ? `Listo: ${guardadas} propiedades con su listing_id guardado${limpiadas ? `, ${limpiadas} limpiadas de las pruebas en QA` : ""}.`
      : "Ensayo: no se guardó nada. Revisá los grupos antes de aplicar.",
  };
});

/* Busca en los catálogos de InfoCasas y Casas y Más una lista de barrios.

   Existe para completar las tablas de equivalencias: la lista de barrios que
   ofrece el CRM (uruguayData, en propiedad-form.html) tiene lugares reales
   -Pueblo Edén, Guichón, Juanicó- que nunca se cargaron en IC_ZONAS, así que al
   elegirlos la propiedad cae al comodín del departamento. Esto trae los números
   correctos de cada portal para cargarlos.

   Recibe { lista: [{ dep, barrio }] }. Por cada uno devuelve el candidato exacto
   si lo hay, o los parecidos para elegir a mano. Solo lee. */
exports.buscarZonasFaltantes = onCall({ timeoutSeconds: 120 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const lista = (request.data && request.data.lista) || [];
  if (!Array.isArray(lista) || !lista.length) {
    throw new HttpsError("invalid-argument", "Pasá lista: [{ dep, barrio }].");
  }

  // Catálogo de InfoCasas
  const icItems = [];
  const icBase = db.doc("adminData/infocasasUbicaciones");
  if ((await icBase.get()).exists) {
    for (const d of (await icBase.collection("lotes").get()).docs) {
      for (const it of (d.data().items || [])) icItems.push(it);
    }
  }
  // Catálogo de Casas y Más
  const cymItems = [];
  const cymBase = db.doc("adminData/cymZonas");
  if ((await cymBase.get()).exists) {
    for (const d of (await cymBase.collection("lotes").get()).docs) {
      for (const z of (d.data().items || [])) cymItems.push(z);
    }
  }

  const buscar = (items, depId, nombre, campoDep, campoNombre) => {
    const q = icNorm(nombre);
    const delDep = items.filter((x) => String(x[campoDep]) === String(depId));
    const exacto = delDep.find((x) => icNorm(x[campoNombre]) === q);
    if (exacto) return { exacto: { id: String(exacto.id), nombre: exacto[campoNombre] } };
    const parecidos = delDep
      .filter((x) => { const n = icNorm(x[campoNombre]); return n && (n.includes(q) || q.includes(n)); })
      .slice(0, 4)
      .map((x) => ({ id: String(x.id), nombre: x[campoNombre] }));
    return { parecidos };
  };

  const resultados = lista.map(({ dep, barrio }) => {
    const depId = IC_DEPTOS[icNorm(dep)];
    if (!depId) return { dep, barrio, error: "departamento desconocido" };
    return {
      dep, barrio, depId,
      infocasas: buscar(icItems, depId, barrio, "state_id", "name"),
      casasymas: buscar(cymItems, depId, barrio, "depId", "nombre"),
    };
  });

  return {
    catalogos: { infocasas: icItems.length, casasymas: cymItems.length },
    resultados,
  };
});

/* Revisa la LISTA de barrios del CRM contra los tres portales.

   A diferencia de revisarBarrios -que mira las propiedades cargadas-, esta mira
   las opciones que el agente puede elegir en el formulario. Si un barrio de la
   lista no existe en un portal, la próxima propiedad que lo use va a publicarse
   mal o no publicarse, aunque hoy ninguna lo tenga.

   Recibe { lista: { "Montevideo": ["Aguada", ...], ... } } y por cada barrio dice:
     · InfoCasas:     ok / comodín (cae a la zona genérica del departamento)
     · Casas y Más:   ok / falla (no se puede publicar)
     · Mercado Libre: ok / parecido / libre (ML recibe el nombre como texto y lo
                      interpreta él, sin garantía)
   Consulta la API de ubicaciones de Mercado Libre, así que tarda un poco.
   Solo lee. */
exports.revisarListaBarrios = onCall({ timeoutSeconds: 300 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const lista = (request.data && request.data.lista) || {};
  if (typeof lista !== "object" || !Object.keys(lista).length) {
    throw new HttpsError("invalid-argument", "Pasá lista: { departamento: [barrios] }.");
  }

  // Casas y Más: catálogo + mapa manual
  const cymPorDep = {};
  const cb = db.doc("adminData/cymZonas");
  if ((await cb.get()).exists) {
    for (const d of (await cb.collection("lotes").get()).docs) {
      for (const z of (d.data().items || [])) {
        (cymPorDep[z.depId] = cymPorDep[z.depId] || {})[icNorm(z.nombre)] = z.id;
      }
    }
  }
  const man = await db.doc("adminData/cymZonasManual").get();
  const cymManual = man.exists ? (man.data().mapa || {}) : {};

  // Mercado Libre: estados, ciudades y barrios
  let mlStates = [];
  const mlCities = new Map(), mlBarrios = new Map();
  let mlError = null, headers = null;
  try {
    const token = await getValidToken();
    headers = { Authorization: `Bearer ${token}` };
    mlStates = (await axios.get(`${API}/classified_locations/countries/UY`, { headers })).data.states || [];
  } catch (e) { mlError = String(e.message || e); }

  const problemas = [];
  let total = 0;
  for (const [dep, barrios] of Object.entries(lista)) {
    const depId = IC_DEPTOS[icNorm(dep)];
    const zic = (depId && IC_ZONAS[depId]) || {};
    const zcym = (depId && cymPorDep[String(depId)]) || {};

    // ML: ciudades del departamento y su ciudad homónima
    let cities = [], homonima = null, barriosHom = [];
    if (!mlError) {
      const st = mlStates.find((x) => icNorm(x.name) === icNorm(dep));
      if (st) {
        try {
          if (!mlCities.has(st.id)) {
            mlCities.set(st.id, (await axios.get(`${API}/classified_locations/states/${st.id}`, { headers })).data.cities || []);
          }
          cities = mlCities.get(st.id);
          homonima = cities.find((c) => icNorm(c.name) === icNorm(dep)) || (cities.length === 1 ? cities[0] : null);
          if (homonima) {
            if (!mlBarrios.has(homonima.id)) {
              mlBarrios.set(homonima.id, (await axios.get(`${API}/classified_locations/cities/${homonima.id}`, { headers })).data.neighborhoods || []);
            }
            barriosHom = mlBarrios.get(homonima.id);
          }
        } catch (e) { /* un departamento que falla no frena al resto */ }
      }
    }

    for (const b of (barrios || [])) {
      total++;
      const n = icNorm(b);
      const ic = zic[n] != null ? "ok" : "comodín";
      const mc = cymManual[n];
      const cym = ((mc && String(mc.depId) === String(depId)) || zcym[n]) ? "ok" : "falla";
      let ml = "sin datos";
      if (!mlError) {
        if (cities.some((c) => icNorm(c.name) === n)) ml = "ok";
        else if (barriosHom.some((x) => icNorm(x.name) === n)) ml = "ok";
        else if (barriosHom.some((x) => icNorm(x.name).startsWith(n + " "))) ml = "parecido";
        else ml = "libre";
      }
      if (ic !== "ok" || cym !== "ok" || (ml !== "ok" && ml !== "sin datos")) {
        problemas.push({ departamento: dep, barrio: b, infocasas: ic, casasymas: cym, mercadolibre: ml });
      }
    }
  }

  return {
    total, conProblemas: problemas.length, mlError,
    resumen: {
      infocasasComodin: problemas.filter((x) => x.infocasas === "comodín").length,
      casasymasFalla: problemas.filter((x) => x.casasymas === "falla").length,
      mercadolibreLibre: problemas.filter((x) => x.mercadolibre === "libre").length,
    },
    problemas,
  };
});

/* Agrega Cache-Control a las fotos que ya están en Storage.

   Las fotos se subían sin Cache-Control, así que Firebase Storage las servía
   como "no guardar" y el navegador las volvía a bajar enteras en cada visita:
   medido, 1,5 a 2,6 segundos por foto, con la página ya lista en 0,4 s. Las
   fotos nuevas ya se suben con el encabezado; esto corrige las existentes.

   · properties/  -> un año, inmutable. Cada foto tiene nombre único con fecha,
                     nunca se reescribe.
   · users/       -> un día. La foto de perfil puede reemplazarse con el MISMO
                     nombre; con un año se vería la vieja hasta que venza.

   Por defecto hace ensayo. Con aplicar:true escribe. Procesa en tandas para no
   pasarse del tiempo máximo. */
exports.fijarCacheFotos = onCall({ timeoutSeconds: 540, memory: "512MiB" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const aplicar = !!(request.data && request.data.aplicar);
  const reglas = [
    { prefijo: "properties/", cache: "public, max-age=31536000, immutable" },
    { prefijo: "users/", cache: "public, max-age=86400" },
  ];
  const bucket = admin.storage().bucket();
  const resumen = [];
  for (const r of reglas) {
    const [files] = await bucket.getFiles({ prefix: r.prefijo });
    let yaEstaban = 0, aCambiar = 0, cambiados = 0, fallos = 0;
    const pendientes = [];
    for (const f of files) {
      if (f.name.endsWith("/")) continue;              // "carpetas" vacías
      const actual = (f.metadata && f.metadata.cacheControl) || "";
      if (actual === r.cache) { yaEstaban++; continue; }
      aCambiar++;
      pendientes.push(f);
    }
    if (aplicar) {
      // De a 20 en paralelo: rápido sin saturar la API de Storage.
      for (let i = 0; i < pendientes.length; i += 20) {
        const lote = pendientes.slice(i, i + 20);
        const res = await Promise.allSettled(lote.map((f) => f.setMetadata({ cacheControl: r.cache })));
        for (const x of res) { if (x.status === "fulfilled") cambiados++; else fallos++; }
      }
    }
    resumen.push({ carpeta: r.prefijo, archivos: files.length, yaEstaban, aCambiar, cambiados, fallos });
  }
  return {
    aplicado: aplicar, resumen,
    pista: aplicar ? "Listo. La próxima visita las fotos deberían cargar desde el navegador."
                   : "Ensayo: no se cambió nada. Corré con aplicar:true.",
  };
});

/* Revisión de barrios: qué propiedades tienen un barrio que no encuentra zona.

   El problema que resuelve: cuando el barrio no coincide con nada, icZona NO
   falla, cae en silencio a la zona genérica del departamento (IC_ZONA_DEFAULT:
   para Canelones es la 140). La propiedad se publica, pero en una zona que no es
   la suya, y nadie se entera. Así pasó con "Costa de Oro", que no es un barrio
   sino una región.

   Por cada propiedad dice cómo se resolvió la zona en cada portal:
     · "ciudad"   -> coincidió el campo Ciudad/Barrio que escribe el agente. Bien.
     · "barrio"   -> solo coincidió el barrio que estimó el geocodificador. Sirve,
                     pero es menos confiable: conviene revisar la Ciudad/Barrio.
     · "comodín"  -> (solo InfoCasas) no coincidió nada y cayó a la zona genérica.
     · "falla"    -> no hay zona: no se puede publicar.
   Solo lee. */
exports.revisarBarrios = onCall({ timeoutSeconds: 120 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }

  // Catálogo de Casas y Más y su mapa manual, cargados una sola vez.
  const cymPorDep = {};
  const baseCym = db.doc("adminData/cymZonas");
  const cabCym = await baseCym.get();
  if (cabCym.exists) {
    for (const d of (await baseCym.collection("lotes").get()).docs) {
      for (const z of (d.data().items || [])) {
        (cymPorDep[z.depId] = cymPorDep[z.depId] || {})[icNorm(z.nombre)] = z.id;
      }
    }
  }
  const man = await db.doc("adminData/cymZonasManual").get();
  const cymManual = man.exists ? (man.data().mapa || {}) : {};

  const snap = await db.collection("properties").get();
  const problemas = [];
  let revisadas = 0;

  for (const d of snap.docs) {
    const p = d.data() || {};
    const st = p.status || "available";
    if (st !== "available" && st !== "reserved") continue;
    revisadas++;
    const u = p.ubicacion || {};
    const depNombre = p.departamento || u.departamento || "";
    const ciudad = p.ciudad || u.ciudad || "";
    const barrio = u.barrio || "";
    const depId = IC_DEPTOS[icNorm(depNombre)];

    // InfoCasas
    let ic;
    if (!depId) ic = "falla";
    else {
      const z = IC_ZONAS[depId] || {};
      if (icNorm(ciudad) && z[icNorm(ciudad)] != null) ic = "ciudad";
      else if (icNorm(barrio) && z[icNorm(barrio)] != null) ic = "barrio";
      else ic = IC_ZONA_DEFAULT[depId] ? "comodín" : "falla";
    }

    // Casas y Más (mismo orden que cymResolverZona: manual, después catálogo)
    let cym = "falla";
    if (depId) {
      const mapa = cymPorDep[String(depId)] || {};
      const mc = cymManual[icNorm(ciudad)], mb = cymManual[icNorm(barrio)];
      if (icNorm(ciudad) && ((mc && String(mc.depId) === String(depId)) || mapa[icNorm(ciudad)])) cym = "ciudad";
      else if (icNorm(barrio) && ((mb && String(mb.depId) === String(depId)) || mapa[icNorm(barrio)])) cym = "barrio";
    }

    if (ic !== "ciudad" || cym !== "ciudad") {
      problemas.push({
        id: d.id,
        titulo: String(p.title || "").slice(0, 55),
        agente: p.ownerName || "",
        departamento: depNombre, ciudad, barrio,
        infocasas: ic, casasymas: cym,
      });
    }
  }

  // Lo más grave primero: lo que no publica, después el comodín, después el barrio.
  const peso = { falla: 0, "comodín": 1, barrio: 2, ciudad: 3 };
  problemas.sort((a, b) =>
    Math.min(peso[a.infocasas], peso[a.casasymas]) - Math.min(peso[b.infocasas], peso[b.casasymas]));

  return {
    revisadas,
    conProblemas: problemas.length,
    fallan: problemas.filter((x) => x.infocasas === "falla" || x.casasymas === "falla").length,
    alComodin: problemas.filter((x) => x.infocasas === "comodín").length,
    soloPorGeocodificador: problemas.filter((x) =>
      x.infocasas !== "falla" && x.casasymas !== "falla" && x.infocasas !== "comodín").length,
    problemas,
  };
});

/* Revisión previa a la publicación masiva: dice qué propiedades publicarían bien
   en cada portal y cuáles no, SIN enviar nada.

   Con 42 propiedades, publicar a ciegas significa descubrir los problemas de a
   uno y con avisos ya creados a medias. Esto los muestra todos antes. */
exports.revisarParaPublicar = onCall({ timeoutSeconds: 300 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const portal = String((request.data && request.data.portal) || "casasymas");
  const snap = await db.collection("properties").where("status", "==", "available").get();
  const users = {};
  (await db.collection("users").get()).forEach((d) => { users[d.id] = d.data(); });

  const listas = [], conProblemas = [], yaPublicadas = [];
  for (const d of snap.docs) {
    const p = d.data();
    const agente = users[p.ownerId] || {};
    const titulo = String(p.title || "").slice(0, 55);

    if (portal === "casasymas" && p.cymId && p.cymEstado !== "eliminado") {
      yaPublicadas.push({ id: d.id, titulo, portalId: p.cymId }); continue;
    }
    if (portal === "infocasas" && p.icListingId && p.icEstado !== "eliminado") {
      yaPublicadas.push({ id: d.id, titulo, portalId: p.icListingId }); continue;
    }

    const armado = portal === "casasymas"
      ? await cymPayload(p, d.id, agente)
      : await icApiPayload(p, d.id, agente);

    if (armado.ok) listas.push({ id: d.id, titulo, agente: p.ownerName || "" });
    else conProblemas.push({ id: d.id, titulo, agente: p.ownerName || "", faltan: armado.faltan });
  }

  // Qué falta más seguido: sirve para saber qué conviene arreglar primero.
  const motivos = {};
  for (const x of conProblemas) for (const f of x.faltan) {
    const k = f.replace(/\(tiene \d+\)/, "").replace(/"[^"]*"/, "…").trim();
    motivos[k] = (motivos[k] || 0) + 1;
  }
  return {
    portal,
    disponibles: snap.size,
    listas: listas.length, conProblemas: conProblemas.length, yaPublicadas: yaPublicadas.length,
    motivosMasComunes: Object.entries(motivos).sort((a, b) => b[1] - a[1]).map(([m, n]) => ({ motivo: m, propiedades: n })),
    listaListas: listas,
    listaConProblemas: conProblemas,
  };
});

/* Publicación masiva. Publica SOLO las que pasan la revisión y para al primer
   error inesperado.

   'limite' acota cuántas se publican de una: sin ambiente de pruebas conviene
   empezar con pocas, mirar cómo quedaron en el portal, y recién después el
   resto. Por defecto son 5 justamente para que nadie publique 42 sin querer. */
exports.publicarVarias = onCall({ timeoutSeconds: 540 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const portal = String((request.data && request.data.portal) || "casasymas");
  const limite = Math.min(Number((request.data && request.data.limite) || 5), 25);
  const ids = (request.data && request.data.ids) || null;

  const snap = await db.collection("properties").where("status", "==", "available").get();
  const users = {};
  (await db.collection("users").get()).forEach((d) => { users[d.id] = d.data(); });

  const hechas = [], saltadas = [];
  let corte = null;

  for (const d of snap.docs) {
    if (hechas.length >= limite) break;
    if (ids && !ids.includes(d.id)) continue;
    const p = d.data();
    const yaEsta = portal === "casasymas"
      ? (p.cymId && p.cymEstado !== "eliminado")
      : (p.icListingId && p.icEstado !== "eliminado");
    if (yaEsta) { saltadas.push({ id: d.id, motivo: "ya publicada" }); continue; }

    const agente = users[p.ownerId] || {};
    const armado = portal === "casasymas"
      ? await cymPayload(p, d.id, agente)
      : await icApiPayload(p, d.id, agente);
    if (!armado.ok) { saltadas.push({ id: d.id, motivo: armado.faltan.join(", ") }); continue; }

    try {
      if (portal === "casasymas") {
        // Mismo camino que el alta automática y el botón: candado + sin duplicados.
        const r = await cymPublicar(d.ref, d.id, { origen: "lote", usuario: { uid: request.auth.uid, nombre: email } });
        if (r.enCurso) { saltadas.push({ id: d.id, motivo: "publicación en curso" }); continue; }
        if (!r.ok) { corte = { id: d.id, codigo: r.codigo || null, detalle: r.mensaje || (r.faltan || []).join(", ") }; break; }
        hechas.push({ id: d.id, portalId: r.cymId, fotos: r.fotos, fotosOk: r.fotosOk });
      } else {
        /* Mismo camino que el alta automática: candado, sin duplicados y la
           propiedad queda "pendiente" para que el webhook la confirme. Antes
           publicaba directo sin marcarla: una edición posterior la volvía a
           publicar y el aviso quedaba repetido. */
        const r = await icPublicar(d.ref, d.id, { manual: true, esperar: false });
        if (r.enCurso || r.omitido) { saltadas.push({ id: d.id, motivo: r.mensaje || "publicación en curso" }); continue; }
        if (!r.ok) { corte = { id: d.id, status: r.status || null, detalle: r.detalle || r.mensaje || (r.faltan || []).join(", ") }; break; }
        hechas.push({ id: d.id, taskId: r.taskId || null });
      }
      // Respiro entre publicaciones: los dos portales limitan las peticiones.
      await new Promise((r) => setTimeout(r, 1200));
    } catch (e) {
      corte = { id: d.id, error: String(e.message || e) };
      break;
    }
  }

  return {
    portal, publicadas: hechas.length, hechas, saltadas: saltadas.length, listaSaltadas: saltadas,
    corte,
    nota: corte
      ? "Se frenó al primer error para no seguir publicando con algo mal. Revisá 'corte'."
      : (hechas.length >= limite ? "Se alcanzó el límite. Volvé a correrlo para seguir." : "Terminó."),
  };
});

/* Trae TODAS las consultas de Casas y Más y las cuenta por propiedad.

   Es lo único parecido a una métrica que ofrece el portal: no publican visitas
   ni clics, solo las consultas recibidas. Las que llegan por callback ya entran
   en leadsPortales, pero eso solo cubre desde que configuramos la URL; esto trae
   el histórico completo.

   Guarda el conteo en cada propiedad (cymConsultas) para que la herramienta de
   interés lo lea sin volver a llamar a la API. */
exports.actualizarConsultasCYM = onCall({ timeoutSeconds: 300 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  // Sin id_propiedad devuelve todas.
  const r = await cymFetch("/consultas", null, "GET");
  if (!r.ok) {
    return { ok: false, codigo: r.codigo, mensaje: r.mensaje, detalle: r.data };
  }
  const c = r.data.consultas;
  const lista = Array.isArray(c) ? c : (c ? [c] : []);
  const porProp = {};
  for (const x of lista) {
    const k = String(x.id_propiedad || "");
    if (!k) continue;
    porProp[k] = porProp[k] || { total: 0, sinResponder: 0, ultima: null };
    porProp[k].total++;
    if (!(x.respuesta && x.respuesta.mensaje)) porProp[k].sinResponder++;
    const f = String(x.fecha || "");
    if (f && (!porProp[k].ultima || f > porProp[k].ultima)) porProp[k].ultima = f;
  }

  // Se vuelcan a las propiedades que tengan ese cymId.
  const snap = await db.collection("properties").get();
  const ahora = new Date().toISOString();
  let actualizadas = 0;
  for (const d of snap.docs) {
    const cymId = String((d.data() || {}).cymId || "");
    if (!cymId) continue;
    const v = porProp[cymId] || { total: 0, sinResponder: 0, ultima: null };
    await d.ref.update({
      cymConsultas: v.total,
      cymSinResponder: v.sinResponder,
      cymUltimaConsulta: v.ultima,
      cymConsultasAt: ahora,
    });
    actualizadas++;
  }
  return { ok: true, consultasTotales: lista.length, propiedades: actualizadas,
           conConsultas: Object.keys(porProp).length };
});

/* Estado de una propiedad en InfoCasas y Casas y Más, para el modal de Portales.

   Hasta ahora el modal solo mostraba dos líneas ("lista para publicar") mientras
   que la sección de Mercado Libre traía visitas, preguntas y calidad del aviso.
   La diferencia no era de diseño sino de datos: ML expone métricas por API y
   los otros dos no tanto.

   Lo que sí se puede traer:
     · Casas y Más — GET /consultas filtrado por propiedad: cuántas consultas
       recibió y cuáles fueron las últimas. Es lo más parecido a una métrica.
       Y GET /propiedades para confirmar que el aviso sigue vivo en el portal.
     · InfoCasas — no publica estadísticas (se lo preguntamos a Frank y no hubo
       respuesta, y no hay endpoint en la documentación). Lo que sí sirve es el
       estado de la última tarea: si la publicación terminó bien, o si falló, con
       el motivo. Eso hoy queda guardado en icTaskId y no se muestra en ningún
       lado.

   Se cachea 30 minutos en la propiedad. Sin caché, cada apertura del modal
   dispararía tres llamadas a APIs externas. */
/* Cuenta fechas por día de los últimos N días, en hora de Uruguay (UTC-3, sin
   horario de verano desde 2015). Devuelve [{ date: "AAAA-MM-DD", total }], el
   mismo formato que las visitas de Mercado Libre, así el modal dibuja los tres
   gráficos con el mismo código.
   Acepta ISO con hora (leadsPortales: "2026-09-25T18:04:00.000Z", en UTC) y la
   fecha de Casas y Más ("2026-09-12 14:33:00", ya en hora local). */
function serieDiaria(fechas, dias = 30) {
  const dia = (ms) => new Date(ms - 3 * 3600 * 1000).toISOString().slice(0, 10);
  const hoy = Date.now();
  const serie = [], pos = {};
  for (let i = dias - 1; i >= 0; i--) {
    const k = dia(hoy - i * 24 * 3600 * 1000);
    pos[k] = serie.length;
    serie.push({ date: k, total: 0 });
  }
  for (const f of fechas || []) {
    const t = String(f || "");
    let k = null;
    if (/^\d{4}-\d{2}-\d{2}T/.test(t)) { const ms = Date.parse(t); if (!isNaN(ms)) k = dia(ms); }
    else if (/^\d{4}-\d{2}-\d{2}/.test(t)) k = t.slice(0, 10);
    if (k && pos[k] != null) serie[pos[k]].total++;
  }
  return serie;
}

exports.estadoPortales = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const propertyId = String((request.data && request.data.propertyId) || "");
  if (!propertyId) throw new HttpsError("invalid-argument", "Falta la propiedad.");

  const pSnap = await db.doc(`properties/${propertyId}`).get();
  if (!pSnap.exists) throw new HttpsError("not-found", "La propiedad no existe.");
  const p = pSnap.data();
  await exigirAgente(request, p);

  const forzar = !!(request.data && request.data.forzar);
  const cacheAt = p.portalesAt ? Date.parse(p.portalesAt) : 0;
  /* La copia de lo que respondieron los portales va en portalesCache/{id}, que
     solo lee el servidor. Antes iba dentro de la propiedad, que se puede leer sin
     iniciar sesión (la web la necesita así), y llevaba los nombres de quienes
     consultaron en Casas y Más. portalesAt sigue en la propiedad: borrarlo, como
     hacen los envíos a los portales, invalida la copia.
     v:3 trae el estado real del aviso en InfoCasas; v:4, su nivel de destacado;
     v:5, el destacado leído de sus productos (Black, Gold). */
  const cacheRef = db.collection("portalesCache").doc(propertyId);
  if (!forzar && cacheAt && Date.now() - cacheAt < 30 * 60 * 1000) {
    try {
      const c = await cacheRef.get();
      const datos = c.exists ? (c.data() || {}).datos : null;
      if (datos && datos.v === 5) return { ...datos, cacheado: true, consultadoAt: p.portalesAt };
    } catch (e) { logger.warn(`estadoPortales ${propertyId}: no se pudo leer la copia`, e.message); }
  }

  const out = { infocasas: null, casasymas: null };

  /* ---------- InfoCasas ---------- */
  if (p.icListingId && p.icEstado !== "eliminado") {
    const ic = {
      publicado: true,
      listingId: String(p.icListingId),
      publicadoAt: p.icPublicadoAt || null,
      actualizadoAt: p.icActualizadoAt || null,
      estado: p.icEstado || null,
      tarea: null,
    };
    // Estado de la última tarea: es lo único que InfoCasas informa.
    if (p.icTaskId) {
      try {
        const r = await icFetch(`/task/${encodeURIComponent(p.icTaskId)}`, { conCookie: true });
        if (r.ok) {
          /* El resultado del AVISO manda sobre el de la tarea: una tarea
             "COMPLETED" puede traer el aviso rechazado adentro. El modal sigue
             leyendo "estado"; acá se lo traduce para que diga la verdad. */
          const l = icLeerTarea(r.data, p.icListingId);
          const ESTADO = { rechazada: "ERROR", aplicada: "COMPLETED", repetida: "FORWARDED" };
          ic.tarea = {
            estado: ESTADO[l.resultado] || l.general,
            resultado: l.resultado,
            evento: l.evento,
            // Los mensajes de error vienen acá cuando algo falla.
            mensajes: l.mensajes,
            motivo: icResumenMensajes(l.mensajes) || null,
            frPropertyId: l.frPropertyId,
          };
        }
      } catch (e) { logger.warn(`estadoPortales ${propertyId}: tarea IC`, e.message); }
    }
    /* El estado REAL del aviso en el portal. La tarea de arriba solo dice cómo
       terminó el último envío: si alguien desactivaba el aviso desde el panel de
       InfoCasas, el modal seguía diciendo "Activa". */
    try { ic.portal = await icEstadoEnPortal(p, propertyId); }
    catch (e) { logger.warn(`estadoPortales ${propertyId}: aviso IC`, e.message); }
    /* Consultas: InfoCasas no publica estadísticas, pero cada consulta llega a
       leadInfocasas y queda en leadsPortales con su propiedad. Se filtra por
       propiedad (un solo campo, sin índice compuesto) y la fuente en memoria. */
    try {
      const q = await db.collection("leadsPortales").where("propertyId", "==", propertyId).get();
      const fechas = q.docs.map((d) => d.data() || {}).filter((x) => x.fuente === "infocasas").map((x) => x.recibido);
      ic.serie = serieDiaria(fechas, 30);
      ic.consultas30 = ic.serie.reduce((n, x) => n + x.total, 0);
      ic.consultasTotal = fechas.length;
    } catch (e) { logger.warn(`estadoPortales ${propertyId}: consultas IC`, e.message); }
    out.infocasas = ic;
  } else if (p.icEstado === "eliminado") {
    out.infocasas = { publicado: false, eliminado: true };
  }

  /* ---------- Casas y Más ---------- */
  if (p.cymId && p.cymEstado !== "eliminado") {
    const cym = {
      publicado: true,
      id: String(p.cymId),
      url: `https://casasymas.com.uy/propiedad/${p.cymId}`,
      publicadoAt: p.cymPublicadoAt || null,
      actualizadoAt: p.cymActualizadoAt || null,
      consultas: null, ultimas: null, activaEnPortal: null,
    };
    try {
      const r = await cymFetch("/consultas", { id_propiedad: String(p.cymId) }, "GET");
      if (r.ok) {
        /* La respuesta trae "consultas" como objeto cuando hay una sola y como
           array cuando hay varias. Se normaliza a array siempre. */
        const c = r.data.consultas;
        const lista = Array.isArray(c) ? c : (c ? [c] : []);
        cym.consultas = lista.length;
        cym.serie = serieDiaria(lista.map((x) => x.fecha), 30);
        cym.consultas30 = cym.serie.reduce((n, x) => n + x.total, 0);
        cym.ultimas = lista
          .slice()
          .sort((a, b) => String(b.fecha || "").localeCompare(String(a.fecha || "")))
          .slice(0, 5)
          .map((x) => ({
            nombre: x.nombre || "", fecha: x.fecha || "",
            operacion: x.operacion || "",
            respondida: !!(x.respuesta && x.respuesta.mensaje),
          }));
      }
    } catch (e) { logger.warn(`estadoPortales ${propertyId}: consultas CYM`, e.message); }

    try {
      /* GET /propiedades IGNORA el filtro por id: devuelve siempre la cartera
         entera. Antes se tomaba [0] de esa lista, o sea que el indicador mostraba
         el estado de la PRIMERA propiedad, no de la que se estaba mirando.

         Y el id a comparar es "id_propiedad" (el que devolvió el alta), no "id":
         ese último es un código interno de ellos y no coincide con el nuestro. */
      const r = await cymFetch("/propiedades", null, "GET");
      if (r.ok) {
        const lista = Array.isArray(r.data.propiedades) ? r.data.propiedades : [];
        const item = lista.find((x) => String(x.id_propiedad) === String(p.cymId));
        /* La respuesta NO trae ningún campo "activa": verificado contra la
           respuesta real (los campos son id_propiedad, id_orig, precios, zona,
           tipo, descripcion, titulo, destacada, editable, cantidad_fotos).
           Buscarlo daba undefined y el modal decía "Inactiva" para avisos que
           estaban perfectos.

           Estar EN LA LISTA es la señal de que el aviso existe y está publicado;
           si se dio de baja, desaparece. */
        if (item) {
          cym.activaEnPortal = true;
          cym.fotosEnPortal = Number(item.cantidad_fotos) || 0;
          cym.destacada = String(item.destacada) === "1";
        } else {
          // No está en la cartera del portal: se cayó o lo borraron allá.
          cym.activaEnPortal = false;
          cym.noEncontrada = true;
        }
      }
    } catch (e) { logger.warn(`estadoPortales ${propertyId}: propiedades CYM`, e.message); }

    out.casasymas = cym;
  } else if (p.cymEstado === "eliminado") {
    out.casasymas = { publicado: false, eliminado: true };
  }

  out.v = 5;
  /* Con una tarea de InfoCasas todavía en proceso no se guarda en caché: si el
     aviso de que terminó no llegara, el modal diría "Actualizando" media hora. */
  const tareaEnCurso = !!(out.infocasas && out.infocasas.tarea &&
    /READY|PENDING|PROCESS|PROGRESS|QUEUED|RUNNING/.test(out.infocasas.tarea.estado || ""));
  // En la propiedad queda solo lo que muestra la tarjeta: si cada aviso se ve.
  const resumen = resumenPortales(p, out);
  if (!tareaEnCurso) {
    try {
      const ahoraIso = new Date().toISOString();
      await cacheRef.set({ datos: out, at: ahoraIso });
      await pSnap.ref.update({ ...resumen, portalesAt: ahoraIso, portalesCache: admin.firestore.FieldValue.delete() });
    } catch (e) { logger.warn("estadoPortales: no se pudo cachear", e.message); }
  } else if (Object.keys(resumen).length) {
    try { await pSnap.ref.update(resumen); } catch (e) { /* el repaso diario la pone al día */ }
  }
  /* Boosts: un Destacado Black o Gold aprobado queda "activo en InfoCasas" en
     cuanto el aviso lo muestra (y "terminado" cuando deja de mostrarlo). */
  const dq = out.infocasas && out.infocasas.portal && out.infocasas.portal.destaque;
  const nivelesHoy = dq && dq.fuente === "productos" ? (dq.niveles || [dq.nivel]) : null;
  if (nivelesHoy && (nivelesHoy.some((n) => ICD.NIVELES_BOOST.includes(n)) || ICD.NIVELES_BOOST.includes(p.icDestacado))) {
    try { await ICD.sincronizarBoosts({ db, crearNotificacion, logger }, propertyId, nivelesHoy, p); }
    catch (e) { logger.warn(`estadoPortales ${propertyId}: boosts`, e.message); }
  }

  return { ...out, cacheado: false, consultadoAt: new Date().toISOString() };
});

/* ============================================================================
   SINCRONIZACIÓN AUTOMÁTICA CON LOS PORTALES
   ----------------------------------------------------------------------------
   Hasta ahora, cuando un agente cambiaba el precio o las fotos, Mercado Libre se
   enteraba solo (sincronizarEdicionML) pero InfoCasas y Casas y Más no: los
   avisos se iban desactualizando en silencio y había que republicar a mano.

   Se dispara con el mismo criterio que ML: solo cuando cambia el CONTENIDO
   (CONTENT_FIELDS) o el ESTADO. Si solo cambiaron metadatos internos -icTaskId,
   mlVisitas30, cymId- no hace nada, porque si no cada escritura del propio
   sincronizador dispararía otra y se realimentaría.

   Es un trigger separado del de ML a propósito: si un portal falla, no arrastra
   a los otros dos.
   ========================================================================== */

/* Estados que sacan el aviso de los portales. Los mismos que ML_ESTADOS_SIN_ESPEJO
   se ignoran, porque ahí la decisión de publicar todavía no está tomada. */
const PORTAL_ESTADOS_FUERA = ["sold", "rented", "archived"];
/* Reservada: el aviso se PAUSA en los tres portales, como ya pasaba en Mercado
   Libre (ML_STATUS_MAP). Antes, en InfoCasas y Casas y Más seguía publicada y
   recibiendo consultas de una propiedad que ya no estaba en el mercado.
   InfoCasas: se desactiva sin borrarlo (DISABLED conserva su historia y lo que se
   le haya comprado). Casas y Más: queda inactiva (activa:"0" en cymPayload).
   Si la reserva se cae y vuelve a Disponible, se reactivan solos. Las marcas
   icPausadaPorReserva / cymPausadaPorReserva distinguen esta pausa de un aviso que
   la Dirección desactivó a mano: ese no se reactiva solo.
   Lo que la sincronización no pudo hacer (un portal que no respondió, o las que ya
   estaban reservadas antes de esta regla) lo corrige el repaso de la madrugada
   (repasarEstadoPortales). */
const PORTAL_ESTADOS_PAUSA = ["reserved"];

/* Publicación automática en Casas y Más.

   No se dispara al CREAR la propiedad: una ficha recién creada no tiene fotos
   todavía y Casas y Más exige un mínimo de 4, así que fallaría siempre. Se
   dispara en cada edición y publica en cuanto la ficha cumple los requisitos.

   InfoCasas tiene su propio disparador (publicarAutoInfocasas), activo desde
   que InfoCasas apagó el feed XML (24/09/2026).

   CUPO: no se cuenta de nuestro lado. El portal responde con el código 7 cuando
   el plan está lleno, y con el 26 si la inmobiliaria está inactiva. Contar
   propiedades acá sería adivinar: el cupo lo administran ellos y puede cambiar
   sin que nos enteremos. Cuando pasa, se avisa a Dirección. */

const publicarAutoCasasYMas = async (event) => {   // corre dentro de alCambiarPropiedad
  const before = event.data.before.data();
  const after = event.data.after.data();
  if (!after) return;

  // Ya publicada, dada de baja o fuera del mercado: no se toca (cymPublicar lo
  // vuelve a verificar dentro del candado, con los datos frescos).
  if (after.cymId || after.cymEstado === "eliminado") return;
  const st = after.status || "available";
  if (!CYM_PUBLICABLE.includes(st)) return;

  /* Se intenta cuando cambió el CONTENIDO o cuando la propiedad PASÓ a estar en el
     mercado (por ejemplo, de Tasada a Disponible: eso también es "publicar").
     Las escrituras del propio publicador (cymEstado, cymUltimoError...) no son
     contenido, así que no se realimenta. */
  const stAntes = (before && before.status) || "available";
  const entroAlMercado = !CYM_PUBLICABLE.includes(stAntes);
  if (!entroAlMercado && !contentChanged(before, after)) return;

  await cymPublicar(event.data.after.ref, event.params.id, { origen: "auto" });
};

/* El alta automática nunca corría para una propiedad que se CREABA completa: el
   formulario sube las fotos antes y guarda todo en una sola escritura, así que no
   había edición que disparara el trigger de arriba. Esas propiedades quedaban
   esperando que la Dirección las publicara a mano. */
const publicarAutoCasasYMasAlCrear = async (event) => {   // corre dentro de alCambiarPropiedad
  const snap = event.data;
  if (!snap) return;
  const p = snap.data() || {};
  if (p.cymId || p.cymEstado === "eliminado") return;   // restaurada desde la papelera
  if (!CYM_PUBLICABLE.includes(p.status || "available")) return;
  await cymPublicar(snap.ref, event.params.id, { origen: "auto" });
};

/* ============================================================================
   PUBLICACIÓN AUTOMÁTICA EN INFOCASAS
   ----------------------------------------------------------------------------
   Activo desde el 24/09/2026, cuando InfoCasas apagó el feed XML. Con el XML
   prendido estos disparadores NO podían convivir: el feed publicaba la misma
   propiedad y quedaba repetida. Si algún día se vuelve al XML, hay que borrarlos.

   Hace para InfoCasas lo mismo que publicarAutoCasasYMas para Casas y Más: una
   propiedad Disponible sin aviso se publica sola cuando se crea completa,
   cuando cambia su contenido o cuando vuelve al mercado (por ejemplo, de
   Alquilada a Disponible: la baja fue automática, así que la vuelta también).
   Una baja hecha a mano no se deshace con una simple edición.

   icPublicar es la única puerta, con candado (transacción) para que dos
   disparos juntos no creen dos avisos. Si quedó una tarea de un intento
   anterior, primero se mira cómo terminó: si publicó, se guarda ese listing_id
   en vez de publicar otra vez.
   ========================================================================== */
const IC_LOCK_MS = 6 * 60 * 1000;
const IC_TAREA_OK = ["COMPLETED", "DONE", "SUCCESS", "FINISHED"];
const IC_TAREA_MAL = ["ERROR", "FAILED", "REJECTED", "CANCELLED"];

function icPublicable(d) {
  return (d.status || "available") === "available" && d.cierreConfirmado !== true;
}

/* Opciones:
     reingreso: la propiedad volvió al mercado, así que una baja automática se deshace.
     manual:    lo pidió alguien desde el modal; vale también después de una baja.
     esperar:   con false manda y vuelve enseguida, y el listing_id lo guarda el
                webhook. Desde el modal no se puede esperar: la llamada del
                navegador corta a los 70 segundos y InfoCasas tarda minutos. */
async function icPublicar(ref, id, { reingreso = false, manual = false, esperar = true } = {}) {
  const FV = admin.firestore.FieldValue;
  const ahora = () => new Date().toISOString();
  let p = null, motivo = "";
  try {
    await db.runTransaction(async (tx) => {
      // La transacción puede reintentarse: se arranca de cero en cada intento.
      p = null; motivo = "";
      const s = await tx.get(ref);
      if (!s.exists) { motivo = "no existe"; return; }
      const d = s.data() || {};
      if (d.icListingId && d.icEstado !== "eliminado") { motivo = "ya publicada"; return; }
      if (d.icEstado === "eliminado" && !reingreso && !manual) { motivo = "dada de baja"; return; }
      if (!icPublicable(d)) { motivo = "no disponible"; return; }
      const lockAt = d.icPublicandoAt ? Date.parse(d.icPublicandoAt) : 0;
      if (d.icPublicando && Date.now() - lockAt < IC_LOCK_MS) { motivo = "en curso"; return; }
      tx.update(ref, { icPublicando: true, icPublicandoAt: ahora() });
      p = d;
    });
  } catch (e) {
    logger.error(`icPublicar ${id}: no se pudo tomar el candado`, e.message);
    return { ok: false, mensaje: "No pudimos publicar la propiedad en InfoCasas. Podés volver a intentarlo." };
  }
  if (!p) {
    const MOTIVOS = {
      "ya publicada": "La propiedad ya está publicada en InfoCasas.",
      "no disponible": "La propiedad no está Disponible: no se publica en portales.",
      "en curso": "Ya se está publicando en InfoCasas.",
      "dada de baja": "El aviso se dio de baja: no se vuelve a publicar solo.",
    };
    return { ok: false, omitido: true, motivo, enCurso: motivo === "en curso", mensaje: MOTIVOS[motivo] || "" };
  }
  const soltar = { icPublicando: FV.delete(), icPublicandoAt: FV.delete() };

  try {
    // ¿Quedó una tarea de un intento anterior? Se mira cómo terminó.
    let sinAvisoTrasTerminar = null;
    if (p.icTaskId && p.icEstado === "pendiente") {
      const r0 = await icFetch(`/task/${encodeURIComponent(p.icTaskId)}`, { conCookie: true });
      /* Se lee el resultado del AVISO (icLeerTarea), no solo el de la tarea: una
         tarea "COMPLETED" puede traer el aviso rechazado, y una FORWARDED ("ya
         recibí esto mismo hoy") no trae listing_id. Antes FORWARDED contaba como
         "en curso" para siempre y el reintento no salía nunca. */
      const l0 = r0.ok ? icLeerTarea(r0.data) : null;
      const termino0 = !!l0 && (l0.resultado === "aplicada" || l0.resultado === "repetida");
      let lid0 = l0 && l0.listingId, fr0 = l0 && l0.frPropertyId;
      if (termino0 && !lid0) {
        const enc = await icBuscarAvisoPorCodigo(p.icIntegratorCode || id, p.icListingIdAnterior);
        if (enc) { lid0 = enc.listingId; fr0 = fr0 || enc.frPropertyId; }
      }
      if (termino0 && lid0) {
        await ref.update({
          ...soltar, icListingId: String(lid0),
          icFrPropertyId: fr0 ? String(fr0) : FV.delete(),
          icIntegratorCode: p.icIntegratorCode || id,
          icEstado: "publicado", icPublicadoAt: ahora(), icUltimoError: FV.delete(),
          // En unos minutos se mira que InfoCasas haya tomado las fotos.
          icFotosRevisarAt: icEnUnRato(IC_FOTOS_ESPERA_MS), icFotosIntentos: FV.delete(),
        });
        await registrarLog(id, "InfoCasas: publicación recuperada", true, `listing ${lid0}`);
        return { ok: true, recuperado: true, listingId: String(lid0) };
      }
      /* Rechazada, pero CON aviso: InfoCasas lo creó y marcó un problema (por
         ejemplo, con las fotos). Ese aviso existe: se vincula y se le manda la
         ficha. Antes se descartaba y el reintento creaba OTRO aviso. */
      if (l0 && l0.resultado === "rechazada" && lid0 && !icMuertos(p).includes(String(lid0))) {
        const a0 = await icLeerAviso(lid0);
        if (a0.existe) {
          const v = await icVincularAviso(ref, id, p, { listingId: lid0, fr: fr0, codigo: l0.externalCode, estado: a0.estado },
            { motivo: icResumenMensajes(l0.mensajes) || l0.general || "ERROR", origen: "publicación con error", soltar });
          return { ok: true, recuperado: true, listingId: v.listingId,
                   mensaje: "InfoCasas ya había creado el aviso: quedó vinculado y se le mandó la ficha de nuevo, con las fotos." };
        }
      }
      // Terminó sin aviso: antes de dar error se mira si InfoCasas tiene uno (abajo).
      if (termino0) sinAvisoTrasTerminar = l0.resultado;
      // Sigue en curso, o no se pudo consultar: publicar otra vez la duplicaría.
      // Solo se sigue si terminó, si terminó con error o si la tarea ya no existe (404).
      else if (!(l0 && l0.resultado === "rechazada") && r0.status !== 404) {
        await ref.update(soltar);
        return { ok: false, enCurso: true,
                 mensaje: "InfoCasas todavía está procesando la publicación anterior. Se completa sola en unos minutos." };
      }
    }

    const uSnap = p.ownerId ? await db.doc(`users/${p.ownerId}`).get() : null;
    const agente = uSnap && uSnap.exists ? uSnap.data() : {};
    /* Publicación a mano (botón, reintento, auditoría): las fotos van con una
       versión nueva. Si un intento de hoy no salió, InfoCasas contesta "ya lo
       recibí" (FORWARDED) a un envío idéntico y no lo procesa. */
    const version = manual ? Math.floor(Number(p.icFotosVersion) || 0) + 1 : 0;
    const armado = await icApiPayload(version ? { ...p, icFotosVersion: version } : p, id, agente);
    if (!armado.ok) {
      await ref.update({ ...soltar, icFaltan: armado.faltan, icRevisadoAt: ahora() });
      return { ok: false, faltan: armado.faltan };
    }

    /* ¿InfoCasas ya tiene un aviso de esta propiedad? Se vincula ese y NO se
       crea otro. Si no se pudo consultar, no se publica: podría duplicarse. */
    const existentes = await icAvisosConCodigo(armado.payload.external_code, { muertos: icMuertos(p) });
    if (existentes === null) {
      const mensaje = "InfoCasas no respondió cuando se iba a revisar si la propiedad ya tenía un aviso, " +
        "así que no se publicó (para no duplicarlo). Probá de nuevo en unos minutos.";
      await ref.update({ ...soltar, ...(p.icListingId ? {} : { icEstado: "error" }), portalesAt: FV.delete(),
                         icUltimoError: { mensaje, at: ahora() } });
      await registrarLog(id, "InfoCasas: publicación", false, "no se pudo revisar si ya había un aviso");
      return { ok: false, mensaje };
    }
    if (existentes.length) {
      const { elegido, otros } = icElegirAviso(existentes, [p.icListingId, p.icListingIdAnterior]);
      const v = await icVincularAviso(ref, id, p, elegido, { otros, origen: "ya existía", soltar });
      return { ok: true, vinculado: true, listingId: v.listingId,
               mensaje: "InfoCasas ya tenía un aviso de esta propiedad: quedó vinculado y se le mandó la ficha actual. No se creó otro." };
    }
    if (sinAvisoTrasTerminar && !manual) {
      // Terminó sin aviso y InfoCasas no tiene ninguno: mandar lo mismo hoy daría
      // FORWARDED otra vez. Queda el motivo y el botón para reintentar (que va
      // con las fotos en versión nueva, así InfoCasas sí lo procesa).
      const mensaje = sinAvisoTrasTerminar === "repetida" ? IC_MSJ_REPETIDA_PUBLICACION : IC_MSJ_SIN_AVISO;
      await ref.update({ ...soltar, icEstado: "error", portalesAt: FV.delete(), icUltimoError: { mensaje, at: ahora() } });
      await registrarLog(id, "InfoCasas: publicación sin confirmar", false, sinAvisoTrasTerminar);
      return { ok: false, mensaje };
    }

    /* Si la propiedad tenía un aviso dado de baja, ese listing_id ya no sirve:
       InfoCasas no reactiva un aviso eliminado, esto crea uno nuevo. Se borra
       (salga bien o mal el envío) para que nada lo tome por vivo: la
       sincronización le mandaría cambios a un aviso muerto, un reintento
       creería que ya está publicada, y si la publicación falla el webhook no
       sabría que es una publicación nueva. Queda anotado en icListingIdAnterior. */
    const olvidarAnterior = p.icListingId
      ? { icListingId: FV.delete(), icFrPropertyId: FV.delete(), icListingIdAnterior: String(p.icListingId) }
      : {};
    const r = await icFetch("/listing", { method: "POST", body: [armado.payload], conCookie: true });
    const taskId = r.ok ? icTaskId(r.data) : null;
    if (!taskId) {
      await ref.update({
        ...soltar, ...olvidarAnterior, icEstado: "error", icFaltan: FV.delete(), portalesAt: FV.delete(),
        icUltimoError: { mensaje: `InfoCasas no aceptó el envío (HTTP ${r.status}).`, at: ahora() },
      });
      await registrarLog(id, "InfoCasas: publicación automática", false,
        `HTTP ${r.status} ${JSON.stringify(r.data || "").slice(0, 300)}`);
      return { ok: false, status: r.status, detalle: r.data,
               mensaje: "InfoCasas no aceptó el envío. Podés volver a intentarlo." };
    }
    // portalesAt se borra para que el modal no muestre el estado viejo guardado en caché.
    // icFirmaEnviada: con eso, al confirmarse, se sabe si la ficha cambió mientras tanto.
    await ref.update({
      ...olvidarAnterior, icTaskId: String(taskId), icEnviadoAt: ahora(), icEstado: "pendiente",
      icFirmaEnviada: icFirma(armado.payload),
      icFaltan: FV.delete(), icUltimoError: FV.delete(), portalesAt: FV.delete(),
      icBorradoPorPortal: FV.delete(),
      ...(version ? { icFotosVersion: version } : {}),
    });
    if (!esperar) {
      await ref.update(soltar);
      await registrarLog(id, "InfoCasas: publicación enviada", true, `tarea ${taskId}`);
      return { ok: true, enviada: true, taskId: String(taskId),
               mensaje: "Se envió a InfoCasas. El aviso aparece en unos minutos." };
    }

    const fin = await icEsperarTarea(taskId);
    // El resultado del AVISO, no solo el de la tarea (ver icLeerTarea).
    const lf = fin.detalle && typeof fin.detalle === "object" ? icLeerTarea(fin.detalle) : null;
    const terminoF = !!lf && fin.estado !== "TIMEOUT" && (lf.resultado === "aplicada" || lf.resultado === "repetida");
    let listingId = (lf && lf.listingId) || icListingIdDeTarea(fin.detalle);
    let frF = (lf && lf.frPropertyId) || icFrPropertyIdDeTarea(fin.detalle);
    if (terminoF && !listingId) {
      const enc = await icBuscarAvisoPorCodigo(armado.payload.external_code, p.icListingIdAnterior);
      if (enc) { listingId = enc.listingId; frF = frF || enc.frPropertyId; }
    }
    if (terminoF && listingId) {
      await ref.update({
        ...soltar, icListingId: String(listingId),
        icFrPropertyId: frF ? String(frF) : FV.delete(),
        icIntegratorCode: armado.payload.external_code,
        icEstado: "publicado", icPublicadoAt: ahora(), icUltimoError: FV.delete(),
        // En unos minutos se mira que InfoCasas haya tomado las fotos.
        icFotosRevisarAt: icEnUnRato(IC_FOTOS_ESPERA_MS), icFotosIntentos: FV.delete(),
      });
      await registrarLog(id, "InfoCasas: publicación automática", true, `listing ${listingId}`);
      return { ok: true, listingId: String(listingId) };
    }
    /* Rechazada pero CON aviso: InfoCasas lo creó y marcó un problema (por
       ejemplo, con las fotos). Existe, así que se vincula y se le manda la ficha
       de nuevo. Darla por fallida hacía que el próximo intento creara otro. */
    if (lf && lf.resultado === "rechazada" && listingId) {
      const aF = await icLeerAviso(listingId);
      if (aF.existe) {
        const pAhora = (await ref.get()).data() || p;
        const v = await icVincularAviso(ref, id, pAhora,
          { listingId, fr: frF, codigo: armado.payload.external_code, estado: aF.estado },
          { motivo: icResumenMensajes(lf.mensajes) || fin.estado || "ERROR", origen: "publicación con error", soltar });
        return { ok: true, listingId: v.listingId, conProblema: true,
                 mensaje: "InfoCasas creó el aviso pero marcó un problema: se le mandó la ficha de nuevo, con las fotos." };
      }
    }
    // TIMEOUT: queda "pendiente" con su task_id. Lo resuelve el webhook, o el
    // repaso de cada 10 minutos, o el próximo intento mira la tarea antes de publicar.
    const cierre = { ...soltar };
    if (fin.estado !== "TIMEOUT") {
      cierre.icEstado = "error";
      const motivo = lf ? icResumenMensajes(lf.mensajes) : "";
      cierre.icUltimoError = {
        mensaje: terminoF ? (lf.resultado === "repetida" ? IC_MSJ_REPETIDA_PUBLICACION : IC_MSJ_SIN_AVISO)
          : motivo ? `InfoCasas rechazó la publicación: ${motivo}`
          : JSON.stringify((fin.detalle && (fin.detalle.task || fin.detalle)) || fin.estado || "").slice(0, 500),
        at: ahora(),
      };
    }
    await ref.update(cierre);
    await registrarLog(id, "InfoCasas: publicación automática", false, String(fin.estado || ""));
    return fin.estado === "TIMEOUT"
      ? { ok: false, estado: "TIMEOUT", enCurso: true,
          mensaje: "InfoCasas todavía está procesando la publicación. Se completa sola en unos minutos." }
      : { ok: false, estado: fin.estado, detalle: fin.detalle, mensaje: "InfoCasas rechazó la publicación." };
  } catch (e) {
    logger.error(`icPublicar ${id}`, e);
    try { await ref.update(soltar); } catch (e2) { /* el candado vence solo */ }
    await registrarLog(id, "InfoCasas: publicación automática", false, String((e && e.message) || e));
    return { ok: false, mensaje: "No pudimos publicar la propiedad en InfoCasas. Podés volver a intentarlo." };
  }
}

const publicarAutoInfocasas = async (event) => {   // corre dentro de alCambiarPropiedad
  const before = event.data.before.data();
  const after = event.data.after.data();
  if (!after) return;
  if (after.icListingId && after.icEstado !== "eliminado") return;
  if (!icPublicable(after)) return;
  // Se intenta cuando cambió el CONTENIDO o cuando la propiedad volvió al
  // mercado. Las escrituras del propio publicador (icEstado, icTaskId...) no son
  // contenido, así que no se realimenta.
  const reingreso = !before || !icPublicable(before);
  if (!reingreso && !contentChanged(before, after)) return;
  await icPublicar(event.data.after.ref, event.params.id, { reingreso });
};

const publicarAutoInfocasasAlCrear = async (event) => {   // corre dentro de alCambiarPropiedad
  const snap = event.data;
  if (!snap) return;
  const p = snap.data() || {};
  if (p.icListingId || p.icEstado === "eliminado") return;   // restaurada desde la papelera
  if (!icPublicable(p)) return;
  await icPublicar(snap.ref, event.params.id);
};

/* Aviso al CEO cuando llega una postulación desde "Trabajá con nosotros".

   Va solo al CEO, no a Dirección: contratar es decisión suya y las postulaciones
   traen datos personales de gente que no es cliente ni agente. Es el mismo
   criterio que la regla de Firestore, que solo le deja leerlas a él. */
exports.avisarPostulacion = onDocumentCreated("postulaciones/{id}", async (event) => {
  const snap = event.data;
  if (!snap) return;
  const p = snap.data() || {};
  const id = event.params.id;
  try {
    const adm = await getAdminUser();
    if (!adm) { logger.warn("avisarPostulacion: no encontré al admin"); return; }
    const detalle = [p.telefono, p.email, p.experiencia].filter(Boolean).join(" · ");
    await crearNotificacion(
      adm,
      {
        type: "postulacion",
        userName: "💼 Nueva postulación",
        text: `${p.nombre || "Alguien"} quiere trabajar en la inmobiliaria.` +
              (detalle ? `\n${detalle}` : "") +
              (p.cvNombre ? `\nAdjuntó CV: ${p.cvNombre}` : "") +
              (p.mensaje ? `\n"${String(p.mensaje).slice(0, 180)}"` : ""),
      },
      {
        title: "Nueva postulación",
        body: `${p.nombre || "Alguien"}${p.experiencia ? " · " + p.experiencia : ""}`,
      },
      `postulacion_${id}`
    );
  } catch (e) {
    logger.error(`avisarPostulacion ${id}`, e);
  }
});

/* Al borrar una postulación, se borra también el CV de Storage.

   Va como disparador y no en el botón del panel a propósito: así el archivo se
   elimina venga de donde venga la baja (el panel, la consola de Firebase, un
   script). Si dependiera del botón, cualquier borrado por otra vía dejaría el
   archivo huérfano ocupando espacio para siempre, sin nada que lo referencie.

   Es dato personal de alguien que no es cliente ni agente: si se descarta la
   postulación, no hay motivo para conservar su CV. */
exports.borrarCvPostulacion = onDocumentDeleted("postulaciones/{id}", async (event) => {
  const p = (event.data && event.data.data()) || {};
  const ruta = String(p.cvRuta || "");
  if (!ruta) return;
  // Guarda por las dudas: nunca borrar fuera de la carpeta de postulaciones.
  if (!ruta.startsWith("postulaciones/")) {
    logger.warn(`borrarCvPostulacion: ruta fuera de lugar, no se toca: ${ruta}`);
    return;
  }
  try {
    await admin.storage().bucket().file(ruta).delete();
    logger.info(`borrarCvPostulacion: borrado ${ruta}`);
  } catch (e) {
    // Que el archivo ya no exista no es un error: puede haberse borrado a mano.
    if (e && e.code === 404) return;
    logger.warn(`borrarCvPostulacion: no se pudo borrar ${ruta}`, e.message);
  }
});

/* Aviso a la Dirección cuando se registra un cierre (Mapa de cierres).
   El cierre queda "Pendiente" hasta que el CEO lo confirma, y hasta ahora no le
   avisaba a nadie: había que entrar al mapa a mirar si había algo nuevo.
   - Se avisa UNA vez por operación (cierre.registradoEl): corregir el mismo
     cierre no vuelve a avisar, y volver a mandar el mismo hecho tampoco (el id
     del aviso es fijo por persona y operación).
   - A quien lo cargó (cierre.registradoPor, por ejemplo el CEO cargándolo por
     un agente) no se le avisa de lo que acaba de hacer.
   - Cuando el cierre se confirma, o se borra, los avisos de ese cierre quedan
     leídos: la campanita no sigue pidiendo algo que ya se hizo.
   Lo escribe la propiedad, no la página: avisa venga de donde venga el cierre. */
function montoCierre(precio, moneda, tipo) {
  const n = Math.round(Number(precio) || 0);
  if (!n) return "";
  // Siempre con punto de miles (US$ 1.500), igual que el CRM.
  return `${moneda === "UYU" ? "$U" : "US$"} ${String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ".")}${tipo === "alquiler" ? " al mes" : ""}`;
}
const avisarCierre = async (event) => {   // corre dentro de alCambiarPropiedad
  const before = event.data.before.data() || {};
  const after = event.data.after.data();
  if (!after) return;
  const id = event.params.id;
  const cA = before.cierre && typeof before.cierre === "object" ? before.cierre : null;
  const cD = after.cierre && typeof after.cierre === "object" ? after.cierre : null;

  // 1) Se confirmó o se borró: sus avisos pendientes quedan leídos.
  const confirmado = before.cierreConfirmado !== true && after.cierreConfirmado === true;
  const borrado = !!cA && !cD;
  if (confirmado || borrado) {
    try {
      const q = await db.collection("notifications").where("propertyId", "==", id)
        .where("type", "==", "cierre_pendiente").get();
      for (const d of q.docs) {
        const n = d.data() || {};
        if (n.read === true && n.resuelta) continue;
        await d.ref.update({ read: true, resuelta: confirmado ? "confirmado" : "borrado", resueltaAt: new Date().toISOString() });
      }
    } catch (e) { logger.warn(`avisarCierre ${id}: no se pudieron cerrar los avisos`, e.message); }
    return;
  }

  // 2) Operación nueva, pendiente de confirmar.
  if (!cD || after.cierreConfirmado === true) return;
  // Agente asociado: la firma la confirma él mismo; la Dirección no interviene.
  if (esPropiedadDeAsociado(after)) return;
  const nuevo = !cA || String(cA.registradoEl || "") !== String(cD.registradoEl || "");
  if (!nuevo) return;
  const tipo = cD.tipo === "alquiler" ? "alquiler" : "venta";
  const agente = String(cD.agenteNombre || after.ownerName || "Un agente");
  const titulo = String(after.title || "una propiedad");
  const precio = Number(cD.precio) || 0;
  const monto = montoCierre(precio, cD.moneda, tipo);
  // Reserva (la propiedad queda Reservada hasta la firma) o cierre de antes (ya
  // figura vendida o alquilada y solo falta confirmar los números).
  const esReserva = (after.status || "") === "reserved";
  const texto = esReserva
    ? `${agente} registró la reserva ${tipo === "venta" ? "de la venta" : "del alquiler"} de "${titulo}"` +
      `${monto ? ` por ${monto}` : ""}. Cuando se firme, confirmá la firma en el Mapa de cierres.`
    : `${agente} cerró ${tipo === "venta" ? "la venta" : "el alquiler"} de "${titulo}"` +
      `${monto ? ` por ${monto}` : ""}. Falta ${tipo === "venta" ? "confirmarla" : "confirmarlo"} en el Mapa de cierres.`;
  const clave = crypto.createHash("sha1").update(String(cD.registradoEl || "")).digest("hex").slice(0, 12);
  const quienCargo = String(cD.registradoPor || "");
  let avisados = 0;
  for (const u of await getDireccion()) {
    if (quienCargo && u.uid === quienCargo) continue;
    try {
      await crearNotificacion(u, {
        type: "cierre_pendiente", propertyId: id, propertyTitle: String(after.title || ""),
        userName: esReserva ? "Reserva: falta la firma" : "Cierre para confirmar", text: texto,
        // El push lleva directo a la confirmación en el mapa (el service worker respeta esta dirección).
        url: `mapa-cierres.html?confirmar=${encodeURIComponent(id)}`,
        cierreTipo: tipo, cierrePrecio: precio || null, cierreMoneda: cD.moneda || null, cierreAgente: agente,
        esReserva,
      }, {
        title: esReserva ? "Nueva reserva: confirmá la firma cuando se haga" : "Nuevo cierre para confirmar",
        body: `${agente}: ${tipo} de ${titulo}${monto ? ` por ${monto}` : ""}`,
      }, `cierre_${id}_${clave}_${u.uid}`);
      avisados++;
    } catch (e) { logger.warn(`avisarCierre ${id}: falló para ${u.uid}`, e.message); }
  }
  await registrarLog(id, "Cierre registrado: aviso a la Dirección", true,
    `${tipo} · ${agente} · ${avisados ? `${avisados} avisado(s)` : "nadie más que avisar"}`);
};

/* Aviso a Dirección cuando una propiedad pasa a reservada. */
const avisarReserva = async (event) => {   // corre dentro de alCambiarPropiedad
  const before = event.data.before.data();
  const after = event.data.after.data();
  if (!after) return;
  const antes = (before && before.status) || "available";
  if (antes === "reserved" || after.status !== "reserved") return;
  // Si la reserva se registró en el Mapa de cierres (con precio y ganancia), el aviso
  // lo manda avisarCierre, con el botón para confirmar la firma: acá no se repite.
  if (after.cierre && typeof after.cierre === "object" && after.cierreConfirmado !== true) return;
  // Agente asociado: sus reservas son cosa suya, no se le avisa a la Dirección.
  if (esPropiedadDeAsociado(after)) return;

  const id = event.params.id;
  const uSnap = after.ownerId ? await db.doc(`users/${after.ownerId}`).get() : null;
  const agente = uSnap && uSnap.exists ? uSnap.data() : {};
  const quien = agente.name || after.ownerName || "un agente";
  try {
    for (const u of await getDireccion()) {
      await crearNotificacion(u, {
        type: "propiedad_reservada", propertyId: id, propertyTitle: after.title || "",
        userName: "🔒 Propiedad reservada",
        text: `${quien} marcó como reservada "${after.title || "una propiedad"}".`,
      }, {
        title: "Propiedad reservada",
        body: `${quien} · ${after.title || ""}`,
      }, `reserva_${id}_${u.uid}`);
    }
    await registrarLog(id, "Reservada", true, quien);
  } catch (e) { logger.error(`avisarReserva ${id}`, e); }
};

/* ============================================================================
   CIERRES: RESERVA -> FIRMA -> HISTORIAL
   ----------------------------------------------------------------------------
   Cuando el cliente deja la seña, el agente registra la operación en el Mapa de
   cierres: la propiedad queda RESERVADA (Mercado Libre pausa el aviso, no lo
   finaliza) y el cierre queda pendiente. Cuando se firma, la Dirección lo
   confirma en el mapa (cierreConfirmado: true) y recién ahí:
     - las gestiones de esa propiedad pasan a Cerrado (la que la reservó y la del
       propietario) y el agente ya no las puede cambiar;
     - la propiedad pasa a Vendida o Alquilada (la mueve el trigger de la gestión;
       si el cierre se cargó directo en el mapa, sin gestión, se mueve acá);
     - la ganancia entra en Mis Finanzas, Recompensas, Rentabilidad y Desempeño
       (todos leen solo cierres confirmados).
   Si la reserva se cae, el cierre pendiente se borra del mapa: acá se guarda en
   reservasCaidas (historial: no suma en ningún lado), las gestiones que estaban
   en Reservado vuelven atrás y se avisa a la Dirección.
   Un cierre confirmado no se pierde cuando la propiedad vuelve al mercado: al
   terminar un alquiler, o al registrar otra operación encima, pasa a
   cierresAnteriores (tieneCierresAnteriores: true) y las finanzas lo siguen
   sumando. Esos campos los escribe solo el servidor: las reglas de Firestore no
   se los dejan tocar al navegador.
   ========================================================================== */
function cierreObjeto(c) { return c && typeof c === "object" ? c : null; }
function mismaOperacion(a, b) { return !!a && !!b && String(a.registradoEl || "") === String(b.registradoEl || ""); }
// Copia del cierre para el historial: lo mismo que había, más cuándo y por qué se archivó.
function archivoCierre(c, motivo, ahora) {
  return Object.assign({}, c, { confirmado: true, archivadoEl: ahora, archivadoPor: motivo });
}

// Gestiones de una propiedad que todavía no terminaron, con su rol.
async function gestionesActivasDe(pid) {
  const q = await db.collection("gestiones").where("propertyId", "==", pid).get();
  const out = [];
  for (const d of q.docs) {
    const g = d.data() || {};
    const est = g.estadoGestion || "nuevo";
    if (["cerrado", "externo", "perdido", "prop_eliminada"].includes(est)) continue;
    let cliente = null;
    try { if (g.clientId) { const cd = await db.doc(`clients/${g.clientId}`).get(); if (cd.exists) cliente = cd.data(); } } catch (e) { /* sin datos del cliente */ }
    out.push({ id: d.id, ref: d.ref, g, est, rol: rolGestionInferido(g, cliente) });
  }
  return out;
}

async function confirmarFirmaDe(id, ref, p, c, ahora) {
  const autor = c.confirmadoPor ? `${c.confirmadoPor} (Dirección)` : "Dirección";
  const activas = await gestionesActivasDe(id);
  // Se cierran la que la reservó y la del propietario: la operación la hizo la
  // agencia, lo confirmó la Dirección. Los demás interesados siguen como estaban.
  const aCerrar = activas.filter((x) => x.est === "reservado" || x.rol === "propietario");
  for (const x of aCerrar) {
    await x.ref.update({
      estadoGestion: "cerrado",
      updatedAt: ahora,
      historial: admin.firestore.FieldValue.arrayUnion({
        tipo: "avance", valor: "Cerrado", autor, fecha: ahora, nota: "Firma confirmada en el Mapa de cierres",
      }),
    });
  }
  // La propiedad la mueve el trigger de la gestión que se acaba de cerrar (Vendida
  // o Alquilada, con el contrato pendiente si es alquiler). Sin gestiones (cierre
  // cargado directo en el mapa), se mueve acá con la misma regla.
  const st = p.status || "available";
  if (!aCerrar.length && ["available", "reserved", "tasacion", "tasado"].includes(st)) {
    const esAlquiler = c.tipo === "alquiler";
    const upd = { status: esAlquiler ? "rented" : "sold", reservadaPorGestion: admin.firestore.FieldValue.delete(), updatedAt: ahora };
    if (esAlquiler && !(Array.isArray(p.contratos) && p.contratos.some((k) => k && k.vigente))) upd.contratoPendiente = true;
    await ref.update(upd);
  }
  await registrarLog(id, "Firma confirmada", true,
    `${c.tipo === "alquiler" ? "alquiler" : "venta"} · ${aCerrar.length} gestión(es) a Cerrado${aCerrar.length ? "" : ` · propiedad ${st} -> ${c.tipo === "alquiler" ? "rented" : "sold"}`}`);

  // Aviso al agente del cierre: desde ahora suma en sus ganancias y puntos.
  const agenteUid = String(c.agenteUid || p.ownerId || "");
  if (!agenteUid) return;
  const adm = await getAdminUser();
  if (adm && adm.uid === agenteUid) return;   // lo confirmó el mismo que lo cerró
  const tipo = c.tipo === "alquiler" ? "alquiler" : "venta";
  const titulo = String(p.title || "una propiedad");
  const monto = montoCierre(c.precio, c.moneda, tipo);
  const clave = crypto.createHash("sha1").update(String(c.registradoEl || "")).digest("hex").slice(0, 12);
  try {
    await crearNotificacion({ uid: agenteUid }, {
      type: "cierre_confirmado", propertyId: id, propertyTitle: String(p.title || ""),
      userName: "Firma confirmada",
      text: `La Dirección confirmó la firma ${tipo === "venta" ? "de la venta" : "del alquiler"} de "${titulo}"${monto ? ` por ${monto}` : ""}. Ya suma en Mis Finanzas y en Recompensas.`,
      url: `mapa-cierres.html?id=${encodeURIComponent(id)}`,
    }, {
      title: "Firma confirmada ✓",
      body: `${tipo === "venta" ? "Venta" : "Alquiler"} de ${titulo}: ya suma en tus ganancias`,
    }, `cierreok_${id}_${clave}_${agenteUid}`);
  } catch (e) { logger.warn(`confirmarFirma ${id}: no se pudo avisar al agente`, e.message); }
}

async function caidaDeReserva(id, ref, before, after, c, ahora) {
  const upd = {
    // caidaEl sale de la escritura que la borró: si el evento llega dos veces, no se duplica.
    reservasCaidas: admin.firestore.FieldValue.arrayUnion(Object.assign({}, c, { caidaEl: String(after.updatedAt || ahora), estadoPrevio: before.status || "" })),
    updatedAt: ahora,
  };
  if (after.reservadaPorGestion) upd.reservadaPorGestion = admin.firestore.FieldValue.delete();
  await ref.update(upd);
  // Las gestiones que seguían en Reservado vuelven atrás. Si la caída vino de la
  // gestión (el agente la sacó de Reservado), ya no queda ninguna: no se toca nada.
  const activas = await gestionesActivasDe(id);
  for (const x of activas.filter((y) => y.est === "reservado")) {
    const vuelve = x.rol === "propietario" ? "cartera" : "negociacion";
    await x.ref.update({
      estadoGestion: vuelve,
      updatedAt: ahora,
      historial: admin.firestore.FieldValue.arrayUnion({
        tipo: "avance", valor: vuelve === "cartera" ? "En cartera" : "En negociación", autor: "Sistema", fecha: ahora,
        nota: "Se cayó la reserva: se borró del Mapa de cierres",
      }),
    });
  }
  // Una reserva que se cae es una novedad para la Dirección. Un cierre de antes
  // (ya vendido o alquilado) solo lo borra el admin: no hace falta avisarle.
  if ((before.status || "") !== "reserved") return;
  const tipo = c.tipo === "alquiler" ? "alquiler" : "venta";
  const titulo = String(after.title || before.title || "una propiedad");
  const agente = String(c.agenteNombre || after.ownerName || "el agente");
  try {
    await notificarDireccion({
      type: "reserva_caida", propertyId: id, propertyTitle: titulo,
      userName: "Se cayó una reserva",
      text: `Se cayó la reserva ${tipo === "venta" ? "de la venta" : "del alquiler"} de "${titulo}" (${agente}). La propiedad volvió a Disponible.`,
      url: `propiedad.html?id=${encodeURIComponent(id)}`,
    }, {
      title: "Se cayó una reserva",
      body: `${titulo} volvió a Disponible`,
    });
  } catch (e) { logger.warn(`caidaDeReserva ${id}: no se pudo avisar`, e.message); }
  await registrarLog(id, "Se cayó la reserva", true, `${tipo} · ${agente}`);
}

const sincronizarCierresPropiedad = async (event) => {   // corre dentro de alCambiarPropiedad
  const before = event.data.before.data() || {};
  const after = event.data.after.data();
  if (!after) return;
  const id = event.params.id;
  const ref = db.collection("properties").doc(id);
  const ahora = new Date().toISOString();
  const cA = cierreObjeto(before.cierre), cD = cierreObjeto(after.cierre);
  const confA = before.cierreConfirmado === true, confD = after.cierreConfirmado === true;
  // Marca de archivo = la escritura que lo provocó: si el evento llega dos veces,
  // arrayUnion no lo duplica (y las finanzas además descartan repetidos).
  const marca = String(after.updatedAt || ahora);
  try {
    // (1) Terminó un alquiler confirmado y la propiedad vuelve al mercado: el
    //     cierre pasa al historial (sigue sumando) y queda libre para otra operación.
    if (before.status === "rented" && after.status === "available" && confA && confD && cA && cD
        && mismaOperacion(cA, cD) && cA.tipo === "alquiler") {
      await ref.update({
        cierresAnteriores: admin.firestore.FieldValue.arrayUnion(archivoCierre(cA, "fin_alquiler", marca)),
        tieneCierresAnteriores: true,
        cierre: admin.firestore.FieldValue.delete(),
        cierreConfirmado: admin.firestore.FieldValue.delete(),
        updatedAt: ahora,
      });
      await registrarLog(id, "Cierre archivado: terminó el alquiler", true, String(cA.agenteNombre || ""));
      return;
    }
    // (2) Otra operación encima de un cierre confirmado: el anterior pasa al historial
    //     y la nueva arranca pendiente (la confirma la Dirección cuando se firma). El
    //     mapa ya la manda en false; si llegó en true, se baja acá.
    if (confA && cA && cD && !mismaOperacion(cA, cD)) {
      const upd = {
        cierresAnteriores: admin.firestore.FieldValue.arrayUnion(archivoCierre(cA, "nueva_operacion", marca)),
        tieneCierresAnteriores: true,
        updatedAt: ahora,
      };
      if (confD) upd.cierreConfirmado = false;
      await ref.update(upd);
      await registrarLog(id, "Cierre archivado: se registró otra operación", true, String(cA.agenteNombre || ""));
      return;
    }
    // (3) La Dirección confirmó la firma.
    if (!confA && confD && cD) {
      await confirmarFirmaDe(id, ref, after, cD, ahora);
      return;
    }
    // (4) Se cayó (o se borró) un cierre que todavía no estaba confirmado.
    if (cA && !cD && !confA) {
      await caidaDeReserva(id, ref, before, after, cA, ahora);
    }
  } catch (e) {
    logger.error(`sincronizarCierresPropiedad ${id}`, e);
  }
};

/* ============================================================================
   INFOCASAS: QUÉ PASÓ CON CADA ENVÍO
   ----------------------------------------------------------------------------
   Auditoría del 08/10/2026: una cochera corregida de dólares a pesos en el CRM
   seguía en dólares en InfoCasas. El CRM sí mandaba el cambio; lo que fallaba
   era todo lo de alrededor:
     1. Se leía solo el estado GENERAL de la tarea. InfoCasas informa además el
        resultado de CADA aviso dentro de content[] (COMPLETED, FORWARDED o
        ERROR): una tarea "COMPLETED" con el aviso rechazado adentro pasaba por
        buena y el modal decía "Activa".
     2. FORWARDED ("esto mismo ya me llegó hoy, no lo proceso") se tomaba como
        un estado intermedio sin consecuencias.
     3. Si a la ficha le faltaba un dato, la edición no salía y solo quedaba una
        línea en el log del servidor: nadie se enteraba.
     4. Lo que se editaba mientras la publicación estaba "pendiente" no se
        mandaba nunca: no había listing_id a quién mandárselo y, cuando la
        publicación se confirmaba, nadie miraba si la ficha había cambiado.
     5. El webhook no buscaba la propiedad por la tarea: si el aviso no traía el
        código, la publicación quedaba "pendiente" para siempre.
   ========================================================================== */

/* FORWARDED quiere decir "esto mismo ya me llegó hoy, no lo vuelvo a procesar",
   aunque lo anterior lo haya RECHAZADO: reenviar lo mismo el mismo día no
   sirve. Estos son los avisos que lo explican. */
const IC_MSJ_REPETIDA_PUBLICACION = "InfoCasas ya había recibido hoy esta misma publicación y no la volvió a procesar. " +
  "Si antes la rechazó, corregí lo que pedía y guardá; si no, reintentá mañana.";
const IC_MSJ_SIN_AVISO = "InfoCasas dice que terminó la publicación, pero no devolvió el aviso. " +
  "Mirá en su panel si quedó publicada antes de reintentar.";
const IC_MSJ_REPETIDA_EDICION = "InfoCasas no volvió a procesar estos cambios: hoy ya había recibido los mismos y los había rechazado. " +
  "Corregí lo que pedía o reintentá mañana.";

/* Lo que InfoCasas dice de una tarea, en una palabra:
     "aplicada"  terminó y el aviso se procesó.
     "rechazada" el aviso (o la tarea entera) dio error; el motivo va en mensajes.
     "repetida"  FORWARDED: ya había recibido esta misma información hoy y no la
                 vuelve a procesar. No confirma que esté aplicada: si el envío
                 idéntico anterior había fallado, sigue sin aplicarse.
     "en_curso"  todavía no terminó (READY, RUNNING) o no se sabe. */
function icLeerTarea(d, listingId) {
  const t = (d && typeof d === "object" && (d.task && typeof d.task === "object" ? d.task : d)) || {};
  const general = String(t.status || t.state || "").toUpperCase();
  const items = Array.isArray(t.content) ? t.content.filter((c) => c && typeof c === "object") : [];
  const idDe = (c) => String(c.listing_id || c.listingId || "");
  const item = (listingId && items.find((c) => idDe(c) === String(listingId))) || items[0] || null;
  const delAviso = item ? String(item.status || "").toUpperCase() : "";
  const conDatos = (m) => (m && typeof m === "object" && Object.keys(m).length ? m : null);
  const mensajes = conDatos(item && item.messages) || conDatos(t.messages);
  let resultado = "en_curso";
  if (["ERROR", "FAILED", "REJECTED", "CANCELLED"].includes(general) || delAviso === "ERROR") resultado = "rechazada";
  else if (delAviso === "FORWARDED" || (!delAviso && general === "FORWARDED")) resultado = "repetida";
  else if (delAviso === "COMPLETED" || ["COMPLETED", "DONE", "SUCCESS", "FINISHED"].includes(general)) resultado = "aplicada";
  const fr = item ? (item.fr_property_id || item.frPropertyId || "") : "";
  const cod = (item && (item.external_code || item.integrator_code || item.externalCode)) || t.external_code || t.externalCode || "";
  return {
    id: t.id != null && t.id !== "" ? String(t.id) : null,
    general, delAviso, resultado, mensajes,
    evento: t.event ? String(t.event).toUpperCase() : null,
    listingId: item && idDe(item) ? idDe(item) : null,
    frPropertyId: fr ? String(fr) : null,
    externalCode: String(cod).trim() || null,
  };
}

/* Los mensajes de error de InfoCasas vienen anidados ({campo: [texto]}, o una
   lista de imágenes con su error). Se aplanan a una línea legible. */
function icResumenMensajes(m) {
  if (!m) return "";
  if (typeof m !== "object") return String(m).slice(0, 400);
  const partes = [];
  const recorrer = (v, camino, prof) => {
    if (partes.length >= 6 || v == null || prof > 6) return;
    if (typeof v !== "object") { partes.push((camino ? camino + ": " : "") + String(v)); return; }
    if (Array.isArray(v)) { for (const x of v) recorrer(x, camino, prof + 1); return; }
    for (const [k, x] of Object.entries(v)) {
      if (/^(id|listing_id|listingId)$/.test(k)) continue;
      recorrer(x, /^\d+$/.test(k) ? camino : (camino ? `${camino}.${k}` : k), prof + 1);
    }
  };
  recorrer(m, "", 0);
  return partes.join(" · ").slice(0, 400);
}

/* Huella de lo que se le manda a InfoCasas: dice si la ficha cambió desde el
   último envío sin tener que guardar el aviso entero. */
function icFirma(payload) {
  const x = Object.assign({}, payload || {});
  delete x.listing_id;
  return crypto.createHash("sha1").update(JSON.stringify(x)).digest("hex").slice(0, 20);
}

/* Manda a InfoCasas la versión actual de la ficha de un aviso que ya existe
   (PATCH /listing). Es el único camino para las ediciones: la automática al
   guardar, el botón Actualizar, la auditoría y lo que quedó pendiente mientras
   la publicación no estaba confirmada.
   Todo lo que impide mandar queda anotado en la propiedad (icUltimoError) y se
   ve en el modal de Portales. */
async function icMandarCambios(ref, id, p, agente, origen, { forzarFotos = false, revisarFotos = true, extra = null } = {}) {
  const FV = admin.firestore.FieldValue;
  const ahora = new Date().toISOString();
  const listingId = String(p.icListingId || "");
  if (!listingId || p.icEstado === "eliminado") {
    return { ok: false, sinAviso: true, mensaje: "La propiedad no tiene un aviso activo en InfoCasas." };
  }
  /* forzarFotos: las fotos van con una versión nueva (icFotoConVersion). El
     envío nunca es idéntico al anterior, así que InfoCasas no puede contestar
     "ya lo recibí hoy" sin procesarlo, y vuelve a bajar las fotos.
     revisarFotos: unos minutos después se mira que InfoCasas las tenga todas.
     extra: campos que se guardan junto con el envío (los usa el reintento). */
  const version = forzarFotos ? Math.floor(Number(p.icFotosVersion) || 0) + 1 : 0;
  const armado = await icApiPayload(version ? { ...p, icFotosVersion: version } : p, id, agente || {});
  if (!armado.ok) {
    await ref.update({
      icUltimoError: {
        mensaje: `Los últimos cambios no se mandaron a InfoCasas: falta ${armado.faltan.join(", ")}.`,
        faltan: armado.faltan, accion: "actualizar", at: ahora,
      },
      portalesAt: FV.delete(),
    });
    await registrarLog(id, `InfoCasas: ${origen}`, false, `no se mandó, faltan: ${armado.faltan.join(", ")}`);
    return { ok: false, faltan: armado.faltan, mensaje: "La ficha no tiene todo lo que exige InfoCasas. No se envió nada." };
  }
  let r;
  try {
    r = await icFetch("/listing", { method: "PATCH", conCookie: true, body: [{ ...armado.payload, listing_id: listingId }] });
  } catch (e) {
    logger.error(`icMandarCambios ${id}`, e);
    try {
      await ref.update({
        icUltimoError: { mensaje: "No se pudo comunicar con InfoCasas para mandar los últimos cambios. Tocá Actualizar para reintentar.",
                         accion: "actualizar", at: ahora },
        portalesAt: FV.delete(),
      });
    } catch (e2) { /* nada */ }
    await registrarLog(id, `InfoCasas: ${origen}`, false, String((e && e.message) || e));
    return { ok: false, mensaje: "No se pudo comunicar con InfoCasas. Podés volver a intentarlo." };
  }
  if (!r.ok) {
    const detalle = JSON.stringify(r.data == null ? "" : r.data).slice(0, 300);
    await ref.update({
      icUltimoError: {
        mensaje: r.status === 404
          ? "InfoCasas dice que el aviso ya no existe: puede haberse dado de baja desde su panel."
          : `InfoCasas no aceptó los cambios (HTTP ${r.status}).`,
        detalle, accion: "actualizar", at: ahora,
      },
      portalesAt: FV.delete(),
    });
    await registrarLog(id, `InfoCasas: ${origen}`, false, `HTTP ${r.status} ${detalle}`);
    // borrado: quien llama puede vincular otro aviso de la propiedad (icAvisoBorradoEnPortal).
    return { ok: false, status: r.status, borrado: r.status === 404, detalle: r.data,
             mensaje: "InfoCasas no aceptó los cambios. Podés volver a intentarlo." };
  }
  const taskId = icTaskId(r.data || {});
  const firma = icFirma(armado.payload);
  /* Si es EXACTAMENTE lo que InfoCasas rechazó, el error queda a la vista: el
     mismo día lo va a contestar FORWARDED sin procesarlo, y el modal no puede
     pasar a "Activa" solo porque se reintentó. Con cualquier cambio en la
     ficha es un envío nuevo y el error se limpia. */
  const repiteRechazo = !!(p.icFirmaRechazada && p.icFirmaRechazada === firma);
  await ref.update({
    icActualizadoAt: ahora, icFirmaEnviada: firma, icUltimaTarea: FV.delete(), portalesAt: FV.delete(),
    ...(repiteRechazo ? {} : { icUltimoError: FV.delete(), icFirmaRechazada: FV.delete() }),
    ...(taskId ? { icTaskId: String(taskId) } : {}),
    ...(version ? { icFotosVersion: version } : {}),
    ...(revisarFotos ? { icFotosRevisarAt: icEnUnRato(IC_FOTOS_ESPERA_MS), icFotosIntentos: FV.delete(), icFotosDesde: FV.delete() } : {}),
    ...(extra || {}),
  });
  await registrarLog(id, `InfoCasas: ${origen}`, true, `listing ${listingId}${taskId ? " · tarea " + taskId : ""}`);
  return { ok: true, taskId: taskId ? String(taskId) : null };
}

/* Baja automática (la propiedad se vendió, se alquiló o se archivó). Guarda la
   tarea: así el webhook sabe que su resultado es el vigente y, si la baja
   falla, vuelve a marcarla publicada y avisa a la Dirección. */
async function icBajaAutomatica(ref, id, p, st) {
  const r = await icFetch("/listing/status", {
    method: "PATCH", conCookie: true,
    body: [{ listing_id: String(p.icListingId), client_id: await icClientId(), status: "DELETED" }],
  });
  if (r.ok) {
    const tid = icTaskId(r.data || {});
    await ref.update({ icEstado: "eliminado", icStatusEnviado: "DELETED", icStatusAt: new Date().toISOString(),
                       ...(tid ? { icTaskId: String(tid) } : {}) });
    await registrarLog(id, "InfoCasas: baja automática", true, `estado ${st}`);
  } else {
    await registrarLog(id, "InfoCasas: baja automática", false, `HTTP ${r.status}`);
  }
  return r.ok;
}

/* Reservada: el aviso de InfoCasas se desactiva sin borrarlo; vuelve con ACTIVE
   cuando la propiedad pasa otra vez a Disponible (ver PORTAL_ESTADOS_PAUSA).
   La marca guarda el listing_id que se pausó: si ese aviso se da de baja y después
   se publica uno nuevo, la marca vieja no vale para el nuevo. */
function icPausada(p) {
  return !!(p && p.icPausadaPorReserva && p.icListingId &&
    String(p.icPausadaPorReserva) === String(p.icListingId));
}
/* Los avisos de "no se pudo pausar / reactivar" llevan pausa:true y se borran
   cuando dejan de importar. Se relee la propiedad: en la misma pasada pudo quedar
   anotado otro aviso (por ejemplo, que a la ficha le falta algo) y ese no se toca. */
async function limpiarErrorDePausa(ref, campo) {
  const d = (await ref.get()).data() || {};
  if (d[campo] && d[campo].pausa) await ref.update({ [campo]: admin.firestore.FieldValue.delete() });
}
/* No guarda la tarea de InfoCasas (icTaskId): esa queda para la última edición de
   la ficha, que es la que el webhook informa. Si el cambio de estado no se
   aplica, el repaso de la madrugada lo ve en el portal y lo vuelve a pedir. */
async function icPausaPorReserva(ref, id, p, pausar, st) {
  const FV = admin.firestore.FieldValue;
  const estado = pausar ? "DISABLED" : "ACTIVE";
  const que = pausar ? "pausada por la reserva" : "reactivada (volvió a Disponible)";
  let r;
  try {
    r = await icFetch("/listing/status", {
      method: "PATCH", conCookie: true,
      body: [{ listing_id: String(p.icListingId), client_id: await icClientId(), status: estado }],
    });
  } catch (e) {
    logger.error(`icPausaPorReserva ${id}`, e);
    r = { ok: false, status: String((e && e.message) || e) };
  }
  if (!r.ok) {
    await registrarLog(id, `InfoCasas: ${que}`, false, `HTTP ${r.status}`);
    // Que se vea en Portales: el aviso quedó como estaba.
    await ref.update({
      icUltimoError: {
        mensaje: pausar
          ? "No se pudo pausar el aviso en InfoCasas al reservar: sigue visible. Se vuelve a intentar esta noche."
          : "No se pudo reactivar el aviso en InfoCasas: sigue desactivado. Se vuelve a intentar esta noche.",
        pausa: true, at: new Date().toISOString(),
      },
      icActivaAMano: FV.delete(),
      portalesAt: FV.delete(),
    });
    return false;
  }
  await ref.update({
    icStatusEnviado: estado, icStatusAt: new Date().toISOString(),
    // Lo que muestran la tarjeta y Portales mientras InfoCasas lo procesa.
    icEstadoPortal: pausar ? "desactivada" : "publicandose",
    icPausadaPorReserva: pausar ? String(p.icListingId) : FV.delete(),
    icActivaAMano: FV.delete(),
    portalesAt: FV.delete(),
  });
  await limpiarErrorDePausa(ref, "icUltimoError");
  await registrarLog(id, `InfoCasas: ${que}`, true, `estado ${st} · listing ${p.icListingId}`);
  return true;
}

/* Busca un aviso por nuestro código (el external_code). Sirve cuando InfoCasas
   contesta una publicación sin listing_id (FORWARDED, o terminada sin él).
   El código se repite cuando una propiedad se vuelve a publicar, y la lista
   también trae avisos eliminados: se descartan el aviso anterior de la
   propiedad y los eliminados, y si queda más de uno no se adivina. */
async function icBuscarAvisoPorCodigo(codigo, excluir) {
  const c = String(codigo || "").trim();
  if (!c) return null;
  const r = await icFetchConReintento(`/listing?search=${encodeURIComponent(c)}`, { conCookie: true });
  if (r.ok) {
    const d = r.data || {};
    const lista = Array.isArray(d) ? d : (Array.isArray(d.results) ? d.results : (Array.isArray(d.data) ? d.data : []));
    const candidatos = lista.filter((x) => {
      if (!x || typeof x !== "object") return false;
      const cod = x.integratorCode != null ? x.integratorCode : (x.integrator_code != null ? x.integrator_code : x.external_code);
      const lid = String(x.id || x.listing_id || "");
      const st = String(x.status != null ? x.status : "").toUpperCase();
      return String(cod || "").trim() === c && lid && lid !== String(excluir || "") && st !== "7" && st !== "DELETED";
    });
    if (candidatos.length > 1) return null;   // más de uno: no se adivina
    if (candidatos.length === 1) {
      const x = candidatos[0];
      const fr = x.frPropertyId || x.fr_property_id;
      return { listingId: String(x.id || x.listing_id), frPropertyId: fr ? String(fr) : null };
    }
  }
  /* La búsqueda no lo encontró (o no filtra por nuestro código): se mira la
     lista entera, que sí trae el código de cada aviso. */
  const todos = await icAvisosConCodigo(c, { muertos: excluir ? [String(excluir)] : [] });
  if (!todos || todos.length !== 1) return null;
  return { listingId: String(todos[0].listingId), frPropertyId: todos[0].fr ? String(todos[0].fr) : null };
}

/* ============================================================================
   INFOCASAS: UN SOLO AVISO POR PROPIEDAD, Y CON SUS FOTOS (25/11/2026)
   ----------------------------------------------------------------------------
   Caso MAL-S36PG (24 y 25/11): el aviso quedó en InfoCasas con 0 de 15 fotos y
   desactivado; "Reenviar" no cambiaba nada; después InfoCasas contestó
   "Property is deleted" y el CRM saltó solo a OTRO aviso de la misma propiedad
   (código 194657009 → 194656764), que tenía las fotos pero el título viejo.
   Había dos avisos de la misma propiedad. Cómo se llegaba a eso:
     1. Si InfoCasas creaba el aviso pero marcaba un problema (por ejemplo, con
        las fotos), la tarea volvía con error y el CRM descartaba el listing_id:
        daba la publicación por fallida y el intento siguiente creaba OTRO aviso.
     2. Antes de publicar no se le preguntaba a InfoCasas si la propiedad ya
        tenía un aviso: cualquier confirmación perdida terminaba en un repetido.
     3. El webhook cambiaba el aviso vinculado por cualquier otro que llegara con
        el mismo código: el CRM saltaba de un aviso al otro y las ediciones iban
        a uno solo.
     4. Nadie miraba si InfoCasas había tomado las fotos, y reenviar las mismas
        direcciones no servía (FORWARDED, o no las volvía a bajar).
   Ahora: antes de crear un aviso se busca el que ya exista y se vincula ese; un
   listing_id que InfoCasas devuelve nunca se descarta; el webhook no cambia el
   aviso vinculado (anota el otro como repetido y avisa); y después de cada envío
   se revisa que estén las fotos: si faltan, se reenvían con direcciones nuevas
   (hasta 3 veces) y el aviso se reactiva si InfoCasas lo había apagado.
   ========================================================================== */
const IC_FOTOS_ESPERA_MS = 10 * 60 * 1000;            // primera revisión, después de un envío
const IC_FOTOS_REINTENTO_MS = 15 * 60 * 1000;         // entre un reintento y la revisión siguiente
const IC_FOTOS_ESPERA_PUBLICANDO_MS = 60 * 60 * 1000; // cuánto se espera a un aviso "publicándose"
const IC_FOTOS_MAX_INTENTOS = 3;
const IC_ESTADOS_BORRADO = ["7", "DELETED"];
const IC_ESTADOS_APAGADO = ["1", "DISABLED"];
const IC_ESTADOS_PUBLICANDO = ["10", "PUBLISHING", "PROCESS_PUBLICATION"];
const icEnUnRato = (ms) => new Date(Date.now() + ms).toISOString();
const icIdSeguro = (s) => String(s == null ? "" : s).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 400);

// Avisos que InfoCasas ya nos dijo que están borrados: nunca se vuelven a vincular.
function icMuertos(p) {
  return (Array.isArray(p && p.icAvisosMuertos) ? p.icAvisosMuertos : []).map(String);
}

/* Los avisos que InfoCasas tiene con nuestro código, sin los eliminados ni los
   que ya sabemos muertos. Lee la lista entera (una o dos páginas): la búsqueda
   por texto no está confirmada para el código. null = InfoCasas no respondió;
   quien llama NO publica a ciegas, porque podría duplicar. 'lista': la que ya
   leyó quien llama en la misma corrida (el repaso de la madrugada la lee una
   sola vez); si no viene, se lee en el momento. */
async function icAvisosConCodigo(codigo, { muertos = [], lista = null } = {}) {
  const c = String(codigo || "").trim();
  if (!c) return [];
  let avisos = lista;
  if (!avisos) {
    try {
      avisos = (await icLeerTodosLosAvisos()).avisos;
    } catch (e) {
      logger.warn(`icAvisosConCodigo ${c}: no se pudo leer la lista de InfoCasas`, e.message);
      return null;
    }
  }
  const fuera = new Set((muertos || []).map(String));
  return avisos.filter((a) => a.codigo === c && a.listingId && !fuera.has(String(a.listingId)) &&
    !IC_ESTADOS_BORRADO.includes(String(a.estado).toUpperCase()));
}

/* De varios avisos de la misma propiedad, cuál queda vinculado: primero el que
   se ve (activo), después el que se está publicando, después el incompleto y el
   desactivado. A igual estado, el que el CRM ya conocía; si no, el más nuevo.
   Los demás son repetidos. */
const IC_PRIORIDAD_ESTADO = { "4": 0, ACTIVE: 0, "10": 1, PUBLISHING: 1, PROCESS_PUBLICATION: 1, "0": 2, "1": 3, DISABLED: 3 };
function icElegirAviso(avisos, conocidos) {
  const ya = (conocidos || []).map((x) => String(x || "")).filter(Boolean);
  const prio = (a) => { const n = IC_PRIORIDAD_ESTADO[String(a.estado).toUpperCase()]; return n == null ? 5 : n; };
  const conocido = (a) => { const i = ya.indexOf(String(a.listingId)); return i < 0 ? 99 : i; };
  const lista = (avisos || []).slice().sort((a, b) =>
    (prio(a) - prio(b)) || (conocido(a) - conocido(b)) || ((Number(b.fr) || 0) - (Number(a.fr) || 0)));
  return { elegido: lista[0] || null, otros: lista.slice(1) };
}

/* Lo que InfoCasas tiene hoy de un aviso. existe: true / false (404 o
   eliminado) / null (no respondió: no se sabe). */
async function icLeerAviso(listingId) {
  if (!listingId) return { existe: false };
  const r = await icFetchConReintento(`/listing/${encodeURIComponent(listingId)}`, { conCookie: true });
  if (r.status === 404) return { existe: false, http: 404 };
  if (!r.ok) return { existe: null, http: r.status };
  const crudo = icDesenvolver(r.data);
  const ic = icResumenAviso(crudo);
  const estado = ic.estado != null ? String(ic.estado).toUpperCase() : "";
  const cod = [crudo.integratorCode, crudo.integrator_code, crudo.external_code, crudo.externalCode]
    .find((v) => v != null && String(v).trim() !== "");
  return {
    existe: !IC_ESTADOS_BORRADO.includes(estado), http: r.status, estado,
    fotos: ic.fotos, codigo: cod != null ? String(cod).trim() : null,
  };
}

/* Un aviso apagado por InfoCasas, no por nosotros: ni pausado por la reserva ni
   desactivado por la Dirección desde el CRM, con la propiedad Disponible. */
function icApagadoPorElPortal(p, estado) {
  return IC_ESTADOS_APAGADO.includes(String(estado || "").toUpperCase()) && !icPausada(p) &&
    p.icStatusEnviado !== "DISABLED" && String(p.status || "available") === "available" && p.cierreConfirmado !== true;
}

// "Property is deleted", "listing was deleted", "fue eliminado"... (no un campo que no existe).
function icMotivoBorrado(texto) {
  return /\b(is|was|been|fue|está|esta)\s+(deleted|eliminad[oa]|borrad[oa])\b|\b(property|listing|aviso|propiedad)\b[^·]{0,40}\b(deleted|eliminad[oa])\b/i
    .test(String(texto || ""));
}

/* Avisa una sola vez por hecho a cada persona de la Dirección: la clave va en
   el id de la notificación, así un reintento no la repite. */
async function notificarDireccionUnaVez(datos, push, clave) {
  for (const u of await getDireccion()) {
    try { await crearNotificacion(u, datos, push, icIdSeguro(`${clave}_${u.uid}`)); }
    catch (e) { logger.warn(`notificarDireccionUnaVez: falló para ${u.uid}`, e.message); }
  }
}

/* Otros avisos de la misma propiedad: quedan anotados (Avisos en InfoCasas los
   muestra con el botón para borrarlos) y se avisa a la Dirección una vez por
   aviso. NO se borran solos: borrar es definitivo. */
async function icAnotarRepetidos(ref, id, p, otros, { avisar = true } = {}) {
  const vinculado = String(p.icListingId || "");
  const muertos = new Set(icMuertos(p));
  const nuevos = (otros || []).filter((o) => o && o.listingId && String(o.listingId) !== vinculado && !muertos.has(String(o.listingId)));
  if (!nuevos.length) return 0;
  const porId = new Map((Array.isArray(p.icAvisosRepetidos) ? p.icAvisosRepetidos : []).map((x) => [String(x.listingId), x]));
  const ahora = new Date().toISOString();
  for (const o of nuevos) {
    const previo = porId.get(String(o.listingId)) || {};
    porId.set(String(o.listingId), {
      listingId: String(o.listingId),
      fr: o.fr ? String(o.fr) : (previo.fr || null),
      estado: o.estado != null && o.estado !== "" ? String(o.estado) : (previo.estado || null),
      at: previo.at || ahora,
    });
  }
  const todos = Array.from(porId.values()).filter((x) => x.listingId !== vinculado).slice(-10);
  await ref.update({ icAvisosRepetidos: todos, icRepetidosIds: todos.flatMap((x) => [x.listingId, x.fr].filter(Boolean)) });
  await registrarLog(id, "InfoCasas: otro aviso de la misma propiedad", false,
    nuevos.map((o) => `listing ${o.listingId}${o.fr ? " (" + o.fr + ")" : ""}`).join(" · "));
  if (avisar) {
    for (const o of nuevos) {
      await notificarDireccionUnaVez({
        type: "portal_error", propertyId: id, propertyTitle: p.title || "", userName: "InfoCasas",
        url: `auditoria-infocasas.html?id=${encodeURIComponent(id)}`,
        text: `InfoCasas tiene otro aviso de "${p.title || "una propiedad"}"${o.fr ? ` (código ${o.fr})` : ""}. ` +
              "El CRM sigue trabajando con uno solo; el otro conviene borrarlo desde Avisos en InfoCasas (botón Borrar el repetido).",
      }, { title: "InfoCasas: aviso repetido", body: p.title || "" }, `icrep_${id}_${o.listingId}`);
    }
  }
  return nuevos.length;
}

/* Deja vinculado un aviso que YA existe en InfoCasas y le manda la ficha actual
   con las fotos forzadas (direcciones nuevas: InfoCasas las vuelve a bajar). Si
   InfoCasas lo había apagado, se reactiva cuando estén las fotos (lo hace la
   revisión de fotos). Lo usan la publicación (cuando encuentra que ya había un
   aviso), una publicación que volvió con error pero con aviso, y la
   recuperación de un aviso borrado. Nunca crea nada en InfoCasas. */
async function icVincularAviso(ref, id, p, aviso, { otros = [], motivo = "", origen = "ya existía", soltar = null } = {}) {
  const FV = admin.firestore.FieldValue;
  const ahora = new Date().toISOString();
  const lid = String(aviso.listingId);
  const mismo = String(p.icListingId || "") === lid;
  const uSnap = p.ownerId ? await db.doc(`users/${p.ownerId}`).get() : null;
  const agente = uSnap && uSnap.exists ? uSnap.data() : {};
  const version = Math.floor(Number(p.icFotosVersion) || 0) + 1;
  // Las marcas de estado de otro aviso (pausa, desactivado a mano) no valen para este.
  const pV = {
    ...p, icListingId: lid, icEstado: "publicado", icFotosVersion: version,
    icIntegratorCode: String(aviso.codigo || p.icIntegratorCode || id),
    ...(mismo ? {} : { icStatusEnviado: null, icActivaAMano: null, icPausadaPorReserva: null }),
  };
  const armado = await icApiPayload(pV, id, agente);
  const cambios = {
    ...(soltar || {}),
    icListingId: lid,
    icFrPropertyId: aviso.fr ? String(aviso.fr) : (mismo && p.icFrPropertyId ? String(p.icFrPropertyId) : FV.delete()),
    icIntegratorCode: pV.icIntegratorCode,
    icEstado: "publicado",
    icFaltan: FV.delete(), portalesAt: FV.delete(), icBorradoPorPortal: FV.delete(),
    icFotosVersion: version, icFotosIntentos: FV.delete(), icFotosDesde: FV.delete(),
    icFotosRevisarAt: icEnUnRato(IC_FOTOS_ESPERA_MS),
    icReactivarTrasFotos: icApagadoPorElPortal(pV, aviso.estado) ? true : FV.delete(),
    // Con la firma de lo que se va a mandar ya guardada, sincronizarPortales no lo repite.
    ...(armado.ok ? { icFirmaEnviada: icFirma(armado.payload) } : {}),
    icUltimoError: motivo
      ? { mensaje: `InfoCasas marcó un problema con el aviso (${String(motivo).slice(0, 200)}). Se le mandó la ficha de nuevo, con las fotos.`,
          accion: "actualizar", at: ahora }
      : FV.delete(),
  };
  if (!mismo) {
    cambios.icPublicadoAt = ahora;
    cambios.icStatusEnviado = FV.delete();
    cambios.icActivaAMano = FV.delete();
    cambios.icPausadaPorReserva = FV.delete();
    if (p.icListingId) cambios.icListingIdAnterior = String(p.icListingId);
  }
  await ref.update(cambios);
  await registrarLog(id, `InfoCasas: aviso vinculado (${origen})`, true,
    `listing ${lid}${aviso.fr ? " · " + aviso.fr : ""}${motivo ? " · " + String(motivo).slice(0, 200) : ""}`);
  if (otros && otros.length) await icAnotarRepetidos(ref, id, pV, otros);
  let envio = { ok: false, faltan: armado.ok ? null : armado.faltan };
  if (armado.ok) {
    // pV ya tiene la versión nueva: icMandarCambios arma exactamente lo mismo.
    envio = await icMandarCambios(ref, id, pV, agente, `ficha al aviso vinculado (${origen})`, { revisarFotos: false });
  }
  return { ok: true, listingId: lid, envio };
}

/* Pide a InfoCasas que vuelva a mostrar un aviso que él mismo había apagado. */
async function icReactivarAviso(ref, id, p, origen) {
  const FV = admin.firestore.FieldValue;
  let r;
  try {
    r = await icFetch("/listing/status", {
      method: "PATCH", conCookie: true,
      body: [{ listing_id: String(p.icListingId), client_id: await icClientId(), status: "ACTIVE" }],
    });
  } catch (e) { r = { ok: false, status: String((e && e.message) || e) }; }
  if (r.ok) {
    await ref.update({ icStatusEnviado: "ACTIVE", icStatusAt: new Date().toISOString(), icEstadoPortal: "publicandose",
                       icReactivarTrasFotos: FV.delete(), portalesAt: FV.delete() });
  }
  await registrarLog(id, `InfoCasas: reactivado (${origen})`, !!r.ok, r.ok ? `listing ${p.icListingId}` : `HTTP ${r.status}`);
  return !!r.ok;
}

/* El aviso vinculado ya no existe en InfoCasas (404, eliminado, o "Property is
   deleted" al editarlo). Si hay OTRO aviso vivo de la misma propiedad, se
   vincula ese. Si no, la propiedad queda "dada de baja" con el motivo a la
   vista y se avisa a la Dirección: volver a publicar es un toque, pero no se
   hace solo (InfoCasas pudo haberla borrado por algo, y no hay que pelearle). */
async function icAvisoBorradoEnPortal(ref, id, p, motivo, { lista = null } = {}) {
  const FV = admin.firestore.FieldValue;
  const ahora = new Date().toISOString();
  const muerto = String(p.icListingId || "");
  const muertos = Array.from(new Set(icMuertos(p).concat(muerto ? [muerto] : []))).slice(-20);
  if (String(p.status || "available") === "available" && p.cierreConfirmado !== true) {
    const vivos = await icAvisosConCodigo(p.icIntegratorCode || id, { muertos, lista });
    if (vivos && vivos.length) {
      const { elegido, otros } = icElegirAviso(vivos, [p.icListingIdAnterior]);
      await ref.update({ icAvisosMuertos: muertos });
      const v = await icVincularAviso(ref, id, { ...p, icAvisosMuertos: muertos }, elegido,
        { otros, origen: "el vinculado ya no estaba" });
      return { estado: "vinculado", listingId: v.listingId };
    }
  }
  await ref.update({
    icEstado: "eliminado", icBorradoPorPortal: true, icStatusAt: ahora, icEstadoPortal: "eliminada",
    icAvisosMuertos: muertos, icFotosRevisarAt: FV.delete(), icReactivarTrasFotos: FV.delete(), portalesAt: FV.delete(),
    icUltimoError: {
      mensaje: "InfoCasas borró este aviso (no se dio de baja desde el CRM)" + (motivo ? `: ${String(motivo).slice(0, 160)}` : "") + ".",
      accion: "publicar", at: ahora,
    },
  });
  await registrarLog(id, "InfoCasas: el aviso ya no está en el portal", false, `listing ${muerto}${motivo ? " · " + motivo : ""}`);
  if (icEnMercado(p)) {
    await notificarDireccionUnaVez({
      type: "portal_error", propertyId: id, propertyTitle: p.title || "", userName: "InfoCasas",
      url: `auditoria-infocasas.html?id=${encodeURIComponent(id)}`,
      text: `InfoCasas borró el aviso de "${p.title || "una propiedad"}" y no tiene otro de esa propiedad. ` +
            "Para que vuelva a verse, abrí Portales en la propiedad y tocá Volver a publicar.",
    }, { title: "InfoCasas: aviso borrado", body: p.title || "" }, `icborr_${id}_${muerto}`);
  }
  return { estado: "borrado" };
}

/* ¿InfoCasas tomó las fotos? Se mira unos minutos después de cada envío.
   Si faltan: se reenvían con direcciones nuevas (hasta 3 veces, cada 15
   minutos) y, si InfoCasas había apagado el aviso, se reactiva cuando estén.
   Si después de los reintentos sigue sin la mayoría, queda el error a la vista
   en Portales y se avisa a la Dirección (una vez por aviso). */
async function icRevisarFotosDe(ref, id, p) {
  const FV = admin.firestore.FieldValue;
  const ahora = new Date().toISOString();
  if (!p.icListingId || p.icEstado === "eliminado" || !icEnMercado(p)) {
    await ref.update({ icFotosRevisarAt: FV.delete(), icFotosDesde: FV.delete(), icReactivarTrasFotos: FV.delete() });
    return { estado: "nada" };
  }
  const aviso = await icLeerAviso(p.icListingId);
  if (aviso.existe === null) {
    // InfoCasas no respondió: se mira en la próxima vuelta (no cuenta como intento).
    await ref.update({ icFotosRevisarAt: icEnUnRato(IC_FOTOS_ESPERA_MS) });
    return { estado: "sin_respuesta" };
  }
  if (aviso.existe === false) {
    await ref.update({ icFotosRevisarAt: FV.delete(), icFotosDesde: FV.delete() });
    const b = await icAvisoBorradoEnPortal(ref, id, p,
      aviso.http === 404 ? "el aviso ya no existe en InfoCasas" : "InfoCasas lo marca como eliminado");
    return { estado: b.estado };
  }
  const esperadas = icFotosEsperadas(p);
  const tiene = aviso.fotos;
  const base = { icFotosEnPortal: tiene == null ? FV.delete() : tiene, icFotosVistasAt: ahora };
  if (tiene == null || tiene >= esperadas) {
    // Están todas (o InfoCasas no informa las fotos: no hay con qué comparar).
    const cambios = { ...base, icFotosRevisarAt: FV.delete(), icFotosIntentos: FV.delete(), icFotosDesde: FV.delete() };
    if (p.icUltimoError && p.icUltimoError.fotos) cambios.icUltimoError = FV.delete();
    await ref.update(cambios);
    if (p.icReactivarTrasFotos) {
      if (icApagadoPorElPortal(p, aviso.estado)) await icReactivarAviso(ref, id, p, "ya tiene las fotos");
      else await ref.update({ icReactivarTrasFotos: FV.delete() });
    }
    return { estado: "ok", fotos: tiene, esperadas };
  }
  // Faltan fotos. Si InfoCasas todavía lo está publicando, se le da tiempo (hasta una hora).
  const desde = Date.parse(p.icFotosDesde || "") || 0;
  if (IC_ESTADOS_PUBLICANDO.includes(aviso.estado) && (!desde || Date.now() - desde < IC_FOTOS_ESPERA_PUBLICANDO_MS)) {
    await ref.update({ ...base, icFotosRevisarAt: icEnUnRato(IC_FOTOS_ESPERA_MS), ...(desde ? {} : { icFotosDesde: ahora }) });
    return { estado: "esperando", fotos: tiene, esperadas };
  }
  const intentos = Math.floor(Number(p.icFotosIntentos) || 0);
  if (intentos < IC_FOTOS_MAX_INTENTOS) {
    const apagado = icApagadoPorElPortal(p, aviso.estado);
    const uSnap = p.ownerId ? await db.doc(`users/${p.ownerId}`).get() : null;
    const seguir = { ...base, icFotosIntentos: intentos + 1, icFotosRevisarAt: icEnUnRato(IC_FOTOS_REINTENTO_MS), icFotosDesde: FV.delete() };
    const r = await icMandarCambios(ref, id, p, uSnap && uSnap.exists ? uSnap.data() : {},
      `reintento de fotos ${intentos + 1} de ${IC_FOTOS_MAX_INTENTOS} (tenía ${tiene} de ${esperadas})`,
      { forzarFotos: true, extra: { ...seguir, ...(apagado ? { icReactivarTrasFotos: true } : {}) } });
    if (!r.ok) {
      if (r.borrado) {
        const b = await icAvisoBorradoEnPortal(ref, id, p, "InfoCasas dice que el aviso ya no existe");
        return { estado: b.estado };
      }
      // No salió (InfoCasas no respondió, o a la ficha le falta algo): cuenta igual como intento.
      await ref.update(seguir);
    }
    return { estado: "reenviadas", intento: intentos + 1, fotos: tiene, esperadas };
  }
  // Se agotaron los reintentos. Si faltan casi todas, es un problema y se avisa.
  const grave = tiene === 0 || tiene * 2 < esperadas;
  const cambios = { ...base, icFotosRevisarAt: FV.delete(), icFotosDesde: FV.delete() };
  if (grave) {
    cambios.icUltimoError = {
      mensaje: `InfoCasas no está mostrando las fotos de este aviso (tiene ${tiene} de ${esperadas}). ` +
               `Se reenviaron ${IC_FOTOS_MAX_INTENTOS} veces con direcciones nuevas y no las tomó.`,
      fotos: true, accion: "actualizar", at: ahora,
    };
  }
  await ref.update(cambios);
  await registrarLog(id, "InfoCasas: fotos sin tomar", !grave, `tiene ${tiene} de ${esperadas} después de ${intentos} reintentos`);
  if (grave) {
    await notificarDireccionUnaVez({
      type: "portal_error", propertyId: id, propertyTitle: p.title || "", userName: "InfoCasas",
      url: `auditoria-infocasas.html?id=${encodeURIComponent(id)}`,
      text: `InfoCasas no está mostrando las fotos de "${p.title || "una propiedad"}" (tiene ${tiene} de ${esperadas}). ` +
            `El CRM las reenvió ${IC_FOTOS_MAX_INTENTOS} veces. Si sigue igual, hay que pedírselo a InfoCasas.`,
    }, { title: "InfoCasas: faltan fotos", body: p.title || "" }, `icfotos_${id}_${p.icListingId}`);
  }
  return { estado: grave ? "sin_fotos" : "casi", fotos: tiene, esperadas };
}

/* Cada 10 minutos (revisarConsultasCYM): los avisos con la revisión de fotos
   vencida. Tope de 90 segundos por vuelta; lo que quede, en la próxima. */
async function icRepasarFotos() {
  const inicio = Date.now();
  const q = await db.collection("properties").where("icFotosRevisarAt", "<=", new Date().toISOString()).limit(20).get();
  let n = 0;
  for (const d of q.docs) {
    if (Date.now() - inicio > 90 * 1000) break;
    try { await icRevisarFotosDe(d.ref, d.id, d.data() || {}); n++; }
    catch (e) { logger.warn(`icRepasarFotos ${d.id}`, e.message); }
    await new Promise((x) => setTimeout(x, 200));   // la API de InfoCasas limita las peticiones
  }
  return n;
}

/* Una publicación "pendiente": se le pregunta a InfoCasas cómo terminó la tarea
   y se deja la propiedad como corresponde. La usan el repaso de cada 10 minutos
   y la auditoría. NUNCA vuelve a publicar: eso es de icPublicar, que tiene el
   candado y no duplica.
   Cada escritura se hace en una transacción que verifica que la propiedad siga
   pendiente con ESA tarea: si entretanto la confirmó el webhook o se publicó de
   nuevo, no se pisa nada. */
async function icConfirmarPendiente(ref, id, p) {
  if (!p.icTaskId) return { estado: "sin_tarea" };
  const r = await icFetch(`/task/${encodeURIComponent(p.icTaskId)}`, { conCookie: true });
  if (!r.ok) return { estado: r.status === 404 ? "sin_tarea" : "sin_respuesta", status: r.status };
  const l = icLeerTarea(r.data);
  const FV = admin.firestore.FieldValue;
  const ahora = new Date().toISOString();
  const siSigue = (cambios) => db.runTransaction(async (tx) => {
    const s = await tx.get(ref);
    const d = s.exists ? (s.data() || {}) : {};
    if (d.icListingId || d.icEstado !== "pendiente" || String(d.icTaskId || "") !== String(p.icTaskId)) return false;
    tx.update(ref, cambios);
    return true;
  });
  const termino = l.resultado === "aplicada" || l.resultado === "repetida";
  let listingId = l.listingId, fr = l.frPropertyId;
  if (termino && !listingId) {
    const encontrado = await icBuscarAvisoPorCodigo(p.icIntegratorCode || id, p.icListingIdAnterior);
    if (encontrado) { listingId = encontrado.listingId; fr = fr || encontrado.frPropertyId; }
  }
  if (termino && listingId) {
    const hecho = await siSigue({
      icListingId: String(listingId), icFrPropertyId: fr ? String(fr) : FV.delete(),
      icIntegratorCode: p.icIntegratorCode || l.externalCode || id,
      icEstado: "publicado", icPublicadoAt: ahora, icUltimoError: FV.delete(), portalesAt: FV.delete(),
      icFotosRevisarAt: icEnUnRato(IC_FOTOS_ESPERA_MS), icFotosIntentos: FV.delete(),
    });
    if (!hecho) return { estado: "ya_estaba" };
    await registrarLog(id, "InfoCasas: publicación confirmada", true, `listing ${listingId} (repaso)`);
    return { estado: "publicada", listingId: String(listingId) };
  }
  /* Rechazada pero CON aviso: InfoCasas lo creó. Se vincula (si la propiedad
     sigue pendiente con esa misma tarea) en vez de darla por fallida, que hacía
     que el próximo intento creara un segundo aviso. */
  if (l.resultado === "rechazada" && listingId && !icMuertos(p).includes(String(listingId))) {
    const a = await icLeerAviso(listingId);
    if (a.existe) {
      const d = (await ref.get()).data() || {};
      if (d.icListingId || d.icEstado !== "pendiente" || String(d.icTaskId || "") !== String(p.icTaskId)) return { estado: "ya_estaba" };
      await icVincularAviso(ref, id, d, { listingId, fr, codigo: l.externalCode, estado: a.estado },
        { motivo: icResumenMensajes(l.mensajes) || l.general || "ERROR", origen: "publicación con error (repaso)" });
      return { estado: "publicada", listingId: String(listingId), conProblema: true };
    }
  }
  if (termino || l.resultado === "rechazada") {
    /* Terminó sin aviso, o la rechazó: queda en "error" con el motivo, y desde
       Portales se puede reintentar. Antes una FORWARDED sin listing_id dejaba la
       propiedad "pendiente" para siempre y el reintento decía "procesando". */
    const motivo = l.resultado === "rechazada" ? icResumenMensajes(l.mensajes) : "";
    const mensaje = l.resultado === "repetida" ? IC_MSJ_REPETIDA_PUBLICACION
      : l.resultado === "aplicada" ? IC_MSJ_SIN_AVISO
      : (motivo ? `InfoCasas rechazó la publicación: ${motivo}` : "InfoCasas rechazó la publicación.");
    const hecho = await siSigue({ icEstado: "error", portalesAt: FV.delete(), icUltimoError: { mensaje, at: ahora } });
    if (!hecho) return { estado: "ya_estaba" };
    await registrarLog(id, "InfoCasas: publicación sin confirmar", false, `${l.resultado} · ${motivo || l.general || ""}`);
    return { estado: "rechazada", motivo: mensaje };
  }
  return { estado: "en_curso", general: l.general };
}

/* Repaso de publicaciones sin confirmar. Normalmente las confirma el webhook en
   un par de minutos; esto cubre el caso de que ese aviso no llegue. Se mira cómo
   terminó cada tarea, sin publicar nada nuevo. */
async function icRepasarPublicaciones() {
  const q = await db.collection("properties").where("icEstado", "==", "pendiente").get();
  const ahora = Date.now();
  let revisadas = 0;
  // Las más viejas primero, y no más de 2 minutos por corrida: lo que quede se
  // mira en la próxima (cada 10 minutos).
  const docs = q.docs.slice().sort((a, b) => String((a.data() || {}).icEnviadoAt || "").localeCompare(String((b.data() || {}).icEnviadoAt || "")));
  for (const d of docs) {
    if (Date.now() - ahora > 120 * 1000) break;
    const p = d.data() || {};
    if (p.icListingId || !p.icTaskId) continue;
    const env = p.icEnviadoAt ? Date.parse(p.icEnviadoAt) : 0;
    if (env && ahora - env < 10 * 60 * 1000) continue;   // recién mandada: primero le toca al webhook
    revisadas++;
    try { await icConfirmarPendiente(d.ref, d.id, p); } catch (e) { logger.warn(`icRepasarPublicaciones ${d.id}`, e.message); }
  }
  return revisadas;
}

/* Manda a Casas y Más la ficha de un aviso que ya existe (modificar_propiedad).
   La usan la sincronización al editar y el repaso de la madrugada. activa va
   según el estado (cymPayload): "0" si está reservada. cymPausadaPorReserva
   refleja lo último que se mandó bien: si un envío falla, la marca no coincide
   con el estado y el siguiente lo corrige solo.
   fotos: re-subirlas, solo si CAMBIARON. Mandarlas en cada edición haría que el
   portal las reprocese aunque solo se haya tocado el precio, y son hasta 25
   descargas por vez. */
async function cymMandarFicha(ref, id, p, agente, { fotos = false } = {}) {
  const FV = admin.firestore.FieldValue;
  const pausar = PORTAL_ESTADOS_PAUSA.includes(String(p.status || "available"));
  const cambiaPausa = pausar !== !!p.cymPausadaPorReserva;
  const que = !cambiaPausa ? "actualización automática" : pausar ? "pausada por la reserva" : "reactivada (volvió a Disponible)";
  const ahora = new Date().toISOString();
  const armado = await cymPayload(p, id, agente);
  if (!armado.ok) {
    /* Antes solo quedaba en el log del servidor: el aviso seguía con la versión
       vieja y el modal no decía nada. */
    logger.warn(`cymMandarFicha ${id}: ficha incompleta`, armado.faltan);
    await ref.update({ cymUltimoError: {
      mensaje: cambiaPausa
        ? `No se pudo ${pausar ? "pausar" : "reactivar"} el aviso en Casas y Más: falta ${armado.faltan.join(", ")}. Completalo en Editar propiedad y guardá.`
        : `Los últimos cambios no se mandaron a Casas y Más: falta ${armado.faltan.join(", ")}. Completalo en Editar propiedad y guardá.`,
      faltan: armado.faltan, accion: "actualizar", ...(cambiaPausa ? { pausa: true } : {}), at: ahora } });
    await registrarLog(id, `Casas y Más: ${que}`, false, `no se mandó, faltan: ${armado.faltan.join(", ")}`);
    return false;
  }
  const r = await cymFetch("/modificar_propiedad", { id: String(p.cymId), ...armado.payload }, "PUT");
  await registrarLog(id, `Casas y Más: ${que}`, !!r.ok, r.ok ? "" : `código ${r.codigo}: ${r.mensaje}`);
  // El modal de Portales muestra la última sincronización y si falló. Ninguno de
  // estos campos es contenido: no vuelve a disparar la sincronización. Al pausar
  // o reactivar, lo que se sabía de la cartera del portal (cymEnPortal) queda
  // viejo: lo vuelve a mirar el repaso.
  await ref.update(r.ok
    ? { cymActualizadoAt: ahora, cymUltimoError: FV.delete(),
        cymPausadaPorReserva: pausar ? true : FV.delete(),
        ...(cambiaPausa ? { cymEnPortal: FV.delete(), portalesAt: FV.delete() } : {}) }
    : { cymUltimoError: {
          mensaje: r.codigo === 4
            ? "El aviso ya no existe en Casas y Más. Republicala para volver a publicarla."
            : cambiaPausa
              ? (pausar ? "No se pudo pausar el aviso en Casas y Más al reservar: sigue visible. Se vuelve a intentar esta noche."
                        : "No se pudo reactivar el aviso en Casas y Más. Se vuelve a intentar esta noche.")
              : "No pudimos enviar los últimos cambios a Casas y Más. Podés republicar para reintentar.",
          codigo: r.codigo || null, accion: "actualizar", ...(cambiaPausa && r.codigo !== 4 ? { pausa: true } : {}), at: ahora } });
  if (r.ok && fotos && armado.fotos.length >= 4) {
    const rf = await cymFetch("/subir_fotos", {
      id_propiedad: String(p.cymId),
      fotos: armado.fotos.map((url, i) => ({ foto: url, orden: String(i + 1) })),
    });
    await registrarLog(id, "Casas y Más: fotos actualizadas", !!rf.ok,
      rf.ok ? `${armado.fotos.length} fotos` : `código ${rf.codigo}`);
  }
  return !!r.ok;
}

const sincronizarPortales = async (event) => {   // corre dentro de alCambiarPropiedad
  const before = event.data.before.data();
  const after = event.data.after.data();
  const ref = event.data.after.ref;
  const id = event.params.id;
  if (!after) return;

  const stBefore = (before && before.status) || "available";
  const stAfter = after.status || "available";
  const cambioEstado = stAfter !== stBefore;
  const cambioContenido = contentChanged(before, after);
  /* InfoCasas acaba de confirmar una publicación que estaba pendiente (por el
     webhook, por un reintento o por el repaso). Si mientras tanto se editó la
     ficha o cambió el estado, eso todavía no llegó al portal: antes se perdía,
     porque mientras el aviso no tenía listing_id no había a quién mandárselo. */
  const confirmada = !!(before && before.icEstado === "pendiente" && !before.icListingId &&
    after.icListingId && after.icEstado === "publicado");
  if (!cambioEstado && !cambioContenido && !confirmada) return;

  /* Igual que en ML: si la decisión de publicación no está tomada, no se toca.
     Se compara contra el STATUS de la propiedad, que es donde viven esos valores
     ('cerrado_externo' espera la confirmación del admin desde la campanita). */
  if (ML_ESTADOS_SIN_ESPEJO.includes(stAfter)) return;

  const fuera = PORTAL_ESTADOS_FUERA.includes(stAfter);
  const uSnap = after.ownerId ? await db.doc(`users/${after.ownerId}`).get() : null;
  const agente = uSnap && uSnap.exists ? uSnap.data() : {};

  /* ---------- InfoCasas ---------- */
  if (after.icListingId && after.icEstado !== "eliminado") {
    try {
      if (fuera) {
        await icBajaAutomatica(ref, id, after, stAfter);
      } else {
        if (cambioContenido) {
          await icMandarCambios(ref, id, after, agente, "actualización automática");
        } else if (confirmada || cambioEstado) {
        /* Solo si la ficha cambió desde el último envío: si es lo mismo, no hay
           nada que mandar. Cubre lo editado mientras la publicación estaba
           pendiente, aunque se confirme en un estado que no se sincroniza
           (cerrado_externo, tasación): sale cuando vuelve a uno que sí. */
          const armado = await icApiPayload(after, id, agente);
          if (!armado.ok || !after.icFirmaEnviada || icFirma(armado.payload) !== after.icFirmaEnviada) {
            await icMandarCambios(ref, id, after, agente, confirmada ? "cambios hechos mientras se publicaba" : "cambios pendientes");
          }
        }
        /* Reservada: se pausa; vuelve a Disponible: se reactiva. Va después de la
           ficha: si la pausa falla, ese es el aviso que tiene que quedar a la vista
           en Portales. Un aviso que la Dirección ya había desactivado a mano no se
           toca (y por eso tampoco se reactiva solo después). */
        const pausar = PORTAL_ESTADOS_PAUSA.includes(stAfter);
        const pausada = icPausada(after);
        if ((cambioEstado || confirmada) && pausar && !pausada && after.icStatusEnviado !== "DISABLED") {
          await icPausaPorReserva(ref, id, after, true, stAfter);
        } else if (cambioEstado && !pausar && pausada) {
          await icPausaPorReserva(ref, id, after, false, stAfter);
        } else if (cambioEstado) {
          // Un "no se pudo pausar / reactivar" de antes ya no corre con el estado nuevo.
          await limpiarErrorDePausa(ref, "icUltimoError");
        }
      }
    } catch (e) {
      logger.error(`sincronizarPortales ${id}: InfoCasas`, e);
    }
  }

  /* ---------- Casas y Más ---------- */
  if (after.cymId && after.cymEstado !== "eliminado" && (cambioEstado || cambioContenido)) {
    try {
      if (fuera) {
        const r = await cymFetch("/eliminar_propiedad", { id: String(after.cymId) });
        if (r.ok) {
          await ref.update({ cymEstado: "eliminado", cymBajaAt: new Date().toISOString() });
          await registrarLog(id, "Casas y Más: baja automática", true, `estado ${stAfter}`);
        } else {
          await registrarLog(id, "Casas y Más: baja automática", false, `código ${r.codigo}`);
        }
      } else {
        /* Reservada: se pausa; vuelve a Disponible: se reactiva. Va en el mismo
           envío de la ficha (activa "0" / "1", ver cymMandarFicha). Si un envío
           anterior falló, la marca no coincide con el estado y se manda igual. */
        const pausar = PORTAL_ESTADOS_PAUSA.includes(stAfter);
        const cambiaPausa = pausar !== !!after.cymPausadaPorReserva;
        if (cambioContenido || cambiaPausa) {
          const fotosAntes = JSON.stringify((before && before.images) || []);
          const fotosAhora = JSON.stringify(after.images || []);
          await cymMandarFicha(ref, id, after, agente, { fotos: fotosAntes !== fotosAhora });
        } else if (cambioEstado) {
          await limpiarErrorDePausa(ref, "cymUltimoError");
        }
      }
    } catch (e) {
      logger.error(`sincronizarPortales ${id}: Casas y Más`, e);
    }
  }
};

/* ============================================================================
   MÉTRICAS DE MERCADO LIBRE POR PROPIEDAD
   ----------------------------------------------------------------------------
   El CRM solo medía su propia web ('views' sube cuando alguien abre
   propiedad.html), pero el grueso del tráfico está en los portales.

   Se usan LOS MISMOS endpoints que el modal de Portales (estadoML), para que los
   números coincidan. Son de VENTANA de 30 días, no acumulados: eso es mejor para
   decidir dónde invertir, porque una propiedad publicada hace seis meses no le
   gana automáticamente a una de la semana pasada.

   No se puede reusar estadoML directamente: es un onCall atado al request del
   agente. Acá se repiten las tres llamadas, con los mismos paths.

   Se guarda en la propiedad y NO se tocan 'views' ni 'contactClicks', que son de
   la web propia: mezclarlos haría imposible saber de dónde vino cada visita.
   ========================================================================== */

async function mlMetricas30(itemId, token) {
  const API = "https://api.mercadolibre.com";
  const headers = { Authorization: `Bearer ${token}` };
  const pedir = async (url, params) => {
    try {
      const r = await axios.get(API + url, { headers, params, timeout: 15000 });
      const d = r.data || {};
      if (typeof d.total_visits === "number") return d.total_visits;
      if (typeof d.total === "number") return d.total;
      if (Array.isArray(d.results)) return d.results.reduce((a, x) => a + (Number(x.total) || 0), 0);
      return null;
    } catch (e) { return null; }
  };
  const visitas = await pedir(`/items/${itemId}/visits/time_window`, { last: 30, unit: "day" });
  const preguntas = await pedir(`/items/${itemId}/contacts/questions/time_window`, { last: 30, unit: "day" });
  const whatsapp = await pedir(`/items/${itemId}/contacts/whatsapp/time_window`, { last: 30, unit: "day" });
  return { visitas, preguntas, whatsapp };
}

async function traerMetricasML() {
  const token = await getValidToken();
  const snap = await db.collection("properties").get();
  const items = [];
  snap.forEach((d) => {
    const id = String((d.data() || {}).mlItemId || "").trim();
    if (id) items.push({ ref: d.ref, propId: d.id, itemId: id });
  });
  if (!items.length) return { ok: true, propiedades: 0, actualizadas: 0, nota: "Ninguna propiedad tiene mlItemId." };

  let actualizadas = 0, fallos = 0;
  const ahora = new Date().toISOString();
  const muestra = [];
  for (const it of items) {
    const m = await mlMetricas30(it.itemId, token);
    if (m.visitas == null && m.preguntas == null && m.whatsapp == null) { fallos++; continue; }
    try {
      await it.ref.update({
        mlVisitas30: m.visitas || 0,
        mlPreguntas30: m.preguntas || 0,
        mlWhatsapp30: m.whatsapp || 0,
        mlMetricasAt: ahora,
      });
      actualizadas++;
      if (muestra.length < 10) muestra.push({ propertyId: it.propId, itemId: it.itemId, ...m });
    } catch (e) { fallos++; logger.warn(`traerMetricasML ${it.propId}`, e.message); }
  }
  return { ok: true, propiedades: items.length, actualizadas, fallos, muestra };
}

exports.actualizarMetricasML = onCall({ timeoutSeconds: 540 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  try { return await traerMetricasML(); }
  catch (e) {
    logger.error("actualizarMetricasML", e);
    return { ok: false, detalle: String(e.message || e) };
  }
});

/* Una vez por día. Actualiza las métricas y deja una FOTO en
   properties/{id}/metricas/{YYYY-MM-DD}.

   La foto sirve para lo que la ventana de 30 días no da: comparar semana contra
   semana. Empieza a existir desde la primera corrida; no se reconstruye hacia
   atrás porque los contadores no guardan cuándo subieron. */
exports.metricasMLDiario = onSchedule(
  { schedule: "20 6 * * *", timeZone: "America/Montevideo", timeoutSeconds: 540 },
  async () => {
    let r = null;
    try { r = await traerMetricasML(); }
    catch (e) { logger.error("metricasMLDiario", e); }

    const hoy = new Date().toISOString().slice(0, 10);
    let fotos = 0;
    try {
      const snap = await db.collection("properties").get();
      for (const d of snap.docs) {
        const p = d.data();
        const vistas = Number(p.views) || 0, clics = Number(p.contactClicks) || 0;
        const ml = Number(p.mlVisitas30) || 0, wa = Number(p.mlWhatsapp30) || 0, pr = Number(p.mlPreguntas30) || 0;
        if (!vistas && !clics && !ml && !wa && !pr) continue;
        await d.ref.collection("metricas").doc(hoy).set({
          fecha: hoy, views: vistas, contactClicks: clics,
          mlVisitas30: ml, mlWhatsapp30: wa, mlPreguntas30: pr,
        });
        fotos++;
      }
    } catch (e) { logger.warn("metricasMLDiario: fotos", e.message); }
    logger.info(`metricasMLDiario: ${r ? r.actualizadas : 0} actualizadas, ${fotos} fotos`);
  }
);

/* ============================================================================
   MAPEO PARA LA API NUEVA (POST /listing)
   ----------------------------------------------------------------------------
   Convive con las tablas del feed XML de arriba, que siguen vivas: InfoCasas
   confirmó que ambas integraciones van a coexistir un tiempo antes del sunset.
   NO se tocan IC_TIPO_PROP ni IC_COMODIDADES.

   Diferencia principal: el XML usaba números para todo. La API usa strings para
   tipo y oferta, y una lista ÚNICA de categorías para todos los tipos de
   propiedad. Eso elimina IC_COMODIDADES, donde el mismo balcón era 41 en casa
   y 1 en apartamento.
   ========================================================================== */

/* realEstateType del CRM -> property_type de la API. */
const IC_API_TIPO = {
  casa: "house", apartamento: "apartment", apto: "apartment",
  terreno: "lot", local: "commercial", oficina: "office",
  campo: "farm", chacra: "farm", quinta: "farm",
  galpon: "industrial", deposito: "industrial", tinglado: "industrial",
  garaje: "parking", cochera: "parking",
  edificio: "building", hotel: "hotel",
  // InfoCasas no tiene "llave de negocio": sale como local comercial.
  llave: "commercial", negocio: "commercial",
};

/* p.type del CRM -> offer. "lease" es alquiler vacacional y hoy no se usa: el
   CRM solo maneja sale y rent. Queda mapeado por si más adelante se agrega. */
const IC_API_OFERTA = { sale: "sell", rent: "rent", temporada: "lease" };

/* Booleanos de la ficha -> ids de "categories".
   Lista única del Anexo, sin variar por tipo de propiedad.
   OJO: varias claves caen en el MISMO id (balcón y terraza son 16; jardín y
   patio son 70; las dos lavanderías son 25), así que el array final se
   deduplica sí o sí.
   HAS_MAID_ROOM (servicio) no tiene equivalente en la lista nueva: se pierde. */
const IC_API_CATEGORIES = {
  HAS_AIR_CONDITIONING: 36, HAS_ATTIC: 40, FURNISHED: 69, HAS_LIFT: 20,
  HAS_BALCONY: 16, HAS_TERRACE: 16,
  HAS_HEATING: 45, HAS_INDOOR_FIREPLACE: 8, HAS_NATURAL_GAS: 37,
  HAS_GYM: 23, HAS_CABLE_TV: 34, HAS_JACUZZI: 10,
  HAS_GARDEN: 70, HAS_PATIO: 70,
  HAS_LAUNDRY: 25, HAS_COMMON_LAUNDRY: 25,
  HAS_GRILL: 13, HAS_SWIMMING_POOL: 27, HAS_PLAYROOM: 28,
  HAS_PARTY_ROOM: 29, HAS_SAUNA: 76,
  HAS_DRESSING_ROOM: 18, HAS_CLOSETS: 216,
  HAS_INTERNET_ACCESS: 31,
  // Mascotas es filtro de búsqueda en el portal: conviene no perderlo.
  IS_SUITABLE_FOR_PETS: 222,
  _DEPOSITO: 2,
};

/* Los enums de la API son escalones, no números libres: mandar 25 habitaciones
   o 12 baños es rechazo. Cada helper recorta al tope de su enum. */
function icApiTramo(n, max, masDe) {
  const v = Math.round(Number(n) || 0);
  if (v <= 0) return 0;
  return v > max ? (masDe != null ? masDe : max) : v;
}
const icApiRooms   = (n) => icApiTramo(n, 19, 20);  // "más de 19" = 20
const icApiBaths   = (n) => icApiTramo(n, 9, 10);   // "más de nueve" = 10
const icApiGarages = (n) => icApiTramo(n, 10, 11);  // "más de 10" = 11
const icApiFloor   = (n) => { const v = icApiTramo(n, 16, 18); return v; }; // "más de 16" = 18

/* Antigüedad en años -> enum age. */
function icApiAge(anios) {
  const a = Number(anios);
  if (!Number.isFinite(a) || a < 0) return 0;   // indefinido
  if (a < 1) return 1;
  if (a <= 8) return 2;
  if (a <= 15) return 3;
  if (a <= 30) return 4;
  return 5;
}

/* Moneda. Confirmado en la doc actualizada (Juan Pablo / Frank, 01/09/2026):
   campo "currency", numérico, OPCIONAL, con 1 (USD) POR DEFECTO.

   Ese default es peligroso para nosotros: si el campo no viaja, un alquiler de
   $U 46.600 se publica como US$ 46.600. Por eso icApiCurrency() nunca devuelve
   vacío y el payload lo manda SIEMPRE explícito, aunque coincida con el default.

   Los códigos coinciden con los del feed XML (monedaAlquiler: 1 = USD, 2 = UYU),
   verificado contra el código del feed. No hay inversión.

   PENDIENTE de confirmar con InfoCasas:
     · Si ahora aceptan VENTA en pesos. El feed convierte a dólares porque solo
       admitían USD; con este campo esa conversión podría dejar de hacer falta.
     · (Resuelto) administration tiene su propio currency (ver icApiPayload):
       se manda commonExpensesCurrency, que desde el 26/09/2026 el formulario
       pide aparte, con pesos por defecto. */
const IC_API_MONEDA = { USD: 1, UYU: 2 };

function icApiCurrency(moneda) {
  return IC_API_MONEDA[String(moneda || "").toUpperCase()] || IC_API_MONEDA.USD;
}

/* stratum es un concepto colombiano. Para Uruguay va "Sin Especificar" = 110. */
const IC_API_STRATUM_UY = 110;

/* Arma el array de categories a partir de la ficha, ya deduplicado. */
function icApiCategories(ficha) {
  const f = ficha || {};
  const ids = new Set();
  for (const [clave, id] of Object.entries(IC_API_CATEGORIES)) {
    if (clave === "_DEPOSITO") continue;
    const v = f[clave];
    if (v === true || v === "true" || v === 1 || v === "1") ids.add(id);
  }
  if (Number(f.WAREHOUSES || 0) > 0) ids.add(IC_API_CATEGORIES._DEPOSITO);
  return [...ids];
}

function icNorm(s) { return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim(); }
// Escapa para XML y ELIMINA caracteres de control inválidos (quedan tab/salto de
// línea, que sí son legales). Un solo carácter invisible pegado desde Word en UNA
// descripción invalida el XML ENTERO y hace que InfoCasas rechace el feed completo
// ese ciclo: por eso los precios/fotos "a veces" no se actualizaban.
function icEsc(s) { return String(s == null ? "" : s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;"); }
function icTag(t, v) { return (v === undefined || v === null || v === "") ? "" : `<${t}>${icEsc(v)}</${t}>`; }
function icZona(depId, ciudad, barrio) {
  const z = IC_ZONAS[depId] || {};
  const b = icNorm(barrio), c = icNorm(ciudad);
  /* La CIUDAD manda sobre el barrio. 'ciudad' es el campo "Ciudad/Barrio" que
     completa el agente; 'barrio' lo adivina el geocodificador y en Montevideo
     se equivoca a menudo (una dirección de la Unión devolvió "Malvín Norte").
     Antes se probaba el barrio primero, así que varias propiedades vienen
     publicadas en la zona equivocada tanto en el feed XML como por API. */
  if (c && z[c] != null) return z[c];
  if (b && z[b] != null) return z[b];
  return IC_ZONA_DEFAULT[depId] || null;
}

exports.feedInfocasas = onRequest(async (req, res) => {
  try {
    const debug = req.query && req.query.debug === "1";
    const detalle = []; // en modo debug: por qué entra o no cada propiedad
    const [propsSnap, usersSnap, cfgSnap] = await Promise.all([
      db.collection("properties").get(),
      db.collection("users").get(),
      db.collection("config").doc("recompensas").get(),
    ]);
    const dolar = Number((cfgSnap.exists && cfgSnap.data().dolarPesos) || 40) || 40;
    const users = {}; usersSnap.docs.forEach((d) => { users[d.id] = d.data(); });

    let out = "<?xml version=\"1.0\" encoding=\"UTF-8\" ?>\n<xml>\n";
    let n = 0, skip = 0;
    propsSnap.docs.forEach((doc) => {
      const p = doc.data();
      const fuera = (motivo) => { skip++; if (debug) detalle.push(`FUERA  ${doc.id}  ${p.title || "(sin título)"}  -> ${motivo}`); };
      // Solo propiedades realmente disponibles. Las RESERVADAS también salen del
      // feed: en la web propia se muestran con su cinta, pero en InfoCasas no hay
      // forma de marcarlas y quedarían como disponibles recibiendo consultas.
      if (p.cierreConfirmado === true) return fuera("cierre confirmado");
      if (p.status && p.status !== "available") return fuera(`estado "${p.status}"`);
      const u = p.ubicacion || {};
      const lat = u.lat, lng = u.lng;
      const price = Number(p.price) || 0;
      const imgs = (p.images || []).filter(Boolean).slice(0, 15);
      // InfoCasas no sincroniza sin geolocalización, sin precio o sin fotos.
      if (lat == null || lng == null) return fuera("sin pin de ubicación (lat/lng)");
      if (!(price > 0)) return fuera("sin precio");
      if (!imgs.length) return fuera("sin fotos");
      const depId = IC_DEPTOS[icNorm(p.departamento || u.departamento)];
      if (!depId) return fuera(`departamento no reconocido: "${p.departamento || u.departamento || ""}"`);
      if (debug) detalle.push(`OK     ${doc.id}  ${p.title || "(sin título)"}`);
      const zona = icZona(depId, p.ciudad || u.ciudad, u.barrio);
      const tipoProp = IC_TIPO_PROP[icNorm(p.realEstateType)] || 13;
      const esVenta = p.type === "sale";

      let x = "<propiedad>";
      x += icTag("id", doc.id);
      x += icTag("tipoPropiedad", tipoProp);
      x += icTag("tipoOperacion", esVenta ? 1 : 2);
      x += icTag("departamento", depId);
      x += icTag("zona", zona);
      if (tipoProp === 1 || tipoProp === 2) {
        const b = Number(p.bedrooms);
        if (!isNaN(b)) x += icTag("idDormitorios", b <= 0 ? 1 : b === 1 ? 2 : b === 2 ? 3 : b === 3 ? 4 : b === 4 ? 5 : 6);
      }
      const ba = Number(p.bathrooms) || 0;
      if (ba > 0) x += icTag("idBanios", ba >= 3 ? 3 : ba);
      const F = p.ficha || {};
      // Estado del inmueble (PROPERTY_CONDITION de la ficha -> ids del spec de IC).
      // "Usado" va a 7 (a definir): no afirma un estado que el agente no declaró.
      const IC_ESTADO = { "nuevo": 1, "renovado": 3, "buen estado": 4, "usado": 7, "en construccion": 8 };
      const est = IC_ESTADO[icNorm(F.PROPERTY_CONDITION)];
      if (est) x += icTag("estado", est);
      // Comodidades tildadas en la ficha -> IDs de IC del tipo correspondiente.
      const com = IC_COMODIDADES[tipoProp] || {};
      const comIds = Object.keys(com).filter((k) => k !== "_DEPOSITO" && F[k] === true).map((k) => com[k]);
      if ((Number(F.WAREHOUSES) || 0) > 0 && com._DEPOSITO) comIds.push(com._DEPOSITO);
      if (comIds.length) x += icTag("comodidades", comIds.join(","));
      // Seguridad (spec: 1 alarma, 2 cámaras CCTV, 4 portería 24hs, 5 portón eléctrico,
      // 7 guardia de seguridad — este último cuando hay vigilancia diurna/nocturna).
      const seg = [];
      if (F.HAS_ALARM === true) seg.push(1);
      if (F.HAS_SECURITY === true) seg.push(2);
      const segTipo = icNorm(F.SECURITY_TYPE);
      if (segTipo === "24 horas") seg.push(4);
      if (segTipo === "diurno" || segTipo === "nocturno") seg.push(7);
      if (F.HAS_ELECTRIC_GATE_OPENER === true) seg.push(5);
      if (seg.length) x += icTag("seguridad", seg.join(","));
      // Vista al mar: sale del "Tipo de vista" de la ficha (spec: vistaMar 1/0).
      if (icNorm(F.VIEW_TYPE) === "mar") x += icTag("vistaMar", 1);
      // Extras cargados en el grupo "InfoCasas" del form (ids IC_*).
      const IC_SOBRE_MAP = { "rambla": 2, "avenida": 3 };
      const sobre = IC_SOBRE_MAP[icNorm(F.IC_SOBRE)];
      if (sobre) x += icTag("sobre", sobre);
      const IC_DIST_MAP = { "frente al mar": 1, "menos de 100 m": 2, "200 m": 3, "300 m": 4, "400 m": 5 };
      const dmar = IC_DIST_MAP[icNorm(F.IC_DISTANCIA_MAR)];
      if (dmar) x += icTag("distanciaMar", dmar);
      if (F.IC_TOUR3D) x += icTag("tour3d", F.IC_TOUR3D);
      const ubiPin = icNorm(F.IC_UBICACION);
      if (ubiPin === "punto exacto") x += icTag("ubicacionAproximada", 0);
      else if (ubiPin === "punto aproximado") x += icTag("ubicacionAproximada", 1);
      const ta = Number(p.totalArea) || 0, ca = Number(p.builtArea) || 0;
      if (ta > 0) x += icTag("m2", ta);
      if (ca > 0) x += icTag("m2edificados", ca);
      // Metros del terreno: usa la "Superficie de terreno" de la ficha (LAND_AREA);
      // si no está cargada, cae a la superficie total (casas, terrenos y campos).
      const terr = Number((p.ficha && p.ficha.LAND_AREA) || 0) || ((tipoProp === 1 || tipoProp === 3 || tipoProp === 6) ? ta : 0);
      if (terr > 0) x += icTag("m2terreno", terr);
      if (tipoProp === 6 && terr >= 10000) x += icTag("hectareas", Math.round((terr / 10000) * 100) / 100);
      if (tipoProp === 2 && ca > 0) x += icTag("m2apto", ca);
      const plantas = Number(F.FLOORS) || 0;
      if (plantas > 0) x += icTag("plantas", plantas >= 3 ? 3 : plantas);
      if (typeof F.UNIT_FLOOR === "number" && F.UNIT_FLOOR >= 0) x += icTag("piso", F.UNIT_FLOOR);
      if ((Number(F.APARTMENTS_PER_FLOOR) || 0) > 0) x += icTag("aptosPorPiso", Number(F.APARTMENTS_PER_FLOOR));
      const IC_ORIENT = { "norte": 3, "sur": 2, "este": 4, "oeste": 5 };
      const ori = IC_ORIENT[icNorm(F.FACING)];
      if (ori) x += icTag("orientacion", ori);
      const IC_DISP = { "frente": 2, "contrafrente": 3, "interno": 4, "lateral": 5 };
      const dis = IC_DISP[icNorm(F.DISPOSITION)];
      if (dis) x += icTag("disposicion", dis);
      if (typeof F.PROPERTY_AGE === "number" && F.PROPERTY_AGE >= 0 && F.PROPERTY_AGE <= 200) {
        x += icTag("anioConstruccion", new Date().getFullYear() - Math.round(F.PROPERTY_AGE));
      }
      const cocheras = Number((p.ficha && p.ficha.PARKING_LOTS) || 0) || (p.garage === "yes" ? 1 : 0);
      if (cocheras > 0) x += icTag("garage", cocheras);
      const gc = Number(p.commonExpenses) || 0;
      if (gc > 0) { x += icTag("IDmonedagc", 2); x += icTag("gc", gc); }
      if (esVenta) {
        // InfoCasas solo acepta venta en USD: si el aviso está en pesos se convierte
        // con la cotización configurada en config/recompensas (dolarPesos).
        x += icTag("precioVenta", p.currency === "UYU" ? Math.round(price / dolar) : Math.round(price));
      } else {
        x += icTag("monedaAlquiler", p.currency === "UYU" ? 2 : 1);
        x += icTag("precioAlquiler", Math.round(price));
      }
      x += icTag("titulo", p.title || "");
      // El spec de IC no tiene tag de código propio: la referencia va en la descripción.
      x += icTag("descripcion", (p.description || "") + (F.PROPERTY_CODE ? `\n\nRef.: ${F.PROPERTY_CODE}` : ""));
      x += icTag("latitud", lat);
      x += icTag("longitud", lng);
      if (u.direccionVisible) { x += icTag("direccion", u.direccionVisible); x += icTag("mostrarDireccion", 0); }
      const v = String(p.videoUrl || "");
      if (/youtu\.?be/i.test(v)) x += icTag("youtube", v);
      x += "<imagenes>" + imgs.map((im) => "<url>" + icEsc(im) + "</url>").join("") + "</imagenes>";
      const ag = users[p.ownerId] || {};
      const tel = p.ownerWhatsapp || ag.whatsapp || "";
      if (ag.email || ag.name || tel) {
        x += "<vendedor>" + icTag("email", ag.email || "") + icTag("nombre", ag.name || "") + icTag("telefono", tel) + "</vendedor>";
      }
      x += "</propiedad>";
      out += x + "\n"; n++;
    });
    out += "</xml>";
    logger.info(`[feedInfocasas] ${n} propiedades en el feed, ${skip} excluidas (cerradas, reservadas o sin geo/precio/fotos).`);
    if (debug) {
      // Modo diagnóstico: /feedInfocasas?debug=1 lista qué entra y qué no, con motivo.
      res.set("Content-Type", "text/plain; charset=utf-8");
      res.set("Cache-Control", "no-store");
      res.status(200).send(`Feed InfoCasas — ${n} publicadas, ${skip} excluidas\n\n` + detalle.join("\n"));
      return;
    }
    res.set("Content-Type", "application/xml; charset=utf-8");
    res.set("Cache-Control", "public, max-age=300");
    res.status(200).send(out);
  } catch (e) {
    logger.error("[feedInfocasas]", e);
    res.status(500).send("<?xml version=\"1.0\" encoding=\"UTF-8\" ?><xml></xml>");
  }
});

// =====================================================================
// CRM — Recordatorio de seguimiento de clientes.
// Corre lunes y jueves a las 10:00 (hora de Uruguay). Busca clientes activos
// sin contacto hace RECORDATORIO_DIAS o más y le avisa a cada agente
// (campanita + push FCM) cuántos tiene y quiénes son los más abandonados.
// Las consultas de los portales que nadie respondió van en un aviso aparte
// ("consultas sin responder"), que abre Clientes en la pestaña Consultas.
// Cerrados, perdidos y archivados no cuentan. Los clientes sin agente
// asignado (cargas viejas) se le avisan al admin.
// Mantener RECORDATORIO_DIAS igual a SEGUIMIENTO.diasAviso de clientes.html.
// =====================================================================
const RECORDATORIO_DIAS = 14; // umbral por defecto para etapas sin regla propia

// Umbral de silencio tolerado POR ETAPA — espejo del PULSO_ETAPA de clientes.html.
// No es lo mismo el silencio en "nuevo" (urge contactar) que en "cartera" (la
// propiedad ya está captada). El aviso salta cuando el silencio supera el umbral
// de la etapa. Nota: la excepción por visita futura agendada solo la aplica el
// front (acá no cargamos la agenda para mantener el scheduler liviano).
const UMBRAL_ETAPA = { nuevo: 1, contactado: 3, seguimiento: 3, visita: 5, negociacion: 5, tasacion: 5, cartera: 15, reservado: 15 };

// Consultas de los portales — espejo de estadoConsulta() de clientes.html.
// Las que entran solas (InfoCasas y los demás portales) esperan en la pestaña
// Consultas hasta que el agente decide: no son "clientes sin contacto". Tienen
// su propio aviso, "consultas sin responder", que lleva directo a esa pestaña.
// Mantener estas listas iguales a las de clientes.html.
const CQ_PORTALES = ["infocasas", "mercadolibre", "ml", "casasymas", "cym", "portal", "web", "lead"];
const CQ_AUTORES_SISTEMA = ["InfoCasas", "Mercado Libre", "Casas y Más", "Portal", "Sistema"];
const CQ_ETAPAS_DE_CLIENTE = ["visita", "negociacion", "cartera", "reservado", "cerrado"];
// Las recién llegadas ya tuvieron su aviso al entrar: el recordatorio es para
// las que quedaron esperando.
const CQ_HORAS_AVISO = 6;
function cqEntradaDeSistema(h) { return !!(h && (h.leadClave || CQ_AUTORES_SISTEMA.includes(h.autor))); }
// null: no es una consulta. "cliente": ya pasó a Clientes. "pendiente": nadie le
// respondió después de su última consulta. "contacto" o "descartada".
function estadoConsultaSrv(c, a) {
  if (!CQ_PORTALES.includes(String(c.source || "").toLowerCase())) return null;
  if (c.pasadoAClientes) return "cliente";
  let rs;
  if (a && a.total) rs = a.activas ? a.estado : (a.cerradas ? "cerrado" : (a.externas ? "externo" : (a.perdidas ? "perdido" : "nuevo")));
  else rs = c.etapa || "nuevo";
  if (CQ_ETAPAS_DE_CLIENTE.includes(rs)) return "cliente";
  const humano = [c.contactadoAt || "", c.lastNoteAt || "", c.ultimoContacto || "", (a && a.humanoTs) || "",
    c.pausadoEn || "", c.etapaAt || "", (c.descartada && c.descartada.at) || ""].sort().pop();
  const lead = (a && a.leadTs) || "";
  const volvio = !!(humano && lead && lead > humano);   // volvió a consultar después
  if ((c.descartada || c.archived || rs === "perdido" || rs === "externo") && !volvio) return "descartada";
  if (humano) return volvio ? "pendiente" : "contacto";
  return (c.etapa || c.situacion === "pausa" || !["nuevo", "singestion", "sinavance"].includes(rs)) ? "contacto" : "pendiente";
}
function cqHaceCuanto(horas) {
  if (horas < 24) return `hace ${Math.max(1, Math.round(horas))} h`;
  const d = Math.floor(horas / 24);
  return d === 1 ? "ayer" : `hace ${d} días`;
}

exports.recordatorioSeguimiento = onSchedule(
  { schedule: "0 10 * * 1,4", timeZone: "America/Montevideo" },
  async () => {
    const [cliSnap, gestSnap] = await Promise.all([
      db.collection("clients").get(),
      db.collection("gestiones").get(),
    ]);

    // Agregado por cliente — MISMO criterio que clientes.html: manda la gestión
    // ACTIVA más avanzada; la última actividad es lo último tocado en cualquiera.
    // Igual que en la pantalla: el dueño de una propiedad (propietario) está como
    // mínimo "En cartera" aunque su gestión haya quedado en "nuevo", y "cerró por
    // afuera" y "propiedad eliminada" también son terminales. Antes este aviso
    // contaba como "nuevo" a propietarios que Clientes mostraba "En cartera", y
    // les llegaba un "sin contacto" que en la pantalla no aparecía.
    const PRIORIDAD = ["nuevo", "contactado", "seguimiento", "visita", "negociacion", "cartera", "reservado"];
    const TERMINALES = ["cerrado", "perdido", "externo", "prop_eliminada"];
    const clientePorId = {};
    cliSnap.docs.forEach((d) => { clientePorId[d.id] = d.data(); });
    const agg = {};
    gestSnap.docs.forEach((d) => {
      const g = d.data();
      if (!g.clientId) return;
      const a = agg[g.clientId] || (agg[g.clientId] = { total: 0, activas: 0, estado: null, prio: -1, ts: "",
        cerradas: 0, perdidas: 0, externas: 0, leadTs: "", humanoTs: "" });
      a.total++;
      const ts = g.updatedAt || g.createdAt || "";
      if (ts > a.ts) a.ts = ts;
      // Del historial: cuándo consultó por última vez por un portal y cuándo hizo
      // algo una persona (lo que anota el sistema no cuenta como contacto).
      (g.historial || []).forEach((h) => {
        if (!h || !h.fecha) return;
        if (cqEntradaDeSistema(h)) {
          if ((h.leadClave || /^Consulta desde /.test(h.valor || "")) && h.fecha > a.leadTs) a.leadTs = h.fecha;
        } else if (h.fecha > a.humanoTs) a.humanoTs = h.fecha;
      });
      let e = g.estadoGestion || "nuevo";
      if (g.propertyId && rolGestionInferido(g, clientePorId[g.clientId]) === "propietario" &&
          PRIORIDAD.indexOf(e) >= 0 && PRIORIDAD.indexOf(e) < PRIORIDAD.indexOf("cartera")) e = "cartera";
      if (TERMINALES.includes(e)) {
        if (e === "cerrado") a.cerradas++;
        else if (e === "externo") a.externas++;
        else if (e === "perdido") a.perdidas++;
        return;
      }
      a.activas++;
      const p = PRIORIDAD.indexOf(e);
      if (p > a.prio) { a.prio = p; a.estado = e; }
    });

    const ahora = Date.now();
    const porAgente = {}; // uid -> [{ name, dias }]
    const consultasPorAgente = {}; // uid -> [{ name, horas }]
    // Un cliente puede estar en la cartera de VARIOS agentes: además del que lo
    // creó, los que se lo sumaron a su lista (campo 'enLista', que es donde el
    // CRM guarda los compartidos — ver esMio() en clientes.html).
    // Antes esto se quedaba con uno solo por cadena de respaldos, así que el
    // segundo agente nunca se enteraba de que su cliente estaba frío.
    const destinatariosDe = (c) => {
      const s = new Set();
      const dueno = c.createdBy || c.agentId || c.ownerId;
      if (dueno) s.add(dueno);
      if (Array.isArray(c.enLista)) c.enLista.forEach((x) => { if (x && x.uid) s.add(x.uid); });
      if (!s.size) s.add("__sin_agente__");
      return s;
    };
    cliSnap.docs.forEach((d) => {
      const c = d.data();
      const a = agg[d.id];
      // Consultas de los portales que todavía no pasaron a Clientes: van en su
      // propio aviso (solo las que nadie respondió) y no en el de seguimiento.
      const ec = estadoConsultaSrv(c, a);
      if (ec && ec !== "cliente") {
        if (ec !== "pendiente") return;
        const t = new Date((a && a.leadTs) || c.createdAt || "").getTime();
        const horas = isNaN(t) ? 0 : (ahora - t) / 3600000;
        if (horas < CQ_HORAS_AVISO) return;
        destinatariosDe(c).forEach((uid) => {
          (consultasPorAgente[uid] = consultasPorAgente[uid] || []).push({ name: c.name || "Sin nombre", horas });
        });
        return;
      }
      if (c.archived) return;
      let estado;
      if (a && a.total) {
        if (!a.activas) return; // todas las gestiones cerradas/perdidas: nada para recordar
        estado = a.estado;
      } else {
        // Sin gestiones: la etapa elegida a mano para el cliente ("etapa"); las
        // etapas viejas guardadas en "status" cuentan como "nuevo" (en la
        // pantalla figuran "Sin gestionar").
        const ETAPAS_CLIENTE = ["nuevo", "contactado", "seguimiento", "visita", "negociacion", "externo", "perdido"];
        estado = (c.etapa && ETAPAS_CLIENTE.includes(c.etapa)) ? c.etapa : (c.status || "nuevo");
        if (!c.etapa && PRIORIDAD.includes(estado)) estado = "nuevo";
        if (TERMINALES.includes(estado)) return;
      }
      // El eje SITUACIÓN manda: pausados, cerrados por afuera y perdidos no reciben
      // el aviso de "sin contacto" (los pausados tienen su propio recordatorio).
      const sit = c.situacion || "activo";
      if (sit !== "activo") return;
      // "Cartera" es etapa avanzada (la propiedad ya está captada): el silencio
      // ahí es normal, no abandono. Mantener igual a estadosSinAviso de clientes.html.
      if (estado === "cartera") return;
      const ts = [(a && a.ts) || "", c.updatedAt || "", c.createdAt || ""].sort().pop();
      const t = new Date(ts).getTime();
      const dias = isNaN(t) ? 9999 : Math.floor((ahora - t) / 86400000);
      const umbral = UMBRAL_ETAPA[estado] != null ? UMBRAL_ETAPA[estado] : RECORDATORIO_DIAS;
      if (dias < umbral) return;
      destinatariosDe(c).forEach((uid) => {
        (porAgente[uid] = porAgente[uid] || []).push({ name: c.name || "Sin nombre", dias });
      });
    });

    const adm = await getAdminUser();
    for (const uid of Object.keys(porAgente)) {
      const lista = porAgente[uid].sort((a, b) => b.dias - a.dias);
      let destino = null;
      if (uid === "__sin_agente__") {
        // Antes esto caía en el admin. El recordatorio de seguimiento es una tarea
        // del agente que atiende al cliente: mandárselo a la Dirección no hace que
        // alguien lo retome, solo llena la campanita de gente que no conoce.
        // Los huérfanos quedan en el log para poder asignarlos, no se avisan.
        logger.warn(`[recordatorioSeguimiento] ${lista.length} cliente(s) SIN AGENTE asignado: ${lista.map((x) => x.name).join(", ")}`);
        continue;
      } else {
        try {
          const uDoc = await db.doc(`users/${uid}`).get();
          if (uDoc.exists) destino = { uid: uDoc.id, fcmToken: uDoc.data().fcmToken };
        } catch (e) { /* sin perfil */ }
        // Agente sin perfil legible: se registra y se saltea. Antes se lo mandaba al
        // admin, que recibía recordatorios de clientes que no son suyos.
        if (!destino) {
          logger.warn(`[recordatorioSeguimiento] agente ${uid} sin perfil; ${lista.length} cliente(s) sin avisar.`);
          continue;
        }
      }
      if (!destino) continue;

      const nombres = lista.slice(0, 3).map((x) => x.name).join(", ");
      const extra = lista.length > 3 ? ` y ${lista.length - 3} más` : "";
      const texto = lista.length === 1
        ? `${nombres} lleva ${lista[0].dias} días sin contacto. Entrá a Clientes para retomarlo.`
        : `${lista.length} clientes están sin contacto para su etapa: ${nombres}${extra}. Entrá a Clientes para retomarlos.`;
      await crearNotificacion(
        destino,
        {
          type: "crm_seguimiento", userName: "Seguimiento", userPhoto: null, text: texto,
          // Los nombres y el conteo van aparte del texto para que la tarjeta pueda
          // resaltarlos en el titular en vez de dejarlos enterrados en la frase.
          clientes: lista.slice(0, 6).map((x) => x.name),
          cuantos: lista.length,
          diasMax: lista[0] ? lista[0].dias : 0,
        },
        { title: "📋 Clientes para recontactar", body: texto }
      );
      logger.info(`[recordatorioSeguimiento] aviso a ${uid}: ${lista.length} cliente(s) sin contacto.`);
    }

    // Consultas sin responder: aviso aparte, la que más espera primero. Lleva
    // directo a la pestaña Consultas.
    for (const uid of Object.keys(consultasPorAgente)) {
      const lista = consultasPorAgente[uid].sort((a, b) => b.horas - a.horas);
      if (uid === "__sin_agente__") {
        logger.warn(`[recordatorioSeguimiento] ${lista.length} consulta(s) sin responder SIN AGENTE: ${lista.map((x) => x.name).join(", ")}`);
        continue;
      }
      let destino = null;
      try {
        const uDoc = await db.doc(`users/${uid}`).get();
        if (uDoc.exists) destino = { uid: uDoc.id, fcmToken: uDoc.data().fcmToken };
      } catch (e) { /* sin perfil */ }
      if (!destino) {
        logger.warn(`[recordatorioSeguimiento] agente ${uid} sin perfil; ${lista.length} consulta(s) sin avisar.`);
        continue;
      }
      const nombres = lista.slice(0, 3).map((x) => x.name).join(", ");
      const extra = lista.length > 3 ? ` y ${lista.length - 3} más` : "";
      const texto = lista.length === 1
        ? `${nombres} consultó ${cqHaceCuanto(lista[0].horas)} y todavía no tiene respuesta. Escribile desde Clientes › Consultas.`
        : `${lista.length} consultas de los portales esperan respuesta: ${nombres}${extra}. Respondelas desde Clientes › Consultas.`;
      await crearNotificacion(
        destino,
        {
          type: "crm_consultas", userName: "Consultas", userPhoto: null, text: texto,
          clientes: lista.slice(0, 6).map((x) => x.name),
          cuantos: lista.length,
          url: "clientes.html?vista=consultas",
        },
        { title: "📥 Consultas sin responder", body: texto }
      );
      logger.info(`[recordatorioSeguimiento] aviso a ${uid}: ${lista.length} consulta(s) sin responder.`);
    }
  }
);

// =====================================================================
// CRM — Recordatorio de clientes EN PAUSA.
// Cada día revisa los pausados; a los que cumplieron MESES_PAUSA desde que se
// pausaron (o desde el último "posponer") les avisa al agente para decidir si
// retoma o pospone otros 3 meses. La decisión se toma en la app (menú del badge
// o banner). Mantener MESES_PAUSA igual al de clientes.html.
// =====================================================================
const MESES_PAUSA_FN = 3;

exports.recordatorioPausados = onSchedule(
  { schedule: "0 10 * * *", timeZone: "America/Montevideo" },
  async () => {
    const cliSnap = await db.collection("clients").get();
    const ahora = Date.now();
    const porAgente = {};
    cliSnap.docs.forEach((d) => {
      const c = d.data();
      if (c.archived || c.situacion !== "pausa") return;
      // "Despierta" si venció el snooze, o si pasaron 3 meses desde la pausa.
      let vencido;
      if (c.pausaSnoozeUntil) {
        vencido = new Date(c.pausaSnoozeUntil).getTime() <= ahora;
      } else {
        const ref = c.pausadoEn || c.updatedAt || "";
        const t = new Date(ref).getTime();
        vencido = !isNaN(t) && (ahora - t) >= MESES_PAUSA_FN * 30 * 86400000;
      }
      if (!vencido) return;
      const uid = c.createdBy || c.agentId || c.ownerId || "__sin_agente__";
      (porAgente[uid] = porAgente[uid] || []).push(c.name || "Sin nombre");
    });

    const adm = await getAdminUser();
    for (const uid of Object.keys(porAgente)) {
      const lista = porAgente[uid];
      let destino = null;
      // Mismo criterio que el recordatorio de seguimiento: el aviso es del agente
      // dueño del aviso pausado. Sin dueño identificable se registra y se saltea,
      // en vez de derivarlo a la Dirección, que no puede hacer nada con eso.
      if (uid === "__sin_agente__") {
        logger.warn(`[recordatorioPausados] ${lista.length} propiedad(es) pausadas SIN dueño identificable.`);
        continue;
      }
      try { const u = await db.doc(`users/${uid}`).get(); if (u.exists) destino = { uid: u.id, fcmToken: u.data().fcmToken }; } catch (e) { /* sin perfil */ }
      if (!destino) {
        logger.warn(`[recordatorioPausados] agente ${uid} sin perfil; ${lista.length} propiedad(es) sin avisar.`);
        continue;
      }
      if (!destino) continue;
      const nombres = lista.slice(0, 3).join(", ");
      const extra = lista.length > 3 ? ` y ${lista.length - 3} más` : "";
      const texto = lista.length === 1
        ? `${nombres} está en pausa desde hace ${MESES_PAUSA_FN} meses. ¿Lo retomás o lo dejás guardado otro tiempo?`
        : `${lista.length} clientes en pausa cumplieron ${MESES_PAUSA_FN} meses: ${nombres}${extra}. Revisá si conviene retomarlos.`;
      await crearNotificacion(
        destino,
        { type: "crm_pausa", userName: "Pausados", userPhoto: null, text: texto },
        { title: "⏸️ Clientes en pausa para revisar", body: texto }
      );
      logger.info(`[recordatorioPausados] aviso a ${uid}: ${lista.length} pausado(s).`);
    }
  }
);

// =====================================================================
// PROPIEDADES — Aviso de vencimiento de contratos de alquiler.
// Un alquiler es una pausa CON fecha: la propiedad salió del mercado pero vuelve
// al terminar el contrato. Cada día revisa los contratos vigentes y, cuando faltan
// 90 / 60 / 30 días para el fin, avisa (una vez por hito, sin repetir) al agente
// dueño. La propiedad NO se reactiva sola: el aviso es para que el agente hable con
// el propietario y decida (renovar / volver al mercado / archivar) desde la ficha.
// =====================================================================
const HITOS_VENCIMIENTO = [90, 60, 30];

exports.avisoVencimientoAlquiler = onSchedule(
  { schedule: "0 9 * * *", timeZone: "America/Montevideo" },
  async () => {
    const propsSnap = await db.collection("properties").get();
    const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
    const adm = await getAdminUser();

    for (const doc of propsSnap.docs) {
      const p = doc.data();
      if (p.status !== "rented" || !Array.isArray(p.contratos)) continue;
      const idx = p.contratos.findIndex((c) => c && c.vigente);
      if (idx < 0) continue;
      const c = p.contratos[idx];
      if (!c.fechaFin) continue;
      const fin = new Date(c.fechaFin); fin.setHours(0, 0, 0, 0);
      const dias = Math.round((fin - hoy) / 86400000);
      // Buscar el hito correspondiente: el mayor de {90,60,30} que ya se alcanzó
      // y todavía no se avisó. (dias<=90 && no avisado 90; etc.)
      const avisados = c.hitosAvisados || [];
      let hito = null;
      for (const h of HITOS_VENCIMIENTO) {
        if (dias <= h && avisados.indexOf(h) < 0) { hito = h; break; }
      }
      if (hito == null) continue;

      const ownerId = p.ownerId || null;
      let destino = null, ownerName = "";
      if (ownerId) {
        try { const u = await db.doc(`users/${ownerId}`).get(); if (u.exists) { ownerName = u.data().name || ""; destino = { uid: u.id, fcmToken: u.data().fcmToken }; } } catch (e) { /* sin perfil */ }
      }
      if (!destino) destino = adm;
      if (!destino) continue;

      const cuando = dias <= 0 ? "ya venció" : `vence en ${dias} día${dias === 1 ? "" : "s"}`;
      const texto = `El alquiler de "${p.title || "una propiedad"}" ${cuando} (fin de contrato ${c.fechaFin}). Contactá al propietario para confirmar si renueva o vuelve al mercado.`;
      await crearNotificacion(destino, {
        type: "vencimiento_alquiler",
        propertyId: doc.id,
        propertyTitle: p.title || "una propiedad",
        userName: "Vencimiento",
        userPhoto: null,
        text: texto,
      }, {
        title: "🏠 Alquiler por vencer",
        body: `${p.title || "Una propiedad"} — ${cuando}`,
      });

      // Marcar el hito como avisado para no repetirlo (persistir en el contrato).
      const nuevos = p.contratos.slice();
      nuevos[idx] = Object.assign({}, c, { hitosAvisados: avisados.concat([hito]) });
      await doc.ref.update({ contratos: nuevos });
      logger.info(`[avisoVencimientoAlquiler] ${doc.id}: hito ${hito}d (faltan ${dias}).`);
    }
  }
);

// =====================================================================
// Registro a prueba de fallos — garantía del lado del servidor.
// El cliente ya intenta crear users/{uid} al registrarse (con reintentos y
// rollback), pero puede fallar por caché de una versión vieja, cortes de red
// o timing de permisos, dejando cuentas en Authentication invisibles para el
// panel del admin. Este trigger corre en el servidor apenas se crea la cuenta
// de Auth: si a los pocos segundos el perfil no existe, lo crea como pendiente.
// La espera evita pisar la escritura del cliente (que trae más datos, como el
// WhatsApp) y también crear un doc para registros que el cliente revierte.
// =====================================================================
exports.crearPerfilAlRegistrarse = functionsV1.auth.user().onCreate(async (user) => {
  await new Promise((r) => setTimeout(r, 8000)); // le damos tiempo al cliente
  const ref = db.collection("users").doc(user.uid);
  const snap = await ref.get();
  if (snap.exists) return; // el cliente ya lo escribió: no tocar nada
  // ¿La cuenta sigue existiendo? Si el cliente hizo rollback, no crear huérfanos.
  try { await admin.auth().getUser(user.uid); } catch (e) { return; }
  const esAdmin = (user.email || "").toLowerCase() === ADMIN_EMAIL;
  await ref.set({
    uid: user.uid,
    email: user.email || "",
    name: user.displayName || (user.email ? user.email.split("@")[0] : "Usuario"),
    whatsapp: "",
    status: esAdmin ? "approved" : "pending",
    // Mismo rango de alta que escribe el navegador. Sin esto, el perfil creado
    // por este respaldo quedaba SIN rango y el agente no entraba en ninguna
    // regla por rango: invisible para todo el sistema de permisos.
    rank: esAdmin ? "ceo" : "asesor_junior",
    createdAt: new Date().toISOString(),
    creadoPorServidor: true
  });
  logger.info(`[crearPerfilAlRegistrarse] perfil creado en el servidor para ${user.email}`);
});

// Si la cuenta de Auth se borra (rollback del registro o borrado desde la
// consola), el perfil de Firestore se va con ella: sin cuenta no hay login,
// y un perfil suelto solo genera confusión en el panel.
exports.limpiarPerfilAlBorrarse = functionsV1.auth.user().onDelete(async (user) => {
  try {
    await db.collection("users").doc(user.uid).delete();
    logger.info(`[limpiarPerfilAlBorrarse] perfil eliminado para ${user.email || user.uid}`);
  } catch (e) { /* si no existía, no hay nada que limpiar */ }
});

// =====================================================================
// CRM ⇄ Propiedad — cerrar la gestión finaliza la propiedad.
// Hasta ahora, cerrar una gestión en el CRM no tocaba la propiedad: quedaba
// "available", seguía publicada en la web y en el feed de InfoCasas. Este
// trigger sincroniza: gestión CERRADA => propiedad Vendida/Alquilada (según
// sea venta o alquiler), lo que la saca del feed en la próxima lectura.
// Si la gestión se reabre, revierte SOLO si fue este trigger quien la marcó
// (flag finalizadaPorGestion): nunca pisa una decisión del admin ni del
// Mapa de cierres, que sigue siendo el flujo de comisiones de siempre.
// =====================================================================
// ¿Qué es el cliente respecto a la propiedad de esta gestión? Si la gestión no
// lo dice (legado), se infiere por el ORIGEN del cliente: los que entraron solos
// por portales/web/contratos son interesados; los cargados a mano por la agencia
// son, por regla de la casa, propietarios (así se construye la cartera).
function rolGestionInferido(g, cliente) {
  if (g && (g.rol === "propietario" || g.rol === "interesado")) return g.rol;
  const src = ((cliente && cliente.source) || "").toLowerCase();
  if (["infocasas", "ml", "mercadolibre", "web", "inquilino", "lead"].includes(src)) return "interesado";
  return "propietario";
}

// Estados en los que la propiedad sigue "en juego": publicada, reservada o en
// camino a publicarse. Una gestión de PROPIETARIO que termina sin la agencia
// (cerró por afuera / perdido) no puede dejarla en ninguno de estos.
const ESTADOS_PROP_EN_JUEGO = ["available", "reserved", "tasacion", "tasado"];
// Motivos que pone este mismo circuito (no un pedido de baja manual de un agente).
const MOTIVOS_BAJA_DE_GESTION = ["cerro_externo", "propietario_perdido"];

// ¿La venta o el alquiler los hizo la agencia? Hay un cierre en el Mapa de cierres
// (confirmado o por confirmar), o la cerró OTRA gestión que sigue Cerrada (el
// comprador). Entonces "Vendida" o "Alquilada" es verdad, aunque el dueño figure
// Cerró por afuera o Perdido. Si no (la marcaron a mano, o es un dato de antes), no
// fue una operación de la agencia. Es la misma regla que usa Clientes para avisar.
async function operacionDeLaAgencia(tx, p, gestionId) {
  if (p.cierreConfirmado === true || cierreObjeto(p.cierre)) return true;
  const f = p.finalizadaPorGestion;
  if (!f || !f.gestionId || f.gestionId === gestionId) return false;
  const gs = await tx.get(db.collection("gestiones").doc(f.gestionId));
  return gs.exists && (gs.data().estadoGestion || "") === "cerrado";
}

// La agencia perdió al propietario (gestión perdida, cerró por afuera o perdido a
// nivel cliente): su propiedad NO puede seguir publicada sin permiso, pero nada se
// baja solo. Se le manda al admin una confirmación con botones (campanita + push);
// hasta que él decida, la propiedad se mantiene ("lo publicado se asume con permiso").
// El flag despubPendiente evita duplicar el pedido si varios eventos coinciden.
// 'solicitante' es el agente que marcó al propietario (perdido / cerró por afuera):
// Dirección necesita saber a quién preguntarle antes de despublicar.
async function pedirConfirmacionDespublicar(propId, quienNombre, motivoTexto, tipoTerminal, solicitante, gestionId) {
  const ref = db.collection("properties").doc(propId);
  const gref = gestionId ? db.collection("gestiones").doc(gestionId) : null;
  // PRIMERO la propiedad sale de circulación y DESPUÉS se avisa. Va en una
  // transacción que vuelve a leer la gestión: si mientras tanto la reactivaron
  // (la marcaron "Cerró por afuera" y enseguida "En cartera"), no se toca nada.
  // Antes se avisaba primero y se escribía al final, y en ese hueco la propiedad
  // podía quedar fuera de circulación con la gestión ya activa.
  const r = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    if (gref) {
      const gs = await tx.get(gref);
      const e = gs.exists ? (gs.data().estadoGestion || "nuevo") : null;
      if (e !== "externo" && e !== "perdido") return null;
    }
    const p = snap.data();
    const st = p.status || "available";
    // Vendida o Alquilada SIN la agencia: el dueño cerró por afuera (o se perdió) y
    // alguien la había marcado a mano. Quedaba "Vendida", que es una operación de la
    // agencia. Pasa a Dada de baja sin preguntarle a Dirección: ya estaba fuera de la
    // web y de los portales, así que no se despublica nada.
    if (st === "sold" || st === "rented") {
      if (await operacionDeLaAgencia(tx, p, gestionId)) return { agencia: true, st };
      const ahora = new Date().toISOString();
      const borrar = admin.firestore.FieldValue.delete();
      const upd = {
        status: "archived", archivedAt: ahora, updatedAt: ahora, statusPrevioBaja: st,
        motivoBaja: tipoTerminal === "externo" ? "cerro_externo" : "propietario_perdido",
        motivoBajaTexto: tipoTerminal === "externo" ? "Cerró por afuera de la agencia" : "Propietario perdido",
        despubResolucion: { resultado: "despublicada", por: solicitante || "Sistema", at: ahora, motivo: "sin_operacion_de_la_agencia" },
        // Lo que solo tiene sentido en una venta o un alquiler de la agencia.
        finalizadaPorGestion: borrar, contratoPendiente: borrar, contratoPendienteGestion: borrar, reservadaPorGestion: borrar,
      };
      if (p.despubPendiente === true) { upd.despubPendiente = borrar; upd.statusPrevioDespub = borrar; }
      tx.update(ref, upd);
      return { archivada: true, st };
    }
    // Ya salió del mercado (dada de baja o ya cerrada por afuera). Antes solo se
    // miraban Disponible y Reservada: una propiedad en tasación quedaba "Pendiente
    // de tasación" con el propietario perdido.
    if (!ESTADOS_PROP_EN_JUEGO.includes(st)) return null;
    const upd = { status: "cerrado_externo", updatedAt: new Date().toISOString() };
    if (tipoTerminal === "externo") { upd.motivoBaja = "cerro_externo"; upd.motivoBajaTexto = "Cerró por afuera de la agencia"; }
    else { upd.motivoBaja = "propietario_perdido"; upd.motivoBajaTexto = "Propietario perdido"; }
    // Qué gestión la sacó de circulación: solo esa la devuelve al reactivarse, y
    // es la que vuelve a "En cartera" si Dirección decide mantenerla.
    upd.despubGestionId = gestionId || admin.firestore.FieldValue.delete();
    const yaPendiente = p.despubPendiente === true;
    if (!yaPendiente) { upd.despubPendiente = true; upd.statusPrevioDespub = st; }
    else if (!p.statusPrevioDespub) upd.statusPrevioDespub = st;
    tx.update(ref, upd);
    // Si ya había un pedido esperando del mismo circuito, no se repite el aviso.
    // Si el que esperaba era un pedido de baja manual, sí se avisa: Dirección
    // tiene que saber que ahora además el propietario cerró por afuera o se perdió.
    return { p, st, avisar: !yaPendiente || !!p.bajaSolicitadaUid };
  });
  if (!r) return;
  if (r.agencia) {
    logger.info(`[despublicar?] ${propId}: figura ${r.st} por una operación de la agencia; no se toca (${motivoTexto}).`);
    return;
  }
  if (r.archivada) {
    await registrarLog(propId, "Dada de baja", true, `${quienNombre} (propietario) ${motivoTexto}; figuraba ${r.st === "rented" ? "Alquilada" : "Vendida"} sin una operación de la agencia${solicitante ? ` · lo marcó ${solicitante}` : ""}`);
    logger.info(`[dada de baja] ${propId}: figuraba ${r.st} sin operación de la agencia (${motivoTexto}).`);
    return;
  }
  if (!r.avisar) {
    logger.info(`[despublicar?] ${propId}: ya había un pedido esperando; pasa a cerrado_externo (${motivoTexto}).`);
    return;
  }
  const p = r.p, st = r.st;
  const enTasacion = st === "tasacion" || st === "tasado";
  const texto = `${quienNombre} (propietario) ${motivoTexto}. Su propiedad "${p.title || "sin título"}" ${enTasacion ? "estaba en tasación" : "sigue publicada"}: confirmá si hay que ${enTasacion ? "darla de baja" : "despublicarla"} o mantenerla.${solicitante ? ` Lo marcó ${solicitante}.` : ""}`;
  // La propiedad ya salió de circulación aunque el aviso falle (queda "baja
  // pendiente" a la vista): nunca "Cerró por afuera" con la propiedad Disponible.
  try {
    await notificarDireccion({
      type: "despublicar_confirmar",
      propertyId: propId,
      propertyTitle: p.title || "una propiedad",
      userName: "Despublicar",
      userPhoto: null,
      text: texto,
      // Campos sueltos para que la campanita arme la tarjeta sin tener que leer el texto.
      solicitadoPor: solicitante || null,
      propietarioNombre: quienNombre,
      motivoTipo: tipoTerminal === "externo" ? "externo" : "perdido",
    }, {
      title: "🏠 Confirmá una despublicación",
      body: `${p.title || "Una propiedad"} — el propietario ${motivoTexto}${solicitante ? ` (lo marcó ${solicitante})` : ""}`,
    });
  } catch (e) { logger.error(`[despublicar?] ${propId}: no se pudo avisar a Dirección:`, e.message); }
  logger.info(`[despublicar?] ${propId}: pedido de confirmación a Dirección (${motivoTexto}).`);
}

// Dirección decidió MANTENER publicada una propiedad cuyo propietario había
// cerrado por afuera o figuraba perdido: entonces el propietario sigue con la
// agencia y su gestión vuelve a "En cartera". Sin esto quedaba la contradicción
// que se veía en Clientes: avance "Cerró por afuera" con la propiedad Disponible.
async function reactivarGestionesPropietario(propId, por, gestionId) {
  // Si se sabe qué gestión la sacó de circulación, vuelve SOLO esa (no una gestión
  // vieja de un dueño anterior que quedó "perdido" en la historia). Los pedidos
  // de antes de este cambio no lo guardaban: ahí vuelven las del propietario.
  const docs = [];
  if (gestionId) {
    const d = await db.collection("gestiones").doc(gestionId).get();
    if (d.exists) docs.push({ id: d.id, data: () => d.data(), ref: db.collection("gestiones").doc(gestionId) });
  } else {
    const gs = await db.collection("gestiones").where("propertyId", "==", propId).get();
    gs.docs.forEach((x) => docs.push(x));
  }
  const ahora = new Date().toISOString();
  for (const gd of docs) {
    const g = gd.data();
    if (g.propertyId !== propId) continue;
    if (g.estadoGestion !== "externo" && g.estadoGestion !== "perdido") continue;
    let cliente = null;
    try { if (g.clientId) { const cd = await db.doc(`clients/${g.clientId}`).get(); if (cd.exists) cliente = cd.data(); } } catch (e) { /* sin datos del cliente */ }
    if (rolGestionInferido(g, cliente) !== "propietario") continue;
    await gd.ref.update({
      estadoGestion: "cartera",
      updatedAt: ahora,
      historial: admin.firestore.FieldValue.arrayUnion({
        tipo: "avance", valor: "En cartera", autor: por ? `${por} (Dirección)` : "Dirección", fecha: ahora,
        nota: "Dirección decidió mantener la propiedad publicada",
      }),
    });
    logger.info(`[mantener publicada] ${propId}: la gestión ${gd.id} vuelve a En cartera.`);
  }
}

// Quién cambió la etapa de la gestión. Los triggers de Firestore no traen el usuario,
// pero el CRM escribe el avance en el historial (con su autor) en la MISMA escritura
// que cambia la etapa: la entrada que aparece recién es la de este cambio. Si no hay
// entrada nueva (se guardó desde el modal de edición), se usa estadoPor.
function autorCambioGestion(antes, ahora) {
  const clave = (h) => `${h.tipo}|${h.fecha}|${h.autor}|${h.valor}`;
  const previas = new Set((antes.historial || []).filter(Boolean).map(clave));
  const nuevas = (ahora.historial || []).filter((h) => h && h.autor && !previas.has(clave(h)));
  const ult = nuevas.filter((h) => h.tipo === "avance").pop() || nuevas.pop();
  return (ult && ult.autor) || ahora.estadoPor || null;
}

exports.sincronizarPropiedadAlCerrarGestion = onDocumentUpdated("gestiones/{gid}", async (event) => {
  const antes = (event.data.before && event.data.before.data()) || {};
  const ahora = (event.data.after && event.data.after.data()) || {};
  const estAntes = antes.estadoGestion || "nuevo";
  const estAhora = ahora.estadoGestion || "nuevo";
  // "Volver a sincronizar": el CRM agrega al historial una entrada de tipo
  // "sincronizar" cuando ve que la gestión y su propiedad no coinciden (datos de
  // antes de este arreglo). Se vuelve a aplicar la regla del estado ACTUAL, sin
  // tener que cambiar la etapa de ida y vuelta.
  const claveH = (h) => `${h.tipo}|${h.fecha}|${h.autor}|${h.valor}`;
  const previasH = new Set((antes.historial || []).filter(Boolean).map(claveH));
  const resincronizar = (ahora.historial || []).some((h) => h && h.tipo === "sincronizar" && !previasH.has(claveH(h)));
  // Corregir el ROL también cambia las reglas (el dueño saca la propiedad de
  // circulación al perderse; el interesado no): se vuelven a aplicar.
  const cambioRol = (antes.rol || null) !== (ahora.rol || null);
  if (estAntes === estAhora && !resincronizar && !cambioRol) return; // cambió otra cosa (una nota, etc.)
  const pid = ahora.propertyId;
  if (!pid) return;
  const gid = event.params.gid;
  const ref = db.collection("properties").doc(pid);
  const snap = await ref.get();
  if (!snap.exists) return;
  let p = snap.data();
  const borrar = () => admin.firestore.FieldValue.delete();
  const ya = () => new Date().toISOString();
  const quien = autorCambioGestion(antes, ahora);
  // El rol (y el cliente) se leen una sola vez y solo si hacen falta.
  let _cliente, _rol = null;
  const rol = async () => {
    if (_rol) return _rol;
    _cliente = null;
    try {
      if (ahora.clientId) { const cd = await db.doc(`clients/${ahora.clientId}`).get(); if (cd.exists) _cliente = cd.data(); }
    } catch (e) { /* sin datos del cliente */ }
    _rol = rolGestionInferido(ahora, _cliente);
    return _rol;
  };
  // ¿El pedido de despublicación que está esperando lo generó este circuito (y no
  // un pedido de baja que hizo un agente a mano, que sigue su propio camino)?
  const pedidoDeGestion = (x) => x.despubPendiente === true && !x.bajaSolicitadaUid;
  const porGestion = (x) => MOTIVOS_BAJA_DE_GESTION.includes(x.motivoBaja);

  // Devuelve la propiedad a su estado anterior si ESTA gestión la había sacado de
  // circulación, y da por resuelto el pedido a Dirección. Si la sacó otra gestión
  // (otro dueño de la misma propiedad), no se toca. Si Dirección ya la dio de
  // baja (archivada), tampoco: no se vuelve a publicar sola.
  const restaurar = async () => {
    if (p.despubGestionId && p.despubGestionId !== gid) return;
    // Pedidos de antes de este cambio (sin despubGestionId): solo un propietario
    // (o una gestión a la que le acaban de corregir el rol) puede haberla sacado.
    if (!p.despubGestionId && !cambioRol && (await rol()) !== "propietario") return;
    const resolucion = { resultado: "mantenida", por: quien || "Agente", at: ya(), motivo: "gestion_reabierta" };
    if (p.status === "cerrado_externo" && (porGestion(p) || pedidoDeGestion(p))) {
      const previo = ESTADOS_PROP_EN_JUEGO.includes(p.statusPrevioDespub) ? p.statusPrevioDespub : "available";
      const upd = { status: previo, motivoBaja: borrar(), motivoBajaTexto: borrar(), despubGestionId: borrar(), updatedAt: ya() };
      // Un pedido de baja que hizo un agente a mano sigue esperando a Dirección.
      if (pedidoDeGestion(p)) Object.assign(upd, { despubPendiente: borrar(), statusPrevioDespub: borrar(), despubResolucion: resolucion });
      await ref.update(upd);
      logger.info(`[gestión reactivada] Propiedad ${pid} -> ${previo}.`);
    } else if (pedidoDeGestion(p) && ESTADOS_PROP_EN_JUEGO.includes(p.status || "available")) {
      // La propiedad ya estaba otra vez en juego, pero quedó colgado el pedido de
      // despublicación: Dirección seguía viendo "¿Despublicar?" de un propietario
      // que sigue con la agencia.
      await ref.update({
        despubPendiente: borrar(), statusPrevioDespub: borrar(), motivoBaja: borrar(), motivoBajaTexto: borrar(),
        despubGestionId: borrar(), despubResolucion: resolucion, updatedAt: ya(),
      });
      logger.info(`[gestión reactivada] Propiedad ${pid}: se cierra el pedido de despublicación que había quedado.`);
    }
  };

  // (1) Salió de "Cerrado": se revierte SOLO lo que este trigger había marcado.
  //     Si vuelve a "Reservado" (la Dirección deshizo el cierre pero la seña sigue
  //     en pie), la propiedad queda Reservada, no Disponible.
  //     Excepción: el DUEÑO que pasa de Cerrado a Cerró por afuera o Perdido. La
  //     venta no fue de la agencia, y la propiedad no vuelve a Disponible (se
  //     republicaba en los portales un instante): la regla (3) la deja como
  //     corresponde (Dada de baja, o como está si la operación sí fue de la agencia).
  if (estAntes === "cerrado" && estAhora !== "cerrado") {
    const f = p.finalizadaPorGestion;
    const duenioSeVa = (estAhora === "externo" || estAhora === "perdido") && (await rol()) === "propietario";
    if (!duenioSeVa && f && f.gestionId === gid && (p.status === "sold" || p.status === "rented")) {
      const aReserva = estAhora === "reservado";
      const nuevo = aReserva ? "reserved" : "available";
      await ref.update({
        status: nuevo,
        finalizadaPorGestion: borrar(),
        contratoPendiente: borrar(),
        contratoPendienteGestion: borrar(),
        reservadaPorGestion: aReserva ? { gestionId: gid, fecha: ya() } : borrar(),
        updatedAt: ya(),
      });
      logger.info(`[gestión reabierta] Propiedad ${pid} -> ${nuevo}.`);
      p = Object.assign({}, p, { status: nuevo });
      delete p.finalizadaPorGestion;
      if (aReserva) return;
    }
  }

  // (1b) RESERVADO: el cliente dejó la seña. La propiedad pasa a Reservada (en
  //      Mercado Libre el aviso se PAUSA, no se finaliza: si la reserva se cae,
  //      vuelve a estar activo sin pagar una publicación nueva) y queda anotado qué
  //      gestión la reservó. A Cerrado la pasa la Dirección al confirmar la firma en
  //      el Mapa de cierres (ver sincronizarCierresPropiedad).
  if (estAhora === "reservado") {
    if (estAntes === "reservado" && !resincronizar && !cambioRol) return;
    const st = p.status || "available";
    if (st === "reserved") {
      if (!p.reservadaPorGestion || p.reservadaPorGestion.gestionId !== gid) {
        await ref.update({ reservadaPorGestion: { gestionId: gid, fecha: ya() }, updatedAt: ya() });
        logger.info(`[gestión reservada] Propiedad ${pid}: ya estaba Reservada, queda a nombre de la gestión ${gid}.`);
      }
      return;
    }
    const enLimboR = st === "cerrado_externo" && (pedidoDeGestion(p) || porGestion(p));
    // Vendida, alquilada o dada de baja: un estado ya definido se respeta.
    if (!["available", "tasacion", "tasado"].includes(st) && !enLimboR) return;
    const upd = { status: "reserved", reservadaPorGestion: { gestionId: gid, fecha: ya() }, updatedAt: ya() };
    if (enLimboR) {
      // Se iba a dar de baja y al final se reservó con la agencia: el pedido queda sin objeto.
      Object.assign(upd, {
        despubPendiente: borrar(), statusPrevioDespub: borrar(), motivoBaja: borrar(), motivoBajaTexto: borrar(), despubGestionId: borrar(),
        despubResolucion: { resultado: "mantenida", por: quien || "Agente", at: ya(), motivo: "gestion_reservada" },
      });
    }
    await ref.update(upd);
    logger.info(`[gestión reservada] Propiedad ${pid} -> reserved.`);
    return;
  }

  // (1c) Salió de "Reservado" sin llegar a Cerrado: se cayó la reserva. Vuelve a
  //      Disponible (solo si la reservó ESTA gestión y la firma no está confirmada),
  //      y la reserva cargada en el mapa se borra: sincronizarCierresPropiedad la
  //      guarda en reservasCaidas y le avisa a la Dirección.
  if (estAntes === "reservado" && estAhora !== "cerrado") {
    const r = p.reservadaPorGestion;
    if (p.status === "reserved" && p.cierreConfirmado !== true && (!r || r.gestionId === gid)) {
      const upd = { status: "available", reservadaPorGestion: borrar(), updatedAt: ya() };
      if (p.cierre) upd.cierre = borrar();
      await ref.update(upd);
      logger.info(`[reserva caída] Propiedad ${pid} -> available (la gestión ${gid} pasó a ${estAhora}).`);
      p = Object.assign({}, p, { status: "available" });
      delete p.reservadaPorGestion;
      delete p.cierre;
    }
    // Sigue: si pasó a Perdido o Cerró por afuera, corren las reglas de abajo.
  }

  // (2) Cerrado con la agencia: la propiedad pasa a Vendida / Alquilada.
  if (estAhora === "cerrado") {
    if (estAntes === "cerrado" && !resincronizar) return;   // solo se corrigió el rol
    // Solo si estaba disponible o reservada: un estado ya definido (vendida por el
    // Mapa de cierres, en tasación, etc.) se respeta. Excepción: si había salido de
    // circulación por este mismo circuito (se había marcado perdido o cerró por
    // afuera y al final se cerró con la agencia), el cierre manda.
    const enLimbo = p.status === "cerrado_externo" && (pedidoDeGestion(p) || porGestion(p));
    if (!enLimbo && p.status && p.status !== "available" && p.status !== "reserved") return;
    const esAlquiler = p.type === "rent";
    const nuevoEstado = esAlquiler ? "rented" : "sold";
    const upd = {
      status: nuevoEstado,
      finalizadaPorGestion: { gestionId: gid, fecha: ya() },
      // La reserva terminó en firma: ya no hay nada que devolver si "se cae".
      reservadaPorGestion: borrar(),
      updatedAt: ya(),
    };
    // Alquiler = pausa con fecha. Si todavía no tiene un contrato vigente cargado,
    // marcamos contratoPendiente: el front pedirá fecha de fin e inquilino. La venta
    // no lleva contrato (es terminal de verdad).
    if (esAlquiler) {
      const hayVigente = Array.isArray(p.contratos) && p.contratos.some((c) => c && c.vigente);
      if (!hayVigente) {
        upd.contratoPendiente = true;
        upd.contratoPendienteGestion = gid; // para vincular el inquilino
      }
    }
    if (enLimbo) {
      // Vendida o alquilada: cualquier pedido de baja que esperaba quedó sin objeto.
      Object.assign(upd, {
        despubPendiente: borrar(), statusPrevioDespub: borrar(), motivoBaja: borrar(), motivoBajaTexto: borrar(), despubGestionId: borrar(),
        bajaSolicitadaUid: borrar(), bajaSolicitadaPor: borrar(), bajaSolicitadaAt: borrar(), bajaSolicitadaMotivo: borrar(),
        despubResolucion: { resultado: "resuelta", por: quien || "Agente", at: ya(), motivo: "gestion_cerrada" },
      });
    }
    await ref.update(upd);
    logger.info(`[gestión cerrada] Propiedad ${pid} -> ${nuevoEstado}${upd.contratoPendiente ? " (contrato pendiente)" : ""}.`);
    return;
  }

  // (3) Perdido o cerró por afuera. Según el ROL del cliente:
  //  - Propietario: se perdió la captación / cerró sin la agencia -> la propiedad
  //    sale de circulación y Dirección confirma la baja de los portales.
  //  - Interesado: no toca la propiedad (perder un candidato no la baja). Si antes
  //    figuraba como dueño y la había sacado de circulación, vuelve a como estaba.
  if (estAhora === "perdido" || estAhora === "externo") {
    if (await rol() === "propietario") {
      const motivo = estAhora === "externo" ? "cerró la operación por afuera" : "se marcó como perdido";
      await pedirConfirmacionDespublicar(pid, (_cliente && _cliente.name) || ahora.clientName || "El propietario", motivo, estAhora, quien, gid);
    } else if (cambioRol || resincronizar) {
      await restaurar();
    }
    return;
  }
  if (estAhora === "prop_eliminada") return;

  // (4) La gestión está ACTIVA. Si venía de "perdido" / "cerró por afuera" (o se pidió
  // resincronizar, o se corrigió el rol) y la propiedad había salido de circulación
  // por esta gestión, vuelve a su estado anterior: una gestión activa nunca queda
  // con la propiedad "Cerró por afuera".
  if (estAntes === "perdido" || estAntes === "externo" || resincronizar || cambioRol) await restaurar();
});

// =====================================================================
// El DUEÑO sigue a su propiedad (avance del propietario ⇄ estado de la propiedad)
// 01/12/2026 — "Alquilada pero En cartera": la propiedad la alquiló la agencia
// (la gestión de la inquilina quedó Cerrada), pero la gestión del propietario
// seguía En cartera, o volvía a En cartera después de cerrarla. Nada unía el
// avance del dueño con el estado de su propiedad: solo la confirmación de la
// firma en el Mapa de cierres lo cerraba. Ahora, cada vez que la propiedad cambia:
//  - pasa a Vendida o Alquilada por una operación de la agencia (firma confirmada
//    en el mapa, o la cerró otra gestión que sigue Cerrada): el propietario que
//    seguía En cartera o Reservado pasa a Cerrado.
//  - vuelve al mercado (Disponible, Reservada, en tasación) después de estar
//    Vendida o Alquilada (terminó el alquiler, se cayó la operación): el
//    propietario Cerrado vuelve a En cartera.
// Perdido y Cerró por afuera no se tocan: esos los maneja su propio circuito.
// =====================================================================
const ETAPAS_TERMINALES_GESTION = ["cerrado", "externo", "perdido", "prop_eliminada"];

// ¿La venta o el alquiler son de la agencia y ya están firmes? (firma confirmada en
// el mapa, o la cerró una gestión que sigue Cerrada). Un cierre que espera la
// confirmación de la Dirección todavía no cierra al dueño.
async function operacionFirmeDeLaAgencia(p) {
  if (p.cierreConfirmado === true) return true;
  const f = p.finalizadaPorGestion;
  if (!f || !f.gestionId) return false;
  const gs = await db.collection("gestiones").doc(f.gestionId).get();
  return gs.exists && (gs.data().estadoGestion || "") === "cerrado";
}

// Pone al día las gestiones de PROPIETARIO de una propiedad según su estado actual.
// soloAlquiler: al volver al mercado, reabrir solo si es un alquiler (lo usa el
// repaso diario, que no sabe de dónde venía la propiedad: una venta Cerrada con la
// propiedad Disponible puede ser un cierre viejo, y eso lo decide una persona).
async function alinearDueniosConPropiedad(pid, p, { volvioAlMercado = false, soloAlquiler = false, motivo = "" } = {}) {
  const st = p.status || "available";
  const vendida = st === "sold" || st === "rented";
  const enJuego = ESTADOS_PROP_EN_JUEGO.includes(st);
  if (!vendida && !(enJuego && volvioAlMercado)) return 0;
  if (enJuego && soloAlquiler && p.type !== "rent") return 0;
  if (vendida && !(await operacionFirmeDeLaAgencia(p))) return 0;
  const gs = await db.collection("gestiones").where("propertyId", "==", pid).get();
  const ahora = new Date().toISOString();
  const txtSt = st === "rented" ? "Alquilada" : st === "sold" ? "Vendida" : st === "reserved" ? "Reservada" : "Disponible";
  let n = 0;
  for (const d of gs.docs) {
    const g = d.data() || {};
    const est = g.estadoGestion || "nuevo";
    let nuevo = null;
    if (vendida && !ETAPAS_TERMINALES_GESTION.includes(est)) nuevo = "cerrado";
    else if (enJuego && est === "cerrado") nuevo = "cartera";
    if (!nuevo) continue;
    let cliente = null;
    try { if (g.clientId) { const cd = await db.doc(`clients/${g.clientId}`).get(); if (cd.exists) cliente = cd.data(); } } catch (e) { /* sin datos del cliente */ }
    if (rolGestionInferido(g, cliente) !== "propietario") continue;
    await d.ref.update({
      estadoGestion: nuevo,
      updatedAt: ahora,
      historial: admin.firestore.FieldValue.arrayUnion({
        tipo: "avance", valor: nuevo === "cerrado" ? "Cerrado" : "En cartera", autor: "Sistema", fecha: ahora,
        nota: motivo || (nuevo === "cerrado"
          ? `La propiedad figura ${txtSt} por una operación de la agencia`
          : `La propiedad volvió a estar ${txtSt}`),
      }),
    });
    n++;
    logger.info(`[dueño ⇄ propiedad] ${pid} (${st}): gestión ${d.id} ${est} -> ${nuevo}.`);
  }
  return n;
}

// Parte de alCambiarPropiedad: solo cuando cambia el estado (o se confirma la firma).
const sincronizarDuenioConPropiedad = async (event) => {
  const before = event.data.before.data() || {};
  const after = event.data.after.data();
  if (!after) return;
  const stA = before.status || "available", stD = after.status || "available";
  const confirmoFirma = before.cierreConfirmado !== true && after.cierreConfirmado === true;
  if (stA === stD && !confirmoFirma) return;
  const veniaVendida = stA === "sold" || stA === "rented";
  await alinearDueniosConPropiedad(event.params.id, after, { volvioAlMercado: veniaVendida });
};

// Repaso diario: corrige lo que quedó desparejo de antes (o si un evento se perdió).
async function repasarDueniosYPropiedades() {
  const snap = await db.collection("properties").where("status", "in", ["sold", "rented", "available", "reserved"]).get();
  let n = 0;
  for (const d of snap.docs) {
    try { n += await alinearDueniosConPropiedad(d.id, d.data() || {}, { volvioAlMercado: true, soloAlquiler: true, motivo: "Puesta al día con el estado de la propiedad" }); }
    catch (e) { logger.warn(`repasoDueniosYPropiedades ${d.id}:`, e.message); }
  }
  logger.info(`[repaso dueño ⇄ propiedad] ${n} gestión(es) puestas al día.`);
  return n;
}
exports.repasoDueniosYPropiedades = onSchedule(
  { schedule: "35 5 * * *", timeZone: "America/Montevideo", timeoutSeconds: 540, memory: "512MiB" },
  async () => { await repasarDueniosYPropiedades(); },
);

// =====================================================================
// El CLIENTE (no una gestión puntual) se marcó "cerró por afuera" o "perdido".
// Si es propietario de propiedades que siguen en el mercado, cada una necesita
// la confirmación del admin para despublicarse. Caso típico: "alquilada por su
// dueña" — la operación pasó por afuera y el aviso quedó colgado publicado.
// =====================================================================
exports.avisoDespublicarPorCliente = onDocumentUpdated("clients/{cid}", async (event) => {
  const before = (event.data.before && event.data.before.data()) || {};
  const after = (event.data.after && event.data.after.data()) || {};
  const sitAntes = before.situacion || "activo";
  const sitAhora = after.situacion || "activo";
  if (sitAhora === sitAntes) return;
  if (sitAhora !== "externo" && sitAhora !== "perdido") return;
  const motivo = sitAhora === "externo" ? "cerró por afuera" : "se marcó como perdido";
  const gs = await db.collection("gestiones").where("clientId", "==", event.params.cid).get();
  for (const gd of gs.docs) {
    const g = gd.data();
    if (!g.propertyId) continue;
    if (rolGestionInferido(g, after) !== "propietario") continue;
    await pedirConfirmacionDespublicar(g.propertyId, after.name || g.clientName || "El propietario", motivo, (sitAhora === "externo" ? "externo" : "perdido"), after.situacionPor || null);
  }
});

// =====================================================================
// LEADS DE INFOCASAS -> CRM
// El CRM no tiene de dónde LEER las consultas de InfoCasas (su API de integración
// no documenta una ruta para eso): las manda él, una por una, a esta dirección.
// Si no las manda (o las manda mal), acá no llega nada.
// InfoCasas debe configurar el envío de leads a:
//   https://us-central1-mi-cartera-inmobiliaria.cloudfunctions.net/leadInfocasas
// (pedirlo al ejecutivo de cuenta; si se define la variable de entorno
// IC_LEAD_KEY, la URL debe incluir ?clave=ESA_CLAVE y se rechaza lo demás).
// Diseño a prueba de sorpresas: el payload crudo SIEMPRE se guarda en la
// colección leadsPortales antes de procesar, así ningún lead se pierde aunque
// el formato no coincida; los nombres de campo se leen con tolerancia.
// Qué hace con cada lead: resuelve la propiedad (por el id que va en el feed,
// la Ref./código de la ficha o el número de aviso de InfoCasas), deduplica el
// cliente por teléfono, lo crea a nombre del agente dueño de la propiedad, abre
// o actualiza la gestión con la consulta en el historial, y avisa con campanita
// + push al agente dueño y a la Dirección.
//
// 07/10/2026 — "no llegan las consultas": tres agujeros por los que una consulta
// se perdía SIN dejar rastro, ahora cerrados:
//   1. cuerpo en multipart/form-data (lo normal desde PHP): no se leía nada;
//   2. clave que no coincide: 401 mudo. Ahora queda anotado y avisa a Dirección;
//   3. el aviso iba solo al agente dueño: la Dirección no veía ninguna.
// =====================================================================
/* ---------------------------------------------------------------------------
   LECTURA TOLERANTE DE UN LEAD
   InfoCasas arma el envío desde PHP. Según cómo llamen a curl, el mismo lead
   puede llegar de varias formas, y Cloud Functions solo entiende bien dos:
     · JSON con su encabezado, o formulario (urlencoded): llegan desarmados;
     · multipart/form-data (pasarle un array a CURLOPT_POSTFIELDS): req.body es
       un Buffer, así que TODOS los campos quedaban vacíos, la clave incluida;
     · JSON sin encabezado (json_encode() a secas): PHP lo declara "formulario"
       y Cloud Functions lo "desarma" en un objeto basura, sin ningún campo.
   Con IC_LEAD_KEY configurada, los dos últimos eran un 401 por cada consulta,
   y no dejaba ningún rastro. Por eso acá se mira primero el cuerpo crudo.
   Devuelve { body, items, formato, huella }: items es la lista de consultas
   (una sola, salvo que manden un array).
   --------------------------------------------------------------------------- */
const LEAD_MAX_POR_ENVIO = 50;     // cuántas se procesan en el momento; el resto, en el repaso
const LEAD_MAX_GUARDADAS = 500;    // cuántas se guardan de un mismo envío

// Formulario (a=1&b=2) escrito en Latin-1: %F1 es "ñ". El lector normal espera
// UTF-8 y lo deja como un rombo con un signo de pregunta.
function leadFormularioLatin1(t) {
  const dec = (x) => String(x).replace(/\+/g, " ").replace(/%([0-9a-fA-F]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
  const out = {};
  for (const par of String(t).split("&")) {
    if (!par) continue;
    const i = par.indexOf("=");
    const k = dec(i < 0 ? par : par.slice(0, i));
    if (k && !(k in out)) out[k] = dec(i < 0 ? "" : par.slice(i + 1));
  }
  return out;
}

function leadLeerCuerpo(req) {
  const tipoOriginal = String((req.get && req.get("content-type")) || "");
  const tipo = tipoOriginal.toLowerCase();
  const b = req.body;
  const bytes = (req.rawBody && req.rawBody.length) ? req.rawBody : (Buffer.isBuffer(b) ? b : null);
  let crudo = bytes ? bytes.toString("utf8") : (typeof b === "string" ? b : "");
  // Si no es UTF-8 válido, es un sistema viejo que escribe en Latin-1 (la ñ y los
  // acentos llegarían como rombos con un signo de pregunta).
  const latin1 = !!bytes && crudo.includes("\ufffd");
  if (latin1) crudo = bytes.toString("latin1");
  const t = crudo.trim();
  const huella = t ? crypto.createHash("sha1").update(t).digest("hex") : "";
  const objetos = (j) => (Array.isArray(j) ? j : [j]).filter((x) => x && typeof x === "object" && !Array.isArray(x) && !Buffer.isBuffer(x));
  const listo = (items, formato, extra) => ({ body: items[0] || {}, items: items.slice(0, LEAD_MAX_GUARDADAS), formato, huella, ...(extra || {}) });

  // 1) JSON, diga lo que diga el Content-Type.
  if (t[0] === "{" || t[0] === "[") {
    try {
      const o = objetos(JSON.parse(t));
      if (o.length) return listo(o, "json");
    } catch (e) { /* no era JSON */ }
  }
  // 2) Lo que ya desarmó Cloud Functions (JSON bien declarado o formulario).
  if (b && typeof b === "object" && !Buffer.isBuffer(b)) {
    const o = objetos(b).filter((x) => Object.keys(x).length);
    if (o.length) {
      // Formulario en Latin-1: Cloud Functions ya lo desarmó mal; se vuelve a leer del crudo.
      if (t && tipo.includes("urlencoded") && JSON.stringify(o).includes("\ufffd")) {
        const f = leadFormularioLatin1(t);
        if (Object.keys(f).length) return listo([f], "formulario");
      }
      return listo(o, tipo.includes("json") ? "json" : (tipo.includes("urlencoded") ? "formulario" : "objeto"));
    }
  }
  if (!t) return listo([], "vacio");

  // 3) multipart/form-data: se leen los campos de texto (los archivos no interesan).
  //    El separador se toma del encabezado TAL CUAL llegó: distingue mayúsculas.
  const m = tipoOriginal.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (tipo.includes("multipart/form-data") && m) {
    const out = {};
    for (const parte of crudo.split("--" + (m[1] || m[2]))) {
      const corte = parte.match(/\r?\n\r?\n/);
      if (!corte) continue;
      const cab = parte.slice(0, corte.index);
      const nombre = cab.match(/name="([^"]*)"/i);
      if (!nombre || /filename="/i.test(cab)) continue;
      out[nombre[1]] = parte.slice(corte.index + corte[0].length).replace(/\r?\n$/, "");
    }
    if (Object.keys(out).length) return listo([out], "multipart");
  }
  // 4) Formulario mandado con otro Content-Type.
  if (/^[^=&\s]+=/.test(t)) {
    const out = {};
    try { new URLSearchParams(t).forEach((v, k) => { out[k] = v; }); } catch (e) { /* nada */ }
    if (Object.keys(out).length) return listo([out], "formulario");
  }
  // No se entendió: se devuelve el principio del texto para poder mirarlo.
  return listo([], "desconocido", { crudo: t.slice(0, 2000) });
}

/* La clave puede venir en el cuerpo ("key"), en la URL (?clave=) o en un header. */
function leadClaveRecibida(req, body) {
  const q = req.query || {}, b = body || {};
  const h = (n) => String((req.get && req.get(n)) || "");
  return String(q.clave || q.key || b.key || b.clave || b.api_key || b.apikey || b.token ||
    h("x-api-key") || h("x-key") || h("key") || h("authorization").replace(/^Bearer\s+/i, "") || "");
}

// El crudo se guarda sin la clave: no hace falta y no tiene por qué quedar copiada.
function leadSinClave(o) {
  const out = {};
  for (const [k, v] of Object.entries(o || {})) {
    if (/^(key|clave|api_?key|token|verify_?token|secret|password)$/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

/* Todos los campos del lead en un solo nivel y con el nombre "aplanado"
   (minúsculas, sin guiones): property_id, propertyId y PropertyID son lo mismo.
   Si el portal los manda adentro de un sobre ("lead", "data", "contact"...) se
   leen igual; ante un nombre repetido gana el de más afuera. */
function leadCampos(body) {
  const planos = {}, todos = {};
  const aplanar = (k) => String(k).toLowerCase().replace(/[^a-z0-9]/g, "");
  const sumar = (o, nivel, dePropiedad) => {
    if (!o || typeof o !== "object" || Buffer.isBuffer(o) || Array.isArray(o)) return;
    const hijos = [];
    for (const [k, v0] of Object.entries(o)) {
      if (v0 == null) continue;
      /* "phone": ["099…"] o phone[]=099…: vale cada dato suelto de la lista. Una
         lista de objetos se mira por su primer elemento. */
      const lista = Array.isArray(v0) ? v0.filter((x) => x != null) : [v0];
      const sueltos = lista.filter((x) => typeof x !== "object");
      if (!sueltos.length) { if (nivel < 2 && lista[0]) hijos.push([k, lista[0]]); continue; }
      let kk = aplanar(k);
      if (dePropiedad) {
        /* De adentro de "property" solo interesa lo que la identifica. Su nombre,
           su teléfono o su mail son los del aviso (la inmobiliaria), no los del
           interesado: si se tomaran, el cliente se crearía con nuestro teléfono. */
        if (kk === "id") kk = "propertyid";
        else if (/^(code|codigo|ref|referencia)$/.test(kk)) kk = "propertycode";
        else if (!/^(propertyid|propertycode|externalcode|integratorcode|listingid|frpropertyid|idaviso|idinmueble)$/.test(kk)) continue;
      }
      if (!kk) continue;
      for (const v of sueltos) {
        const s = String(v).trim();
        if (s === "") continue;
        if (!(kk in planos)) planos[kk] = s;
        // Todos los valores de un mismo nombre (propertyId y property_id pueden venir los dos).
        if (!todos[kk]) todos[kk] = [];
        if (!todos[kk].includes(s)) todos[kk].push(s);
      }
    }
    for (const [k, h] of hijos) sumar(h, nivel + 1, dePropiedad || /^(property|propiedad|listing|aviso|inmueble)/.test(aplanar(k)));
  };
  sumar(body, 0, false);
  // Fuera de Object.keys(): quien solo quiere los nombres de los campos no lo ve.
  Object.defineProperty(planos, "_todos", { value: todos, enumerable: false });
  return planos;
}

function icNormalizarLead(body) {
  const c = leadCampos(body);
  const pick = (...ks) => { for (const k of ks) if (c[k]) return c[k]; return ""; };
  /* Todo lo que pueda identificar la propiedad, en orden de confianza.
     "property_id" es el nombre que usa InfoCasas; en su ejemplo se asigna dos
     veces y en PHP gana la última, así que llega el CÓDIGO de la propiedad y no
     el id del documento. Se prueban todos, uno por uno, contra las propiedades. */
  const refs = [], refsSueltas = [];
  for (const k of ["propertyid", "idpropiedad", "propiedad", "idaviso", "listingid", "idinmueble", "propertycode",
    "externalcode", "integratorcode", "frpropertyid"]) {
    for (const v of (c._todos[k] || [])) if (!refs.includes(v)) refs.push(v);
  }
  /* Nombres genéricos ("id", "ref"...): pueden ser de la propiedad o de la
     consulta misma. Se prueban solo contra nuestros propios códigos; contra los
     números de aviso del portal podrían coincidir de casualidad con otro aviso. */
  for (const k of ["id", "referencia", "ref", "codigo", "code"]) {
    for (const v of (c._todos[k] || [])) if (!refs.includes(v) && !refsSueltas.includes(v)) refsSueltas.push(v);
  }
  let nombre = pick("nombre", "name", "contactname", "nombrecontacto", "cliente", "fullname", "nombrecompleto", "firstname");
  const apellido = pick("apellido", "lastname", "surname");
  if (nombre && apellido && !nombre.toLowerCase().includes(apellido.toLowerCase())) nombre = `${nombre} ${apellido}`;
  const n = {
    nombre,
    telefono: pick("telefono", "tel", "phone", "celular", "movil", "telefonocontacto", "whatsapp", "cellphone", "mobile", "phonenumber"),
    email: pick("email", "mail", "correo", "emailcontacto"),
    mensaje: pick("mensaje", "message", "comentario", "consulta", "texto", "descripcion", "text", "comments", "comment"),
    refs, refsSueltas,
    // from_id identifica el portal de origen (2 = InfoCasas).
    origenId: pick("fromid"),
    /* El id de la CONSULTA, si lo mandan. El del contacto no sirve: la misma
       persona que consulta por otra propiedad quedaría como "repetida". */
    idLead: pick("leadid", "idlead", "idconsulta", "consultaid", "messageid", "idmensaje"),
  };
  // Sin ningún dato del interesado: o es ruido, o un formato que todavía no se entiende.
  n.vacia = !(n.nombre || n.telefono || n.email || n.mensaje);
  return n;
}

/* ¿Esto tiene forma de consulta? Sirve para el webhook: ese canal trae el
   resultado de las tareas de publicación, pero si InfoCasas manda por ahí una
   consulta no puede perderse por "no encontré la propiedad". */
function leadPareceConsulta(body) {
  if (!body || typeof body !== "object" || Buffer.isBuffer(body) || body.task || Array.isArray(body.content)) return false;
  const c = leadCampos(body);
  if (c.status || c.state || c.event || c.taskid) return false;
  const n = icNormalizarLead(body);
  return !!((n.email || n.telefono) && (n.nombre || n.mensaje));
}

/* La propiedad de una consulta de InfoCasas. Antes se probaba solo el id del
   documento y el código de la ficha; si el portal mandaba SU número de aviso la
   consulta entraba "sin propiedad" y el agente dueño no se enteraba. */
async function icBuscarPropiedadDeLead(n) {
  const NUESTROS = ["ficha.PROPERTY_CODE", "icIntegratorCode"];
  const DEL_PORTAL = ["icListingId", "icFrPropertyId", "icListingIdAnterior"];
  const buscar = async (r, campos) => {
    if (/^[A-Za-z0-9_-]{6,100}$/.test(r)) {
      const d = await db.doc(`properties/${r}`).get().catch(() => null);
      if (d && d.exists) return d;
    }
    for (const campo of campos) {
      const q = await db.collection("properties").where(campo, "==", r).limit(1).get();
      if (!q.empty) return q.docs[0];
    }
    return null;
  };
  for (const r of n.refs || []) { const d = await buscar(r, NUESTROS.concat(DEL_PORTAL)); if (d) return d; }
  for (const r of n.refsSueltas || []) { const d = await buscar(r, NUESTROS); if (d) return d; }
  /* Una consulta que entra por un aviso repetido o ya borrado de la propiedad
     (InfoCasas puede tener más de uno): igual es de esa propiedad. */
  for (const r of n.refs || []) {
    for (const campo of ["icRepetidosIds", "icAvisosMuertos"]) {
      const q = await db.collection("properties").where(campo, "array-contains", String(r)).limit(1).get();
      if (!q.empty) return q.docs[0];
    }
  }
  // Un código que el CRM no conocía y que la Dirección ya asignó a mano una vez
  // (ver consultasAsignarIC): la consulta entra sola a esa propiedad.
  for (const r of n.refs || []) { const d = await icPropiedadAprendida(r); if (d) return d; }
  return null;
}

/* Los códigos aprendidos: un documento por código en icCodigosConsulta, con la
   propiedad a la que corresponde. El id del documento es el código tal cual
   (si tiene caracteres raros, su huella). */
function icCodigoDocId(c) {
  const s = String(c == null ? "" : c).trim();
  return /^[A-Za-z0-9_-]{1,100}$/.test(s) ? s : "h_" + crypto.createHash("sha1").update(s).digest("hex");
}
async function icPropiedadAprendida(r) {
  if (!r) return null;
  try {
    const a = await db.doc(`icCodigosConsulta/${icCodigoDocId(r)}`).get();
    const pid = a.exists ? String((a.data() || {}).propertyId || "") : "";
    if (!pid || pid.includes("/")) return null;
    const d = await db.doc(`properties/${pid}`).get();
    return d.exists ? d : null;
  } catch (e) {
    logger.warn("icPropiedadAprendida:", e.message);
    return null;
  }
}

/* ---------------------------------------------------------------------------
   CANDADO DE UNA SOLA CONSULTA (lo usan InfoCasas y Casas y Más)
   create() falla si el documento ya existe: así dos entregas del mismo hecho
   no avisan dos veces. Pero un candado SIN resultado y con más de 3 minutos es
   de una ejecución que murió a mitad de camino (en 2.ª generación, lo que sigue
   corriendo después de responder puede no terminar nunca). Ese se RETOMA: si
   no, la consulta figuraría como vista para siempre sin haberse avisado.
   Retomar no duplica: cada aviso de la campanita lleva un id propio.
   Devuelve "tomado" | "hecha" | "en_curso".
   --------------------------------------------------------------------------- */
const CONSULTA_CANDADO_MS = 3 * 60 * 1000;
async function consultaTomarCandado(ref, datos, terminada) {
  const yaExiste = (e) => !!(e && (e.code === 6 || String(e.message).includes("ALREADY_EXISTS")));
  try {
    await ref.create(datos);
    return "tomado";
  } catch (e) {
    if (!yaExiste(e)) throw e;
  }
  const s = await ref.get();
  if (!s.exists) {
    // Lo soltaron entre el create() y esta lectura: se intenta de nuevo; si otro
    // llegó primero, es de él.
    try { await ref.create(datos); return "tomado"; } catch (e) { if (yaExiste(e)) return "en_curso"; throw e; }
  }
  const d = s.data() || {};
  if (terminada(d)) return "hecha";
  const t = Date.parse(d.at || "");
  if (!isNaN(t) && Date.now() - t < CONSULTA_CANDADO_MS) return "en_curso";
  /* Candado vencido: se retoma, pero solo si nadie lo tocó desde que se leyó
     (lastUpdateTime). Si el repaso y "Avisarlas ahora" llegan juntos, lo toma uno
     solo; el otro lo ve "en curso". Sin esto los dos seguían, y aunque los avisos
     no se repiten, el cliente y la gestión sí podían quedar duplicados. */
  try {
    const cambios = { ...datos, retomada: true };
    // (El segundo argumento no puede ir "undefined": el SDK lo rechaza.)
    if (s.updateTime) await ref.update(cambios, { lastUpdateTime: s.updateTime });
    else await ref.update(cambios);
    return "tomado";
  } catch (e) {
    if (e && (e.code === 9 || e.code === 5 || /FAILED_PRECONDITION|NOT_FOUND/.test(String(e.message)))) return "en_curso";
    throw e;
  }
}

/* Escribe el aviso de una consulta y DICE si quedó escrito. crearNotificacion
   nunca tira error (sirve para avisos de cortesía); con una consulta no alcanza:
   si no se pudo avisar a nadie hay que saberlo, para reintentar. */
async function avisarConsulta(destino, campos, push, idUnico) {
  if (!destino || !destino.uid) return false;
  try {
    await db.collection("notifications").doc(idUnico).create({
      ownerId: destino.uid, read: false, createdAt: new Date().toISOString(), ...campos,
    });
  } catch (e) {
    // Ya existía: es un reintento del mismo hecho. Está avisada; no se repite el push.
    if (e && (e.code === 6 || String(e.message).includes("ALREADY_EXISTS"))) return true;
    logger.warn(`avisarConsulta: no se pudo crear ${idUnico}:`, e.message);
    return false;
  }
  try { if (push) await enviarPush(destino, campos, push, idUnico); } catch (e) { logger.warn("avisarConsulta: push", e.message); }
  return true;
}

/* Procesa UNA consulta de InfoCasas. La usan el receptor de leads, el webhook
   (si la consulta llega por ahí), el repaso de cada 10 minutos y "Avisarlas
   ahora" del diagnóstico.
   Qué hace: resuelve la propiedad, deduplica el cliente por teléfono, lo crea a
   nombre del agente dueño, abre o actualiza la gestión con la consulta en el
   historial, y avisa con campanita + push.
   Devuelve { estado: "avisada" | "sin_propiedad" | "duplicada" | "en_curso" }. */
async function icProcesarLead(n, origen) {
  const ahora = new Date().toISOString();
  const telNorm = normalizarTel(n.telefono);
  const mail = String(n.email || "").trim().toLowerCase();
  const todasLasRefs = (n.refs || []).concat(n.refsSueltas || []);

  /* La clave del candado. Con id de consulta, ese id (más la propiedad). Sin
     id, el contenido y el día. Y si no se pudo leer ningún dato, la huella del
     envío: si no, todos los envíos ilegibles serían "la misma consulta". */
  // El día es el de cuando LLEGÓ (no el de hoy): un reintento que cae después de
  // medianoche tiene que dar la misma clave, o se avisaría dos veces.
  const dia = /^\d{4}-\d{2}-\d{2}/.test(String(n.dia || "")) ? String(n.dia).slice(0, 10) : ahora.slice(0, 10);
  const firma = [todasLasRefs.join("|"), telNorm, mail, n.nombre, n.mensaje, dia, n.vacia ? (n.huella || "") : ""].join("\u00a6");
  const clave = n.idLead
    ? `id_${n.idLead}_${todasLasRefs[0] || ""}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 200)
    : "h_" + crypto.createHash("sha1").update(firma).digest("hex");
  const candado = db.doc(`icLeadsVistos/${clave}`);
  const toma = await consultaTomarCandado(candado, { at: ahora, origen, refs: todasLasRefs.slice(0, 6) }, (d) => d.avisada === true);
  if (toma === "hecha") return { estado: "duplicada", clave };
  if (toma === "en_curso") return { estado: "en_curso", clave };

  try {
    const propDoc = await icBuscarPropiedadDeLead(n);
    const propId = propDoc ? propDoc.id : null;
    const prop = propDoc ? (propDoc.data() || {}) : null;
    const ownerId = (prop && prop.ownerId) || null;

    /* Le llega al agente dueño y a la Dirección, igual que las de Mercado Libre y
       Casas y Más. Antes iba SOLO al dueño: la Dirección no veía ninguna consulta
       de InfoCasas de las propiedades de los demás agentes. */
    let ownerName = "";
    const destinos = [];
    if (ownerId) {
      try {
        const u = await db.doc(`users/${ownerId}`).get();
        if (u.exists) { ownerName = u.data().name || ""; destinos.push({ uid: u.id, ...u.data() }); }
      } catch (e) { /* sin perfil */ }
    }
    // Propiedad de un agente asociado: la consulta es solo suya. No se avisa a la
    // Dirección, y el cliente va a SU CRM (se busca solo entre sus clientes), no
    // al de MALAVE.
    const deAsociado = esPropiedadDeAsociado(prop);
    if (!deAsociado) for (const u of await getDireccion()) {
      if (!destinos.some((d) => d.uid === u.uid)) destinos.push(u);
    }

    // Cliente: se deduplica por teléfono (mismo criterio que el CRM) o, si no dejó
    // teléfono, por correo. Sin ninguno de los dos no hay a quién llamar: no se crea.
    const nombre = n.nombre || "Consulta InfoCasas";
    let clientId = null, clienteExistia = false;
    if (telNorm || mail) {
      const cs = deAsociado
        ? await db.collection("clients").where("createdBy", "==", ownerId).get()
        : await db.collection("clients").get();
      for (const d of cs.docs) {
        const c = d.data() || {};
        const mismo = telNorm ? normalizarTel(c.phone) === telNorm : String(c.email || "").trim().toLowerCase() === mail;
        if (mismo) { clientId = d.id; clienteExistia = true; break; }
      }
      if (!clientId) {
        const nuevoCliente = {
          name: nombre, phone: n.telefono || "", phoneNormalized: telNorm || "",
          status: "nuevo", source: "infocasas",
          notes: "Ingresó por una consulta en InfoCasas.",
          createdAt: ahora, updatedAt: ahora,
        };
        if (n.email) nuevoCliente.email = n.email;
        if (ownerId) { nuevoCliente.createdBy = ownerId; nuevoCliente.agentId = ownerId; nuevoCliente.ownerId = ownerId; }
        if (ownerName) { nuevoCliente.createdByName = ownerName; nuevoCliente.ownerName = ownerName; }
        clientId = (await db.collection("clients").add(nuevoCliente)).id;
      }
    }

    // Gestión sobre la propiedad: una por cliente+propiedad; si ya existe, la
    // consulta nueva se suma al historial (y cuenta como actividad). La nota lleva
    // la clave de la consulta: si esto se reintenta, no se anota dos veces.
    if (propId && clientId) {
      const notaLead = {
        tipo: "nota",
        valor: `Consulta desde InfoCasas${n.mensaje ? `: "${n.mensaje}"` : ""}${n.email ? ` (email: ${n.email})` : ""}`,
        autor: "InfoCasas", fecha: ahora, leadClave: clave,
      };
      const g = await db.collection("gestiones").where("clientId", "==", clientId).where("propertyId", "==", propId).limit(1).get();
      if (!g.empty) {
        const yaEsta = ((g.docs[0].data() || {}).historial || []).some((h) => h && h.leadClave === clave);
        if (!yaEsta) await g.docs[0].ref.update({ updatedAt: ahora, historial: admin.firestore.FieldValue.arrayUnion(notaLead) });
      } else {
        const nuevaGestion = { clientId, propertyId: propId, estadoGestion: "nuevo", rol: "interesado", createdAt: ahora, updatedAt: ahora, historial: [notaLead] };
        if (ownerId) { nuevaGestion.agentId = ownerId; nuevaGestion.createdBy = ownerId; }
        await db.collection("gestiones").add(nuevaGestion);
      }
    }

    /* Aviso en la campanita + push. Los datos del interesado van en campos
       sueltos (leadNombre, userPhone...): de ahí salen los botones de WhatsApp,
       Llamar y Mail. Cada aviso lleva id propio, así que repetirlo no duplica. */
    const titulo = (prop && prop.title) || "";
    let avisados = 0;
    for (const u of destinos) {
      const hecho = await avisarConsulta(u, {
        type: "consulta_infocasas",
        propertyId: propId || "",
        propertyTitle: titulo,
        userName: nombre,
        userPhoto: null,
        userPhone: n.telefono || "",
        text: n.mensaje || "Consulta recibida desde InfoCasas",
        leadNombre: n.nombre || null, leadEmail: n.email || null, leadMensaje: n.mensaje || null,
        // Sin propiedad identificada: el código que mandó el portal, para ubicarla.
        leadRef: propId ? null : (todasLasRefs[0] || null),
      }, {
        title: "Consulta de InfoCasas",
        body: `${nombre}${titulo ? " — " + titulo : ""}${clienteExistia ? " (cliente ya existente)" : ""}`,
      }, `ic_${clave}_${u.uid}`);
      if (hecho) avisados++;
    }
    // Tiene que quedar escrito para TODOS. Si a alguno no se le pudo escribir (o no
    // hay a quién avisar), no puede figurar como "avisada": se reintenta, y como
    // cada aviso lleva id propio, a los que ya lo tienen no se les repite.
    if (!destinos.length || avisados < destinos.length) {
      throw new Error(`No se pudo escribir el aviso de la consulta para todos (${avisados} de ${destinos.length}).`);
    }

    await candado.update({ propertyId: propId || null, clientId: clientId || null, avisada: true, destinos: avisados }).catch(() => {});
    if (propId) {
      await registrarLog(propId, `InfoCasas: consulta (${origen})`, true, `${nombre}${n.telefono ? " · " + n.telefono : ""}`);
    }
    return { estado: propId ? "avisada" : "sin_propiedad", clave, propertyId: propId, clientId, destinos: avisados };
  } catch (e) {
    /* Falló a mitad de camino: el candado se suelta para que el reintento lo tome
       enseguida (si no, habría que esperar a que venza). */
    await candado.delete().catch(() => {});
    throw e;
  }
}

/* Procesa una consulta de InfoCasas ya guardada en leadsPortales y deja anotado
   el resultado en ese documento. Devuelve el resultado, o null si falló.
   "pendiente" es la marca que mira el repaso de cada 10 minutos: queda puesta
   hasta que la consulta se avisa (o hasta agotar los intentos). */
const IC_LEAD_INTENTOS = 6;
async function icProcesarCrudo(ref, n, origen, intentosPrevios) {
  const FV = admin.firestore.FieldValue;
  try {
    const r = await icProcesarLead(n, origen);
    if (r.estado === "en_curso") return r;   // otra ejecución la está procesando: no se toca
    await ref.update({
      procesado: true, pendiente: false, resultado: r.estado, error: FV.delete(),
      clientId: r.clientId || null, propertyId: r.propertyId || null, idLead: r.clave || null,
    });
    return r;
  } catch (e) {
    logger.error(`icProcesarCrudo (${origen}):`, e);
    const intentos = (Number(intentosPrevios) || 0) + 1;
    // Agotados los intentos automáticos, deja de reintentarse sola (sigue figurando
    // en el diagnóstico, y "Avisarlas ahora" la puede volver a intentar).
    await ref.update({ error: String((e && e.message) || e), intentos, pendiente: intentos < IC_LEAD_INTENTOS }).catch(() => {});
    if (intentos === IC_LEAD_INTENTOS) {
      // Que no se rinda en silencio: la Dirección tiene que saber que hay una sin avisar.
      try {
        for (const u of await getDireccion()) {
          await crearNotificacion(u, {
            type: "portal_error", subtipo: "consultas", userName: "InfoCasas",
            text: "Una consulta de InfoCasas llegó y el CRM no pudo avisarla después de varios intentos. Tocá para verla y avisarla a mano.",
          }, { title: "InfoCasas", body: "Una consulta quedó sin avisar" }, `icagot_${ref.id}_${u.uid}`);
        }
      } catch (e2) { logger.warn("icProcesarCrudo: aviso de agotada", e2.message); }
    }
    return null;
  }
}

/* Repaso de InfoCasas (corre junto con el de Casas y Más, cada 10 minutos):
   reintenta las consultas que llegaron y quedaron sin avisar. */
async function icRepasarPendientes() {
  const res = { revisadas: 0, avisadas: 0, sinPropiedad: 0, errores: 0 };
  const s = await db.collection("leadsPortales").where("pendiente", "==", true).get();
  for (const d of s.docs) {
    const x = d.data() || {};
    if (x.fuente !== "infocasas" || x.rechazado || x.procesado) continue;
    // Recién llegada: la está procesando el receptor.
    const t = Date.parse(x.recibido || "");
    if (!isNaN(t) && Date.now() - t < CONSULTA_CANDADO_MS) continue;
    res.revisadas++;
    const r = await icProcesarCrudo(d.ref, { ...icNormalizarLead(x.body || {}), huella: x.huella || d.id, dia: x.recibido }, "repaso", x.intentos);
    if (!r) res.errores++;
    else if (r.estado === "avisada") res.avisadas++;
    else if (r.estado === "sin_propiedad") res.sinPropiedad++;
  }
  if (res.avisadas || res.sinPropiedad) logger.info(`icRepasarPendientes: ${res.avisadas + res.sinPropiedad} consulta(s) de InfoCasas que habían quedado sin avisar.`);
  return res;
}

/* Un envío rechazado tiene que DEJAR RASTRO. Si no, una clave que no coincide
   se ve exactamente igual que "nadie consultó": silencio.
   Queda UN documento por día (con contadores), así nadie puede llenar la base
   pegándole al receptor; y se guardan solo los NOMBRES de los campos, que
   alcanzan para ver cómo mandan la clave.
   conDatos: el envío traía datos de un interesado. Solo esos cuentan como
   "consulta rechazada" y avisan a la Dirección (una vez por día y por motivo);
   un envío vacío es ruido (un robot, una prueba) y solo se cuenta aparte. */
async function leadRegistrarRechazo(fuente, portal, req, body, formato, motivo, conDatos) {
  try {
    const ahora = new Date().toISOString(), hoy = ahora.slice(0, 10);
    const FV = admin.firestore.FieldValue;
    const ref = db.doc(`leadsRechazos/${fuente}_${hoy}`);
    const tipoContenido = String((req.get && req.get("content-type")) || "").slice(0, 120);
    if (!conDatos) {
      // Solo cómo llegó (formato y tamaño): sirve para ver si es un robot o un
      // formato que todavía no se entiende. Nada del contenido.
      await ref.set({
        fuente, dia: hoy, sinDatos: FV.increment(1), ultimoSinDatosAt: ahora,
        ultimoSinDatos: { formato: formato || null, tipoContenido, bytes: (req.rawBody && req.rawBody.length) || 0 },
      }, { merge: true });
      return;
    }
    await ref.set({
      fuente, dia: hoy, cantidad: FV.increment(1), ultimoAt: ahora, ultimoMotivo: motivo,
      motivos: { [motivo]: FV.increment(1) },
      ultimo: {
        formato: formato || null,
        tipoContenido,
        // Un "nombre" larguísimo no es un nombre de campo: es contenido mal leído.
        campos: Object.keys(leadCampos(body)).filter((k) => k.length <= 40).slice(0, 40),
      },
    }, { merge: true });
    const texto = motivo === "sin_clave"
      ? `Llegó una consulta de ${portal} sin la clave acordada y el CRM no la tomó.`
      : `Llegó una consulta de ${portal} con una clave distinta de la acordada y el CRM no la tomó.`;
    for (const u of await getDireccion()) {
      await crearNotificacion(u, {
        type: "portal_error", subtipo: "consultas", userName: portal,
        text: `${texto} Mientras siga así, esas consultas no llegan a la campanita. Tocá para ver el detalle.`,
      }, { title: portal, body: "Consulta rechazada: la clave no coincide" },
      `leadrech_${fuente}_${hoy}_${motivo}_${u.uid}`);
    }
  } catch (e) { logger.warn("leadRegistrarRechazo:", e.message); }
}

exports.leadInfocasas = onRequest(async (req, res) => {
  if (req.method === "GET") { res.status(200).send("OK — receptor de leads de InfoCasas activo (usar POST)."); return; }
  if (req.method !== "POST") { res.status(405).send("Método no permitido"); return; }
  const leido = leadLeerCuerpo(req);
  /* InfoCasas manda la clave en el CUERPO, en el campo "key". También se acepta
     ?clave= en la URL o un header. (Payload confirmado por el equipo de
     InfoCasas, 31/08/2026.) */
  const claveEsperada = process.env.IC_LEAD_KEY || "";
  if (claveEsperada) {
    const recibida = leadClaveRecibida(req, leido.body);
    if (recibida !== claveEsperada) {
      const n0 = icNormalizarLead(leido.body);
      const conDatos = !n0.vacia || n0.refs.length > 0;
      await leadRegistrarRechazo("infocasas", "InfoCasas", req, leido.body, leido.formato, recibida ? "clave_distinta" : "sin_clave", conDatos);
      res.status(401).send("Clave inválida");
      return;
    }
  }

  // Una consulta por envío, salvo que manden varias juntas. Un envío que no se
  // pudo leer se procesa igual (vacío): queda guardado y la Dirección se entera.
  const items = leido.items.length ? leido.items : [{}];
  const recibido = new Date().toISOString();

  // 1) Guardar TODOS los crudos antes de procesar ninguno: nada se pierde jamás.
  const cola = [];
  for (let i = 0; i < items.length; i++) {
    const body = items[i];
    const n = { ...icNormalizarLead(body), huella: `${leido.huella}_${i}`, dia: recibido };
    let rawRef = null;
    try {
      const crudo = {
        fuente: "infocasas", origenId: n.origenId || null,
        recibido, body: leadSinClave(body), query: leadSinClave(req.query || {}),
        formato: leido.formato, huella: n.huella, procesado: false, pendiente: true,
      };
      if (n.vacia) crudo.vacia = true;            // no se pudo leer ningún dato del interesado
      if (leido.crudo) crudo.crudo = leido.crudo;
      rawRef = await db.collection("leadsPortales").add(crudo);
    } catch (e) { logger.warn("leadInfocasas: no se pudo guardar el crudo", e.message); }
    cola.push({ rawRef, n });
  }

  // 2) Propiedad, cliente, gestión y aviso. Las que pasen de LEAD_MAX_POR_ENVIO
  //    quedan pendientes: las toma el repaso de cada 10 minutos.
  let fallidas = 0, perdidas = 0;
  for (let i = 0; i < cola.length; i++) {
    const { rawRef, n } = cola[i];
    if (rawRef) {
      if (i >= LEAD_MAX_POR_ENVIO) continue;
      const r = await icProcesarCrudo(rawRef, n, "lead", 0);
      if (!r) fallidas++;
      else if (r.estado === "en_curso") {
        // Llegó dos veces casi a la vez: la otra entrega es la que la procesa.
        await rawRef.update({ procesado: true, pendiente: false, resultado: "duplicada", idLead: r.clave || null }).catch(() => {});
      }
      if (r) logger.info(`[leadInfocasas] ${r.estado}: ${n.nombre || "sin nombre"} (${n.telefono || "sin tel"}) -> cliente ${r.clientId || "?"} / propiedad ${r.propertyId || "no identificada"} [${leido.formato}].`);
    } else {
      // Sin crudo guardado no hay red: se intenta igual, y si falla se le dice a
      // InfoCasas (500) para que lo reintente.
      try { await icProcesarLead(n, "lead"); } catch (e) { logger.error("[leadInfocasas]", e); perdidas++; }
    }
  }
  if (perdidas) { res.status(500).json({ ok: false }); return; }
  // 200 aunque el proceso haya fallado: el crudo quedó guardado y el repaso de
  // cada 10 minutos lo reintenta; no queremos reintentos infinitos de InfoCasas.
  res.status(200).json(fallidas ? { ok: true, guardadoCrudo: true } : { ok: true });
});

// ============================================================================
// CONSULTAS DE LOS PORTALES: DIAGNÓSTICO, PRUEBA Y REPROCESO
// ----------------------------------------------------------------------------
// "No me llegan las consultas de InfoCasas ni de Casas y Más" no se puede
// contestar mirando la campanita: una consulta que el portal no mandó, una que
// llegó y se rechazó por la clave, y un día sin consultas se ven igual (nada).
// Esto junta en un solo lugar lo que pasó de verdad con cada portal y lo
// devuelve con un veredicto ("estado") para que el CRM lo muestre en criollo.
//
// Tres acciones, todas solo para la Dirección:
//   diagnostico  no cambia nada, solo lee
//   probar       manda un aviso de prueba a quien lo pide (campanita + push)
//   reprocesar   avisa lo que llegó y quedó sin avisar
// ============================================================================
const CONSULTAS_URL_IC = `https://us-central1-${process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || "mi-cartera-inmobiliaria"}.cloudfunctions.net/leadInfocasas`;
const CONSULTAS_EVENTOS_WEBHOOK = 300;   // cuántos avisos del webhook se miran hacia atrás

async function consultasEventosWebhook() {
  /* Sin token, el webhook acepta envíos de cualquiera: lo que haya guardado no se
     puede tomar como consulta de InfoCasas (ni mostrarlo como tal). */
  if (!IC_WEBHOOK_TOKEN) return [];
  try {
    const s = await db.collection("icWebhookEventos").orderBy("recibido", "desc").limit(CONSULTAS_EVENTOS_WEBHOOK).get();
    return s.docs;
  } catch (e) {
    logger.warn("consultasEventosWebhook:", e.message);
    return [];
  }
}

async function consultasDiagnosticoIC(uid) {
  const ahoraMs = Date.now();
  const ultimo = (lista) => lista.map((x) => String(x || "")).filter(Boolean).sort().slice(-1)[0] || null;
  const ic = { url: CONSULTAS_URL_IC, claveConfigurada: !!process.env.IC_LEAD_KEY };

  // Lo que llegó al receptor y pasó la clave.
  const sLeads = await db.collection("leadsPortales").where("fuente", "==", "infocasas").get();
  const leads = sLeads.docs.map((d) => d.data() || {}).filter((x) => !x.rechazado);
  const hace30 = new Date(ahoraMs - 30 * 86400000).toISOString();
  ic.recibidas = {
    total: leads.length,
    ultimos30: leads.filter((x) => String(x.recibido || "") >= hace30).length,
    ultimaAt: ultimo(leads.map((x) => x.recibido)),
    sinProcesar: leads.filter((x) => !x.procesado).length,
    // De las sin procesar, cuántas reintenta solo el repaso de cada 10 minutos.
    enReintento: leads.filter((x) => !x.procesado && x.pendiente === true).length,
    // Las repetidas no cuentan (no generaron un aviso propio), ni las que no se pudieron leer.
    sinPropiedad: leads.filter((x) => x.procesado && x.resultado === "sin_propiedad" && !x.vacia).length,
    // Entraron con la clave bien, pero sin ningún dato del interesado que se pudiera leer.
    ilegibles: leads.filter((x) => x.vacia === true).length,
  };

  // Lo que llegó y se rechazó por la clave (un documento por día).
  const sRech = await db.collection("leadsRechazos").where("fuente", "==", "infocasas").get();
  const rech = sRech.docs.map((d) => d.data() || {}).sort((a, b) => String(a.ultimoAt || "").localeCompare(String(b.ultimoAt || "")));
  const conDatos = rech.filter((x) => Number(x.cantidad) > 0);
  const ur = conDatos[conDatos.length - 1] || null;
  ic.rechazadas = {
    total: rech.reduce((n, x) => n + (Number(x.cantidad) || 0), 0),
    // Envíos sin clave y sin ningún dato de un interesado: robots o pruebas. No son consultas.
    sinDatos: rech.reduce((n, x) => n + (Number(x.sinDatos) || 0), 0),
    ultimoSinDatosAt: rech.map((x) => String(x.ultimoSinDatosAt || "")).filter(Boolean).sort().slice(-1)[0] || null,
    ultimoSinDatos: (rech.filter((x) => x.ultimoSinDatos).sort((a, b) => String(a.ultimoSinDatosAt || "").localeCompare(String(b.ultimoSinDatosAt || ""))).slice(-1)[0] || {}).ultimoSinDatos || null,
    ultimoAt: ur ? ur.ultimoAt || null : null,
    ultimoMotivo: ur ? ur.ultimoMotivo || null : null,
    formato: (ur && ur.ultimo && ur.ultimo.formato) || null,
    campos: (ur && ur.ultimo && ur.ultimo.campos) || [],
  };

  // El webhook (resultados de publicación): ¿llegó por ahí alguna consulta?
  const eventos = (await consultasEventosWebhook()).map((d) => d.data() || {});
  ic.webhook = {
    eventos: eventos.length,
    ultimoAt: ultimo(eventos.map((x) => x.recibido)),
    consultasSinTomar: eventos.filter((x) => !x.esConsulta && leadPareceConsulta(x.body)).length,
  };

  // Los avisos que se crearon en la campanita (de todos) y cuántos eran para quien pregunta.
  const sAv = await db.collection("notifications").where("type", "==", "consulta_infocasas").get();
  const avisos = sAv.docs.map((d) => d.data() || {});
  ic.avisos = {
    total: avisos.length,
    paraVos: avisos.filter((x) => x.ownerId === uid).length,
    ultimoAt: ultimo(avisos.map((x) => x.createdAt)),
  };

  const R = ic.recibidas, X = ic.rechazadas;
  ic.porAvisar = R.sinProcesar + ic.webhook.consultasSinTomar;
  const tUlt = Date.parse(R.ultimaAt || "");
  ic.diasSinRecibir = isNaN(tUlt) ? null : Math.floor((ahoraMs - tUlt) / 86400000);
  // Nada de nada, o solo envíos sin clave ni datos (un robot... o un formato que no se entiende).
  if (!R.total && !X.total && !ic.webhook.consultasSinTomar) ic.estado = X.sinDatos ? "ilegibles" : "nada";
  // Primero lo que se puede resolver ya: consultas que llegaron y no se avisaron.
  else if (ic.porAvisar) ic.estado = "trabadas";
  else if (X.total && (!R.ultimaAt || String(X.ultimoAt || "") > String(R.ultimaAt))) ic.estado = "rechazando";
  // Llegan con la clave bien, pero ninguna se pudo leer: hay que ajustar el CRM a ese formato.
  else if (R.total && R.ilegibles === R.total) ic.estado = "formato";
  else if (ic.diasSinRecibir != null && ic.diasSinRecibir > 10) ic.estado = "quieto";
  else ic.estado = "bien";
  return ic;
}

async function consultasDiagnosticoCYM(uid) {
  const ahoraMs = Date.now();
  const ultimo = (lista) => lista.map((x) => String(x || "")).filter(Boolean).sort().slice(-1)[0] || null;
  const cym = { callbackUrl: CYM_CALLBACK_URL || null, secretoConfigurado: !!process.env.CYM_CALLBACK_SECRET, claveApi: !!CYM_API_KEY };

  // 1. Las consultas que el portal tiene registradas, y qué pasó con las recientes.
  cym.portal = { ok: false, codigo: null, mensaje: "Falta CYM_API_KEY." };
  if (CYM_API_KEY) {
    const r = await cymFetch("/consultas", null, "GET");
    if (!r.ok) {
      cym.portal = { ok: false, codigo: r.codigo || null, mensaje: r.mensaje || "" };
    } else {
      const c = r.data && r.data.consultas;
      const lista = (Array.isArray(c) ? c : (c ? [c] : [])).map((x) => ({ x, f: cymFechaISO(x && x.fecha) }));
      const desde = new Date(ahoraMs - CYM_REPASO_DIAS * 86400000).toISOString().slice(0, 10);
      const recientes = lista.filter((y) => y.f.slice(0, 10) >= desde);
      const cuenta = { avisadas: 0, sinPropiedad: 0, alActivar: 0, pendientes: 0, aMedias: 0 };
      for (const y of recientes) {
        const v = await db.doc(`cymConsultasVistas/${cymClaveDeConsulta(cymNormalizarConsulta(y.x))}`).get();
        cuenta[cymEstadoDeVista(v, ahoraMs)]++;
      }
      cym.portal = {
        ok: true, consultas: lista.length, recientes: recientes.length, dias: CYM_REPASO_DIAS,
        sinFecha: lista.filter((y) => !/^\d{4}-\d{2}-\d{2}/.test(y.f)).length,
        ultimaFecha: ultimo(lista.map((y) => y.f)), ...cuenta,
      };
    }
  }

  // 2. Lo que llegó por el aviso instantáneo (callback).
  const sL = await db.collection("leadsPortales").where("fuente", "==", "casasymas").get();
  const todos = sL.docs.map((d) => d.data() || {});
  const rechazados = todos.filter((x) => x.rechazado).sort((a, b) => String(a.recibido || "").localeCompare(String(b.recibido || "")));
  const ultRech = rechazados[rechazados.length - 1] || null;
  cym.callbacks = {
    recibidos: todos.length - rechazados.length,
    ultimoAt: ultimo(todos.filter((x) => !x.rechazado).map((x) => x.recibido)),
    rechazados: rechazados.length,
    ultimoRechazoAt: ultRech ? ultRech.recibido || null : null,
    ultimoRechazoMotivo: ultRech ? ultRech.motivo || null : null,
  };

  // 3. El repaso automático (cada 10 minutos): ¿está corriendo?
  const marca = await db.doc("adminData/cymRepasoConsultas").get();
  const m = marca.exists ? (marca.data() || {}) : null;
  const programado = m ? (m.ultimoProgramadoAt || (m.ultimoOrigen === "repaso" ? m.ultimoAt : null)) : null;
  const tProg = Date.parse(programado || "");
  cym.repaso = {
    corrio: !!m, ultimoAt: m ? m.ultimoAt || null : null, programadoAt: programado || null,
    minutos: isNaN(tProg) ? null : Math.round((ahoraMs - tProg) / 60000),
    alDia: !isNaN(tProg) && ahoraMs - tProg < 25 * 60 * 1000,
  };

  // 4. Avisos publicados y avisos creados en la campanita.
  const sP = await db.collection("properties").where("cymEstado", "==", "publicado").get();
  cym.publicadas = sP.size;
  const sAv = await db.collection("notifications").where("type", "==", "lead_portal").get();
  const avisos = sAv.docs.map((d) => d.data() || {}).filter((x) => x.userName === "Casas y Más");
  cym.avisos = {
    total: avisos.length,
    paraVos: avisos.filter((x) => x.ownerId === uid).length,
    ultimoAt: ultimo(avisos.map((x) => x.createdAt)),
  };

  const P = cym.portal;
  cym.porAvisar = P.ok ? (P.pendientes + P.aMedias) : 0;
  if (!CYM_API_KEY) cym.estado = "sin_clave";
  else if (!P.ok) cym.estado = "error";
  else if (!cym.repaso.alDia) cym.estado = "repaso_parado";
  else if (cym.porAvisar) cym.estado = "pendientes";
  else if (!P.consultas) cym.estado = "sin_consultas";
  else if (!P.recientes) cym.estado = "quieto";
  // Hay consultas recientes y ninguna se avisó: ya estaban cuando arrancó el repaso.
  else if (P.alActivar && !(P.avisadas + P.sinPropiedad)) cym.estado = "al_activar";
  else cym.estado = "bien";
  return cym;
}

/* Avisa las consultas de InfoCasas que llegaron y quedaron sin avisar: las que
   tiraron error al procesarse (el repaso las reintenta solo, esto es para no
   esperar) y las que entraron por el webhook antes de que se reconocieran. Las
   rechazadas por la clave NO se tocan: no se sabe quién las mandó. */
async function consultasReprocesarIC() {
  const res = { avisadas: 0, sinPropiedad: 0, duplicadas: 0, errores: 0 };
  const sumar = (r) => {
    if (!r) res.errores++;
    else if (r.estado === "avisada") res.avisadas++;
    else if (r.estado === "sin_propiedad") res.sinPropiedad++;
    else res.duplicadas++;
  };
  const s = await db.collection("leadsPortales").where("fuente", "==", "infocasas").get();
  for (const d of s.docs) {
    const x = d.data() || {};
    if (x.rechazado || x.procesado) continue;
    sumar(await icProcesarCrudo(d.ref, { ...icNormalizarLead(x.body || {}), huella: x.huella || d.id, dia: x.recibido }, "reproceso", x.intentos));
  }
  // Consultas viejas que entraron por el webhook: pasan a leadsPortales, como las demás.
  for (const d of await consultasEventosWebhook()) {
    const x = d.data() || {};
    if (x.esConsulta || !leadPareceConsulta(x.body)) continue;
    try {
      const ref = await db.collection("leadsPortales").add({
        fuente: "infocasas", recibido: x.recibido || new Date().toISOString(), body: leadSinClave(x.body),
        formato: "webhook", huella: d.id, procesado: false, pendiente: true,
      });
      await d.ref.update({ esConsulta: true, leadDoc: ref.id });
      sumar(await icProcesarCrudo(ref, { ...icNormalizarLead(x.body), huella: d.id, dia: x.recibido }, "webhook", 0));
    } catch (e) {
      res.errores++;
      logger.error("consultasReprocesarIC (webhook):", e);
    }
  }
  return res;
}

/* Avisa las consultas de Casas y Más de los últimos días que el portal tiene y
   que no se avisaron: las pendientes, las que quedaron a medias y -solo si se
   pide- las que ya estaban cuando se activó el repaso (marcadas sin avisar). */
async function consultasReprocesarCYM(incluirIniciales) {
  const res = { ok: true, avisadas: 0, sinPropiedad: 0, duplicadas: 0, errores: 0 };
  const r = await cymFetch("/consultas", null, "GET");
  if (!r.ok) return { ok: false, codigo: r.codigo || null, mensaje: r.mensaje || "" };
  const c = r.data && r.data.consultas;
  const lista = Array.isArray(c) ? c : (c ? [c] : []);
  const ahoraMs = Date.now();
  const desde = new Date(ahoraMs - CYM_REPASO_DIAS * 86400000).toISOString().slice(0, 10);
  for (const x of lista) {
    if (cymFechaISO(x && x.fecha).slice(0, 10) < desde) continue;
    try {
      const ref = db.doc(`cymConsultasVistas/${cymClaveDeConsulta(cymNormalizarConsulta(x))}`);
      const estado = cymEstadoDeVista(await ref.get(), ahoraMs);
      // Las que quedaron a medias las retoma sola cymProcesarConsulta; las marcadas
      // al activar el repaso hay que soltarlas a mano, y solo si se pidieron.
      if (estado === "alActivar" && incluirIniciales) await ref.delete();
      else if (estado !== "pendientes" && estado !== "aMedias") continue;
      const out = await cymProcesarConsulta(x, "manual");
      if (out.estado === "avisada") res.avisadas++;
      else if (out.estado === "sin_propiedad") res.sinPropiedad++;
      else res.duplicadas++;
    } catch (e) {
      res.errores++;
      logger.error("consultasReprocesarCYM:", e);
    }
  }
  // No se toca ultimoOrigen: con eso el diagnóstico sabe si el repaso PROGRAMADO anda.
  await db.doc("adminData/cymRepasoConsultas").set({ ultimoManualAt: new Date().toISOString() }, { merge: true });
  return res;
}

/* ---------------------------------------------------------------------------
   ASIGNAR A MANO UNA CONSULTA "SIN PROPIEDAD IDENTIFICADA"
   InfoCasas a veces manda un número que el CRM no conoce (por ejemplo, el de un
   aviso de la época del XML). La consulta igual entra, a la Dirección, con ese
   código a la vista; hasta ahora tocarla no hacía nada. Ahora la Dirección elige
   la propiedad desde la campanita y acá se hace lo mismo que si hubiera llegado
   bien: el cliente queda a nombre del agente dueño (si no tenía agente), se abre
   o actualiza la gestión, se le avisa al agente, y los avisos de la Dirección
   pasan a mostrar la propiedad. Además el CRM aprende el código: la próxima
   consulta con ese número entra sola a esa propiedad.
   --------------------------------------------------------------------------- */
async function consultasAsignarIC(actor, datos) {
  const notifId = String(datos.notifId || "").trim();
  const propertyId = String(datos.propertyId || "").trim();
  if (!notifId || !propertyId || notifId.includes("/") || propertyId.includes("/")) {
    throw new HttpsError("invalid-argument", "Faltan la consulta o la propiedad.");
  }
  const nSnap = await db.doc(`notifications/${notifId}`).get();
  if (!nSnap.exists) throw new HttpsError("not-found", "Esa consulta ya no está en la campanita.");
  const n = nSnap.data() || {};
  if (n.ownerId !== actor.uid) throw new HttpsError("permission-denied", "Esa consulta no es de tu campanita.");
  if (n.type !== "consulta_infocasas") throw new HttpsError("failed-precondition", "Por ahora solo se asignan a mano las consultas de InfoCasas.");
  if (n.propertyId) throw new HttpsError("failed-precondition", "Esa consulta ya tiene su propiedad.");
  const pSnap = await db.doc(`properties/${propertyId}`).get();
  if (!pSnap.exists) throw new HttpsError("not-found", "Esa propiedad ya no existe.");
  const prop = pSnap.data() || {};
  const titulo = prop.title || "";
  const ownerId = prop.ownerId || null;
  let owner = null;
  if (ownerId) {
    const u = await db.doc(`users/${ownerId}`).get();
    if (u.exists) owner = { uid: u.id, ...u.data() };
  }
  const ownerName = (owner && owner.name) || "";
  const ahora = new Date().toISOString();

  // La clave de la consulta sale del id del aviso: ic_<clave>_<uid de quien lo recibió>.
  let clave = notifId;
  if (notifId.startsWith("ic_") && n.ownerId && notifId.endsWith("_" + n.ownerId)) {
    clave = notifId.slice(3, notifId.length - n.ownerId.length - 1);
  }
  // Una sola asignación por consulta: si dos personas de la Dirección la asignan
  // a la vez, la segunda se entera de que ya está hecha.
  const candado = db.doc(`icAsignaciones/${icCodigoDocId(clave)}`);
  try {
    await candado.create({ propertyId, por: actor.nombre, porUid: actor.uid, at: ahora });
  } catch (e) {
    if (e && (e.code === 6 || String(e.message).includes("ALREADY_EXISTS"))) {
      const s = await candado.get();
      throw new HttpsError("already-exists", `Esa consulta ya la asignó ${(s.exists && (s.data() || {}).por) || "otra persona de la Dirección"}.`);
    }
    throw e;
  }

  try {
    const nombre = n.leadNombre || n.userName || "Consulta InfoCasas";
    const tel = String(n.userPhone || "");
    const mail = String(n.leadEmail || "").trim();
    const mensaje = n.leadMensaje || (n.text && n.text !== "Consulta recibida desde InfoCasas" ? String(n.text) : "");
    const codigo = String(n.leadRef || "").trim();

    // 1) El cliente: mismo criterio que al llegar (teléfono, o correo si no dejó).
    const telNorm = normalizarTel(tel), mailNorm = mail.toLowerCase();
    let clientId = null;
    if (telNorm || mailNorm) {
      let cliente = null;
      const cs = await db.collection("clients").get();
      for (const d of cs.docs) {
        const c = d.data() || {};
        const mismo = telNorm ? normalizarTel(c.phone) === telNorm : String(c.email || "").trim().toLowerCase() === mailNorm;
        if (mismo) { clientId = d.id; cliente = c; break; }
      }
      if (!clientId) {
        const nuevo = { name: nombre, phone: tel, phoneNormalized: telNorm || "", status: "nuevo", source: "infocasas",
          notes: "Ingresó por una consulta en InfoCasas.", createdAt: ahora, updatedAt: ahora };
        if (mail) nuevo.email = mail;
        if (ownerId) { nuevo.createdBy = ownerId; nuevo.agentId = ownerId; nuevo.ownerId = ownerId; }
        if (ownerName) { nuevo.createdByName = ownerName; nuevo.ownerName = ownerName; }
        clientId = (await db.collection("clients").add(nuevo)).id;
      } else if (ownerId && !cliente.ownerId && !cliente.agentId && !cliente.createdBy) {
        // Entró sin propiedad y quedó sin agente: pasa a ser del agente de la propiedad.
        // Si ya era de alguien, no se le quita.
        const cambios = { ownerId, agentId: ownerId, createdBy: ownerId, updatedAt: ahora };
        if (ownerName) { cambios.ownerName = ownerName; cambios.createdByName = ownerName; }
        await db.doc(`clients/${clientId}`).update(cambios);
      }
    }

    // 2) La gestión sobre la propiedad, con la consulta en el historial (una vez).
    if (clientId) {
      const nota = {
        tipo: "nota",
        valor: `Consulta desde InfoCasas${mensaje ? `: "${mensaje}"` : ""}${mail ? ` (email: ${mail})` : ""}. La asignó a esta propiedad ${actor.nombre}.`,
        autor: "InfoCasas", fecha: ahora, leadClave: clave,
      };
      const g = await db.collection("gestiones").where("clientId", "==", clientId).where("propertyId", "==", propertyId).limit(1).get();
      if (!g.empty) {
        const yaEsta = ((g.docs[0].data() || {}).historial || []).some((h) => h && h.leadClave === clave);
        if (!yaEsta) await g.docs[0].ref.update({ updatedAt: ahora, historial: admin.firestore.FieldValue.arrayUnion(nota) });
      } else {
        const nueva = { clientId, propertyId, estadoGestion: "nuevo", rol: "interesado", createdAt: ahora, updatedAt: ahora, historial: [nota] };
        if (ownerId) { nueva.agentId = ownerId; nueva.createdBy = ownerId; }
        await db.collection("gestiones").add(nueva);
      }
    }

    // 3) Los avisos de esta consulta (los de toda la Dirección) pasan a mostrar la propiedad.
    const cambiosAviso = { propertyId, propertyTitle: titulo, asignadaPor: actor.nombre, asignadaAt: ahora };
    const ids = new Set([notifId]);
    if (clave !== notifId) for (const u of await getDireccion()) ids.add(`ic_${clave}_${u.uid}`);
    for (const id of ids) {
      try {
        const ref = db.doc(`notifications/${id}`);
        const s = await ref.get();
        if (s.exists) await ref.update(cambiosAviso);
      } catch (e) { logger.warn(`consultasAsignarIC: no se pudo actualizar el aviso ${id}:`, e.message); }
    }

    // 4) El aviso al agente dueño (campanita + push), como si hubiera llegado bien.
    //    Lleva el mismo id que habría tenido: si el dueño es de la Dirección ya lo
    //    tenía (quedó actualizado en el paso anterior) y no se repite.
    let avisado = false;
    if (owner) {
      const idDueno = clave !== notifId ? `ic_${clave}_${owner.uid}` : `ica_${clave}_${owner.uid}`;
      avisado = await avisarConsulta(owner, {
        type: "consulta_infocasas", propertyId, propertyTitle: titulo,
        userName: nombre, userPhoto: null, userPhone: tel,
        text: mensaje || "Consulta recibida desde InfoCasas",
        leadNombre: n.leadNombre || null, leadEmail: mail || null, leadMensaje: mensaje || null,
        leadRef: null, asignadaPor: actor.nombre, asignadaAt: ahora,
      }, {
        title: "Consulta de InfoCasas",
        body: `${nombre}${titulo ? " — " + titulo : ""} (te la asignó ${actor.nombre})`,
      }, idDueno);
    }

    // 5) El CRM aprende el código: la próxima consulta con ese número entra sola.
    let aprendido = false;
    if (codigo && codigo !== propertyId) {
      await db.doc(`icCodigosConsulta/${icCodigoDocId(codigo)}`).set({ codigo, propertyId, por: actor.nombre, porUid: actor.uid, at: ahora });
      aprendido = true;
    }

    // 6) El envío guardado deja de contar como "sin propiedad" en el diagnóstico.
    try {
      const crudos = await db.collection("leadsPortales").where("idLead", "==", clave).get();
      for (const d of crudos.docs) {
        await d.ref.update({ resultado: "asignada", propertyId, clientId: clientId || null, asignadaPor: actor.nombre, asignadaAt: ahora });
      }
    } catch (e) { logger.warn("consultasAsignarIC: envío guardado:", e.message); }

    await registrarLog(propertyId, "InfoCasas: consulta asignada a mano", true, `${nombre}${tel ? " · " + tel : ""} · por ${actor.nombre}`);
    return { ok: true, propiedad: titulo, agente: ownerName, avisado, aprendido, codigo: aprendido ? codigo : "", clientId: clientId || null };
  } catch (e) {
    // Falló a mitad de camino: se suelta el candado para poder intentarlo de nuevo.
    await candado.delete().catch(() => {});
    logger.error("consultasAsignarIC:", e);
    if (e instanceof HttpsError) throw e;
    throw new HttpsError("internal", "No se pudo terminar de asignar la consulta. Probá de nuevo.");
  }
}

exports.consultasPortales = onCall({ timeoutSeconds: 300 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const uid = request.auth.uid;
  const datos = request.data || {};
  const accion = String(datos.accion || "diagnostico");

  if (accion === "probar") {
    /* Aviso de prueba para quien lo pide: mismo camino que una consulta real
       (documento en notifications + push). Acá NO se usa crearNotificacion,
       que nunca tira error: si no se puede escribir, hay que decirlo. */
    const campos = {
      type: "info", userName: "Aviso de prueba",
      text: "Si estás viendo esto, la campanita funciona en este dispositivo. Lo podés borrar.",
    };
    const ref = await db.collection("notifications").add({ ownerId: uid, read: false, createdAt: new Date().toISOString(), ...campos });
    const { lista } = await tokensPushDe({ uid });
    await enviarPush({ uid }, campos, { title: "Aviso de prueba", body: "La campanita del CRM funciona." }, ref.id);
    return { ok: true, dispositivos: lista.length };
  }

  if (accion === "asignar") {
    const actor = await exigirDireccion(request, "Solo la Dirección puede asignar consultas.");
    return await consultasAsignarIC(actor, datos);
  }

  if (accion === "reprocesar") {
    const portal = String(datos.portal || "");
    if (portal === "infocasas") return { portal, ...(await consultasReprocesarIC()), ok: true };
    if (portal === "casasymas") return { portal, ...(await consultasReprocesarCYM(!!datos.iniciales)) };
    throw new HttpsError("invalid-argument", "Falta el portal.");
  }

  // Diagnóstico: cada portal por separado, que un error en uno no tape al otro.
  const out = { generadoAt: new Date().toISOString(), infocasas: null, casasymas: null };
  try { out.infocasas = await consultasDiagnosticoIC(uid); } catch (e) {
    logger.error("consultasPortales (InfoCasas):", e);
    out.infocasas = { estado: "fallo", mensaje: String((e && e.message) || e) };
  }
  try { out.casasymas = await consultasDiagnosticoCYM(uid); } catch (e) {
    logger.error("consultasPortales (Casas y Más):", e);
    out.casasymas = { estado: "fallo", mensaje: String((e && e.message) || e) };
  }
  return out;
});

// ============================================================================
// AVISOS AL ADMIN DE LO QUE ESPERA EN EL PANEL
// Todo lo que cae en el Panel de Administración y necesita una decisión
// (alta de agente, testimonio, solicitud de venta, revisión) ahora avisa en
// la campanita y por push, en vez de descubrirse solo al entrar al panel.
// ============================================================================

// 1) Alta de agente esperando aprobación (users con status "pending")
exports.notificarAltaAgente = onDocumentCreated("users/{uid}", async (event) => {
  const snap = event.data;
  if (!snap) return;
  const u = snap.data();
  if (!u || u.status !== "pending") return;      // los aprobados de entrada no avisan
  const adm = await getAdminUser();
  const nombre = u.name || u.email || "Un usuario";
  // Diagnóstico: si el perfil del admin no aparece en 'users', nadie se entera de
  // los registros y no queda rastro de por qué. Venía de notificarNuevoUsuario.
  if (!adm) {
    await registrarLog("", "alta de agente SIN notificar", false, `No se encontró al admin (${ADMIN_EMAIL}) en users; revisá el email del perfil del admin.`);
    return;
  }
  if (adm.uid === snap.id) return;
  await notificarDireccion(
    {
      type: "admin_pendiente",
      subtipo: "alta",
      propertyId: "",
      propertyTitle: "una solicitud de alta — revisala en el Panel de Administración",
      userName: "👤 Alta de agente",
      userPhoto: u.profilePhoto || null,
      text: `${nombre} se registró y espera aprobación${u.email ? " (" + u.email + ")" : ""}.`,
    },
    { title: "👤 Nueva alta de agente", body: `${nombre} espera aprobación.` }
  );
  await registrarLog("", "alta de agente pendiente", true, `${nombre} (${u.email || ""})`);
});

// 2) Testimonio nuevo esperando aprobación
exports.notificarTestimonio = onDocumentCreated("testimonials/{id}", async (event) => {
  const snap = event.data;
  if (!snap) return;
  const t = snap.data() || {};
  if (t.approved === true) return;               // si ya nace aprobado, no hay nada que decidir
  const adm = await getAdminUser();
  if (!adm) return;
  const autor = t.name || t.clientName || "Un cliente";
  const texto = String(t.text || t.comment || "").slice(0, 140);
  await notificarDireccion(
    {
      type: "admin_pendiente",
      subtipo: "testimonio",
      propertyId: "",
      propertyTitle: "un testimonio — aprobalo en el Panel de Administración",
      userName: "⭐ Testimonio nuevo",
      userPhoto: null,
      text: `${autor} dejó un testimonio${texto ? ': "' + texto + '…"' : ""}. Revisalo antes de publicarlo.`,
    },
    { title: "⭐ Testimonio para aprobar", body: `${autor} dejó un testimonio.` }
  );
});

// 3) Solicitud de venta/tasación desde el sitio (leadsVenta)
exports.notificarSolicitudVenta = onDocumentCreated("leadsVenta/{id}", async (event) => {
  const snap = event.data;
  if (!snap) return;
  const l = snap.data() || {};
  const adm = await getAdminUser();
  if (!adm) return;
  const nombre = l.nombre || l.name || "Alguien";
  const contacto = [l.telefono || l.phone, l.email].filter(Boolean).join(" · ");
  const donde = l.direccion || l.zona || l.barrio || "";
  await notificarDireccion(
    {
      type: "admin_pendiente",
      subtipo: "solicitud",
      propertyId: "",
      propertyTitle: "una solicitud — contactala desde el Panel de Administración",
      userName: "📩 Solicitud nueva",
      userPhoto: null,
      text: `${nombre} pidió que la contacten${donde ? " por " + donde : ""}.${contacto ? " " + contacto : ""}`,
    },
    { title: "📩 Nueva solicitud de venta", body: `${nombre} quiere que la contacten.` }
  );
});

// 4) Revisiones: tasaciones y cálculos que los agentes guardan dentro de su
//    propio documento de usuario (arrays tasaciones / calcGastos / calcTerrenos).
//    Se compara el largo antes y después para avisar solo de las nuevas.
// Avisar al agente cuando la Dirección resuelve uno de sus informes:
//  - lo RECHAZA (con el motivo): sin esto el rechazo es mudo y el agente no
//    entiende por qué no puede descargar el PDF;
//  - lo CORRIGE (desde el tasador): le llega qué cambió y la nota, ya aprobado;
//  - lo APRUEBA: ya puede descargar el PDF.
// Cada aviso tiene un id fijo por hecho: si la función se reintenta, no se duplica.
exports.notificarRechazo = onDocumentUpdated("users/{uid}", async (event) => {
  const before = event.data && event.data.before ? event.data.before.data() : null;
  const after = event.data && event.data.after ? event.data.after.data() : null;
  if (!before || !after) return;

  const TIPOS = [
    // g: la terminación según el género ("tasación aprobada", "cálculo aprobado").
    { campo: "tasaciones", etiqueta: "tasación", titulo: "Tasación", g: "a", url: "tasador.html#misTasaciones" },
    { campo: "calcGastos", etiqueta: "cálculo de gastos", titulo: "Cálculo de gastos", g: "o", url: "gastos.html" },
    { campo: "calcTerrenos", etiqueta: "cálculo de terreno", titulo: "Cálculo de terreno", g: "o", url: "terreno.html" },
  ];
  const comoMapa = (v) => {
    if (Array.isArray(v)) { const o = {}; v.forEach((x) => { if (x && x.id) o[x.id] = x; }); return o; }
    return (v && typeof v === "object") ? v : {};
  };
  const corto = (s, n) => { s = String(s || "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1) + "…" : s; };
  const clave = (s) => crypto.createHash("sha1").update(String(s || "")).digest("hex").slice(0, 12);

  const avisos = [];
  TIPOS.forEach((t) => {
    const a = comoMapa(after[t.campo]), b = comoMapa(before[t.campo]);
    Object.keys(a).forEach((k) => {
      const x = a[k], y = b[k];
      if (!x || typeof x !== "object") return;
      const dir = String((x.datos && x.datos.direccion) || "").trim(), cli = String((x.datos && x.datos.cliente) || "").trim();
      const que = dir || cli;
      // "tu tasación de Av. Italia 3456" o, si no tiene dirección, "tu tasación para Juan Pérez".
      const de = dir ? `tu ${t.etiqueta} de ${dir}` : cli ? `tu ${t.etiqueta} para ${cli}` : `tu ${t.etiqueta}`;
      // Solo el cambio de estado: si ya lo estaba, no se vuelve a avisar.
      if (x.rechazada === true && !(y && y.rechazada === true)) { avisos.push({ tipo: "rechazada", k, t, x, que, de }); return; }
      const fc = x.correccion && x.correccion.fecha;
      if (fc && fc !== (y && y.correccion && y.correccion.fecha)) { avisos.push({ tipo: "corregida", k, t, x, que, de }); return; }
      // Aprobada: pasó de "en revisión" a aprobada. Las que nacen aprobadas (las
      // que hace la propia Dirección) no tenían versión anterior y no se avisan.
      if (y && y.revisado !== true && x.revisado === true && x.rechazada !== true) avisos.push({ tipo: "aprobada", k, t, x, que, de });
    });
  });
  if (!avisos.length) return;

  const destino = { uid: event.params.uid, ...after };
  const uid = event.params.uid;
  for (const v of avisos.slice(0, 5)) {
    const x = v.x;
    try {
      if (v.tipo === "rechazada") {
        const motivo = x.motivoRechazo || "";
        await crearNotificacion(destino, {
          type: "revision_rechazada",
          propertyId: "",
          propertyTitle: `tu ${v.t.etiqueta}`,
          userName: "Informe rechazado",
          userPhoto: null,
          text: `${x.revisadoPor || "La Dirección"} rechazó ${v.de}${motivo ? `: ${motivo.replace(/[.\s]+$/, "")}.` : "."} Corregil${v.t.g} y volvé a enviarl${v.t.g}.`,
        }, {
          title: "Informe rechazado",
          body: motivo ? motivo.slice(0, 120) : `Revisá ${v.de}`,
        }, `rev_rech_${uid}_${clave(v.t.campo + v.k + (x.rechazadaAt || motivo))}`);
      } else if (v.tipo === "corregida") {
        const c = x.correccion || {};
        const por = c.por || x.revisadoPor || "La Dirección";
        const lista = Array.isArray(c.cambios) ? c.cambios : [];
        const us = (t) => String(t == null ? "" : t).replace(/\bUSD\b/g, "US$");
        const resumen = lista.slice(0, 2).map((z) => `${String(z.que || "").toLowerCase()} ${us(z.de)} → ${us(z.a)}`).join(", ") +
          (lista.length > 2 ? ` y ${lista.length - 2} cambio${lista.length - 2 === 1 ? "" : "s"} más` : "");
        await crearNotificacion(destino, {
          type: "revision_corregida",
          propertyId: "",
          propertyTitle: v.que || `tu ${v.t.etiqueta}`,
          userName: `${v.t.titulo} corregid${v.t.g}`,
          userPhoto: null,
          text: `${por} corrigió ${v.de} y quedó aprobad${v.t.g}${resumen ? `: ${resumen}` : ""}.${c.nota ? ` Nota: «${corto(c.nota, 200)}».` : ""} Ya podés descargar el PDF.`,
          url: v.t.url,
          corregidaPor: por,
        }, {
          title: `${v.t.titulo} corregid${v.t.g} y aprobad${v.t.g}`,
          body: corto(`${v.que || v.t.titulo}${resumen ? ` · ${resumen}` : ""}`, 120),
        }, `rev_corr_${uid}_${clave(v.t.campo + v.k + c.fecha)}`);
      } else {
        const por = x.revisadoPor || "La Dirección";
        await crearNotificacion(destino, {
          type: "revision_aprobada",
          propertyId: "",
          propertyTitle: v.que || `tu ${v.t.etiqueta}`,
          userName: `${v.t.titulo} aprobad${v.t.g}`,
          userPhoto: null,
          text: `${por} aprobó ${v.de}. Ya podés descargar el PDF.`,
          url: v.t.url,
        }, {
          title: `${v.t.titulo} aprobad${v.t.g}`,
          body: corto(`${v.que ? v.que + ": " : ""}ya podés descargar el PDF.`, 120),
        }, `rev_apr_${uid}_${clave(v.t.campo + v.k + (x.revisadoAt || ""))}`);
      }
    } catch (e) { logger.warn(`notificarRechazo ${uid}/${v.k}:`, e.message); }
  }
  logger.info(`[revisiones] ${uid}: ${avisos.map((v) => v.tipo).join(", ")}`);
});

exports.notificarRevision = onDocumentUpdated("users/{uid}", async (event) => {
  const before = event.data && event.data.before ? event.data.before.data() : null;
  const after = event.data && event.data.after ? event.data.after.data() : null;
  if (!before || !after) return;

  const TIPOS = [
    { campo: "tasaciones", etiqueta: "Tasación" },
    { campo: "calcGastos", etiqueta: "Gastos y comisiones" },
    { campo: "calcTerrenos", etiqueta: "Cálculo de terreno" },
  ];
  // OJO: estos campos se guardan como MAPA, no como arreglo. El tasador escribe
  // `{ tasaciones: { [id]: rec } }`, así que `Array.isArray` daba false, contaba
  // cero antes y cero después, y la notificación no salía nunca. Se cuentan las
  // dos formas por si algún día alguno se guarda como lista.
  const cuantos = (v) => {
    if (Array.isArray(v)) return v.length;
    if (v && typeof v === "object") return Object.keys(v).length;
    return 0;
  };
  const nuevas = TIPOS.filter((t) => cuantos(after[t.campo]) > cuantos(before[t.campo]));
  if (!nuevas.length) return;

  const adm = await getAdminUser();
  if (!adm || adm.uid === event.params.uid) return;   // si la hizo el propio admin, no se avisa
  const agente = after.name || after.email || "Un agente";
  const que = nuevas.map((n) => n.etiqueta).join(" y ");
  await notificarDireccion(
    {
      type: "admin_pendiente",
      subtipo: "revision",
      propertyId: "",
      propertyTitle: "una revisión — miralas en el Panel de Administración",
      userName: "🧮 Revisión nueva",
      userPhoto: after.profilePhoto || null,
      text: `${agente} guardó ${que.toLowerCase()}. Está esperando tu revisión.`,
    },
    { title: "🧮 Revisión para mirar", body: `${agente} guardó ${que.toLowerCase()}.` }
  );
});

/* ============================================================================
   DESTACADOS
   ----------------------------------------------------------------------------
   Poner una propiedad arriba de todo por 30 días. Cuántas puede tener ACTIVAS a
   la vez cada agente lo define su RANGO, no un cupo mensual: lo que satura la
   vitrina es cuántas hay al mismo tiempo, no cuántas se activaron en el mes.

   Todo pasa por acá y NO por el navegador. La regla de Firestore bloquea
   'featured' para el cliente justamente para que el cupo no se pueda saltear
   escribiendo el campo a mano por SDK.

   Espejo de rangos.js. Va duplicado porque las Functions no comparten bundle con
   el front; si cambia allá, hay que cambiarlo acá.
   ========================================================================== */
const DESTACADOS_POR_RANGO = {
  ceo: 3, coo: 3, gerente_comercial: 3,
  asesor_elite: 3, asesor_senior: 2, asesor_semi_senior: 1, asesor_junior: 1,
  finanzas: 1, administracion: 1, marketing: 1,
};
const DESTACADO_DIAS = 30;
const DESTACADO_MIN_FOTOS = 12;
const DESTACADO_EXTRA_PUNTOS = 2;

// Cierres CONFIRMADOS de una propiedad: el actual y los que pasaron al historial
// (un alquiler que terminó, o una operación que se reemplazó por otra).
function cierresConfirmadosDe(p) {
  const l = [], vistos = new Set();
  const sumar = (c) => {
    if (!c || typeof c !== "object") return;
    const k = String(c.registradoEl || "");
    if (k && vistos.has(k)) return;   // la misma operación archivada dos veces cuenta una
    if (k) vistos.add(k);
    l.push(c);
  };
  if (p && p.cierreConfirmado === true) sumar(p.cierre);
  if (p && Array.isArray(p.cierresAnteriores)) p.cierresAnteriores.forEach(sumar);
  return l;
}
// Propiedades con algún cierre confirmado (actual o en el historial).
async function propiedadesConCierresConfirmados() {
  const [a, b] = await Promise.all([
    db.collection("properties").where("cierreConfirmado", "==", true).get(),
    db.collection("properties").where("tieneCierresAnteriores", "==", true).get(),
  ]);
  const vistos = new Map();
  a.docs.concat(b.docs).forEach((d) => { if (!vistos.has(d.id)) vistos.set(d.id, Object.assign({ id: d.id }, d.data())); });
  return Array.from(vistos.values());
}

/* Puntos disponibles del agente, calculados EN EL SERVIDOR.
   El saldo que muestra la app se arma en el navegador; si el cobro confiara en
   eso, un agente podría comprarse destacados sin tener puntos. */
async function puntosDisponibles(uid) {
  let ganados = 0, gastados = 0;
  // Los puntos NO están guardados: se calculan desde los cierres confirmados con
  // la MISMA cuenta que muestra la app (Mis Finanzas y Recompensas): por cada
  // cierre del agente (el del cierre, no el dueño de la propiedad), un punto por
  // cada US$100 completos de lo que le quedó, más su parte en los cierres en equipo
  // y los ajustes de la Dirección. Si acá se contara distinto, la app mostraría un
  // saldo y el servidor cobraría con otro.
  try {
    const cfgSnap = await db.doc("config/recompensas").get();
    const cfg = cfgSnap.exists ? cfgSnap.data() : {};
    const dolar = Number(cfg.dolarPesos) || 40;
    const porCien = Number(cfg.puntosPor100) || 1;
    const aUSD = (monto, moneda) => (moneda === "UYU" ? (dolar > 0 ? monto / dolar : 0) : monto);
    let perfil = {};
    try { const ps = await db.doc(`users/${uid}`).get(); if (ps.exists) perfil = ps.data() || {}; } catch (e) { /* sin perfil: sin estimación */ }
    for (const p of await propiedadesConCierresConfirmados()) {
      for (const c of cierresConfirmadosDe(p)) {
        const delCierre = String(c.agenteUid || p.ownerId || "");
        if (delCierre === uid) {
          let g = (c.gananciaAgente != null && c.gananciaAgente !== "" && isFinite(Number(c.gananciaAgente))) ? Number(c.gananciaAgente) : null;
          if (g == null) {
            // Cierres viejos sin la ganancia cargada: se estima con su % de comisión, como la app.
            const precio = Number(c.precio) || 0;
            const comAg = c.tipo === "venta"
              ? precio * ((c.agencyPct != null ? Number(c.agencyPct) : 3) / 100)
              : precio * (c.agencyMonths != null ? Number(c.agencyMonths) : 1);
            const pct = c.tipo === "venta" ? Number(perfil.commissionSale) : Number(perfil.commissionRent);
            g = pct ? comAg * pct / 100 : 0;
          }
          ganados += Math.floor(aUSD(g, c.moneda) / 100) * porCien;
        } else {
          const mia = (Array.isArray(c.participantes) ? c.participantes : []).find((x) => x && x.uid === uid);
          const m = mia ? Number(mia.monto) || 0 : 0;
          if (m) ganados += Math.floor(aUSD(m, c.moneda) / 100) * porCien;
        }
      }
    }
    const aj = await db.collection("ajustesFinancieros").where("agenteUid", "==", uid).get();
    aj.docs.forEach((d) => { ganados += Number((d.data() || {}).puntos) || 0; });
  } catch (e) { logger.warn("puntosDisponibles ganados:", e.message); }
  try {
    const q = await db.collection("canjes").where("agenteUid", "==", uid).get();
    q.docs.forEach((d) => {
      const c = d.data();
      if (c.status !== "rechazado") gastados += Number(c.costoPuntos || 0);
    });
  } catch (e) { logger.warn("puntosDisponibles:", e.message); }
  return Math.max(0, ganados - gastados);
}

/** Cupo del agente. Sin rango cargado no puede destacar nada. */
function cupoDestacados(perfil) {
  if (!perfil) return 0;
  if (String(perfil.email || "").toLowerCase() === ADMIN_EMAIL) return 3;
  return DESTACADOS_POR_RANGO[String(perfil.rank || "")] || 0;
}

/* ¿La ficha está lo bastante completa como para ocupar la vitrina?
   No se recalcula el % de Mercado Libre / InfoCasas: ese puntaje se arma en el
   navegador y no queda guardado. Se exige lo que sí se puede verificar acá y es
   lo que realmente hace que un aviso rinda arriba. */
function fichaListaParaDestacar(p) {
  const faltan = [];
  const fotos = Array.isArray(p.images) ? p.images.length : 0;
  if (fotos < DESTACADO_MIN_FOTOS) faltan.push(`${DESTACADO_MIN_FOTOS} fotos (tenés ${fotos})`);
  if (!String(p.title || "").trim()) faltan.push("título");
  if (String(p.description || "").trim().length < 100) faltan.push("una descripción de al menos 100 caracteres");
  if (!(Number(p.price) > 0)) faltan.push("precio");
  const u = p.ubicacion || {};
  if (u.lat == null || u.lng == null) faltan.push("el pin en el mapa");
  return faltan;
}

/* ============================================================================
   ENTITLEMENTS DE DESTACADOS
   ----------------------------------------------------------------------------
   INVARIANTE PRINCIPAL: el tiempo pertenece al DESTACADO, no a la propiedad.
   Asignar o cambiar de propiedad NUNCA mueve 'validUntil'.

   Antes, activarDestacado escribía featuredHasta = ahora + 30 días sin mirar
   nada previo, y quitarDestacado limpiaba el campo gratis. Eso permitía:
   destaco A, mañana la saco y destaco B con 30 días nuevos, pasado vuelvo a A.
   El destacado quedaba encendido para siempre. Los 30 días no limitaban nada.

   MODELO
     - Destacados de RANGO: ciclo de mes calendario. Vencen el día 1 del mes
       siguiente sin importar cuándo se asignaron. Reasignables sin costo.
     - Destacado COMPRADO: 30 días exactos desde la compra, uno solo a la vez,
       sin regeneración. Solo se puede comprar con TODOS los slots de rango
       ocupados. Los puntos no se devuelven nunca.

   PROYECCIÓN: properties.featured / featuredHasta siguen existiendo porque
   propiedad.html es pública y no puede leer los entitlements del agente. Son
   una copia; la autoridad es el entitlement. Se escriben SIEMPRE en la misma
   transacción: si falla, no cambia ninguno de los dos.
   ========================================================================== */

/** Ciclo de mes calendario en hora de Montevideo. */
function cicloActual(ahora) {
  const d = ahora ? new Date(ahora) : new Date();
  const y = d.getUTCFullYear(), m = d.getUTCMonth();
  const desde = new Date(Date.UTC(y, m, 1));
  const hasta = new Date(Date.UTC(y, m + 1, 1));
  return {
    cycleId: `${y}-${String(m + 1).padStart(2, "0")}`,
    validFrom: desde.toISOString(),
    validUntil: hasta.toISOString(),
  };
}

function entCol(uid) { return db.collection(`users/${uid}/featuredEntitlements`); }

/** Un entitlement está vivo si todavía no venció. */
function entVivo(e, ahora) {
  const hasta = e.validUntil ? Date.parse(e.validUntil) : 0;
  return hasta > (ahora || Date.now());
}

/** Deja rastro de cada movimiento. El agente no puede escribir acá. */
async function historial(uid, entId, accion, datos) {
  try {
    await entCol(uid).doc(entId).collection("history").add({
      accion, at: new Date().toISOString(), ...datos,
    });
  } catch (e) { logger.warn("historial destacados:", e.message); }
}

/* MIGRACIÓN LEGACY — corre una sola vez por agente.
   Los destacados que ya estaban vivos conservan su featuredHasta: no le
   cortamos la campaña a nadie ni le regalamos un reinicio hasta octubre.
   Cada uno consume un slot mientras siga vigente, si no la migración terminaría
   regalando capacidad (destacado viejo + slot del ciclo nuevo = dos).
   Fecha inválida o vacía = vencido: se limpia la proyección y no se crea nada.
   Inventarle 30 días a un dato roto sería peor. */
async function migrarLegacy(uid) {
  const marca = db.doc(`users/${uid}/featuredEntitlements/_migracion`);
  const ya = await marca.get();
  if (ya.exists) return;

  const props = await db.collection("properties")
    .where("ownerId", "==", uid).where("featured", "==", true).get();
  const ahora = Date.now();
  let creados = 0, limpiados = 0;

  for (const d of props.docs) {
    const p = d.data();
    const hasta = p.featuredHasta ? Date.parse(p.featuredHasta) : NaN;
    const valido = Number.isFinite(hasta) && hasta > ahora;
    if (!valido) {
      await d.ref.update({ featured: false, featuredHasta: "", featuredPor: "" });
      limpiados++;
      continue;
    }
    const id = `legacy_${d.id}`;
    await entCol(uid).doc(id).set({
      source: "legacy_migration",
      legacyType: p.extraPago ? "paid" : "rank",
      slotNumber: 0,
      cycleId: "legacy",
      validFrom: p.featuredDesde || new Date(ahora).toISOString(),
      validUntil: new Date(hasta).toISOString(),
      propertyId: d.id,
      status: "assigned",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await historial(uid, id, "migrado", { propertyId: d.id, validUntil: new Date(hasta).toISOString() });
    creados++;
  }
  await marca.set({ at: new Date().toISOString(), creados, limpiados });
  if (creados || limpiados) {
    logger.info(`migrarLegacy ${uid}: ${creados} migrados, ${limpiados} limpiados`);
  }
}

/* Crea los entitlements de rango que falten para el ciclo en curso.
   Perezoso: se llama al leer o al activar. No depende del cron, así que un
   agente que entra el 20 recibe sus slots en el momento.
   Los legacy vigentes descuentan: nunca más slots que los del rango. */
async function ensureEntitlements(uid, perfil) {
  await migrarLegacy(uid);
  const ciclo = cicloActual();
  const ahora = Date.now();
  const cupo = cupoDestacados(perfil);

  const snap = await entCol(uid).get();
  const vivos = snap.docs
    .filter((d) => d.id !== "_migracion")
    .map((d) => ({ id: d.id, ...d.data() }))
    .filter((e) => entVivo(e, ahora));

  const deRango = vivos.filter((e) => e.source !== "points" && e.legacyType !== "paid").length;
  const faltan = Math.max(0, cupo - deRango);

  for (let i = 0; i < faltan; i++) {
    const n = deRango + i + 1;
    const id = `rank_${ciclo.cycleId}_${n}`;
    if (vivos.some((e) => e.id === id)) continue;
    await entCol(uid).doc(id).set({
      source: "rank",
      slotNumber: n,
      cycleId: ciclo.cycleId,
      validFrom: new Date().toISOString(),
      validUntil: ciclo.validUntil,
      propertyId: null,
      status: "available",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await historial(uid, id, "creado", { cycleId: ciclo.cycleId, validUntil: ciclo.validUntil });
    vivos.push({ id, source: "rank", propertyId: null, status: "available", validUntil: ciclo.validUntil, slotNumber: n });
  }
  return vivos;
}

/** Entitlements vivos del agente, ya asegurados para el ciclo. */
async function entitlementsVivos(uid) {
  const uSnap = await db.doc(`users/${uid}`).get();
  const perfil = uSnap.exists ? uSnap.data() : null;
  return ensureEntitlements(uid, perfil);
}

exports.activarDestacado = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const uid = request.auth.uid;
  const email = String(request.auth.token.email || "").toLowerCase();
  const propertyId = String((request.data && request.data.propertyId) || "");
  if (!propertyId) throw new HttpsError("invalid-argument", "Falta la propiedad.");

  const [uSnap, pSnap] = await Promise.all([
    db.doc(`users/${uid}`).get(),
    db.doc(`properties/${propertyId}`).get(),
  ]);
  const perfil = uSnap.exists ? uSnap.data() : null;
  if (!perfil || perfil.status !== "approved") throw new HttpsError("permission-denied", "Tu cuenta no está aprobada.");
  if (!pSnap.exists) throw new HttpsError("not-found", "La propiedad no existe.");
  const p = pSnap.data();

  const esDir = await esDireccion(uid, email);
  if (p.ownerId !== uid && !esDir) throw new HttpsError("permission-denied", "Solo podés destacar tus propias propiedades.");

  const st = p.status || "available";
  if (st !== "available") throw new HttpsError("failed-precondition", "Solo se pueden destacar propiedades disponibles.");

  const faltan = fichaListaParaDestacar(p);
  if (faltan.length) {
    throw new HttpsError("failed-precondition", "Para destacarla, la ficha necesita: " + faltan.join(", ") + ".");
  }

  // El cupo se mide sobre el DUEÑO, no sobre quien aprieta el botón: si la
  // Dirección destaca el aviso de un agente, gasta el slot de ese agente.
  const duenoUid = p.ownerId || uid;
  const duenoPerfil = duenoUid === uid ? perfil : (await db.doc(`users/${duenoUid}`).get()).data();
  const cupo = cupoDestacados(duenoPerfil);
  if (cupo <= 0) throw new HttpsError("failed-precondition", "Tu rango todavía no tiene destacados disponibles.");

  const vivos = await ensureEntitlements(duenoUid, duenoPerfil);
  const ahora = Date.now();

  if (vivos.some((e) => e.propertyId === propertyId)) {
    throw new HttpsError("already-exists", "Esta propiedad ya está destacada.");
  }

  const libres = vivos.filter((e) => !e.propertyId);
  const quiereExtra = !!(request.data && request.data.conExtra);
  let entId = libres.length ? libres[0].id : null;
  let cobrarExtra = false;

  if (!entId) {
    if (!quiereExtra) {
      throw new HttpsError("resource-exhausted",
        `Ya tenés ${cupo} ${cupo === 1 ? "destacado activo" : "destacados activos"}. ` +
        `Podés sumar uno extra por ${DESTACADO_EXTRA_PUNTOS} puntos, cambiar la propiedad de uno, o esperar a que venza.`);
    }
    // Un solo extra a la vez. La fuente de verdad es el entitlement, no el
    // campo extraPago de la propiedad: ese se podía alterar desde el cliente.
    if (vivos.some((e) => e.source === "points" || e.legacyType === "paid")) {
      throw new HttpsError("resource-exhausted", "Ya tenés un destacado extra activo. Solo se permite uno a la vez.");
    }
    const saldo = await puntosDisponibles(duenoUid);
    if (saldo < DESTACADO_EXTRA_PUNTOS) {
      throw new HttpsError("failed-precondition",
        `Te faltan puntos: el extra cuesta ${DESTACADO_EXTRA_PUNTOS} y tenés ${saldo}.`);
    }
    cobrarExtra = true;
  }

  // El cobro va ANTES de destacar: si falla el canje, la propiedad no queda
  // destacada gratis.
  if (cobrarExtra) {
    await db.collection("canjes").add({
      agenteUid: duenoUid,
      concepto: `Destacado extra · ${p.title || "propiedad"}`,
      costoPuntos: DESTACADO_EXTRA_PUNTOS,
      status: "aprobado",
      tipo: "destacado",
      propertyId,
      createdAt: new Date().toISOString(),
    });
    const desde = new Date(ahora);
    const hasta = new Date(ahora + DESTACADO_DIAS * 86400000);
    entId = `paid_${ahora}`;
    await entCol(duenoUid).doc(entId).set({
      source: "points",
      slotNumber: 0,
      cycleId: "paid",
      validFrom: desde.toISOString(),
      validUntil: hasta.toISOString(),
      propertyId: null,
      status: "available",
      costoPuntos: DESTACADO_EXTRA_PUNTOS,
      createdAt: desde.toISOString(),
      updatedAt: desde.toISOString(),
    });
    await historial(duenoUid, entId, "comprado", { costoPuntos: DESTACADO_EXTRA_PUNTOS, validUntil: hasta.toISOString() });
  }

  // Asignación atómica: el entitlement y su proyección en la propiedad se
  // escriben juntos. Si dos toques rápidos compiten por el mismo slot, uno solo
  // pasa. Nunca se toca validUntil: acá está el invariante del sistema.
  const entRef = entCol(duenoUid).doc(entId);
  const hastaFinal = await db.runTransaction(async (tx) => {
    const eDoc = await tx.get(entRef);
    if (!eDoc.exists) throw new HttpsError("not-found", "El destacado ya no existe.");
    const e = eDoc.data();
    if (e.propertyId) throw new HttpsError("aborted", "Ese destacado se acaba de ocupar. Probá de nuevo.");
    if (!entVivo(e)) throw new HttpsError("failed-precondition", "Ese destacado ya venció.");
    tx.update(entRef, {
      propertyId, status: "assigned", updatedAt: new Date().toISOString(),
    });
    tx.update(pSnap.ref, {
      featured: true,
      featuredDesde: new Date().toISOString(),
      featuredHasta: e.validUntil,
      featuredPor: uid,
      featuredEntitlementId: entId,
      extraPago: e.source === "points",
    });
    return e.validUntil;
  });

  await historial(duenoUid, entId, "asignado", { propertyId, por: uid, validUntil: hastaFinal });
  await registrarLog(propertyId, "destacado activado", true, `hasta ${hastaFinal} · slot ${entId}`);
  const usados = vivos.filter((e) => e.propertyId).length + 1;
  return { ok: true, hasta: hastaFinal, usados, cupo, entitlementId: entId };
});

/* Libera el destacado de una propiedad. Ya NO hay exploit: el entitlement
   conserva su validUntil, así que reasignarlo no regala tiempo. */
exports.quitarDestacado = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const uid = request.auth.uid;
  const email = String(request.auth.token.email || "").toLowerCase();
  const propertyId = String((request.data && request.data.propertyId) || "");
  if (!propertyId) throw new HttpsError("invalid-argument", "Falta la propiedad.");
  const pSnap = await db.doc(`properties/${propertyId}`).get();
  if (!pSnap.exists) throw new HttpsError("not-found", "La propiedad no existe.");
  const p = pSnap.data();
  const esDir = await esDireccion(uid, email);
  if (p.ownerId !== uid && !esDir) throw new HttpsError("permission-denied", "No es tu propiedad.");

  const duenoUid = p.ownerId || uid;
  const entId = p.featuredEntitlementId || null;
  const entRef = entId ? entCol(duenoUid).doc(entId) : null;

  await db.runTransaction(async (tx) => {
    if (entRef) {
      const eDoc = await tx.get(entRef);
      if (eDoc.exists) {
        tx.update(entRef, { propertyId: null, status: "available", updatedAt: new Date().toISOString() });
      }
    }
    tx.update(pSnap.ref, {
      featured: false, featuredHasta: "", featuredPor: "",
      featuredEntitlementId: null, extraPago: false,
    });
  });
  if (entId) await historial(duenoUid, entId, "liberado", { propertyId, por: uid });
  return { ok: true };
});

/** Estado de los destacados del agente. Lo consulta la tarjeta. */
exports.estadoDestacados = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const uid = request.auth.uid;
  const uSnap = await db.doc(`users/${uid}`).get();
  const perfil = uSnap.exists ? uSnap.data() : null;
  const cupo = cupoDestacados(perfil);
  const vivos = await ensureEntitlements(uid, perfil);
  const usados = vivos.filter((e) => e.propertyId);
  return {
    cupo,
    usados: usados.length,
    ids: usados.map((e) => e.propertyId),
    puedeComprarExtra: usados.length >= cupo
      && !vivos.some((e) => e.source === "points" || e.legacyType === "paid"),
    costoExtra: DESTACADO_EXTRA_PUNTOS,
    slots: vivos.map((e) => ({
      id: e.id,
      tipo: e.source === "points" || e.legacyType === "paid" ? "comprado" : "rango",
      propertyId: e.propertyId || null,
      validUntil: e.validUntil,
    })),
  };
});

/* LIMPIEZA, no exactitud. Quién está vencido lo decide la fecha, no este cron:
   el cliente usa isEffectivelyFeatured() y no espera a las 7:05. Acá solo se
   apagan proyecciones viejas y se liberan entitlements de propiedades que
   salieron del mercado, conservando su validUntil. */
exports.vencerDestacados = onSchedule(
  { schedule: "5 7 * * *", timeZone: "America/Montevideo" },
  async () => {
    const snap = await db.collection("properties").where("featured", "==", true).get();
    const ahora = Date.now();
    let vencidos = 0, liberados = 0;
    for (const d of snap.docs) {
      const p = d.data();
      const hasta = p.featuredHasta ? Date.parse(p.featuredHasta) : 0;
      const fueraDeJuego = (p.status && p.status !== "available");
      const venció = !hasta || hasta <= ahora;
      if (!venció && !fueraDeJuego) continue;

      const duenoUid = p.ownerId || null;
      const entId = p.featuredEntitlementId || null;
      await d.ref.update({
        featured: false, featuredHasta: "", featuredPor: "",
        featuredEntitlementId: null, extraPago: false,
      });
      // Si la propiedad salió del mercado el destacado NO se pierde: vuelve a
      // estar disponible con los días que le quedaban. Si venció, no hay nada
      // que devolver.
      if (duenoUid && entId && !venció && fueraDeJuego) {
        try {
          await entCol(duenoUid).doc(entId).update({
            propertyId: null, status: "available", updatedAt: new Date().toISOString(),
          });
          await historial(duenoUid, entId, "liberado_por_cierre", { propertyId: d.id, status: p.status });
          liberados++;
        } catch (e) { logger.warn("vencerDestacados: liberar", e.message); }
      }
      vencidos++;
      try {
        const dueno = duenoUid ? (await db.doc(`users/${duenoUid}`).get()) : null;
        if (dueno && dueno.exists) {
          await crearNotificacion(
            { uid: duenoUid, ...dueno.data() },
            {
              type: "destacado_vencido",
              propertyId: d.id,
              propertyTitle: p.title || "",
              userName: "⭐ Destacado terminado",
              text: fueraDeJuego
                ? "La propiedad ya no está disponible, así que se liberó el destacado con los días que le quedaban. Podés usarlo en otra."
                : "Se cumplió el período del destacado. Te quedó el lugar libre para destacar otra.",
            },
            { title: "⭐ Destacado terminado", body: p.title || "Tenés un lugar libre." },
            `destvenc_${d.id}_${Math.floor(ahora / 86400000)}`
          );
        }
      } catch (e) { logger.warn("vencerDestacados: aviso", e); }
    }
    // Marca vencidos los entitlements pasados de fecha, para que no queden
    // contando en ensureEntitlements ni en el panel del agente.
    try {
      const users = await db.collection("users").get();
      for (const u of users.docs) {
        const es = await entCol(u.id).get();
        for (const e of es.docs) {
          if (e.id === "_migracion") continue;
          const dat = e.data();
          if (dat.status !== "expired" && !entVivo(dat, ahora)) {
            await e.ref.update({ status: "expired", updatedAt: new Date().toISOString() });
          }
        }
      }
    } catch (e) { logger.warn("vencerDestacados: expirar entitlements", e.message); }
    logger.info(`vencerDestacados: ${vencidos} apagados, ${liberados} destacados liberados`);
  }
);

/* ============================================================================
   ELIMINAR AGENTE (de verdad)
   ----------------------------------------------------------------------------
   El panel borraba solo el documento de Firestore. La cuenta de Authentication
   quedaba viva, así que la persona podía volver a iniciar sesión — y la
   reparación automática de app.js ("cuenta sin perfil, la creamos") le rearmaba
   el perfil en 'pending'. Resultado: el eliminado reaparecía en la Bandeja como
   agente esperando aprobación.
   Acá se borra la cuenta de Authentication. El perfil de Firestore lo limpia
   solo el trigger limpiarPerfilAlBorrarse.

   Y antes de borrar, su cartera pasa a otro (aUid). Borrar sin traspasar dejaba
   las propiedades publicadas con el nombre y el WhatsApp del que se fue, sus
   clientes sin nadie que los atienda (y sin recordatorios), y ya no había de
   dónde reasignarlos: el botón "Transferir cartera" está en su fila de Equipo,
   que desaparece con la cuenta. Ahora, si tiene algo a su nombre, no se borra
   hasta que se diga a quién pasa.
   ========================================================================== */
exports.eliminarAgente = onCall({ timeoutSeconds: 300 }, async (request) => {
  // Borrar una cuenta es irreversible. La hace la Dirección: el CEO a cualquiera
  // (menos a sí mismo) y la COO solo a quien está por debajo de su rango.
  const actor = await exigirDireccion(request, "Solo la Dirección puede eliminar una cuenta.");
  const objetivo = String((request.data && request.data.uid) || "");
  const aUid = String((request.data && request.data.aUid) || "");
  if (!objetivo) throw new HttpsError("invalid-argument", "Falta el agente.");
  if (objetivo === actor.uid) throw new HttpsError("failed-precondition", "No podés eliminar tu propia cuenta.");

  const oSnap = await db.doc(`users/${objetivo}`).get();
  const o = oSnap.exists ? oSnap.data() : null;
  if (esPerfilCEO(o)) {
    throw new HttpsError("failed-precondition", "La cuenta del CEO no se puede eliminar.");
  }
  // Red de seguridad: aunque su perfil no existiera, la cuenta del CEO se
  // reconoce por el correo con el que inicia sesión.
  try {
    const cuenta = await admin.auth().getUser(objetivo);
    if (String(cuenta.email || "").toLowerCase() === ADMIN_EMAIL) {
      throw new HttpsError("failed-precondition", "La cuenta del CEO no se puede eliminar.");
    }
  } catch (e) {
    if (e instanceof HttpsError) throw e;
    // Sin cuenta en Authentication: más abajo se limpia solo el perfil.
  }
  if (!puedeAdministrarA(actor, objetivo, o)) {
    throw new HttpsError("permission-denied", "No podés eliminar a alguien de tu mismo rango o superior.");
  }

  const quien = (o && (o.name || o.email)) || objetivo;

  // ---- Su cartera: primero se pasa, después se borra ----
  let resumen = null;
  if (aUid) {
    if (aUid === objetivo) throw new HttpsError("invalid-argument", "Elegí a otro agente para quedarse con su cartera.");
    const aSnap = await db.doc(`users/${aUid}`).get();
    if (!aSnap.exists) throw new HttpsError("not-found", "El agente que iba a recibir la cartera no existe.");
    if (!destinoValido(aSnap.data())) throw new HttpsError("failed-precondition", "El agente que iba a recibir la cartera no tiene la cuenta aprobada.");
    // Si algo falla acá, la cuenta NO se borra: lo que ya se movió queda movido
    // y al reintentar se sigue con lo que falta.
    resumen = await moverCartera(actor, objetivo, aUid,
      { propiedades: true, clientes: true, gestiones: true, agenda: true },
      { de: o || {}, a: aSnap.data(), motivo: "baja del agente", limpiar: true });
  } else {
    const p = await carteraPendiente(objetivo);
    const tiene = [p.propiedades && "propiedades", p.clientes && "clientes", p.gestiones && "gestiones", p.agenda && "visitas agendadas"].filter(Boolean);
    if (tiene.length) {
      const lista = tiene.length === 1 ? tiene[0] : tiene.slice(0, -1).join(", ") + " y " + tiene[tiene.length - 1];
      throw new HttpsError("failed-precondition", `${quien} todavía tiene ${lista} a su nombre. Elegí a quién pasan antes de eliminar la cuenta.`);
    }
    await limpiarRastros(objetivo);
  }

  let authBorrada = false;
  try {
    await admin.auth().deleteUser(objetivo);
    authBorrada = true;   // el trigger limpiarPerfilAlBorrarse borra el perfil
  } catch (e) {
    // Si la cuenta ya no existía en Authentication, igual hay que sacar el perfil.
    if (e && e.code === "auth/user-not-found") {
      try { await db.doc(`users/${objetivo}`).delete(); } catch (e2) { /* ya no estaba */ }
    } else {
      logger.error("eliminarAgente:", e);
      throw new HttpsError("internal", "No se pudo eliminar la cuenta: " + (e.message || "") +
        (resumen ? " (su cartera ya pasó al agente elegido)" : ""));
    }
  }
  const movido = resumen
    ? ` · cartera: ${resumen.propiedades} prop., ${resumen.clientes} clientes, ${resumen.gestiones} gestiones, ${resumen.agenda} eventos`
    : "";
  await registrarLog("", "agente eliminado", true, `${quien}${authBorrada ? "" : " (solo perfil: no tenía cuenta)"}${movido} · por ${actor.nombre}`);
  return Object.assign({ ok: true, authBorrada }, resumen || {});
});


/* ============================================================================
   FICHAS DE REUNIÓN INDIVIDUAL (admin.html → Desempeño)
   ----------------------------------------------------------------------------
   La Dirección arma la ficha de cada agente: los números salen solos del CRM y
   el resto (diagnóstico, compromisos, plan) se escribe en la reunión. Acá se
   GUARDAN, para ver en la próxima reunión qué se había acordado.

   Van por esta función y no directo a Firestore a propósito: la colección
   fichasReunion no tiene regla para nadie, así que ningún agente puede leer lo
   que se escribió sobre él o sobre un compañero. Rige la regla de niveles de
   siempre: la COO ve y escribe las fichas de quien está por debajo de ella; las
   de ella (si el CEO le hace una) solo las ve el CEO.
   ========================================================================== */
const FICHA_ESTADOS = ["verde", "amarillo", "rojo"];
const FICHA_FILAS = ["contactos", "seguimientos", "reuniones", "visitas", "tasaciones", "propiedades", "cierres"];
const FICHA_ITEMS_AMARILLO = ["contactos", "seguimientos", "reuniones", "crm", "puntual"];
const FICHA_ITEMS_ROJO = ["contactos", "seguimientos", "reuniones", "captacion", "crm"];

// Se guarda solo lo que la ficha tiene, con largo máximo: nada de lo que mande
// el navegador entra tal cual.
function fichaLimpia(f, agente) {
  const T = (v, max) => String(v == null ? "" : v).replace(/\r\n?/g, "\n").trim().slice(0, max);
  const N = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.max(0, Math.min(99999, Math.round(n))) : 0; };
  const F = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : "");
  const E = (v) => (FICHA_ESTADOS.includes(v) ? v : "");
  const meses = (Array.isArray(f.meses) ? f.meses : []).slice(0, 2).map((m) => ({
    clave: /^\d{4}-\d{2}$/.test(String(m && m.clave)) ? String(m.clave) : "",
    etiqueta: T(m && m.etiqueta, 20),
  }));
  const actividad = (Array.isArray(f.actividad) ? f.actividad : [])
    .filter((r) => r && FICHA_FILAS.includes(r.clave))
    .slice(0, FICHA_FILAS.length)
    .map((r) => ({
      clave: r.clave,
      etiqueta: T(r.etiqueta, 40),
      valores: (Array.isArray(r.valores) ? r.valores : []).slice(0, 2).map(N),
      obs: T(r.obs, 160),
    }));
  const plan = (p, claves) => ({
    items: (p && Array.isArray(p.items) ? p.items : [])
      .filter((i) => i && claves.includes(i.clave))
      .map((i) => ({ clave: i.clave, marcado: i.marcado === true, texto: T(i.texto, 160) })),
    revision: F(p && p.revision),
  });
  const d = f.diagnostico || {};
  const c = f.compromisos || {};
  return {
    agenteUid: agente.uid,
    agenteNombre: T(f.agenteNombre || agente.nombre, 120),
    fecha: F(f.fecha) || new Date().toISOString().slice(0, 10),
    lider: T(f.lider, 120),
    estado: E(f.estado),
    estadoSugerido: E(f.estadoSugerido),
    motivoSugerido: T(f.motivoSugerido, 300),
    meses,
    actividad,
    objetivo20: T(f.objetivo20, 600),
    objetivoMes: T(f.objetivoMes, 600),
    diagnostico: {
      avance: T(d.avance, 600), falto: T(d.falto, 600), obstaculos: T(d.obstaculos, 600),
      mejorar: T(d.mejorar, 600), apoyo: T(d.apoyo, 600),
    },
    compromisos: {
      semanal: T(c.semanal, 300), mensual: T(c.mensual, 300),
      acciones: T(c.acciones, 900), proximaRevision: F(c.proximaRevision),
    },
    planAmarillo: plan(f.planAmarillo, FICHA_ITEMS_AMARILLO),
    planRojo: plan(f.planRojo, FICHA_ITEMS_ROJO),
    observaciones: T(f.observaciones, 1500),
    cartera: T(f.cartera, 400),
  };
}

exports.fichaReunion = onCall(async (request) => {
  const actor = await exigirDireccion(request, "Las fichas de reunión son de la Dirección.");
  const datos = request.data || {};
  const accion = String(datos.accion || "");
  const col = db.collection("fichasReunion");

  // Perfil del agente y control de nivel en un solo paso.
  async function agenteAdministrable(agenteUid) {
    const uidA = String(agenteUid || "");
    if (!uidA) throw new HttpsError("invalid-argument", "Falta el agente.");
    const s = await db.collection("users").doc(uidA).get();
    const u = s.exists ? s.data() : null;
    if (!u) throw new HttpsError("not-found", "El agente no existe.");
    if (!puedeAdministrarA(actor, uidA, u)) {
      throw new HttpsError("permission-denied", "No podés ver ni escribir fichas de alguien de tu mismo rango o superior.");
    }
    return { uid: uidA, nombre: u.name || u.email || "Agente" };
  }
  // Más nueva primero: por fecha de la reunión y, a igual fecha, por la última edición.
  const masNuevaPrimero = (a, b) => String(b.fecha || "").localeCompare(String(a.fecha || "")) ||
    String(b.actualizadoAt || "").localeCompare(String(a.actualizadoAt || ""));

  if (accion === "resumen") {
    // La última ficha de cada agente que el que pregunta puede administrar.
    const [fs, us] = await Promise.all([col.get(), db.collection("users").get()]);
    const usuarios = new Map(us.docs.map((d) => [d.id, d.data()]));
    const porAgente = {};
    fs.docs.forEach((d) => {
      const x = d.data();
      if (!x.agenteUid || !puedeAdministrarA(actor, x.agenteUid, usuarios.get(x.agenteUid) || null)) return;
      const r = {
        id: d.id, agenteUid: x.agenteUid, fecha: x.fecha || "", estado: x.estado || "",
        proximaRevision: (x.compromisos && x.compromisos.proximaRevision) || "",
        lider: x.lider || "", actualizadoAt: x.actualizadoAt || x.creadoAt || "", cantidad: 1,
      };
      const prev = porAgente[x.agenteUid];
      if (!prev) { porAgente[x.agenteUid] = r; return; }
      r.cantidad = prev.cantidad + 1;
      if (masNuevaPrimero(r, prev) < 0) porAgente[x.agenteUid] = r;
      else prev.cantidad = r.cantidad;
    });
    return { fichas: porAgente };
  }

  if (accion === "listar") {
    const ag = await agenteAdministrable(datos.agenteUid);
    const q = await col.where("agenteUid", "==", ag.uid).get();
    const lista = q.docs.map((d) => Object.assign({ id: d.id }, d.data())).sort(masNuevaPrimero).slice(0, 30);
    return { fichas: lista };
  }

  if (accion === "guardar") {
    const f = datos.ficha || {};
    const ag = await agenteAdministrable(f.agenteUid);
    const limpia = fichaLimpia(f, ag);
    const ahora = new Date().toISOString();
    limpia.actualizadoAt = ahora;
    limpia.actualizadoPor = actor.nombre;
    limpia.actualizadoPorUid = actor.uid;
    if (f.id) {
      const ref = col.doc(String(f.id));
      const s = await ref.get();
      if (!s.exists) throw new HttpsError("not-found", "Esa ficha ya no existe.");
      const vieja = s.data();
      if (vieja.agenteUid !== ag.uid) throw new HttpsError("failed-precondition", "La ficha es de otro agente.");
      limpia.creadoAt = vieja.creadoAt || ahora;
      limpia.creadoPor = vieja.creadoPor || actor.nombre;
      limpia.creadoPorUid = vieja.creadoPorUid || actor.uid;
      await ref.set(limpia);
      return { id: ref.id, actualizadoAt: ahora };
    }
    limpia.creadoAt = ahora;
    limpia.creadoPor = actor.nombre;
    limpia.creadoPorUid = actor.uid;
    const ref = await col.add(limpia);
    return { id: ref.id, actualizadoAt: ahora };
  }

  if (accion === "borrar") {
    const ref = col.doc(String(datos.id || ""));
    const s = await ref.get();
    if (!s.exists) return { ok: true };
    await agenteAdministrable(s.data().agenteUid);
    await ref.delete();
    return { ok: true };
  }

  throw new HttpsError("invalid-argument", "Acción desconocida.");
});

/* ============================================================================
   INFOCASAS — API DE INTEGRACIÓN (reemplaza al feed XML)
   ----------------------------------------------------------------------------
   Autenticación: API Key en el encabezado `apikey`.
   La publicación es ASINCRÓNICA: POST/PATCH /listing devuelve un task_id y hay
   que consultar GET /task para saber si terminó (COMPLETED o ERROR).

   RESPUESTAS DE INFOCASAS (Frank Payares, 31/08/2026):
     · El catálogo de ubicaciones es GET /location/download, no /location. Trae
       location_type "state" y "neighbourhood"; esos ids van en estate_id y
       neighbourhood_id.
     · GET /task exige el id en la ruta. Sin id da 404 SIEMPRE: no es una falla.
       El id es el task_id que devuelve el POST /listing.
     · /listing exige el header 'cookie' con el client_id, que sale de /client.
       Ese era el 401.
     · /client hoy devuelve una sola inmobiliaria: Malave Inmobiliaria,
       5f6430c5-a32f-11f1-bc84-06cab93c00b5.

   ⚠️  CUPO: la cuenta tiene initial_quota 50. Es un tope duro de avisos. Hoy la
   cartera anda cerca de ese número, así que antes de migrar hay que decidir qué
   entra. El feed XML no tenía este límite.

   ⚠️  POST /validate-listing NO valida: SINCRONIZA. Se le manda la lista de las
   propiedades que deben quedar activas y DA DE BAJA TODO LO QUE NO ESTÉ EN ELLA.
   Con la lista vacía elimina todos los avisos. No se usa hasta el final y con
   doble confirmación. (Confirmado por el equipo de InfoCasas, 28/08/2026.)

   No hay convivencia con el feed XML: cuando se cambia, se cambia entero.
   ========================================================================== */
const IC_API_BASE = (process.env.IC_API_BASE || "https://kong-qa.frcol.io/management/api/1.0").replace(/\/+$/, "");
const IC_API_KEY = process.env.IC_API_KEY || "";
// Opcional. Solo hace falta si algún día el apikey queda asociado a más de una
// inmobiliaria. Hoy /client devuelve una sola: Malave Inmobiliaria,
// 5f6430c5-a32f-11f1-bc84-06cab93c00b5 (verificado 31/08/2026).
const IC_CLIENT_ID = process.env.IC_CLIENT_ID || "";
// Código de agente de InfoCasas. Si el cliente no tiene ningún agente asociado,
// la API rechaza la creación por autenticación. Se da de alta en el panel de
// InfoCasas y el código se pone acá. Si un usuario del CRM tiene su propio
// icAgentId, ese gana sobre este valor.
const IC_CLIENT_AGENT = process.env.IC_CLIENT_AGENT || "";
// Webhook. El HUB.ID lo facilita InfoCasas (Frank, 01/09/2026). IC_WEBHOOK_URL
// es la URL de icWebhook una vez desplegada. IC_WEBHOOK_TOKEN es el valor que
// ellos mandan en el header VERIFY-TOKEN; si queda vacío el endpoint NO valida
// nada y cualquiera puede inyectar eventos falsos.
const IC_WEBHOOK_ID = process.env.IC_WEBHOOK_ID || "";
const IC_WEBHOOK_URL = process.env.IC_WEBHOOK_URL || "";
const IC_WEBHOOK_TOKEN = process.env.IC_WEBHOOK_TOKEN || "";

/* El client_id se pide una vez y se guarda en memoria. La instancia de la
   función vive un rato entre llamadas, así que esto ahorra un GET /client por
   cada publicación. */
let _icClient = null, _icClientAt = 0;

async function icClientId() {
  if (IC_CLIENT_ID) return IC_CLIENT_ID;
  if (_icClient && Date.now() - _icClientAt < 30 * 60 * 1000) return _icClient;
  const r = await icFetch("/client");
  if (!r.ok) throw new HttpsError("failed-precondition", `No se pudo leer /client (${r.status}). Sin client_id no se puede publicar.`);
  const lista = Array.isArray(r.data) ? r.data : (r.data && (r.data.data || r.data.results)) || [];
  if (!lista.length) throw new HttpsError("failed-precondition", "/client no devolvió ninguna inmobiliaria.");
  if (lista.length > 1) {
    // No adivinamos: publicar con el id equivocado significa cargar avisos en la
    // cuenta de otra inmobiliaria.
    const ids = lista.map((c) => `${c.name}=${c.id}`).join(" · ");
    throw new HttpsError("failed-precondition",
      `/client devolvió ${lista.length} inmobiliarias. Definí IC_CLIENT_ID en el .env. Opciones: ${ids}`);
  }
  _icClient = lista[0].id; _icClientAt = Date.now();
  return _icClient;
}

/** Llamada a la API de InfoCasas. Devuelve { ok, status, data }.
    conCookie: agrega el header 'cookie' con el client_id. Lo pide /listing;
    sin eso responde 401. (Confirmado por Frank Payares, 31/08/2026.) */
async function icFetch(path, { method = "GET", body = null, conCookie = false } = {}) {
  if (!IC_API_KEY) throw new HttpsError("failed-precondition", "Falta IC_API_KEY en el .env de functions.");
  // Los endpoints de consulta piden un valor dinámico en la URL para saltear
  // la caché de ellos (lo indica su documentación).
  // SIN barra final. Verificado con icExplorar el 29/08/2026: /client da 200 y
  // /client/ da 404. Es al revés de lo que sugería el 404 de Django que vimos en
  // el navegador, así que las rutas van tal cual las declara la documentación.
  const ruta = path;
  const sep = ruta.includes("?") ? "&" : "?";
  const url = IC_API_BASE + ruta + (method === "GET" ? `${sep}_=${Date.now()}` : "");
  // axios, igual que el resto del archivo (Mercado Libre). validateStatus en true
  // para manejar los errores acá y no con try/catch en cada llamada.
  const headers = { apikey: IC_API_KEY, "Content-Type": "application/json", Accept: "application/json" };
  if (conCookie) headers.cookie = await icClientId();
  const res = await axios({
    url, method,
    headers,
    data: body || undefined,
    timeout: 20000,
    validateStatus: () => true,
  });
  const ok = res.status >= 200 && res.status < 300;
  if (!ok) logger.warn(`InfoCasas ${method} ${path} -> ${res.status}`, res.data);
  // Se devuelve el content-type porque /location/download puede contestar un
  // archivo (CSV) en vez de JSON y hay que saberlo para parsearlo bien.
  return { ok, status: res.status, data: res.data, tipoContenido: String((res.headers && res.headers["content-type"]) || "") };
}

/* Trae el catálogo de ubicaciones de InfoCasas y lo guarda en Firestore.
   El endpoint correcto es /location/download, NO /location: ese daba 404 y nos
   tuvo trabados. Devuelve el catálogo completo con location_type ("state" o
   "neighbourhood"); esos ids son los que van en estate_id y neighbourhood_id al
   publicar. (Confirmado por Frank Payares, 31/08/2026.)

   Se guarda en lotes dentro de una subcolección porque un documento de Firestore
   tope en 1 MB y el catálogo de todo el país no entra. Antes se guardaba solo una
   muestra de 50, que no sirve para armar la equivalencia con nuestros barrios.
   No publica ni modifica nada: solo lee. */
exports.icUbicaciones = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const r = await icFetch("/location/download");
  if (!r.ok) {
    return { ok: false, status: r.status, detalle: r.data,
             pista: r.status === 401 || r.status === 403
               ? "La API Key fue rechazada. Revisá IC_API_KEY en el .env."
               : "Revisá IC_API_BASE o si cambió la ruta del catálogo." };
  }

  /* El nombre "download" ya avisa que puede no ser JSON. Se prueban las formas
     conocidas y, si ninguna sirve, se DEVUELVE LA FORMA REAL en vez de un cero
     sin explicación: un catálogo vacío y un parser equivocado se ven igual desde
     afuera, y eso nos costó una vuelta entera. */
  const d = r.data;
  let items = [];
  let comoSeLeyo = "";

  if (Array.isArray(d)) { items = d; comoSeLeyo = "array"; }
  else if (d && typeof d === "object") {
    for (const k of ["data", "results", "items", "locations", "content", "records", "rows"]) {
      if (Array.isArray(d[k])) { items = d[k]; comoSeLeyo = `objeto.${k}`; break; }
    }
  } else if (typeof d === "string") {
    const txt = d.trim();
    if (txt.startsWith("[") || txt.startsWith("{")) {
      try {
        const j = JSON.parse(txt);
        items = Array.isArray(j) ? j : (j.data || j.results || j.items || []);
        comoSeLeyo = "json-en-texto";
      } catch (e) { /* sigue abajo */ }
    }
    if (!items.length && txt.includes("\n")) {
      // CSV o TSV. Se detecta el separador por la primera línea.
      const lineas = txt.split(/\r?\n/).filter((l) => l.trim());
      const cab = lineas[0] || "";
      const sep = (cab.match(/;/g) || []).length > (cab.match(/,/g) || []).length ? ";"
        : (cab.includes("\t") ? "\t" : ",");
      const cols = cab.split(sep).map((c) => c.trim().replace(/^"|"$/g, ""));
      items = lineas.slice(1).map((l) => {
        const v = l.split(sep);
        const o = {};
        cols.forEach((c, i) => { o[c] = (v[i] || "").trim().replace(/^"|"$/g, ""); });
        return o;
      });
      comoSeLeyo = `csv(sep="${sep === "\t" ? "tab" : sep}")`;
    }
  }

  // Diagnóstico crudo: sale SIEMPRE, aunque el parseo haya funcionado.
  const diagnostico = {
    tipoContenido: r.tipoContenido,
    tipoJs: Array.isArray(d) ? "array" : typeof d,
    claves: d && typeof d === "object" && !Array.isArray(d) ? Object.keys(d).slice(0, 20) : null,
    largoTexto: typeof d === "string" ? d.length : null,
    inicio: typeof d === "string" ? d.slice(0, 500) : null,
    primerItem: items[0] || null,
    comoSeLeyo: comoSeLeyo || "no se pudo leer",
  };

  if (!items.length) {
    return { ok: false, cantidad: 0,
             pista: "La API respondió 200 pero no se reconoció el formato. Mirá 'diagnostico'.",
             diagnostico };
  }

  const tipo = (x) => String(x.location_type || x.locationType || x.type || "").toLowerCase();

  /* DEDUPLICACIÓN. El CSV devuelve cada ubicación TRES veces, variando solo
     state_name, que ademas viene mal: se resuelve contra la tabla de barrios en
     vez de la de departamentos. Ejemplo: Aguada llega con state_id 10
     (Montevideo, correcto) y state_name "Bañados de Carrasco", que es el barrio
     con id 10. Y todas las filas STATE traen state_id 1 sea cual sea el
     departamento.
     Por eso se descarta state_name y se deduplica por id + tipo.
     1.246 filas -> 415 ubicaciones reales: 20 departamentos y 395 barrios.
     (Reportado a Frank Payares el 31/08/2026.) */
  const vistos = new Set();
  const limpios = [];
  for (const x of items) {
    const t = tipo(x);
    if (!t) continue;                       // fila vacía del final del CSV
    const clave = `${t}:${x.id}`;
    if (vistos.has(clave)) continue;
    vistos.add(clave);
    limpios.push({
      id: String(x.id || "").trim(),
      name: String(x.name || "").trim(),    // vienen con espacios: "Aceguá "
      location_type: t,
      location_point: String(x.location_point || "").trim(),
      state_id: String(x.state_id || "").trim(),
      // state_name se omite a propósito: el dato es incorrecto en el origen.
    });
  }
  const filasCrudas = items.length;
  items = limpios;

  const states = items.filter((x) => tipo(x) === "state");
  const barrios = items.filter((x) => tipo(x) === "neighbourhood");
  const otros = items.filter((x) => tipo(x) !== "state" && tipo(x) !== "neighbourhood");

  try {
    const base = db.doc("adminData/infocasasUbicaciones");
    await base.set({
      actualizado: new Date().toISOString(),
      cantidad: items.length,
      states: states.length, neighbourhoods: barrios.length, otros: otros.length,
      comoSeLeyo,
      catalogoStates: states.slice(0, 500),
      ejemploBarrio: barrios[0] || items[0] || null,
      tiposVistos: [...new Set(items.map(tipo))],
    });
    const lotes = base.collection("lotes");
    const previos = await lotes.get();
    for (const doc of previos.docs) await doc.ref.delete();
    const paraLotes = barrios.length ? barrios : items;
    for (let i = 0; i < paraLotes.length; i += 400) {
      await lotes.doc(String(i / 400).padStart(3, "0")).set({ items: paraLotes.slice(i, i + 400) });
    }
  } catch (e) { logger.warn("icUbicaciones: no se pudo guardar", e.message); }

  return {
    ok: true, cantidad: items.length, filasCrudas,
    states: states.length, neighbourhoods: barrios.length, otros: otros.length,
    tiposVistos: [...new Set(items.map(tipo))],
    diagnostico,
    muestraStates: states.slice(0, 25),
    muestraBarrios: (barrios.length ? barrios : items).slice(0, 10),
  };
});

/* ============================================================================
   PUBLICACIÓN POR API (POST /listing)
   ----------------------------------------------------------------------------
   Convive con feedInfocasas (XML), que sigue vivo hasta el sunset. No se toca.

   El flujo es ASÍNCRONO y en tres pasos:
     1) POST /listing            -> devuelve task_id (NO publica todavía)
     2) GET  /task/{task_id}     -> COMPLETED o ERROR
     3) del resultado sale el listing_id, que hay que GUARDAR: es lo único que
        después permite editar o dar de baja el aviso.
   ========================================================================== */

/* PROPERTY_CONDITION de la ficha -> "condition" de la API.
   ATENCIÓN: los ids NO son los mismos que usa el feed XML. En el XML,
   "buen estado" es 4; en la API, 4 es "Remodelado" y "Bueno" es 3. Copiar la
   tabla del feed publicaría todas las propiedades usadas como remodeladas.
   "usado" va a 0 (sin especificar): no afirmamos un estado que el agente no
   declaró. */
const IC_API_CONDICION = {
  "nuevo": 1,            // Nueva marca
  "buen estado": 3,      // Bueno
  "renovado": 4,         // Remodelado
  "en construccion": 6,  // Desarrollo
  "usado": 0,            // Sin especificar
};

/* view_map: 0 punto geográfico, 1 oculto, 2 mostrar solo zona. */
function icApiViewMap(ficha) {
  const v = icNorm((ficha || {}).IC_UBICACION);
  if (v === "punto exacto") return 0;
  if (v === "punto aproximado") return 2;
  return 0;
}

/* Los teléfonos del CRM están guardados como los escribió cada agente: unos en
   formato local ("099394554"), otros ya internacional ("+59893713410"). El feed
   XML los mandaba crudos y InfoCasas los aceptaba, pero la API valida el formato
   y devuelve 400 "Enter a valid phone number".

   Uruguay: código 598, celulares de 9 dígitos que empiezan con 0 y se escriben
   sin ese 0 al internacionalizar (099394554 -> +59899394554). */
function icApiTelefono(tel) {
  let d = String(tel || "").replace(/\D/g, "");
  if (!d) return "";
  if (d.startsWith("00")) d = d.slice(2);          // prefijo de salida
  if (d.startsWith("598")) return "+" + d;          // ya viene con país
  if (d.startsWith("0")) d = d.slice(1);            // 099... -> 99...
  if (d.length < 8) return "";                      // demasiado corto: no se inventa
  /* Si el campo trae DOS números ("099394554 / 22001234") quedarían pegados en
     uno de 19 dígitos. Se toma el primero: en Uruguay, celular y fijo son 8
     dígitos sin el 0. Más de 9 es que hay basura pegada. */
  if (d.length > 9) d = d.slice(0, 8);
  return "+598" + d;
}

/* Arma el cuerpo del POST/PATCH /listing a partir de una propiedad del CRM.
   Devuelve { ok, payload, faltan } — si faltan campos obligatorios no se
   inventa nada: se informa y no se publica. */
/* El título para InfoCasas: espacios normales y, si es muy largo, cortado en un
   espacio antes de los 100 caracteres. No sabemos si tienen un tope; si lo
   hubiera y se pasara, rechazarían el aviso entero (también el precio). */
function icApiTitulo(t) {
  let s = String(t || "").replace(/\s+/g, " ").trim();
  if (s.length > 100) {
    const corte = s.lastIndexOf(" ", 100);
    s = s.slice(0, corte > 60 ? corte : 100);
  }
  return s.replace(/[\s|,;:–—·-]+$/, "").trim();
}

/* La versión de las fotos (icFotosVersion) va al final de cada dirección
   (&mvf=2). Firebase Storage la ignora y entrega el mismo archivo, pero para
   InfoCasas es una foto NUEVA y la vuelve a bajar. Sin esto, reenviar las
   mismas direcciones no servía: InfoCasas contestaba "ya recibí esto hoy"
   (FORWARDED) o no volvía a bajar una foto que antes no había podido bajar.
   La versión sube solo cuando hay que forzar las fotos: el reintento
   automático, los botones Actualizar y Reenviar y la publicación a mano. */
function icFotoConVersion(url, version) {
  const u = String(url || "");
  const v = Math.floor(Number(version) || 0);
  if (!u || v <= 0) return u;
  return u + (u.includes("?") ? "&" : "?") + "mvf=" + v;
}
/* Cuántas fotos tendría que mostrar InfoCasas: las distintas de las que se
   mandan (hasta 30). Una dirección repetida es una sola foto para el portal. */
function icFotosEsperadas(p) {
  return new Set(((p && p.images) || []).filter(Boolean).slice(0, 30).map(String)).size;
}

async function icApiPayload(p, propId, agente) {
  const F = p.ficha || {};
  const u = p.ubicacion || {};
  const faltan = [];

  /* external_code es el código con el que InfoCasas identifica el aviso. Los
     avisos que vinieron del XML lo tienen con el id del documento (verificado
     con icTomarControl el 24/09/2026: los 36 activos cruzaron por id), y ese id
     es único; el código de la ficha no siempre lo es (hay fichas con "000").
     Se respeta el que ya tenga el aviso (icIntegratorCode) para no cambiárselo
     al editar. Antes se mandaba el MAL-XXXXX y cada edición le habría cambiado
     el código a los 36 avisos. La referencia que ve el público en la
     descripción sigue siendo el MAL-XXXXX. */
  const externalCode = String(p.icIntegratorCode || propId || "").trim();
  if (!externalCode) faltan.push("código de propiedad");
  const referencia = String(F.PROPERTY_CODE || "").trim();

  const offer = IC_API_OFERTA[String(p.type || "").toLowerCase()];
  if (!offer) faltan.push(`tipo de operación no reconocido: "${p.type || ""}"`);

  const propertyType = IC_API_TIPO[icNorm(p.realEstateType)];
  if (!propertyType) {
    const sinCat = PORTAL_SIN_CATEGORIA[icNorm(p.realEstateType)];
    faltan.push(sinCat ? `InfoCasas no tiene la categoría "${sinCat}"` : `tipo de propiedad no reconocido: "${p.realEstateType || ""}"`);
  }

  const price = Number(p.price) || 0;
  if (!(price > 0)) faltan.push("precio");

  // area es obligatorio y positivo. Se prefiere lo edificado; si no hay, total.
  const ta = Number(p.totalArea) || 0, ca = Number(p.builtArea) || 0;
  const area = ca > 0 ? ca : ta;
  if (!(area > 0)) faltan.push("superficie");

  const lat = Number(u.lat != null ? u.lat : p.lat);
  const lng = Number(u.lng != null ? u.lng : p.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) faltan.push("pin de ubicación (lat/lng)");

  const depId = IC_DEPTOS[icNorm(p.departamento || u.departamento)];
  if (!depId) faltan.push(`departamento no reconocido: "${p.departamento || u.departamento || ""}"`);
  const zona = depId ? icZona(depId, p.ciudad || u.ciudad, u.barrio) : null;
  if (!zona) faltan.push("zona/barrio no mapeado");

  // address.address tiene maxLength 120 en el esquema: se recorta.
  const direccion = String(u.direccionVisible || u.direccion || "").trim().slice(0, 120);
  if (!direccion) faltan.push("dirección");

  const descripcion = String(p.description || "").trim();
  if (!descripcion) faltan.push("descripción");

  /* El estado NO se validaba acá. El feed XML sí lo hace y activarDestacado
     también, pero la publicación por API se saltaba el control: se podía mandar
     al portal una propiedad archivada, vendida o alquilada.
     'reserved' se deja pasar: sigue en el mercado y es normal publicarla. */
  const estado = String(p.status || "available");
  if (estado !== "available" && estado !== "reserved") {
    faltan.push(`la propiedad está en estado "${estado}" y no debería publicarse`);
  }

  // listing_contact es obligatorio y necesita al menos un mail y un teléfono.
  const mail = String((agente && agente.email) || "").trim();
  const telCrudo = String(p.ownerWhatsapp || (agente && (agente.whatsapp || agente.phone)) || "").trim();
  const tel = icApiTelefono(telCrudo);
  if (!mail) faltan.push("correo del agente");
  if (!tel) {
    faltan.push(telCrudo
      ? `el teléfono "${telCrudo}" no tiene un formato válido`
      : "teléfono del agente");
  }

  // Hasta 30 fotos según el esquema. El feed corta en 15; acá se aprovecha el
  // tope real, que es lo que mejora el aviso.
  const imgs = (p.images || []).filter(Boolean).slice(0, 30);
  if (!imgs.length) faltan.push("fotos");

  if (faltan.length) return { ok: false, faltan };

  /* El título. La API lo recibe en "title" (confirmado por Frank Payares el
     08/10/2026: no figuraba en la versión de la documentación que habíamos
     revisado). Sin él, InfoCasas arma uno genérico con el tipo y la operación
     ("Apartamento en Venta"). Vacío no se manda: queda el genérico. */
  const titulo = icApiTitulo(p.title);

  const payload = {
    external_code: externalCode,
    client_id: await icClientId(),
    offer,
    property_type: propertyType,
    ...(titulo ? { title: titulo } : {}),
    description: descripcion + (referencia ? `\n\nRef.: ${referencia}` : ""),
    price: Math.round(price),
    // SIEMPRE explícito: el default de la API es USD, así que omitirlo
    // publicaría un alquiler en pesos como si fueran dólares.
    currency: icApiCurrency(p.currency),
    area,
    stratum: IC_API_STRATUM_UY,
    address: { address: direccion },
    locations: {
      location_point: { longitude: lng, latitude: lat },
      view_map: icApiViewMap(F),
      estate_id: Number(depId),
      // OJO: en el POST el campo va SIN la "u" (neighborhood), mientras que el
      // catálogo CSV usa NEIGHBOURHOOD con "u". Escribirlo mal es rechazo.
      neighborhood_id: Number(zona),
    },
    listing_contact: {
      emails: [{ is_main: true, email: mail, sort_order: 0 }],
      phones: [{ phone: tel, is_whatsapp_number: true, is_click_to_call: true, sort_order: 0 }],
    },
    // Con la versión de las fotos (icFotosVersion): ver icFotoConVersion.
    photos: imgs.map((url, i) => ({ sort_order: i + 1, is_main: i === 0, image: icFotoConVersion(url, p.icFotosVersion) })),
  };

  /* El agente PROPIO del usuario gana sobre el general. Antes estaba al revés
     (IC_CLIENT_AGENT || icAgentId): con el general cargado, todos los avisos
     salían con el contacto de la agencia sin importar quién los captó, que es
     justo lo contrario de lo que se busca. El general queda como respaldo para
     quien todavía no tenga código propio. */
  const agentId = Number((agente && agente.icAgentId) || IC_CLIENT_AGENT || 0);
  if (agentId > 0) payload.client_agent = agentId;

  const cond = IC_API_CONDICION[icNorm(F.PROPERTY_CONDITION)];
  if (cond) payload.condition = cond;

  const rooms = icApiRooms(p.bedrooms);
  if (rooms) payload.rooms = rooms;
  const baths = icApiBaths(p.bathrooms);
  if (baths) payload.baths = baths;

  const cocheras = Number(F.PARKING_LOTS || 0) || (p.garage === "yes" ? 1 : 0);
  const garages = icApiGarages(cocheras);
  if (garages) payload.garages = garages;

  const plantas = icApiFloor(F.FLOORS);
  if (plantas) payload.floor = plantas;
  if (typeof F.UNIT_FLOOR === "number" && F.UNIT_FLOOR > 0) {
    payload.interior_floors = icApiFloor(F.UNIT_FLOOR);
  }

  if (typeof F.PROPERTY_AGE === "number") payload.age = icApiAge(F.PROPERTY_AGE);

  // living_area = área privada, solo para casa/lote según el esquema.
  const terreno = Number(F.LAND_AREA || 0);
  if (terreno > 0 && (propertyType === "house" || propertyType === "lot")) {
    payload.living_area = terreno;
  }

  const cats = icApiCategories(F);
  if (cats.length) payload.categories = cats;

  // administration solo aplica al alquiler y tiene su propia moneda (ver abajo):
  // la de los gastos comunes, que el formulario pide aparte.
  if (offer === "rent") {
    const gc = Number(p.commonExpenses) || 0;
    // Antes, sin gastos cargados se mandaba is_included: true, o sea que se le
    // AFIRMABA a InfoCasas que están incluidos en el alquiler. Es una suposición
    // y suele ser falsa: la ficha simplemente no tenía el dato. Publicar
    // "gastos incluidos" cuando no lo están es un reclamo del inquilino.
    /* Los campos vacíos de la ficha se rellenan con 0 automáticamente, así que
       commonExpenses = 0 significa "no tiene gastos comunes", no "no se sabe".
       Antes esto devolvía "faltan los gastos comunes" y BLOQUEABA la publicación
       de cualquier casa sin gastos, que es la situación normal. El feed XML
       nunca tuvo esa validación y publicaba bien.

       administration tiene su PROPIO currency, con el mismo default de USD
       (confirmado en la doc, 02/09/2026). Va explícito por la misma razón que el
       precio: omitirlo publicaría $24.600 de gastos como US$ 24.600. */
    if (p.commonExpensesIncluded === true) {
      payload.administration = { is_included: true };
    } else {
      payload.administration = {
        is_included: false,
        price: Math.round(gc),      // 0 = no tiene gastos comunes
        currency: icApiCurrency(p.commonExpensesCurrency || "UYU"),
      };
    }
  }

  const video = String(p.videoUrl || "");
  if (/youtu\.?be/i.test(video)) payload.video = video;

  return { ok: true, payload };
}

/* El id de la tarea viene anidado como { task: { id } }. Antes se buscaba
   task_id / taskId / data.task_id y ninguno existía: el POST creaba la tarea
   pero la función no sabía con qué consultarla y devolvía "no devolvió task_id"
   aunque la publicación estuviera en marcha. Se prueban todas las formas. */
/* El listing_id viene en task.content[0].listing_id, no en task.listing_id.
   Sin él no se puede editar ni dar de baja el aviso después, así que buscarlo en
   el lugar equivocado dejaba la propiedad publicada pero huérfana. */
/* El número de la propiedad en el portal (fr_property_id). Es el que aparece en
   la URL pública: infocasas.com.uy/detalle/{fr_property_id} (formato confirmado
   por Frank, 19/09/2026). Con él el enlace se arma solo y nadie tiene que pegarlo.
   Viene en task.content[0].fr_property_id, igual que el listing_id. */
function icFrPropertyIdDeTarea(d) {
  if (!d || typeof d !== "object") return null;
  const t = d.task || d;
  if (Array.isArray(t.content)) {
    for (const c of t.content) {
      if (c && c.fr_property_id) return String(c.fr_property_id);
    }
  }
  return null;
}

function icListingIdDeTarea(d) {
  if (!d || typeof d !== "object") return null;
  const t = d.task || d;
  if (Array.isArray(t.content)) {
    for (const c of t.content) {
      if (c && c.listing_id) return String(c.listing_id);
    }
  }
  if (Array.isArray(t.results) && t.results[0] && t.results[0].listing_id) {
    return String(t.results[0].listing_id);
  }
  return t.listing_id || t.listingId || null;
}

function icTaskId(d) {
  if (!d || typeof d !== "object") return null;
  const t = d.task || d.data || d;
  return t.id || t.task_id || t.taskId || d.task_id || d.taskId || null;
}

/* Consulta el estado de una tarea hasta que termina. La publicación es
   asíncrona: el POST solo encola. Se consulta con espera creciente para no
   golpear la API, que tiene límite de peticiones (429). */
async function icEsperarTarea(taskId, intentos) {
  /* 12 intentos con espera creciente ≈ 2 minutos. Antes eran 8 (~50 s) y la
     publicación de prueba tardó cinco minutos: toda publicación real habría
     terminado en TIMEOUT aunque saliera bien. El TIMEOUT no pierde nada -el
     task_id queda guardado y se consulta con icEstadoTarea- pero conviene que
     el caso normal no dependa de eso. */
  const max = intentos || 12;
  for (let i = 0; i < max; i++) {
    await new Promise((r) => setTimeout(r, 2000 + i * 2000));
    const r = await icFetch(`/task/${encodeURIComponent(taskId)}`, { conCookie: true });
    if (!r.ok) {
      if (r.status === 429) continue;  // throttled: se reintenta
      return { ok: false, status: r.status, detalle: r.data };
    }
    const d = r.data || {};
    const t = d.task || d;
    const estado = String(t.status || t.state || "").toUpperCase();
    /* READY NO es final: es "encolada". Verificado con la tarea de baja
       16a61d3a, que devolvió READY al instante y pasó a COMPLETED setenta
       segundos después. Contarlo como éxito hacía que la función avisara "listo"
       antes de que la operación terminara, y un fallo posterior pasaba
       inadvertido. Solo COMPLETED y equivalentes cierran la espera. */
    /* FORWARDED también cierra la espera: InfoCasas no la va a procesar (ya
       había recibido lo mismo hoy). Quien llama mira el resultado del aviso. */
    const OK = ["COMPLETED", "DONE", "SUCCESS", "FINISHED", "FORWARDED"];
    const MAL = ["ERROR", "FAILED", "REJECTED", "CANCELLED"];
    if (OK.includes(estado)) return { ok: true, estado, detalle: d };
    if (MAL.includes(estado)) return { ok: false, estado, detalle: d };
  }
  return { ok: false, estado: "TIMEOUT", detalle: "La tarea no terminó a tiempo. Se puede consultar más tarde con el task_id." };
}

/* Publica UNA propiedad en InfoCasas desde el modal de Portales.

   Pasa por icPublicar, el mismo camino que la publicación automática: con
   candado, sin duplicar, y mirando antes si quedó una tarea en curso. No espera
   a que InfoCasas termine (tarda minutos y la llamada del navegador corta a los
   70 segundos): manda, deja la propiedad "pendiente" y el webhook guarda el
   listing_id cuando InfoCasas avisa que terminó.

   Antes era solo de la Dirección. Ahora, igual que en Casas y Más, también la
   usa el agente dueño de la propiedad. dryRun devuelve el cuerpo sin enviarlo. */
exports.publicarEnInfocasas = onCall({ timeoutSeconds: 120 }, async (request) => {
  const propertyId = String((request.data && request.data.propertyId) || "");
  if (!propertyId) throw new HttpsError("invalid-argument", "Falta la propiedad.");
  const pSnap = await db.doc(`properties/${propertyId}`).get();
  if (!pSnap.exists) throw new HttpsError("not-found", "La propiedad no existe.");
  const p = pSnap.data();
  await exigirAgente(request, p);

  if (request.data && request.data.dryRun) {
    const uSnap = p.ownerId ? await db.doc(`users/${p.ownerId}`).get() : null;
    const armado = await icApiPayload(p, pSnap.id, uSnap && uSnap.exists ? uSnap.data() : {});
    if (!armado.ok) return { ok: false, faltan: armado.faltan };
    return { ok: true, dryRun: true, payload: armado.payload };
  }
  /* "Volver a publicar" con un aviso que el CRM cree vivo pero que InfoCasas
     ya no tiene: se confirma contra InfoCasas y se publica de nuevo (o se
     vincula otro aviso de la propiedad, si lo hay). Antes decía "ya publicada". */
  if (p.icListingId && p.icEstado !== "eliminado") return await icRepublicar(pSnap.ref, propertyId, p, "Volver a publicar");
  return await icPublicar(pSnap.ref, propertyId, { manual: true, esperar: false });
});

/* Consulta una tarea ya encolada. Útil cuando la publicación dio TIMEOUT: el
   task_id queda guardado en la propiedad y se puede retomar sin republicar. */
exports.icEstadoTarea = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const taskId = String((request.data && request.data.taskId) || "");
  if (!taskId) throw new HttpsError("invalid-argument", "Falta taskId.");
  const r = await icFetch(`/task/${encodeURIComponent(taskId)}`, { conCookie: true });
  return { ok: r.ok, status: r.status, detalle: r.data };
});

/* "Actualizar" del modal: vuelve a mandar la ficha completa al MISMO aviso.
   Sirve para forzar la sincronización si algo quedó distinto en el portal.

   No espera a que InfoCasas termine: puede tardar minutos y la llamada del
   navegador corta antes, así que el botón fallaba aunque el cambio saliera.
   Manda y vuelve; el resultado llega por el webhook, que guarda el motivo si
   InfoCasas lo rechaza (icUltimoError). Antes era solo de la Dirección; ahora
   también la usa el agente dueño, como en Casas y Más. */
exports.editarEnInfocasas = onCall(async (request) => {
  const propertyId = String((request.data && request.data.propertyId) || "");
  if (!propertyId) throw new HttpsError("invalid-argument", "Falta la propiedad.");
  const soloVistaPrevia = !!(request.data && request.data.dryRun);
  const pSnap = await db.doc(`properties/${propertyId}`).get();
  if (!pSnap.exists) throw new HttpsError("not-found", "La propiedad no existe.");
  const p = pSnap.data();
  await exigirAgente(request, p);

  const listingId = String(p.icListingId || "");
  if (!listingId || p.icEstado === "eliminado") {
    return { ok: false, mensaje: "La propiedad no tiene un aviso activo en InfoCasas." };
  }
  const uSnap = p.ownerId ? await db.doc(`users/${p.ownerId}`).get() : null;
  const agente = uSnap && uSnap.exists ? uSnap.data() : {};
  if (soloVistaPrevia) {
    const armado = await icApiPayload(p, pSnap.id, agente);
    if (!armado.ok) return { ok: false, faltan: armado.faltan, mensaje: "La ficha no tiene todo lo que exige InfoCasas. No se envió nada." };
    return { ok: true, dryRun: true, payload: { ...armado.payload, listing_id: listingId } };
  }

  /* Con las fotos forzadas: tocar Actualizar siempre manda algo que InfoCasas
     procesa. Si el aviso ya no existe, lo dice (o vincula otro de la propiedad);
     si InfoCasas lo había apagado, lo reactiva. Lo que falle queda a la vista. */
  return await icReenviarFicha(pSnap.ref, propertyId, p, "actualización manual");
});

/* Cambia el estado de un aviso: es la BAJA.

   Estados confirmados en la documentación (02/09/2026): son STRINGS, no números.
     ACTIVE  = activo
     DELETED = eliminado
   Solo esos dos. El "status": 0 que aparece en la respuesta del GET es otra
   cosa y NO se usa acá: haberlo copiado habría mandado un número donde va texto.

   El cuerpo lleva TRES campos obligatorios: listing_id, client_id y status.

   Sigue sin valor por defecto a propósito: DELETED borra el aviso del portal y
   no es algo que deba pasar por omisión. */
exports.estadoEnInfocasas = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const propertyId = String((request.data && request.data.propertyId) || "");
  const estado = String((request.data && request.data.status) || "").toUpperCase();
  if (!propertyId) throw new HttpsError("invalid-argument", "Falta la propiedad.");
  // DISABLED desactiva el aviso sin borrarlo: se reactiva con ACTIVE y conserva
  // su historia y lo que se le haya comprado. DELETED lo borra del portal.
  if (estado !== "ACTIVE" && estado !== "DISABLED" && estado !== "DELETED") {
    throw new HttpsError("invalid-argument",
      "'status' debe ser ACTIVE, DISABLED o DELETED. No hay valor por defecto: DELETED borra el aviso del portal.");
  }

  const pSnap = await db.doc(`properties/${propertyId}`).get();
  if (!pSnap.exists) throw new HttpsError("not-found", "La propiedad no existe.");
  const p = pSnap.data();
  const listingId = String(p.icListingId || "");
  if (!listingId) return { ok: false, pista: "La propiedad no tiene icListingId: no está publicada por API." };

  const body = [{ listing_id: listingId, client_id: await icClientId(), status: estado }];
  if (request.data && request.data.dryRun) return { ok: true, dryRun: true, payload: body };

  const r = await icFetch("/listing/status", { method: "PATCH", body, conCookie: true });
  if (!r.ok) {
    logger.warn(`estadoEnInfocasas ${propertyId} -> ${r.status}`, r.data);
    return { ok: false, status: r.status, detalle: r.data,
             mensaje: "InfoCasas no aceptó el pedido. Podés volver a intentarlo." };
  }
  const taskId = icTaskId(r.data || {});
  const reservada = PORTAL_ESTADOS_PAUSA.includes(String(p.status || "available"));

  /* No se espera a que InfoCasas termine: puede tardar minutos y la llamada del
     navegador corta antes, así que la baja "fallaba" aunque saliera. Igual que
     la baja automática (sincronizarPortales), se marca apenas InfoCasas acepta
     el pedido. Si después la tarea falla, el webhook vuelve la propiedad a
     "publicado" y avisa a la Dirección. Un listing_id eliminado ya no sirve:
     queda marcado para no intentar editar un aviso que no existe. */
  await pSnap.ref.update({
    icStatusEnviado: estado,
    icStatusAt: new Date().toISOString(),
    portalesAt: admin.firestore.FieldValue.delete(),
    ...(taskId ? { icTaskId: String(taskId) } : {}),
    ...(estado === "DELETED" ? { icEstado: "eliminado" } : {}),
    // Lo que muestra la tarjeta mientras InfoCasas lo procesa.
    icEstadoPortal: estado === "DELETED" ? "eliminada" : (estado === "DISABLED" ? "desactivada" : "publicandose"),
    /* Estando reservada, desactivar es la misma pausa de la reserva: vuelve sola
       cuando pase a Disponible. Reactivarla estando reservada es decisión de la
       Dirección: el repaso de la madrugada no la vuelve a pausar. */
    icPausadaPorReserva: estado === "DISABLED" && reservada ? listingId : admin.firestore.FieldValue.delete(),
    icActivaAMano: estado === "ACTIVE" && reservada ? true : admin.firestore.FieldValue.delete(),
    ...(p.icUltimoError && p.icUltimoError.pausa ? { icUltimoError: admin.firestore.FieldValue.delete() } : {}),
  });
  await registrarLog(propertyId, "InfoCasas: cambio de estado", true, `status ${estado} · listing ${listingId}`);
  return { ok: true, taskId: taskId ? String(taskId) : null,
           mensaje: estado === "DELETED" ? "Dada de baja en InfoCasas."
             : estado === "DISABLED" ? "Desactivada en InfoCasas." : "Pedido enviado a InfoCasas." };
});

/* Suscribe el webhook: InfoCasas avisa cuando una tarea termina, en vez de
   tener que consultar /task con espera creciente. La documentación lo recomienda
   como la forma ideal.

   El HUB.ID lo facilita InfoCasas (nos lo pasó Frank el 01/09/2026) y va en
   IC_WEBHOOK_ID del .env. La URL destino es la Cloud Function de abajo. */
exports.icSuscribirWebhook = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const hubId = String(IC_WEBHOOK_ID || (request.data && request.data.hubId) || "");
  if (!hubId) throw new HttpsError("failed-precondition", "Falta IC_WEBHOOK_ID en el .env.");
  const url = String((request.data && request.data.url) || IC_WEBHOOK_URL || "");
  if (!url) throw new HttpsError("invalid-argument", "Falta la URL destino del webhook.");

  /* El campo se llama "target", no "url" (confirmado en el esquema
     WebhookSubscribePOST, 02/09/2026). Mandarlo como "url" no registraba nada.
     client_id es opcional pero se manda a propósito: sin él llegarían las tareas
     de TODOS los clientes del integrador, no solo las de Malave. */
  const r = await icFetch(`/webhook/${encodeURIComponent(hubId)}/subscribe`, {
    method: "POST",
    body: { target: url, client_id: await icClientId() },
    conCookie: true,
  });
  return { ok: r.ok, status: r.status, detalle: r.data, target: url };
});

/* Desuscribe el webhook. Existe para poder revertir sin depender de ellos: si
   la URL queda mal o hay que rotarla, primero se desuscribe y después se vuelve
   a suscribir. */
exports.icDesuscribirWebhook = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const hubId = String(IC_WEBHOOK_ID || (request.data && request.data.hubId) || "");
  if (!hubId) throw new HttpsError("failed-precondition", "Falta IC_WEBHOOK_ID en el .env.");
  const r = await icFetch(`/webhook/${encodeURIComponent(hubId)}/unsubscribe`, {
    method: "POST", body: { client_id: await icClientId() }, conCookie: true,
  });
  return { ok: r.ok, status: r.status, detalle: r.data };
});

/* Recibe los avisos de tareas terminadas. Es público (InfoCasas no se
   autentica con nuestro Firebase), así que valida el token que ellos mandan en
   el header VERIFY-TOKEN antes de tocar nada.

   Guarda SIEMPRE el cuerpo crudo en icWebhookEventos, aunque el procesamiento
   falle: si algo no encaja, el dato real queda para mirarlo. Mismo criterio que
   leadsPortales. */
exports.icWebhook = onRequest(async (req, res) => {
  if (req.method === "GET") { res.status(200).send("OK — webhook de InfoCasas activo (usar POST)"); return; }
  if (req.method !== "POST") { res.status(405).send("Método no permitido"); return; }

  const body = (typeof req.body === "object" && req.body) || {};
  const esperado = String(IC_WEBHOOK_TOKEN || "");
  if (esperado) {
    const recibido = String(req.get("VERIFY-TOKEN") || req.get("verify-token") || body.verify_token || "");
    if (recibido !== esperado) { res.status(401).send("Token inválido"); return; }
  }

  let ref = null;
  try {
    ref = await db.collection("icWebhookEventos").add({
      recibido: new Date().toISOString(), body,
      hubId: String(req.get("HUB-ID") || req.get("hub-id") || ""),
      procesado: false,
    });
  } catch (e) { logger.warn("icWebhook: no se pudo guardar el crudo", e.message); }

  /* Por este canal llegan los resultados de las tareas de publicación. Si lo que
     llega tiene forma de CONSULTA (un interesado con su contacto), se trata como
     tal: antes caía en "no encontré la propiedad" y se perdía. Queda guardada en
     leadsPortales como las demás (así el repaso la reintenta si algo falla) y se
     procesa ANTES de responder.
     Solo con el token configurado: sin token este endpoint acepta a cualquiera
     y no puede ser una puerta para cargar consultas falsas. */
  if (esperado && leadPareceConsulta(body)) {
    try {
      const huella = ref ? ref.id : crypto.createHash("sha1").update(JSON.stringify(body)).digest("hex");
      const crudoRef = await db.collection("leadsPortales").add({
        fuente: "infocasas", recibido: new Date().toISOString(), body: leadSinClave(body),
        formato: "webhook", huella, procesado: false, pendiente: true,
      });
      if (ref) await ref.update({ procesado: true, esConsulta: true, leadDoc: crudoRef.id });
      await icProcesarCrudo(crudoRef, { ...icNormalizarLead(body), huella }, "webhook", 0);
    } catch (e) {
      logger.error("icWebhook: consulta con error", e);
      if (ref) { try { await ref.update({ error: String(e.message || e) }); } catch (e2) { /* nada */ } }
    }
    res.status(200).json({ ok: true });
    return;
  }

  // Se responde 200 enseguida: si tardamos, reintentan y duplicamos trabajo.
  res.status(200).json({ ok: true });

  try {
    const t = body.task || body;
    /* Se lee el resultado del AVISO, no solo el de la tarea (ver icLeerTarea):
       una tarea "COMPLETED" puede traer el aviso rechazado adentro. */
    const lect = icLeerTarea(body);
    const externalCode = String(lect.externalCode || t.external_code || t.externalCode || "").trim();
    const listingId = lect.listingId || icListingIdDeTarea(body);
    const frWh = lect.frPropertyId || icFrPropertyIdDeTarea(body) || t.fr_property_id || t.frPropertyId || null;
    const estado = lect.general;

    /* La propiedad se busca por lo más firme primero:
         1. el listing_id que ya tenemos guardado (ediciones y bajas), o el del
            aviso anterior si la propiedad se volvió a publicar;
         2. la tarea que se mandó (icTaskId): es lo único seguro de una
            publicación nueva, que todavía no tiene listing_id guardado;
         3. el código de integrador, que en InfoCasas es el id del documento
            (publicaciones nuevas y avisos que vinieron del XML);
         4. el código de la ficha, por las publicaciones viejas de QA.
       Antes no se buscaba por la tarea: si el aviso no traía el código, la
       publicación quedaba "pendiente" para siempre y sus ediciones no salían. */
    let doc = null;
    if (listingId) {
      const q = await db.collection("properties").where("icListingId", "==", String(listingId)).limit(1).get();
      if (!q.empty) doc = q.docs[0];
    }
    if (!doc && listingId) {
      // El aviso anterior de una propiedad que se volvió a publicar.
      const q = await db.collection("properties").where("icListingIdAnterior", "==", String(listingId)).limit(1).get();
      if (!q.empty) doc = q.docs[0];
    }
    if (!doc && lect.id) {
      const q = await db.collection("properties").where("icTaskId", "==", String(lect.id)).limit(1).get();
      if (!q.empty) doc = q.docs[0];
    }
    if (!doc && /^[A-Za-z0-9_-]{1,100}$/.test(externalCode)) {
      const d = await db.doc(`properties/${externalCode}`).get();
      if (d.exists) doc = d;
    }
    if (!doc && externalCode) {
      const q = await db.collection("properties").where("ficha.PROPERTY_CODE", "==", externalCode).limit(2).get();
      if (q.size === 1) doc = q.docs[0];
    }
    if (!doc) {
      logger.warn(`icWebhook: no encontré la propiedad (listing ${listingId || "-"}, tarea ${lect.id || "-"}, código ${externalCode || "-"})`);
      if (ref) await ref.update({ procesado: false, sinPropiedad: true });
      return;
    }

    const p = doc.data() || {};
    const ahora = new Date().toISOString();
    const FV = admin.firestore.FieldValue;
    const rechazada = lect.resultado === "rechazada";
    const motivo = icResumenMensajes(lect.mensajes);
    const detalleLog = `${lect.resultado} · ${estado || "sin estado"}${lect.delAviso ? "/" + lect.delAviso : ""}` +
      `${listingId ? " · listing " + listingId : ""}${motivo ? " · " + motivo : ""}`;

    /* Aviso que llega tarde sobre el aviso ANTERIOR, el que se dio de baja antes
       de volver a publicar (por ejemplo, la baja terminó después de que la
       propiedad volvió a Disponible). No toca el estado: si lo hiciera, marcaría
       como publicado un aviso eliminado. Si falló, el aviso viejo puede seguir
       en el portal además del nuevo: se avisa a la Dirección. */
    if (listingId && String(p.icListingIdAnterior || "") === String(listingId) &&
        String(p.icListingId || "") !== String(listingId)) {
      await doc.ref.update({ icWebhookAt: ahora });
      await registrarLog(doc.id, "InfoCasas: webhook del aviso anterior", !rechazada, detalleLog);
      if (rechazada) {
        await notificarDireccion({
          type: "portal_error", propertyId: doc.id, propertyTitle: p.title || "",
          userName: "InfoCasas",
          text: `InfoCasas informó un error con el aviso anterior de "${p.title || "una propiedad"}" (${listingId}). Revisá en el panel de InfoCasas que no haya quedado publicado dos veces.`,
        }, { title: "InfoCasas: revisar aviso anterior", body: p.title || "" });
      }
      if (ref) await ref.update({ procesado: true, propertyId: doc.id, avisoAnterior: true });
      return;
    }

    /* InfoCasas informa un aviso DISTINTO del vinculado (y no es el anterior):
       es otro aviso de la misma propiedad. El vinculado NO se cambia: antes se
       cambiaba y el CRM saltaba de un aviso al otro (caso MAL-S36PG, códigos
       194657009 → 194656764). El otro queda anotado como repetido y se avisa a
       la Dirección; los que ya sabemos borrados solo quedan en el registro. */
    if (listingId && p.icListingId && p.icEstado !== "eliminado" && String(p.icListingId) !== String(listingId)) {
      await doc.ref.update({ icWebhookAt: ahora });
      if (!icMuertos(p).includes(String(listingId))) {
        const otro = await icLeerAviso(String(listingId));
        if (otro.existe && (!otro.codigo || otro.codigo === String(p.icIntegratorCode || doc.id))) {
          await icAnotarRepetidos(doc.ref, doc.id, p, [{ listingId: String(listingId), fr: frWh, estado: otro.estado }]);
        }
      }
      await registrarLog(doc.id, "InfoCasas: webhook de otro aviso (el vinculado no se cambia)", !rechazada, detalleLog);
      if (ref) await ref.update({ procesado: true, propertyId: doc.id, otroAviso: String(listingId) });
      return;
    }

    /* Publicación que vuelve con error pero CON aviso: InfoCasas lo creó y marcó
       un problema (por ejemplo, con las fotos). Existe: se vincula y se le manda
       la ficha de nuevo. Antes quedaba en "error" y el reintento creaba otro. */
    if (rechazada && !p.icListingId && listingId && p.icEstado !== "eliminado" && !icMuertos(p).includes(String(listingId))) {
      const nuevo = await icLeerAviso(String(listingId));
      if (nuevo.existe) {
        await icVincularAviso(doc.ref, doc.id, p,
          { listingId: String(listingId), fr: frWh, codigo: externalCode || null, estado: nuevo.estado },
          { motivo: motivo || estado || "ERROR", origen: "publicación con error (webhook)" });
        if (ref) await ref.update({ procesado: true, propertyId: doc.id, vinculadoConError: true });
        return;
      }
    }

    /* ¿Es la tarea vigente? Si después de esta se mandó otra (una edición más
       nueva), el resultado de la vieja no pisa el estado: lo va a informar la
       nueva. Una publicación que se confirma se toma siempre, venga de la tarea
       que venga: es la única forma de guardar su listing_id. */
    const vigente = !lect.id || !p.icTaskId || String(p.icTaskId) === String(lect.id);
    const publicacionNueva = !p.icListingId && !!listingId;
    // portalesAt se borra para que el modal no siga mostrando la tarea anterior
    // guardada en caché (dura 30 minutos).
    const cambios = { icWebhookAt: ahora, portalesAt: FV.delete() };
    let bajaFallida = false, avisoBorrado = false;
    if (lect.resultado === "aplicada" || (lect.resultado === "repetida" && publicacionNueva)) {
      /* Una baja terminada NO puede volver a marcar la propiedad como publicada:
         sincronizarPortales ya la dejó en "eliminado". */
      if (p.icEstado !== "eliminado") {
        cambios.icEstado = "publicado";
        if (listingId) cambios.icListingId = String(listingId);
        // Aviso nuevo (no una edición del mismo): el modal muestra desde cuándo,
        // y en unos minutos se revisa que InfoCasas haya tomado las fotos.
        if (listingId && String(p.icListingId || "") !== String(listingId)) {
          cambios.icPublicadoAt = ahora;
          cambios.icFotosRevisarAt = icEnUnRato(IC_FOTOS_ESPERA_MS);
          cambios.icFotosIntentos = FV.delete();
        }
        if (frWh) cambios.icFrPropertyId = String(frWh);
        if (externalCode) cambios.icIntegratorCode = externalCode;
      }
      if (vigente) { cambios.icUltimoError = FV.delete(); cambios.icFirmaRechazada = FV.delete(); }
    } else if (rechazada && p.icEstado === "eliminado" && icMotivoBorrado(motivo)) {
      /* Se pidió la baja y InfoCasas contesta que ya estaba borrado: la baja está
         hecha. No es una baja fallida (antes se avisaba como si lo fuera). */
    } else if (rechazada && p.icEstado === "eliminado" && p.icListingId && (vigente || lect.evento === "LISTING_STATUS")) {
      /* Falló una BAJA: el aviso sigue activo en el portal. Se vuelve a
         "publicado" para no creer que se bajó, y se avisa a la Dirección. */
      cambios.icEstado = "publicado";
      cambios.icUltimoError = { mensaje: motivo ? `InfoCasas no pudo dar de baja el aviso: ${motivo}` : "InfoCasas no pudo dar de baja el aviso.", at: ahora };
      bajaFallida = true;
    } else if (rechazada && vigente) {
      cambios.icUltimoError = {
        mensaje: motivo ? `InfoCasas rechazó el último envío: ${motivo}` : `InfoCasas rechazó el último envío (${estado || "ERROR"}).`,
        accion: p.icListingId ? "actualizar" : "publicar", at: ahora,
      };
      // Qué envío se rechazó: reintentar EXACTAMENTE eso hoy no sirve (FORWARDED).
      cambios.icFirmaRechazada = p.icFirmaEnviada || null;
      // Si falló una publicación nueva, no salió. Si falló una edición, el aviso
      // sigue publicado con la versión anterior (y el modal dice "Desactualizada").
      if (!p.icListingId) cambios.icEstado = "error";
      // ...salvo que InfoCasas diga que el aviso ya no existe ("Property is
      // deleted"): entonces no hay versión anterior publicada. Se resuelve abajo.
      else if (icMotivoBorrado(motivo)) avisoBorrado = true;
    } else if (lect.resultado === "repetida" && vigente && p.icListingId && !p.icUltimoError &&
               p.icFirmaRechazada && p.icFirmaRechazada === p.icFirmaEnviada) {
      // Se reenvió lo mismo que había rechazado y no lo volvió a procesar.
      cambios.icUltimoError = { mensaje: IC_MSJ_REPETIDA_EDICION, accion: "actualizar", at: ahora };
    }
    /* "repetida" de un aviso que ya existe: InfoCasas ya tenía estos mismos datos
       hoy. No se toca el error: si el envío idéntico anterior había fallado,
       sigue sin aplicarse. "en_curso": solo queda la marca de tiempo. */
    if (vigente) {
      cambios.icUltimaTarea = { id: lect.id || null, resultado: lect.resultado, estado: estado || null,
                                delAviso: lect.delAviso || null, motivo: motivo || null, at: ahora };
    }
    await doc.ref.update(cambios);
    await registrarLog(doc.id, "InfoCasas: webhook", !rechazada, detalleLog);
    if (avisoBorrado) {
      // Si hay otro aviso vivo de la propiedad se vincula; si no, queda dada de
      // baja con el motivo a la vista y se avisa a la Dirección.
      const pN = (await doc.ref.get()).data() || p;
      await icAvisoBorradoEnPortal(doc.ref, doc.id, pN, motivo);
    }
    if (bajaFallida) {
      await notificarDireccion({
        type: "portal_error", propertyId: doc.id, propertyTitle: p.title || "",
        userName: "InfoCasas",
        text: `InfoCasas no pudo dar de baja el aviso de "${p.title || "una propiedad"}": sigue publicado. Dalo de baja desde el panel de InfoCasas.`,
      }, { title: "InfoCasas: baja fallida", body: p.title || "" });
    }
    if (ref) await ref.update({ procesado: true, propertyId: doc.id });
  } catch (e) {
    logger.error("icWebhook: error al procesar", e);
    if (ref) { try { await ref.update({ procesado: false, error: String(e.message || e) }); } catch (e2) { /* nada */ } }
  }
});

/* ============================================================================
   AUDITORÍA DE INFOCASAS (solo Dirección)
   ----------------------------------------------------------------------------
   Compara, aviso por aviso, lo que el CRM mandaría hoy con lo que InfoCasas
   tiene publicado (GET /listing/{listing_id}) y cuenta cómo terminó el último
   envío (GET /task/{task_id}). Sirve para encontrar los avisos que quedaron con
   datos viejos y reenviarlos.

   El título se compara solo si InfoCasas lo devuelve. Hasta que se manda el
   campo "title", el portal muestra uno genérico ("Apartamento en Venta").

   Lo que InfoCasas no informa (por ejemplo, si su respuesta no trae la moneda)
   no se compara: se marca como "no lo informa" en vez de inventar que coincide.

   La página pide de a pocas propiedades por llamada (tope 8): muestra el avance
   y no choca con el límite de peticiones de la API.
   ========================================================================== */
const IC_MONEDA_LEGIBLE = { 1: "USD", 2: "UYU" };
// Estados de un aviso que NO se ve en el portal (códigos de la API y sus nombres).
const IC_ESTADO_FUERA_DEL_PORTAL = ["1", "2", "5", "7", "9", "11",
  "DISABLED", "NO_QUOTA", "EXPIRED", "DELETED", "SYSTEM_ERROR", "REJECTED"];
function icMonedaLegible(v) {
  if (v == null || v === "") return null;
  if (typeof v === "object") v = v.id != null ? v.id : (v.code || v.iso || v.name || null);
  if (v == null || v === "") return null;
  const s = String(v).trim().toUpperCase();
  if (IC_MONEDA_LEGIBLE[s]) return IC_MONEDA_LEGIBLE[s];
  if (/^(USD|U\$S|US\$|DOLAR|DÓLAR|DOLLAR)/.test(s)) return "USD";
  if (/^(UYU|\$U|UY\$|\$|PESO)/.test(s)) return "UYU";
  return s;
}
function icOperacionLegible(v) {
  const s = String(v == null ? "" : v).toLowerCase();
  if (!s) return null;
  if (/sell|sale|venta|vender/.test(s)) return "venta";
  if (/lease|temporada|vacacional/.test(s)) return "temporada";
  if (/rent|arriendo|alquiler/.test(s)) return "alquiler";
  return s;
}
function icFechaIso(v) {
  if (v == null || v === "") return null;
  try {
    let n = Number(v);
    if (Number.isFinite(n) && n > 0) {
      // Segundos, milisegundos, microsegundos o nanosegundos: se lleva a milisegundos.
      if (n < 1e11) n *= 1000; else if (n > 1e17) n /= 1e6; else if (n > 1e14) n /= 1e3;
      const f = new Date(n);
      return Number.isFinite(f.getTime()) ? f.toISOString() : null;
    }
    const t = Date.parse(String(v));
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  } catch (e) { return null; }
}
// El GET de un aviso puede venir envuelto ({ listing }, { data }) o en una lista.
function icDesenvolver(d) {
  if (Array.isArray(d)) return d[0] && typeof d[0] === "object" ? d[0] : {};
  if (d && typeof d === "object") {
    for (const k of ["listing", "data", "result"]) {
      if (d[k] && typeof d[k] === "object" && !Array.isArray(d[k])) return d[k];
    }
    if (Array.isArray(d.results) && d.results.length === 1) return d.results[0] || {};
    return d;
  }
  return {};
}
// Lo que importa de un aviso, venga del CRM (lo que se manda) o de InfoCasas (lo que tiene).
function icResumenAviso(o) {
  o = o || {};
  const pick = (...ks) => { for (const k of ks) { const v = o[k]; if (v !== undefined && v !== null && v !== "") return v; } return null; };
  const num = (v) => { if (v == null || v === "" || typeof v === "object") return null; const n = Number(v); return Number.isFinite(n) ? n : null; };
  let precio = pick("price", "precio", "price_value", "priceValue");
  let moneda = pick("currency", "currency_id", "currencyId", "currency_code", "currencyCode", "moneda");
  if (precio && typeof precio === "object") {
    if (moneda == null) moneda = precio.currency != null ? precio.currency : (precio.currency_id != null ? precio.currency_id : precio.moneda);
    precio = precio.value != null ? precio.value : (precio.amount != null ? precio.amount : precio.price);
  }
  const tipo = pick("property_type", "propertyType");
  const titulo = pick("title", "titulo");
  const fotos = pick("photos", "images", "multimedia");
  const desc = pick("description", "descripcion");
  const st = pick("status");
  return {
    titulo: typeof titulo === "string" ? titulo : null,
    precio: num(precio), moneda: icMonedaLegible(moneda),
    operacion: icOperacionLegible(pick("offer", "offer_type", "offerType", "operation")),
    tipo: typeof tipo === "string" ? tipo : null,
    dormitorios: num(pick("rooms")), banos: num(pick("baths")), area: num(pick("area")),
    fotos: Array.isArray(fotos) ? fotos.length : null,
    descripcion: typeof desc === "string" ? desc : null,
    estado: st != null && typeof st !== "object" ? String(st) : null,
    actualizado: icFechaIso(pick("updated", "updated_at", "updatedAt", "modified")),
  };
}
function icDiferencias(crm, ic) {
  const out = [];
  const dif = (campo, a, b) => out.push({ campo, crm: a, infocasas: b });
  const suelto = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
  if (crm.titulo && ic.titulo && suelto(crm.titulo) !== suelto(ic.titulo)) dif("titulo", crm.titulo, ic.titulo);
  if (crm.precio != null && ic.precio != null && Math.round(crm.precio) !== Math.round(ic.precio)) dif("precio", crm.precio, ic.precio);
  if (crm.moneda && ic.moneda && crm.moneda !== ic.moneda) dif("moneda", crm.moneda, ic.moneda);
  if (crm.operacion && ic.operacion && crm.operacion !== ic.operacion) dif("operacion", crm.operacion, ic.operacion);
  if (crm.tipo && ic.tipo && crm.tipo !== ic.tipo) dif("tipo", crm.tipo, ic.tipo);
  if (crm.dormitorios != null && ic.dormitorios != null && crm.dormitorios !== ic.dormitorios) dif("dormitorios", crm.dormitorios, ic.dormitorios);
  if (crm.banos != null && ic.banos != null && crm.banos !== ic.banos) dif("banos", crm.banos, ic.banos);
  if (crm.area != null && ic.area != null && Math.round(crm.area) !== Math.round(ic.area)) dif("area", crm.area, ic.area);
  if (crm.fotos != null && ic.fotos != null && ic.fotos < crm.fotos) dif("fotos", crm.fotos, ic.fotos);
  /* La descripción se compara por su comienzo y sin signos: el portal puede
     cambiar espacios, saltos de línea o comillas, o recortar el final (la
     referencia), sin que el texto sea otro. */
  const plano = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[^a-z0-9]+/g, "").slice(0, 160);
  if (crm.descripcion && ic.descripcion) {
    const a = plano(crm.descripcion), b = plano(ic.descripcion);
    if (a && b && !a.startsWith(b) && !b.startsWith(a)) dif("descripcion", crm.descripcion.slice(0, 90), ic.descripcion.slice(0, 90));
  }
  return out;
}
async function icFetchConReintento(ruta, opciones) {
  let r = null;
  for (let i = 0; i < 3; i++) {
    r = await icFetch(ruta, opciones);
    if (r.status !== 429) return r;
    await new Promise((x) => setTimeout(x, 1500 * (i + 1)));
  }
  return r;
}

async function icAuditarUna(id) {
  const ref = db.doc(`properties/${id}`);
  let s = await ref.get();
  if (!s.exists) return { id, situacion: "no_existe" };
  let p = s.data() || {};
  const fila = {
    id, titulo: p.title || "", agente: p.ownerName || "", codigo: (p.ficha && p.ficha.PROPERTY_CODE) || "",
    foto: (p.images || []).filter(Boolean)[0] || "", estadoCrm: p.status || "available",
    listingId: p.icListingId || null, frPropertyId: p.icFrPropertyId || null,
    ultimoEnvio: p.icActualizadoAt || p.icPublicadoAt || null, ultimaEdicion: p.updatedAt || null,
  };
  // Otros avisos de la misma propiedad que tiene InfoCasas (ver icAnotarRepetidos).
  if (Array.isArray(p.icAvisosRepetidos) && p.icAvisosRepetidos.length) fila.repetidos = p.icAvisosRepetidos;
  // Publicación sin confirmar: se mira la tarea y, si terminó, se confirma ahora.
  if (!p.icListingId && p.icEstado === "pendiente") {
    const c = await icConfirmarPendiente(ref, id, p);
    if (c.estado !== "publicada" && c.estado !== "ya_estaba") {
      fila.situacion = c.estado === "rechazada" ? "publicacion_rechazada" : "publicandose";
      if (c.motivo) fila.motivo = c.motivo;
      return fila;
    }
    s = await ref.get(); p = s.data() || {};
    fila.listingId = p.icListingId || null; fila.frPropertyId = p.icFrPropertyId || null;
    fila.confirmadaAhora = true;
  }
  if (!p.icListingId || p.icEstado === "eliminado") {
    // Borrada por InfoCasas (no desde el CRM) y la propiedad sigue en venta: hay que volver a publicarla.
    fila.situacion = p.icEstado === "eliminado"
      ? (p.icBorradoPorPortal && icEnMercado(p) ? "borrada_por_infocasas" : "dada_de_baja")
      : (p.icEstado === "error" ? "publicacion_rechazada" : "sin_publicar");
    if (p.icUltimoError && p.icUltimoError.mensaje) fila.motivo = p.icUltimoError.mensaje;
    return fila;
  }

  // Lo que mandaría el CRM hoy.
  const uSnap = p.ownerId ? await db.doc(`users/${p.ownerId}`).get() : null;
  const armado = await icApiPayload(p, id, uSnap && uSnap.exists ? uSnap.data() : {});
  if (!armado.ok) fila.faltan = armado.faltan;
  const crm = icResumenAviso(armado.ok ? armado.payload : {
    title: icApiTitulo(p.title) || null, price: p.price, currency: icApiCurrency(p.currency),
    offer: IC_API_OFERTA[String(p.type || "").toLowerCase()] || null,
    property_type: IC_API_TIPO[icNorm(p.realEstateType)] || null,
    rooms: icApiRooms(p.bedrooms) || null, baths: icApiBaths(p.bathrooms) || null,
    area: Number(p.builtArea) > 0 ? Number(p.builtArea) : (Number(p.totalArea) || null),
    photos: (p.images || []).filter(Boolean).slice(0, 30), description: p.description || null,
  });
  // Fotos que tendría que mostrar InfoCasas: las distintas (una repetida es una sola).
  if (crm.fotos != null) crm.fotos = icFotosEsperadas(p);
  fila.crm = crm;
  fila.firmaAlDia = !!(armado.ok && p.icFirmaEnviada && icFirma(armado.payload) === p.icFirmaEnviada);

  // Lo que tiene InfoCasas.
  const r = await icFetchConReintento(`/listing/${encodeURIComponent(p.icListingId)}`, { conCookie: true });
  fila.http = r.status;
  if (!r.ok) {
    // Dada de baja en el CRM y sin aviso allá: está bien, no hay nada que revisar.
    fila.situacion = r.status === 404 ? (icEnMercado(p) ? "no_esta" : "dada_de_baja") : "sin_respuesta";
    return fila;
  }
  const crudo = icDesenvolver(r.data);
  const ic = icResumenAviso(crudo);
  fila.infocasas = ic;
  fila.estadoIc = ic.estado != null ? (IC_ESTADO_AVISO[ic.estado] || String(ic.estado).toLowerCase()) : null;
  fila.diferencias = icDiferencias(crm, ic);
  fila.sinMoneda = !ic.moneda;
  try { fila.crudo = JSON.stringify(crudo).slice(0, 4000); } catch (e) { fila.crudo = ""; }

  // Cómo terminó el último envío.
  if (p.icTaskId) {
    const t = await icFetchConReintento(`/task/${encodeURIComponent(p.icTaskId)}`, { conCookie: true });
    if (t.ok) {
      const l = icLeerTarea(t.data, p.icListingId);
      fila.tarea = { resultado: l.resultado, general: l.general, delAviso: l.delAviso,
                     motivo: icResumenMensajes(l.mensajes) || null, evento: l.evento };
    }
  }
  if (p.icUltimoError && p.icUltimoError.mensaje) fila.errorGuardado = p.icUltimoError.mensaje;

  /* Una diferencia se muestra aunque el último envío siga "en proceso": si
     InfoCasas no lo termina nunca, decir solo "procesando" escondería el
     problema. La página muestra hace cuánto se mandó. */
  /* Estado del aviso en el portal: solo se marcan los que seguro no se ven
     (desactivado, sin cupo, caducado, eliminado, con error, rechazado). El 0
     ("incompleto") no se marca: ya lo vimos en avisos que estaban publicados. */
  const tarea = fila.tarea || {};
  const est = ic.estado != null ? String(ic.estado).toUpperCase() : null;
  fila.enProceso = tarea.resultado === "en_curso" && !!tarea.general;
  // Fotos: cuántas tiene InfoCasas de las que tendría que tener, y si hay una revisión en marcha.
  fila.fotosEsperadas = icFotosEsperadas(p);
  fila.fotosEnPortal = ic.fotos;
  if (p.icFotosRevisarAt) {
    fila.revisionFotos = { at: p.icFotosRevisarAt, intentos: Math.floor(Number(p.icFotosIntentos) || 0), max: IC_FOTOS_MAX_INTENTOS };
  }
  /* InfoCasas dice que el aviso está borrado (estado eliminado, o "Property is
     deleted" al editarlo): reenviar no sirve, hay que volver a publicar. */
  const borrado = IC_ESTADOS_BORRADO.includes(est || "") || (tarea.resultado === "rechazada" && icMotivoBorrado(tarea.motivo));
  const publicandose = fila.enProceso || IC_ESTADOS_PUBLICANDO.includes(est || "");
  const sinFotos = ic.fotos != null && ic.fotos < fila.fotosEsperadas && !publicandose &&
    (ic.fotos === 0 || ic.fotos * 2 < fila.fotosEsperadas || IC_ESTADOS_APAGADO.includes(est || ""));
  if (borrado) fila.situacion = "no_esta";
  else if (tarea.resultado === "rechazada") fila.situacion = "rechazada";
  else if (sinFotos) fila.situacion = "sin_fotos";
  else if (fila.diferencias.length) fila.situacion = "distinta";
  else if (publicandose) fila.situacion = "procesando";
  else if (fila.faltan) fila.situacion = "faltan";
  else if (est && IC_ESTADO_FUERA_DEL_PORTAL.includes(est)) {
    // Reservada: el aviso está desactivado a propósito y vuelve al pasar a Disponible.
    fila.situacion = (est === "1" || est === "DISABLED") && PORTAL_ESTADOS_PAUSA.includes(String(p.status || "available"))
      ? "pausada" : "no_activa";
  }
  else fila.situacion = "igual";
  /* Dada de baja en el CRM (vendida, alquilada, archivada…): si en InfoCasas
     tampoco se ve, está todo en orden y no se lista para revisar. Si allá
     sigue activa, ese sí es un problema: hay que darla de baja también ahí. */
  if (!icEnMercado(p)) {
    fila.situacion = borrado || (est && IC_ESTADO_FUERA_DEL_PORTAL.includes(est)) ? "dada_de_baja" : "sigue_publicada";
  }
  return fila;
}

/* Reenvía la ficha al aviso vinculado de forma que InfoCasas SIEMPRE la
   procese: con las fotos en versión nueva (así no puede contestar "ya lo
   recibí hoy" y vuelve a bajarlas). Antes se mira que el aviso exista: si
   InfoCasas ya no lo tiene, se vincula otro aviso de la propiedad o queda para
   Volver a publicar (antes se mandaba igual y no pasaba nada). Si InfoCasas lo
   había apagado, se reactiva: ya, si tiene todas las fotos; si no, cuando las
   tome. Lo usan el Reenviar de la auditoría y el Actualizar del modal. */
async function icReenviarFicha(ref, id, p, origen) {
  if (!p.icListingId || p.icEstado === "eliminado") {
    return { ok: false, sinAviso: true, mensaje: "La propiedad no tiene un aviso activo en InfoCasas. Usá Volver a publicar." };
  }
  const uSnap = p.ownerId ? await db.doc(`users/${p.ownerId}`).get() : null;
  const agente = uSnap && uSnap.exists ? uSnap.data() : {};
  const sinAviso = async (motivo) => {
    const b = await icAvisoBorradoEnPortal(ref, id, p, motivo);
    return b.estado === "vinculado"
      ? { ok: true, vinculado: true, enviada: true,
          mensaje: "Ese aviso ya no estaba en InfoCasas, pero había otro de esta propiedad: quedó vinculado y se le mandó la ficha con las fotos." }
      : { ok: false, borrado: true, mensaje: "InfoCasas ya no tiene este aviso. Tocá Volver a publicar." };
  };
  const aviso = await icLeerAviso(p.icListingId);
  if (aviso.existe === false) {
    return await sinAviso(aviso.http === 404 ? "el aviso ya no existe en InfoCasas" : "InfoCasas lo marca como eliminado");
  }
  const apagado = aviso.existe === true && icApagadoPorElPortal(p, aviso.estado);
  const r = await icMandarCambios(ref, id, p, agente, origen,
    { forzarFotos: true, extra: apagado ? { icReactivarTrasFotos: true } : null });
  if (!r.ok) {
    if (r.borrado) return await sinAviso("InfoCasas dice que el aviso ya no existe");
    return { ok: false, faltan: r.faltan || null, status: r.status || null, detalle: r.detalle || null,
             mensaje: r.mensaje || "InfoCasas no aceptó los cambios. Podés volver a intentarlo." };
  }
  let extra = "";
  if (apagado) {
    if (aviso.fotos != null && aviso.fotos >= icFotosEsperadas(p)) {
      if (await icReactivarAviso(ref, id, p, origen)) extra = " También se pidió reactivarlo.";
    } else extra = " Cuando InfoCasas tome las fotos, el aviso se reactiva solo.";
  }
  return { ok: true, enviada: true, taskId: r.taskId || null,
           mensaje: "Ficha y fotos enviadas a InfoCasas: se ven en el portal en unos minutos, y después el CRM revisa que estén todas las fotos." + extra };
}

async function icReenviarDesdeAuditoria(id) {
  const ref = db.doc(`properties/${id}`);
  const s = await ref.get();
  if (!s.exists) return { id, ok: false, mensaje: "La propiedad ya no existe." };
  const r = await icReenviarFicha(ref, id, s.data() || {}, "reenvío desde la auditoría");
  return { id, ...r, ok: !!r.ok, mensaje: r.mensaje || (r.ok ? "Enviado." : "No se pudo enviar.") };
}

/* El CRM cree que el aviso existe, pero InfoCasas dice que no (404, eliminado,
   o "Property is deleted" al editarlo): se publica de nuevo. Se confirma ANTES
   contra InfoCasas: si el aviso siguiera ahí, publicar otra vez lo duplicaría.
   El aviso muerto queda anotado y nunca se vuelve a vincular. La publicación
   busca primero si InfoCasas tiene otro aviso de la propiedad y lo vincula;
   solo si no hay ninguno crea uno nuevo. Lo usan la auditoría y el botón
   Volver a publicar del modal. */
async function icRepublicar(ref, id, p, origen) {
  const FV = admin.firestore.FieldValue;
  if (!icPublicable(p)) return { ok: false, mensaje: "La propiedad no está Disponible: no se publica." };
  // Primero, que la ficha esté completa: si no, no se toca nada.
  const uSnap = p.ownerId ? await db.doc(`users/${p.ownerId}`).get() : null;
  const armado = await icApiPayload(p, id, uSnap && uSnap.exists ? uSnap.data() : {});
  if (!armado.ok) return { ok: false, faltan: armado.faltan, mensaje: "La ficha no tiene todo lo que exige InfoCasas. Completala y volvé a intentar." };
  if (p.icListingId) {
    // También si figura "eliminado": esa marca se pone cuando InfoCasas ACEPTA la baja, no cuando la aplica.
    const aviso = await icLeerAviso(p.icListingId);
    const dijoBorrado = icMotivoBorrado([p.icUltimaTarea && p.icUltimaTarea.motivo, p.icUltimoError && p.icUltimoError.mensaje]
      .filter(Boolean).join(" · "));
    if (aviso.existe === null && !dijoBorrado) return { ok: false, mensaje: `InfoCasas no respondió (HTTP ${aviso.http}). Probá más tarde.` };
    if (aviso.existe === true && !dijoBorrado) {
      return { ok: false, sigue: true, mensaje: "El aviso sigue existiendo en InfoCasas: no se publica otra vez. Usá Actualizar." };
    }
    const muertos = Array.from(new Set(icMuertos(p).concat([String(p.icListingId)]))).slice(-20);
    await ref.update({ icEstado: "eliminado", icStatusAt: new Date().toISOString(), icAvisosMuertos: muertos,
                       icFotosRevisarAt: FV.delete(), icReactivarTrasFotos: FV.delete() });
    await registrarLog(id, "InfoCasas: el aviso ya no estaba", true, `listing ${p.icListingId} (${origen})`);
  }
  return await icPublicar(ref, id, { manual: true, esperar: false });
}

async function icRepublicarDesdeAuditoria(id) {
  const ref = db.doc(`properties/${id}`);
  const s = await ref.get();
  if (!s.exists) return { id, ok: false, mensaje: "La propiedad ya no existe." };
  const r = await icRepublicar(ref, id, s.data() || {}, "auditoría");
  return { id, ok: !!r.ok, taskId: r.taskId || null, faltan: r.faltan || null, vinculado: !!r.vinculado,
           mensaje: r.mensaje || (r.ok ? "Se mandó a publicar." : "No se pudo publicar.") };
}

/* Todos los avisos repetidos de InfoCasas: dos o más avisos vivos con el mismo
   código. Una sola lectura de la lista completa. Quedan anotados en cada
   propiedad (sin notificar: la Dirección los está mirando). */
async function icBuscarRepetidos() {
  const { avisos, total } = await icLeerTodosLosAvisos();
  const porCodigo = new Map();
  for (const a of avisos) {
    if (!a.listingId || !a.codigo || IC_ESTADOS_BORRADO.includes(String(a.estado).toUpperCase())) continue;
    if (!porCodigo.has(a.codigo)) porCodigo.set(a.codigo, []);
    porCodigo.get(a.codigo).push(a);
  }
  const grupos = [];
  for (const [codigo, lista] of porCodigo) {
    if (lista.length < 2) continue;
    let s = /^[A-Za-z0-9_-]{1,100}$/.test(codigo) ? await db.doc(`properties/${codigo}`).get() : null;
    if (!s || !s.exists) {
      const q = await db.collection("properties").where("icIntegratorCode", "==", codigo).limit(1).get();
      s = q.empty ? null : q.docs[0];
    }
    const p = s && s.exists ? (s.data() || {}) : null;
    const vinculado = p && p.icEstado !== "eliminado" ? String(p.icListingId || "") : "";
    if (p && vinculado) {
      await icAnotarRepetidos(s.ref, s.id, p, lista.filter((a) => String(a.listingId) !== vinculado), { avisar: false });
    }
    grupos.push({
      codigo, propertyId: p ? s.id : null, titulo: p ? String(p.title || "") : "", vinculado: vinculado || null,
      avisos: lista.map((a) => ({
        listingId: String(a.listingId), fr: a.fr || null, vinculado: String(a.listingId) === vinculado,
        estado: IC_ESTADO_AVISO[String(a.estado)] || String(a.estado || "").toLowerCase(),
      })),
    });
  }
  return { ok: true, accion: "repetidos", grupos, total, at: new Date().toISOString() };
}

/* Borra en InfoCasas un aviso repetido de una propiedad. Nunca el vinculado, y
   solo si InfoCasas confirma que es de esta propiedad (mismo código). */
async function icBorrarRepetido(propertyId, listingId) {
  const FV = admin.firestore.FieldValue;
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(listingId)) return { ok: false, mensaje: "Falta el aviso a borrar." };
  const ref = db.doc(`properties/${propertyId}`);
  const s = await ref.get();
  if (!s.exists) return { ok: false, mensaje: "La propiedad ya no existe." };
  const p = s.data() || {};
  if (!p.icListingId || p.icEstado === "eliminado") {
    return { ok: false, mensaje: "La propiedad no tiene un aviso vinculado: primero publicala de nuevo (se vincula el mejor de los que hay) y después borrá el resto." };
  }
  if (String(p.icListingId) === listingId) return { ok: false, mensaje: "Ese es el aviso vinculado: no se borra desde acá." };
  const aviso = await icLeerAviso(listingId);
  if (aviso.existe === null) return { ok: false, mensaje: `InfoCasas no respondió (HTTP ${aviso.http}). Probá más tarde.` };
  if (aviso.existe && aviso.codigo && aviso.codigo !== String(p.icIntegratorCode || propertyId)) {
    return { ok: false, mensaje: "Ese aviso no es de esta propiedad: no se toca." };
  }
  let tarea = null;
  if (aviso.existe) {
    const r = await icFetch("/listing/status", {
      method: "PATCH", conCookie: true,
      body: [{ listing_id: listingId, client_id: await icClientId(), status: "DELETED" }],
    });
    if (!r.ok) {
      await registrarLog(propertyId, "InfoCasas: borrar aviso repetido", false, `listing ${listingId} · HTTP ${r.status}`);
      return { ok: false, mensaje: "InfoCasas no aceptó el pedido. Probá de nuevo en unos minutos." };
    }
    tarea = icTaskId(r.data || {});
  }
  const quedan = (Array.isArray(p.icAvisosRepetidos) ? p.icAvisosRepetidos : []).filter((x) => String(x.listingId) !== listingId);
  await ref.update({
    icAvisosRepetidos: quedan.length ? quedan : FV.delete(),
    icRepetidosIds: quedan.length ? quedan.flatMap((x) => [x.listingId, x.fr].filter(Boolean)) : FV.delete(),
    icAvisosMuertos: Array.from(new Set(icMuertos(p).concat([listingId]))).slice(-20),
  });
  await registrarLog(propertyId, "InfoCasas: aviso repetido borrado", true, `listing ${listingId}${tarea ? " · tarea " + tarea : ""}`);
  return { ok: true, mensaje: aviso.existe ? "Pedido de baja enviado: InfoCasas lo borra en unos minutos." : "Ese aviso ya no estaba en InfoCasas: se sacó de la lista." };
}

exports.auditarInfocasas = onCall({ timeoutSeconds: 300 }, async (request) => {
  await exigirDireccion(request, "Solo la Dirección puede revisar los avisos de InfoCasas.");
  const datos = request.data || {};
  const accion = String(datos.accion || "revisar");
  if (!["revisar", "reenviar", "republicar", "repetidos", "borrarRepetido"].includes(accion)) {
    throw new HttpsError("invalid-argument", "Acción desconocida.");
  }
  // Avisos repetidos de toda la cuenta: una sola lectura de la lista de InfoCasas.
  if (accion === "repetidos") return await icBuscarRepetidos();
  const ids = [...new Set((Array.isArray(datos.propertyIds) ? datos.propertyIds : [])
    .map((x) => String(x || "").trim()).filter((x) => /^[A-Za-z0-9_-]{1,100}$/.test(x)))].slice(0, 8);
  if (!ids.length) throw new HttpsError("invalid-argument", "Faltan las propiedades.");
  if (accion === "borrarRepetido") {
    const r = await icBorrarRepetido(ids[0], String(datos.listingId || "").trim());
    return { ok: true, accion, filas: [{ id: ids[0], ...r }], at: new Date().toISOString() };
  }
  const filas = [];
  for (const id of ids) {
    try {
      if (accion === "reenviar") filas.push(await icReenviarDesdeAuditoria(id));
      else if (accion === "republicar") filas.push(await icRepublicarDesdeAuditoria(id));
      else filas.push(await icAuditarUna(id));
    } catch (e) {
      logger.warn(`auditarInfocasas ${accion} ${id}`, e);
      filas.push({ id, ok: false, situacion: "error", mensaje: String((e && e.message) || e).slice(0, 200) });
    }
    await new Promise((x) => setTimeout(x, 150));   // respiro: la API limita las peticiones
  }
  return { ok: true, accion, filas, at: new Date().toISOString() };
});

/* EXPLORADOR GENÉRICO (solo lectura). Hace GET a una ruta de la API y devuelve
   el cuerpo tal cual. Sirve para inspeccionar la forma real de los datos sin
   desplegar una función nueva por cada endpoint que queramos mirar.

   DOS CANDADOS, y son a propósito:
     1) SOLO GET. No acepta method: ningún POST puede salir por acá.
     2) Rechaza cualquier ruta que contenga "validate". POST /validate-listing
        NO valida: SINCRONIZA y BORRA del portal todo aviso que no venga en la
        lista enviada. Aunque hoy solo hagamos GET, el candado queda escrito
        para que nadie la habilite por descuido más adelante.

   Solo Dirección. */
exports.icGet = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  let path = String((request.data && request.data.path) || "").trim();
  if (!path) throw new HttpsError("invalid-argument", "Falta 'path' (por ejemplo: /listing).");
  if (!path.startsWith("/")) path = "/" + path;
  if (/validate/i.test(path)) {
    throw new HttpsError("permission-denied",
      "Ruta bloqueada: /validate-listing sincroniza y BORRA avisos del portal. No se toca desde acá.");
  }
  const params = (request.data && request.data.params) || null;
  if (params && typeof params === "object") {
    const qs = Object.entries(params)
      .filter(([, v]) => v != null && String(v) !== "")
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
    if (qs) path += (path.includes("?") ? "&" : "?") + qs;
  }
  const r = await icFetch(path, { conCookie: true });
  const d = r.data;
  // Los cuerpos pueden ser enormes (el catálogo pesa 95 KB). Se recorta para no
  // reventar la consola ni el límite de respuesta de la función.
  let cuerpo = d, recortado = false;
  if (typeof d === "string" && d.length > 4000) { cuerpo = d.slice(0, 4000); recortado = true; }
  else if (Array.isArray(d) && d.length > 5) { cuerpo = d.slice(0, 5); recortado = true; }
  else if (d && typeof d === "object" && Array.isArray(d.results) && d.results.length > 3) {
    cuerpo = { ...d, results: d.results.slice(0, 3) }; recortado = true;
  }
  return {
    ruta: path, status: r.status, ok: r.ok,
    tipoContenido: r.tipoContenido,
    claves: d && typeof d === "object" && !Array.isArray(d) ? Object.keys(d) : null,
    recortado, cuerpo,
  };
});

/* BUSCADOR DEL CATÁLOGO. Busca ubicaciones de InfoCasas por nombre.

   Existe porque los barrios se guardan en la subcolección "lotes" y las
   subcolecciones NO heredan la regla de adminData/{doc}: desde el navegador no
   se pueden leer. Sin esto habría que abrir Firestore a mano lote por lote.

   Parámetros: q (texto, opcional), depId (número, opcional), todos (bool: trae
   el listado completo del departamento, sin filtrar por texto).
   Solo lee. */
exports.icBuscarUbicacion = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const q = icNorm((request.data && request.data.q) || "");
  const depId = request.data && request.data.depId != null ? String(request.data.depId) : null;
  const todos = !!(request.data && request.data.todos);
  if (!q && !todos) throw new HttpsError("invalid-argument", "Pasá q (texto) o todos:true con depId.");

  const base = db.doc("adminData/infocasasUbicaciones");
  const cab = await base.get();
  if (!cab.exists) throw new HttpsError("failed-precondition", "Corré icUbicaciones primero.");
  const lotes = await base.collection("lotes").get();
  let items = [];
  for (const d of lotes.docs) for (const it of (d.data().items || [])) items.push(it);
  for (const st of (cab.data().catalogoStates || [])) items.push(st);

  if (depId) items = items.filter((x) => String(x.state_id) === depId);
  if (q) {
    // Coincidencia por inclusión en ambos sentidos: "atlantida" encuentra
    // "Atlántida Norte", y "ciudad del plata" encuentra "Ciudad del Plata".
    items = items.filter((x) => {
      const n = icNorm(x.name);
      return n.includes(q) || q.includes(n);
    });
  }
  items.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return {
    cantidad: items.length,
    resultados: items.slice(0, 200).map((x) => ({
      id: x.id, nombre: x.name, tipo: x.location_type, depId: Number(x.state_id),
    })),
  };
});

/* COBERTURA DEL MAPEO. Compara IC_DEPTOS e IC_ZONAS -las tablas que el feed XML
   viene usando desde siempre- contra el catálogo real de la API.

   Por qué importa: al publicar, el estate_id y el neighbourhood_id salen de esas
   tablas. Si un id no existe en el catálogo, o existe pero corresponde a otro
   barrio, la propiedad sale publicada en la zona equivocada y nos enteramos por
   un cliente, no por un error.

   Solo lee y compara. No publica ni modifica nada. */
exports.icCobertura = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }

  // Se lee el catálogo ya deduplicado que dejó icUbicaciones. Si nunca se corrió,
  // se avisa en vez de comparar contra nada.
  const base = db.doc("adminData/infocasasUbicaciones");
  const cab = await base.get();
  if (!cab.exists) {
    throw new HttpsError("failed-precondition", "Corré icUbicaciones primero: no hay catálogo guardado.");
  }
  const lotes = await base.collection("lotes").get();
  const barrios = [];
  for (const d of lotes.docs) for (const it of (d.data().items || [])) barrios.push(it);
  const states = cab.data().catalogoStates || [];

  // Índices del catálogo por id.
  const catBarrio = new Map();   // id -> {name, state_id}
  for (const b of barrios) catBarrio.set(String(b.id), b);
  const catState = new Map();
  for (const st of states) catState.set(String(st.id), st);

  // --- Departamentos ---
  const depsMal = [];
  for (const [nombre, id] of Object.entries(IC_DEPTOS)) {
    const c = catState.get(String(id));
    if (!c) { depsMal.push({ nuestro: nombre, id, problema: "el id no existe en el catálogo" }); continue; }
    if (icNorm(c.name) !== icNorm(nombre)) {
      depsMal.push({ nuestro: nombre, id, enCatalogo: c.name, problema: "el id apunta a otro departamento" });
    }
  }

  // --- Zonas por defecto ---
  // Acá cae TODA propiedad cuyo barrio no se reconoce, así que un id malo pesa
  // más que cualquier zona suelta. Faltaba verificarlo.
  const defectosMal = [];
  for (const [depId, zonaId] of Object.entries(IC_ZONA_DEFAULT || {})) {
    const c = catBarrio.get(String(zonaId));
    if (!c) { defectosMal.push({ depId: Number(depId), zonaId, problema: "el id no existe en el catálogo" }); continue; }
    if (String(c.state_id) !== String(depId)) {
      defectosMal.push({ depId: Number(depId), zonaId, enCatalogo: c.name,
                         depEnCatalogo: Number(c.state_id), problema: "la zona por defecto está en otro departamento" });
    }
  }

  // --- Zonas / barrios ---
  // Varias entradas de IC_ZONAS comparten id a propósito: son alias para que el
  // matching de texto agarre las variantes que escriben los agentes
  // ("cerrito" y "cerrito de la victoria" -> 36). No son un error.
  const inexistentes = [], distintos = [], coinciden = [];
  const idsUsados = new Set();
  for (const [depId, zonas] of Object.entries(IC_ZONAS)) {
    for (const [nombre, id] of Object.entries(zonas)) {
      idsUsados.add(String(id));
      const c = catBarrio.get(String(id));
      if (!c) { inexistentes.push({ depId: Number(depId), nuestro: nombre, id }); continue; }
      const mismoDep = String(c.state_id) === String(depId);
      if (icNorm(c.name) === icNorm(nombre) && mismoDep) { coinciden.push(id); continue; }
      distintos.push({
        depId: Number(depId), nuestro: nombre, id,
        enCatalogo: c.name, depEnCatalogo: Number(c.state_id),
        problema: !mismoDep ? "está en otro departamento" : "el nombre no coincide",
      });
    }
  }

  // Barrios del catálogo que no tenemos mapeados. Menos grave: el feed cae en la
  // zona por defecto del departamento (IC_ZONA_DEFAULT).
  const sinMapear = barrios
    .filter((b) => !idsUsados.has(String(b.id)))
    .map((b) => ({ id: b.id, nombre: b.name, depId: Number(b.state_id) }));

  const porDep = {};
  for (const b of sinMapear) porDep[b.depId] = (porDep[b.depId] || 0) + 1;

  return {
    catalogo: { departamentos: states.length, barrios: barrios.length },
    nuestro: { departamentos: Object.keys(IC_DEPTOS).length, zonas: idsUsados.size },
    // Lo que hay que mirar primero:
    departamentosConProblema: depsMal,
    zonasPorDefectoConProblema: defectosMal,
    zonasQueNoExisten: inexistentes,
    zonasConNombreDistinto: distintos.slice(0, 80),
    zonasConNombreDistintoTotal: distintos.length,
    zonasOk: coinciden.length,
    // Informativo:
    barriosSinMapear: sinMapear.length,
    barriosSinMapearPorDepartamento: porDep,
    muestraSinMapear: sinMapear.slice(0, 40),
    veredicto: (depsMal.length || defectosMal.length || inexistentes.length || distintos.length)
      ? "Hay diferencias: revisá las listas antes de publicar."
      : "El mapeo del feed XML coincide 100% con el catálogo de la API.",
  };
});

/** Prueba de conexión: confirma que la clave y la URL están bien, sin tocar nada. */
exports.icProbarConexion = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const r = await icFetch("/client");
  const lista = r.ok ? (Array.isArray(r.data) ? r.data : (r.data && (r.data.data || r.data.results)) || []) : [];
  const c = lista[0] || null;
  return {
    ok: r.ok, status: r.status, base: IC_API_BASE,
    claveCargada: !!IC_API_KEY,
    inmobiliarias: lista.length,
    clientId: IC_CLIENT_ID || (lista.length === 1 && c ? c.id : null),
    // El cupo es un tope duro de avisos publicables. Conviene mirarlo antes de
    // migrar: si el feed manda más propiedades que el cupo, sobran.
    cupo: c ? { total: c.initial_quota, usado: c.used_quota, libre: c.remained_quota } : null,
    data: r.ok ? r.data : null,
    detalle: r.ok ? null : r.data,
  };
});

/* Diagnóstico: prueba todas las rutas de la documentación, con y sin barra final,
   y devuelve qué contestó cada una. Sirve para dejar de adivinar de a una cuando
   la documentación y el servidor no coinciden. Solo hace GET: no toca nada. */
exports.icExplorar = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  // /task NO se prueba a secas: exige el id en la ruta (/task/{id}) y siempre
  // devuelve 404 sin él. El id sale del task_id que responde el POST /listing.
  // No es una falla: es cómo funciona. (Frank Payares, 31/08/2026.)
  const rutas = ["/client", "/location/download", "/listing"];
  const out = [];
  for (const base of rutas) {
    for (const p of [base, base + "/"]) {
      try {
        // Se arma la URL a mano para poder probar SIN la barra que agrega icFetch.
        const url = IC_API_BASE + p + `?_=${Date.now()}`;
        // /listing exige el header cookie con el client_id. Se manda en todas:
        // las que no lo piden lo ignoran.
        let cookie = null;
        try { cookie = await icClientId(); } catch (e) { /* sin client_id igual se prueba */ }
        const res = await axios({
          url, method: "GET",
          headers: { apikey: IC_API_KEY, Accept: "application/json", ...(cookie ? { cookie } : {}) },
          timeout: 15000, validateStatus: () => true,
        });
        const d = res.data;
        const tipo = Array.isArray(d) ? `array(${d.length})`
          : (typeof d === "string" && d.startsWith("<")) ? "html(404 Django)"
          : d && typeof d === "object" ? `objeto(${Object.keys(d).slice(0, 5).join(",")})`
          : typeof d;
        out.push({ ruta: p, status: res.status, tipo });
      } catch (e) {
        out.push({ ruta: p, status: "error", tipo: String(e.message).slice(0, 80) });
      }
    }
  }
  return { base: IC_API_BASE, resultados: out };
});

// =====================================================================
// AGENDA — TURNOS PARA RESERVAR
// ---------------------------------------------------------------------
// La Dirección publica horarios (por ejemplo, charlas 1 a 1 de 30 minutos el
// jueves de 10 a 12) y cada agente reserva el suyo desde la agenda.
//
// Todo pasa por esta función y no directo desde el navegador:
//  · Dos agentes no pueden quedarse con el mismo turno: la reserva es una
//    transacción.
//  · La reserva queda en la agenda de los DOS, en la colección visits (la misma
//    que usan la agenda, los recordatorios de 24 h y 2 h y el traspaso de
//    cartera). Con tipo "turno", así el Desempeño no la cuenta como una reunión
//    con un cliente.
//  · Se avisa con la campanita y el push (crearNotificacion).
//  · No hay que tocar las reglas de Firestore: la colección turnos solo la lee y
//    la escribe esta función.
//
// Una sola función con varias acciones, así se sube con un solo comando:
//   firebase deploy --only functions:turnos
//
// turnos/{id}: { bloqueId, titulo, fecha 'YYYY-MM-DD', hora 'HH:MM', horaFin,
//   lugar, notas, organizadorUid, organizadorNombre, estado ('libre'|'reservado'),
//   reservadoPor, reservadoNombre, reservadoEn, visitaAgenteId,
//   visitaOrganizadorId, creadoEn }
//
// REUNIONES DE EQUIPO (acciones "reunion" y "reunionCancelar")
// La Dirección arma una reunión e invita a los que elija, como en Google
// Calendar. Queda una copia en visits para cada uno (tipo "equipo", con el mismo
// reunionId), así le llegan los recordatorios de siempre. Pasa por acá porque el
// navegador no puede escribir en la agenda de otro, y para que un cambio de
// horario llegue a todas las copias y a todos los invitados.
// =====================================================================
const TURNO_DURACIONES = [15, 20, 30, 45, 60, 90];
const TURNO_MAX_POR_VEZ = 40;          // por día
const TURNO_MAX_DIAS = 31;             // días en una misma publicación
const TURNO_MAX_TOTAL = 200;           // turnos en una misma publicación
const TURNO_DIAS_LISTA = 120;
const REUNION_MAX_INVITADOS = 60;
const TURNO_DIAS = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
const TURNO_MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const turnoPad = (n) => String(n).padStart(2, "0");
const turnoMin = (hhmm) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ""));
  return m && +m[1] < 24 && +m[2] < 60 ? (+m[1]) * 60 + (+m[2]) : NaN;
};
const turnoHora = (min) => turnoPad(Math.floor(min / 60)) + ":" + turnoPad(min % 60);
// Uruguay no tiene horario de verano desde 2015: siempre UTC-3.
const turnoInstante = (fecha, hora) => new Date(`${fecha}T${hora}:00-03:00`).getTime();
const turnoFechaOk = (f) => /^\d{4}-\d{2}-\d{2}$/.test(String(f || "")) && !isNaN(new Date(`${f}T12:00:00-03:00`).getTime());
const turnoSumarDias = (fecha, n) => new Date(new Date(`${fecha}T12:00:00-03:00`).getTime() + n * 86400000 - 3 * 3600e3).toISOString().slice(0, 10);
function turnoFechaLarga(fecha) {
  const d = new Date(`${fecha}T12:00:00-03:00`);   // 15:00 UTC del mismo día
  return `${TURNO_DIAS[d.getUTCDay()]} ${d.getUTCDate()} de ${TURNO_MESES[d.getUTCMonth()]}`;
}
// "para el lunes 2 de noviembre" o "del lunes 2 al viernes 6 de noviembre".
function turnoCuando(fechas) {
  if (fechas.length === 1) return `para el ${turnoFechaLarga(fechas[0])}`;
  const a = new Date(`${fechas[0]}T12:00:00-03:00`), z = fechas[fechas.length - 1];
  const mismoMes = fechas[0].slice(0, 7) === z.slice(0, 7);
  return `del ${TURNO_DIAS[a.getUTCDay()]} ${a.getUTCDate()}${mismoMes ? "" : " de " + TURNO_MESES[a.getUTCMonth()]} al ${turnoFechaLarga(z)}`;
}

// La lógica va aparte de onCall para poder probarla con un Firestore simulado.
// D: { db, HttpsError, esDireccion, notificar, ADMIN_EMAIL, RANGOS_DIRECCION, ahora }
async function turnosAccion(ctx, D) {
  const { db, HttpsError } = D;
  const ahora = D.ahora ? D.ahora() : Date.now();
  const ahoraIso = new Date(ahora).toISOString();
  const hoy = new Date(ahora - 3 * 3600e3).toISOString().slice(0, 10);
  const uid = String(ctx.uid || "");
  const email = String(ctx.email || "").toLowerCase();
  const d = ctx.data || {};

  const uSnap = await db.doc(`users/${uid}`).get();
  const yo = uSnap.exists ? uSnap.data() : null;
  if (!yo || (yo.status !== "approved" && email !== D.ADMIN_EMAIL)) {
    throw new HttpsError("permission-denied", "Tu cuenta no está aprobada.");
  }
  const esDir = await D.esDireccion(uid, email);
  const miNombre = String(yo.name || email || "Agente");
  const col = db.collection("turnos");
  const visitas = db.collection("visits");
  const accion = String(d.accion || "");

  // Lo que ve cada uno: un agente no ve quién reservó los turnos de los demás.
  const ver = (id, t) => {
    const mio = t.reservadoPor === uid;
    const ve = esDir || mio || t.organizadorUid === uid;
    return {
      id, bloqueId: t.bloqueId || "", titulo: t.titulo || "Turno", fecha: t.fecha, hora: t.hora, horaFin: t.horaFin,
      lugar: t.lugar || "", notas: t.notas || "", organizadorUid: t.organizadorUid || "", organizadorNombre: t.organizadorNombre || "",
      libre: !t.reservadoPor, mio,
      reservadoPor: ve ? (t.reservadoPor || null) : null,
      reservadoNombre: ve ? (t.reservadoNombre || "") : "",
    };
  };
  // El aviso lleva a la agenda en ese día (url: la usan la campanita y el push).
  const avisar = async (destUid, subtipo, titulo, texto, extra, tipo) => {
    if (!destUid) return;
    const x = extra || {};
    const url = "agenda.html" + (x.fecha ? "?fecha=" + x.fecha : "") + (subtipo === "nuevos" ? (x.fecha ? "&" : "?") + "turnos=1" + (x.bloqueId ? "&bloque=" + x.bloqueId : "") : "");
    try {
      await D.notificar({ uid: destUid }, Object.assign({ type: tipo || "turno", subtipo, userName: titulo, text: texto, url }, x),
        { title: titulo, body: texto });
    } catch (e) { /* un aviso que no sale no deshace la reserva */ }
  };

  // ---------- Ver los turnos ----------
  if (accion === "listar") {
    const desde = turnoFechaOk(d.desde) ? String(d.desde) : hoy;
    let hasta = turnoFechaOk(d.hasta) ? String(d.hasta) : turnoSumarDias(desde, TURNO_DIAS_LISTA);
    // Nunca más de un año de una vez (para que nadie lea toda la colección).
    const tope = turnoSumarDias(desde, 366);
    if (hasta > tope) hasta = tope;
    const snap = await col.where("fecha", ">=", desde).where("fecha", "<=", hasta).get();
    const lista = [];
    snap.docs.forEach((s) => {
      const t = s.data();
      if (!t.reservadoPor && turnoInstante(t.fecha, t.hora) <= ahora) return;   // libre y ya pasó
      if (!esDir && t.reservadoPor && t.reservadoPor !== uid && t.organizadorUid !== uid) return;   // de otro agente
      lista.push(ver(s.id, t));
    });
    lista.sort((a, b) => (a.fecha + a.hora).localeCompare(b.fecha + b.hora));
    return { turnos: lista, esDireccion: esDir };
  }

  // ---------- Publicar turnos (Dirección) ----------
  // Uno o varios días con el mismo horario (por ejemplo, una semana de reuniones
  // 1 a 1). Todo queda en un mismo bloque: cada agente reserva un solo turno.
  if (accion === "crear") {
    if (!esDir) throw new HttpsError("permission-denied", "Solo la Dirección publica turnos.");
    const titulo = String(d.titulo || "").trim().slice(0, 80) || "Reunión 1 a 1";
    const pedidas = Array.isArray(d.fechas) && d.fechas.length ? d.fechas : [d.fecha];
    const fechas = Array.from(new Set(pedidas.map((x) => String(x || "")))).sort();
    if (fechas.length > TURNO_MAX_DIAS) throw new HttpsError("invalid-argument", `Elegí hasta ${TURNO_MAX_DIAS} días por vez.`);
    const ini0 = turnoMin(d.desde), fin0 = turnoMin(d.hasta), dur = Number(d.duracion);
    for (const f of fechas) {
      if (!turnoFechaOk(f)) throw new HttpsError("invalid-argument", "Elegí una fecha válida.");
      // La agenda de los agentes muestra los turnos de los próximos 4 meses.
      if (f > turnoSumarDias(hoy, TURNO_DIAS_LISTA)) throw new HttpsError("invalid-argument", "Elegí días dentro de los próximos 4 meses.");
    }
    if (isNaN(ini0) || isNaN(fin0) || fin0 <= ini0) throw new HttpsError("invalid-argument", "La hora de fin tiene que ser después de la de inicio.");
    if (TURNO_DURACIONES.indexOf(dur) < 0) throw new HttpsError("invalid-argument", "Elegí cuánto dura cada turno.");
    const cant = Math.floor((fin0 - ini0) / dur);
    if (cant < 1) throw new HttpsError("invalid-argument", `En ese horario no entra un turno de ${dur} minutos.`);
    if (cant > TURNO_MAX_POR_VEZ) throw new HttpsError("invalid-argument", `Serían ${cant} turnos${fechas.length > 1 ? " por día" : ""}: el máximo es ${TURNO_MAX_POR_VEZ}${fechas.length > 1 ? " por día" : " por vez"}.`);
    if (cant * fechas.length > TURNO_MAX_TOTAL) throw new HttpsError("invalid-argument", `Serían ${cant * fechas.length} turnos: el máximo es ${TURNO_MAX_TOTAL} por vez.`);
    const lugar = String(d.lugar || "").trim().slice(0, 200);
    const notas = String(d.notas || "").trim().slice(0, 1000);
    const bloqueId = col.doc().id;
    const batch = db.batch();
    const creados = [];
    const conTurnos = new Set();
    let salteados = 0;
    for (const fecha of fechas) {
      // No se crean los que ya pasaron ni los que chocan con otros turnos tuyos de ese día.
      const delDia = await col.where("organizadorUid", "==", uid).where("fecha", "==", fecha).get();
      const ocupados = delDia.docs.map((x) => x.data()).map((t) => [turnoMin(t.hora), turnoMin(t.horaFin)]);
      for (let i = 0; i < cant; i++) {
        const a = ini0 + i * dur, b = a + dur;
        if (turnoInstante(fecha, turnoHora(a)) <= ahora || ocupados.some(([x, y]) => a < y && b > x)) { salteados++; continue; }
        const ref = col.doc();
        const t = { bloqueId, titulo, fecha, hora: turnoHora(a), horaFin: turnoHora(b), lugar, notas,
          organizadorUid: uid, organizadorNombre: miNombre, estado: "libre", reservadoPor: null, reservadoNombre: "", creadoEn: ahoraIso };
        batch.set(ref, t);
        creados.push(ver(ref.id, t));
        conTurnos.add(fecha);
      }
    }
    if (!creados.length) {
      throw new HttpsError("failed-precondition", fechas.length > 1
        ? "No se publicó ningún turno: esos horarios ya pasaron o chocan con turnos que ya tenías."
        : "No se publicó ningún turno: ese horario ya pasó o choca con turnos que ya tenías.");
    }
    await batch.commit();
    const dias = Array.from(conTurnos).sort();
    if (d.avisar !== false) {
      const texto = `${miNombre} publicó ${creados.length === 1 ? "un turno" : creados.length + " turnos"} de ${titulo} ${turnoCuando(dias)}. Reservá el tuyo desde la agenda.`;
      const us = await db.collection("users").where("status", "==", "approved").get();
      const destinos = us.docs.filter((u) => {
        const x = u.data() || {};
        return u.id !== uid && D.RANGOS_DIRECCION.indexOf(String(x.rank || "")) < 0 && String(x.email || "").toLowerCase() !== D.ADMIN_EMAIL;
      });
      // Todos a la vez: de a uno, con un equipo grande, publicar tardaba mucho.
      await Promise.all(destinos.map((u) => avisar(u.id, "nuevos", "Turnos para reservar", texto, { fecha: dias[0], bloqueId })));
    }
    return { creados: creados.length, salteados, bloqueId, turnos: creados, dias: dias.length };
  }

  // ---------- Reservar (agentes) ----------
  if (accion === "reservar") {
    const id = String(d.turnoId || "");
    if (!id) throw new HttpsError("invalid-argument", "Falta el turno.");
    const ref = col.doc(id);
    const vAg = visitas.doc(), vOrg = visitas.doc();
    let t = null;
    await db.runTransaction(async (tx) => {
      const s = await tx.get(ref);
      if (!s.exists) throw new HttpsError("not-found", "Ese turno ya no existe.");
      t = s.data();
      if (t.organizadorUid === uid) throw new HttpsError("failed-precondition", "Es un turno que publicaste vos.");
      if (t.reservadoPor === uid) throw new HttpsError("already-exists", "Ese turno ya es tuyo.");
      if (t.reservadoPor) throw new HttpsError("already-exists", "Alguien lo reservó recién. Elegí otro horario.");
      if (turnoInstante(t.fecha, t.hora) <= ahora) throw new HttpsError("failed-precondition", "Ese turno ya pasó.");
      if (t.bloqueId) {
        const otro = await tx.get(col.where("bloqueId", "==", t.bloqueId).where("reservadoPor", "==", uid));
        if (!otro.empty) {
          const o = otro.docs[0].data();
          throw new HttpsError("already-exists", `Ya tenés el turno de las ${o.hora} en estos horarios. Si lo querés cambiar, cancelalo primero.`);
        }
      }
      const comun = { eventType: "turno", date: t.fecha, time: t.hora, endTime: t.horaFin, location: t.lugar || "", notes: t.notas || "",
        turnoId: id, reminder24h: true, reminder2h: true, reminded24h: false, reminded2h: false, createdAt: ahoraIso, updatedAt: ahoraIso };
      tx.set(vAg, Object.assign({}, comun, { userId: uid, title: `${t.titulo} con ${t.organizadorNombre}`, conUid: t.organizadorUid, conNombre: t.organizadorNombre }));
      tx.set(vOrg, Object.assign({}, comun, { userId: t.organizadorUid, title: `${t.titulo} con ${miNombre}`, conUid: uid, conNombre: miNombre }));
      tx.update(ref, { estado: "reservado", reservadoPor: uid, reservadoNombre: miNombre, reservadoEn: ahoraIso,
        visitaAgenteId: vAg.id, visitaOrganizadorId: vOrg.id });
    });
    await avisar(t.organizadorUid, "reservado", "Turno reservado",
      `${miNombre} reservó ${t.titulo} el ${turnoFechaLarga(t.fecha)} a las ${t.hora}.`, { fecha: t.fecha, turnoId: id });
    return { ok: true, visitaId: vAg.id, turno: ver(id, Object.assign({}, t, { reservadoPor: uid, reservadoNombre: miNombre })) };
  }

  // ---------- Cancelar una reserva (el agente o la Dirección) ----------
  if (accion === "cancelar") {
    const id = String(d.turnoId || "");
    if (!id) throw new HttpsError("invalid-argument", "Falta el turno.");
    const ref = col.doc(id);
    let t = null, cancelaElAgente = false, loHeredo = false;
    await db.runTransaction(async (tx) => {
      const s = await tx.get(ref);
      if (!s.exists) throw new HttpsError("not-found", "Ese turno ya no existe.");
      t = s.data();
      if (!t.reservadoPor) throw new HttpsError("failed-precondition", "Ese turno no estaba reservado.");
      cancelaElAgente = t.reservadoPor === uid;
      if (!cancelaElAgente && t.organizadorUid !== uid && !esDir) {
        // Si la agenda de quien lo reservó pasó a otro agente (traspaso de
        // cartera), el que la recibió puede cancelar el turno que le quedó.
        if (t.visitaAgenteId) {
          const c = await tx.get(visitas.doc(t.visitaAgenteId));
          loHeredo = c.exists && (c.data() || {}).userId === uid;
        }
        if (!loHeredo) throw new HttpsError("permission-denied", "No es tu turno.");
      }
      // Lo que ya pasó queda como historia en las dos agendas.
      if (turnoInstante(t.fecha, t.hora) <= ahora) throw new HttpsError("failed-precondition", "Ese turno ya pasó.");
      if (t.visitaAgenteId) tx.delete(visitas.doc(t.visitaAgenteId));
      if (t.visitaOrganizadorId) tx.delete(visitas.doc(t.visitaOrganizadorId));
      tx.update(ref, { estado: "libre", reservadoPor: null, reservadoNombre: "", reservadoEn: null, visitaAgenteId: null, visitaOrganizadorId: null });
    });
    const cuando = `${turnoFechaLarga(t.fecha)} a las ${t.hora}`;
    if (cancelaElAgente) {
      await avisar(t.organizadorUid, "cancelado", "Turno cancelado", `${t.reservadoNombre || miNombre} canceló su turno de ${t.titulo} del ${cuando}. Quedó libre de nuevo.`, { fecha: t.fecha, turnoId: id });
    } else if (loHeredo) {
      await avisar(t.organizadorUid, "cancelado", "Turno cancelado", `${miNombre} canceló el turno de ${t.titulo} del ${cuando} que había reservado ${t.reservadoNombre || "otro agente"}. Quedó libre de nuevo.`, { fecha: t.fecha, turnoId: id });
    } else {
      await avisar(t.reservadoPor, "cancelado", "Turno cancelado", `${miNombre} canceló tu turno de ${t.titulo} del ${cuando}.`, { fecha: t.fecha, turnoId: id });
    }
    return { ok: true };
  }

  // ---------- Borrar turnos (Dirección): uno o todo un bloque ----------
  if (accion === "borrar") {
    if (!esDir) throw new HttpsError("permission-denied", "Solo la Dirección borra turnos.");
    let refs = [];
    if (d.bloqueId) refs = (await col.where("bloqueId", "==", String(d.bloqueId)).get()).docs.map((s) => s.ref);
    else if (d.turnoId) refs = [col.doc(String(d.turnoId))];
    else throw new HttpsError("invalid-argument", "Falta qué borrar.");
    let borrados = 0;
    const avisos = [];
    for (const ref of refs) {
      // Cada uno en su transacción: si justo lo estaban reservando, no queda
      // una reserva colgada de un turno que ya no existe.
      const r = await db.runTransaction(async (tx) => {
        const s = await tx.get(ref);
        if (!s.exists) return null;
        const t = s.data();
        if (d.soloLibres && t.reservadoPor) return null;
        if (t.visitaAgenteId) tx.delete(visitas.doc(t.visitaAgenteId));
        if (t.visitaOrganizadorId) tx.delete(visitas.doc(t.visitaOrganizadorId));
        tx.delete(ref);
        return t;
      });
      if (!r) continue;
      borrados++;
      if (r.reservadoPor && turnoInstante(r.fecha, r.hora) > ahora) avisos.push(r);
    }
    await Promise.all(avisos.map((t) => avisar(t.reservadoPor, "cancelado", "Turno cancelado",
      `${miNombre} canceló tu turno de ${t.titulo} del ${turnoFechaLarga(t.fecha)} a las ${t.hora}.`, { fecha: t.fecha })));
    return { borrados };
  }

  // ---------- Reunión de equipo: crear o cambiar (Dirección) ----------
  // data: { reunionId? (para cambiar), idNuevo? (para crear, lo arma el navegador), titulo, fecha, hora,
  //         horaFin, lugar, notas, invitados: [uid] }
  if (accion === "reunion") {
    if (!esDir) throw new HttpsError("permission-denied", "Solo la Dirección arma reuniones de equipo.");
    const titulo = String(d.titulo || "").trim().slice(0, 80) || "Reunión de equipo";
    const fecha = String(d.fecha || "");
    if (!turnoFechaOk(fecha)) throw new HttpsError("invalid-argument", "Elegí una fecha válida.");
    const ini = turnoMin(d.hora);
    if (isNaN(ini)) throw new HttpsError("invalid-argument", "Elegí a qué hora empieza.");
    let fin = turnoMin(d.horaFin);
    if (isNaN(fin)) fin = Math.min(ini + 60, 23 * 60 + 59);
    if (fin <= ini) throw new HttpsError("invalid-argument", "La hora de fin tiene que ser después de la de inicio.");
    const lugar = String(d.lugar || "").trim().slice(0, 200);
    const notas = String(d.notas || "").trim().slice(0, 1000);
    const pedidosTodos = Array.from(new Set((Array.isArray(d.invitados) ? d.invitados : []).map(String))).filter(Boolean);
    const esDeDireccion = (x) => !!x && (D.RANGOS_DIRECCION.indexOf(String(x.rank || "")) >= 0 || String(x.email || "").toLowerCase() === D.ADMIN_EMAIL);
    const hora = turnoHora(ini), horaFin = turnoHora(fin);
    const futura = turnoInstante(fecha, hora) > ahora;
    const cuando = `${turnoFechaLarga(fecha)} a las ${hora}`;
    const recordar = { reminder24h: true, reminder2h: true, reminded24h: false, reminded2h: false, createdAt: ahoraIso };

    // Quién organiza y qué copias hay (al cambiar una reunión).
    const editar = !!d.reunionId;
    let reunionId = "", copias = [], antes = null, org = uid, orgNombre = miNombre;
    if (editar) {
      reunionId = String(d.reunionId);
      const snap = await visitas.where("reunionId", "==", reunionId).get();
      copias = snap.docs.map((s) => ({ ref: s.ref, v: s.data() || {} })).filter((x) => x.v.eventType === "equipo");
      if (!copias.length) throw new HttpsError("not-found", "Esa reunión ya no existe.");
      // El organizador es alguien de la Dirección: se confirma en su perfil, no
      // en lo que diga la copia (cada uno puede escribir en su propia agenda).
      for (const x of copias) {
        if (!x.v.userId || x.v.userId !== x.v.organizadorUid) continue;
        const u = await db.doc(`users/${x.v.userId}`).get();
        if (u.exists && esDeDireccion(u.data())) { antes = x.v; break; }
      }
      if (antes) { org = antes.organizadorUid; orgNombre = antes.organizadorNombre || miNombre; }
      else antes = copias[0].v;   // sin copia del organizador: queda a nombre de quien la cambia
    } else {
      // El navegador manda un id propio: si la misma reunión llega dos veces
      // (doble clic, reintento), no se crea ni se avisa dos veces.
      const idNuevo = String(d.idNuevo || "");
      if (/^[A-Za-z0-9_-]{10,40}$/.test(idNuevo)) {
        reunionId = idNuevo;
        const ya = await visitas.where("reunionId", "==", reunionId).get();
        if (!ya.empty) return { ok: true, reunionId, invitados: Math.max(0, ya.size - 1), repetida: true };
      } else reunionId = visitas.doc().id;
    }

    // Invitados: todos menos el organizador, con la cuenta activa.
    const pedidos = pedidosTodos.filter((x) => x !== org);
    if (!pedidos.length) throw new HttpsError("invalid-argument", "Elegí a quién invitar.");
    if (pedidos.length > REUNION_MAX_INVITADOS) throw new HttpsError("invalid-argument", `Son muchos invitados: el máximo es ${REUNION_MAX_INVITADOS}.`);
    const perfiles = await Promise.all(pedidos.map((x) => db.doc(`users/${x}`).get()));
    const invitados = [];
    perfiles.forEach((s, i) => {
      const x = s.exists ? (s.data() || {}) : null;
      if (x && (x.status === "approved" || String(x.email || "").toLowerCase() === D.ADMIN_EMAIL)) {
        invitados.push({ uid: pedidos[i], nombre: String(x.name || x.email || "Agente") });
      }
    });
    if (!invitados.length) throw new HttpsError("invalid-argument", "Ninguno de los invitados tiene la cuenta activa.");
    const comun = { eventType: "equipo", title: titulo, date: fecha, time: hora, endTime: horaFin, location: lugar, notes: notas,
      invitados, reunionId, organizadorUid: org, organizadorNombre: orgNombre, updatedAt: ahoraIso };

    if (!editar) {
      const batch = db.batch();
      [{ uid, nombre: miNombre }].concat(invitados).forEach((p) => {
        batch.set(visitas.doc(), Object.assign({}, comun, recordar, { userId: p.uid }));
      });
      await batch.commit();
      if (futura) {
        await Promise.all(invitados.map((p) => avisar(p.uid, "invitacion", "Reunión de equipo",
          `${miNombre} te invitó a ${titulo} el ${cuando}.`, { fecha, reunionId }, "reunion")));
      }
      return { ok: true, reunionId, invitados: invitados.length };
    }

    const cambioHorario = antes.date !== fecha || antes.time !== hora;
    const cambio = cambioHorario || antes.endTime !== horaFin || String(antes.location || "") !== lugar || antes.title !== titulo;
    const quedan = new Set(invitados.map((p) => p.uid));
    const tiene = new Set();
    const quitados = [], siguen = [];
    const batch = db.batch();
    const datosNuevos = Object.assign({}, comun, cambioHorario ? { reminded24h: false, reminded2h: false } : {});
    copias.forEach((x) => {
      const quien = x.v.userId;
      if (!quien || tiene.has(quien)) { batch.delete(x.ref); return; }   // copia repetida o sin dueño
      tiene.add(quien);
      if (quien === org || quedan.has(quien)) {
        batch.update(x.ref, datosNuevos);
        if (quien !== org) siguen.push(quien);
      } else {
        batch.delete(x.ref);
        quitados.push(quien);
      }
    });
    const agregados = invitados.filter((p) => !tiene.has(p.uid));
    if (!tiene.has(org)) batch.set(visitas.doc(), Object.assign({}, comun, recordar, { userId: org }));
    agregados.forEach((p) => { batch.set(visitas.doc(), Object.assign({}, comun, recordar, { userId: p.uid })); });
    await batch.commit();
    const antesCuando = `${turnoFechaLarga(antes.date)} a las ${antes.time}`;
    const yaPaso = turnoInstante(antes.date, antes.time) <= ahora && !futura;
    if (!yaPaso) {
      const envios = [];
      agregados.forEach((p) => { if (p.uid !== uid) envios.push(avisar(p.uid, "invitacion", "Reunión de equipo", `${miNombre} te invitó a ${titulo} el ${cuando}.`, { fecha, reunionId }, "reunion")); });
      quitados.forEach((q) => { if (q !== uid) envios.push(avisar(q, "cancelada", "Reunión de equipo", `Ya no estás invitado a ${antes.title || titulo} del ${antesCuando}.`, { fecha: antes.date, reunionId }, "reunion")); });
      if (cambio) {
        const texto = cambioHorario ? `${antes.title || titulo} cambió de horario: ahora es el ${cuando}.` : `${miNombre} cambió los datos de ${titulo} del ${cuando}.`;
        siguen.concat(org).forEach((q) => { if (q !== uid) envios.push(avisar(q, "cambio", "Reunión de equipo", texto, { fecha, reunionId }, "reunion")); });
      }
      await Promise.all(envios);
    }
    return { ok: true, reunionId, agregados: agregados.length, quitados: quitados.length };
  }

  // ---------- Reunión de equipo: cancelar (Dirección) ----------
  if (accion === "reunionCancelar") {
    if (!esDir) throw new HttpsError("permission-denied", "Solo la Dirección cancela reuniones de equipo.");
    const reunionId = String(d.reunionId || "");
    if (!reunionId) throw new HttpsError("invalid-argument", "Falta la reunión.");
    const snap = await visitas.where("reunionId", "==", reunionId).get();
    const copias = snap.docs.filter((s) => (s.data() || {}).eventType === "equipo");
    if (!copias.length) return { ok: true, borrados: 0 };
    const v0 = copias.map((s) => s.data() || {}).find((v) => v.userId === v.organizadorUid) || copias[0].data() || {};
    const batch = db.batch();
    copias.forEach((s) => batch.delete(s.ref));
    await batch.commit();
    if (turnoInstante(v0.date, v0.time) > ahora) {
      const texto = `${miNombre} canceló ${v0.title || "la reunión"} del ${turnoFechaLarga(v0.date)} a las ${v0.time}.`;
      const quienes = Array.from(new Set(copias.map((s) => (s.data() || {}).userId).filter((q) => q && q !== uid)));
      await Promise.all(quienes.map((q) => avisar(q, "cancelada", "Reunión cancelada", texto, { fecha: v0.date, reunionId }, "reunion")));
    }
    return { ok: true, borrados: copias.length };
  }

  throw new HttpsError("invalid-argument", "Acción desconocida.");
}

exports.turnos = onCall(async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  return turnosAccion(
    { uid: request.auth.uid, email: request.auth.token.email || "", data: request.data || {} },
    { db, HttpsError, esDireccion, notificar: crearNotificacion, ADMIN_EMAIL, RANGOS_DIRECCION },
  );
});

// =====================================================================
// COMPARTIR — vista previa con foto en WhatsApp, Facebook, Telegram…
// ---------------------------------------------------------------------
// Las redes arman la vista previa de un link leyendo las etiquetas og:* del
// HTML que reciben, y NO ejecutan JavaScript. propiedad.html completa esas
// etiquetas con JavaScript, así que WhatsApp veía siempre la tarjeta genérica,
// sin foto. Esta función las arma en el servidor:
//
//   https://us-central1-<proyecto>.cloudfunctions.net/ver/<id>
//     · robots de vista previa -> HTML con título, precio, zona y foto
//     · personas               -> a la página de siempre
//                                 (malaveinmobiliaria.com/propiedad.html?id=…)
//   …/ver/<id>/foto.jpg?v=<huella>
//     · la portada recortada a 1200×630 y liviana. WhatsApp no muestra fotos
//       pesadas (con más de ~300 KB la vista previa sale sin imagen) y las
//       portadas se suben a 1200 px de ancho: muchas pasan ese peso. La huella
//       cambia cuando cambia la portada, así no queda pegada la anterior.
//
// Solo lee: no escribe en la propiedad (eso dispararía la sincronización con
// los portales). La foto se achica con jpeg.js, que está en esta carpeta.
// =====================================================================
const VER_PROYECTO = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || "mi-cartera-inmobiliaria";
const VER_BASE = `https://us-central1-${VER_PROYECTO}.cloudfunctions.net/ver`;
const VER_SITIO = String(process.env.SITIO_WEB || "https://malaveinmobiliaria.com").replace(/\/+$/, "");
const VER_LOGO = VER_SITIO + "/icon-512.png";
const VER_ANCHO = 1200, VER_ALTO = 630;      // la proporción de las vistas previas grandes
const VER_PESO_MAX = 250 * 1024;              // margen bajo el límite de WhatsApp
// Estados que se muestran con sus datos, igual que en la web. Las dadas de baja,
// las cerradas por afuera y las tasaciones salen con la tarjeta de MALAVE.
const VER_ESTADOS = { available: "", reserved: "Reservada", sold: "Vendida", rented: "Alquilada" };
const VER_TIPOS = { casa: "Casa", apartamento: "Apartamento", terreno: "Terreno", local: "Local comercial", oficina: "Oficina",
  galpon: "Galpón", campo: "Campo", chacra: "Chacra", cochera: "Cochera", llave: "Llave de negocio", habitacion: "Habitación" };
// Todo navegador de una persona se presenta con "Mozilla/"; los robots de vista
// previa casi nunca, y los que sí, se nombran. Si una persona cae como robot no
// pasa nada: la página que recibe la manda igual a la propiedad.
const VER_ROBOT = /bot|crawl|spider|slurp|facebookexternalhit|facebookcatalog|whatsapp|telegram|twitter|linkedin|slack|discord|skypeuripreview|microsoftpreview|preview|viber|kakaotalk|snapchat|pinterest|embedly|iframely|vkshare|quora|outbrain|tumblr|mastodon|bluesky|cardyb|google-|yandex|duckduck|ia_archiver/i;
// Solo se descargan fotos de Firebase Storage. Cualquier otra dirección se usa
// tal cual, sin que el servidor la pida.
const VER_FOTO_HOSTS = /^https:\/\/(firebasestorage\.googleapis\.com|storage\.googleapis\.com)\//i;

function verEsRobot(ua) {
  const s = String(ua || "");
  return !/mozilla\//i.test(s) || VER_ROBOT.test(s);
}
const verEsc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));
const verNum = (n) => String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
const verHuella = (u) => crypto.createHash("sha1").update(String(u)).digest("hex").slice(0, 10);
const verPublica = (p) => !!p && Object.prototype.hasOwnProperty.call(VER_ESTADOS, p.status || "available");

function verLugar(p) {
  const c = String(p.ciudad || "").trim(), d = String(p.departamento || "").trim();
  if (c && d) return c === d ? c : `${c}, ${d}`;
  return String(p.location || "").trim() || c || d || "Uruguay";
}
function verPrecio(p) {
  const n = Number(p.price) || 0;
  if (!(n > 0)) return "Precio a consultar";
  return (p.currency === "UYU" ? "$U " : "US$ ") + verNum(n) + (p.type === "rent" ? " por mes" : "");
}
function verTitulo(p) {
  let t = String(p.title || "").replace(/\s+/g, " ").trim();
  if (!t) t = `${VER_TIPOS[String(p.realEstateType || "").toLowerCase()] || "Propiedad"} en ${verLugar(p)}`;
  if (t.length > 110) t = t.slice(0, 108).replace(/\s+\S*$/, "") + "…";
  return t;
}
// "En alquiler · $U 23.500 por mes · Aguada, Montevideo · 2 dormitorios · 1 baño · 50 m²"
function verDescripcion(p) {
  const dor = Number(p.bedrooms) || 0, ban = Number(p.bathrooms) || 0;
  const m2 = Number(p.totalArea) || Number(p.builtArea) || 0;
  return [
    VER_ESTADOS[p.status || "available"] || (p.type === "rent" ? "En alquiler" : "En venta"),
    verPrecio(p),
    verLugar(p),
    dor > 0 ? `${dor} ${dor === 1 ? "dormitorio" : "dormitorios"}` : "",
    ban > 0 ? `${ban} ${ban === 1 ? "baño" : "baños"}` : "",
    m2 > 0 ? `${verNum(m2)} m²` : "",
  ].filter(Boolean).join(" · ");
}
function verPortada(p) {
  const l = Array.isArray(p.images) ? p.images : [];
  return l.find((u) => typeof u === "string" && /^https:\/\/[^\s"'<>]+$/i.test(u)) || "";
}

// La página que leen los robots. Lleva además un enlace y una redirección para
// el caso raro de que la abra una persona.
function verPagina(o) {
  const e = verEsc;
  const img = o.logo
    ? [`<meta property="og:image" content="${e(o.imagen)}">`,
      "<meta property=\"og:image:width\" content=\"512\">", "<meta property=\"og:image:height\" content=\"512\">"]
    : [`<meta property="og:image" content="${e(o.imagen)}">`, `<meta property="og:image:secure_url" content="${e(o.imagen)}">`,
      "<meta property=\"og:image:type\" content=\"image/jpeg\">",
      `<meta property="og:image:width" content="${VER_ANCHO}">`, `<meta property="og:image:height" content="${VER_ALTO}">`];
  return [
    "<!DOCTYPE html>",
    "<html lang=\"es\">",
    "<head>",
    "<meta charset=\"utf-8\">",
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
    `<title>${e(o.logo && !o.datos ? o.titulo : o.titulo + " | MALAVE")}</title>`,
    `<meta name="description" content="${e(o.descripcion)}">`,
    "<meta name=\"robots\" content=\"noindex\">",
    "<meta property=\"og:type\" content=\"website\">",
    "<meta property=\"og:site_name\" content=\"MALAVE Inmobiliaria\">",
    "<meta property=\"og:locale\" content=\"es_UY\">",
    `<meta property="og:url" content="${e(o.url)}">`,
    `<meta property="og:title" content="${e(o.titulo)}">`,
    `<meta property="og:description" content="${e(o.descripcion)}">`,
    ...img,
    `<meta property="og:image:alt" content="${e(o.titulo)}">`,
    `<meta name="twitter:card" content="${o.logo ? "summary" : "summary_large_image"}">`,
    `<meta name="twitter:title" content="${e(o.titulo)}">`,
    `<meta name="twitter:description" content="${e(o.descripcion)}">`,
    `<meta name="twitter:image" content="${e(o.imagen)}">`,
    "<meta name=\"theme-color\" content=\"#243447\">",
    "</head>",
    "<body>",
    `<p><a href="${e(o.destino)}">${e(o.titulo)}</a></p>`,
    `<script>location.replace(${JSON.stringify(o.destino).replace(/</g, "\\u003c")});</script>`,
    "</body>",
    "</html>",
  ].join("\n");
}
function verPaginaGenerica(url, destino) {
  return verPagina({ titulo: "MALAVE Inmobiliaria", descripcion: "Propiedades en venta y alquiler en Uruguay.",
    imagen: VER_LOGO, logo: true, datos: false, url, destino });
}

// ---- La foto de portada, achicada ----
// Recorte centrado con la proporción de destino y cambio de tamaño con filtro
// (promedia los píxeles que caen en cada punto: no quedan bordes serruchados).
function verPesos(origen, destino) {
  const escala = origen / destino, radio = Math.max(1, escala);
  const ini = new Int32Array(destino), n = new Int32Array(destino), off = new Int32Array(destino);
  const w = [];
  for (let i = 0; i < destino; i++) {
    const c = (i + 0.5) * escala - 0.5;
    const a = Math.max(0, Math.ceil(c - radio));
    const z = Math.max(a, Math.min(origen - 1, Math.floor(c + radio)));
    const ws = [];
    let suma = 0;
    for (let j = a; j <= z; j++) { const v = Math.max(0, 1 - Math.abs(j - c) / radio); ws.push(v); suma += v; }
    if (!(suma > 0)) { ws.fill(0); ws[0] = 1; suma = 1; }
    ini[i] = a; n[i] = ws.length; off[i] = w.length;
    for (const v of ws) w.push(v / suma);
  }
  return { ini, n, off, w: Float32Array.from(w) };
}
function verRecortar(src, sw, sh, dw, dh) {
  const rel = dw / dh;
  let cw = sw, ch = Math.round(sw / rel);
  if (ch > sh) { ch = sh; cw = Math.max(1, Math.min(sw, Math.round(sh * rel))); }
  ch = Math.max(1, ch);
  const cx = Math.floor((sw - cw) / 2), cy = Math.floor((sh - ch) / 2);
  const ph = verPesos(cw, dw), pv = verPesos(ch, dh);
  const tmp = new Float32Array(dw * ch * 3);
  for (let y = 0; y < ch; y++) {
    const fila = ((cy + y) * sw + cx) * 4;
    for (let x = 0; x < dw; x++) {
      let r = 0, g = 0, b = 0;
      const a = ph.ini[x], k = ph.n[x], o = ph.off[x];
      for (let j = 0; j < k; j++) {
        const wj = ph.w[o + j], i = fila + (a + j) * 4;
        r += src[i] * wj; g += src[i + 1] * wj; b += src[i + 2] * wj;
      }
      const t = (y * dw + x) * 3;
      tmp[t] = r; tmp[t + 1] = g; tmp[t + 2] = b;
    }
  }
  const out = new Uint8ClampedArray(dw * dh * 4);   // redondea y recorta a 0..255 solo
  for (let y = 0; y < dh; y++) {
    const a = pv.ini[y], k = pv.n[y], o = pv.off[y];
    for (let x = 0; x < dw; x++) {
      let r = 0, g = 0, b = 0;
      for (let j = 0; j < k; j++) {
        const wj = pv.w[o + j], t = ((a + j) * dw + x) * 3;
        r += tmp[t] * wj; g += tmp[t + 1] * wj; b += tmp[t + 2] * wj;
      }
      const q = (y * dw + x) * 4;
      out[q] = r; out[q + 1] = g; out[q + 2] = b; out[q + 3] = 255;
    }
  }
  return out;
}
async function verAchicar(url) {
  if (!VER_FOTO_HOSTS.test(url)) return null;
  const r = await axios.get(url, { responseType: "arraybuffer", timeout: 12000, maxContentLength: 25 * 1024 * 1024, maxRedirects: 2 });
  const buf = Buffer.from(r.data || []);
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;   // no es JPEG: se usa la original
  const jpeg = require("./jpeg");   // se carga recién acá: no demora el arranque de las demás funciones
  const img = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, tolerantDecoding: true, maxResolutionInMP: 40, maxMemoryUsageInMB: 300 });
  const rgba = verRecortar(img.data, img.width, img.height, VER_ANCHO, VER_ALTO);
  let calidad = 78;
  let salida = jpeg.encode({ data: rgba, width: VER_ANCHO, height: VER_ALTO }, calidad).data;
  while (salida.length > VER_PESO_MAX && calidad > 45) {
    calidad -= 12;
    salida = jpeg.encode({ data: rgba, width: VER_ANCHO, height: VER_ALTO }, calidad).data;
  }
  return Buffer.from(salida);
}
// Las últimas portadas achicadas quedan en memoria: WhatsApp, Facebook y
// compañía suelen pedir la misma foto varias veces seguidas. Si no se pudo
// achicar, se reintenta recién a los 10 minutos.
const _verFotos = new Map();
function verFotoAchicada(clave, url) {
  const ahora = Date.now(), c = _verFotos.get(clave);
  if (c && (c.ok || ahora - c.t < 10 * 60 * 1000)) return c.tarea;
  const e = { t: ahora, ok: false, tarea: null };
  e.tarea = verAchicar(url)
    .then((b) => { e.ok = !!b; return b; })
    .catch((err) => { logger.warn("[ver] no se pudo achicar la portada", clave, err && err.message); return null; });
  _verFotos.delete(clave);
  _verFotos.set(clave, e);
  while (_verFotos.size > 30) _verFotos.delete(_verFotos.keys().next().value);
  return e.tarea;
}
async function verFoto(res, id) {
  let portada = "";
  try {
    const snap = await db.collection("properties").doc(id).get();
    const p = snap.exists ? (snap.data() || {}) : null;
    if (verPublica(p)) portada = verPortada(p);
  } catch (e) {
    logger.warn("[ver] no se pudo leer la propiedad", id, e && e.message);
  }
  if (!portada) { res.set("Cache-Control", "public, max-age=3600"); return res.redirect(302, VER_LOGO); }
  const jpg = await verFotoAchicada(id + "|" + verHuella(portada), portada);
  // Si no se pudo achicar (no es JPEG, no bajó...), la original: mejor eso que nada.
  if (!jpg) { res.set("Cache-Control", "public, max-age=3600"); return res.redirect(302, portada); }
  res.set("Content-Type", "image/jpeg");
  res.set("Cache-Control", "public, max-age=604800");
  return res.status(200).send(jpg);
}

exports.ver = onRequest({ memory: "512MiB", timeoutSeconds: 30 }, async (req, res) => {
  // La ruta puede llegar como /<id> o como /ver/<id>, según por dónde entre.
  const partes = String(req.path || "/").split("/").filter(Boolean);
  if (partes[0] === "ver") partes.shift();
  const id = String(partes[0] || (req.query && req.query.id) || "");
  const valido = /^[A-Za-z0-9_-]{1,64}$/.test(id);
  const destino = valido ? `${VER_SITIO}/propiedad.html?id=${encodeURIComponent(id)}` : `${VER_SITIO}/`;
  const url = valido ? `${VER_BASE}/${encodeURIComponent(id)}` : VER_BASE;
  const ua = String((req.get && req.get("user-agent")) || (req.headers && req.headers["user-agent"]) || "");
  res.set("Vary", "User-Agent");
  try {
    if (valido && /^foto(\.jpe?g)?$/i.test(partes[1] || "")) return await verFoto(res, id);
    if (!verEsRobot(ua)) {
      res.set("Cache-Control", "no-store");
      return res.redirect(302, destino);
    }
    const snap = valido ? await db.collection("properties").doc(id).get() : null;
    const p = snap && snap.exists ? (snap.data() || {}) : null;
    let html;
    if (verPublica(p)) {
      const portada = verPortada(p);
      html = verPagina({
        titulo: verTitulo(p), descripcion: verDescripcion(p), url, destino, datos: true,
        imagen: portada ? `${VER_BASE}/${encodeURIComponent(id)}/foto.jpg?v=${verHuella(portada)}` : VER_LOGO,
        logo: !portada,
      });
    } else {
      html = verPaginaGenerica(url, destino);
    }
    logger.info("[ver] vista previa", { id, conDatos: verPublica(p), ua: ua.slice(0, 160) });
    res.set("Content-Type", "text/html; charset=utf-8");
    res.set("Cache-Control", "public, max-age=600");
    return res.status(200).send(html);
  } catch (e) {
    logger.error("[ver]", id, e);
    if (!verEsRobot(ua)) { res.set("Cache-Control", "no-store"); return res.redirect(302, destino); }
    res.set("Content-Type", "text/html; charset=utf-8");
    res.set("Cache-Control", "no-store");
    return res.status(200).send(verPaginaGenerica(url, destino));
  }
});

// =====================================================================
// FICHA PARA COLEGAS y fotos para el PDF
// ---------------------------------------------------------------------
// Firebase Hosting manda acá todo lo que entra por /c/ (ver firebase.json):
//
//   https://<proyecto>.web.app/c/<id>
//     · sin contacto: el colega pone su nombre y su WhatsApp y arma su link
//   …/c/<id>?n=Ana&t=099123456&i=Inmobiliaria
//     · la ficha que ve el cliente del colega, con el contacto del colega
//   …/c/<id>/portada.jpg   · la foto de la vista previa de WhatsApp
//   …/c/<id>/foto/<n>.jpg  · la foto n. Storage no deja que el navegador lea
//     sus fotos para ponerlas en un PDF; estas sí se pueden leer.
//   …/c/<id>/agente.jpg    · la foto pública del agente, para el mismo PDF
//
// Va en el dominio neutro (web.app) y no en el de MALAVE a propósito: el
// cliente del colega no tiene que ver la inmobiliaria. Solo lee.
// =====================================================================
const COLEGA = require("./ficha-colega");
const COLEGA_BASE = `https://${VER_PROYECTO}.web.app/c`;

// Los nombres de los agentes, para sacarlos de las descripciones. Cambian poco:
// se releen cada 10 minutos.
let _colegaAgentes = { t: 0, lista: [] };
async function colegaAgentes() {
  if (Date.now() - _colegaAgentes.t > 10 * 60 * 1000) {
    const s = await db.collection("perfiles").select("name").get();
    _colegaAgentes = { t: Date.now(), lista: s.docs.map((d) => String(d.get("name") || "")).filter(Boolean) };
  }
  return _colegaAgentes.lista;
}

async function colegaFoto(res, url) {
  const r = await axios.get(url, { responseType: "arraybuffer", timeout: 15000, maxContentLength: 20 * 1024 * 1024, maxRedirects: 2 });
  const tipo = String(r.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  if (!/^image\/(jpeg|png|webp|gif|avif)$/.test(tipo)) return res.status(415).send("");
  res.set("Content-Type", tipo);
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Cache-Control", "public, max-age=604800");
  return res.status(200).send(Buffer.from(r.data));
}

exports.fichaColega = onRequest({ memory: "512MiB", timeoutSeconds: 30 }, async (req, res) => {
  const partes = String(req.path || "/").split("/").filter(Boolean);
  if (partes[0] === "c") partes.shift();
  const id = String(partes[0] || "");
  const noEsta = (estado) => {
    res.set("Content-Type", "text/html; charset=utf-8");
    res.set("Cache-Control", "no-store");
    return res.status(estado).send(COLEGA.pagina({ datos: null, titulo: "Propiedad no disponible",
      descripcion: "Esta propiedad ya no está disponible.", imagen: "" }));
  };
  // Las fotos las lee también malaveinmobiliaria.com, para el PDF de la ficha.
  res.set("Access-Control-Allow-Origin", "*");
  try {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return noEsta(404);
    const snap = await db.collection("properties").doc(id).get();
    const p = snap.exists ? (snap.data() || {}) : null;

    if (partes[1] === "foto") {
      // Las mismas fotos que ya muestra la web pública, ni una más.
      const n = /^\d{1,3}\.jpg$/.test(partes[2] || "") ? parseInt(partes[2], 10) : -1;
      const url = vitrinaDe(p) ? (Array.isArray(p.images) ? p.images : [])[n] : "";
      if (!url || !VER_FOTO_HOSTS.test(url)) { res.set("Cache-Control", "no-store"); return res.status(404).send(""); }
      return await colegaFoto(res, url);
    }

    if (partes[1] === "agente.jpg") {
      // La foto pública del agente, para el PDF con la marca de MALAVE.
      const uid = vitrinaDe(p) && /^[A-Za-z0-9_-]{1,128}$/.test(p.ownerId || "") ? p.ownerId : "";
      const a = uid ? await db.collection("perfiles").doc(uid).get() : null;
      const url = a && a.exists ? String(a.get("profilePhoto") || "") : "";
      if (!VER_FOTO_HOSTS.test(url)) { res.set("Cache-Control", "no-store"); return res.status(404).send(""); }
      return await colegaFoto(res, url);
    }

    const agentes = p ? (await colegaAgentes()).concat(p.ownerName || []) : [];
    const v = COLEGA.neutra(p, agentes);
    if (!v) return partes[1] ? res.status(404).send("") : noEsta(404);
    const portada = verPortada(p);
    if (partes[1] === "portada.jpg") {
      const jpg = portada ? await verFotoAchicada(id + "|" + verHuella(portada), portada) : null;
      if (!jpg) return portada && VER_FOTO_HOSTS.test(portada) ? await colegaFoto(res, portada) : res.status(404).send("");
      res.set("Content-Type", "image/jpeg");
      res.set("Cache-Control", "public, max-age=604800");
      return res.status(200).send(jpg);
    }
    if (partes[1]) return noEsta(404);

    v.id = id;
    v.images = (Array.isArray(p.images) ? p.images : []).map((u, i) => (VER_FOTO_HOSTS.test(u) ? `/c/${id}/foto/${i}.jpg?v=${verHuella(u)}` : "")).filter(Boolean);
    res.set("Content-Type", "text/html; charset=utf-8");
    res.set("Cache-Control", "public, max-age=120");
    return res.status(200).send(COLEGA.pagina({
      datos: v, titulo: verTitulo(v), descripcion: verDescripcion(v),
      imagen: portada ? `${COLEGA_BASE}/${id}/portada.jpg?v=${verHuella(portada)}` : "",
    }));
  } catch (e) {
    logger.error("[fichaColega]", id, e && e.message);
    if (partes[1]) { res.set("Cache-Control", "no-store"); return res.status(502).send(""); }
    return noEsta(500);
  }
});

// =====================================================================
// PORTALES — estado real de cada aviso, para el modal y la tarjeta
// =====================================================================
/* Estado del aviso en InfoCasas, en palabras. La API lo da como número o como
   nombre según el endpoint; las dos formas llegan acá a la misma clave. */
const IC_ESTADO_CLAVE = {
  "0": "incompleta", "1": "desactivada", "2": "sin_cupo", "4": "activa", "5": "caducada",
  "7": "eliminada", "9": "con_error", "10": "publicandose", "11": "rechazada",
  ACTIVE: "activa", DISABLED: "desactivada", NO_QUOTA: "sin_cupo", EXPIRED: "caducada", DELETED: "eliminada",
  SYSTEM_ERROR: "con_error", PROCESS_PUBLICATION: "publicandose", PUBLISHING: "publicandose", REJECTED: "rechazada",
};
function icClaveEstado(valor) {
  const cod = valor == null ? "" : String(valor).toUpperCase();
  return IC_ESTADO_CLAVE[cod] || (cod ? cod.toLowerCase() : null);
}
// Disponible o reservada: la propiedad está en el mercado y sus avisos tienen que verse.
function icEnMercado(p) {
  return ["available", "reserved"].includes(String((p && p.status) || "available")) && !(p && p.cierreConfirmado === true);
}

/* Nivel de destacado del aviso en InfoCasas. Primero, lo que InfoCasas
   confirmó (10/12/2026): los productos activos del aviso, en
   "assigned_products" (ver ic-destacados.js). Si el aviso no los trae, se
   prueban los nombres de campo habituales y solo se aceptan valores simples
   (texto, número o sí/no). Si no viene nada, el modal muestra "Sin dato": no
   se inventa. */
const IC_DESTAQUE_CLAVES = ["highlight_level", "highlightLevel", "highlight", "highlighted", "is_highlighted", "featured", "is_featured",
  "destacado", "destacada", "nivel_destaque", "publication_plan", "publicationPlan"];
const IC_DESTAQUE_TEXTO = { superhighlighted: "Súper destacado", super_highlighted: "Súper destacado", superdestacado: "Súper destacado",
  highlighted: "Destacado", destacado: "Destacado", featured: "Destacado", premium: "Premium", gold: "Oro", silver: "Plata",
  basic: "Común", simple: "Común", standard: "Común", normal: "Común", free: "Común", none: "Común" };
function icNivelDestaque(o) {
  if (!o || typeof o !== "object") return null;
  const porProductos = ICD.nivelPorProductos(ICD.productosDe(o));
  if (porProductos) return porProductos;
  for (const k of IC_DESTAQUE_CLAVES) {
    let v = o[k];
    if (v && typeof v === "object" && !Array.isArray(v)) v = v.name != null ? v.name : (v.label != null ? v.label : (v.type != null ? v.type : v.level));
    if (v === undefined || v === null || v === "" || typeof v === "object") continue;
    if (typeof v === "boolean" || v === 0 || v === 1 || v === "0" || v === "1") {
      const si = v === true || v === 1 || v === "1";
      return { texto: si ? "Destacado" : "Común", destacada: si, campo: k };
    }
    const crudoTxt = String(v).trim().slice(0, 40);
    const clave = crudoTxt.toLowerCase().replace(/[\s-]+/g, "_");
    const texto = IC_DESTAQUE_TEXTO[clave] || crudoTxt.charAt(0).toUpperCase() + crudoTxt.slice(1).replace(/_/g, " ");
    return { texto, destacada: IC_DESTAQUE_TEXTO[clave] !== "Común", campo: k };
  }
  return null;
}

/* Lo que InfoCasas tiene publicado HOY de esta propiedad: el estado del aviso
   y lo que quedó distinto de la ficha (precio, fotos, título…). Es lo mismo que
   mira la página "Avisos en InfoCasas", para una sola propiedad. */
async function icEstadoEnPortal(p, propertyId) {
  if (!p || !p.icListingId) return null;
  const r = await icFetchConReintento(`/listing/${encodeURIComponent(p.icListingId)}`, { conCookie: true });
  if (r.status === 404) return { estado: "no_esta", http: 404 };
  if (!r.ok) return { estado: null, http: r.status };
  const crudo = icDesenvolver(r.data);
  const ic = icResumenAviso(crudo);
  const out = {
    estado: icClaveEstado(ic.estado),
    destaque: icNivelDestaque(crudo),
    precio: ic.precio, moneda: ic.moneda, fotos: ic.fotos, titulo: ic.titulo,
    dormitorios: ic.dormitorios, banos: ic.banos, area: ic.area,
    diferencias: [],
  };
  try {
    const uSnap = p.ownerId ? await db.doc(`users/${p.ownerId}`).get() : null;
    const armado = await icApiPayload(p, propertyId, uSnap && uSnap.exists ? uSnap.data() : {});
    if (armado.ok) {
      const crm = icResumenAviso(armado.payload);
      // Las fotos distintas: una dirección repetida es una sola foto para el portal.
      if (crm.fotos != null) crm.fotos = icFotosEsperadas(p);
      out.fotosCrm = crm.fotos;
      out.diferencias = icDiferencias(crm, ic).map((d) => ({ campo: d.campo, crm: d.crm, infocasas: d.infocasas }));
    }
  } catch (e) { logger.warn(`icEstadoEnPortal ${propertyId}: sin comparación`, e.message); }
  return out;
}

/* Lo que la tarjeta de la propiedad necesita saber de los portales, sin datos de
   nadie: si cada aviso se ve. Solo devuelve lo que cambió (cada escritura en la
   propiedad despierta a los sincronizadores, aunque no hagan nada). */
function resumenPortales(p, out) {
  const r = {};
  const icE = out && out.infocasas && out.infocasas.portal && out.infocasas.portal.estado;
  if (icE && icE !== p.icEstadoPortal) r.icEstadoPortal = icE;
  const c = out && out.casasymas;
  if (c && typeof c.activaEnPortal === "boolean" && c.activaEnPortal !== p.cymEnPortal) r.cymEnPortal = c.activaEnPortal;
  if (c && c.activaEnPortal === true && !!c.destacada !== !!p.cymDestacada) r.cymDestacada = !!c.destacada;
  // El destacado de InfoCasas, solo si vino de sus productos (el dato confirmado).
  const dq = out && out.infocasas && out.infocasas.portal && out.infocasas.portal.destaque;
  if (dq && dq.fuente === "productos" && dq.nivel !== p.icDestacado) {
    r.icDestacado = dq.nivel;
    r.icDestacadoAt = new Date().toISOString();
  }
  return r;
}

/* Pausar o reactivar el aviso de Mercado Libre a mano (Dirección). A diferencia
   de finalizar, se deshace: el aviso sigue siendo el mismo, con sus visitas y su
   historia. El espejo de estado (sincronizarEdicionML) solo actúa cuando cambia
   el estado de la propiedad: la pausa se mantiene hasta que se reactive o la
   propiedad cambie de estado. */
exports.pausarML = onCall(async (request) => {
  await exigirDireccion(request, "Solo la Dirección pausa o reactiva avisos.");
  const propertyId = String((request.data && request.data.propertyId) || "");
  const pausar = !!(request.data && request.data.pausar);
  if (!propertyId) throw new HttpsError("invalid-argument", "Falta la propiedad.");
  const ref = db.doc(`properties/${propertyId}`);
  const s = await ref.get();
  if (!s.exists) throw new HttpsError("not-found", "La propiedad no existe.");
  const p = s.data() || {};
  if (!p.mlItemId) return { ok: false, mensaje: "La propiedad no está publicada en Mercado Libre." };
  if (!pausar && String(p.status || "available") !== "available") {
    return { ok: false, mensaje: "Solo se reactiva una propiedad Disponible. Si está reservada o cerrada, el aviso queda pausado." };
  }
  let headers;
  try {
    headers = { Authorization: `Bearer ${await getValidToken()}`, "content-type": "application/json" };
    await axios.put(`${API}/items/${p.mlItemId}`, { status: pausar ? "paused" : "active" }, { headers });
  } catch (e) {
    const detalle = (e.response && e.response.data) || e.message;
    await registrarLog(propertyId, pausar ? "pausar en ML (a mano)" : "reactivar en ML (a mano)", false, JSON.stringify(detalle).slice(0, 300));
    return { ok: false, mensaje: pausar ? "Mercado Libre no dejó pausar el aviso." : "Mercado Libre no dejó reactivar el aviso.", detalle };
  }
  await ref.update({ mlStatus: pausar ? "paused" : "active" });
  await registrarLog(propertyId, pausar ? "pausado en ML (a mano)" : "reactivado en ML (a mano)", true, p.mlItemId);
  return { ok: true, mensaje: pausar ? "Pausada en Mercado Libre." : "Reactivada en Mercado Libre." };
});

/* Repaso diario del estado real de los avisos en InfoCasas y Casas y Más. La
   tarjeta de cada propiedad lo muestra sin consultar a los portales; sin esto,
   un aviso desactivado desde el panel de InfoCasas seguía figurando "Activa".
   También borra la copia vieja de los portales que quedaba guardada dentro de
   la propiedad (ver estadoPortales). Solo escribe lo que cambió. */
/* Lo que la sincronización no pudo hacer con la pausa de las reservadas: avisos
   de reservadas que todavía se ven (reservadas antes de esta regla, o el portal
   no respondió) y pausados de propiedades que ya volvieron a Disponible.
   InfoCasas se decide con lo que el portal muestra HOY (estado). */
function icPausaPendiente(p, estado) {
  const st = String(p.status || "available");
  if (PORTAL_ESTADOS_PAUSA.includes(st)) return estado === "activa" && !p.icActivaAMano ? true : null;
  if (st === "available" && estado === "desactivada" && icPausada(p)) return false;
  return null;
}
function cymPausaPendiente(p) {
  if (!p.cymId || p.cymEstado === "eliminado" || p.cymEstado === "error") return false;
  const st = String(p.status || "available");
  if (PORTAL_ESTADOS_PAUSA.includes(st)) return !p.cymPausadaPorReserva;
  return st === "available" && !!p.cymPausadaPorReserva;
}

async function repasarEstadoPortales() {
  const FV = admin.firestore.FieldValue;
  const snap = await db.collection("properties").get();
  let ic = 0, cym = 0, limpias = 0, fallos = 0, pausas = 0, fotos = 0, borrados = 0;
  let listaIC;   // avisos de InfoCasas: se leen solo si aparece uno que ya no existe
  // Casas y Más: una sola consulta trae toda la cartera.
  let cartera = null;
  try {
    const r = await cymFetch("/propiedades", null, "GET");
    if (r.ok) {
      const lista = Array.isArray(r.data && r.data.propiedades) ? r.data.propiedades : [];
      cartera = new Map(lista.map((x) => [String(x.id_propiedad), x]));
    }
  } catch (e) { logger.warn("refrescarEstadoPortales: Casas y Más", e.message); }
  for (const d of snap.docs) {
    const p = d.data() || {};
    const cambios = {};
    if (p.portalesCache !== undefined) { cambios.portalesCache = FV.delete(); limpias++; }
    if (p.icListingId && p.icEstado !== "eliminado") {
      try {
        const r = await icFetchConReintento(`/listing/${encodeURIComponent(p.icListingId)}`, { conCookie: true });
        const resumen = r.ok ? icResumenAviso(icDesenvolver(r.data)) : null;
        const estado = r.status === 404 ? "no_esta" : (resumen ? icClaveEstado(resumen.estado) : null);
        const pausar = icPausaPendiente(p, estado);
        if (pausar !== null) {
          // icPausaPorReserva deja anotado el estado nuevo (o el error).
          if (await icPausaPorReserva(d.ref, d.id, p, pausar, String(p.status || "available"))) pausas++; else fallos++;
        } else if (estado && estado !== p.icEstadoPortal) { cambios.icEstadoPortal = estado; ic++; }
        /* Fotos: si InfoCasas tiene menos que la ficha y no hay una revisión en
           marcha, se agenda una ya; la hace el repaso de cada 10 minutos, que las
           reenvía con direcciones nuevas y reactiva el aviso si hace falta. */
        if (resumen && resumen.fotos != null && resumen.fotos < icFotosEsperadas(p) && !p.icFotosRevisarAt &&
            icEnMercado(p) && estado !== "publicandose" && estado !== "no_esta" && estado !== "eliminada") {
          cambios.icFotosRevisarAt = new Date().toISOString();
          cambios.icFotosIntentos = FV.delete();
          fotos++;
        }
        /* El aviso ya no existe en InfoCasas (404 o eliminado) y la propiedad
           sigue en venta: se vincula otro aviso de la propiedad si lo hay; si no,
           queda dada de baja con el motivo a la vista y se avisa a la Dirección.
           Antes solo cambiaba la etiqueta y el CRM seguía mandando cambios a un
           aviso muerto. */
        if ((estado === "no_esta" || estado === "eliminada") && icEnMercado(p)) {
          if (Object.keys(cambios).length) { await d.ref.update(cambios); for (const k of Object.keys(cambios)) delete cambios[k]; }
          // La lista de avisos de InfoCasas se lee una sola vez por corrida, y solo si hace falta.
          if (listaIC === undefined) { try { listaIC = (await icLeerTodosLosAvisos()).avisos; } catch (e) { listaIC = null; } }
          await icAvisoBorradoEnPortal(d.ref, d.id, p,
            estado === "no_esta" ? "el aviso ya no existe en InfoCasas" : "InfoCasas lo marca como eliminado",
            { lista: listaIC });
          borrados++;
        }
      } catch (e) { fallos++; }
      await new Promise((x) => setTimeout(x, 150));   // la API de InfoCasas limita las peticiones
    }
    if (cymPausaPendiente(p)) {
      try {
        const uSnap = p.ownerId ? await db.doc(`users/${p.ownerId}`).get() : null;
        if (await cymMandarFicha(d.ref, d.id, p, uSnap && uSnap.exists ? uSnap.data() : {})) pausas++; else fallos++;
      } catch (e) { fallos++; }
    } else if (cartera && p.cymId && p.cymEstado !== "eliminado" && p.cymEstado !== "error") {
      const item = cartera.get(String(p.cymId));
      if (!!item !== p.cymEnPortal) { cambios.cymEnPortal = !!item; cym++; }
      if (item && (String(item.destacada) === "1") !== !!p.cymDestacada) cambios.cymDestacada = String(item.destacada) === "1";
    }
    if (Object.keys(cambios).length) {
      try { await d.ref.update(cambios); } catch (e) { fallos++; }
    }
  }
  logger.info(`refrescarEstadoPortales: InfoCasas ${ic} cambios, Casas y Más ${cym}, pausas por reserva corregidas ${pausas}, ` +
    `fotos a revisar ${fotos}, avisos borrados en InfoCasas ${borrados}, copias viejas borradas ${limpias}, fallos ${fallos}.`);
  return { ic, cym, limpias, fallos, pausas, fotos, borrados };
}
exports.refrescarEstadoPortales = onSchedule(
  { schedule: "50 5 * * *", timeZone: "America/Montevideo", timeoutSeconds: 540 },
  async () => {
    await repasarEstadoPortales();
    // Destacados de InfoCasas (Black, Gold) y Boosts: una lectura de la lista con productos.
    try {
      const r = await icRepasarDestacados();
      logger.info(r.ok
        ? `refrescarEstadoPortales: InfoCasas tiene ${r.destacadas.length} destacadas; ${r.cambios} cambios; boosts ${r.aplicados} activos y ${r.terminados} terminados.`
        : "refrescarEstadoPortales: InfoCasas no informó los productos de los avisos.");
    } catch (e) { logger.error("refrescarEstadoPortales (destacados IC):", e); }
  },
);

/* Destacados de InfoCasas de todas las propiedades (ver ic-destacados.js). */
function icRepasarDestacados() {
  return ICD.repasarDestacados({ db, leerAvisos: icLeerTodosLosAvisos, crearNotificacion, logger });
}

/* Botón "Comprobar en InfoCasas" del panel de pedidos de Boosts (Dirección):
   lo mismo que hace el repaso de la madrugada, en el momento. Devuelve las
   propiedades destacadas y cuántos boosts quedaron activos o terminados. */
exports.destacadosInfocasas = onCall({ timeoutSeconds: 120 }, async (request) => {
  await exigirDireccion(request, "Solo la Dirección comprueba los destacados de InfoCasas.");
  try {
    return await icRepasarDestacados();
  } catch (e) {
    logger.warn("destacadosInfocasas:", e.message);
    return { ok: false, mensaje: "InfoCasas no respondió. Probá de nuevo en unos minutos." };
  }
});

// =====================================================================
// ============ VITRINA PÚBLICA ========================================
// =====================================================================
// La web pública (portada, ficha y perfil de agente) lee "vitrina/{id}": una
// copia de cada propiedad con SOLO lo que se muestra al público. En
// "properties" viven además los cierres, los contratos (con el nombre del
// inquilino), el cliente propietario y los datos internos de los portales, y
// las reglas de Firestore no pueden esconder campos sueltos: si el visitante
// puede leer la propiedad, la lee entera. Por eso la web pública lee la copia
// y "properties" queda solo para los agentes.
//
// La lista es CERRADA a propósito: un campo nuevo de la propiedad NO llega a
// la web hasta sumarlo acá (y correr rehacerVitrina). Así nada interno se
// publica por olvido.
const VITRINA_CAMPOS = [
  "title", "description", "price", "previousPrice", "currency", "type", "propertyType",
  "realEstateType", "status", "ciudad", "departamento", "location", "direccion",
  "bedrooms", "bathrooms", "totalArea", "builtArea", "garage",
  "commonExpenses", "commonExpensesCurrency", "images", "videoUrl",
  "featured", "featuredHasta", "views", "codigo", "PROPERTY_CODE",
  "ownerId", "ownerName", "ownerPhoto", "ownerWhatsapp", "createdAt", "updatedAt",
];
// Estados que no aparecen en ningún lugar del sitio público (tampoco en el
// perfil del agente cuando lo mira un visitante).
const VITRINA_FUERA = ["archived", "cerrado_externo"];

/** Redondea una coordenada a 3 decimales (unos 100 m). Lo que no es número queda igual. */
function vitrinaRedondear(x) {
  if (x === null || x === undefined || x === "") return x;
  const n = Number(x);
  return isFinite(n) ? Math.round(n * 1000) / 1000 : x;
}

/** La copia pública de una propiedad, o null si no va a la vitrina. */
function vitrinaDe(p) {
  if (!p || typeof p !== "object" || VITRINA_FUERA.includes(p.status)) return null;
  const v = {};
  VITRINA_CAMPOS.forEach((k) => { if (p[k] !== undefined) v[k] = p[k]; });
  // "Punto exacto" lo elige el agente en la ficha. Si no lo eligió, la web
  // muestra solo la calle y un círculo de unos 260 m. Entonces la copia no
  // lleva el número de puerta ni el de apartamento o torre, y la ubicación va
  // redondeada para que el centro del círculo no delate la casa.
  const exacto = !!p.ficha && p.ficha.IC_UBICACION === "Punto exacto";
  if (p.ficha && typeof p.ficha === "object") {
    const f = { ...p.ficha };
    if (!exacto) { delete f.APARTMENT_NUMBER; delete f.TOWER_NUMBER; }
    v.ficha = f;
  }
  if (p.features && typeof p.features === "object") {
    const ft = { ...p.features };
    if (!exacto) delete ft.numeroPuerta;
    v.features = ft;
  }
  if (p.ubicacion && typeof p.ubicacion === "object") {
    const u = { ...p.ubicacion };
    if (!exacto) {
      delete u.numero;
      delete u.direccionVisible;
      if ("lat" in u) u.lat = vitrinaRedondear(u.lat);
      if ("lng" in u) u.lng = vitrinaRedondear(u.lng);
      // "direccion" se guarda con el número de puerta: sin punto exacto, solo la calle.
      const calle = String(u.calle || "").trim();
      if (calle) v.direccion = calle;
    }
    v.ubicacion = u;
  }
  return v;
}

/** Huella para comparar dos copias sin depender del orden de las claves. */
function vitrinaFirma(o) {
  return JSON.stringify(o, (k, val) => {
    if (val && typeof val === "object" && !Array.isArray(val)) {
      if (typeof val.toMillis === "function") return { _ms: val.toMillis() };
      return Object.keys(val).sort().reduce((acc, kk) => { acc[kk] = val[kk]; return acc; }, {});
    }
    return val;
  });
}

/** Deja "vitrina/{id}" igual a lo que dice HOY la propiedad, o la borra. */
async function vitrinaActualizar(id) {
  const snap = await db.doc(`properties/${id}`).get();
  const v = snap.exists ? vitrinaDe(snap.data()) : null;
  const ref = db.doc(`vitrina/${id}`);
  if (v) await ref.set(v);
  else await ref.delete();
}

// Corre cada vez que se crea, cambia o borra una propiedad. Si lo que cambió
// no se ve en la web (una consulta, el estado de un portal, un cierre), no
// escribe nada. Si se ve, vuelve a leer la propiedad antes de copiar: así, si
// dos cambios llegan desordenados, la copia queda igual a la versión más nueva.
const sincronizarVitrina = async (event) => {   // corre dentro de alCambiarPropiedad
  const antes = event.data.before.exists ? event.data.before.data() : null;
  const despues = event.data.after.exists ? event.data.after.data() : null;
  const vA = vitrinaDe(antes), vD = vitrinaDe(despues);
  if (!vA && !vD) return;
  if (vA && vD && vitrinaFirma(vA) === vitrinaFirma(vD)) return;
  // Una visita a la ficha solo suma 1 a "views". Copiarla en el momento costaba
  // una lectura y una escritura acá, y además una lectura por cada persona que
  // tenía la web abierta (la grilla entera se volvía a pintar). El contador de la
  // web se pone al día en el repaso de la madrugada (repasoVitrina); el agente
  // sigue viendo el número al instante en el CRM, que lee "properties".
  if (vA && vD && vitrinaFirma({ ...vA, views: 0 }) === vitrinaFirma({ ...vD, views: 0 })) return;
  try {
    await vitrinaActualizar(event.params.id);
  } catch (e) {
    // Si esto falla, el repaso de la madrugada (repasoVitrina) lo corrige.
    logger.error(`sincronizarVitrina ${event.params.id}: ${(e && e.message) || e}`);
  }
};

/**
 * Pone la vitrina entera igual a "properties": escribe solo lo que difiere y
 * borra lo que ya no corresponde. Normalmente no escribe nada.
 */
async function repasarVitrina() {
  const [props, vits] = await Promise.all([
    db.collection("properties").get(),
    db.collection("vitrina").get(),
  ]);
  const actuales = new Map(vits.docs.map((d) => [d.id, d.data()]));
  let lote = db.batch(), enLote = 0, escritas = 0, borradas = 0, iguales = 0;
  const sumar = async (fn) => {
    fn(lote); enLote++;
    if (enLote >= 400) { await lote.commit(); lote = db.batch(); enLote = 0; }
  };
  for (const d of props.docs) {
    const v = vitrinaDe(d.data());
    const hoy = actuales.get(d.id);
    actuales.delete(d.id);
    const ref = db.doc(`vitrina/${d.id}`);
    if (!v) {
      if (hoy) { await sumar((b) => b.delete(ref)); borradas++; }
    } else if (hoy && vitrinaFirma(hoy) === vitrinaFirma(v)) {
      iguales++;
    } else {
      await sumar((b) => b.set(ref, v)); escritas++;
    }
  }
  // Copias de propiedades que ya no existen.
  for (const id of actuales.keys()) {
    await sumar((b) => b.delete(db.doc(`vitrina/${id}`))); borradas++;
  }
  if (enLote) await lote.commit();
  logger.info(`repasarVitrina: ${escritas} escritas, ${borradas} borradas, ${iguales} iguales (de ${props.size} propiedades)`);
  return { propiedades: props.size, escritas, borradas, iguales };
}

// Rehace la vitrina entera. Se usa una vez al estrenarla y cada vez que se
// sume un campo a VITRINA_CAMPOS. Solo la Dirección.
exports.rehacerVitrina = onCall({ timeoutSeconds: 300, memory: "512MiB" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  return await repasarVitrina();
});

// Repaso diario: si algún cambio no llegó a la vitrina (una falla puntual del
// disparador), se corrige solo de madrugada.
exports.repasoVitrina = onSchedule(
  { schedule: "20 5 * * *", timeZone: "America/Montevideo", timeoutSeconds: 300, memory: "512MiB" },
  async () => { await repasarVitrina(); },
);

// =====================================================================
// ============ PERFILES PÚBLICOS ======================================
// =====================================================================
// El mismo criterio que la VITRINA, para los agentes. La web pública (las
// tarjetas, el perfil del agente y la ficha) lee "perfiles/{uid}": una copia
// de cada agente aprobado con SOLO lo que se muestra al público. En "users"
// viven además las cuentas bancarias (con la cédula), las tasaciones (con el
// nombre del cliente y la dirección), los cálculos guardados y otros datos
// internos, y una regla no puede esconder campos sueltos.
//
// Lista CERRADA a propósito: un campo nuevo del perfil NO llega a la web hasta
// sumarlo acá (y correr rehacerPerfiles).
const PERFIL_CAMPOS = [
  "name", "profilePhoto", "rank", "role", "status", "email", "whatsapp", "location",
  "bio", "about", "salesCount",
  "instagram", "facebook", "linkedin", "tiktok", "twitter", "website", "youtube",
];

/** La copia pública de un agente, o null si no se muestra (no está aprobado). */
function perfilPublicoDe(u) {
  if (!u || typeof u !== "object" || u.status !== "approved") return null;
  const v = {};
  PERFIL_CAMPOS.forEach((k) => { if (u[k] !== undefined) v[k] = u[k]; });
  return v;
}

/** Deja "perfiles/{uid}" igual a lo que dice HOY el usuario, o la borra. */
async function perfilActualizar(uid) {
  const snap = await db.doc(`users/${uid}`).get();
  const v = snap.exists ? perfilPublicoDe(snap.data()) : null;
  const ref = db.doc(`perfiles/${uid}`);
  if (v) await ref.set(v);
  else await ref.delete();
}

/* CONTACTO DE LOS AVISOS. Mercado Libre, InfoCasas y Casas y Más reciben el
   WhatsApp del agente cuando se publica o se edita la PROPIEDAD. Si después el
   agente carga o corrige su WhatsApp en el perfil (pasa mucho con los recién
   llegados, como los agentes asociados: el registro no lo pide), los avisos ya
   publicados quedaban con el número viejo, vacío o el de la agencia, y las
   consultas por WhatsApp no le llegaban. Esto se lo vuelve a mandar a todos
   sus avisos vivos. Lo usa sincronizarPerfil (automático) y el botón de admin. */
const CONTACTO_CAMPOS = ["whatsapp", "phone", "name", "email", "icAgentId"];
async function refrescarContactoEnAvisos(uid, origen) {
  const res = { ml: 0, infocasas: 0, casasymas: 0, errores: [] };
  const uSnap = await db.doc(`users/${uid}`).get();
  const agente = uSnap.exists ? uSnap.data() : {};
  const q = await db.collection("properties").where("ownerId", "==", uid).get();
  let headers = null;
  for (const d of q.docs) {
    const p = d.data() || {};
    if (PORTAL_ESTADOS_FUERA.includes(String(p.status || "available"))) continue;
    const titulo = String(p.title || d.id).slice(0, 50);
    if (p.mlItemId) {
      try {
        if (!headers) headers = { Authorization: `Bearer ${await getValidToken()}` };
        await axios.put(`${API}/items/${p.mlItemId}`, { seller_contact: await buildSellerContact(p) }, { headers });
        res.ml++;
        await registrarLog(d.id, `Mercado Libre: contacto (${origen})`, true, "");
      } catch (e) {
        const det = (e.response && e.response.data && (e.response.data.message || e.response.data.error)) || e.message;
        res.errores.push(`Mercado Libre · ${titulo}: ${String(det).slice(0, 120)}`);
      }
    }
    if (p.icListingId && p.icEstado !== "eliminado") {
      try {
        const r = await icMandarCambios(d.ref, d.id, p, agente, `contacto (${origen})`, { revisarFotos: false });
        if (r && r.ok === false) res.errores.push(`InfoCasas · ${titulo}: ${r.mensaje || "no se pudo"}`);
        else res.infocasas++;
      } catch (e) { res.errores.push(`InfoCasas · ${titulo}: ${String(e.message || e).slice(0, 120)}`); }
    }
    if (p.cymId && p.cymEstado !== "eliminado") {
      try {
        if (await cymMandarFicha(d.ref, d.id, p, agente)) res.casasymas++;
        else res.errores.push(`Casas y Más · ${titulo}: no se pudo`);
      } catch (e) { res.errores.push(`Casas y Más · ${titulo}: ${String(e.message || e).slice(0, 120)}`); }
    }
  }
  return res;
}

// Botón "Mandar su WhatsApp a los portales" (admin > Equipo). La Dirección o el
// mismo agente.
exports.refrescarContactoAvisos = onCall({ timeoutSeconds: 540 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  const uid = String((request.data && request.data.uid) || request.auth.uid);
  if (uid !== request.auth.uid && !(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  return await refrescarContactoEnAvisos(uid, "a pedido");
});

// Corre cada vez que se crea, cambia o borra un usuario. Si lo que cambió no
// se ve en la web (una cuenta bancaria, una tasación, el token de los avisos),
// no escribe nada. Si se ve, vuelve a leer el usuario antes de copiar.
exports.sincronizarPerfil = onDocumentWritten("users/{uid}", async (event) => {
  // El WhatsApp, el nombre o el correo del agente cambiaron: los avisos de los
  // portales siguen con los datos viejos hasta que se les mandan de nuevo.
  const uA = event.data.before.exists ? event.data.before.data() : null;
  const uD = event.data.after.exists ? event.data.after.data() : null;
  if (uA && uD && uD.status === "approved" && CONTACTO_CAMPOS.some((k) => String(uA[k] || "") !== String(uD[k] || ""))) {
    try {
      const r = await refrescarContactoEnAvisos(event.params.uid, "cambió el contacto del agente");
      logger.info(`sincronizarPerfil ${event.params.uid}: contacto en avisos`, r);
    } catch (e) {
      logger.error(`sincronizarPerfil ${event.params.uid}: contacto en avisos: ${(e && e.message) || e}`);
    }
  }
  const pA = perfilPublicoDe(uA);
  const pD = perfilPublicoDe(uD);
  if (!pA && !pD) return;
  if (pA && pD && vitrinaFirma(pA) === vitrinaFirma(pD)) return;
  try {
    await perfilActualizar(event.params.uid);
  } catch (e) {
    // Si esto falla, el repaso de la madrugada (repasoPerfiles) lo corrige.
    logger.error(`sincronizarPerfil ${event.params.uid}: ${(e && e.message) || e}`);
  }
});

/**
 * Pone "perfiles" igual a "users": escribe solo lo que difiere y borra lo que
 * ya no corresponde. Normalmente no escribe nada.
 */
async function repasarPerfiles() {
  const [users, perfs] = await Promise.all([
    db.collection("users").get(),
    db.collection("perfiles").get(),
  ]);
  const actuales = new Map(perfs.docs.map((d) => [d.id, d.data()]));
  let lote = db.batch(), enLote = 0, escritos = 0, borrados = 0, iguales = 0;
  const sumar = async (fn) => {
    fn(lote); enLote++;
    if (enLote >= 400) { await lote.commit(); lote = db.batch(); enLote = 0; }
  };
  for (const d of users.docs) {
    const v = perfilPublicoDe(d.data());
    const hoy = actuales.get(d.id);
    actuales.delete(d.id);
    const ref = db.doc(`perfiles/${d.id}`);
    if (!v) {
      if (hoy) { await sumar((b) => b.delete(ref)); borrados++; }
    } else if (hoy && vitrinaFirma(hoy) === vitrinaFirma(v)) {
      iguales++;
    } else {
      await sumar((b) => b.set(ref, v)); escritos++;
    }
  }
  // Copias de usuarios que ya no existen.
  for (const id of actuales.keys()) {
    await sumar((b) => b.delete(db.doc(`perfiles/${id}`))); borrados++;
  }
  if (enLote) await lote.commit();
  logger.info(`repasarPerfiles: ${escritos} escritos, ${borrados} borrados, ${iguales} iguales (de ${users.size} usuarios)`);
  return { usuarios: users.size, escritos, borrados, iguales };
}

// Rehace todos los perfiles públicos. Se usa una vez al estrenarlos y cada vez
// que se sume un campo a PERFIL_CAMPOS. Solo la Dirección.
exports.rehacerPerfiles = onCall({ timeoutSeconds: 120 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  return await repasarPerfiles();
});

// Repaso diario: si algún cambio no llegó a los perfiles públicos, se corrige
// solo de madrugada.
exports.repasoPerfiles = onSchedule(
  { schedule: "25 5 * * *", timeZone: "America/Montevideo", timeoutSeconds: 120 },
  async () => { await repasarPerfiles(); },
);

// =====================================================================
// ============ CUENTAS BANCARIAS PRIVADAS =============================
// =====================================================================
// Las cuentas para cobrar de cada agente (banco, número, titular y cédula)
// estaban dentro de su perfil ("users/{uid}"), que lee todo el equipo. Ahora
// viven en "users/{uid}/privado/banco", que ven solo el dueño y la Dirección.
// Esta función muda las que ya estaban cargadas y borra lo viejo del perfil.
// Se corre una vez; si se vuelve a correr, no repite nada.
const BANCO_CAMPOS_VIEJOS = ["cuentasBancarias", "bancoNombre", "cuentaTitular", "cuentaCI",
  "cuentaNumero", "cuentaMoneda", "cuentaTipo"];

/**
 * Las cuentas que tenía el perfil, con el mismo criterio que usaba Mis finanzas:
 * la lista (aunque esté vacía, porque el agente pudo borrarlas todas) o, si
 * nunca hubo lista, la única cuenta de «Editar perfil».
 */
function cuentasDelPerfil(u) {
  if (Array.isArray(u.cuentasBancarias)) return u.cuentasBancarias;
  if (u.bancoNombre || u.cuentaNumero) {
    return [{ id: `cta_${Date.now()}`, banco: u.bancoNombre || "", moneda: u.cuentaMoneda || "",
      titular: u.cuentaTitular || "", ci: u.cuentaCI || "", numero: u.cuentaNumero || "", tipo: u.cuentaTipo || "" }];
  }
  return [];
}

exports.moverCuentasBancarias = onCall({ timeoutSeconds: 120 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  const users = await db.collection("users").get();
  let movidas = 0, yaEstaban = 0, limpiados = 0;
  for (const d of users.docs) {
    const u = d.data();
    const viejos = BANCO_CAMPOS_VIEJOS.filter((k) => u[k] !== undefined);
    if (!viejos.length) continue;
    const ref = db.doc(`users/${d.id}/privado/banco`);
    const priv = await ref.get();
    // Si ya hay cuentas en el lugar nuevo, mandan esas: las cargó el agente
    // desde Mis finanzas, que arranca de lo que tenía el perfil.
    if (priv.exists) {
      yaEstaban++;
    } else {
      const cuentas = cuentasDelPerfil(u);
      if (cuentas.length) {
        await ref.set({ cuentas, updatedAt: new Date().toISOString() });
        movidas++;
      }
    }
    const borrar = {};
    viejos.forEach((k) => { borrar[k] = admin.firestore.FieldValue.delete(); });
    await d.ref.update(borrar);
    limpiados++;
  }
  logger.info(`moverCuentasBancarias: ${movidas} movidas, ${yaEstaban} ya estaban, ${limpiados} perfiles limpiados`);
  return { usuarios: users.size, movidas, yaEstaban, limpiados };
});

/* =====================================================================
   CASAS Y MÁS: MÉTRICAS DE LOS ÚLTIMOS 30 DÍAS
   ---------------------------------------------------------------------
   Maximiliano Schmidt (18/11/2026) pasó GET /estadisticas_propiedad: por
   propiedad y en total, impresiones, visitas y clics de contacto
   (clicks_whatsapp, clicks_telefonos y compartido). Las fechas van en la
   dirección (fecha_inicio, fecha_fin) y la key en el cuerpo, como en el resto
   de la API. Los clics de WhatsApp y teléfono son contactos sin datos: la
   persona escribe o llama por fuera del portal, así que nunca llegan como
   consulta. Hasta ahora el CRM no los contaba y Casas y Más parecía no traer a
   nadie.

   Además se vuelven a contar las consultas (GET /consultas). El panel de
   Interés solo veía las que entraban por el callback: las que levantaba el
   repaso de cada 10 minutos le llegaban al agente, pero no se contaban, y el
   recuento completo (actualizarConsultasCYM) no lo corría nada.

   Corre una vez por día y cuando la Dirección toca "Actualizar Casas y Más" en
   interes.html. En cada propiedad escribe solo si algo cambió (no son campos de
   contenido: no dispara publicaciones en ningún portal) y deja el resumen en
   config/cymMetricas, que es lo que lee interes.html.
   ===================================================================== */
const CYM_METRICAS_DIAS = 30;
const CYM_ID_CLAVES = ["id_propiedad", "idPropiedad", "propiedad_id", "id_prop", "id"];

function cymNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

// Fecha de hoy (o de hace N días) en Montevideo, como la pide el portal: YYYY-MM-DD.
function cymFechaMvd(haceDias) {
  const d = new Date(Date.now() - (haceDias || 0) * 864e5);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Montevideo", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(d);
}

/* Una fila con métricas, venga como venga: con los nombres que dio Maximiliano
   o, por las dudas, con los clics agrupados en "clicks". null si no es una fila. */
function cymFilaMetricas(o) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const c = (o.clicks && typeof o.clicks === "object" && !Array.isArray(o.clicks)) ? o.clicks : {};
  const tiene = ["impresiones", "visitas", "clicks_whatsapp", "clicks_telefonos", "clicks_telefono", "compartido"].some((k) => k in o) ||
    ["whatsapp", "telefonos", "telefono", "compartido", "clicks_whatsapp", "clicks_telefonos"].some((k) => k in c);
  if (!tiene) return null;
  const primero = (...v) => v.find((x) => x != null);
  return {
    impresiones: cymNum(o.impresiones),
    visitas: cymNum(o.visitas),
    whatsapp: cymNum(primero(o.clicks_whatsapp, c.clicks_whatsapp, c.whatsapp)),
    telefono: cymNum(primero(o.clicks_telefonos, o.clicks_telefono, c.clicks_telefonos, c.telefonos, c.telefono)),
    compartido: cymNum(primero(o.compartido, c.compartido)),
  };
}

// El id de Casas y Más de una fila: suelto o adentro de "propiedad".
function cymIdDeFila(o) {
  for (const k of CYM_ID_CLAVES) {
    const v = o[k];
    if (v != null && typeof v !== "object" && String(v).trim() !== "") return String(v).trim();
  }
  for (const k of ["propiedad", "inmueble"]) {
    const s = o[k];
    if (s && typeof s === "object" && !Array.isArray(s)) {
      const v = cymIdDeFila(s);
      if (v) return v;
    }
  }
  return null;
}

/* Recorre la respuesta buscando filas. Las que traen id (o cuelgan de una clave
   que es un número, como { "123": {...} }) son de una propiedad; la primera sin
   id es el total. */
function cymLeerFilas(nodo, clave, porProp, total, prof) {
  if (!nodo || typeof nodo !== "object" || prof > 6) return;
  if (Array.isArray(nodo)) { nodo.forEach((x) => cymLeerFilas(x, null, porProp, total, prof + 1)); return; }
  const fila = cymFilaMetricas(nodo);
  if (fila) {
    let id = cymIdDeFila(nodo);
    if (!id && clave != null && /^\d+$/.test(String(clave))) id = String(clave);
    if (id) porProp[id] = fila;
    else if (!total.fila) total.fila = fila;
  }
  for (const [k, v] of Object.entries(nodo)) {
    if (k === "clicks" || !v || typeof v !== "object") continue;
    cymLeerFilas(v, k, porProp, total, prof + 1);
  }
}

async function cymActualizarMetricas(origen) {
  if (!CYM_API_KEY) return { ok: false, mensaje: "Falta CYM_API_KEY." };
  const hasta = cymFechaMvd(0), desde = cymFechaMvd(CYM_METRICAS_DIAS - 1);
  const [rE, rC] = await Promise.all([
    cymFetch(`/estadisticas_propiedad?fecha_inicio=${desde}&fecha_fin=${hasta}`, null, "GET"),
    cymFetch("/consultas", null, "GET"),
  ]);

  // Visitas y clics. Se acepta la respuesta aunque no traiga "codigo" (la
  // explicación de este endpoint no lo menciona); si lo trae, tiene que ser 1.
  const porProp = {}, total = {};
  const respondio = rE.httpStatus >= 200 && rE.httpStatus < 300 && !!rE.data && typeof rE.data === "object" &&
    (rE.ok || !Number.isFinite(rE.codigo));
  if (respondio) cymLeerFilas(rE.data, null, porProp, total, 0);
  const statsOk = respondio && (Object.keys(porProp).length > 0 || !!total.fila);

  // Consultas: todas las del portal, y aparte las de la ventana de 30 días.
  let consultas = null;   // null = no se pudieron leer: no se toca lo guardado
  const conPorProp = {};
  if (rC.ok) {
    const c = rC.data && rC.data.consultas;
    consultas = Array.isArray(c) ? c : (c ? [c] : []);
    for (const x of consultas) {
      const k = String((x && x.id_propiedad) || "").trim();
      if (!k) continue;
      const v = conPorProp[k] = conPorProp[k] || { total: 0, ult30: 0, sinResponder: 0, ultima: null };
      const f = cymFechaISO(x.fecha);
      v.total++;
      if (f.slice(0, 10) >= desde) v.ult30++;
      if (!(x.respuesta && x.respuesta.mensaje)) v.sinResponder++;
      if (f && (!v.ultima || f > v.ultima)) v.ultima = f;
    }
  }

  // A cada propiedad con aviso en Casas y Más, solo si cambió algo.
  const snap = await db.collection("properties").get();
  const ahora = new Date().toISOString();
  const nuestros = new Set();
  let escritas = 0, conDatos = 0;
  for (const d of snap.docs) {
    const p = d.data() || {};
    const id = String(p.cymId || "").trim();
    if (!id) continue;
    nuestros.add(id);
    const upd = {};
    if (statsOk) {
      const m = porProp[id] || { impresiones: 0, visitas: 0, whatsapp: 0, telefono: 0, compartido: 0 };
      if (porProp[id]) conDatos++;
      upd.cymImpresiones30 = m.impresiones;
      upd.cymVisitas30 = m.visitas;
      upd.cymWhatsapp30 = m.whatsapp;
      upd.cymTelefono30 = m.telefono;
      upd.cymCompartido30 = m.compartido;
    }
    if (consultas) {
      const v = conPorProp[id] || { total: 0, ult30: 0, sinResponder: 0, ultima: null };
      upd.cymConsultas = v.total;
      upd.cymConsultas30 = v.ult30;
      upd.cymSinResponder = v.sinResponder;
      upd.cymUltimaConsulta = v.ultima;
    }
    const igual = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
    if (Object.keys(upd).every((k) => igual(p[k], upd[k]))) continue;
    upd.cymMetricasAt = ahora;
    try { await d.ref.update(upd); escritas++; }
    catch (e) { logger.warn(`cymActualizarMetricas: ${d.id}`, e.message); }
  }

  // Resumen para interes.html. Las consultas de avisos que no son de ninguna
  // propiedad del CRM se cuentan aparte: si hay, algo no se está asociando.
  const enVentana = (x) => cymFechaISO(x && x.fecha).slice(0, 10) >= desde;
  const ajenas = consultas
    ? consultas.filter((x) => { const k = String((x && x.id_propiedad) || "").trim(); return !k || !nuestros.has(k); })
    : [];
  const resumen = {
    at: ahora, origen: origen || "diario", desde, hasta,
    estadisticas: statsOk
      ? { ok: true, propiedades: Object.keys(porProp).length, enElCrm: conDatos, total: total.fila || null }
      : {
        ok: false,
        codigo: Number.isFinite(rE.codigo) ? rE.codigo : null,
        mensaje: String(respondio
          ? "La respuesta no trae visitas ni clics que se puedan leer."
          : (rE.mensaje || `El portal respondió ${rE.httpStatus || "sin conexión"}.`)).slice(0, 200),
        // Para ajustar la lectura si el portal manda otra forma: solo los nombres.
        claves: rE.data && typeof rE.data === "object" ? Object.keys(rE.data).slice(0, 15) : null,
      },
    consultas: consultas
      ? {
        ok: true, total: consultas.length, ult30: consultas.filter(enVentana).length,
        sinPropiedad: ajenas.length, sinPropiedad30: ajenas.filter(enVentana).length,
      }
      : { ok: false, codigo: Number.isFinite(rC.codigo) ? rC.codigo : null, mensaje: String(rC.mensaje || "").slice(0, 200) },
    propiedadesEscritas: escritas,
  };
  await db.doc("config/cymMetricas").set(resumen);
  logger.info(`cymActualizarMetricas (${resumen.origen}): estadísticas ${statsOk ? "ok" : "no"}, ` +
    `consultas ${consultas ? consultas.length : "no"}, ${escritas} propiedades escritas`);
  return { ok: statsOk || !!consultas, ...resumen };
}

/* Una vez por día, después de las métricas de Mercado Libre (06:20). */
exports.metricasCYMDiario = onSchedule(
  { schedule: "40 6 * * *", timeZone: "America/Montevideo", timeoutSeconds: 300 },
  async () => {
    try { await cymActualizarMetricas("diario"); } catch (e) { logger.error("metricasCYMDiario", e); }
  },
);

/* El botón "Actualizar Casas y Más" de interes.html. Solo la Dirección. */
exports.actualizarMetricasCYM = onCall({ timeoutSeconds: 300 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Iniciá sesión.");
  const email = String(request.auth.token.email || "").toLowerCase();
  if (!(await esDireccion(request.auth.uid, email))) {
    throw new HttpsError("permission-denied", "Solo la Dirección.");
  }
  return await cymActualizarMetricas("manual");
});

/* ============================================================================
   UN SOLO DISPARADOR PARA LAS PROPIEDADES
   ----------------------------------------------------------------------------
   Antes había 13 funciones escuchando "properties/{id}": cada edición (y cada
   visita a una ficha, que suma 1 a "views") despertaba 9 a la vez, cada una en
   su propio servidor, con su propio arranque en frío. Ahora despierta UNA, que
   le pasa el cambio a cada parte, igual que antes:

     · al CREAR:      publicarEnML, publicarAutoCasasYMasAlCrear,
                      publicarAutoInfocasasAlCrear, sincronizarVitrina
     · al EDITAR:     sincronizarEdicionML, avisarResolucionBaja,
                      publicarAutoCasasYMas, publicarAutoInfocasas, avisarCierre,
                      avisarReserva, sincronizarCierresPropiedad,
                      sincronizarPortales, sincronizarVitrina
     · al BORRAR:     cerrarMLAlBorrar, sincronizarVitrina

   Cada parte recibe exactamente lo mismo que recibía cuando era una función
   aparte (event.data y event.params.id) y su código no cambió.

   Las partes corren a la vez, como antes (eran funciones independientes, sin un
   orden entre ellas). Cada una tiene su propio try/catch: si una falla, se anota
   en el registro con su nombre y las demás siguen.

   Sin reintentos (igual que antes, ninguna tenía "retry"): si una parte falla, no
   se vuelve a correr el evento entero, así que nunca se publica dos veces en ML,
   Casas y Más ni InfoCasas por un error de otra parte. Esas publicaciones además
   tienen sus propios candados (mlPublishing, cymPublicar, icPublicar).

   Tiempo y memoria: la parte más lenta (InfoCasas) tenía 300 s; ahora todo tiene
   540 s y 512 MiB, porque varias partes trabajan en el mismo servidor.
   ============================================================================ */
/* TOPE DEL AGENTE ASOCIADO. Cuando una propiedad suya entra al mercado (se crea
   o vuelve a Disponible, Reservada, En tasación o Tasada) se cuentan las que ya
   tiene en el mercado. Si pasa el tope, esa queda "Dada de baja" y le llega un
   aviso. Va en el servidor porque las reglas de Firestore no saben contar: desde
   el navegador se podría saltear el control del formulario. Él no puede volver
   a ponerla en el mercado (cambioDeEstadoDeAgente en firestore.rules); la
   Dirección sí, cuando libere un lugar. */
const ESTADOS_EN_MERCADO = ["available", "reserved", "tasacion", "tasado"];
const controlarCupoAsociado = async (event) => {   // corre dentro de alCambiarPropiedad
  const ch = event.data;   // el cambio entero (antes y después)
  const despues = ch && ch.after && ch.after.exists ? ch.after.data() : null;
  if (!esPropiedadDeAsociado(despues) || !despues.ownerId) return false;
  const antes = ch.before && ch.before.exists ? ch.before.data() : null;
  const enMercado = (p) => !!p && ESTADOS_EN_MERCADO.includes(p.status || "available");
  if (!enMercado(despues) || enMercado(antes)) return false;   // solo cuando ENTRA al mercado
  const id = event.params.id;
  const q = await db.collection("properties")
    .where("ownerId", "==", despues.ownerId).where("asociado", "==", true).get();
  const otras = q.docs.filter((d) => d.id !== id && enMercado(d.data())).length;
  if (otras < ASOCIADO_MAX_PROPIEDADES) return false;
  await ch.after.ref.update({ status: "archived", asociadoExcedido: true, updatedAt: new Date().toISOString() });
  try {
    const u = await db.doc(`users/${despues.ownerId}`).get();
    if (u.exists) {
      await crearNotificacion({ uid: u.id, ...u.data() }, {
        type: "asociado_tope",
        propertyId: id,
        propertyTitle: despues.title || "",
        userName: "Tope de propiedades",
        text: `Tu plan permite ${ASOCIADO_MAX_PROPIEDADES} propiedades publicadas a la vez. "${despues.title || "La propiedad nueva"}" quedó guardada pero no se publica. Dá de baja otra o hablá con MALAVE.`,
      }, { title: "Llegaste al tope de propiedades", body: despues.title || "" }, `asociado_tope_${id}_${Date.now()}`);
    }
  } catch (e) { logger.warn(`controlarCupoAsociado ${id}: no se pudo avisar:`, e.message); }
  return true;
};
// Las partes que hablan con los portales: no corren cuando el tope acaba de bajar la propiedad.
const PARTES_DE_PORTALES = [
  "publicarEnML", "publicarAutoCasasYMasAlCrear", "publicarAutoInfocasasAlCrear",
  "sincronizarEdicionML", "publicarAutoCasasYMas", "publicarAutoInfocasas",
  "sincronizarPortales", "cerrarMLAlBorrar",
];

const PARTES_PROPIEDAD = {
  crear: [
    ["publicarEnML", publicarEnML],
    ["publicarAutoCasasYMasAlCrear", publicarAutoCasasYMasAlCrear],
    ["publicarAutoInfocasasAlCrear", publicarAutoInfocasasAlCrear],
  ],
  editar: [
    ["sincronizarEdicionML", sincronizarEdicionML],
    ["avisarResolucionBaja", avisarResolucionBaja],
    ["publicarAutoCasasYMas", publicarAutoCasasYMas],
    ["publicarAutoInfocasas", publicarAutoInfocasas],
    ["avisarCierre", avisarCierre],
    ["avisarReserva", avisarReserva],
    ["sincronizarCierresPropiedad", sincronizarCierresPropiedad],
    ["sincronizarDuenioConPropiedad", sincronizarDuenioConPropiedad],
    ["sincronizarPortales", sincronizarPortales],
  ],
  borrar: [
    ["cerrarMLAlBorrar", cerrarMLAlBorrar],
  ],
  // La vitrina escuchaba crear, editar y borrar (onDocumentWritten): recibe el cambio entero.
  siempre: [
    ["sincronizarVitrina", sincronizarVitrina],
  ],
};

/** Corre las partes que tocan para este cambio, cada una aislada. */
async function repartirCambioPropiedad(event, partes = PARTES_PROPIEDAD) {
  const change = event.data;
  if (!change) return [];
  const existiaAntes = !!(change.before && change.before.exists);
  const existeAhora = !!(change.after && change.after.exists);
  let tipo, data;
  if (!existiaAntes && existeAhora) { tipo = "crear"; data = change.after; }      // como onDocumentCreated
  else if (existiaAntes && existeAhora) { tipo = "editar"; data = change; }       // como onDocumentUpdated
  else if (existiaAntes && !existeAhora) { tipo = "borrar"; data = change.before; } // como onDocumentDeleted
  else return [];
  const evParte = { ...event, data };
  /* Propiedad de un agente asociado: primero el tope. Si con esta pasa el tope,
     queda Dada de baja y en esta vuelta no se manda a ningún portal (si no, se
     publicaría y enseguida se bajaría). */
  const pd = (existeAhora ? change.after.data() : change.before.data()) || {};
  let saltear = [];
  if (esPropiedadDeAsociado(pd) && tipo !== "borrar") {
    let bajada = false;
    try { bajada = await controlarCupoAsociado(event); }
    catch (e) { logger.error(`alCambiarPropiedad/controlarCupoAsociado ${event.params && event.params.id}:`, e); }
    if (bajada) saltear = PARTES_DE_PORTALES;
  }
  const lista = [
    ...(partes[tipo] || []).filter(([n]) => !saltear.includes(n)).map(([n, fn]) => [n, fn, evParte]),
    ...(partes.siempre || []).filter(([n]) => !saltear.includes(n)).map(([n, fn]) => [n, fn, event]),
  ];
  const id = event.params && event.params.id;
  return Promise.all(lista.map(async ([nombre, fn, ev]) => {
    try {
      await fn(ev);
      return { nombre, ok: true };
    } catch (e) {
      logger.error(`alCambiarPropiedad/${nombre} ${id}:`, e);
      return { nombre, ok: false, error: (e && e.message) || String(e) };
    }
  }));
}
// Solo para las pruebas locales (no se despliega como función).
if (process.env.MALAVE_PRUEBAS === "1") exports.__repartirCambioPropiedad = repartirCambioPropiedad;

exports.alCambiarPropiedad = onDocumentWritten(
  { document: "properties/{id}", timeoutSeconds: 540, memory: "512MiB", maxInstances: 20 },
  async (event) => { await repartirCambioPropiedad(event); },
);
