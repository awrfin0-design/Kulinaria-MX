/* Kulinaria MX — admin hub (orders tally + shopping list). Only loaded on /pages/admin.
   Two parts: (1) pure calculation functions (KXAdmin.*, tested in node), (2) the screen (mounted on [data-admin-hub]).
   Data comes from the Google Apps Script endpoint (backend/google-sheets/Code.gs) or, until it is connected, demo data. */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.KXAdmin = api;
})(typeof window !== 'undefined' ? window : this, function () {
  'use strict';

  var CAT_ORDER = ['prot', 'fish', 'veg', 'dairy', 'pantry'];
  var CAT_NAME = {
    es: { prot: 'Carnes y aves', fish: 'Pescados y mariscos', veg: 'Verduras y frutas', dairy: 'Lácteos y huevo', pantry: 'Despensa y especias' },
    en: { prot: 'Meat & poultry', fish: 'Fish & seafood', veg: 'Vegetables & fruit', dairy: 'Dairy & eggs', pantry: 'Pantry & spices' }
  };

  /* ------------------------------------------------------------------ dates */
  var pad = function (n) { return (n < 10 ? '0' : '') + n; };
  var ymd = function (d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
  var parseYmd = function (s) { var p = String(s).split('-'); return new Date(+p[0], +p[1] - 1, +p[2]); };
  var addDays = function (d, n) { return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n); };
  var mondayOf = function (d) { var x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); return addDays(x, -((x.getDay() + 6) % 7)); };

  /* Orders close on Saturday at the cut-off hour. First delivery = the Monday after that Saturday. */
  function firstDeliveryMonday(iso, cutoffHour) {
    var d = new Date(iso), h = cutoffHour == null ? 10 : cutoffHour;
    var s = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, 0, 0, 0);
    while (s.getDay() !== 6 || s.getTime() < d.getTime()) s = new Date(s.getFullYear(), s.getMonth(), s.getDate() + 1, h, 0, 0, 0);
    return new Date(s.getFullYear(), s.getMonth(), s.getDate() + 2);
  }
  var weeksOf = function (order) { return order.plan === 'block' ? 4 : 1; };
  function deliveryWeeks(order, cutoffHour) {
    var first = firstDeliveryMonday(order.date, cutoffHour), out = [];
    for (var i = 0; i < weeksOf(order); i++) out.push(ymd(addDays(first, 7 * i)));
    return out;
  }
  /** items cooked for one delivery week of an order: the client's own choice for that week, else the last choice repeated
   *  (the contract's automatic Saturday selection); week 1 = the items that came with the order */
  function itemsOf(o, w) { return (o.byWeek && o.byWeek[w]) || o.items || []; }
  function attachWeeklies(orders, selections, cutoff) {
    var by = {};
    (selections || []).forEach(function (s) { by[String(s.email || '').toLowerCase() + '|' + s.week] = s.items || []; });
    orders.forEach(function (o) {
      if (o.byWeek) return;                     // the Sheet already resolved every week (skips, automatic repeats, credits)
      var cur = o.items || [], map = {}, e = String(o.email || '').toLowerCase();
      deliveryWeeks(o, cutoff).forEach(function (w, i) { if (i > 0 && by[e + '|' + w]) cur = by[e + '|' + w]; map[w] = cur; });
      o.byWeek = map;
    });
    return orders;
  }
  function weeksInMonth(year, month) {              // Mondays that fall inside the month
    var out = [], d = mondayOf(new Date(year, month, 1));
    if (d.getMonth() !== month) d = addDays(d, 7);
    for (; d.getMonth() === month; d = addDays(d, 7)) out.push(ymd(d));
    return out;
  }

  /* ------------------------------------------------------------------ recipes */
  var norm = function (s) { return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim(); };

  /** accepts {dishes:{handle:{title,ing:[[name,qty,unit,cat,waste]]}}} (bundled) or a flat row list [{dish,name,qty,unit,cat,waste}] (Google Sheet) */
  function normalizeRecipes(input) {
    var map = {};
    var add = function (title, ing) { map[norm(title)] = map[norm(title)] || { title: title, ing: [] }; map[norm(title)].ing.push(ing); };
    if (input && input.dishes) {
      Object.keys(input.dishes).forEach(function (h) {
        var d = input.dishes[h];
        d.ing.forEach(function (r) { add(d.title, { name: r[0], qty: +r[1] || 0, unit: r[2] || 'g', cat: r[3] || 'pantry', waste: +r[4] || 0 }); });
        map[norm(h)] = map[norm(d.title)];                 // the handle works as a key too
      });
    } else if (Array.isArray(input)) {
      input.forEach(function (r) { if (r.dish && r.name) add(r.dish, { name: r.name, qty: +r.qty || 0, unit: r.unit || 'g', cat: r.cat || 'pantry', waste: +r.waste || 0 }); });
    }
    return map;
  }
  function findRecipe(map, title) {
    var k = norm(title);
    if (map[k]) return map[k];
    var keys = Object.keys(map);
    for (var i = 0; i < keys.length; i++) if (keys[i].indexOf(k) === 0 || k.indexOf(keys[i]) === 0) return map[keys[i]];
    return null;
  }
  function recipeList(map) {                              // unique recipes, for the "Recetas" tab
    var seen = {}, out = [];
    Object.keys(map).forEach(function (k) { var r = map[k]; if (!seen[r.title]) { seen[r.title] = 1; out.push(r); } });
    return out;
  }

  /* ------------------------------------------------------------------ shopping list */
  function roundUp(v, unit) { var step = unit === 'u' ? 1 : 10; return Math.ceil(v / step - 1e-9) * step; }

  /** orders: [{date, plan:'block'|'trial', items:[{title, qty}]}] · opts: {from, to (ymd Mondays, inclusive), cutoff, buffer (%)} */
  function shopping(orders, recipes, opts) {
    var from = opts.from, to = opts.to || opts.from, buffer = opts.buffer == null ? 5 : opts.buffer;
    var rows = {}, missing = {}, plates = 0, active = 0;
    orders.forEach(function (o) {
      var weeks = deliveryWeeks(o, opts.cutoff).filter(function (w) { return w >= from && w <= to; });
      if (!weeks.length) return;
      active++;
      weeks.forEach(function (w) { itemsOf(o, w).forEach(function (it) {
        var n = +it.qty || 0; if (!n) return;
        plates += n;
        var rec = findRecipe(recipes, it.title);
        if (!rec) { missing[it.title] = (missing[it.title] || 0) + n; return; }
        rec.ing.forEach(function (g) {
          var key = norm(g.name) + '|' + g.unit;
          var r = rows[key] = rows[key] || { key: key, name: g.name, unit: g.unit, cat: g.cat, net: 0, gross: 0, dishes: {} };
          var net = g.qty * n, gross = g.waste > 0 && g.waste < 95 ? net / (1 - g.waste / 100) : net;
          r.net += net; r.gross += gross; r.dishes[rec.title] = (r.dishes[rec.title] || 0) + n;
        });
      }); });
    });
    var list = Object.keys(rows).map(function (k) { var r = rows[k]; r.buy = roundUp(r.gross * (1 + buffer / 100), r.unit); return r; });
    list.sort(function (a, b) { return CAT_ORDER.indexOf(a.cat) - CAT_ORDER.indexOf(b.cat) || a.name.localeCompare(b.name, 'es'); });
    return { rows: list, missing: missing, plates: plates, orders: active };
  }
  function fmtQty(v, unit) {
    var f = function (x, d) { var s = x.toFixed(d); return d && /\.0+$/.test(s) ? s.replace(/\.0+$/, '') : s; };
    if (unit === 'g') return v >= 1000 ? { n: f(v / 1000, 1), u: 'kg' } : { n: f(v, 0), u: 'g' };
    if (unit === 'ml') return v >= 1000 ? { n: f(v / 1000, 1), u: 'L' } : { n: f(v, 0), u: 'ml' };
    return { n: f(v, 0), u: 'pz' };
  }

  /** per delivery week: how many orders were active, dishes to cook, and how many 4-week blocks started that week */
  function weeklyHistory(orders, cutoff, fromMonday, count) {
    var out = [];
    for (var i = 0; i < count; i++) {
      var w = ymd(addDays(parseYmd(fromMonday), 7 * i)), active = 0, plates = 0, started = 0;
      orders.forEach(function (o) {
        var weeks = deliveryWeeks(o, cutoff);
        if (weeks.indexOf(w) < 0) return;
        active++; if (weeks[0] === w && o.plan === 'block') started++;
        itemsOf(o, w).forEach(function (it) { plates += +it.qty || 0; });
      });
      out.push({ week: w, orders: active, plates: plates, newBlocks: started });
    }
    return out;
  }
  function activeBlocks(orders, cutoff, todayMonday) {
    return orders.filter(function (o) { return o.plan === 'block' && deliveryWeeks(o, cutoff).slice(-1)[0] >= todayMonday; }).length;
  }

  /* ------------------------------------------------------------------ tally */
  function monthTally(orders, clients, year, month, cutoff) {
    var inMonth = orders.filter(function (o) { var d = new Date(o.date); return d.getFullYear() === year && d.getMonth() === month; });
    var t = { orders: inMonth.length, blocks: 0, trials: 0, revenue: 0, plates: 0, top: [], newClients: 0, perWeek: {} };
    var dishes = {};
    inMonth.forEach(function (o) {
      if (o.plan === 'block') t.blocks++; else t.trials++;
      t.revenue += +o.total || 0;
      var wk = ymd(mondayOf(new Date(o.date))); t.perWeek[wk] = (t.perWeek[wk] || 0) + 1;
      deliveryWeeks(o, cutoff).forEach(function (w) { itemsOf(o, w).forEach(function (it) { var n = +it.qty || 0; t.plates += n; dishes[it.title] = (dishes[it.title] || 0) + n; }); });
    });
    t.avg = t.orders ? t.revenue / t.orders : 0;
    t.top = Object.keys(dishes).map(function (k) { return { title: k, n: dishes[k] }; }).sort(function (a, b) { return b.n - a.n; });
    if (clients && clients.length) {
      t.newClients = clients.filter(function (c) { var d = new Date(c.created); return d.getFullYear() === year && d.getMonth() === month; }).length;
    } else {                                           // no client list: a client is "new" in the month of their first order
      var first = {};
      orders.forEach(function (o) { var e = String(o.email || o.customer || '').toLowerCase(); if (e && (!first[e] || o.date < first[e])) first[e] = o.date; });
      Object.keys(first).forEach(function (e) { var d = new Date(first[e]); if (d.getFullYear() === year && d.getMonth() === month) t.newClients++; });
    }
    return t;
  }

  /* ------------------------------------------------------------------ demo data (until the Sheet endpoint is connected) */
  function demoData(now, recipeMap) {
    var seed = 20260101, rnd = function () { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; var t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    var titles = recipeList(recipeMap).map(function (r) { return r.title; });
    var price = function (i) { return [160, 160, 220, 160, 280, 340, 220, 160, 220, 160, 160][i % 11]; };
    var names = ['Ana Pérez', 'Luis Mena', 'Sofía Rojas', 'Carlos Díaz', 'Marta Gil', 'Pablo Ruiz', 'Elena Cruz', 'Jorge Vidal', 'Lucía Soto', 'Diego Paz', 'Nora Lara', 'Iván Rey', 'Tania Ríos', 'Omar Vega', 'Paula Ibarra', 'Raúl Mora', 'Sara Luna', 'Hugo Ponce'];
    var orders = [], clients = {};
    for (var i = 0; i < 74; i++) {
      var daysAgo = Math.floor(rnd() * 56), d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, 8 + Math.floor(rnd() * 12), Math.floor(rnd() * 60));
      var who = names[Math.floor(rnd() * names.length)], k = 1 + Math.floor(rnd() * 3), items = [], used = {}, weekly = 0;
      for (var j = 0; j < k; j++) { var ix = Math.floor(rnd() * titles.length); if (used[ix]) continue; used[ix] = 1; var q = 1 + Math.floor(rnd() * 3); items.push({ title: titles[ix], qty: q }); weekly += q * price(ix); }
      var plan = rnd() < 0.68 ? 'block' : 'trial';
      var email = who.toLowerCase().replace(/[^a-z]/g, '') + '@ejemplo.com';
      orders.push({ id: 1000 + i, name: '#' + (1001 + i), date: d.toISOString(), customer: who, email: email, plan: plan, total: Math.round(plan === 'block' ? weekly * 4 : weekly * 1.15), items: items });
      if (!clients[email] || d < new Date(clients[email].created)) clients[email] = { email: email, created: d.toISOString() };
    }
    orders.sort(function (a, b) { return a.date < b.date ? 1 : -1; });
    return { orders: orders, clients: Object.keys(clients).map(function (e) { return clients[e]; }), demo: true };
  }

  /** every meal to deliver, by calendar day: { 'yyyy-mm-dd': [{ who, holder, phone, address, dish, allergies, dislikes, order, src }] }. Only paid orders; empty weekdays and paused weeks have no entry. */
  function deliveriesByDate(orders) {
    var out = {};
    (orders || []).forEach(function (o) {
      if (!o.paid || !o.weeks) return;
      o.weeks.forEach(function (w) {
        (w.slots || []).forEach(function (dish, i) {
          if (!dish) return;
          var k = ymd(addDays(parseYmd(w.week), i));
          (out[k] = out[k] || []).push({ who: o.para || o.holder || o.customer, holder: o.holder || o.customer, phone: o.phone || '', address: o.address || '', dish: dish, allergies: o.allergies || '', dislikes: o.dislikes || '', notes: o.notes || '', order: o.name || o.id, src: w.src });
        });
      });
    });
    return out;
  }

  var api = { deliveriesByDate: deliveriesByDate, CAT_ORDER: CAT_ORDER, CAT_NAME: CAT_NAME, ymd: ymd, parseYmd: parseYmd, addDays: addDays, mondayOf: mondayOf, firstDeliveryMonday: firstDeliveryMonday,
    weeksOf: weeksOf, deliveryWeeks: deliveryWeeks, weeksInMonth: weeksInMonth, norm: norm, normalizeRecipes: normalizeRecipes, findRecipe: findRecipe, recipeList: recipeList,
    mount: mount, shopping: shopping, itemsOf: itemsOf, attachWeeklies: attachWeeklies, weeklyHistory: weeklyHistory, activeBlocks: activeBlocks, fmtQty: fmtQty, monthTally: monthTally, demoData: demoData };

  /* ================================================================== the screen (browser only) */
  if (typeof document === 'undefined') return api;

  var STR = {
    es: { title: 'Panel de administración', demo: 'Datos de demostración. Conecta el Google Sheet (docs/admin.md) para ver los pedidos reales.', tabs: ['Resumen', 'Lista de compras', 'Recetas', 'Pedidos', 'Descuentos', 'Finanzas', 'Entregas', 'Solicitudes', 'Clases', 'Cupones', 'Directorio'],
      cT: { load: 'Cargando…', saved: 'Guardado.', err: 'No se pudo guardar.', newc: 'Nueva clase', edit: 'Editar', cancel: 'Cancelar clase', save: 'Guardar', sport: 'Deporte', title: 'Nombre', coach: 'Coach', date: 'Fecha', time: 'Hora', venue: 'Sede', cap: 'Cupo', min: 'Mínimo para confirmar', price: 'Precio (MXN)', limit: 'Se confirma hasta (horas antes)', seats: 'lugares', status: 'Estado', paid: 'Pago', none: 'Aún no hay clases.', nores: 'Sin reservas', tick: 'Revisar ahora (confirmar / cancelar)', rule: 'Cada hora el sistema confirma las clases que llegaron al mínimo, cancela las que no (avisando por correo), libera lugares sin pago y sube a la lista de espera.', code: 'Código', verify: 'Verificar', redeem: 'Canjear', revoke: 'Revocar', restore: 'Reactivar', valid: 'VÁLIDO', invalid: 'NO VÁLIDO', partner: 'Aliado', person: 'Cliente', expires: 'Vence', uses: 'canjes', cnone: 'Aún no hay cupones emitidos.', trainers: 'Entrenadores', gyms: 'Gimnasios aliados', name: 'Nombre', role: 'Rol', zone: 'Zona', email: 'Correo', phone: 'WhatsApp', address: 'Dirección', contact: 'Contacto', pickup: 'Punto de entrega', active: 'Activo', del: 'Quitar', add: 'Agregar', dirnote: 'Las solicitudes de entrenador y de sede llegan por correo a la persona de esta lista (con copia a ti).' },
      lTitle: 'Solicitudes', lNone: 'Aún no hay solicitudes.', lKinds: { embajador: 'Embajador', carta: 'Evento privado', general: 'Contacto', consulta: 'Consulta nutrición', plan: 'Plan 2-3 bloques', entrenador: 'Entrenador', clase: 'Clase (círculo)', cupon: 'Cupón', sede: 'Sede / zona', gimnasio: 'Gimnasio aliado' }, lAll: 'Todas', lStates: ['Nueva', 'En proceso', 'Atendida'], lNew: 'nuevas', lMakeCode: 'Crear código de descuento', lWa: 'WhatsApp', lMail: 'Correo', lDemo: 'Conecta el Google Sheet para ver las solicitudes.',
      oPeople: 'personas', oMonthTitle: 'Pedidos del mes', oSee: 'ver detalle',
      eEmpty: 'Conectado al Google Sheet. Las entregas aparecerán aquí cuando haya el primer pedido pagado de un plan.', eNotes: 'Notas de cocina', eTitle: 'Entregas', eNone: 'Sin entregas este día.', eMeals: 'comidas', eStops: 'paradas', eTotal: 'Total del día', eWho: 'Para', eHolder: 'Cuenta', ePhone: 'Teléfono', eAddr: 'Dirección', eAllergy: 'Alergias', eDislike: 'No le gusta', eCook: 'Platillos a cocinar ese día', eDemo: 'Conecta el Google Sheet para ver las entregas reales.', eDays: ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'], eAuto: 'repite la selección anterior', oWho: 'Cliente', oContact: 'Contacto', oPlanTxt: 'Plan', oWeekly: 'Qué pidió, semana por semana', oPaid: 'Pagado', oUnpaid: 'Pendiente de pago', oNoDish: '—', oPaused: 'Semanas en pausa', oFor: 'Para',
      errReload: 'No se pudieron actualizar los datos (el script tardó o falló). Tu sesión sigue abierta.', retry: 'Reintentar',
      fBusy: 'Creando el pedido de prueba… puede tardar hasta 20 segundos, no cierres la página.', fBusyDel: 'Borrando…', fErrKey: 'La contraseña no coincide con ADMIN_KEY del Apps Script.', fErrNet: 'No se pudo conectar con el script. Revisa que la implementación esté publicada para «Cualquier persona».', fGoOrders: 'Ver en la pestaña Pedidos',
      fTitle: 'Finanzas del mes', fIn: 'Ingresos (pagados)', fPlans: 'Planes', fUp: 'Mejoras de platillo', fOther: 'Otros', fPend: 'Por cobrar', fOut: 'Gastos', fNet: 'Utilidad', fOrders: 'Ingresos por pedido', fNone: 'No hay movimientos en este mes.', fExp: 'Gastos del mes', fAdd: 'Registrar un gasto', fDate: 'Fecha', fConcept: 'Concepto', fCat: 'Categoría', fAmount: 'Monto (MXN)', fSave: 'Guardar gasto', fDel: 'Borrar', fType: 'Tipo', fPaid: 'Pagado', fTest: 'PRUEBA', fTools: 'Pedido de prueba', fToolsP: 'Crea un pedido ficticio y pagado (dos personas y una mejora) para ver cómo se llenan la hoja de Google y este panel. Se puede borrar después.', fMake: 'Crear pedido de prueba', fClear: 'Borrar pedidos de prueba', fMade: 'Pedido de prueba creado: ', fCleared: 'Pedidos de prueba borrados: ', fSaved: 'Gasto guardado.', fErrC: 'Escribe el concepto del gasto.', fErrA: 'Escribe un monto mayor a cero.', fNoData: 'Conecta el Google Sheet para ver las finanzas.', fCats: ['Ingredientes', 'Empaques', 'Nómina', 'Reparto', 'Marketing', 'Servicios', 'Otros'],
      dTitle: 'Generar código de descuento', dHelp: 'Crea un código y dile cuántas veces se puede usar en total. Shopify lo aplica en el pago y deja de aceptarlo cuando se agotan los usos.', dCode: 'Código', dGen: 'Sugerir código', dKind: 'Tipo', dPercent: 'Porcentaje (%)', dAmount: 'Monto fijo (MXN)', dValue: 'Valor', dUses: 'Usos en total', dEnds: 'Vence (opcional)', dCreate: 'Crear código', dList: 'Códigos creados', dUsed: 'Usos', dStatus: 'Estado', dOff: 'Desactivar', dNone: 'Aún no hay códigos.', dDemo: 'Conecta el Google Sheet (docs/setup-checklist.md) para crear códigos reales.', dOk: 'Código creado: ', dDone: 'Código desactivado.', dErrTok: 'Falta conectar Shopify: en el Apps Script agrega las propiedades SHOPIFY_STORE y SHOPIFY_TOKEN (ver docs/setup-checklist.md).', dErrCode: 'El código debe tener de 3 a 30 letras, números, guiones o guion bajo.', dErrVal: 'Escribe un valor válido (porcentaje de 1 a 100).', dErrUses: 'Escribe cuántas veces se puede usar (1 o más).', dErr: 'No se pudo completar: ', dActive: 'Activo', dExpired: 'Agotado o vencido', dScheduled: 'Programado', dUnlimited: '—',
      orders: 'Pedidos del mes', blocks: 'Planes de 4 semanas', trials: 'Planes de 1 semana', clients: 'Clientes nuevos', sales: 'Ventas', avg: 'Ticket promedio', plates: 'Platillos a cocinar', top: 'Platillos más pedidos', mix: 'Bloque vs. suelto',
      perWeek: 'Pedidos por semana', week: 'Semana', month: 'Mes', buffer: 'Colchón de compra (%)', copy: 'Copiar lista', csv: 'Descargar CSV', print: 'Imprimir', copied: 'Lista copiada',
      forWhat: 'Para', dishesWord: 'platillos', activeOrders: 'pedidos activos', missing: 'Sin receta (no entran en la lista):', ingredient: 'Ingrediente', qty: 'Comprar', none: 'No hay pedidos activos en este periodo.',
      history: 'Historial por semana', hWeek: 'Semana', hOrders: 'Pedidos activos', hPlates: 'Platillos', hNew: 'Bloques nuevos', activeNow: 'Bloques activos ahora', calc: 'Cálculo', withWaste: 'con merma', recipesNote: 'Cantidades por porción. Son estimaciones de arranque: el chef las ajusta en la hoja "Recetas" del Google Sheet.', per: 'por porción', waste: 'merma',
      date: 'Fecha', order: 'Pedido', client: 'Cliente', plan: 'Plan', items: 'Platillos', total: 'Total', firstDelivery: '1ª entrega', block: 'Bloque 4 sem.', trial: 'Semana de prueba',
      key: 'Contraseña de administración', keyHelp: 'Es la clave ADMIN_KEY que configuraste en el Apps Script.', enter: 'Entrar', badKey: 'Contraseña incorrecta.', loading: 'Cargando…', error: 'No se pudieron cargar los datos', lock: 'Cerrar sesión',
      noRecipes: 'Aún no hay recetas.', cooking: 'Para cocinar', buyList: 'Ver lista de compras', thisWeek: 'Esta semana', nextWeek: 'Próxima semana' },
    en: { title: 'Admin panel', demo: 'Demo data. Connect the Google Sheet (docs/admin.md) to see real orders.', tabs: ['Summary', 'Shopping list', 'Recipes', 'Orders', 'Discounts', 'Finance', 'Deliveries', 'Requests', 'Classes', 'Coupons', 'Directory'],
      cT: { load: 'Loading…', saved: 'Saved.', err: 'Could not save.', newc: 'New class', edit: 'Edit', cancel: 'Cancel class', save: 'Save', sport: 'Sport', title: 'Name', coach: 'Coach', date: 'Date', time: 'Time', venue: 'Venue', cap: 'Capacity', min: 'Minimum to confirm', price: 'Price (MXN)', limit: 'Confirmed up to (hours before)', seats: 'seats', status: 'Status', paid: 'Payment', none: 'No classes yet.', nores: 'No bookings', tick: 'Run now (confirm / cancel)', rule: 'Every hour the system confirms classes that reached the minimum, cancels the others (emailing everyone), releases unpaid seats and promotes the waiting list.', code: 'Code', verify: 'Check', redeem: 'Redeem', revoke: 'Revoke', restore: 'Restore', valid: 'VALID', invalid: 'NOT VALID', partner: 'Partner', person: 'Customer', expires: 'Expires', uses: 'redemptions', cnone: 'No coupons issued yet.', trainers: 'Trainers', gyms: 'Partner gyms', name: 'Name', role: 'Role', zone: 'Area', email: 'Email', phone: 'WhatsApp', address: 'Address', contact: 'Contact', pickup: 'Pickup point', active: 'Active', del: 'Remove', add: 'Add', dirnote: 'Trainer and gym requests are emailed to the person on this list (with a copy to you).' },
      lTitle: 'Requests', lNone: 'No requests yet.', lKinds: { embajador: 'Ambassador', carta: 'Private event', general: 'Contact', consulta: 'Nutrition consult', plan: '2-3 block plan', entrenador: 'Trainer', clase: 'Class (circle)', cupon: 'Coupon', sede: 'Gym / area', gimnasio: 'Partner gym' }, lAll: 'All', lStates: ['Nueva', 'En proceso', 'Atendida'], lNew: 'new', lMakeCode: 'Create discount code', lWa: 'WhatsApp', lMail: 'E-mail', lDemo: 'Connect the Google Sheet to see the requests.',
      oPeople: 'people', oMonthTitle: 'Orders this month', oSee: 'see detail',
      eEmpty: 'Connected to the Google Sheet. Deliveries will show up here once there is a first paid plan order.', eNotes: 'Kitchen notes', eTitle: 'Deliveries', eNone: 'No deliveries this day.', eMeals: 'meals', eStops: 'stops', eTotal: 'Day total', eWho: 'For', eHolder: 'Account', ePhone: 'Phone', eAddr: 'Address', eAllergy: 'Allergies', eDislike: 'Dislikes', eCook: 'Dishes to cook that day', eDemo: 'Connect the Google Sheet to see the real deliveries.', eDays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'], eAuto: 'repeats the previous selection', oWho: 'Client', oContact: 'Contact', oPlanTxt: 'Plan', oWeekly: 'What they ordered, week by week', oPaid: 'Paid', oUnpaid: 'Payment pending', oNoDish: '—', oPaused: 'Paused weeks', oFor: 'For',
      errReload: 'The data could not be refreshed (the script was slow or failed). Your session is still open.', retry: 'Retry',
      fBusy: 'Creating the test order… it can take up to 20 seconds, do not close the page.', fBusyDel: 'Deleting…', fErrKey: 'The password does not match ADMIN_KEY in the Apps Script.', fErrNet: 'Could not reach the script. Check the deployment is published for "Anyone".', fGoOrders: 'See it in the Orders tab',
      fTitle: 'Finances this month', fIn: 'Income (paid)', fPlans: 'Plans', fUp: 'Dish upgrades', fOther: 'Other', fPend: 'To collect', fOut: 'Expenses', fNet: 'Profit', fOrders: 'Income by order', fNone: 'No movements this month.', fExp: 'Expenses this month', fAdd: 'Record an expense', fDate: 'Date', fConcept: 'Concept', fCat: 'Category', fAmount: 'Amount (MXN)', fSave: 'Save expense', fDel: 'Delete', fType: 'Type', fPaid: 'Paid', fTest: 'TEST', fTools: 'Test order', fToolsP: 'Creates a fictitious paid order (two people and an upgrade) so you can see how the Google Sheet and this panel fill in. You can delete it afterwards.', fMake: 'Create test order', fClear: 'Delete test orders', fMade: 'Test order created: ', fCleared: 'Test orders deleted: ', fSaved: 'Expense saved.', fErrC: 'Enter the expense concept.', fErrA: 'Enter an amount above zero.', fNoData: 'Connect the Google Sheet to see the finances.', fCats: ['Ingredients', 'Packaging', 'Payroll', 'Delivery', 'Marketing', 'Utilities', 'Other'],
      dTitle: 'Generate a discount code', dHelp: 'Create a code and say how many times it can be used in total. Shopify applies it at checkout and stops accepting it when the uses run out.', dCode: 'Code', dGen: 'Suggest a code', dKind: 'Type', dPercent: 'Percentage (%)', dAmount: 'Fixed amount (MXN)', dValue: 'Value', dUses: 'Total uses', dEnds: 'Expires (optional)', dCreate: 'Create code', dList: 'Codes created', dUsed: 'Uses', dStatus: 'Status', dOff: 'Deactivate', dNone: 'No codes yet.', dDemo: 'Connect the Google Sheet (docs/setup-checklist.md) to create real codes.', dOk: 'Code created: ', dDone: 'Code deactivated.', dErrTok: 'Shopify is not connected: add the SHOPIFY_STORE and SHOPIFY_TOKEN properties in the Apps Script (see docs/setup-checklist.md).', dErrCode: 'The code needs 3 to 30 letters, numbers, hyphens or underscores.', dErrVal: 'Enter a valid value (percentage from 1 to 100).', dErrUses: 'Enter how many times it can be used (1 or more).', dErr: 'Could not complete: ', dActive: 'Active', dExpired: 'Used up or expired', dScheduled: 'Scheduled', dUnlimited: '—',
      orders: 'Orders this month', blocks: '4-week blocks', trials: 'Trial weeks (loose)', clients: 'New clients', sales: 'Sales', avg: 'Average ticket', plates: 'Dishes to cook', top: 'Most ordered dishes', mix: 'Block vs loose',
      perWeek: 'Orders per week', week: 'Week', month: 'Month', buffer: 'Buying buffer (%)', copy: 'Copy list', csv: 'Download CSV', print: 'Print', copied: 'List copied',
      forWhat: 'For', dishesWord: 'dishes', activeOrders: 'active orders', missing: 'No recipe (not in the list):', ingredient: 'Ingredient', qty: 'Buy', none: 'No active orders in this period.',
      history: 'Weekly history', hWeek: 'Week', hOrders: 'Active orders', hPlates: 'Dishes', hNew: 'New blocks', activeNow: 'Active blocks now', calc: 'Math', withWaste: 'with waste', recipesNote: 'Quantities per portion. Starting estimates: the chef adjusts them in the "Recetas" Google Sheet tab.', per: 'per portion', waste: 'waste',
      date: 'Date', order: 'Order', client: 'Client', plan: 'Plan', items: 'Dishes', total: 'Total', firstDelivery: '1st delivery', block: '4-week block', trial: 'Trial week',
      key: 'Admin password', keyHelp: 'It is the ADMIN_KEY you set in the Apps Script.', enter: 'Enter', badKey: 'Wrong password.', loading: 'Loading…', error: 'Could not load the data', lock: 'Sign out',
      noRecipes: 'No recipes yet.', cooking: 'To cook', buyList: 'See shopping list', thisWeek: 'This week', nextWeek: 'Next week' }
  };
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var MONTHS = { es: ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'], en: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'] };
  var money = function (v, lang) { try { return new Intl.NumberFormat(lang === 'en' ? 'en-US' : 'es-MX', { style: 'currency', currency: 'MXN', maximumFractionDigits: 0 }).format(v); } catch (e) { return '$' + Math.round(v); } };

  function mount(el) {
    var lang = el.getAttribute('data-lang') === 'en' ? 'en' : 'es', T = STR[lang], cutoff = +el.getAttribute('data-cutoff-hour') || 10;
    var endpoint = el.getAttribute('data-endpoint') || '', acid = el.getAttribute('data-acid') || '', atoken = el.getAttribute('data-atoken') || '', who = function () { return '&acid=' + encodeURIComponent(acid) + '&atoken=' + encodeURIComponent(atoken); };
    var recipes = normalizeRecipes(window.KX_RECIPES || { dishes: {} });
    var now = new Date();
    var adminKey = '', S = { showOrders: false, eday: '', fmsg: '', fbad: false, disc: null, discMsg: '', discBad: false, tab: 0, year: now.getFullYear(), month: now.getMonth(), mode: 'week', week: ymd(addDays(mondayOf(now), 7)), buffer: 5, data: null };
    try { var b = parseFloat(localStorage.getItem('kx-admin-buffer')); if (b >= 0 && b <= 50) S.buffer = b; } catch (e) {}
    var checksKey = function () { return 'kx-admin-checks:' + (S.mode === 'week' ? S.week : S.year + '-' + S.month); };
    var getChecks = function () { try { return JSON.parse(localStorage.getItem(checksKey()) || '{}'); } catch (e) { return {}; } };
    var setChecks = function (c) { try { localStorage.setItem(checksKey(), JSON.stringify(c)); } catch (e) {} };

    var period = function () { if (S.mode === 'week') return { from: S.week, to: S.week }; var w = weeksInMonth(S.year, S.month); return { from: w[0] || ymd(new Date(S.year, S.month, 1)), to: w[w.length - 1] || ymd(new Date(S.year, S.month, 28)) }; };
    var list = function () { var p = period(); return shopping(S.data.orders, recipes, { from: p.from, to: p.to, cutoff: cutoff, buffer: S.buffer }); };
    var weekLabel = function (m) { var a = parseYmd(m), b = addDays(a, 6); return a.getDate() + '–' + b.getDate() + ' ' + MONTHS[lang][b.getMonth()].slice(0, 3); };

    function viewSummary() {
      var t = monthTally(S.data.orders, S.data.clients, S.year, S.month, cutoff);
      var topMax = t.top.length ? t.top[0].n : 1, pb = t.orders ? Math.round((t.blocks / t.orders) * 100) : 0;
      var nextW = ymd(addDays(mondayOf(now), 7)), cook = shopping(S.data.orders, recipes, { from: nextW, to: nextW, cutoff: cutoff, buffer: 0 });
      var wk = Object.keys(t.perWeek).sort(), wkMax = Math.max.apply(null, wk.map(function (k) { return t.perWeek[k]; }).concat([1]));
      return '<div class="adm-nav"><button data-m="-1" aria-label="‹">‹</button><b>' + esc(MONTHS[lang][S.month] + ' ' + S.year) + '</b><button data-m="1" aria-label="›">›</button></div>' +
        '<div class="adm-kpis">' +
        '<button type="button" class="adm-kpi adm-kpi--btn' + (S.showOrders ? ' is-on' : '') + '" data-kpi="orders" data-kpi-orders aria-expanded="' + !!S.showOrders + '"><span>' + esc(T.orders) + ' · ' + T.oSee + '</span><b>' + esc(monthOrderCount()) + '</b></button>' + kpi(T.blocks, t.blocks, 'blocks') + kpi(T.trials, t.trials, 'trials') + kpi(T.clients, t.newClients, 'clients') +
        kpi(T.activeNow, activeBlocks(S.data.orders, cutoff, ymd(mondayOf(now))), 'active') + kpi(T.sales, money(t.revenue, lang), 'sales') + kpi(T.avg, money(t.avg, lang), 'avg') + '</div>' + (S.showOrders ? monthOrders() : '') +
        '<div class="adm-grid"><section class="adm-card"><h3>' + T.mix + '</h3><div class="adm-bar"><i style="width:' + pb + '%"></i></div><p class="adm-muted">' + t.blocks + ' ' + esc(T.blocks.toLowerCase()) + ' · ' + t.trials + ' ' + esc(T.trials.toLowerCase()) + '</p>' +
        '<h3>' + T.perWeek + '</h3><div class="adm-spark">' + wk.map(function (k) { return '<span title="' + esc(weekLabel(k)) + '"><i style="height:' + Math.round((t.perWeek[k] / wkMax) * 100) + '%"></i><em>' + t.perWeek[k] + '</em></span>'; }).join('') + '</div></section>' +
        '<section class="adm-card"><h3>' + T.top + '</h3>' + (t.top.length ? t.top.slice(0, 8).map(function (d) { return '<div class="adm-row"><span>' + esc(d.title) + '</span><b>' + d.n + '</b><div class="adm-bar sm"><i style="width:' + Math.round((d.n / topMax) * 100) + '%"></i></div></div>'; }).join('') : '<p class="adm-muted">' + T.none + '</p>') + '</section>' +
        '<section class="adm-card adm-hist"><h3>' + T.history + '</h3><table><thead><tr><th>' + T.hWeek + '</th><th>' + T.hOrders + '</th><th>' + T.hPlates + '</th><th>' + T.hNew + '</th></tr></thead><tbody>' + weeklyHistory(S.data.orders, cutoff, ymd(addDays(mondayOf(now), -49)), 12).reverse().map(function (h) { return '<tr' + (h.week === ymd(mondayOf(now)) ? ' class="now"' : '') + '><td>' + esc(weekLabel(h.week)) + '</td><td>' + h.orders + '</td><td>' + h.plates + '</td><td>' + h.newBlocks + '</td></tr>'; }).join('') + '</tbody></table></section>' +
        '<section class="adm-card adm-cta"><h3>' + T.cooking + ' · ' + T.nextWeek + '</h3><p class="adm-big">' + cook.plates + ' <small>' + T.dishesWord + '</small></p><p class="adm-muted">' + cook.orders + ' ' + T.activeOrders + '</p><button class="adm-btn" data-go="1" data-week="' + nextW + '">' + T.buyList + '</button></section></div>';
    }
    function kpi(label, val, id) { return '<div class="adm-kpi" data-kpi="' + id + '"><span>' + esc(label) + '</span><b>' + esc(val) + '</b></div>'; }

    function viewShopping() {
      var r = list(), checks = getChecks(), p = period();
      var head = '<div class="adm-toolbar"><div class="adm-seg" role="group"><button data-mode="week" aria-pressed="' + (S.mode === 'week') + '">' + T.week + '</button><button data-mode="month" aria-pressed="' + (S.mode === 'month') + '">' + T.month + '</button></div>' +
        '<div class="adm-nav">' + (S.mode === 'week' ? '<button data-w="-1">‹</button><b>' + esc(weekLabel(S.week)) + '</b><button data-w="1">›</button>' : '<button data-m="-1">‹</button><b>' + esc(MONTHS[lang][S.month] + ' ' + S.year) + '</b><button data-m="1">›</button>') + '</div>' +
        '<label class="adm-buffer">' + T.buffer + ' <input type="number" min="0" max="50" step="1" value="' + S.buffer + '" data-buffer></label></div>' +
        '<p class="adm-sum"><b>' + r.plates + '</b> ' + T.dishesWord + ' · <b>' + r.orders + '</b> ' + T.activeOrders + '</p>';
      if (!r.rows.length) return head + '<p class="adm-empty">' + T.none + '</p>' + missingHtml(r);
      var out = head, cat = '';
      r.rows.forEach(function (row) {
        if (row.cat !== cat) { if (cat) out += '</ul>'; cat = row.cat; out += '<h3 class="adm-cat">' + esc(CAT_NAME[lang][cat] || cat) + '</h3><ul class="adm-list">'; }
        var q = fmtQty(row.buy, row.unit), dishes = Object.keys(row.dishes).map(function (d) { return d + ' ×' + row.dishes[d]; }).join(' · ');
        var fq = function (v) { var x = fmtQty(v, row.unit); return x.n + ' ' + x.u; };
        var calc = T.calc + ': ' + fq(row.net) + (row.gross > row.net + 0.5 ? ' → ' + T.withWaste + ' ' + fq(row.gross) : '') + ' → +' + S.buffer + '% = ' + fq(row.gross * (1 + S.buffer / 100));
        out += '<li class="' + (checks[row.key] ? 'done' : '') + '"><label><input type="checkbox" data-check="' + esc(row.key) + '"' + (checks[row.key] ? ' checked' : '') + '><span class="adm-name">' + esc(row.name) + '<small>' + esc(dishes) + '</small><small class="adm-calc">' + esc(calc) + '</small></span><span class="adm-qty" data-qty="' + esc(row.key) + '"><b>' + esc(q.n) + '</b> ' + esc(q.u) + '</span></label></li>';
      });
      out += '</ul>' + missingHtml(r) + '<div class="adm-actions"><button class="adm-btn" data-act="copy">' + T.copy + '</button><button class="adm-btn" data-act="csv">' + T.csv + '</button><button class="adm-btn ghost" data-act="print">' + T.print + '</button></div>';
      return out;
    }
    function missingHtml(r) { var k = Object.keys(r.missing); return k.length ? '<p class="adm-warn">' + T.missing + ' ' + esc(k.map(function (d) { return d + ' (×' + r.missing[d] + ')'; }).join(', ')) + '</p>' : ''; }

    function viewRecipes() {
      var rl = recipeList(recipes); if (!rl.length) return '<p class="adm-empty">' + T.noRecipes + '</p>';
      return '<p class="adm-muted">' + T.recipesNote + '</p><div class="adm-recipes">' + rl.map(function (r) {
        var grams = r.ing.reduce(function (a, g) { return a + (g.unit === 'g' || g.unit === 'ml' ? g.qty : 0); }, 0);
        return '<section class="adm-card"><h3>' + esc(r.title) + ' <small>' + Math.round(grams) + ' g/ml ' + T.per + '</small></h3><table><tbody>' + r.ing.map(function (g) { return '<tr><td>' + esc(g.name) + '</td><td>' + esc(g.qty) + ' ' + esc(g.unit === 'u' ? 'pz' : g.unit) + '</td><td class="adm-muted">' + (g.waste ? T.waste + ' ' + g.waste + '%' : '') + '</td></tr>'; }).join('') + '</tbody></table></section>';
      }).join('') + '</div>';
    }
    function orderCards(rows) {
      if (!rows.length) return '<p class="adm-empty">' + T.none + '</p>';
      var dn = T.eDays;
      var weeks = function (o) {
        if (!o.weeks) return '';
        return '<ul class="adm-wk">' + o.weeks.map(function (w) {
          var parts = (w.slots || []).map(function (d, i) { return d ? '<span><b>' + dn[i] + '</b> ' + esc(d) + '</span>' : ''; }).filter(Boolean);
          var m = parseYmd(w.week), lab = m.getDate() + ' ' + MONTHS[lang][m.getMonth()].slice(0, 3);
          return '<li><em>' + lab + '</em> ' + (parts.length ? parts.join('') : '<span class="adm-muted">' + T.oNoDish + '</span>') + (w.src === 'automática' ? ' <small class="adm-muted">(' + T.eAuto + ')</small>' : '') + '</li>';
        }).join('') + '</ul>' + (o.paused && o.paused.length ? '<p class="adm-muted">' + T.oPaused + ': ' + o.paused.join(', ') + '</p>' : '');
      };
      var cards = function (o, openIt) {
        var d = new Date(o.date), who = o.para || o.holder || o.customer;
        return '<article class="adm-card adm-order">' +
          '<header><b class="adm-order__who">' + esc(who) + '</b>' + (o.para ? ' <small>(' + T.eHolder + ': ' + esc(o.holder || '') + ')</small>' : '') + '<span class="adm-order__meta">' + esc(o.name || o.id) + ' · ' + d.getDate() + ' ' + MONTHS[lang][d.getMonth()].slice(0, 3) + ' · ' + (o.plan === 'block' ? T.block : T.trial) + ' · ' + money(o.total, lang) + ' · ' + (o.paid ? T.oPaid : T.oUnpaid) + '</span></header>' +
          '<p class="adm-order__c"><span>' + T.oContact + '</span> ' + esc([o.email, o.phone].filter(Boolean).join(' · ') || '—') + '</p>' +
          '<p class="adm-order__c"><span>' + T.eAddr + '</span> ' + esc(o.address || '—') + '</p>' +
          (o.notes ? '<p class="adm-warn adm-order__c"><span>' + T.eNotes + '</span> ' + esc(o.notes) + '</p>' : '') +
          (o.allergies ? '<p class="adm-warn adm-order__c"><span>' + T.eAllergy + '</span> ' + esc(o.allergies) + '</p>' : '') +
          '<p class="adm-order__c"><span>' + T.items + '</span> ' + esc((o.items || []).map(function (x) { return x.qty + '× ' + x.title; }).join(' · ') || '—') + '</p>' +
          '<details' + (openIt ? ' open' : '') + '><summary>' + T.oWeekly + '</summary>' + weeks(o) + '</details></article>';
      };
      var groups = [], idx = {};
      rows.forEach(function (o) { var k = o.name || o.id; if (idx[k] === undefined) { idx[k] = groups.length; groups.push([]); } groups[idx[k]].push(o); });
      return '<div class="adm-orders" data-orders-list>' + groups.map(function (g, gi) {
        if (g.length === 1) return cards(g[0], gi === 0);
        var tot = g.reduce(function (a, x) { return a + (x.total || 0); }, 0);
        return '<section class="adm-ordergroup"><h4>' + esc(g[0].name || g[0].id) + ' <small>' + g.length + ' ' + T.oPeople + ' · ' + money(tot, lang) + '</small></h4>' + g.map(function (o) { return cards(o, gi === 0); }).join('') + '</section>';
      }).join('') + '</div>';
    }
    function viewOrders() { return orderCards(S.data.orders.slice(0, 200)); }
    var monthOrderCount = function () {
      var key = S.year + '-' + String(S.month + 1).padStart(2, '0'), seen = {};
      S.data.orders.forEach(function (o) { if (String(o.date).slice(0, 7) === key) seen[o.name || o.id] = 1; });
      return Object.keys(seen).length;
    };
    var monthOrders = function () {
      var key = S.year + '-' + String(S.month + 1).padStart(2, '0'), rows = S.data.orders.filter(function (o) { return String(o.date).slice(0, 7) === key; });
      return '<section class="adm-card" data-month-orders><h3>' + T.oMonthTitle + ' · ' + esc(MONTHS[lang][S.month] + ' ' + S.year) + ' <small>' + monthOrderCount() + '</small></h3>' + orderCards(rows) + '</section>';
    };

    function viewDiscounts() {
      var f = '<section class="adm-card"><h3>' + T.dTitle + '</h3><p class="adm-muted">' + T.dHelp + '</p>' +
        '<form class="adm-form" data-discform><label>' + T.dCode + '<span class="adm-inline"><input name="code" maxlength="30" autocomplete="off" required value="' + esc(S.prefillCode || '') + '" style="text-transform:uppercase"><button class="adm-btn ghost" type="button" data-dgen>' + T.dGen + '</button></span></label>' +
        '<label>' + T.dKind + '<select name="kind"><option value="percent">' + T.dPercent + '</option><option value="amount">' + T.dAmount + '</option></select></label>' +
        '<label>' + T.dValue + '<input name="value" type="number" min="1" step="1" required></label>' +
        '<label>' + T.dUses + '<input name="uses" type="number" min="1" step="1" required></label>' +
        '<label>' + T.dEnds + '<input name="ends" type="date"></label>' +
        '<button class="adm-btn" type="submit">' + T.dCreate + '</button></form>' +
        '<p class="' + (S.discBad ? 'adm-warn' : 'adm-muted') + '" data-discmsg role="status"' + (S.discMsg ? '' : ' hidden') + '>' + esc(S.discMsg) + '</p></section>';
      if (!endpoint) return '<p class="adm-demo">' + T.dDemo + '</p>' + f;
      var rows = (S.disc || []);
      var tab = rows.length ? '<div class="adm-tablewrap"><table class="adm-table" data-disctable><thead><tr><th>' + T.dCode + '</th><th>' + T.dValue + '</th><th>' + T.dUsed + '</th><th>' + T.dStatus + '</th><th></th></tr></thead><tbody>' + rows.map(function (d) {
        var st = d.status === 'ACTIVE' ? T.dActive : d.status === 'SCHEDULED' ? T.dScheduled : T.dExpired;
        return '<tr><td><b>' + esc(d.code) + '</b></td><td>' + (d.kind === 'percent' ? d.value + ' %' : money(d.value, lang)) + '</td><td>' + d.uses + ' / ' + (d.limit || T.dUnlimited) + '</td><td>' + st + '</td><td>' + (d.status === 'ACTIVE' ? '<button class="adm-btn ghost" data-doff="' + esc(d.id) + '">' + T.dOff + '</button>' : '') + '</td></tr>';
      }).join('') + '</tbody></table></div>' : '<p class="adm-empty">' + (S.disc ? T.dNone : T.loading) + '</p>';
      return f + '<h3 class="adm-cat">' + T.dList + '</h3>' + tab;
    }
    var dErr = function (j) { return j.error === 'no_token' ? T.dErrTok : j.error === 'bad_code' ? T.dErrCode : j.error === 'bad_value' ? T.dErrVal : j.error === 'bad_uses' ? T.dErrUses : T.dErr + (j.detail || j.error || ''); };
    var dCall = function (params, cb) {
      var q = Object.keys(params).map(function (k) { return k + '=' + encodeURIComponent(params[k]); }).join('&');
      fetch(endpoint + (endpoint.indexOf('?') > -1 ? '&' : '?') + 'key=' + encodeURIComponent(adminKey) + who() + '&' + q).then(function (r) { return r.json(); }).then(cb).catch(function () { cb({ ok: false, error: 'net', detail: T.error }); });
    };
    var dLoad = function () { if (!endpoint) return; dCall({ action: 'discounts' }, function (j) { if (j.ok) S.disc = j.discounts || []; else { S.disc = []; S.discMsg = dErr(j); S.discBad = true; } if (S.tab === 4) render(); }); };
    function viewFinance() {
      var F = S.data && S.data.finance; if (!F) return '<p class="adm-demo">' + T.fNoData + '</p>';
      var key = S.year + '-' + String(S.month + 1).padStart(2, '0'), inMonth = function (d) { return String(d).slice(0, 7) === key; };
      var os = F.orders.filter(function (o) { return inMonth(o.date); }), ex = F.expenses.filter(function (x) { return inMonth(x.date); });
      var sum = function (a, f) { return a.reduce(function (t, o) { return t + f(o); }, 0); };
      var paid = os.filter(function (o) { return o.paid; }), income = sum(paid, function (o) { return o.total; }), up = sum(paid.filter(function (o) { return o.kind === 'upgrade'; }), function (o) { return o.total; }), plans = sum(paid.filter(function (o) { return o.kind === 'plan'; }), function (o) { return o.total; });
      var pend = sum(os.filter(function (o) { return !o.paid; }), function (o) { return o.total; }), out = sum(ex, function (x) { return x.amount; });
      var kindName = { plan: T.fPlans, upgrade: T.fUp, other: T.fOther };
      var head = '<div class="adm-nav"><button data-m="-1" aria-label="‹">‹</button><b>' + esc(MONTHS[lang][S.month] + ' ' + S.year) + '</b><button data-m="1" aria-label="›">›</button></div>' +
        '<div class="adm-kpis" data-fin-kpis>' + kpi(T.fIn, money(income, lang), 'fin-in') + kpi(T.fPlans, money(plans, lang), 'fin-plans') + kpi(T.fUp, money(up, lang), 'fin-up') + kpi(T.fPend, money(pend, lang), 'fin-pend') + kpi(T.fOut, money(out, lang), 'fin-out') + kpi(T.fNet, money(income - out, lang), 'fin-net') + '</div>';
      var msg = '<p class="' + (S.fbad ? 'adm-warn' : 'adm-muted') + '" data-fmsg role="status"' + (S.fmsg ? '' : ' hidden') + '>' + esc(S.fmsg) + '</p>';
      var orders = os.length ? '<div class="adm-tablewrap"><table class="adm-table" data-fin-orders><thead><tr><th>' + T.date + '</th><th>' + T.order + '</th><th>' + T.client + '</th><th>' + T.fType + '</th><th>' + T.total + '</th><th>' + T.fPaid + '</th></tr></thead><tbody>' + os.map(function (o) {
        var d = new Date(o.date); return '<tr><td>' + d.getDate() + ' ' + MONTHS[lang][d.getMonth()].slice(0, 3) + '</td><td>' + esc(o.name) + (o.test ? ' <small class="adm-warn">' + T.fTest + '</small>' : '') + '</td><td>' + esc(o.para ? o.customer + ' · ' + o.para : o.customer) + '</td><td>' + esc(kindName[o.kind] || o.kind) + '</td><td>' + money(o.total, lang) + '</td><td>' + (o.paid ? '✓' : '—') + '</td></tr>'; }).join('') + '</tbody></table></div>' : '<p class="adm-empty">' + T.fNone + '</p>';
      var exps = ex.length ? '<div class="adm-tablewrap"><table class="adm-table" data-fin-exp><thead><tr><th>' + T.fDate + '</th><th>' + T.fConcept + '</th><th>' + T.fCat + '</th><th>' + T.fAmount + '</th><th></th></tr></thead><tbody>' + ex.map(function (x) {
        return '<tr><td>' + esc(x.date) + '</td><td>' + esc(x.concept) + '</td><td>' + esc(x.cat) + '</td><td>' + money(x.amount, lang) + '</td><td><button class="adm-btn ghost" data-expdel="' + esc(x.id) + '">' + T.fDel + '</button></td></tr>'; }).join('') + '</tbody></table></div>' : '<p class="adm-empty">' + T.fNone + '</p>';
      var form = '<section class="adm-card"><h3>' + T.fAdd + '</h3><form class="adm-form" data-expform><label>' + T.fDate + '<input name="date" type="date" value="' + ymd(now) + '"></label><label>' + T.fConcept + '<input name="concept" maxlength="120" required></label>' +
        '<label>' + T.fCat + '<select name="cat">' + T.fCats.map(function (c) { return '<option>' + esc(c) + '</option>'; }).join('') + '</select></label><label>' + T.fAmount + '<input name="amount" type="number" min="1" step="0.01" required></label><button class="adm-btn" type="submit">' + T.fSave + '</button></form></section>';
      var tools = endpoint ? '<section class="adm-card"><h3>' + T.fTools + '</h3><p class="adm-muted">' + T.fToolsP + '</p><div class="adm-inline"><button class="adm-btn" data-sample="new">' + T.fMake + '</button><button class="adm-btn ghost" data-sample="clear">' + T.fClear + '</button></div><p class="' + (S.fbad ? 'adm-warn' : 'adm-muted') + '" data-tools-msg role="status"' + (S.fmsg ? '' : ' hidden') + '>' + esc(S.fmsg) + '</p></section>' : '';
      return head + msg + '<h3 class="adm-cat">' + T.fOrders + '</h3>' + orders + '<h3 class="adm-cat">' + T.fExp + '</h3>' + exps + '<div class="adm-grid" style="margin-top:14px">' + form + tools + '</div>';
    }
    function viewDeliveries() {
      if (!S.data.orders.some(function (o) { return o.weeks; })) return '<p class="adm-demo">' + (S.data.demo === false ? T.eEmpty : T.eDemo) + '</p>';
      var by = deliveriesByDate(S.data.orders), key = S.year + '-' + String(S.month + 1).padStart(2, '0');
      var first = new Date(S.year, S.month, 1), lead = (first.getDay() + 6) % 7, days = new Date(S.year, S.month + 1, 0).getDate(), today = ymd(now);
      if (!S.eday || S.eday.slice(0, 7) !== key) { var cand = Object.keys(by).filter(function (k) { return k.slice(0, 7) === key; }).sort(); S.eday = (cand.indexOf(today) > -1 ? today : (cand.filter(function (k) { return k >= today; })[0] || cand[0])) || key + '-01'; }
      var cal = '<div class="adm-cal" data-cal>' + T.eDays.map(function (d) { return '<b>' + d + '</b>'; }).join('');
      for (var i = 0; i < lead; i++) cal += '<span></span>';
      for (var d = 1; d <= days; d++) {
        var k = key + '-' + String(d).padStart(2, '0'), list = by[k] || [], stops = {}; list.forEach(function (x) { stops[x.address + '|' + x.who] = 1; });
        cal += '<button type="button" class="adm-day' + (k === S.eday ? ' is-sel' : '') + (k === today ? ' is-today' : '') + '" data-eday="' + k + '"' + (list.length ? ' data-has="' + list.length + '"' : '') + '><span>' + d + '</span>' + (list.length ? '<i class="adm-dot" title="' + list.length + ' ' + T.eMeals + '"></i><em>' + list.length + '</em>' : '') + '</button>';
      }
      cal += '</div>';
      var list2 = (by[S.eday] || []).slice().sort(function (a, b) { return (a.address + a.who).localeCompare(b.address + b.who); });
      var dd = parseYmd(S.eday), title = T.eDays[(dd.getDay() + 6) % 7] + ' ' + dd.getDate() + ' ' + MONTHS[lang][dd.getMonth()];
      var cook = {}; list2.forEach(function (x) { cook[x.dish] = (cook[x.dish] || 0) + 1; });
      var groups = {}; list2.forEach(function (x) { var g = x.address + '|' + x.who; (groups[g] = groups[g] || { x: x, dishes: [] }).dishes.push(x); });
      var stopsHtml = Object.keys(groups).map(function (g) {
        var G = groups[g], x = G.x;
        return '<li class="adm-stop"><div class="adm-stop__h"><b>' + esc(x.who) + '</b>' + (x.who !== x.holder ? ' <small>(' + T.eHolder + ': ' + esc(x.holder) + ')</small>' : '') + '</div>' +
          '<p><span>' + T.eAddr + '</span> ' + esc(x.address || '—') + '</p><p><span>' + T.ePhone + '</span> ' + esc(x.phone || '—') + '</p>' +
          '<p class="adm-stop__dish">' + G.dishes.map(function (z) { return esc(z.dish); }).join(' · ') + '</p>' +
          (x.notes ? '<p class="adm-warn"><span>' + T.eNotes + '</span> ' + esc(x.notes) + '</p>' : '') +
          (x.allergies ? '<p class="adm-warn"><span>' + T.eAllergy + '</span> ' + esc(x.allergies) + '</p>' : '') + (x.dislikes ? '<p class="adm-muted"><span>' + T.eDislike + '</span> ' + esc(x.dislikes) + '</p>' : '') + '<small class="adm-muted">' + esc(x.order) + (x.src === 'automática' ? ' · ' + T.eAuto : '') + '</small></li>';
      }).join('');
      var detail = '<section class="adm-card" data-eday-detail><h3>' + esc(title) + ' <small>' + list2.length + ' ' + T.eMeals + ' · ' + Object.keys(groups).length + ' ' + T.eStops + '</small></h3>' +
        (list2.length ? '<ul class="adm-stops">' + stopsHtml + '</ul><h4 class="adm-cat">' + T.eCook + '</h4><p>' + Object.keys(cook).map(function (t) { return esc(t) + ' ×' + cook[t]; }).join(' · ') + '</p>' : '<p class="adm-empty">' + T.eNone + '</p>') + '</section>';
      return '<div class="adm-nav"><button data-m="-1" aria-label="‹">‹</button><b>' + esc(MONTHS[lang][S.month] + ' ' + S.year) + '</b><button data-m="1" aria-label="›">›</button></div>' + cal + detail;
    }
    function viewLeads() {
      var L = S.data && S.data.leads; if (!L) return '<p class="adm-demo">' + T.lDemo + '</p>';
      if (!L.length) return '<p class="adm-empty">' + T.lNone + '</p>';
      var kinds = {}; L.forEach(function (x) { kinds[x.kind] = (kinds[x.kind] || 0) + 1; });
      var fk = S.leadF && kinds[S.leadF] ? S.leadF : '';
      var chips = '<div class="adm-chips" role="group" data-lead-filters><button type="button" class="' + (!fk ? 'is-on' : '') + '" data-lead-f="">' + T.lAll + ' (' + L.length + ')</button>' + Object.keys(kinds).map(function (k) { var open = L.filter(function (x) { return x.kind === k && x.status === 'Nueva'; }).length; return '<button type="button" class="' + (fk === k ? 'is-on' : '') + '" data-lead-f="' + esc(k) + '">' + esc(T.lKinds[k] || k) + ' (' + kinds[k] + (open ? ' · ' + open + ' ' + T.lNew : '') + ')</button>'; }).join('') + '</div>';
      return chips + '<div class="adm-orders" data-leads>' + L.filter(function (x) { return !fk || x.kind === fk; }).map(function (x) {
        var d = new Date(x.date), digits = String(x.phone || '').replace(/\D/g, ''), wa = digits ? 'https://wa.me/' + (digits.length === 10 ? '52' + digits : digits) : '';
        return '<article class="adm-card adm-lead" data-lead-id="' + esc(x.id) + '"><header><b class="adm-order__who">' + esc(x.name) + '</b> <span class="adm-lead__kind">' + esc(T.lKinds[x.kind] || x.kind) + '</span><span class="adm-order__meta">' + d.getDate() + ' ' + MONTHS[lang][d.getMonth()].slice(0, 3) + '</span></header>' +
          '<p class="adm-order__c"><a href="mailto:' + esc(x.email) + '">' + esc(x.email) + '</a>' + (x.phone ? ' · ' + esc(x.phone) : '') + (wa ? ' · <a href="' + wa + '" target="_blank" rel="noopener">' + T.lWa + '</a>' : '') + '</p>' +
          (x.detail ? '<p class="adm-lead__detail">' + esc(x.detail).replace(/\n/g, '<br>') + '</p>' : '') +
          '<div class="adm-inline"><select data-lead-state="' + esc(x.id) + '">' + T.lStates.map(function (st) { return '<option' + (st === x.status ? ' selected' : '') + '>' + st + '</option>'; }).join('') + '</select>' + (x.kind === 'embajador' ? '<button class="adm-btn ghost" data-lead-code="' + esc(x.name) + '">' + T.lMakeCode + '</button>' : '') + '</div></article>';
      }).join('') + '</div>';
    }
    var cLoad = function () { dCall({ action: 'circle_data' }, function (j) { if (j.ok) S.circle = j; else S.cMsg = j.error === 'forbidden' ? T.fErrKey : T.cT.err; if (S.tab >= 8) render(); }); };
    var cCall = function (params) { dCall(params, function (j) { if (j.ok) { S.circle = j; S.cMsg = T.cT.saved; S.cEdit = null; S.dirEdit = null; } else S.cMsg = T.cT.err; render(); }); };
    var SPORTS_A = ['padel', 'tenis', 'ciclismo', 'basketball', 'running', 'funcional'];
    var inp = function (n, v, t, ph) { return '<label class="adm-f"><span>' + esc(T.cT[n] || n) + '</span><input name="' + n + '" type="' + (t || 'text') + '" value="' + esc(v == null ? '' : v) + '"' + (ph ? ' placeholder="' + esc(ph) + '"' : '') + '></label>'; };
    var chip = function (txt, cls) { return '<span class="adm-chipx ' + (cls || '') + '">' + esc(txt) + '</span>'; };
    function viewClasses() {
      var D = S.circle, C = T.cT; if (!D) return '<p class="adm-muted">' + C.load + '</p>';
      var e = S.cEdit || { sport: 'padel', cap: 12, min: 6, price: 600, limit: 24, time: '09:00' };
      var form = '<form class="adm-card adm-cform" data-class-form><h3>' + (S.cEdit ? C.edit : C.newc) + '</h3><input type="hidden" name="ckey" value="' + esc(e.key || '') + '"><div class="adm-grid"><label class="adm-f"><span>' + C.sport + '</span><select name="sport">' + SPORTS_A.map(function (s) { return '<option' + (s === e.sport ? ' selected' : '') + '>' + s + '</option>'; }).join('') + '</select></label>' + inp('title', e.title) + inp('coach', e.coach) + inp('date', e.date, 'date') + inp('time', e.time, 'time') + inp('venue', e.venue) + inp('cap', e.cap, 'number') + inp('min', e.min, 'number') + inp('price', e.price, 'number') + inp('limit', e.limit, 'number') + '</div><label class="adm-f"><span>' + (C.desc || 'Descripción') + '</span><textarea name="desc" rows="3" maxlength="600">' + esc(e.desc || '') + '</textarea></label><button class="adm-btn" type="submit" data-c-save>' + C.save + '</button></form>';
      var list = D.classes.slice().sort(function (x, y) { return (x.date + x.time) < (y.date + y.time) ? -1 : 1; }).map(function (c) {
        var rs = D.reservas.filter(function (r) { return r.cls === c.key; });
        var cls = c.status === 'Confirmada' ? 'is-ok' : (c.status === 'Cancelada' || c.status === 'Archivada' ? 'is-bad' : 'is-wait');
        return '<article class="adm-card adm-class"><header><b>' + esc(c.title) + '</b> ' + chip(c.status, cls) + '<span class="adm-order__meta">' + esc(c.date + ' ' + c.time + ' · ' + c.venue) + '</span></header>'
          + '<p class="adm-muted">' + esc(c.coach) + ' · ' + c.taken + ' / ' + c.cap + ' ' + C.seats + ' · ' + C.min + ': ' + c.min + ' · ' + (c.price ? '$' + c.price : '—') + '</p>'
          + (rs.length ? '<table class="adm-tbl"><tbody>' + rs.map(function (r) { return '<tr><td>' + esc(r.name) + '<br><small>' + esc(r.email) + (r.phone ? ' · ' + esc(r.phone) : '') + '</small></td><td>' + r.seats + '</td><td><select data-res-status="' + esc(r.id) + '">' + ['Pendiente', 'Confirmada', 'En espera', 'Cancelada'].map(function (s) { return '<option' + (s === r.status ? ' selected' : '') + '>' + s + '</option>'; }).join('') + '</select></td><td>' + (r.rsvp === 'Sí' ? chip('RSVP ✓', 'is-ok') : chip('RSVP —', '')) + '</td><td><select data-res-paid="' + esc(r.id) + '">' + ['—', 'Pendiente', 'Pagado'].map(function (s) { return '<option' + (s === r.paid ? ' selected' : '') + '>' + s + '</option>'; }).join('') + '</select></td></tr>'; }).join('') + '</tbody></table>' : '<p class="adm-muted">' + C.nores + '</p>')
          + '<div class="adm-inline"><button class="adm-btn ghost" type="button" data-c-edit="' + esc(c.key) + '">' + C.edit + '</button>' + (c.status !== 'Cancelada' ? '<button class="adm-btn ghost" type="button" data-c-cancel="' + esc(c.key) + '">' + C.cancel + '</button>' : '') + '</div></article>';
      }).join('');
      return (S.cMsg ? '<p class="adm-muted" data-cmsg>' + esc(S.cMsg) + '</p>' : '') + '<p class="adm-muted">' + C.rule + ' <button class="adm-btn ghost" type="button" data-c-tick>' + C.tick + '</button></p>' + form + '<div class="adm-orders" data-classes>' + (list || '<p class="adm-empty">' + C.none + '</p>') + '</div>';
    }
    function viewCoupons() {
      var D = S.circle, C = T.cT; if (!D) return '<p class="adm-muted">' + C.load + '</p>';
      var res = S.cCheck ? '<p class="adm-check ' + (S.cCheck.valid ? 'is-ok' : 'is-bad') + '" data-cp-result><b>' + (S.cCheck.valid ? C.valid : C.invalid) + '</b>' + (S.cCheck.partner ? ' · ' + esc(S.cCheck.partner) : '') + (S.cCheck.expires ? ' · ' + C.expires + ' ' + esc(S.cCheck.expires) : '') + '</p>' : '';
      var rows = D.coupons.slice().reverse().map(function (c) { return '<tr><td><b>' + esc(c.code) + '</b></td><td>' + esc(c.partner) + '</td><td>' + esc(c.name || c.email) + '</td><td>' + esc(c.expires) + '</td><td>' + c.uses + ' ' + C.uses + '</td><td>' + chip(c.status, c.status === 'Activo' ? 'is-ok' : 'is-bad') + '</td><td><button class="adm-btn ghost" type="button" data-cp-redeem="' + esc(c.code) + '">' + C.redeem + '</button> <button class="adm-btn ghost" type="button" data-cp-revoke="' + esc(c.code) + '" data-undo="' + (c.status === 'Activo' ? '' : '1') + '">' + (c.status === 'Activo' ? C.revoke : C.restore) + '</button></td></tr>'; }).join('');
      return (S.cMsg ? '<p class="adm-muted">' + esc(S.cMsg) + '</p>' : '') + '<form class="adm-card adm-inline" data-cp-form><label class="adm-f"><span>' + C.code + '</span><input name="code" placeholder="KMAG-XXXXX"></label><button class="adm-btn" type="submit" data-cp-check>' + C.verify + '</button></form>' + res + (rows ? '<table class="adm-tbl" data-coupons><tbody>' + rows + '</tbody></table>' : '<p class="adm-empty">' + C.cnone + '</p>');
    }
    function viewDir() {
      var D = S.circle, C = T.cT; if (!D) return '<p class="adm-muted">' + C.load + '</p>';
      var tf = function (t, o) { return '<form class="adm-card adm-dirform" data-dir-form="' + t + '"><div class="adm-grid">' + (t === 'trainer' ? inp('name', o.name) + inp('role', o.role) + inp('zone', o.zone) + inp('email', o.email, 'email') + inp('phone', o.phone) : inp('name', o.name) + inp('zone', o.zone) + inp('address', o.address) + inp('contact', o.contact) + inp('email', o.email, 'email') + inp('phone', o.phone) + '<label class="adm-f"><span>' + C.pickup + '</span><select name="pickup"><option>Sí</option><option' + (o.pickup === 'No' ? ' selected' : '') + '>No</option></select></label>') + '<label class="adm-f"><span>' + C.active + '</span><select name="active"><option>Sí</option><option' + (o.active === 'No' ? ' selected' : '') + '>No</option></select></label></div><button class="adm-btn" type="submit" data-dir-save="' + t + '">' + C.save + '</button>' + (o.name ? ' <button class="adm-btn ghost" type="button" data-dir-del="' + esc(o.name) + '" data-dir-tab="' + t + '">' + C.del + '</button>' : '') + '</form>'; };
      var ed = S.dirEdit || {};
      var trs = D.trainers.map(function (t) { return '<li><b>' + esc(t.name) + '</b> · ' + esc(t.role) + ' · ' + esc(t.zone) + ' · ' + esc(t.email || '—') + ' ' + (t.active === 'No' ? chip('No', 'is-bad') : '') + ' <button class="adm-btn ghost" type="button" data-dir-edit="trainer" data-dir-name="' + esc(t.name) + '">' + C.edit + '</button></li>'; }).join('');
      var gys = D.gyms.map(function (g) { return '<li><b>' + esc(g.name) + '</b> · ' + esc(g.zone) + ' · ' + esc(g.email || '—') + ' ' + (g.pickup === 'No' ? chip('—', '') : chip(C.pickup, 'is-ok')) + ' <button class="adm-btn ghost" type="button" data-dir-edit="gym" data-dir-name="' + esc(g.name) + '">' + C.edit + '</button></li>'; }).join('');
      return (S.cMsg ? '<p class="adm-muted">' + esc(S.cMsg) + '</p>' : '') + '<p class="adm-muted">' + C.dirnote + '</p><h3>' + C.trainers + '</h3><ul class="adm-dir" data-trainers>' + (trs || '') + '</ul>' + tf('trainer', ed.tab === 'trainer' ? ed.o : {}) + '<h3>' + C.gyms + '</h3><ul class="adm-dir" data-gyms>' + (gys || '') + '</ul>' + tf('gym', ed.tab === 'gym' ? ed.o : {});
    }
    var fCall = function (params, cb) { dCall(params, cb); };
    function render() {
      var banner = (S.data.demo ? '<p class="adm-demo">' + T.demo + '</p>' : '') + (S.loadErr ? '<p class="adm-warn" data-load-err>' + T.errReload + ' <button class="adm-btn ghost" type="button" data-retry>' + T.retry + '</button></p>' : '');
      var body = [viewSummary, viewShopping, viewRecipes, viewOrders, viewDiscounts, viewFinance, viewDeliveries, viewLeads, viewClasses, viewCoupons, viewDir][S.tab]();
      el.innerHTML = '<header class="adm-head"><h1>' + T.title + '</h1><div class="adm-tabs" role="tablist">' + T.tabs.map(function (n, i) { return '<button role="tab" aria-selected="' + (S.tab === i) + '" data-tab="' + i + '">' + n + '</button>'; }).join('') + '</div></header>' + banner + '<div class="adm-body">' + body + '</div>';
    }

    el.addEventListener('click', function (e) {
      var lf = e.target.closest && e.target.closest('[data-lead-f]'); if (lf) { S.leadF = lf.getAttribute('data-lead-f'); render(); return; }
      var t = e.target.closest('button'); if (!t) return;
      if (t.hasAttribute('data-tab')) { S.tab = +t.getAttribute('data-tab'); render(); if (S.tab === 4 && S.disc === null) dLoad(); if (S.tab >= 8 && !S.circle) cLoad(); S.cMsg = ''; return; }
      if (t.hasAttribute('data-dgen')) { var cf = el.querySelector('[data-discform] [name=code]'), w = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', c2 = 'KUL'; for (var gi = 0; gi < 5; gi++) c2 += w.charAt(Math.floor(Math.random() * w.length)); cf.value = c2; return; }
      if (t.hasAttribute('data-lead-code')) { var nm = String(t.getAttribute('data-lead-code')).toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z0-9]/g, '').slice(0, 12); S.prefillCode = nm || 'EMBAJADOR'; S.tab = 4; render(); if (S.disc === null) dLoad(); return; }
      if (t.hasAttribute('data-retry')) { load(adminKey, true); return; }
      var fv = function (form, n) { var x = form.querySelector('[name="' + n + '"]'); return x ? x.value : ''; };
      if (t.hasAttribute('data-c-save')) { e.preventDefault(); var cf2 = el.querySelector('[data-class-form]'); if (!fv(cf2, 'title') || !fv(cf2, 'date')) { S.cMsg = T.cT.err; render(); return; } var q = { action: 'circle_class_save' }; ['ckey', 'sport', 'title', 'coach', 'date', 'time', 'venue', 'cap', 'min', 'price', 'limit', 'desc'].forEach(function (n) { q[n] = fv(cf2, n); }); if (S.cEdit) q.status = S.cEdit.status; cCall(q); return; }
      if (t.hasAttribute('data-c-edit')) { var k = t.getAttribute('data-c-edit'); S.cEdit = (S.circle.classes.filter(function (c) { return c.key === k; })[0]) || null; render(); var fm = el.querySelector('[data-class-form]'); if (fm && fm.scrollIntoView) fm.scrollIntoView({ block: 'center' }); return; }
      if (t.hasAttribute('data-c-cancel')) { if (window.confirm(T.cT.cancel + '?')) cCall({ action: 'circle_class_cancel', ckey: t.getAttribute('data-c-cancel') }); return; }
      if (t.hasAttribute('data-c-tick')) { cCall({ action: 'circle_tick' }); return; }
      if (t.hasAttribute('data-cp-check')) { e.preventDefault(); var code = (fv(el.querySelector('[data-cp-form]'), 'code') || '').trim(); if (code) dCall({ action: 'coupon_check', code: code }, function (j) { S.cCheck = j.ok ? j : { valid: false }; render(); }); return; }
      if (t.hasAttribute('data-cp-redeem')) { cCall({ action: 'circle_coupon_redeem', code: t.getAttribute('data-cp-redeem') }); return; }
      if (t.hasAttribute('data-cp-revoke')) { cCall({ action: 'circle_coupon_revoke', code: t.getAttribute('data-cp-revoke'), undo: t.getAttribute('data-undo') }); return; }
      if (t.hasAttribute('data-dir-edit')) { var tb = t.getAttribute('data-dir-edit'), nm2 = t.getAttribute('data-dir-name'), list = tb === 'trainer' ? S.circle.trainers : S.circle.gyms; S.dirEdit = { tab: tb, o: list.filter(function (x) { return x.name === nm2; })[0] || {} }; render(); return; }
      if (t.hasAttribute('data-dir-save')) { e.preventDefault(); var tb2 = t.getAttribute('data-dir-save'), df = el.querySelector('[data-dir-form="' + tb2 + '"]'); if (!fv(df, 'name')) { S.cMsg = T.cT.err; render(); return; } var q2 = { action: 'circle_dir_save', tab: tb2 }; ['name', 'role', 'zone', 'email', 'phone', 'address', 'contact', 'pickup', 'active'].forEach(function (n) { if (df.querySelector('[name="' + n + '"]')) q2[n] = fv(df, n); }); cCall(q2); return; }
      if (t.hasAttribute('data-dir-del')) { if (window.confirm(T.cT.del + '?')) cCall({ action: 'circle_dir_del', tab: t.getAttribute('data-dir-tab'), name: t.getAttribute('data-dir-del') }); return; }
      if (t.hasAttribute('data-kpi-orders')) { S.showOrders = !S.showOrders; render(); return; }
      if (t.hasAttribute('data-eday')) { S.eday = t.getAttribute('data-eday'); render(); return; }
      if (t.hasAttribute('data-expdel')) { fCall({ action: 'expense_del', id: t.getAttribute('data-expdel') }, function (j) { if (j.ok) S.data.finance.expenses = j.expenses; S.fmsg = j.ok ? '' : String(j.error); S.fbad = !j.ok; render(); }); return; }
      if (t.hasAttribute('data-sample')) {
        var mk = t.getAttribute('data-sample') === 'new', tm = el.querySelector('[data-tools-msg]');
        el.querySelectorAll('[data-sample]').forEach(function (b) { b.disabled = true; });
        if (tm) { tm.hidden = false; tm.className = 'adm-muted'; tm.textContent = mk ? T.fBusy : T.fBusyDel; }
        fCall({ action: mk ? 'sample_order' : 'sample_clear' }, function (j) { S.fmsg = j.ok ? (mk ? T.fMade + j.name : T.fCleared + j.removed) : (j.error === 'forbidden' ? T.fErrKey : j.error === 'net' ? T.fErrNet : String(j.error)); S.fbad = !j.ok; if (j.ok) { load(adminKey, true); } else render(); });
        return;
      }
      if (t.hasAttribute('data-doff')) { dCall({ action: 'discount_off', id: t.getAttribute('data-doff') }, function (j) { S.discMsg = j.ok ? T.dDone : dErr(j); S.discBad = !j.ok; S.disc = null; render(); dLoad(); }); return; }
      if (t.hasAttribute('data-m')) { var d = new Date(S.year, S.month + (+t.getAttribute('data-m')), 1); S.year = d.getFullYear(); S.month = d.getMonth(); render(); return; }
      if (t.hasAttribute('data-w')) { S.week = ymd(addDays(parseYmd(S.week), 7 * (+t.getAttribute('data-w')))); render(); return; }
      if (t.hasAttribute('data-mode')) { S.mode = t.getAttribute('data-mode'); render(); return; }
      if (t.hasAttribute('data-go')) { S.week = t.getAttribute('data-week'); S.mode = 'week'; S.tab = 1; render(); return; }
      if (t.hasAttribute('data-act')) exportList(t.getAttribute('data-act'));
      if (t.hasAttribute('data-lock')) { try { sessionStorage.removeItem('kx-admin-key'); } catch (x) {} location.reload(); }
    });
    el.addEventListener('submit', function (e) {
      var ef = e.target.closest('[data-expform]');
      if (ef) {
        e.preventDefault(); var g2 = function (n) { return ef.elements[n].value; };
        if (!g2('concept').trim()) { S.fmsg = T.fErrC; S.fbad = true; render(); return; }
        if (!(+g2('amount') > 0)) { S.fmsg = T.fErrA; S.fbad = true; render(); return; }
        fCall({ action: 'expense_new', date: g2('date'), concept: g2('concept'), cat: g2('cat'), amount: g2('amount') }, function (j) { if (j.ok) S.data.finance.expenses = j.expenses; S.fmsg = j.ok ? T.fSaved : String(j.error); S.fbad = !j.ok; render(); });
        return;
      }
      var fm = e.target.closest('[data-discform]'); if (!fm) return; e.preventDefault();
      var g = function (n) { return fm.elements[n].value; }, code = g('code').toUpperCase().trim();
      var bad = function (m) { S.discMsg = m; S.discBad = true; render(); };
      if (!/^[A-Z0-9_-]{3,30}$/.test(code)) { bad(T.dErrCode); return; }
      if (!(+g('value') > 0) || (g('kind') === 'percent' && +g('value') > 100)) { bad(T.dErrVal); return; }
      if (!(+g('uses') >= 1)) { bad(T.dErrUses); return; }
      if (!endpoint) { bad(T.dDemo); return; }
      dCall({ action: 'discount_new', code: code, kind: g('kind'), value: g('value'), uses: g('uses'), ends: g('ends') }, function (j) { S.discMsg = j.ok ? T.dOk + j.code : dErr(j); S.discBad = !j.ok; S.disc = null; render(); if (j.ok) dLoad(); else S.disc = []; });
    });
    el.addEventListener('submit', function (e) { e.preventDefault(); });
    el.addEventListener('change', function (e) {
      var rs = e.target.closest && e.target.closest('[data-res-status]'); if (rs) { cCall({ action: 'circle_res_set', id: rs.getAttribute('data-res-status'), status: rs.value }); return; }
      var rp = e.target.closest && e.target.closest('[data-res-paid]'); if (rp) { var row = rp.closest('tr'), st0 = row ? row.querySelector('[data-res-status]') : null; cCall({ action: 'circle_res_set', id: rp.getAttribute('data-res-paid'), status: st0 ? st0.value : 'Confirmada', paid: rp.value }); return; }
      var ls = e.target.closest && e.target.closest('[data-lead-state]');
      if (ls) { fCall({ action: 'lead_status', id: ls.getAttribute('data-lead-state'), status: ls.value }, function (j) { if (j.ok) { S.data.leads = j.leads; } }); return; }
      var c = e.target.closest('[data-check]');
      if (c) { var cs = getChecks(); if (c.checked) cs[c.getAttribute('data-check')] = 1; else delete cs[c.getAttribute('data-check')]; setChecks(cs); c.closest('li').classList.toggle('done', c.checked); return; }
      var b = e.target.closest('[data-buffer]');
      if (b) { S.buffer = Math.max(0, Math.min(50, parseFloat(b.value) || 0)); try { localStorage.setItem('kx-admin-buffer', String(S.buffer)); } catch (x) {} render(); }
    });
    function exportList(kind) {
      var r = list(), rows = r.rows.map(function (g) { var q = fmtQty(g.buy, g.unit); return [CAT_NAME[lang][g.cat] || g.cat, g.name, q.n, q.u]; });
      if (kind === 'print') { window.print(); return; }
      var text = rows.map(function (x) { return x[1] + ': ' + x[2] + ' ' + x[3]; }).join('\n');
      if (kind === 'copy') { (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject()).then(function () { flash(T.copied); }, function () { flash(T.copied); }); return; }
      var csv = ['Categoría,Ingrediente,Cantidad,Unidad'].concat(rows.map(function (x) { return x.map(function (c) { return '"' + String(c).replace(/"/g, '""') + '"'; }).join(','); })).join('\n');
      var a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv' })); a.download = 'lista-de-compras-' + period().from + '.csv'; a.click();
    }
    function flash(msg) { var f = document.createElement('div'); f.className = 'adm-toast'; f.textContent = msg; document.body.appendChild(f); setTimeout(function () { f.remove(); }, 2200); }

    function gate(msg) {
      el.innerHTML = '<div class="adm-gate"><h1>' + T.title + '</h1><p>' + T.keyHelp + '</p><form data-keyform><label>' + T.key + '<input type="password" autocomplete="current-password" required></label><button class="adm-btn" type="submit">' + T.enter + '</button></form>' + (msg ? '<p class="adm-warn" role="alert">' + msg + '</p>' : '') + '</div>';
      el.querySelector('[data-keyform]').addEventListener('submit', function (ev) { ev.preventDefault(); var k = el.querySelector('input').value; try { sessionStorage.setItem('kx-admin-key', k); } catch (x) {} load(k); });
    }
    function load(key, silent, tries) {
      adminKey = key || '';
      if (!endpoint) { S.data = demoData(now, recipes); render(); return; }
      if (!silent || !S.data) el.innerHTML = '<p class="adm-empty">' + T.loading + '</p>';
      var url = endpoint + (endpoint.indexOf('?') > -1 ? '&' : '?') + 'action=admin&key=' + encodeURIComponent(key || '') + who();
      var fail = function () {                 // network error, timeout or an error page from the script: keep the session and the data on screen
        if (!(tries > 0)) { setTimeout(function () { load(key, true, 1); }, 2500); return; }
        if (S.data) { S.loadErr = true; render(); } else gate(T.error);
      };
      fetch(url).then(function (r) { return r.json(); }).then(function (j) {
        if (!j.ok) {
          if (j.error === 'forbidden') { try { sessionStorage.removeItem('kx-admin-key'); } catch (x) {} gate(T.badKey); return; }
          fail(); return;
        }
        if (j.recipes && j.recipes.length) recipes = normalizeRecipes(j.recipes);
        S.loadErr = false;
        S.data = { orders: attachWeeklies(j.orders || [], j.selections || [], cutoff), clients: j.clients || [], finance: j.finance || null, leads: Array.isArray(j.leads) ? j.leads : null, demo: false }; render();
      }, fail);
    }
    var saved = ''; try { saved = sessionStorage.getItem('kx-admin-key') || ''; } catch (e) {}
    if (!endpoint) load(''); else if (saved) load(saved); else gate('');
  }

  var start = function () { [].forEach.call(document.querySelectorAll('[data-admin-hub]'), mount); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
  return api;
});
