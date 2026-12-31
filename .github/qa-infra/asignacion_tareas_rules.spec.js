// Firebase Rules Emulator test cases for the "Módulo de asignación de tareas":
// taskSets/{setId}, taskCatalog/{taskId}, taskAssignments/{uid}/{AAAA-MM-DD}/{taskId}
// y teleworkAssignments/{uid}/{AAAA-MM-DD}.
//
// Espera que:
//   - cualquier usuario aprobado lea sets y catálogo; Admin y Supervisor los escriban; solo Admin borre;
//   - un set tenga nombre y al menos un horario 'HH:MM-HH:MM' (habil, sabado, domingo), y su código sea
//     a-z, 0-9 y guiones;
//   - una tarea del catálogo pertenezca a un set existente y solo tenga los campos previstos;
//   - una asignación solo se acepte para usuarios con rol Gestor, con fecha AAAA-MM-DD, para una tarea del
//     catálogo y con un horario 'HH:MM-HH:MM' (el del set o una hora puntual que elige el supervisor);
//   - el teletrabajo se marque con true solo para gestores, por Admin o Supervisor;
//   - el horario semanal (horarioSemanal/{lunes}/{uid}) lo lean los aprobados y lo escriban Admin y Supervisor,
//     solo para gestores, con turnos 'HH:MM-HH:MM' (hasta 4 tramos con '/') o un estado en texto;
//   - cada gestor lea solo lo suyo.
//
// 59 casos.
//
// AVISO: database.rules.json queda fuera del pin de qa_matrix.js (EXPECTED_R1_SHA256).
// Ese hash debe actualizarse en el mismo PR.
//
// REQUIRES JAVA (Firebase Realtime Database Emulator). Ejecutar localmente o en CI:
//
//   cd .github/qa-infra
//   FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 \
//     npx firebase emulators:exec --project demo-risk-manager-qa-asignacion --config firebase.json "node asignacion_tareas_rules.spec.js"
//
// RULES_PATH puede apuntar a otro archivo de reglas.

