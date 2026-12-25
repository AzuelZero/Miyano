---
version: 1
slug: "src-components-appshell-vue"
primary_target: "src/components/AppShell.vue"
related_targets: ["src/views/RoutinesView.vue","src/features/routines/components/RoutineCard.vue","src/views/RoutineDetailView.vue","src/views/RoutineEditorView.vue"]
---

**Modo:** Operate.

**Alcance:** la verdad de la sincronización, siempre visible y nunca alarmista. Dos piezas: una línea de estado en la cabecera de toda pantalla con sesión, y la marca de «Sin subir» en cada rutina con cambios guardados solo en el dispositivo. La topbar, la navegación inferior y el resto de las pantallas no cambian.

**Quién y para qué:** una persona que entrena en casa y en el gimnasio, a menudo sin cobertura, y que consulta o edita rutinas en sesiones cortas. Su tarea: saber en un vistazo si lo que ve está ya en el servidor o solo en su dispositivo, sin abrir ningún panel ni leer ningún aviso.

**Contenido:** el estado del motor de sincronización (en reposo, con cambios en cola, sin red, servidor inalcanzable, cambio rechazado), la hora del último envío y cuántos cambios faltan por subir.

**Límites:** los datos numéricos siempre tabulares; ningún icono ajeno a Lucide; ninguna sombra; el español natural que nombra la acción y la recuperación; nada que parpadee ni suene por rutina.

## Direction contract

**THESIS:** Lo que guardaste existe desde el primer segundo; la red solo decide cuándo se comparte. Se rechaza el patrón de categoría del aviso que aparece cuando algo falla (la tira de alerta intermitente): aquí la verdad de la sincronización es una línea permanente que cambia de palabras, nunca una interrupción.

**OWN-WORLD:** Las tres capas tonales de Miyano (Noche → Superficie → Azul Profundo), sin sombras; Sora con dígitos tabulares; la familia de nubes de Lucide en un solo trazo como única metáfora (la nube es el servidor); pill con rótulo en mayúsculas para la marca; primary-bright solo para señalar (≤10 %) y Rojo de Alerta solo cuando el servidor rechazó algo.

**STORY:** Entiende que su cambio está guardado y qué falta (subir); confía en que no se perderá; y solo actúa cuando la línea se lo pide (reintentar, revisar).

**FIRST VIEWPORT:** Bajo la topbar, una línea de 14 px con icono de 16 px, agrupada con la cabecera y no con el título de la página: en reposo «Sincronizado · 20:41» en Gris de Nota; con cola, «N cambios sin subir». En la lista, cada tarjeta conserva su forma y estrena la pill «Sin subir» a la derecha del nombre; en el detalle, la misma pill bajo el título con una frase que nombra qué pasará. La acción principal de cada pantalla no se mueve de sitio.

**FORM:** Extensión de superficies existentes: hereda DESIGN.md y la composición en curso, sin torneo de conceptos ni cambio de sistema. seed: none (pinned) — «Sincronizado y la hora, una línea discreta siempre visible»; «marca en cada rutina + contador en el banner».

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance

## Momento memorable

La pill «Sin subir» se apaga sola cuando el cambio aterriza, en una transición corta que respeta `prefers-reduced-motion`. Sin confeti y sin un aviso por rutina: la línea de la cabecera ya lo ha dicho.

## Sin resolver

- «No sincronizado» (el servidor rechazó un cambio) con sus acciones de reintentar y descartar, y «Sesión caducada»: llegan con D3.4, D3.5 y D3.6.
- Redacción definitiva de cada estado: se cierra en D3.5.
- Borrar una rutina con cambios sin subir: hoy bloqueado hasta que se sincronice; la acción de descartar llega con D3.4.
