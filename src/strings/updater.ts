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
      `La versión ${failed} no arrancó bien y no pudimos regresar a la anterior por nuestra cuenta. Llama a soporte de Tinta.`,
    close: "Cerrar aviso",
  },
  errors: {
    notReady: "Todavía estamos preparando la actualización. Intenta en unos minutos.",
    install: "No pudimos instalar la actualización. Tinta se va a reiniciar; inténtalo más tarde.",
    check: "No pudimos buscar actualizaciones.",
  },
  upToDate: "Ya tienes la última versión.",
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
