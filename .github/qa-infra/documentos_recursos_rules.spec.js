// Firebase Rules Emulator test cases for the "documentos_recursos" node (Documentación y Manuales).
//
// STATUS: pensado para database.rules.json con el nodo documentos_recursos agregado.
// Las pruebas esperan que:
//   - solo usuarios aprobados lean el nodo;
//   - solo Admin y Supervisor aprobados escriban;
//   - las URLs sean de SharePoint corporativo, Drive o la ruta local Procesos/;
//   - no se acepten campos no previstos.
//
// AVISO: database.rules.json queda fuera del pin de qa_matrix.js (EXPECTED_R1_SHA256).
// Ese hash debe actualizarse en el mismo PR que este cambio.
//
// REQUIRES JAVA (Firebase Realtime Database Emulator). Ejecutar localmente o en CI:
//
//   cd .github/qa-infra
//   npm ci --ignore-scripts
//   npx firebase setup:emulators:database
//   FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9199 FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9100 \
//     npm run test:documentos-recursos-rules
//
// RULES_PATH puede apuntar a otro archivo de reglas.

const path = require('path');
const { initializeTestEnvironment, assertFails, assertSucceeds } = require('@firebase/rules-unit-testing');

const PROJECT_ID = 'demo-risk-manager-qa-documentos';
const RULES_PATH = process.env.RULES_PATH || path.resolve(__dirname, '..', '..', 'database.rules.json');

const USERS = {
  GESTOR: { uid: 'QA_GESTOR_DOC', role: 'Gestor', approved: true },
  PENDIENTE: { uid: 'QA_PENDIENTE_DOC', role: 'Gestor', approved: false },
  SUPERVISOR: { uid: 'QA_SUPERVISOR_DOC', role: 'Supervisor', approved: true },
  ADMIN: { uid: 'QA_ADMIN_DOC', role: 'Admin', approved: true },
};

const results = [];
const casos = [];
const caso = (id, requirement, fn) => casos.push({ id, requirement, fn });

function documento(cambios = {}) {
  const doc = {
    nombre: 'Documento QA.pdf',
    url: 'https://virtualsoftserv.sharepoint.com/:b:/s/QA/nuevo',
    categoria: 'proceso',
    ...cambios,
  };
  for (const k of Object.keys(doc)) if (doc[k] === undefined) delete doc[k];
  return doc;
}

async function seed(testEnv) {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.database();
    for (const u of Object.values(USERS)) {
      await db.ref(`users/${u.uid}`).set({ name: u.uid, role: u.role, approved: u.approved, status: 'Activo' });
    }
    await db.ref('documentos_recursos/DOC_EXISTENTE').set({
      nombre: 'Documento existente.pdf',
      url: 'https://virtualsoftserv.sharepoint.com/:b:/s/QA/existente',
      categoria: 'proceso',
    });
  });
}

const ctx = (testEnv, uid) => (uid ? testEnv.authenticatedContext(uid).database() : testEnv.unauthenticatedContext().database());

// Lectura
caso('DOC-01', 'Sin sesión no se lee documentos_recursos', (env) =>
  assertFails(ctx(env, null).ref('documentos_recursos').once('value')));
caso('DOC-02', 'Gestor aprobado lee documentos_recursos', (env) =>
  assertSucceeds(ctx(env, USERS.GESTOR.uid).ref('documentos_recursos').once('value')));
caso('DOC-03', 'Usuario pendiente no lee documentos_recursos', (env) =>
  assertFails(ctx(env, USERS.PENDIENTE.uid).ref('documentos_recursos').once('value')));

// Escritura solo Admin y Supervisor aprobados
caso('DOC-04', 'Gestor no crea documentos', (env) =>
  assertFails(ctx(env, USERS.GESTOR.uid).ref('documentos_recursos/NUEVO_GESTOR').set(documento())));
caso('DOC-05', 'Gestor no modifica documentos existentes', (env) =>
  assertFails(ctx(env, USERS.GESTOR.uid).ref('documentos_recursos/DOC_EXISTENTE').set(documento({ nombre: 'Cambio.pdf' }))));
caso('DOC-06', 'Usuario pendiente no crea documentos', (env) =>
  assertFails(ctx(env, USERS.PENDIENTE.uid).ref('documentos_recursos/NUEVO_PEND').set(documento())));
caso('DOC-07', 'Supervisor crea documento válido', (env) =>
  assertSucceeds(ctx(env, USERS.SUPERVISOR.uid).ref('documentos_recursos/NUEVO_SUP').set(documento())));
