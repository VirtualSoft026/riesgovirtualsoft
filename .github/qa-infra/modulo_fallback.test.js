// Garantiza que Mis Tareas del gestor siga funcionando con el Excel (Tareas de Riesgo + Cronograma)
// cuando el módulo de asignación (js/asignacion.js) no está, falla o no tiene asignaciones, y que al
// pasar al módulo no se pierdan las tareas del Excel que el gestor ya trabajó en el turno.
// Usa datos sintéticos; no toca la red ni Firebase.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..');
// Se evalúa app.js sin su arranque (initApp): aquí solo se prueba la carga de tareas del gestor.
const appCode = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8').replace(/^initApp\(\);\s*$/m, '');
if (/^initApp\(\);/m.test(appCode)) throw new Error('No se pudo aislar initApp()');
const moduloCode = fs.readFileSync(path.join(ROOT, 'js', 'asignacion.js'), 'utf8');

const EXCEL_TAREAS = [
  { 'Set ': 'Set 1 Mañana', Horario: '8am - 4pm', Tarea: 'Revisión Cashback', 'Detalle de Tarea': 'Detalle A' },
  { 'Set ': 'Set 1 Mañana', Horario: '8am - 4pm', Tarea: 'Respuesta correo', 'Detalle de Tarea': 'Detalle B' },
  { 'Set ': 'Set 1 Mañana', Horario: '8am - 4pm', Tarea: 'Solución Casos Jira', 'Detalle de Tarea': 'Detalle C' },
];
const CRONOGRAMA_GESTOR = [
  { task: 'Revisión Cashback', set: 'Set 1 Mañana' },
  { task: 'Respuesta correo', set: 'Set 1 Mañana' },
];

function elemento() {
  const e = {
    innerHTML: '', value: '', textContent: '', style: {}, dataset: {}, options: [], children: [],
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {}, removeEventListener() {}, appendChild(x) { return x; }, setAttribute() {},
    getAttribute() { return null; }, querySelector() { return elemento(); }, querySelectorAll() { return []; },
    focus() {}, click() {}, remove() {},
  };
  e.cloneNode = () => elemento();
  e.parentNode = { replaceChild() {}, removeChild() {} };
  return e;
}

function crearContexto() {
  const escrituras = [];
  const estado = { moduloFalla: false };
  const database = {
    ref(ruta = '') {
      if (estado.moduloFalla && /^(taskAssignments|taskSets|taskCatalog|teleworkAssignments)/.test(ruta)) {
        throw Object.assign(new Error('permission_denied'), { code: 'PERMISSION_DENIED' });
      }
      const r = {
        orderByKey: () => r, orderByChild: () => r, startAt: () => r, endAt: () => r, equalTo: () => r, limitToFirst: () => r,
        once: async () => ({ val: () => null, forEach() {}, exists: () => false }),
        update: async (v) => { escrituras.push(v); },
        set: async (v) => { escrituras.push({ [ruta]: v }); },
        transaction: async () => ({ committed: true }),
        on() {}, off() {},
      };
      return r;
    },
  };
  const almacen = {};
  const ctx = {
    console: { log() {}, warn() {}, error() {}, info() {} },
    setTimeout, clearTimeout, setInterval, clearInterval, Promise, Date, Math, JSON, Set, Map, Object, Array, String, Number,
    Boolean, RegExp, Error, encodeURI, encodeURIComponent, decodeURIComponent, parseInt, parseFloat, isNaN, Intl,
    document: {
      getElementById: () => elemento(), querySelector: () => elemento(), querySelectorAll: () => [],
      addEventListener() {}, createElement: () => elemento(), body: elemento(), documentElement: elemento(),
    },
    localStorage: { getItem: (k) => (k in almacen ? almacen[k] : null), setItem: (k, v) => { almacen[k] = String(v); }, removeItem: (k) => { delete almacen[k]; } },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { userAgent: 'node' },
    location: { href: 'https://example.invalid/', pathname: '/' },
    alert() {}, confirm: () => true,
    addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, matchMedia: () => ({ matches: false, addEventListener() {} }),
    requestAnimationFrame: (f) => setTimeout(f, 0), getComputedStyle: () => ({ getPropertyValue: () => '' }),
    firebase: { auth: () => ({ onAuthStateChanged() {}, currentUser: { uid: 'G1' }, signOut: async () => {} }) },
    database,
    fetch: async (url) => {
      if (String(url).startsWith(encodeURI('Tareas Riesgo/Tareas de Riesgo.xlsx'))) {
        return { ok: true, status: 200, arrayBuffer: async () => 'tareas' };
      }
      return { ok: false, status: 404 };
    },
    XLSX: {
      read: (buf) => ({ SheetNames: ['Hoja1'], Sheets: { Hoja1: buf } }),
      utils: { sheet_to_json: (ws) => (ws === 'tareas' ? JSON.parse(JSON.stringify(EXCEL_TAREAS)) : []) },
    },
  };
  ctx.window = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  try { vm.runInContext(appCode, ctx, { filename: 'app.js' }); } catch (e) { if (process.env.DEBUG_FALLBACK) process.stderr.write('app.js: ' + e.stack.split('\n').slice(0, 3).join(' / ') + '\n'); }
  // Cronograma y sincronización simulados: solo interesa qué tareas quedan para el gestor
  ctx.loadCronogramaAssignments = async () => {
    vm.runInContext(`gestorCronogramaAssignments = ${JSON.stringify(CRONOGRAMA_GESTOR)};`, ctx);
  };
  ctx.migrateLocalTasksToActiveSession = async () => ({});
  // Cada carga se hace como el gestor
  const cargar = ctx.loadExcelTasks;
  ctx.loadExcelTasks = () => {
    vm.runInContext("currentUser = { uid: 'G1', role: 'Gestor', name: 'Gestor QA', shift: '8am - 4pm' };", ctx);
    return cargar();
  };
  return { ctx, escrituras, estado };
}

