// Módulo de Asignación de Tareas (solo Admin y Supervisor).
//
// Datos en Realtime Database:
//   taskSets/{setId}                             -> { nombre, habil?, sabado?, domingo? }
//                                                   cada horario es 'HH:MM-HH:MM' (24 h); si falta, el set no aplica ese día
//   taskCatalog/{taskId}                         -> { setId, tarea, detalle, dia, instrucciones, documento, activa }
//   taskAssignments/{uid}/{AAAA-MM-DD}/{taskId}  -> horario con que se programó, 'HH:MM-HH:MM'
//   teleworkAssignments/{uid}/{AAAA-MM-DD}       -> true (ese día el gestor trabaja remoto)
//
// Vista "Asignar tareas": filtro de fechas (Desde/Hasta) y una tabla con una fila por tarea en cada set
// donde existe (la tarea con su set y horario en la primera columna), columnas de lunes a viernes y luego
// sábado y domingo. En cada celda se elige el gestor para las fechas del rango que caen en ese día.
// Botón Descargar: cronograma asignado de las fechas cargadas, historial de un rango y limpieza de lo
// anterior a RETENCION_DIAS días.
//
// Las tareas del Excel "Tareas Riesgo/Tareas de Riesgo.xlsx" se crean en la base al abrir el módulo si aún no
// están. Cada fila se ubica por su horario en el set que lo tiene (8am-4pm Set 1, 3pm-11pm Set 2, 7pm-2am Set 3)
// Todas las tareas se pueden asignar cualquier día (columnas 2 a 8 con selector de gestor).
//
// Reglas del negocio:
//   - Un set agrupa tareas y tiene un horario para lunes a viernes, otro para sábado y otro para domingo
//     (por ejemplo, un Set 4 solo de fin de semana de 11am a 6pm). Los supervisores crean sets y cambian
//     sus horarios; las asignaciones futuras de sus tareas se actualizan con el cambio.
//   - Una tarea existe una sola vez por set (sin importar mayúsculas, tildes ni espacios) y puede existir
//     en varios sets. Cada tarea programada en un día tiene un solo gestor.
//   - La hora sale del set, pero en cada celda el supervisor puede poner una hora puntual (cualquier
//     'HH:MM-HH:MM') solo para esas fechas, sin cambiar el set.
//   - Un turno ya finalizado no se modifica. Durante el turno vigente se puede reasignar a otro gestor y la
//     tarea conserva su código; el gestor ve el cambio sin cerrar sesión.
//   - Un turno que cruza la medianoche pertenece a la fecha en que empieza; hasta una hora después de su fin
//     el gestor sigue viendo esas tareas.
//   - Horario y Teletrabajo se arman con esta programación: un gestor trabaja los horarios de los sets en los
//     que tiene tareas ese día; sin tareas, descansa.
//
// Lo que expone a app.js:
//   window.renderAsignacionModule()                  pinta la vista #view-asignacion
//   window.filasAsignadasHoyDesdeModulo(uid, filas)  filas (formato Excel) vigentes para un gestor
//   window.precargarAsignacionesHoy()                carga las asignaciones vigentes para Monitoreo
//   window.tareasAsignadasHoyDesdeModulo(nombre)     nombres de tareas vigentes para un gestor (Monitoreo)
//   window.vigilarAsignacionesGestor(uid, fn)        avisa cuando reasignan tareas del turno vigente
//   window.combinarHorarioConModulo(filas)           agrega al Horario las semanas programadas en la base
//   window.combinarTeletrabajoConModulo(bloques)     agrega a Teletrabajo las semanas programadas en la base
(function () {
    'use strict';

    const TIPOS = ['habil', 'sabado', 'domingo'];
    const NOMBRE_TIPO = { habil: 'Lunes a viernes', sabado: 'Sábado', domingo: 'Domingo' };
    const CORTO_TIPO = { habil: 'L-V', sabado: 'Sáb', domingo: 'Dom' };
    const MARGEN_CIERRE_MS = 60 * 60 * 1000;
    const LIMITES = { nombreSet: 60, tarea: 200, detalle: 2000, dia: 60, instrucciones: 4000, documento: 200 };
    const MAX_DIAS_RANGO = 62;
    const RETENCION_DIAS = 90;
    const SEMANAS_ATRAS_HORARIO = 4;
    const SEMANAS_ADELANTE_HORARIO = 8;
    const VARIA = '__varia__';
    const NOMBRES_DIA_LARGO = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
    const MESES = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
    const RE_HORARIO = /^([01][0-9]|2[0-3]):[0-5][0-9]-([01][0-9]|2[0-3]):[0-5][0-9]$/;
    const RE_FECHA = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
    const RE_ID_TAREA = /^\d{1,4}$/;
    const RE_UID = /^[A-Za-z0-9_-]{1,128}$/;
    const MAX_FILAS_EXCEL = 2000;
    const CACHE_SEMANAS_MS = 60 * 1000;
    const DIAS_TABLA = [1, 2, 3, 4, 5, 6, 0];   // columnas: lunes a viernes, sábado y domingo
    const RUTA_EXCEL_TAREAS = 'Tareas Riesgo/Tareas de Riesgo.xlsx';

    const estado = {
        sets: {},
        catalogo: {},
        gestores: [],
        uidsGestores: [],
        nombres: {},
        desde: null, hasta: null,
        fechas: [],
        original: {},            // fecha -> { 'taskId|día': { uid, valor } }   (día: 0 domingo ... 6 sábado)
        celdas: {},              // 'taskId|día' -> uid | VARIA
        tocadas: new Set(),
        horas: {},               // 'taskId|día' -> hora puntual 'HH:MM-HH:MM' | VARIA (sin clave = hora del set)
        horasTocadas: new Set(),
        teleOriginal: {},        // fecha -> { uid: true }
        teleCeldas: {},          // uid -> true | false | VARIA
        teleTocadas: new Set(),
        rangoPendiente: false,
        cambiosSinGuardar: false,
        pestana: 'programar',
        filtro: '',
        filtroSet: '',           // setId para ver y asignar un solo set (turno); '' = todos
        editandoTarea: null,
        excelRevisado: false,
        conteoHistorial: null,   // { limite, n } gestores con historial anterior al límite
        asignacionesHoy: null,
        nombresPorUid: {},
    };

    // ---------- utilidades ----------
    function esc(valor) {
        const s = valor === undefined || valor === null ? '' : String(valor);
        if (typeof escapeHTML === 'function') return escapeHTML(s);
        return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function fechaLocal(d) {
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }

    function parseFecha(s) {
        const [y, m, d] = String(s).split('-').map(Number);
        return new Date(y, m - 1, d);
    }

    function sumarDias(fecha, n) {
        const d = parseFecha(fecha);
        d.setDate(d.getDate() + n);
        return fechaLocal(d);
    }

    function lunesDe(fecha) {
        const d = parseFecha(fecha);
        const dia = d.getDay();
        d.setDate(d.getDate() - (dia === 0 ? 6 : dia - 1));
        return fechaLocal(d);
    }

    function tipoDeFecha(fecha) {
        const dia = parseFecha(fecha).getDay();
        return dia === 0 ? 'domingo' : dia === 6 ? 'sabado' : 'habil';
    }

    function puedeGestionar() {
        return typeof currentUser !== 'undefined' && currentUser &&
            (currentUser.role === 'Admin' || currentUser.role === 'Supervisor');
    }

    function uidActual() {
        if (typeof currentUser !== 'undefined' && currentUser && currentUser.uid) return currentUser.uid;
        try { return firebase.auth().currentUser.uid; } catch (e) { return null; }
    }

    function texto(valor, limite) {
        const s = valor === undefined || valor === null ? '' : String(valor).trim();
        return s.length > limite ? s.slice(0, limite) : s;
    }

    function normalizar(s) {
        return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
    }

    function hashTarea(a, b) {
        const raw = `${String(a).trim().toLowerCase()}::${String(b).trim().toLowerCase()}`;
        let hash = 0;
        for (let i = 0; i < raw.length; i++) {
            hash = ((hash << 5) - hash) + raw.charCodeAt(i);
            hash |= 0;
        }
        return Math.abs(hash) % 10000;
    }

    function idLibre(a, b, usados) {
        let candidato = hashTarea(a, b);
        let vueltas = 0;
        while (usados.has(candidato) && vueltas < 10000) {
            candidato = (candidato + 1) % 10000;
            vueltas++;
        }
        return candidato;
    }

    // Código del set a partir de su nombre: "Set 1" -> "set-1". El código no cambia si se renombra.
    function codigoSet(nombre) {
        return normalizar(nombre).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
    }

    // ---------- horarios ----------
    function minutos(hhmm) {
        const [h, m] = hhmm.split(':').map(Number);
        return h * 60 + m;
    }

    function horaAmPm(hhmm) {
        const [h, m] = hhmm.split(':').map(Number);
        const sufijo = h < 12 ? 'am' : 'pm';
        const h12 = h % 12 === 0 ? 12 : h % 12;
        return `${h12}${m ? ':' + String(m).padStart(2, '0') : ''}${sufijo}`;
    }

    // '19:00-02:00' -> '7pm - 2am'
    function etiquetaHorario(h) {
        if (!RE_HORARIO.test(String(h || ''))) return '';
        const [ini, fin] = h.split('-');
        return `${horaAmPm(ini)} - ${horaAmPm(fin)}`;
    }

    function cruzaMedianoche(h) {
        const [ini, fin] = h.split('-');
        return minutos(fin) <= minutos(ini);
    }

    function finDeTurno(fecha, h) {
        const [, fin] = h.split('-');
        const d = parseFecha(fecha);
        if (cruzaMedianoche(h)) d.setDate(d.getDate() + 1);
        const m = minutos(fin);
        d.setHours(Math.floor(m / 60), m % 60, 0, 0);
        return d;
    }

    function turnoFinalizado(fecha, h, ahora) {
        if (!RE_HORARIO.test(String(h || ''))) return false;
        return (ahora || new Date()) >= finDeTurno(fecha, h);
    }

    function horarioDeSet(s, tipo) {
        return s && RE_HORARIO.test(String(s[tipo] || '')) ? s[tipo] : null;
    }

    function etiquetaSet(s) {
        if (!s) return 'Sin set';
        const h = TIPOS.map((t) => horarioDeSet(s, t));
        if (h[0] && h[0] === h[1] && h[0] === h[2]) return `${s.nombre} · todos los días ${etiquetaHorario(h[0])}`;
        const partes = TIPOS.filter((t, i) => h[i]).map((t) => `${CORTO_TIPO[t]} ${etiquetaHorario(horarioDeSet(s, t))}`);
        return `${s.nombre} · ${partes.join(' · ') || 'sin horario'}`;
    }

    function setDeTarea(t, sets) {
        return t && t.setId ? (sets || estado.sets)[t.setId] || null : null;
    }

    function setsOrdenados() {
        return Object.keys(estado.sets).sort((a, b) =>
            String(estado.sets[a].nombre).localeCompare(String(estado.sets[b].nombre), 'es', { numeric: true }));
    }

    function tareaExistente(setId, tarea, excluirId) {
        const n = normalizar(tarea);
        return Object.keys(estado.catalogo).find((id) => id !== excluirId &&
            estado.catalogo[id].setId === setId && normalizar(estado.catalogo[id].tarea) === n) || null;
    }

    function entradaCatalogo(datos) {
        return {
            setId: String(datos.setId || ''),
            tarea: texto(datos.tarea, LIMITES.tarea),
            detalle: texto(datos.detalle, LIMITES.detalle),
            dia: texto(datos.dia, LIMITES.dia),
            instrucciones: texto(datos.instrucciones, LIMITES.instrucciones),
            documento: texto(datos.documento, LIMITES.documento),
            activa: datos.activa !== false,
        };
    }

    function filaDesdeCatalogo(id, t, sets, horario) {
        const s = setDeTarea(t, sets);
        return {
            'Set ': s ? s.nombre : 'Otros',
            'Tarea': t.tarea || '',
            'Detalle de Tarea': t.detalle || '',
            'Horario': etiquetaHorario(horario),
            'Día': t.dia || '',
            'Instrucciones': t.instrucciones || '',
            'Documento / Video de Apoyo': t.documento || '',
            id: Number(id),
        };
    }

    async function leerSetsYCatalogo() {
        const [setsSnap, catSnap] = await Promise.all([
            database.ref('taskSets').once('value'),
            database.ref('taskCatalog').once('value'),
        ]);
        return { sets: setsSnap.val() || {}, catalogo: catSnap.val() || {} };
    }

    // ---------- integración con app.js: gestor y monitoreo ----------

    // Tareas vigentes ahora para un gestor: { taskId: horario }, o null si no tiene asignaciones en la base.
    // Si sigue en curso un turno de ayer que cruzó la medianoche, se devuelven esas tareas.
    async function asignadasVigentes(uid) {
        const ahora = new Date();
        const hoy = fechaLocal(ahora);
        const ayer = sumarDias(hoy, -1);
        const [sAyer, sHoy] = await Promise.all([
            database.ref(`taskAssignments/${uid}/${ayer}`).once('value'),
            database.ref(`taskAssignments/${uid}/${hoy}`).once('value'),
        ]);
        const vAyer = sAyer.val() || {};
        const enCurso = {};
        Object.keys(vAyer).forEach((id) => {
            const h = vAyer[id];
            if (RE_HORARIO.test(String(h)) && cruzaMedianoche(h) &&
                ahora.getTime() < finDeTurno(ayer, h).getTime() + MARGEN_CIERRE_MS) enCurso[id] = h;
        });
        if (Object.keys(enCurso).length) return enCurso;
        const vHoy = sHoy.val();
        return vHoy && typeof vHoy === 'object' && Object.keys(vHoy).length ? vHoy : null;
    }

    async function filasAsignadasHoyDesdeModulo(uid, filasExcel) {
        if (!uid || !RE_UID.test(String(uid)) || typeof database === 'undefined') return null;
        const asignadas = await asignadasVigentes(uid);
        if (!asignadas) return null;
        // Solo las tareas asignadas: el costo no crece con el tamaño del catálogo
        const ids = Object.keys(asignadas).filter((id) => RE_ID_TAREA.test(id));
        const [setsSnap, ...tareas] = await Promise.all([
            database.ref('taskSets').once('value'),
            ...ids.map((id) => database.ref(`taskCatalog/${id}`).once('value')),
        ]);
        const sets = setsSnap.val() || {};
        const catalogo = {};
        ids.forEach((id, i) => { const t = tareas[i].val(); if (t) catalogo[id] = t; });
        const excelPorId = {};
        (filasExcel || []).forEach((r) => { if (r && r.id !== undefined) excelPorId[String(r.id)] = r; });
        const filas = [];
        Object.keys(asignadas).forEach((id) => {
            if (catalogo[id] && catalogo[id].setId) filas.push(filaDesdeCatalogo(id, catalogo[id], sets, asignadas[id]));
            else if (excelPorId[id]) filas.push(excelPorId[id]);
        });
        return filas;
    }

    async function precargarAsignacionesHoy() {
        if (!puedeGestionar() || typeof database === 'undefined') return;
        const [usersSnap, datos] = await Promise.all([database.ref('users').once('value'), leerSetsYCatalogo()]);
        const users = usersSnap.val() || {};
        const porUid = {};
        const nombres = {};
        const uids = Object.keys(users).filter((uid) => users[uid] && users[uid].role === 'Gestor');
        await Promise.all(uids.map(async (uid) => {
            const asignadas = await asignadasVigentes(uid);
            if (asignadas) {
                porUid[uid] = Object.keys(asignadas).map((id) => (datos.catalogo[id] ? datos.catalogo[id].tarea : null)).filter(Boolean);
                nombres[uid] = users[uid].name || '';
            }
        }));
        estado.asignacionesHoy = porUid;
        estado.nombresPorUid = nombres;
    }

    function tareasAsignadasHoyDesdeModulo(nombreGestor) {
        if (!estado.asignacionesHoy || !nombreGestor) return null;
        for (const uid of Object.keys(estado.asignacionesHoy)) {
            const nombre = estado.nombresPorUid[uid];
            if (nombre && typeof namesMatch === 'function' && namesMatch(nombre, nombreGestor)) return estado.asignacionesHoy[uid];
        }
        return null;
    }

    let vigilancia = [];
    function vigilarAsignacionesGestor(uid, alCambiar) {
        if (!uid || !RE_UID.test(String(uid)) || typeof database === 'undefined' || typeof alCambiar !== 'function') return;
        vigilancia.forEach(([r, h]) => r.off('value', h));
        vigilancia = [];
        const hoy = fechaLocal(new Date());
        let espera = null;
        [hoy, sumarDias(hoy, -1)].forEach((f) => {
            const r = database.ref(`taskAssignments/${uid}/${f}`);
            let primera = true;
            const h = r.on('value', () => {
                if (primera) { primera = false; return; }
                clearTimeout(espera);
                espera = setTimeout(alCambiar, 1500);
            }, (err) => console.warn('No se pueden vigilar las asignaciones:', err && err.code));
            vigilancia.push([r, h]);
        });
    }

    // ---------- integración con app.js: Horario y Teletrabajo ----------
    async function gestoresVisibles() {
        if (puedeGestionar()) {
            const snap = await database.ref('users').once('value');
            const users = snap.val() || {};
            return Object.keys(users)
                .filter((uid) => users[uid] && users[uid].role === 'Gestor' && users[uid].approved === true)
                .map((uid) => ({ uid, name: users[uid].name || 'Sin nombre' }));
        }
        const uid = uidActual();
        return uid && typeof currentUser !== 'undefined' && currentUser ? [{ uid, name: currentUser.name || '' }] : [];
    }

    // Horario y Teletrabajo piden lo mismo al iniciar: se comparte una lectura durante CACHE_SEMANAS_MS.
    let cacheSemanas = null;
    let temporizadorFechas = null;
    let secuenciaRango = 0;
    function semanasProgramadas() {
        const ahora = Date.now();
        if (cacheSemanas && ahora - cacheSemanas.t < CACHE_SEMANAS_MS) return cacheSemanas.promesa;
        const promesa = leerSemanasProgramadas();
        cacheSemanas = { t: ahora, promesa };
        promesa.catch(() => { cacheSemanas = null; });
        return promesa;
    }

    async function leerSemanasProgramadas() {
        if (typeof database === 'undefined') return { semanas: [], gestores: [], horariosPorGestor: {}, telePorGestor: {} };
        const hoy = fechaLocal(new Date());
        const desde = sumarDias(lunesDe(hoy), -7 * SEMANAS_ATRAS_HORARIO);
        const hasta = sumarDias(lunesDe(hoy), 7 * SEMANAS_ADELANTE_HORARIO - 1);
        const gestores = await gestoresVisibles();
        const horariosPorGestor = {};
        const telePorGestor = {};
        const lunesConDatos = new Set();
        await Promise.all(gestores.map(async (g) => {
            const [sa, st] = await Promise.all([
                database.ref(`taskAssignments/${g.uid}`).orderByKey().startAt(desde).endAt(hasta).once('value'),
                database.ref(`teleworkAssignments/${g.uid}`).orderByKey().startAt(desde).endAt(hasta).once('value'),
            ]);
            const asig = sa.val() || {};
            const tele = st.val() || {};
            horariosPorGestor[g.uid] = {};
            Object.keys(asig).forEach((f) => {
                const horarios = [...new Set(Object.values(asig[f] || {}).filter((h) => RE_HORARIO.test(String(h))))]
                    .sort((a, b) => minutos(a.split('-')[0]) - minutos(b.split('-')[0]));
                if (horarios.length) {
                    horariosPorGestor[g.uid][f] = horarios;
                    lunesConDatos.add(lunesDe(f));
                }
            });
            telePorGestor[g.uid] = {};
            Object.keys(tele).forEach((f) => {
                if (tele[f] === true) { telePorGestor[g.uid][f] = true; lunesConDatos.add(lunesDe(f)); }
            });
        }));
        gestores.sort((a, b) => a.name.localeCompare(b.name, 'es'));
        const semanas = [...lunesConDatos].sort().map((lunes) => ({ lunes, dias: [0, 1, 2, 3, 4, 5, 6].map((i) => sumarDias(lunes, i)) }));
        return { semanas, gestores, horariosPorGestor, telePorGestor };
    }

    function textoCorto(fecha) {
        const d = parseFecha(fecha);
        return `${d.getDate()} ${MESES[d.getMonth()]}`;
    }

    function lunesDeFilaHorario(fila) {
        const fechas = [];
        for (let c = 1; c < (fila || []).length; c++) {
            const v = fila[c];
            if (typeof v === 'number' && !isNaN(v)) {
                const u = new Date(Date.UTC(1899, 11, 30) + v * 86400000);
                fechas.push(new Date(u.getUTCFullYear(), u.getUTCMonth(), u.getUTCDate()));
            } else if (typeof v === 'string' && /^\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(v.trim())) {
                const p = v.trim().split(/[-/T ]/).map(Number);
                fechas.push(new Date(p[0], p[1] - 1, p[2]));
            }
        }
        if (!fechas.length) return null;
        return lunesDe(fechaLocal(new Date(Math.min(...fechas))));
    }

    function esFilaDeFechas(filas, i) {
        const fila = filas[i];
        const siguiente = filas[i + 1];
        return !!(fila && fila.length > 1 && lunesDeFilaHorario(fila) &&
            siguiente && siguiente.length > 1 && (siguiente[1] === 'Lunes' || siguiente[1] === 'Martes'));
    }

    // Filas del Horario con las semanas programadas en la base (reemplazan a las del Excel), en orden de fecha.
    async function combinarHorarioConModulo(filasExcel) {
        const filas = Array.isArray(filasExcel) ? filasExcel : [];
        const { semanas, gestores, horariosPorGestor } = await semanasProgramadas();
        if (!semanas.length) return filas;
        const semanasBase = new Set(semanas.map((s) => s.lunes));
        const prefijo = [];
        const bloques = [];
        let i = 0;
        while (i < filas.length) {
            if (esFilaDeFechas(filas, i)) {
                const inicio = i;
                let fin = i + 2;
                while (fin < filas.length) {
                    const r = filas[fin];
                    if (!r || !r[0] || String(r[0]).trim() === '' || String(r[0]).trim().toUpperCase() === 'GESTOR') break;
                    fin++;
                }
                bloques.push({ lunes: lunesDeFilaHorario(filas[inicio]), filas: filas.slice(inicio, fin) });
                i = fin;
            } else {
                if (!bloques.length) prefijo.push(filas[i]);
                i++;
            }
        }
        const deBase = semanas.map((s) => {
            const filasBloque = [
                [''].concat(s.dias),
                [''].concat(s.dias.map((f) => NOMBRES_DIA_LARGO[parseFecha(f).getDay()])),
            ];
            gestores.forEach((g) => {
                filasBloque.push([g.name].concat(s.dias.map((f) => {
                    const horarios = (horariosPorGestor[g.uid] || {})[f];
                    return horarios ? horarios.map(etiquetaHorario).join(' / ') : 'Descansa';
                })));
            });
            return { lunes: s.lunes, filas: filasBloque };
        });
        const todos = bloques.filter((b) => !semanasBase.has(b.lunes)).concat(deBase)
            .sort((a, b) => String(a.lunes).localeCompare(String(b.lunes)));
        const resultado = prefijo.slice();
        todos.forEach((b) => { resultado.push(...b.filas); resultado.push([]); });
        return resultado;
    }

    async function combinarTeletrabajoConModulo(bloquesExcel, rangoDeBloque) {
        const bloques = Array.isArray(bloquesExcel) ? bloquesExcel : [];
        const { semanas, gestores, telePorGestor } = await semanasProgramadas();
        if (!semanas.length) return bloques;
        const semanasBase = new Set(semanas.map((s) => s.lunes));
        const rango = (b) => b.rango || (typeof rangoDeBloque === 'function' ? rangoDeBloque(b) : null);
        const conservados = bloques.filter((b) => {
            const r = rango(b);
            return !(r && r.inicio && semanasBase.has(lunesDe(fechaLocal(r.inicio))));
        });
        const deBase = semanas.map((s) => ({
            label: `Semana del ${textoCorto(s.dias[0])} al ${textoCorto(s.dias[6])} ${parseFecha(s.dias[6]).getFullYear()}`,
            rango: { inicio: parseFecha(s.dias[0]), fin: parseFecha(s.dias[6]) },
            data: gestores.map((g) => ({
                gestor: g.name,
                dia: s.dias.filter((f) => (telePorGestor[g.uid] || {})[f]).map((f) => NOMBRES_DIA_LARGO[parseFecha(f).getDay()]).join(', '),
            })),
        }));
        return conservados.concat(deBase).sort((a, b) => {
            const ra = rango(a);
            const rb = rango(b);
            return (ra && ra.inicio ? ra.inicio.getTime() : 0) - (rb && rb.inicio ? rb.inicio.getTime() : 0);
        });
    }

    // ---------- carga de datos del módulo ----------
    async function cargarBase() {
        const [datos, usersSnap] = await Promise.all([leerSetsYCatalogo(), database.ref('users').once('value')]);
        estado.sets = datos.sets;
        estado.catalogo = datos.catalogo;
        const users = usersSnap.val() || {};
        estado.uidsGestores = Object.keys(users).filter((uid) => users[uid] && users[uid].role === 'Gestor');
        estado.nombres = {};
        estado.uidsGestores.forEach((uid) => { estado.nombres[uid] = users[uid].name || 'Sin nombre'; });
        estado.gestores = estado.uidsGestores
            .filter((uid) => users[uid].approved === true)
            .map((uid) => ({ uid, name: users[uid].name || 'Sin nombre' }))
            .sort((a, b) => a.name.localeCompare(b.name, 'es'));
    }

    // ---------- tareas del Excel "Tareas de Riesgo" ----------
    // '8am - 4pm' -> '08:00-16:00'; '7pm - 2 am' -> '19:00-02:00'
    function horarioDesdeExcel(textoHorario) {
        const partes = [...String(textoHorario || '').toLowerCase().matchAll(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)/g)];
        if (partes.length !== 2) return null;
        const hhmm = (p) => {
            let h = Number(p[1]) % 12;
            if (p[3] === 'pm') h += 12;
            return `${String(h).padStart(2, '0')}:${p[2] || '00'}`;
        };
        const h = `${hhmm(partes[0])}-${hhmm(partes[1])}`;
        return RE_HORARIO.test(h) ? h : null;
    }

    // 'Set 1 Sábado' -> 'sabado'; 'Set 2 Tarde' -> 'habil'
    function tipoDesdeSetExcel(setExcel) {
        const n = normalizar(setExcel);
        return n.includes('sabado') ? 'sabado' : n.includes('domingo') ? 'domingo' : 'habil';
    }

    // Mismos códigos que loadExcelTasks() en app.js, para no chocar con el progreso guardado de esas tareas.
    function idsDelExcel(filas) {
        const usados = new Set();
        filas.forEach((r) => usados.add(idLibre(r['Set '] || r['Set'] || 'Otros', r['Tarea'] || '', usados)));
        return usados;
    }

    // Plan de importación: sets que faltan y tareas que faltan. Cada fila del Excel se ubica en el set
    // que tiene ese horario ese tipo de día (8am-4pm -> Set 1, 3pm-11pm -> Set 2, 7pm-2am -> Set 3);
    // si no existe, se crea "Set N" con ese horario todos los días.
    function planImportacion(filas, sets, catalogo) {
        const nuevosSets = {};
        const todos = () => Object.assign({}, sets, nuevosSets);
        const buscarSet = (h, tipo) => {
            const t = todos();
            return Object.keys(t).find((id) => horarioDeSet(t[id], tipo) === h) ||
                Object.keys(t).find((id) => horarioDeSet(t[id], 'habil') === h) || null;
        };
        const validas = filas
            .map((r) => ({ tarea: texto(String(r['Tarea'] || '').replace(/\s+/g, ' '), LIMITES.tarea), horario: horarioDesdeExcel(r['Horario']), tipo: tipoDesdeSetExcel(r['Set '] || r['Set']), fila: r }))
            .filter((r) => r.tarea && r.horario);
        [...new Set(validas.map((r) => r.horario))]
            .sort((a, b) => minutos(a.split('-')[0]) - minutos(b.split('-')[0]))
            .forEach((h) => {
                if (validas.some((r) => r.horario === h && buscarSet(h, r.tipo))) return;
                const nombres = new Set(Object.values(todos()).map((x) => normalizar(x.nombre)));
                let n = 1;
                while (todos()[codigoSet(`Set ${n}`)] || nombres.has(normalizar(`Set ${n}`))) n++;
                nuevosSets[codigoSet(`Set ${n}`)] = { nombre: `Set ${n}`, habil: h, sabado: h, domingo: h };
            });
        const tareas = {};
        validas.forEach((r) => {
            const setId = buscarSet(r.horario, r.tipo);
            if (!setId) return;
            const clave = `${setId}|${normalizar(r.tarea)}`;
            if (!tareas[clave]) {
                tareas[clave] = { setId, tarea: r.tarea, detalle: r.fila['Detalle de Tarea'], dia: r.fila['Día'],
                    instrucciones: r.fila['Instrucciones'], documento: r.fila['Documento / Video de Apoyo'] };
            }
        });
        const existentes = new Set(Object.keys(catalogo).map((id) => `${catalogo[id].setId}|${normalizar(catalogo[id].tarea)}`));
        const usados = new Set(Object.keys(catalogo).map(Number));
        idsDelExcel(filas).forEach((id) => usados.add(id));
        const nuevasTareas = {};
        Object.keys(tareas).sort().forEach((clave) => {
            if (existentes.has(clave)) return;
            const t = tareas[clave];
            const id = idLibre(t.setId, t.tarea, usados);
            usados.add(id);
            nuevasTareas[String(id)] = entradaCatalogo({ ...t, activa: true });
        });
        return { nuevosSets, nuevasTareas };
    }

    async function leerExcelTareas() {
        if (typeof XLSX === 'undefined' || typeof fetch !== 'function') return [];
        const resp = await fetch(encodeURI(RUTA_EXCEL_TAREAS) + '?t=' + Date.now());
        if (!resp.ok) return [];
        const libro = XLSX.read(await resp.arrayBuffer(), { type: 'array' });
        return XLSX.utils.sheet_to_json(libro.Sheets[libro.SheetNames[0]], { defval: '' }).slice(0, MAX_FILAS_EXCEL);
    }

    // Crea en la base las tareas del Excel que aún no están (y los sets que necesiten). Las tareas creadas
    // a mano, editadas o desactivadas no se tocan. Devuelve cuántas tareas creó.
    async function importarTareasExcel() {
        const filas = await leerExcelTareas();
        if (!filas.length) return 0;
        const datos = await leerSetsYCatalogo();
        const { nuevosSets, nuevasTareas } = planImportacion(filas, datos.sets, datos.catalogo);
        const updates = {};
        Object.keys(nuevosSets).forEach((id) => { updates[`taskSets/${id}`] = nuevosSets[id]; });
        Object.keys(nuevasTareas).forEach((id) => { updates[`taskCatalog/${id}`] = nuevasTareas[id]; });
        if (Object.keys(updates).length) await database.ref().update(updates);
        return Object.keys(nuevasTareas).length;
    }

    function fechasDelRango(desde, hasta) {
        const fechas = [];
        const d = parseFecha(desde);
        const fin = parseFecha(hasta);
        let guardia = 0;
        while (d <= fin && guardia < 400) {
            fechas.push(fechaLocal(d));
            d.setDate(d.getDate() + 1);
            guardia++;
        }
        return fechas;
    }

    function diasEntre(desde, hasta) {
        return Math.round((parseFecha(hasta) - parseFecha(desde)) / 86400000) + 1;
    }

    function diaDeFecha(fecha) {
        return parseFecha(fecha).getDay();
    }

    function tipoDeDia(dia) {
        return dia === 0 ? 'domingo' : dia === 6 ? 'sabado' : 'habil';
    }

    function fechasDelDia(dia) {
        return estado.fechas.filter((f) => diaDeFecha(f) === dia);
    }

    // Hora de una celda: la del set para ese tipo de día; si el set no tiene horario ese día (por ejemplo
    // un set solo de fin de semana), la primera que tenga (lunes a viernes, sábado, domingo).
    function horarioCelda(taskId, dia) {
        const s = setDeTarea(estado.catalogo[taskId]);
        return horarioDeSet(s, tipoDeDia(dia)) || TIPOS.map((t) => horarioDeSet(s, t)).find(Boolean) || null;
    }

    // Toda tarea activa con set se puede asignar cualquier día de la semana (columnas 2 a 8).
    function celdaAplica(taskId, dia) {
        return !!horarioCelda(taskId, dia);
    }

    // Devuelve false si mientras cargaba se pidió otro rango (la carga más reciente es la que vale).
    async function cargarRango(desde, hasta) {
        const turno = ++secuenciaRango;
        const fechas = fechasDelRango(desde, hasta);
        const original = {};
        const teleOriginal = {};
        fechas.forEach((f) => { original[f] = {}; teleOriginal[f] = {}; });
        await Promise.all(estado.uidsGestores.map(async (uid) => {
            const [sa, st] = await Promise.all([
                database.ref(`taskAssignments/${uid}`).orderByKey().startAt(desde).endAt(hasta).once('value'),
                database.ref(`teleworkAssignments/${uid}`).orderByKey().startAt(desde).endAt(hasta).once('value'),
            ]);
            const asig = sa.val() || {};
            const tele = st.val() || {};
            fechas.forEach((f) => {
                const dia = diaDeFecha(f);
                Object.keys(asig[f] || {}).forEach((id) => {
                    original[f][`${id}|${dia}`] = { uid, valor: asig[f][id] };
                });
                if (tele[f] === true) teleOriginal[f][uid] = true;
            });
        }));

        const celdas = {};
        const horas = {};
        [0, 1, 2, 3, 4, 5, 6].forEach((dia) => {
            const delDia = fechas.filter((f) => diaDeFecha(f) === dia);
            const claves = new Set();
            delDia.forEach((f) => Object.keys(original[f]).forEach((k) => claves.add(k)));
            claves.forEach((clave) => {
                const valores = new Set(delDia.map((f) => (original[f][clave] ? original[f][clave].uid : '')));
                if (valores.size > 1) celdas[clave] = VARIA;
                else if ([...valores][0]) celdas[clave] = [...valores][0];
                const horario = horarioCelda(clave.split('|')[0], dia);
                const usadas = new Set(delDia.filter((f) => original[f][clave]).map((f) => original[f][clave].valor));
                if (usadas.size > 1) horas[clave] = VARIA;
                else if (usadas.size === 1 && [...usadas][0] !== horario) horas[clave] = [...usadas][0];
            });
        });
        const teleCeldas = {};
        estado.uidsGestores.forEach((uid) => {
            const valores = new Set(fechas.map((f) => !!teleOriginal[f][uid]));
            if (valores.size > 1) teleCeldas[uid] = VARIA;
            else if (valores.has(true)) teleCeldas[uid] = true;
        });

        if (turno !== secuenciaRango) return false;
        Object.assign(estado, {
            desde, hasta, fechas, original, celdas, teleOriginal, teleCeldas,
            horas, horasTocadas: new Set(), tocadas: new Set(), teleTocadas: new Set(), rangoPendiente: false, cambiosSinGuardar: false,
        });
        return true;
    }

    // Lo que debe quedar guardado en una fecha: { 'uid|taskId': horario }. Los turnos finalizados no cambian.
    function asignacionDelDia(fecha, ahora) {
        const dia = diaDeFecha(fecha);
        const tipo = tipoDeDia(dia);
        const resultado = {};
        const original = estado.original[fecha] || {};
        const claves = new Set(Object.keys(original));
        estado.tocadas.forEach((c) => { if (c.endsWith(`|${dia}`)) claves.add(c); });
        estado.horasTocadas.forEach((c) => { if (c.endsWith(`|${dia}`) && estado.celdas[c]) claves.add(c); });
        claves.forEach((clave) => {
            const id = clave.split('|')[0];
            const antes = original[clave];
            if (antes && turnoFinalizado(fecha, antes.valor, ahora)) {
                resultado[`${antes.uid}|${id}`] = antes.valor;
                return;
            }
            const t = estado.catalogo[id];
            const horarioSet = horarioCelda(id, dia);
            const h = estado.horas[clave];
            const horaCelda = h && h !== VARIA ? h : null;
            let horario;
            if (estado.horasTocadas.has(clave) && h !== VARIA) horario = horaCelda || horarioSet;
            else horario = antes ? antes.valor : (horaCelda || horarioSet);
            let uid = antes ? antes.uid : '';
            if (estado.tocadas.has(clave)) {
                const v = estado.celdas[clave];
                if (v !== VARIA) uid = v || '';
            }
            if (!uid || !t || t.activa === false || !horario || (!antes && !celdaAplica(id, dia))) return;
            if (turnoFinalizado(fecha, horario, ahora)) {
                if (antes) resultado[`${antes.uid}|${id}`] = antes.valor;
                return;
            }
            resultado[`${uid}|${id}`] = horario;
        });
        return resultado;
    }

    function teleDelDia(fecha) {
        const dia = Object.assign({}, estado.teleOriginal[fecha] || {});
        estado.teleTocadas.forEach((uid) => {
            const v = estado.teleCeldas[uid];
            if (v === true) dia[uid] = true;
            else if (v !== VARIA) delete dia[uid];
        });
        return dia;
    }

    // Escribe tarea por tarea solo lo que cambió.
    async function guardarRango() {
        const ahora = new Date();
        const updates = {};
        estado.fechas.forEach((fecha) => {
            const antes = {};
            Object.keys(estado.original[fecha] || {}).forEach((clave) => {
                const o = estado.original[fecha][clave];
                antes[`${o.uid}|${clave.split('|')[0]}`] = o.valor;
            });
            const nuevo = asignacionDelDia(fecha, ahora);
            if (!RE_FECHA.test(fecha)) return;
            new Set([...Object.keys(antes), ...Object.keys(nuevo)]).forEach((k) => {
                if (antes[k] !== nuevo[k]) {
                    const [uid, id] = k.split('|');
                    if (!RE_UID.test(uid) || !RE_ID_TAREA.test(id) || (nuevo[k] && !RE_HORARIO.test(nuevo[k]))) return;
                    updates[`taskAssignments/${uid}/${fecha}/${id}`] = nuevo[k] || null;
                }
            });
            const teleAntes = estado.teleOriginal[fecha] || {};
            const teleNuevo = teleDelDia(fecha);
            new Set([...Object.keys(teleAntes), ...Object.keys(teleNuevo)]).forEach((uid) => {
                if (!RE_UID.test(uid)) return;
                if (!!teleAntes[uid] !== !!teleNuevo[uid]) updates[`teleworkAssignments/${uid}/${fecha}`] = teleNuevo[uid] ? true : null;
            });
        });
        if (Object.keys(updates).length > 0) {
            await database.ref().update(updates);
            cacheSemanas = null;
        }
        return Object.keys(updates).length;
    }

    // ---------- descarga e historial ----------
    async function filasHistorial(desde, hasta) {
        const filas = [];
        await Promise.all(estado.uidsGestores.map(async (uid) => {
            const [sa, st] = await Promise.all([
                database.ref(`taskAssignments/${uid}`).orderByKey().startAt(desde).endAt(hasta).once('value'),
                database.ref(`teleworkAssignments/${uid}`).orderByKey().startAt(desde).endAt(hasta).once('value'),
            ]);
            const asig = sa.val() || {};
            const tele = st.val() || {};
            new Set([...Object.keys(asig), ...Object.keys(tele)]).forEach((f) => {
                const ids = Object.keys(asig[f] || {});
                const base = { Fecha: f, Día: NOMBRES_DIA_LARGO[parseFecha(f).getDay()] };
                const remoto = tele[f] === true ? 'Sí' : 'No';
                if (!ids.length) {
                    filas.push({ ...base, Set: '', Horario: '', Tarea: '', Gestor: estado.nombres[uid] || uid, Teletrabajo: remoto });
                    return;
                }
                ids.forEach((id) => {
                    const t = estado.catalogo[id];
                    const s = setDeTarea(t);
                    filas.push({
                        ...base,
                        Set: s ? s.nombre : '',
                        Horario: etiquetaHorario(asig[f][id]),
                        Tarea: t ? t.tarea : `Tarea #${id} (ya no está en el catálogo)`,
                        Gestor: estado.nombres[uid] || uid,
                        Teletrabajo: remoto,
                    });
                });
            });
        }));
        return filas.sort((a, b) => a.Fecha.localeCompare(b.Fecha) || a.Set.localeCompare(b.Set, 'es', { numeric: true }) ||
            a.Tarea.localeCompare(b.Tarea, 'es') || a.Gestor.localeCompare(b.Gestor, 'es'));
    }

    // hojas: [{ nombre, filas }]
    function descargarExcel(hojas, nombreArchivo) {
        if (typeof XLSX === 'undefined') throw new Error('La librería de Excel no está disponible.');
        const libro = XLSX.utils.book_new();
        hojas.forEach(({ nombre, filas }) => {
            const hoja = XLSX.utils.json_to_sheet(filas.length ? filas : [{ Tarea: 'Sin asignaciones en el rango' }]);
            XLSX.utils.book_append_sheet(libro, hoja, nombre);
        });
        XLSX.writeFile(libro, nombreArchivo);
    }

    function fechaLimiteHistorial() {
        return sumarDias(fechaLocal(new Date()), -RETENCION_DIAS);
    }

    async function limpiarHistorialAnterior(limite) {
        const hastaBorrar = sumarDias(limite, -1);
        const updates = {};
        await Promise.all(estado.uidsGestores.map(async (uid) => {
            const [sa, st] = await Promise.all([
                database.ref(`taskAssignments/${uid}`).orderByKey().startAt('0000-00-00').endAt(hastaBorrar).once('value'),
                database.ref(`teleworkAssignments/${uid}`).orderByKey().startAt('0000-00-00').endAt(hastaBorrar).once('value'),
            ]);
            Object.keys(sa.val() || {}).forEach((f) => { updates[`taskAssignments/${uid}/${f}`] = null; });
            Object.keys(st.val() || {}).forEach((f) => { updates[`teleworkAssignments/${uid}/${f}`] = null; });
        }));
        if (Object.keys(updates).length) await database.ref().update(updates);
        cacheSemanas = null;
        estado.conteoHistorial = null;
        return Object.keys(updates).length;
    }

    // Cuántos gestores tienen historial anterior al límite. Lee como máximo una fecha por gestor y se
    // guarda en caché hasta la próxima limpieza o recarga del módulo.
    async function gestoresConHistorialAnterior(limite) {
        if (estado.conteoHistorial && estado.conteoHistorial.limite === limite) return estado.conteoHistorial.n;
        const hastaContar = sumarDias(limite, -1);
        const res = await Promise.all(estado.uidsGestores.map((uid) =>
            database.ref(`taskAssignments/${uid}`).orderByKey().endAt(hastaContar).limitToFirst(1).once('value')
                .then((s) => (s.val() ? 1 : 0))));
        const n = res.reduce((a, b) => a + b, 0);
        estado.conteoHistorial = { limite, n };
        return n;
    }

    // ---------- vista ----------
    function aviso(mensaje, tipo) {
        const el = document.getElementById('asigAviso');
        if (!el) return;
        el.style.color = tipo === 'error' ? 'var(--danger)' : tipo === 'ok' ? 'var(--success)' : 'var(--text-secondary)';
        el.textContent = mensaje || '';
    }

    async function renderAsignacionModule() {
        const vista = document.getElementById('view-asignacion');
        if (!vista) return;
        if (!puedeGestionar()) {
            vista.innerHTML = '<p style="color: var(--text-secondary);">Este módulo es solo para Supervisores y Administradores.</p>';
            return;
        }
        const pestanas = [['programar', 'Asignar tareas'], ['catalogo', 'Sets y tareas']];
        vista.innerHTML = `
            <h2 class="panel-title" style="margin-bottom: 15px; color: var(--accent-primary);"><i class='bx bx-task'></i> Asignación de Tareas</h2>
            <div style="display: flex; gap: 10px; margin-bottom: 15px; flex-wrap: wrap;">
                ${pestanas.map(([id, nombre]) => `<button class="btn ${estado.pestana === id ? 'btn-primary' : 'btn-outline'}" data-pestana="${id}">${nombre}</button>`).join('')}
            </div>
            <div id="asigAviso" style="min-height: 20px; margin-bottom: 10px; font-size: 13px;"></div>
            <div id="asigContenido" class="glass-panel" style="padding: 20px;">Cargando...</div>`;
        vista.querySelectorAll('[data-pestana]').forEach((b) => b.addEventListener('click', () => {
            if (estado.cambiosSinGuardar && b.dataset.pestana !== estado.pestana &&
                !confirm('Hay cambios sin guardar en la asignación. ¿Salir sin guardar?')) return;
            estado.pestana = b.dataset.pestana;
            renderAsignacionModule();
        }));
        try {
            await cargarBase();
            if (!estado.excelRevisado) {
                estado.excelRevisado = true;
                try {
                    const creadas = await importarTareasExcel();
                    if (creadas) {
                        await cargarBase();
                        aviso(`Se cargaron ${creadas} tareas del Excel Tareas de Riesgo.`, 'ok');
                    }
                } catch (e) {
                    console.warn('No se pudieron cargar las tareas del Excel:', e);
                }
            }
            if (estado.pestana === 'programar') {
                if (!estado.desde) {
                    const hoy = fechaLocal(new Date());
                    estado.desde = hoy;
                    estado.hasta = sumarDias(hoy, 6);
                }
                if (!estado.cambiosSinGuardar) await cargarRango(estado.desde, estado.hasta);
                pintarProgramar();
            } else {
                pintarCatalogo();
            }
        } catch (e) {
            console.error('Módulo de asignación:', e);
            const cont = document.getElementById('asigContenido');
            if (cont) cont.innerHTML = '<p style="color: var(--danger);">No se pudieron cargar los datos del módulo. Revisa tu sesión e inténtalo de nuevo.</p>';
        }
    }

    function textoRango() {
        const n = estado.fechas.length;
        if (n === 0) return 'El rango no tiene días.';
        return `${n} ${n === 1 ? 'día' : 'días'} del ${estado.desde} al ${estado.hasta}. Cada columna aplica a las fechas del rango que caen en ese día. Los turnos ya finalizados no se modifican.`;
    }

    // ¿Todas las fechas de ese día de la semana en el rango ya terminaron para ese horario?
    function diaBloqueado(dia, horario, ahora) {
        const fs = fechasDelDia(dia);
        return fs.length === 0 || !horario || fs.every((f) => turnoFinalizado(f, horario, ahora));
    }

    // Una fila por tarea en cada set donde existe, ordenadas por tarea y luego por set.
    // Con todas=true no aplica los filtros de la vista (para descargar el cronograma completo).
    function filasTabla(todas) {
        const filtro = todas ? '' : normalizar(estado.filtro);
        const filtroSet = todas ? '' : estado.filtroSet;
        return Object.keys(estado.catalogo)
            .filter((id) => {
                const t = estado.catalogo[id];
                const s = setDeTarea(t);
                if (!t || t.activa === false || !s) return false;
                if (filtroSet && t.setId !== filtroSet) return false;
                return !filtro || normalizar(t.tarea).includes(filtro) || normalizar(s.nombre).includes(filtro);
            })
            .sort((a, b) => {
                const ta = estado.catalogo[a];
                const tb = estado.catalogo[b];
                return ta.tarea.localeCompare(tb.tarea, 'es') ||
                    String(estado.sets[ta.setId].nombre).localeCompare(String(estado.sets[tb.setId].nombre), 'es', { numeric: true });
            });
    }

    // Cuántas tareas por día tiene cada gestor en el rango, con los cambios sin guardar
    function resumenHTML() {
        const ahora = new Date();
        const totales = {};
        estado.fechas.forEach((f) => {
            Object.keys(asignacionDelDia(f, ahora)).forEach((k) => {
                const uid = k.split('|')[0];
                totales[uid] = (totales[uid] || 0) + 1;
            });
        });
        return estado.gestores.map((g) => {
            const n = totales[g.uid] || 0;
            return `<span style="display: inline-block; padding: 4px 10px; margin: 3px; border-radius: 12px; border: 1px solid var(--glass-border); font-size: 12px; color: ${n ? 'var(--text-primary)' : 'var(--text-secondary)'};">${esc(g.name)}: ${n}</span>`;
        }).join('');
    }

    function fechasCortas(fechas) {
        if (!fechas.length) return 'sin fechas';
        if (fechas.length > 3) return `${fechas.length} fechas`;
        return fechas.map(textoCorto).join(', ');
    }

    // Cronograma de las fechas cargadas con el mismo formato de la tabla (lo guardado en la base).
    function filasCronograma() {
        const nombre = (uid) => estado.nombres[uid] || uid;
        return filasTabla(true).map((id) => {
            const t = estado.catalogo[id];
            const s = setDeTarea(t);
            const fila = { Tarea: t.tarea, Set: s.nombre, Horario: etiquetaSet(s).replace(`${s.nombre} · `, '') };
            DIAS_TABLA.forEach((dia) => {
                const partes = [];
                fechasDelDia(dia).forEach((f) => {
                    const o = (estado.original[f] || {})[`${id}|${dia}`];
                    if (!o) return;
                    const extra = o.valor !== horarioCelda(id, dia) ? ` (${etiquetaHorario(o.valor)})` : '';
                    const txt = `${nombre(o.uid)}${extra}`;
                    if (!partes.includes(txt)) partes.push(txt);
                });
                fila[NOMBRES_DIA_LARGO[dia]] = partes.join(' / ');
            });
            return fila;
        });
    }

    function pintarProgramar() {
        const cont = document.getElementById('asigContenido');
        if (!cont) return;
        const ahora = new Date();
        const filas = filasTabla();
        const opciones = (valor) => {
            const lista = ['<option value="">—</option>'];
            if (valor === VARIA) lista.push(`<option value="${VARIA}" selected>(varía según la fecha)</option>`);
            estado.gestores.forEach((g) => lista.push(`<option value="${esc(g.uid)}"${g.uid === valor ? ' selected' : ''}>${esc(g.name)}</option>`));
            return lista.join('');
        };
        const controlHora = (clave, horarioSet) => {
            const h = estado.horas[clave];
            const puntual = h && h !== VARIA ? h : null;
            const [ini, fin] = (puntual || horarioSet).split('-');
            const resumen = h === VARIA ? 'Hora: varía según la fecha'
                : puntual ? `Hora puntual: ${etiquetaHorario(puntual)}` : 'Otra hora';
            return `<details data-hora="${esc(clave)}" style="font-size: 11px; margin-top: 2px;">
                <summary style="cursor: pointer; color: ${puntual || h === VARIA ? 'var(--accent-primary)' : 'var(--text-secondary)'};">${esc(resumen)}</summary>
                <div style="display: flex; flex-wrap: wrap; gap: 4px; align-items: center; margin-top: 4px;">
                    <input type="time" class="modern-input" data-hini="${esc(clave)}" value="${esc(ini)}" style="width: 100px;">
                    <span>a</span>
                    <input type="time" class="modern-input" data-hfin="${esc(clave)}" value="${esc(fin)}" style="width: 100px;">
                    <button class="btn btn-outline" data-haplicar="${esc(clave)}" style="padding: 2px 8px; font-size: 11px;">Aplicar</button>
                    <button class="btn btn-outline" data-hquitar="${esc(clave)}" style="padding: 2px 8px; font-size: 11px;">Hora del set</button>
                </div>
            </details>`;
        };
        const punto = '<span style="color: var(--text-secondary);" title="La tarea no aplica ese día en este set">·</span>';
        const celda = (taskId, dia) => {
            if (!celdaAplica(taskId, dia)) return punto;
            const horarioSet = horarioCelda(taskId, dia);
            const clave = `${taskId}|${dia}`;
            const h = estado.horas[clave];
            const horario = h && h !== VARIA ? h : horarioSet;
            const sinFechas = fechasDelDia(dia).length === 0;
            const bloqueado = !sinFechas && diaBloqueado(dia, horario, ahora);
            const titulo = sinFechas ? 'El rango no incluye este día' : bloqueado ? 'Turno finalizado: no se puede modificar' : '';
            return `<select class="modern-input" data-celda="${esc(clave)}" style="min-width: 130px;"${sinFechas || bloqueado ? ` disabled title="${titulo}"` : ''}>${opciones(estado.celdas[clave])}</select>${sinFechas || bloqueado ? '' : controlHora(clave, horarioSet)}`;
        };

        const cuerpo = filas.map((id) => {
            const t = estado.catalogo[id];
            const s = setDeTarea(t);
            return `<tr style="border-bottom: 1px solid var(--glass-border);">
                <td style="padding: 6px 8px; min-width: 200px;">${esc(t.tarea)}<br><small style="color: var(--accent-primary);">${esc(etiquetaSet(s))}</small></td>
                ${DIAS_TABLA.map((dia) => `<td style="padding: 4px 6px; vertical-align: top;">${celda(id, dia)}</td>`).join('')}
            </tr>`;
        }).join('');

        const tele = estado.gestores.map((g) => `
            <label style="font-size: 12px; display: inline-flex; align-items: center; gap: 4px; margin-right: 10px;">
                <input type="checkbox" data-tele="${esc(g.uid)}"${estado.teleCeldas[g.uid] === true ? ' checked' : ''}> ${esc(g.name)}${estado.teleCeldas[g.uid] === VARIA ? ' <small style="color: var(--text-secondary);">(algunos días)</small>' : ''}
            </label>`).join('');

        const limite = fechaLimiteHistorial();
        const hoy = fechaLocal(new Date());
        const sinTareas = filas.length === 0 && !estado.filtro && !estado.filtroSet;
        cont.innerHTML = `
            <div style="display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-bottom: 10px;">
                <label style="color: var(--text-secondary); font-size: 13px;">Desde
                    <input type="date" id="asigDesde" class="modern-input" value="${esc(estado.desde)}" style="margin-left: 6px;">
                </label>
                <label style="color: var(--text-secondary); font-size: 13px;">Hasta
                    <input type="date" id="asigHasta" class="modern-input" value="${esc(estado.hasta)}" style="margin-left: 6px;">
                </label>
                <button class="btn btn-outline" id="asigCargar"><i class='bx bx-refresh'></i> Cargar</button>
                <input type="text" id="asigFiltro" class="modern-input" placeholder="Filtrar por tarea o set..." value="${esc(estado.filtro)}" maxlength="60">
                <details id="asigDescargas" style="margin-left: auto; position: relative;">
                    <summary class="btn btn-outline" style="list-style: none; cursor: pointer;"><i class='bx bx-download'></i> Descargar</summary>
                    <div style="position: absolute; right: 0; z-index: 5; background: var(--bg-panel); border: 1px solid var(--glass-border); border-radius: 8px; padding: 12px; width: 320px; box-shadow: 0 8px 20px rgba(0,0,0,0.2);">
                        <button class="btn btn-outline" id="descCronograma" style="width: 100%; margin-bottom: 10px;">Cronograma asignado (${esc(estado.desde)} al ${esc(estado.hasta)})</button>
                        <div style="font-size: 12px; color: var(--text-secondary); margin-bottom: 4px;">Historial de un rango</div>
                        <div style="display: flex; gap: 6px; margin-bottom: 6px;">
                            <input type="date" id="descDesde" class="modern-input" value="${esc(sumarDias(hoy, -30))}" style="width: 50%;">
                            <input type="date" id="descHasta" class="modern-input" value="${esc(sumarDias(hoy, -1))}" style="width: 50%;">
                        </div>
                        <button class="btn btn-outline" id="descHistorial" style="width: 100%; margin-bottom: 10px;">Descargar historial</button>
                        <div style="font-size: 12px; color: var(--text-secondary); margin-bottom: 4px;">La base conserva ${RETENCION_DIAS} días. <span id="histConteo"></span></div>
                        <button class="btn btn-outline" id="histLimpiar" style="width: 100%;" disabled>Descargar y limpiar lo anterior al ${esc(limite)}</button>
                    </div>
                </details>
                <button class="btn btn-primary" id="asigGuardar"${estado.rangoPendiente ? ' disabled' : ''}><i class='bx bx-save'></i> Guardar</button>
            </div>
            <p id="asigRango" style="font-size: 12px; color: var(--text-secondary); margin-bottom: 6px;">${esc(estado.rangoPendiente ? 'Cargando las fechas elegidas...' : textoRango())} <span id="asigPendiente" style="color: var(--warning, #F59E0B);">${estado.cambiosSinGuardar ? 'Cambios sin guardar.' : ''}</span></p>
            <div id="asigResumen" style="margin-bottom: 8px;">${resumenHTML()}</div>
            <div style="margin-bottom: 12px; font-size: 12px; color: var(--text-secondary);">Teletrabajo en los días del rango: ${tele || 'no hay gestores aprobados.'}</div>
            ${sinTareas
                ? '<p style="color: var(--text-secondary);">No hay tareas. Se cargan del Excel Tareas de Riesgo al abrir el módulo, o se crean en la pestaña Sets y tareas.</p>'
                : `<div style="overflow-x: auto;"><table style="width: 100%; border-collapse: collapse; font-size: 13px;">
                    <thead><tr style="border-bottom: 1px solid var(--glass-border);">
                        <th style="text-align: left; padding: 8px; color: var(--text-secondary); vertical-align: top;">Tarea y set<br>
                            <select id="asigFiltroSet" class="modern-input" style="margin-top: 4px; font-size: 12px; font-weight: normal; min-width: 170px;" title="Ver y asignar un solo set (turno)">
                                <option value="">Todos los sets</option>
                                ${setsOrdenados().map((id) => `<option value="${esc(id)}"${id === estado.filtroSet ? ' selected' : ''}>${esc(etiquetaSet(estado.sets[id]))}</option>`).join('')}
                            </select>
                        </th>
                        ${DIAS_TABLA.map((dia) => `<th style="text-align: left; padding: 8px; color: var(--text-secondary);">${NOMBRES_DIA_LARGO[dia]}<br><small style="font-weight: normal;">${esc(fechasCortas(fechasDelDia(dia)))}</small></th>`).join('')}
                    </tr></thead>
                    <tbody>${cuerpo || `<tr><td colspan="8" style="padding: 12px; color: var(--text-secondary);">No hay tareas que coincidan con el filtro.</td></tr>`}</tbody>
                </table></div>`}`;

        const marcarPendiente = () => {
            estado.cambiosSinGuardar = true;
            const p = document.getElementById('asigPendiente');
            if (p) p.textContent = 'Cambios sin guardar.';
            const r = document.getElementById('asigResumen');
            if (r) r.innerHTML = resumenHTML();
        };

        cont.querySelectorAll('select[data-celda]').forEach((sel) => sel.addEventListener('change', () => {
            const clave = sel.dataset.celda;
            if (sel.value === VARIA) estado.tocadas.delete(clave);
            else estado.tocadas.add(clave);
            if (sel.value) estado.celdas[clave] = sel.value;
            else delete estado.celdas[clave];
            marcarPendiente();
        }));

        const fijarHoraCelda = (clave, valor) => {
            if (valor) estado.horas[clave] = valor;
            else delete estado.horas[clave];
            estado.horasTocadas.add(clave);
            estado.cambiosSinGuardar = true;
            pintarProgramar();
        };
        cont.querySelectorAll('[data-haplicar]').forEach((b) => b.addEventListener('click', () => {
            const clave = b.dataset.haplicar;
            const ini = cont.querySelector(`[data-hini="${clave}"]`).value;
            const fin = cont.querySelector(`[data-hfin="${clave}"]`).value;
            const h = `${ini}-${fin}`;
            if (!RE_HORARIO.test(h)) { aviso('Escribe la hora de inicio y la de fin.', 'error'); return; }
            if (ini === fin) { aviso('La hora de inicio y la de fin no pueden ser iguales.', 'error'); return; }
            const [id, dia] = clave.split('|');
            const horarioSet = horarioCelda(id, Number(dia));
            fijarHoraCelda(clave, h === horarioSet ? '' : h);
            aviso(h === horarioSet ? 'Esa es la hora del set.' : `Hora puntual ${etiquetaHorario(h)} para esa celda en las fechas del rango. Pulsa Guardar.`, 'ok');
        }));
        cont.querySelectorAll('[data-hquitar]').forEach((b) => b.addEventListener('click', () => {
            fijarHoraCelda(b.dataset.hquitar, '');
            aviso('La celda vuelve a la hora del set. Pulsa Guardar.', 'ok');
        }));

        cont.querySelectorAll('input[data-tele]').forEach((c) => {
            if (estado.teleCeldas[c.dataset.tele] === VARIA) c.indeterminate = true;
            c.addEventListener('change', () => {
                estado.teleCeldas[c.dataset.tele] = c.checked;
                estado.teleTocadas.add(c.dataset.tele);
                marcarPendiente();
            });
        });

        const marcarRangoPendiente = () => {
            estado.rangoPendiente = true;
            const b = document.getElementById('asigGuardar');
            if (b) b.disabled = true;
            const t = document.getElementById('asigRango');
            if (t) t.textContent = 'Cargando las fechas elegidas...';
        };

        // Al elegir Desde o Hasta, la tabla y los encabezados se actualizan solos (sin pulsar Cargar).
        const cargarFechasElegidas = async (automatico) => {
            clearTimeout(temporizadorFechas);
            const desde = document.getElementById('asigDesde').value;
            const hasta = document.getElementById('asigHasta').value;
            const error = !RE_FECHA.test(desde) || !RE_FECHA.test(hasta) ? 'Elige la fecha inicial y la final.'
                : hasta < desde ? 'La fecha final debe ser igual o posterior a la inicial.'
                : diasEntre(desde, hasta) > MAX_DIAS_RANGO ? `El rango puede tener hasta ${MAX_DIAS_RANGO} días.` : '';
            if (error) {
                aviso(error, 'error');
                const t = document.getElementById('asigRango');
                if (t) t.textContent = 'Corrige las fechas para ver la tabla de ese rango.';
                return;
            }
            if (automatico && !estado.rangoPendiente && desde === estado.desde && hasta === estado.hasta) return;
            if (estado.cambiosSinGuardar && !confirm('Hay cambios sin guardar. ¿Cargar las nuevas fechas sin guardar?')) {
                estado.rangoPendiente = false;
                pintarProgramar();   // vuelve a mostrar las fechas que siguen cargadas
                return;
            }
            try {
                if (await cargarRango(desde, hasta)) {
                    pintarProgramar();
                    aviso('');
                }
            } catch (e) {
                console.error(e);
                aviso('No se pudieron cargar las fechas seleccionadas.', 'error');
            }
        };
        ['asigDesde', 'asigHasta'].forEach((id) => document.getElementById(id).addEventListener('change', () => {
            marcarRangoPendiente();
            clearTimeout(temporizadorFechas);
            temporizadorFechas = setTimeout(() => cargarFechasElegidas(true), 400);
        }));
        document.getElementById('asigCargar').addEventListener('click', () => cargarFechasElegidas(false));

        const selFiltroSet = document.getElementById('asigFiltroSet');
        if (selFiltroSet) selFiltroSet.addEventListener('change', () => {
            estado.filtroSet = estado.sets[selFiltroSet.value] ? selFiltroSet.value : '';
            pintarProgramar();
        });

        const inputFiltro = document.getElementById('asigFiltro');
        inputFiltro.addEventListener('change', () => {
            estado.filtro = inputFiltro.value || '';
            pintarProgramar();
        });

        document.getElementById('asigGuardar').addEventListener('click', async () => {
            if (estado.rangoPendiente) return;
            if (estado.fechas.length === 0) { aviso('No hay días en el rango para guardar.', 'error'); return; }
            if (estado.fechas.length > 1 && estado.cambiosSinGuardar &&
                !confirm(`Se guardará la asignación del ${estado.desde} al ${estado.hasta} (${estado.fechas.length} días). ¿Continuar?`)) return;
            try {
                const cambios = await guardarRango();
                await cargarRango(estado.desde, estado.hasta);
                pintarProgramar();
                aviso(cambios ? `Asignación guardada (${cambios} ${cambios === 1 ? 'cambio' : 'cambios'}).` : 'No había cambios para guardar.', 'ok');
            } catch (e) {
                console.error(e);
                aviso('No se pudo guardar. Verifica tus permisos e inténtalo de nuevo.', 'error');
            }
        });

        // Descargas
        gestoresConHistorialAnterior(limite).then((n) => {
            const el = document.getElementById('histConteo');
            const btn = document.getElementById('histLimpiar');
            if (el) el.textContent = n ? `Hay historial anterior al ${limite} de ${n} ${n === 1 ? 'gestor' : 'gestores'}.` : 'No hay historial para limpiar.';
            if (btn) btn.disabled = n === 0;
        }).catch(() => {});

        document.getElementById('descCronograma').addEventListener('click', async () => {
            try {
                if (estado.cambiosSinGuardar) aviso('Se descarga lo guardado; los cambios sin guardar no aparecen.', 'error');
                const cronograma = filasCronograma();
                const detalle = await filasHistorial(estado.desde, estado.hasta);
                descargarExcel([{ nombre: 'Cronograma', filas: cronograma }, { nombre: 'Detalle por fecha', filas: detalle }],
                    `cronograma_${estado.desde}_a_${estado.hasta}.xlsx`);
                if (!estado.cambiosSinGuardar) aviso(`Cronograma descargado (${cronograma.length} tareas).`, 'ok');
            } catch (e) { console.error(e); aviso('No se pudo generar la descarga.', 'error'); }
        });

        document.getElementById('descHistorial').addEventListener('click', async () => {
            const desde = document.getElementById('descDesde').value;
            const hasta = document.getElementById('descHasta').value;
            if (!RE_FECHA.test(desde) || !RE_FECHA.test(hasta) || hasta < desde) { aviso('Revisa las fechas del historial.', 'error'); return; }
            try {
                const filasXls = await filasHistorial(desde, hasta);
                descargarExcel([{ nombre: 'Asignaciones', filas: filasXls }], `historial_asignaciones_${desde}_a_${hasta}.xlsx`);
                aviso(`Descargadas ${filasXls.length} filas.`, 'ok');
            } catch (e) { console.error(e); aviso('No se pudo generar la descarga.', 'error'); }
        });

        document.getElementById('histLimpiar').addEventListener('click', async () => {
            if (!confirm(`Se descargará el historial anterior al ${limite} y luego se borrará de la base. El borrado no se puede deshacer. ¿Continuar?`)) return;
            try {
                const filasXls = await filasHistorial('0000-00-00', sumarDias(limite, -1));
                descargarExcel([{ nombre: 'Asignaciones', filas: filasXls }], `historial_asignaciones_hasta_${sumarDias(limite, -1)}.xlsx`);
                const borrados = await limpiarHistorialAnterior(limite);
                const el = document.getElementById('histConteo');
                if (el) el.textContent = 'No hay historial para limpiar.';
                const btn = document.getElementById('histLimpiar');
                if (btn) btn.disabled = true;
                aviso(`Historial descargado (${filasXls.length} filas) y ${borrados} registros limpiados de la base.`, 'ok');
            } catch (e) { console.error(e); aviso('No se pudo descargar o limpiar el historial. Si la descarga falló, no se borró nada.', 'error'); }
        });
    }

    // ---------- sets y tareas ----------
    function horariosDelFormulario(prefijo, raiz) {
        const datos = {};
        const errores = [];
        TIPOS.forEach((t) => {
            const aplica = raiz.querySelector(`[data-${prefijo}-aplica="${t}"]`);
            if (!aplica || !aplica.checked) return;
            const ini = raiz.querySelector(`[data-${prefijo}-ini="${t}"]`).value;
            const fin = raiz.querySelector(`[data-${prefijo}-fin="${t}"]`).value;
            const h = `${ini}-${fin}`;
            if (!RE_HORARIO.test(h)) errores.push(`Revisa el horario de ${NOMBRE_TIPO[t]}.`);
            else if (ini === fin) errores.push(`El horario de ${NOMBRE_TIPO[t]} no puede empezar y terminar a la misma hora.`);
            else datos[t] = h;
        });
        if (!errores.length && !Object.keys(datos).length) errores.push('Marca al menos un tipo de día con su horario.');
        return { datos, errores };
    }

    function camposHorario(prefijo, clave, s) {
        return TIPOS.map((t) => {
            const h = horarioDeSet(s, t);
            const [ini, fin] = h ? h.split('-') : ['', ''];
            return `<div style="display: flex; gap: 6px; align-items: center; font-size: 12px; margin: 3px 0;">
                <label style="min-width: 125px; color: var(--text-secondary);"><input type="checkbox" data-${prefijo}-aplica="${t}" data-clave="${esc(clave)}"${h ? ' checked' : ''}> ${NOMBRE_TIPO[t]}</label>
                <input type="time" class="modern-input" data-${prefijo}-ini="${t}" data-clave="${esc(clave)}" value="${esc(ini)}" style="width: 110px;">
                <span>a</span>
                <input type="time" class="modern-input" data-${prefijo}-fin="${t}" data-clave="${esc(clave)}" value="${esc(fin)}" style="width: 110px;">
            </div>`;
        }).join('');
    }

    // Cambia los horarios de un set y actualiza sus asignaciones que aún no empiezan.
    // Si un tipo de día deja de aplicar, esas asignaciones futuras se quitan.
    async function cambiarHorariosSet(setId, nuevos) {
        const anterior = estado.sets[setId];
        const cambiados = TIPOS.filter((t) => (horarioDeSet(anterior, t) || null) !== (nuevos[t] || null));
        const updates = {};
        TIPOS.forEach((t) => { if (cambiados.includes(t)) updates[`taskSets/${setId}/${t}`] = nuevos[t] || null; });
        if (!cambiados.length) return { movidas: 0, quitadas: 0 };
        const idsDelSet = new Set(Object.keys(estado.catalogo).filter((id) => estado.catalogo[id].setId === setId));
        const hoy = fechaLocal(new Date());
        const ahora = new Date();
        const empieza = (f, h) => { const d = parseFecha(f); const m = minutos(h.split('-')[0]); d.setHours(Math.floor(m / 60), m % 60, 0, 0); return d; };
        let movidas = 0;
        let quitadas = 0;
        await Promise.all(estado.uidsGestores.map(async (uid) => {
            const snap = await database.ref(`taskAssignments/${uid}`).orderByKey().startAt(sumarDias(hoy, -1)).endAt('9999-12-31').once('value');
            const v = snap.val() || {};
            Object.keys(v).forEach((f) => {
                const tipo = tipoDeFecha(f);
                if (!cambiados.includes(tipo)) return;
                Object.keys(v[f] || {}).forEach((id) => {
                    if (!idsDelSet.has(id)) return;
                    const actual = v[f][id];
                    // Solo turnos que no han empezado (ni con el horario anterior ni con el nuevo)
                    if (RE_HORARIO.test(String(actual)) && ahora >= empieza(f, actual)) return;
                    if (nuevos[tipo] && ahora >= empieza(f, nuevos[tipo])) return;
                    // Una hora puntual se conserva al cambiar el horario del set (se quita si el día deja de aplicar)
                    if (nuevos[tipo] && actual !== horarioDeSet(anterior, tipo)) return;
                    updates[`taskAssignments/${uid}/${f}/${id}`] = nuevos[tipo] || null;
                    if (nuevos[tipo]) movidas++; else quitadas++;
                });
            });
        }));
        await database.ref().update(updates);
        const actualizado = Object.assign({}, anterior);
        TIPOS.forEach((t) => { if (nuevos[t]) actualizado[t] = nuevos[t]; else delete actualizado[t]; });
        estado.sets[setId] = actualizado;
        cacheSemanas = null;
        return { movidas, quitadas };
    }

    function pintarCatalogo() {
        const cont = document.getElementById('asigContenido');
        if (!cont) return;
        const ids = setsOrdenados();
        const ed = estado.editandoTarea ? estado.catalogo[estado.editandoTarea] || {} : {};

        const tarjetasSets = ids.map((id) => {
            const s = estado.sets[id];
            const n = Object.keys(estado.catalogo).filter((t) => estado.catalogo[t].setId === id).length;
            return `<div data-tarjeta-set="${esc(id)}" style="border: 1px solid var(--glass-border); border-radius: 8px; padding: 10px; margin-bottom: 8px;">
                <div style="display: flex; gap: 8px; align-items: center; margin-bottom: 6px;">
                    <input class="modern-input" data-set-nombre="${esc(id)}" value="${esc(s.nombre)}" maxlength="${LIMITES.nombreSet}" style="width: 160px;">
                    <small style="color: var(--text-secondary);">${n} ${n === 1 ? 'tarea' : 'tareas'}</small>
                    <button class="btn btn-outline" data-set-guardar="${esc(id)}" style="padding: 3px 10px; font-size: 12px; margin-left: auto;">Guardar</button>
                </div>
                ${camposHorario('h', id, s)}
            </div>`;
        }).join('');

        let lista = '';
        ids.forEach((setId) => {
            const tareas = Object.keys(estado.catalogo).filter((id) => estado.catalogo[id].setId === setId)
                .sort((a, b) => estado.catalogo[a].tarea.localeCompare(estado.catalogo[b].tarea, 'es'));
            if (!tareas.length) return;
            lista += `<h4 style="margin: 15px 0 6px; color: var(--accent-primary);">${esc(etiquetaSet(estado.sets[setId]))} · ${tareas.length}</h4>`;
            tareas.forEach((id) => {
                const t = estado.catalogo[id];
                const activa = t.activa !== false;
                lista += `<div style="display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 6px 0; border-bottom: 1px solid var(--glass-border); ${activa ? '' : 'opacity: 0.5;'}">
                    <span>${esc(t.tarea)} <small style="color: var(--text-secondary);">#${esc(id)}</small></span>
                    <span style="display: flex; gap: 6px;">
                        <button class="btn btn-outline" data-editar="${esc(id)}" style="padding: 4px 10px; font-size: 12px;">Editar</button>
                        <button class="btn btn-outline" data-activa="${esc(id)}" style="padding: 4px 10px; font-size: 12px;">${activa ? 'Desactivar' : 'Activar'}</button>
                    </span>
                </div>`;
            });
        });
        const antiguas = Object.keys(estado.catalogo).filter((id) => !estado.catalogo[id].setId || !estado.sets[estado.catalogo[id].setId]);
        if (antiguas.length) lista += `<p style="margin-top: 15px; font-size: 12px; color: var(--text-secondary);">${antiguas.length} tareas no tienen un set válido y no se pueden asignar. Créalas de nuevo dentro de un set.</p>`;

        cont.innerHTML = `
            <h4 style="margin-bottom: 6px;">Sets</h4>
            <p style="font-size: 12px; color: var(--text-secondary); margin-bottom: 8px;">Cada set tiene un horario para lunes a viernes, sábado y domingo; desmarca los días en que no aplica. Si cambias un horario, las asignaciones de ese set que aún no empiezan se actualizan (las que tienen hora puntual la conservan).</p>
            ${tarjetasSets || '<p style="font-size: 12px; color: var(--text-secondary);">Todavía no hay sets.</p>'}
            <div id="setNuevo" style="border: 1px dashed var(--glass-border); border-radius: 8px; padding: 10px; margin-bottom: 20px;">
                <input id="setNuevoNombre" class="modern-input" placeholder="Nombre del set (ej. Set 4)" maxlength="${LIMITES.nombreSet}" style="width: 200px; margin-bottom: 6px;">
                ${camposHorario('n', 'nuevo', null)}
                <button class="btn btn-primary" id="setCrear" style="margin-top: 6px;"><i class='bx bx-plus'></i> Crear set</button>
            </div>

            <h4 style="margin-bottom: 8px;">${estado.editandoTarea ? `Editar tarea #${esc(estado.editandoTarea)}` : 'Crear tarea'}</h4>
            <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 10px; margin-bottom: 10px;">
                <select id="catSet" class="modern-input"${estado.editandoTarea ? ' disabled title="Una tarea no cambia de set; créala en el otro set"' : ''}>
                    <option value="">Set...</option>
                    ${ids.map((id) => `<option value="${esc(id)}"${id === ed.setId ? ' selected' : ''}>${esc(etiquetaSet(estado.sets[id]))}</option>`).join('')}
                </select>
                <input id="catTarea" class="modern-input" placeholder="Nombre de la tarea" maxlength="${LIMITES.tarea}" value="${esc(ed.tarea)}">
                <input id="catDia" class="modern-input" placeholder="Día (opcional)" maxlength="${LIMITES.dia}" value="${esc(ed.dia)}">
                <input id="catDocumento" class="modern-input" placeholder="Documento / video de apoyo" maxlength="${LIMITES.documento}" value="${esc(ed.documento)}">
            </div>
            <textarea id="catDetalle" class="modern-input" placeholder="Detalle de la tarea" maxlength="${LIMITES.detalle}" style="width: 100%; min-height: 60px; margin-bottom: 10px;">${esc(ed.detalle)}</textarea>
            <textarea id="catInstrucciones" class="modern-input" placeholder="Instrucciones" maxlength="${LIMITES.instrucciones}" style="width: 100%; min-height: 80px; margin-bottom: 10px;">${esc(ed.instrucciones)}</textarea>
            <div style="display: flex; gap: 10px; margin-bottom: 20px;">
                <button class="btn btn-primary" id="catGuardar">${estado.editandoTarea ? 'Guardar cambios' : 'Crear tarea'}</button>
                ${estado.editandoTarea ? '<button class="btn btn-outline" id="catCancelar">Cancelar edición</button>' : ''}
            </div>
            <div>${lista || '<p style="color: var(--text-secondary);">Todavía no hay tareas.</p>'}</div>`;

        document.getElementById('setCrear').addEventListener('click', async () => {
            const nombre = texto(document.getElementById('setNuevoNombre').value, LIMITES.nombreSet);
            const { datos, errores } = horariosDelFormulario('n', document.getElementById('setNuevo'));
            if (!nombre) { aviso('Escribe el nombre del set.', 'error'); return; }
            if (errores.length) { aviso(errores.join(' '), 'error'); return; }
            const id = codigoSet(nombre);
            if (!id) { aviso('El nombre del set debe tener letras o números.', 'error'); return; }
            const repetido = Object.keys(estado.sets).find((k) => normalizar(estado.sets[k].nombre) === normalizar(nombre));
            if (repetido) { aviso(`Ya existe un set con ese nombre (${estado.sets[repetido].nombre}).`, 'error'); return; }
            const nuevo = Object.assign({ nombre }, datos);
            try {
                const r = await database.ref(`taskSets/${id}`).transaction((actual) => (actual === null ? nuevo : undefined));
                if (!r || !r.committed) { aviso('Ese set ya existe; recarga la pestaña.', 'error'); return; }
                estado.sets[id] = nuevo;
                pintarCatalogo();
                aviso(`Set ${nombre} creado.`, 'ok');
            } catch (e) {
                console.error(e);
                aviso('No se pudo crear el set.', 'error');
            }
        });

        cont.querySelectorAll('[data-set-guardar]').forEach((b) => b.addEventListener('click', async () => {
            const id = b.dataset.setGuardar;
            const tarjeta = cont.querySelector(`[data-tarjeta-set="${id}"]`);
            const nombre = texto(cont.querySelector(`[data-set-nombre="${id}"]`).value, LIMITES.nombreSet);
            const { datos, errores } = horariosDelFormulario('h', tarjeta);
            if (!nombre) { aviso('El set necesita un nombre.', 'error'); return; }
            if (errores.length) { aviso(errores.join(' '), 'error'); return; }
            const repetido = Object.keys(estado.sets).find((k) => k !== id && normalizar(estado.sets[k].nombre) === normalizar(nombre));
            if (repetido) { aviso(`Ya existe otro set con ese nombre (${estado.sets[repetido].nombre}).`, 'error'); return; }
            const anterior = estado.sets[id];
            const cambios = TIPOS.filter((t) => (horarioDeSet(anterior, t) || null) !== (datos[t] || null));
            if (cambios.length && !confirm(`Cambiará el horario de ${anterior.nombre} en: ${cambios.map((t) => NOMBRE_TIPO[t]).join(', ')}. Las asignaciones que aún no empiezan se actualizarán, y se quitarán en los días que dejen de aplicar. ¿Continuar?`)) return;
            try {
                const r = await cambiarHorariosSet(id, datos);
                if (nombre !== anterior.nombre) {
                    await database.ref(`taskSets/${id}/nombre`).set(nombre);
                    estado.sets[id] = Object.assign({}, estado.sets[id], { nombre });
                }
                pintarCatalogo();
                const extra = [];
                if (r.movidas) extra.push(`${r.movidas} asignaciones con el nuevo horario`);
                if (r.quitadas) extra.push(`${r.quitadas} asignaciones quitadas`);
                aviso(`Set guardado${extra.length ? ` (${extra.join(', ')})` : ''}.`, 'ok');
            } catch (e) {
                console.error(e);
                aviso('No se pudo guardar el set.', 'error');
            }
        }));

        cont.querySelectorAll('[data-editar]').forEach((b) => b.addEventListener('click', () => {
            estado.editandoTarea = b.dataset.editar;
            pintarCatalogo();
        }));

        cont.querySelectorAll('[data-activa]').forEach((b) => b.addEventListener('click', async () => {
            const id = b.dataset.activa;
            const t = estado.catalogo[id];
            if (!t || !estado.sets[t.setId]) { aviso('Esta tarea no tiene un set válido.', 'error'); return; }
            try {
                const nueva = entradaCatalogo({ ...t, activa: t.activa === false });
                await database.ref(`taskCatalog/${id}`).set(nueva);
                estado.catalogo[id] = nueva;
                pintarCatalogo();
                aviso(nueva.activa ? 'Tarea activada.' : 'Tarea desactivada. Ya no aparece para asignar.', 'ok');
            } catch (e) {
                console.error(e);
                aviso('No se pudo cambiar el estado de la tarea.', 'error');
            }
        }));

        const btnCancelar = document.getElementById('catCancelar');
        if (btnCancelar) btnCancelar.addEventListener('click', () => { estado.editandoTarea = null; pintarCatalogo(); });

        document.getElementById('catGuardar').addEventListener('click', async () => {
            const editando = estado.editandoTarea;
            const datos = {
                setId: editando ? estado.catalogo[editando].setId : document.getElementById('catSet').value,
                tarea: document.getElementById('catTarea').value,
                dia: document.getElementById('catDia').value,
                documento: document.getElementById('catDocumento').value,
                detalle: document.getElementById('catDetalle').value,
                instrucciones: document.getElementById('catInstrucciones').value,
            };
            if (!datos.setId || !estado.sets[datos.setId]) { aviso('Elige el set de la tarea.', 'error'); return; }
            if (!datos.tarea.trim()) { aviso('Escribe el nombre de la tarea.', 'error'); return; }
            try {
                const datosBase = await leerSetsYCatalogo();
                estado.sets = datosBase.sets;
                estado.catalogo = datosBase.catalogo;
                const repetida = tareaExistente(datos.setId, datos.tarea, editando);
                if (repetida) {
                    aviso(`Esa tarea ya existe en ${estado.sets[datos.setId].nombre} (#${repetida}). Para cambiar quién la hace, reasígnala en Asignar tareas.`, 'error');
                    return;
                }
                if (editando) {
                    const entrada = entradaCatalogo({ ...datos, activa: estado.catalogo[editando].activa !== false });
                    await database.ref(`taskCatalog/${editando}`).set(entrada);
                    estado.catalogo[editando] = entrada;
                    estado.editandoTarea = null;
                    pintarCatalogo();
                    aviso('Tarea actualizada.', 'ok');
                    return;
                }
                const usados = new Set(Object.keys(estado.catalogo).map(Number));
                (window.__filasCatalogoExcel || []).forEach((r) => usados.add(Number(r.id)));
                const id = String(idLibre(datos.setId, datos.tarea, usados));
                const entrada = entradaCatalogo({ ...datos, activa: true });
                const r = await database.ref(`taskCatalog/${id}`).transaction((actual) => (actual === null ? entrada : undefined));
                if (!r || !r.committed) { aviso('Otra persona acaba de crear una tarea con ese código. Revisa el catálogo antes de volver a intentarlo.', 'error'); return; }
                estado.catalogo[id] = entrada;
                pintarCatalogo();
                aviso(`Tarea creada (#${id}).`, 'ok');
            } catch (e) {
                console.error(e);
                aviso('No se pudo guardar la tarea. Verifica los datos y tus permisos.', 'error');
            }
        });
    }

    // Lo que usa app.js nunca lanza error: si la base no responde o faltan permisos (por ejemplo, reglas
    // aún no publicadas), devuelve lo de respaldo y la página sigue con el Excel.
    function aPruebaDeFallos(fn, respaldo) {
        return async (...args) => {
            try {
                return await fn(...args);
            } catch (e) {
                console.warn('Módulo de asignación no disponible; se usa el respaldo.', e && (e.code || e.message));
                return respaldo(...args);
            }
        };
    }

    window.renderAsignacionModule = renderAsignacionModule;
    window.filasAsignadasHoyDesdeModulo = aPruebaDeFallos(filasAsignadasHoyDesdeModulo, () => null);
    window.precargarAsignacionesHoy = aPruebaDeFallos(precargarAsignacionesHoy, () => undefined);
    window.tareasAsignadasHoyDesdeModulo = tareasAsignadasHoyDesdeModulo;
    window.vigilarAsignacionesGestor = vigilarAsignacionesGestor;
    window.combinarHorarioConModulo = aPruebaDeFallos(combinarHorarioConModulo, (filas) => filas);
    window.combinarTeletrabajoConModulo = aPruebaDeFallos(combinarTeletrabajoConModulo, (bloques) => bloques);

    // Funciones internas solo para las pruebas automatizadas: en la app no se publican.
    if (window.__ASIGNACION_PRUEBAS__ === true) window.__asignacionInterno = {
        estado, VARIA, fechaLocal, fechasDelRango, entradaCatalogo, turnoFinalizado, normalizar, codigoSet,
        etiquetaHorario, etiquetaSet, tipoDeFecha, cruzaMedianoche, finDeTurno, filasHistorial, limpiarHistorialAnterior,
        fechaLimiteHistorial, cambiarHorariosSet, lunesDe, horarioDesdeExcel, planImportacion, importarTareasExcel, cargarRango,
    };
})();
