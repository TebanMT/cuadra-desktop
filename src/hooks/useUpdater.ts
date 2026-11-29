// useUpdater — estado compartido de la actualización del programa (ADR-005
// §2.7, rehecho 28-nov-2026 y endurecido tras la auditoría).
//
// Comportamiento:
//   1. UpdaterShell arranca el ciclo una vez (startUpdaterLoop), SÓLO en la
//      ventana principal: el kiosko y la flotante los ven los socios. Si hay
//      una versión recién instalada a prueba, espera a que se confirme antes
//      de buscar otra. Busca al arrancar y cada 6 h, mandando el gym para que
//      el cloud ofrezca primero las versiones nuevas a los gyms piloto.
//   2. Si hay versión nueva, Rust baja en segundo plano su instalador y el de
//      la versión actual (para poder regresar). Si falla la red, reintenta
//      cada 30 min.
//   3. Cuando los dos están listos (`ready`), UpdaterShell muestra el aviso
//      con «Actualizar ahora». Nunca se instala solo: Windows pide permiso en
//      cada actualización y alguien tiene que darle «Sí». Justo antes de
//      instalar se vuelve a preguntar al cloud (una versión detenida ya no
//      se instala).
//   4. Ajustes → Sobre Tinta lee el mismo estado (no arranca otro ciclo).

import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import {
  applyUpdate,
  checkForUpdate,
  guardState,
  isMainWindow,
  prepareUpdate,
  type UpdateInfo,
} from "@/lib/updater";
import { getAppVersion } from "@/lib/tauri-bridge";
import { useAuthStore } from "@/stores/useAuthStore";
import { updater as t } from "@/strings/updater";

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 h
const RETRY_PREPARE_MS = 30 * 60 * 1000; // 30 min
const SNOOZE_MS = 4 * 60 * 60 * 1000; // «Más tarde» = 4 h
const GUARD_POLL_MS = 60 * 1000; // versión a prueba: volver a ver en 1 min

export interface UpdaterState {
  currentVersion: string;
  lastCheck: Date | null;
  /** Versión nueva ofrecida por el cloud (null = al día). */
  available: UpdateInfo | null;
  checking: boolean;
  /** Bajando el instalador de la nueva / el de la actual. */
  preparing: boolean;
  /** Los dos instaladores listos: instalar es un clic. */
  ready: boolean;
  /** El de la nueva está listo (basta para instalar forzado). */
  newReady: boolean;
  installing: boolean;
  /** «Más tarde»: el aviso no se muestra hasta esta hora (ms). */
  snoozedUntil: number;
}

const INITIAL: UpdaterState = {
  currentVersion: "—",
  lastCheck: null,
  available: null,
  checking: false,
  preparing: false,
  ready: false,
  newReady: false,
  installing: false,
  snoozedUntil: 0,
};

let state: UpdaterState = INITIAL;
const listeners = new Set<() => void>();

function setState(patch: Partial<UpdaterState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function currentGymId(): string | null {
  return useAuthStore.getState().gym?.gym_id ?? null;
}

let preparing: Promise<boolean> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let snoozeTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleRetry() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (state.available && !state.ready) void prepare();
  }, RETRY_PREPARE_MS);
}

// Deja listos los instaladores. true = los dos.
function prepare(): Promise<boolean> {
  if (state.ready) return Promise.resolve(true);
  if (preparing) return preparing;
  setState({ preparing: true });
  preparing = (async () => {
    try {
      const files = await prepareUpdate(state.currentVersion);
      const ready = files.current && files.new;
      setState({ ready, newReady: files.new, preparing: false });
      if (!ready) scheduleRetry();
      return ready;
    } catch {
      setState({ preparing: false });
      scheduleRetry();
      return false;
    } finally {
      preparing = null;
    }
  })();
  return preparing;
}

// Busca versión nueva. true = hay una. Lanza si el check falla.
async function runCheck(): Promise<boolean> {
  setState({ checking: true });
  try {
    const current = await getAppVersion();
    const result = await checkForUpdate(current, currentGymId());
    const info = result.available && result.info ? result.info : null;
    const sameVersion = !!info && info.version === state.available?.version;
    setState({
      currentVersion: current,
      lastCheck: new Date(),
      available: info,
      checking: false,
      ready: sameVersion ? state.ready : false,
      newReady: sameVersion ? state.newReady : false,
    });
    if (info) void prepare();
    return !!info;
  } catch (e) {
    setState({ checking: false });
    throw e;
  }
}