const nombres = (ctx) => vm.runInContext('allTasks.map((t) => t.Tarea)', ctx).slice().sort();

async function main() {
  let ok = 0;
  let fallos = 0;
  const caso = async (nombre, fn) => {
    try { await fn(); ok++; console.log(`[PASS] ${nombre}`); } catch (e) { fallos++; console.error(`[FAIL] ${nombre}: ${e.message}`); }
  };
  const igual = (a, b, m) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m || ''} ${JSON.stringify(a)} !== ${JSON.stringify(b)}`); };

  await caso('sin el módulo cargado, el gestor ve sus tareas del Excel', async () => {
    const { ctx } = crearContexto();
    await ctx.loadExcelTasks();
    igual(nombres(ctx), ['Respuesta correo', 'Revisión Cashback']);
  });

  await caso('si el módulo lanza error, el gestor ve sus tareas del Excel', async () => {
    const { ctx } = crearContexto();
    ctx.filasAsignadasHoyDesdeModulo = async () => { throw new Error('PERMISSION_DENIED'); };
    await ctx.loadExcelTasks();
    igual(nombres(ctx), ['Respuesta correo', 'Revisión Cashback']);
  });

  await caso('si el módulo no tiene asignaciones de hoy, el gestor ve sus tareas del Excel', async () => {
    const { ctx } = crearContexto();
    vm.runInContext(moduloCode, ctx, { filename: 'asignacion.js' });
    await ctx.loadExcelTasks();
    igual(nombres(ctx), ['Respuesta correo', 'Revisión Cashback']);
  });

  await caso('con reglas sin publicar (permiso denegado), el módulo real cae al Excel', async () => {
    const { ctx, estado } = crearContexto();
    vm.runInContext(moduloCode, ctx, { filename: 'asignacion.js' });
    estado.moduloFalla = true;
    await ctx.loadExcelTasks();
    igual(nombres(ctx), ['Respuesta correo', 'Revisión Cashback']);
  });

  await caso('el avance guardado de tareas del Excel se conserva con el Excel', async () => {
    const { ctx, escrituras } = crearContexto();
    await ctx.loadExcelTasks();
    const id = vm.runInContext("allTasks.find((t) => t.Tarea === 'Revisión Cashback').id", ctx);
    vm.runInContext(`taskStateCache[${JSON.stringify(String(id))}] = { name: 'Revisión Cashback', status: 'Completada', observation: 'ok', updatedAt: 1 };`, ctx);
    escrituras.length = 0;
    await ctx.loadExcelTasks();
    igual(vm.runInContext(`taskStateCache[${JSON.stringify(String(id))}].status`, ctx), 'Completada');
    if (escrituras.some((w) => Object.keys(w).some((k) => k.endsWith(`/tasks/${id}`)))) throw new Error('borró avance en Firebase');
  });

  await caso('al pasar al módulo, las tareas del Excel ya trabajadas siguen visibles y no se borran', async () => {
    const { ctx, escrituras } = crearContexto();
    await ctx.loadExcelTasks();
    const idTrabajada = String(vm.runInContext("allTasks.find((t) => t.Tarea === 'Revisión Cashback').id", ctx));
    const idSinTocar = String(vm.runInContext("allTasks.find((t) => t.Tarea === 'Respuesta correo').id", ctx));
    vm.runInContext(`taskStateCache[${JSON.stringify(idTrabajada)}] = { name: 'Revisión Cashback', status: 'En Proceso', observation: 'Revisados 20 casos', updatedAt: 1 };`, ctx);
    ctx.filasAsignadasHoyDesdeModulo = async () => [
      { 'Set ': 'Set 2', Tarea: 'Deltas', 'Detalle de Tarea': '', Horario: '3pm - 11pm', id: 4321 },
    ];
    escrituras.length = 0;
    await ctx.loadExcelTasks();
    igual(nombres(ctx), ['Deltas', 'Revisión Cashback'], 'visibles:');
    igual(vm.runInContext(`taskStateCache[${JSON.stringify(idTrabajada)}].observation`, ctx), 'Revisados 20 casos');
    const borradas = escrituras.flatMap((w) => Object.keys(w)).filter((k) => k.includes('/tasks/'));
    if (borradas.some((k) => k.endsWith(`/${idTrabajada}`))) throw new Error('borró en Firebase la tarea trabajada');
    if (!borradas.some((k) => k.endsWith(`/${idSinTocar}`))) throw new Error('debía limpiar la tarea del Excel sin avance');
  });

  await caso('la tarea trabajada que no está en el catálogo del Excel se conserva con su nombre', async () => {
    const { ctx } = crearContexto();
    vm.runInContext("taskStateCache['55555'] = { name: 'Tarea del cronograma', status: 'Completada', observation: '', updatedAt: 1 };", ctx);
    ctx.filasAsignadasHoyDesdeModulo = async () => [{ 'Set ': 'Set 1', Tarea: 'Respuesta correo', id: 77 }];
    await ctx.loadExcelTasks();
    igual(nombres(ctx), ['Respuesta correo', 'Tarea del cronograma']);
    igual(vm.runInContext("taskStateCache['55555'].status", ctx), 'Completada');
  });

  console.log(`\nMODULO_FALLBACK: ${ok} passed, ${fallos} failed`);
  // app.js deja temporizadores activos: se termina el proceso de forma explícita
  process.exit(fallos ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
