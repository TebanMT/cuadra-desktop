// useUpdater — estado compartido de la actualización del programa (ADR-005
// §2.7, rehecho 28-nov-2026).
//
// Comportamiento:
//   1. UpdaterShell arranca el ciclo una vez (startUpdaterLoop): busca al
//      arrancar y cada 6 h, mandando el gym para que el cloud ofrezca
//      primero las versiones nuevas a los gyms piloto.
//   2. Si hay versión nueva, la descarga en segundo plano junto con el
//      instalador de la versión actual (para poder regresar). Si falla la
//      red, reintenta cada 30 min.
//   3. Cuando todo está listo (`ready`), UpdaterShell muestra un aviso con
//      «Actualizar ahora». Nunca se instala solo: Windows pide permiso en
//      cada actualización y alguien tiene que darle «Sí».
//   4. Ajustes → Sobre Tinta lee el mismo estado (no arranca otro ciclo).
//
// El modal bloqueante «Tu versión ya no es compatible» vive en UpdaterShell
// y reacciona a useSyncStatus (schema_upgrade_required), no a este hook.

import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import { applyUpdate, checkForUpdate, prepareUpdate, type UpdateInfo } from "@/lib/updater";
import { getAppVersion } from "@/lib/tauri-bridge";
import { useAuthStore } from "@/stores/useAuthStore";
import { updater as t } from "@/strings/updater";

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 h
const RETRY_PREPARE_MS = 30 * 60 * 1000; // 30 min
const SNOOZE_MS = 4 * 60 * 60 * 1000; // «Más tarde» = 4 h

export interface UpdaterState {
  currentVersion: string;
  lastCheck: Date | null;
  /** Versión nueva ofrecida por el cloud (null = al día). */
  available: UpdateInfo | null;
  checking: boolean;
  /** Descargando la nueva / guardando el instalador de la actual. */
  preparing: boolean;
  /** Todo listo: instalar es un clic. */
  ready: boolean;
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

function prepare(): Promise<boolean> {
  if (state.ready) return Promise.resolve(true);
  if (preparing) return preparing;
  setState({ preparing: true });
  preparing = (async () => {
    try {
      const ok = await prepareUpdate(state.currentVersion);
      setState({ ready: ok, preparing: false });
      if (!ok) scheduleRetry();
      return ok;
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
    const sameVersion = info?.version === state.available?.version;
    setState({
      currentVersion: current,
      lastCheck: new Date(),
      available: info,
      checking: false,
      ready: sameVersion ? state.ready : false,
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
  if (loopStarted) return () => undefined;
  loopStarted = true;
  void runCheck().catch(() => undefined);
  const id = setInterval(() => void runCheck().catch(() => undefined), CHECK_INTERVAL_MS);
  return () => {
    clearInterval(id);
    loopStarted = false;
  };
}

/** «Buscar actualizaciones» manual (Ajustes → Sobre Tinta). */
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

/** Instala la versión nueva (la prepara antes si hiciera falta). */
export async function installNow(): Promise<boolean> {
  if (state.installing || !state.available) return false;
  setState({ installing: true });
  const ready = state.ready || (await prepare());
  if (!ready) {
    setState({ installing: false });
    toast.error(t.errors.notReady, { id: "updater-install" });
    return false;
  }
  const res = await applyUpdate(state.currentVersion);
  if (!res.ok) {
    setState({ installing: false, ready: res.reason === "not-ready" ? false : state.ready });
    toast.error(res.restarting ? t.errors.install : t.errors.notReady, { id: "updater-install" });
    if (res.reason === "not-ready") void prepare();
    return false;
  }
  return true;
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
