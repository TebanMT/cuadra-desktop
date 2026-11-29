// updater.ts — wrapper sobre @tauri-apps/plugin-updater con telemetry
// hacia el cloud (ADR-005 §7). Aislado en /lib porque el hook (useUpdater)
// es sólo el orquestador del UI; la lógica de check/descarga/instalación
// vive acá para que sea testeable.
//
// Flujo (rehecho 28-nov-2026 — antes sólo BUSCABA la versión nueva y nunca
// la instalaba; el plugin v2 no instala solo al cerrar):
//   1. checkForUpdate manda X-Tinta-Gym-ID: el cloud ofrece primero las
//      versiones nuevas a los gyms piloto.
//   2. prepareUpdate, en segundo plano: baja la versión nueva (firma
//      verificada por el plugin) y deja guardado el instalador verificado
//      de la versión ACTUAL (Rust), que es a dónde se regresa si la nueva
//      no arranca.
//   3. applyUpdate, sólo cuando el operador lo pide: Rust apaga el sidecar,
//      copia la base y deja la versión nueva a prueba; luego el plugin
//      lanza el instalador. Tinta se instala para todos los usuarios, así
//      que Windows pide permiso: por eso nunca se instala sin alguien
//      enfrente.

import type { Update } from "@tauri-apps/plugin-updater";
import { isTauri } from "./utils";
import { api } from "./api";

// ---------------------------------------------------------------------------
// Marker de vuelta atrás (ver src-tauri/src/boot_guard.rs)
// ---------------------------------------------------------------------------
// Cuando la versión nueva no arranca, Rust restaura la base, reinstala la
// anterior y deja este marker. El FE lo lee al boot para avisar; cuando el
// operador lo cierra, llamamos clearRollbackMarker.

export interface RollbackMarker {
  at: string;
  failed_version: string;
  previous_version: string | null;
  fail_count: number;
  rolled_back: boolean;
}

export async function readRollbackMarker(): Promise<RollbackMarker | null> {
  if (!isTauri()) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  const res = await invoke<RollbackMarker | null>("read_auto_rollback_marker");
  if (res) {
    void reportTelemetry({
      kind: "auto_rollback",
      from: res.failed_version,
      to: res.previous_version ?? "previous-installer",
      reason: `boot-fail-count=${res.fail_count}, rolled_back=${res.rolled_back}`,
    });
  }
  return res;
}

export async function clearRollbackMarker(): Promise<void> {
  if (!isTauri()) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("clear_auto_rollback_marker");
}

// Eventos que enviamos al cloud (ADR-005 §7). Best-effort: la telemetry no
// debe interrumpir el flujo de update.
export type UpdateEvent =
  | { kind: "update_check"; currentVersion: string }
  | { kind: "update_available"; currentVersion: string; newVersion: string }
  | { kind: "update_download_started"; newVersion: string }
  | { kind: "update_download_completed"; newVersion: string }
  | { kind: "update_apply_started"; newVersion: string }
  | { kind: "update_apply_failed"; newVersion: string; reason: string }
  | { kind: "auto_rollback"; from: string; to: string; reason: string };

export async function reportTelemetry(evt: UpdateEvent): Promise<void> {
  try {
    await api.post("/api/v1/telemetry/update-event", evt);
  } catch {
    // Silencio intencional: perder un evento no debe dejar a nadie sin
    // actualizar.
  }
}

export interface UpdateInfo {
  version: string;
  notes: string | null;
  // pubDate llega como ISO string; el hook decide cómo renderearlo.
  pubDate: string | null;
}

export interface CheckResult {
  available: boolean;
  info?: UpdateInfo;
  current?: string;
}

// Carga lazy del plugin: import() asíncrono evita pagar el costo al boot
// si el FE se está cargando fuera de Tauri (dev en browser, vitest).
async function loadPlugin() {
  if (!isTauri()) return null;
  return import("@tauri-apps/plugin-updater");
}

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const core = await import("@tauri-apps/api/core");
  return core.invoke<T>(cmd, args);
}