const fs = require('fs');
const path = require('path');
const { initializeTestEnvironment, assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');

const PROJECT_ID = 'demo-risk-manager-qa-asignacion';
const RULES_PATH = process.env.RULES_PATH || path.resolve(__dirname, '..', '..', 'database.rules.json');

const U = { ADMIN: 'QA_ADMIN_ASIG', SUP: 'QA_SUP_ASIG', G1: 'QA_GESTOR_1', G2: 'QA_GESTOR_2', PEND: 'QA_PENDIENTE_ASIG' };
const FECHA = '2027-01-04';  // lunes
const M = '08:00-16:00', T = '15:00-23:00', N = '19:00-02:00', FS = '11:00-18:00';

const casos = [];
const caso = (id, requirement, fn) => casos.push({ id, requirement, fn });
const db = (env, uid) => (uid ? env.authenticatedContext(uid).database() : env.unauthenticatedContext().database());
const tarea = (extra = {}) => {
  const t = { setId: 'set-1', tarea: 'Tarea QA', activa: true, ...extra };
  Object.keys(t).forEach((k) => { if (t[k] === undefined) delete t[k]; });
  return t;
};

async function seed(env) {
  await env.withSecurityRulesDisabled(async (ctx) => {
    const d = ctx.database();
    await d.ref('users').set({
      [U.ADMIN]: { name: 'QA Admin', role: 'Admin', approved: true },
      [U.SUP]: { name: 'QA Supervisor', role: 'Supervisor', approved: true },
      [U.G1]: { name: 'QA Gestor Uno', role: 'Gestor', approved: true },
      [U.G2]: { name: 'QA Gestor Dos', role: 'Gestor', approved: true },
      [U.PEND]: { name: 'QA Pendiente', role: 'Gestor', approved: false },
    });
    await d.ref('taskSets').set({
      'set-1': { nombre: 'Set 1', habil: M, sabado: M, domingo: M },
      'set-2': { nombre: 'Set 2', habil: T, sabado: T, domingo: T },
      'set-3': { nombre: 'Set 3', habil: N },
      'set-4': { nombre: 'Set 4', sabado: FS, domingo: FS },
      'set-borrar': { nombre: 'Set para borrar', habil: M },
    });
    await d.ref('taskCatalog').set({
      '101': { setId: 'set-1', tarea: 'Analisis Abuso de Bonos', activa: true },
      '102': { setId: 'set-1', tarea: 'Tarea para borrar', activa: true },
      '201': { setId: 'set-2', tarea: 'Analisis Abuso de Bonos', activa: true },
      '301': { setId: 'set-3', tarea: 'Retiros nocturnos', activa: true },
      '401': { setId: 'set-4', tarea: 'Revisión fin de semana', activa: true },
    });
    await d.ref(`taskAssignments/${U.G2}/${FECHA}`).set({ '201': T });
    await d.ref(`teleworkAssignments/${U.G2}/${FECHA}`).set(true);
  });
}

// Sets
caso('SET-01', 'Gestor aprobado lee los sets', (e) => assertSucceeds(db(e, U.G1).ref('taskSets').once('value')));
caso('SET-02', 'Sin sesión no lee los sets', (e) => assertFails(db(e, null).ref('taskSets').once('value')));
caso('SET-03', 'Supervisor crea un set solo de sábado', (e) => assertSucceeds(db(e, U.SUP).ref('taskSets/set-9').set({ nombre: 'Set 9', sabado: FS })));
caso('SET-04', 'Gestor no crea sets', (e) => assertFails(db(e, U.G1).ref('taskSets/set-5').set({ nombre: 'Set 5', habil: M })));
caso('SET-05', 'Código de set inválido rechazado', (e) => assertFails(db(e, U.SUP).ref('taskSets/Set 6').set({ nombre: 'Set 6', habil: M })));
caso('SET-06', 'Horario con formato inválido rechazado', (e) => assertFails(db(e, U.SUP).ref('taskSets/set-7').set({ nombre: 'Set 7', habil: '8am-4pm' })));
caso('SET-07', 'Set sin ningún día rechazado', (e) => assertFails(db(e, U.SUP).ref('taskSets/set-7b').set({ nombre: 'Set 7b' })));
caso('SET-08', 'Campo no previsto en el set rechazado', (e) => assertFails(db(e, U.SUP).ref('taskSets/set-8').set({ nombre: 'Set 8', habil: M, color: 'rojo' })));
caso('SET-09', 'Supervisor cambia el horario de un día del set', (e) => assertSucceeds(db(e, U.SUP).ref('taskSets/set-9/domingo').set('09:00-17:00')));
caso('SET-10', 'Supervisor no borra sets', (e) => assertFails(db(e, U.SUP).ref('taskSets/set-borrar').remove()));
caso('SET-11', 'Admin borra sets', (e) => assertSucceeds(db(e, U.ADMIN).ref('taskSets/set-borrar').remove()));

// Catálogo
caso('CAT-01', 'Gestor aprobado lee el catálogo', (e) => assertSucceeds(db(e, U.G1).ref('taskCatalog').once('value')));
caso('CAT-02', 'Usuario pendiente no lee el catálogo', (e) => assertFails(db(e, U.PEND).ref('taskCatalog').once('value')));
caso('CAT-03', 'Supervisor crea una tarea en un set existente', (e) => assertSucceeds(db(e, U.SUP).ref('taskCatalog/2001').set(tarea({ detalle: 'd', dia: 'Diario', instrucciones: 'i', documento: 'Guia.pdf' }))));
caso('CAT-04', 'Tarea en un set que no existe rechazada', (e) => assertFails(db(e, U.SUP).ref('taskCatalog/2002').set(tarea({ setId: 'set-99' }))));
caso('CAT-05', 'Gestor no crea tareas', (e) => assertFails(db(e, U.G1).ref('taskCatalog/2003').set(tarea())));
caso('CAT-06', 'Id no numérico rechazado', (e) => assertFails(db(e, U.SUP).ref('taskCatalog/abc').set(tarea())));
caso('CAT-07', 'Campo no previsto rechazado (el horario va en el set)', (e) => assertFails(db(e, U.SUP).ref('taskCatalog/2004').set(tarea({ horario: M }))));
caso('CAT-08', 'Tarea sin nombre rechazada', (e) => assertFails(db(e, U.SUP).ref('taskCatalog/2005').set(tarea({ tarea: '' }))));
caso('CAT-09', 'Campo activa no booleano rechazado', (e) => assertFails(db(e, U.SUP).ref('taskCatalog/2006').set(tarea({ activa: 'si' }))));
caso('CAT-10', 'Supervisor no borra tareas', (e) => assertFails(db(e, U.SUP).ref('taskCatalog/102').remove()));
caso('CAT-11', 'Admin borra tareas', (e) => assertSucceeds(db(e, U.ADMIN).ref('taskCatalog/102').remove()));
caso('CAT-12', 'Set y tarea nuevos en la misma escritura', (e) => assertSucceeds(db(e, U.SUP).ref().update({
  'taskSets/set-nuevo': { nombre: 'Set nuevo', habil: T },
  'taskCatalog/2007': tarea({ setId: 'set-nuevo' }),
})));

// Asignaciones
caso('ASG-01', 'Tareas asignadas con el horario de su set', (e) =>
  assertSucceeds(db(e, U.SUP).ref(`taskAssignments/${U.G1}/${FECHA}`).set({ '101': M, '301': N })));
caso('ASG-02', 'Hora puntual distinta a la del set aceptada', (e) =>
  assertSucceeds(db(e, U.SUP).ref(`taskAssignments/${U.G1}/2027-01-05`).set({ '101': '10:00-17:00' })));
caso('ASG-03', 'Tarea de un set de fin de semana con su horario (11am - 6pm)', (e) =>
  assertSucceeds(db(e, U.SUP).ref(`taskAssignments/${U.G1}/2027-01-09/401`).set(FS)));
caso('ASG-04', 'Tarea que no existe rechazada', (e) =>
  assertFails(db(e, U.SUP).ref(`taskAssignments/${U.G1}/2027-01-05`).set({ '9999': M })));
caso('ASG-05', 'Fecha con formato incorrecto rechazada', (e) =>
  assertFails(db(e, U.SUP).ref(`taskAssignments/${U.G1}/04-01-2027`).set({ '101': M })));
caso('ASG-06', 'No se asignan tareas a un supervisor', (e) =>
  assertFails(db(e, U.ADMIN).ref(`taskAssignments/${U.SUP}/${FECHA}`).set({ '101': M })));
caso('ASG-07', 'Gestor no escribe asignaciones, ni las suyas', (e) =>
  assertFails(db(e, U.G1).ref(`taskAssignments/${U.G1}/2027-01-06/101`).set(M)));
caso('ASG-08', 'Gestor lee sus asignaciones', (e) =>
  assertSucceeds(db(e, U.G2).ref(`taskAssignments/${U.G2}`).orderByKey().startAt('2027-01-01').endAt('2027-01-31').once('value')));
caso('ASG-09', 'Gestor no lee asignaciones de otro gestor', (e) =>
  assertFails(db(e, U.G1).ref(`taskAssignments/${U.G2}/${FECHA}`).once('value')));
caso('ASG-10', 'Supervisor escribe tarea por tarea (como el módulo)', (e) =>
  assertSucceeds(db(e, U.SUP).ref().update({
    [`taskAssignments/${U.G1}/2027-01-07/101`]: M,
    [`taskAssignments/${U.G2}/${FECHA}/201`]: null,
  })));
caso('ASG-11', 'Cambiar el horario del set y mover sus asignaciones en la misma escritura', (e) =>
  assertSucceeds(db(e, U.SUP).ref().update({
    'taskSets/set-3/habil': '20:00-03:00',
    [`taskAssignments/${U.G1}/${FECHA}/301`]: '20:00-03:00',
  })));
caso('ASG-13', 'Horario mal escrito rechazado', (e) =>
  assertFails(db(e, U.SUP).ref(`taskAssignments/${U.G1}/2027-01-06`).set({ '101': '8am-4pm' })));
caso('ASG-14', 'Horario de más de un día rechazado', (e) =>
  assertFails(db(e, U.SUP).ref(`taskAssignments/${U.G1}/2027-01-06`).set({ '101': '24:00-08:00' })));
caso('ASG-12', 'Un valor suelto en lugar de fechas rechazado', (e) =>
  assertFails(db(e, U.SUP).ref(`taskAssignments/${U.G1}`).set('x')));

// Teletrabajo
caso('TEL-01', 'Supervisor marca teletrabajo de un gestor', (e) =>
  assertSucceeds(db(e, U.SUP).ref(`teleworkAssignments/${U.G1}/${FECHA}`).set(true)));
caso('TEL-02', 'Valor distinto de true rechazado', (e) =>
  assertFails(db(e, U.SUP).ref(`teleworkAssignments/${U.G1}/2027-01-05`).set('remoto')));
caso('TEL-03', 'Gestor no marca su propio teletrabajo', (e) =>
  assertFails(db(e, U.G1).ref(`teleworkAssignments/${U.G1}/2027-01-06`).set(true)));
caso('TEL-04', 'No se marca teletrabajo a un supervisor', (e) =>
  assertFails(db(e, U.SUP).ref(`teleworkAssignments/${U.SUP}/${FECHA}`).set(true)));
caso('TEL-05', 'Gestor lee su teletrabajo', (e) =>
  assertSucceeds(db(e, U.G2).ref(`teleworkAssignments/${U.G2}`).once('value')));
caso('TEL-06', 'Gestor no lee el teletrabajo de otro', (e) =>
  assertFails(db(e, U.G1).ref(`teleworkAssignments/${U.G2}`).once('value')));
caso('TEL-07', 'Fecha con formato incorrecto rechazada', (e) =>
  assertFails(db(e, U.SUP).ref(`teleworkAssignments/${U.G1}/2027-1-5`).set(true)));
caso('TEL-08', 'Supervisor quita el teletrabajo', (e) =>
  assertSucceeds(db(e, U.SUP).ref(`teleworkAssignments/${U.G2}/${FECHA}`).remove()));

// Horario semanal (pestaña Horario): lo leen los aprobados; lo escriben Admin y Supervisor
const HS = (uid, fecha, dia, nombre = 'QA Gestor') => ({ [uid]: { nombre, dias: { [fecha]: dia } } });
caso('HS-01', 'Gestor aprobado lee el horario de todo el equipo', (e) => assertSucceeds(db(e, U.G1).ref('horarioSemanal').once('value')));
caso('HS-02', 'Sin sesión no lee el horario', (e) => assertFails(db(e, null).ref('horarioSemanal').once('value')));
caso('HS-03', 'Usuario pendiente no lee el horario', (e) => assertFails(db(e, U.PEND).ref('horarioSemanal').once('value')));
caso('HS-04', 'Supervisor guarda turno y teletrabajo', (e) =>
  assertSucceeds(db(e, U.SUP).ref('horarioSemanal/2027-01-04').update(HS(U.G1, FECHA, { turno: M, tele: true }))));
caso('HS-05', 'Turno con dos tramos aceptado', (e) =>
  assertSucceeds(db(e, U.SUP).ref('horarioSemanal/2027-01-04').update(HS(U.G2, FECHA, { turno: '09:00-13:00/14:00-18:00' }))));
caso('HS-06', 'Estado con tilde aceptado (Día de la familia)', (e) =>
  assertSucceeds(db(e, U.SUP).ref('horarioSemanal/2027-01-11').update(HS(U.G1, '2027-01-11', { turno: 'Día de la familia' }))));
caso('HS-07', 'Gestor no escribe el horario', (e) =>
  assertFails(db(e, U.G1).ref('horarioSemanal/2027-01-18').update(HS(U.G1, '2027-01-18', { turno: M }))));
caso('HS-08', 'Turno mal escrito rechazado', (e) =>
  assertFails(db(e, U.SUP).ref('horarioSemanal/2027-01-18').update(HS(U.G1, '2027-01-18', { turno: '8am-4pm' }))));
caso('HS-09', 'Turno con caracteres de código rechazado', (e) =>
  assertFails(db(e, U.SUP).ref('horarioSemanal/2027-01-18').update(HS(U.G1, '2027-01-18', { turno: '<img src=x>' }))));
caso('HS-10', 'No se asigna horario a un supervisor', (e) =>
  assertFails(db(e, U.SUP).ref('horarioSemanal/2027-01-18').update(HS(U.SUP, '2027-01-18', { turno: M }))));
caso('HS-11', 'Campo no previsto en el día rechazado', (e) =>
  assertFails(db(e, U.SUP).ref('horarioSemanal/2027-01-18').update(HS(U.G1, '2027-01-18', { turno: M, nota: 'x' }))));
caso('HS-12', 'Teletrabajo distinto de true rechazado', (e) =>
  assertFails(db(e, U.SUP).ref('horarioSemanal/2027-01-18').update(HS(U.G1, '2027-01-18', { tele: 'si' }))));
caso('HS-13', 'Gestor sin nombre rechazado', (e) =>
  assertFails(db(e, U.SUP).ref(`horarioSemanal/2027-01-25/${U.G1}`).set({ dias: { '2027-01-25': { turno: M } } })));
caso('HS-14', 'Semana con clave que no es fecha rechazada', (e) =>
  assertFails(db(e, U.SUP).ref('horarioSemanal/semana1').update(HS(U.G1, '2027-01-18', { turno: M }))));

async function main() {
  const env = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    database: { host: '127.0.0.1', port: 9100, rules: fs.readFileSync(RULES_PATH, 'utf8') },
  });
  const results = [];
  try {
    await seed(env);
    for (const c of casos) {
      try {
        await c.fn(env);
        results.push({ id: c.id, requirement: c.requirement, passed: true });
      } catch (err) {
        results.push({ id: c.id, requirement: c.requirement, passed: false, note: err.message });
      }
    }
  } finally {
    await env.cleanup();
  }
  const fallos = results.filter((r) => !r.passed);
  results.forEach((r) => console.log(`${r.passed ? 'OK   ' : 'FALLA'} ${r.id} ${r.requirement}${r.note ? ' :: ' + r.note : ''}`));
  console.log(`\n${results.length - fallos.length} de ${results.length} pruebas correctas`);
  process.exitCode = fallos.length ? 1 : 0;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
