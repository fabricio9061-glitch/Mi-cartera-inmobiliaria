/* ============================================================================
   DESTACADOS DE INFOCASAS
   ----------------------------------------------------------------------------
   Cómo se sabe si un aviso está destacado (respuesta de InfoCasas, 10/12/2026):
     - GET /listing?show-products=1&page_size=100 trae en cada aviso
         "products": [{ "type": "FEATURED", "identifier": "_DESTACADO_GOLD_" }]
       con los productos que el aviso tiene activos.
     - GET /listing/{id} trae lo mismo en "assigned_products".
   Destacado = un producto de type FEATURED; el identifier dice cuál
   (_DESTACADO_BLACK_ o _DESTACADO_GOLD_). Otros productos activos (etiquetas,
   por ejemplo) vienen con otro type: se muestran con su nombre, tal cual.

   En la propiedad queda icDestacado: "black" | "gold" | "destacado" (otro
   destacado que no es Black ni Gold) | "comun". Sin el campo = no se sabe.
   Lo usan la tarjeta de la propiedad, el modal de Portales y los Boosts.
   Si un aviso tuviera dos destacados a la vez, icDestacado dice el mayor
   (Black manda sobre Gold), pero los Boosts miran los dos.

   Boosts (pedidosBoostIC): un Destacado Black o Gold que la Dirección aprobó
   queda "aplicado" (aplicadoAt) cuando InfoCasas muestra ese destacado en el
   aviso, y "terminado" (terminadoAt) cuando deja de mostrarlo. Al agente le
   llega un aviso en cada caso. Asciende y Etiqueta no se comprueban: la
   respuesta de InfoCasas solo explica los destacados.
   ========================================================================== */
"use strict";

const NIVELES_BOOST = ["black", "gold"];
const NOMBRE_NIVEL = { black: "Destacado Black", gold: "Destacado Gold", destacado: "Destacado", comun: "Común (sin destacar)" };

// Los productos activos del aviso, o null si el aviso no trae ese dato.
function productosDe(o) {
  if (!o || typeof o !== "object") return null;
  const lista = [o.assigned_products, o.assignedProducts, o.products].find(Array.isArray);
  if (!lista) return null;
  return lista
    .filter((x) => x && typeof x === "object")
    .map((x) => ({
      tipo: String(x.type || x.product_type || x.productType || "").trim().toUpperCase(),
      id: String(x.identifier || x.code || x.name || "").trim(),
    }))
    .filter((x) => x.tipo || x.id)
    .slice(0, 20);
}

// "_DESTACADO_GOLD_" → "Destacado Gold".
function nombreProducto(id) {
  const t = String(id || "").replace(/[_\s]+/g, " ").trim().toLowerCase();
  return t ? t.replace(/(^|\s)\S/g, (c) => c.toUpperCase()) : "";
}

// El nivel de un producto destacado según su identifier.
function nivelDeId(id) {
  const t = String(id || "").toUpperCase();
  return t.includes("BLACK") ? "black" : t.includes("GOLD") ? "gold" : "destacado";
}

/* El nivel de destacado según los productos. Si hubiera más de uno, Black
   manda sobre Gold. Devuelve lo que muestra el modal de Portales; "niveles"
   son todos los destacados que tiene el aviso (para los Boosts). */
function nivelPorProductos(productos) {
  if (!Array.isArray(productos)) return null;
  const dest = productos.filter((x) => x.tipo === "FEATURED");
  const niveles = [...new Set(dest.map((x) => nivelDeId(x.id)))];
  const nivel = !dest.length ? "comun"
    : niveles.includes("black") ? "black"
    : niveles.includes("gold") ? "gold" : "destacado";
  const texto = nivel === "destacado" ? (nombreProducto(dest[0].id) || NOMBRE_NIVEL.destacado) : NOMBRE_NIVEL[nivel];
  return {
    nivel,
    niveles,
    texto,
    destacada: nivel !== "comun",
    identificador: dest.length ? dest.map((x) => x.id).join(", ") : null,
    // Los demás productos activos (por ejemplo, una etiqueta), con su nombre.
    otros: productos.filter((x) => x.tipo !== "FEATURED").map((x) => nombreProducto(x.id) || nombreProducto(x.tipo)).filter(Boolean),
    fuente: "productos",
  };
}

/* Boosts aprobados de una propiedad contra los destacados que muestra
   InfoCasas hoy. dep = { db, crearNotificacion, logger }. niveles = los
   destacados del aviso hoy (["black"], ["gold"], [] si es común; también
   acepta un solo nivel). Si hay dos aprobados del mismo tipo, se marca
   primero el más viejo. */