// La versión ofrecida (objeto del plugin) y si ya se bajó. Vive a nivel
// módulo: el check, la descarga en segundo plano y el botón comparten el
// mismo objeto, así que el botón instala exactamente lo que se bajó.
let offered: Update | null = null;
let downloaded = false;

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export async function checkForUpdate(currentVersion: string, gymId?: string | null): Promise<CheckResult> {
  void reportTelemetry({ kind: "update_check", currentVersion });
  const plugin = await loadPlugin();
  if (!plugin) {
    // Fuera de Tauri (dev en browser) — "sin update" para que la UI no rompa.
    return { available: false };
  }
  const update = await plugin.check(gymId ? { headers: { "X-Tinta-Gym-ID": gymId } } : undefined);
  if (!update) {
    offered = null;
    downloaded = false;
    return { available: false, current: currentVersion };
  }
  // La versión que se regresó por no arrancar no se vuelve a ofrecer.
  const skipped = await invoke<string | null>("get_skipped_update_version").catch(() => null);
  if (skipped && skipped === update.version) {
    return { available: false, current: currentVersion };
  }
  if (offered?.version !== update.version) {
    offered = update;
    downloaded = false;
  }
  void reportTelemetry({ kind: "update_available", currentVersion, newVersion: update.version });
  return {
    available: true,
    current: currentVersion,
    info: { version: update.version, notes: update.body ?? null, pubDate: update.date ?? null },
  };
}

// prepareUpdate baja la versión ofrecida y guarda el instalador de la
// actual. true = lista para instalar con un clic. Idempotente: lo ya bajado
// no se vuelve a bajar. Lanza si falla la red (el hook reintenta después).
export async function prepareUpdate(currentVersion: string): Promise<boolean> {
  const update = offered;
  if (!update) return false;
  if (!downloaded) {
    void reportTelemetry({ kind: "update_download_started", newVersion: update.version });
    await update.download();
    if (offered !== update) return false; // llegó otra versión mientras bajaba
    downloaded = true;
    void reportTelemetry({ kind: "update_download_completed", newVersion: update.version });
  }
  return invoke<boolean>("prefetch_rollback_installer", { currentVersion });
}

export interface ApplyResult {
  ok: boolean;
  /** Por qué no se instaló ("not-ready" = falta preparar; otro = error). */
  reason?: string;
  /** true = la app se está reiniciando (el sidecar ya se había apagado). */
  restarting?: boolean;
}

// applyUpdate instala la versión ya preparada. En Windows no regresa: el
// plugin lanza el instalador y cierra la app. Si algo falla después de
// apagar el sidecar, se reinicia la app para no dejarla sin base local.
export async function applyUpdate(currentVersion: string): Promise<ApplyResult> {
  const update = offered;
  if (!update || !downloaded) return { ok: false, reason: "not-ready", restarting: false };
  const newVersion = update.version;
  void reportTelemetry({ kind: "update_apply_started", newVersion });
  try {
    await invoke("prepare_update", { from: currentVersion, to: newVersion });
  } catch (e) {
    const reason = errorText(e);
    void reportTelemetry({ kind: "update_apply_failed", newVersion, reason });
    // Sin instalador de respaldo Rust no apagó nada: la app sigue normal.
    if (reason.startsWith("no hay copia del instalador")) {
      return { ok: false, reason: "not-ready", restarting: false };
    }
    await relaunch();
    return { ok: false, reason, restarting: true };
  }
  try {
    await update.install();
  } catch (e) {
    const reason = errorText(e);
    await invoke("cancel_prepared_update").catch(() => undefined);
    void reportTelemetry({ kind: "update_apply_failed", newVersion, reason });
    await relaunch();
    return { ok: false, reason, restarting: true };
  }
  // macOS (dev): install() regresa sin cerrar la app.
  await relaunch();
  return { ok: true };
}

async function relaunch(): Promise<void> {
  try {
    const process = await import("@tauri-apps/plugin-process");
    await process.relaunch();
  } catch {
    // Fuera de Tauri no hay nada que reiniciar.
  }
}

/** Sólo para pruebas: olvida la versión ofrecida. */
export function resetUpdaterState(): void {
  offered = null;
  downloaded = false;
}
