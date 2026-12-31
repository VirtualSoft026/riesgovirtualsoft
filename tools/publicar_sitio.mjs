// Arma la carpeta _site solo con los archivos públicos permitidos. Es la misma lista que usa
// .github/workflows/deploy-pages.yml para GitHub Pages: si se agrega un archivo público, se agrega
// en los dos lugares.
//
// Uso:
//   node tools/publicar_sitio.mjs              sitio completo (producción)
//   node tools/publicar_sitio.mjs --sin-datos  sin Excel ni JSON de datos (vistas previas de PR)
//
// Lo usa Netlify (netlify.toml). Nunca publica documentos, reglas, scripts, logs ni datos de prueba.
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const RAIZ = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SALIDA = join(RAIZ, '_site');
const SIN_DATOS = process.argv.includes('--sin-datos');

// Archivos de la aplicación
const APLICACION = [
  'index.html',
  'login.html',
  'app.js',
  'login.js',
  'styles.css',
  'login.css',
  'firebase-config.js',
  'procesos_list.json',
  'Procesos/Manual_Usuario_Penka.html',
  'js/tiempos.js',
  'js/asignacion.js',
];

// Datos operativos que hoy lee la página. Se dejan de publicar cuando el módulo de asignación
// los reemplace por completo. La página busca el cronograma por el nombre del mes ("Cronograma Enero.xlsx"),
// así que están los 12 meses; si un mes no existe en el repo, simplemente no se publica.
const DATOS = [
  'kpi_operativos_v2.json',
  'Retiros/retiros_data.json',
  'Tareas Riesgo/Tareas de Riesgo.xlsx',
  'Cronograma de Tareas/Cronograma Enero.xlsx',
  'Cronograma de Tareas/Cronograma Febrero.xlsx',
  'Cronograma de Tareas/Cronograma Marzo.xlsx',
  'Cronograma de Tareas/Cronograma Abril.xlsx',
  'Cronograma de Tareas/Cronograma Mayo.xlsx',
  'Cronograma de Tareas/Cronograma Junio.xlsx',
  'Cronograma de Tareas/Cronograma Julio.xlsx',
  'Cronograma de Tareas/Cronograma Agosto.xlsx',
  'Cronograma de Tareas/Cronograma Septiembre.xlsx',
  'Cronograma de Tareas/Cronograma Octubre.xlsx',
  'Cronograma de Tareas/Cronograma Noviembre.xlsx',
  'Cronograma de Tareas/Cronograma Diciembre.xlsx',
  'Horario/Horario 2026.xlsx',
  'Teletrabajo/Teletrabajo.xlsx',
];

const CARPETAS = ['assets'];
const EXTENSIONES_PROHIBIDAS = ['.pdf', '.raw', '.pyc', '.p12', '.pfx', '.pem', '.key', '.env', '.md', '.docx', '.diff', '.patch', '.log', '.py', '.bat', '.ps1', '.sh'];

function copiar(rel) {
  const origen = join(RAIZ, rel);
  if (!existsSync(origen)) {
    console.warn(`No existe y no se publica: ${rel}`);
    return;
  }
  const destino = join(SALIDA, rel);
  mkdirSync(dirname(destino), { recursive: true });
  cpSync(origen, destino, { recursive: true });
}

function archivos(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? archivos(p) : [p];
  });
}

rmSync(SALIDA, { recursive: true, force: true });
mkdirSync(SALIDA, { recursive: true });
APLICACION.forEach(copiar);
if (!SIN_DATOS) DATOS.forEach(copiar);
CARPETAS.forEach(copiar);

// Verificación: solo lo permitido y nada privado
const permitidos = new Set([...APLICACION, ...(SIN_DATOS ? [] : DATOS)]);
const errores = [];
for (const archivo of archivos(SALIDA)) {
  const rel = relative(SALIDA, archivo).split(sep).join('/');
  const nombre = rel.toLowerCase();
  if (EXTENSIONES_PROHIBIDAS.some((e) => nombre.endsWith(e)) || nombre.split('/').some((p) => p.startsWith('.'))) {
    errores.push(`privado: ${rel}`);
  } else if (!permitidos.has(rel) && !rel.startsWith('assets/')) {
    errores.push(`no autorizado: ${rel}`);
  }
}
if (errores.length) {
  console.error('ERROR: el sitio público tendría archivos no permitidos:\n' + errores.join('\n'));
  process.exit(1);
}
console.log(`Sitio público listo en _site (${archivos(SALIDA).length} archivos${SIN_DATOS ? ', sin datos' : ''}).`);