async function sincronizarBoosts(dep, propertyId, niveles, p) {
  const vacio = { aplicados: 0, terminados: 0 };
  if (!dep || !dep.db || !propertyId || niveles == null) return vacio;
  const hoy = new Set((Array.isArray(niveles) ? niveles : [niveles]).filter(Boolean));
  let q;
  try {
    q = await dep.db.collection("pedidosBoostIC").where("propertyId", "==", String(propertyId)).get();
  } catch (e) {
    if (dep.logger) dep.logger.warn(`sincronizarBoosts ${propertyId}: no se pudieron leer los pedidos`, e.message);
    return vacio;
  }
  const ahora = new Date().toISOString();
  const docs = q.docs.slice().sort((a, b) =>
    String((a.data() || {}).resueltoAt || "").localeCompare(String((b.data() || {}).resueltoAt || "")));
  // Tipos que ya tienen un boost activo: un segundo pedido igual espera a que termine el primero.
  const activos = new Set(docs.map((d) => d.data() || {})
    .filter((b) => b.estado === "aprobado" && b.aplicadoAt && !b.terminadoAt).map((b) => b.tipo));
  let aplicados = 0, terminados = 0;
  for (const d of docs) {
    const b = d.data() || {};
    if (b.estado !== "aprobado" || !NIVELES_BOOST.includes(b.tipo)) continue;
    const titulo = b.propertyTitle || (p && p.title) || "tu propiedad";
    const nombre = NOMBRE_NIVEL[b.tipo];
    if (!b.aplicadoAt && hoy.has(b.tipo) && !activos.has(b.tipo)) {
      await d.ref.update({ aplicadoAt: ahora });
      activos.add(b.tipo);
      aplicados++;
      if (dep.crearNotificacion && b.agenteUid) {
        await dep.crearNotificacion({ uid: b.agenteUid }, {
          type: "boost_aplicado", propertyId: String(propertyId), propertyTitle: titulo, userName: "InfoCasas",
          text: `Tu ${nombre} ya se ve en InfoCasas: "${titulo}".`,
        }, { title: `${nombre} activo en InfoCasas`, body: titulo }, `boostic_${d.id}_aplicado`);
      }
    } else if (b.aplicadoAt && !b.terminadoAt && !hoy.has(b.tipo)) {
      await d.ref.update({ terminadoAt: ahora });
      activos.delete(b.tipo);
      terminados++;
      if (dep.crearNotificacion && b.agenteUid) {
        await dep.crearNotificacion({ uid: b.agenteUid }, {
          type: "destacado_vencido", propertyId: String(propertyId), propertyTitle: titulo, userName: "InfoCasas",
          text: `Terminó tu ${nombre} en InfoCasas: "${titulo}". Si querés otro, pedilo desde Boosts de InfoCasas.`,
        }, { title: `Terminó tu ${nombre}`, body: titulo }, `boostic_${d.id}_terminado`);
      }
    }
  }
  return { aplicados, terminados };
}

/* Todas las propiedades de una vez, con la lista de avisos con productos (una o
   dos páginas). Guarda icDestacado donde cambió y pone al día los Boosts.
   dep = { db, leerAvisos, crearNotificacion, logger }; leerAvisos devuelve
   { avisos: [{ listingId, productos, ... }] }. Lo usan el repaso de la
   madrugada y el botón "Comprobar en InfoCasas" del panel de pedidos. */
async function repasarDestacados(dep) {
  const { avisos, total } = await dep.leerAvisos({ conProductos: true });
  // Si ningún aviso trae productos, InfoCasas no mandó el dato: no se toca nada.
  if (!avisos.some((a) => Array.isArray(a.productos))) {
    return { ok: false, sinDato: true, mensaje: "InfoCasas no informó los productos de los avisos. Probá más tarde." };
  }
  // Si InfoCasas dice que hay más avisos de los que vinieron, que uno falte no
  // quiere decir que lo hayan borrado: esos no se tocan.
  const completa = !(Number(total) > avisos.length);
  const porListing = new Map();
  for (const a of avisos) if (a.listingId) porListing.set(String(a.listingId), a);
  const snap = await dep.db.collection("properties").get();
  const ahora = new Date().toISOString();
  let cambios = 0, aplicados = 0, terminados = 0;
  const destacadas = [];
  for (const d of snap.docs) {
    const p = d.data() || {};
    if (!p.icListingId) continue;
    const a = p.icEstado === "eliminado" ? null : porListing.get(String(p.icListingId));
    let dq;
    // Con el dato en la lista, un aviso sin productos es un aviso común.
    if (a) dq = nivelPorProductos(Array.isArray(a.productos) ? a.productos : []);
    // El aviso ya no está (dado de baja o borrado): su destacado tampoco.
    else if (completa && p.icDestacado && p.icDestacado !== "comun") dq = nivelPorProductos([]);
    else continue;
    if (dq.nivel !== p.icDestacado) {
      try { await d.ref.update({ icDestacado: dq.nivel, icDestacadoAt: ahora }); cambios++; }
      catch (e) { if (dep.logger) dep.logger.warn(`repasarDestacados ${d.id}`, e.message); }
    }
    if (dq.niveles.some((n) => NIVELES_BOOST.includes(n)) || NIVELES_BOOST.includes(p.icDestacado)) {
      const r = await sincronizarBoosts(dep, d.id, dq.niveles, p);
      aplicados += r.aplicados; terminados += r.terminados;
    }
    if (dq.destacada) destacadas.push({ propertyId: d.id, titulo: String(p.title || ""), agente: String(p.ownerName || ""), nivel: dq.nivel, texto: dq.texto });
  }
  const orden = { black: 0, gold: 1, destacado: 2 };
  destacadas.sort((x, y) => (orden[x.nivel] - orden[y.nivel]) || x.titulo.localeCompare(y.titulo, "es"));
  return { ok: true, cambios, aplicados, terminados, destacadas, total: avisos.length, at: ahora };
}

module.exports = { NIVELES_BOOST, NOMBRE_NIVEL, productosDe, nombreProducto, nivelDeId, nivelPorProductos, sincronizarBoosts, repasarDestacados };
