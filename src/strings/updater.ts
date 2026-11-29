// Textos de la actualización del programa (aviso, confirmación, vuelta
// atrás y Ajustes → Sobre Tinta). Tuteo mexicano.

export const updater = {
  banner: {
    title: (version: string) => `Hay una versión nueva de Tinta (${version}).`,
    body: "Actualizar tarda un minuto. Hazlo cuando no estés cobrando.",
    action: "Actualizar ahora",
    later: "Más tarde",
    laterLabel: "Recordarme más tarde",
  },
  confirm: {
    title: "¿Actualizar Tinta ahora?",
    body: "Tinta se va a cerrar alrededor de un minuto y se vuelve a abrir sola.",
    permission: "Windows te va a preguntar si permites que haga cambios: dale «Sí».",
    safety:
      "Antes de actualizar guardamos una copia de tus datos. Si la versión nueva no arranca, Tinta regresa sola a la que tienes ahora.",
    forcedSafety:
      "Antes de actualizar guardamos una copia de tus datos. Esta vez no tenemos la versión que usas ahora para regresar a ella; si algo falla, llama a soporte de Tinta.",
    cancel: "Ahora no",
    confirm: "Actualizar",
  },
  installing: {
    title: "Actualizando Tinta…",
    body: "No apagues la computadora. Si Windows te pide permiso, dale «Sí».",
  },
  rollback: {
    title: "Tinta regresó a la versión anterior.",
    done: (failed: string, previous: string) =>
      `La versión ${failed} no arrancó bien, así que volvimos a la ${previous}. Tus datos quedaron como estaban antes de actualizar.`,
    failed: (failed: string) =>
      `La versión ${failed} tuvo problemas al arrancar y seguimos con ella, sin regresar a la anterior. Si algo no funciona, llama a soporte de Tinta.`,
    close: "Cerrar aviso",
  },
  errors: {
    notReady: "Todavía estamos preparando la actualización. Intenta en unos minutos.",
    install: "No pudimos instalar la actualización. Tinta sigue funcionando; inténtalo más tarde.",
    permission: "No se instaló porque Windows no dio permiso. Tinta sigue igual; cuando quieras, inténtalo otra vez y dale «Sí».",
    withdrawn: "Esa versión ya no está disponible. Tinta te avisa cuando haya otra.",
    changed: "Salió una versión más nueva. Tinta te avisa en cuanto esté lista.",
    check: "No pudimos buscar actualizaciones.",
  },
  upToDate: "Ya tienes la última versión.",
  schema: {
    title: "Tu versión de Tinta ya no es compatible",
    bodyUpdate:
      "Actualiza Tinta para que vuelva a sincronizar. Mientras tanto puedes seguir trabajando: tus datos se guardan en esta computadora.",
    bodyNoUpdate:
      "Todavía no hay una versión nueva disponible para tu gimnasio. Puedes seguir trabajando: tus datos se guardan en esta computadora y se sincronizan cuando actualices. Si mañana sigue este aviso, llama a soporte de Tinta.",
    update: "Actualizar ahora",
    retry: "Buscar otra vez",
    later: "Seguir trabajando",
  },
  about: {
    statusReady: (version: string) => `Hay una versión nueva lista para instalar (${version}).`,
    statusPreparing: (version: string) => `Preparando la versión ${version}…`,
    statusUpToDate: "Estás en la última versión.",
    footer: [
      "Tinta busca versiones nuevas sola y las descarga en segundo plano. Cuando una está lista te avisa arriba de la pantalla, y tú eliges cuándo instalarla.",
      "Antes de instalar guarda una copia de tus datos y de la versión que tienes. Si la nueva no arranca, Tinta regresa sola a la anterior.",
    ],
  },
} as const;