caso('DOC-08', 'Admin crea documento válido', (env) =>
  assertSucceeds(ctx(env, USERS.ADMIN.uid).ref('documentos_recursos/NUEVO_ADMIN').set(documento())));
caso('DOC-09', 'Supervisor modifica documento existente', (env) =>
  assertSucceeds(ctx(env, USERS.SUPERVISOR.uid).ref('documentos_recursos/DOC_EXISTENTE').set(documento({ nombre: 'Documento existente.pdf' }))));
caso('DOC-10', 'Supervisor elimina documento', (env) =>
  assertSucceeds(ctx(env, USERS.SUPERVISOR.uid).ref('documentos_recursos/NUEVO_ADMIN').remove()));

// URLs
caso('DOC-11', 'URL http rechazada', (env) =>
  assertFails(ctx(env, USERS.SUPERVISOR.uid).ref('documentos_recursos/U1').set(documento({ url: 'http://virtualsoftserv.sharepoint.com/x' }))));
caso('DOC-12', 'Dominio falso con la cadena dentro rechazado', (env) =>
  assertFails(ctx(env, USERS.SUPERVISOR.uid).ref('documentos_recursos/U2').set(documento({ url: 'https://evil.com/virtualsoftserv.sharepoint.com/x' }))));
caso('DOC-13', 'Subdominio falso después de .com rechazado', (env) =>
  assertFails(ctx(env, USERS.SUPERVISOR.uid).ref('documentos_recursos/U3').set(documento({ url: 'https://virtualsoftserv.sharepoint.com.evil.com/x' }))));
caso('DOC-14', 'URL de Drive aceptada', (env) =>
  assertSucceeds(ctx(env, USERS.SUPERVISOR.uid).ref('documentos_recursos/U4').set(documento({ url: 'https://drive.google.com/file/d/abc/view' }))));
caso('DOC-15', 'Ruta local Procesos/ aceptada', (env) =>
  assertSucceeds(ctx(env, USERS.SUPERVISOR.uid).ref('documentos_recursos/U5').set(documento({ url: 'Procesos/Manual_Usuario_Penka.html', categoria: 'manual' }))));

// Esquema
caso('DOC-16', 'Falta url', (env) =>
  assertFails(ctx(env, USERS.SUPERVISOR.uid).ref('documentos_recursos/V1').set(documento({ url: undefined }))));
caso('DOC-17', 'Falta nombre', (env) =>
  assertFails(ctx(env, USERS.SUPERVISOR.uid).ref('documentos_recursos/V2').set(documento({ nombre: undefined }))));
caso('DOC-18', 'Categoría fuera de la lista', (env) =>
  assertFails(ctx(env, USERS.SUPERVISOR.uid).ref('documentos_recursos/V3').set(documento({ categoria: 'otra' }))));
caso('DOC-19', 'Campo no previsto rechazado', (env) =>
  assertFails(ctx(env, USERS.SUPERVISOR.uid).ref('documentos_recursos/V4').set(documento({ creadoPor: 'x' }))));
caso('DOC-20', 'Nombre mayor a 200 caracteres rechazado', (env) =>
  assertFails(ctx(env, USERS.SUPERVISOR.uid).ref('documentos_recursos/V5').set(documento({ nombre: 'a'.repeat(201) }))));
caso('DOC-21', 'URL mayor a 500 caracteres rechazada', (env) =>
  assertFails(ctx(env, USERS.SUPERVISOR.uid).ref('documentos_recursos/V6').set(documento({ url: 'https://virtualsoftserv.sharepoint.com/' + 'a'.repeat(500) }))));

async function main() {
  const testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    database: { host: '127.0.0.1', port: 9100, rules: require('fs').readFileSync(RULES_PATH, 'utf8') },
  });
  try {
    await seed(testEnv);
    for (const c of casos) {
      try {
        await c.fn(testEnv);
        results.push({ id: c.id, requirement: c.requirement, passed: true });
      } catch (e) {
        results.push({ id: c.id, requirement: c.requirement, passed: false, note: e.message });
      }
    }
  } finally {
    await testEnv.cleanup();
  }
  const fallos = results.filter((r) => !r.passed);
  for (const r of results) console.log(`${r.passed ? 'OK   ' : 'FALLA'} ${r.id} ${r.requirement}${r.note ? ' :: ' + r.note : ''}`);
  console.log(`\n${results.length - fallos.length} de ${results.length} pruebas correctas`);
  process.exitCode = fallos.length ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