let loopStarted = false;

/** Arranca el ciclo de búsqueda. Llamar una vez (UpdaterShell). */
export function startUpdaterLoop(): () => void {
  if (loopStarted || !isMainWindow()) return () => undefined;
  loopStarted = true;
  let stopped = false;
  let interval: ReturnType<typeof setInterval> | null = null;
  let guardTimer: ReturnType<typeof setTimeout> | null = null;

  const begin = async () => {
    // Una versión recién instalada a prueba (o regresando) no debe bajar
    // otra: podría pisar lo que hace falta para la vuelta atrás.
    if ((await guardState()) !== "normal") {
      if (!stopped) guardTimer = setTimeout(() => void begin(), GUARD_POLL_MS);
      return;
    }
    if (stopped) return;
    void runCheck().catch(() => undefined);
    interval = setInterval(() => void runCheck().catch(() => undefined), CHECK_INTERVAL_MS);
  };
  void begin();

  return () => {
    stopped = true;
    if (interval) clearInterval(interval);
    if (guardTimer) clearTimeout(guardTimer);
    loopStarted = false;
  };
}

/** «Buscar actualizaciones» manual (Ajustes → Sobre Tinta, aviso de versión). */
export async function triggerCheck(): Promise<boolean> {
  try {
    const available = await runCheck();
    if (!available) toast.success(t.upToDate, { id: "updater-check" });
    return available;
  } catch (e) {
    toast.error(t.errors.check, { id: "updater-check" });
    throw e;
  }
}

/**
 * Instala la versión nueva. `force` sólo desde el aviso de versión
 * incompatible: instala aunque falte el instalador de la versión actual.
 */
export async function installNow(opts: { force?: boolean } = {}): Promise<boolean> {
  if (state.installing || !state.available) return false;
  const force = !!opts.force;
  setState({ installing: true });

  // Volver a preguntar: una versión que se detuvo después de bajarla ya no
  // se instala. Sin red se sigue con lo ya verificado en disco.
  const offeredVersion = state.available.version;
  const stillOffered = await runCheck().catch(() => null);
  if (stillOffered === false) {
    setState({ installing: false });
    toast.info(t.errors.withdrawn, { id: "updater-install" });
    return false;
  }
  if (stillOffered && state.available?.version !== offeredVersion) {
    // Llegó otra versión: el aviso vuelve a salir cuando esté lista.
    setState({ installing: false });
    toast.info(t.errors.changed, { id: "updater-install" });
    return false;
  }

  const canInstall = () => state.ready || (force && state.newReady);
  if (!canInstall()) await prepare();
  if (!canInstall()) {
    setState({ installing: false });
    toast.error(t.errors.notReady, { id: "updater-install" });
    return false;
  }

  const res = await applyUpdate(state.currentVersion, { force });
  if (res.ok) return true;
  setState({ installing: false });
  if (res.reason === "permission-denied") {
    toast.warning(t.errors.permission, { id: "updater-install" });
  } else if (res.reason === "not-ready") {
    setState({ ready: false, newReady: false });
    toast.error(t.errors.notReady, { id: "updater-install" });
    void prepare();
  } else {
    toast.error(t.errors.install, { id: "updater-install" });
  }
  return false;
}

/** «Más tarde»: oculta el aviso unas horas. */
export function snoozeUpdate() {
  setState({ snoozedUntil: Date.now() + SNOOZE_MS });
  if (snoozeTimer) clearTimeout(snoozeTimer);
  snoozeTimer = setTimeout(() => setState({ snoozedUntil: 0 }), SNOOZE_MS);
}

export function useUpdater() {
  const s = useSyncExternalStore(subscribe, () => state, () => state);
  return {
    ...s,
    showBanner: s.ready && !s.installing && Date.now() >= s.snoozedUntil,
    triggerCheck,
    installNow,
    snooze: snoozeUpdate,
  };
}

/** Sólo para pruebas. */
export function resetUpdaterStore() {
  state = INITIAL;
  preparing = null;
  loopStarted = false;
  if (retryTimer) clearTimeout(retryTimer);
  if (snoozeTimer) clearTimeout(snoozeTimer);
  retryTimer = null;
  snoozeTimer = null;
  listeners.forEach((l) => l());
}
