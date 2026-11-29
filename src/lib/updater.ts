// updater.ts — búsqueda de versiones nuevas (plugin updater) + puente a los
// comandos Rust que descargan, instalan y vigilan la actualización, con
// telemetry hacia el cloud (ADR-005 §7). El hook (useUpdater) sólo
// orquesta el UI; la lógica vive acá para que sea testeable.
//
// Flujo (rehecho 28-nov-2026 y endurecido tras la auditoría):
//   1. checkForUpdate manda X-Tinta-Gym-ID: el cloud ofrece primero las
//      versiones nuevas a los gyms piloto. Sólo pregunta; no baja nada.
//   2. prepareUpdate, en segundo plano (Rust, una descarga a la vez): deja
//      en backups/ el instalador verificado de la versión NUEVA y el de la
//      ACTUAL, que es a dónde se regresa si la nueva no arranca.
//   3. applyUpdate, sólo cuando el operador lo pide: Rust apaga el sidecar,
//      copia la base, deja la versión nueva a prueba y lanza el instalador
//      revisando que Windows lo haya arrancado. Tinta se instala para todos
//      los usuarios, así que Windows pide permiso: si le dicen «No», Tinta
//      sigue abierta y no pasa nada.
//   4. reportHealthyOnce: la ventana principal avisa que cargó y que el
//      sidecar le respondió — parte de lo que confirma una versión nueva.
// Sólo la ventana principal corre esto (kiosko y flotante no).

import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauri } from "./utils";
import { api } from "./api";
import { MAIN_WINDOW_LABEL } from "./windowLabels";

/** La ventana principal (no el kiosko ni la flotante). Fuera de Tauri, sí. */
export function isMainWindow(): boolean {
  if (!isTauri()) return true;
  try {
    return getCurrentWindow().label === MAIN_WINDOW_LABEL;
  } catch {
    return true;
  }
}

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const core = await import("@tauri-apps/api/core");
  return core.invoke<T>(cmd, args);
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// ---------------------------------------------------------------------------
// Marker de vuelta atrás (ver src-tauri/src/boot_guard.rs)
// ---------------------------------------------------------------------------
// Cuando la versión nueva no arranca, Rust regresa a la anterior (o, si no
// puede, sigue con la nueva) y deja este marker. El FE lo lee para avisar;
// cuando el operador lo cierra, llamamos clearRollbackMarker.

export interface RollbackMarker {
  at: string;
  failed_version: string;
  previous_version: string | null;
  fail_count: number;
  /** true = se reinstaló la anterior; false = se siguió con la nueva. */
  rolled_back: boolean;
  reason?: string | null;
}

export async function readRollbackMarker(): Promise<RollbackMarker | null> {
  if (!isTauri()) return null;
  const res = await invoke<RollbackMarker | null>("read_auto_rollback_marker");
  if (res) {
    void reportTelemetry({
      kind: "auto_rollback",
      from: res.failed_version,
      to: res.rolled_back ? (res.previous_version ?? "previous-installer") : res.failed_version,
      reason: `${res.reason ?? "sin causa"}; arranques=${res.fail_count}, rolled_back=${res.rolled_back}`,
    });
  }
  return res;
}

export async function clearRollbackMarker(): Promise<void> {
  if (!isTauri()) return;
  await invoke("clear_auto_rollback_marker");
}

// Estado de la prueba de una versión recién instalada. Mientras no sea
// "normal" el FE no busca ni descarga otra versión.
export type GuardState = "normal" | "probation" | "rolling_back";

export async function guardState(): Promise<GuardState> {
  if (!isTauri()) return "normal";
  return invoke<GuardState>("update_guard_state").catch(() => "normal" as const);
}

/**
 * Avisa a Rust que la ventana principal cargó y que el sidecar responde.
 * true = no hace falta repetir (avisado, o no aplica: fuera de Tauri o en
 * otra ventana). Cualquier respuesta HTTP menor a 500 cuenta: un 401/402
 * también prueba que el sidecar está vivo.
 */
export async function reportHealthyOnce(sidecarUrl: string): Promise<boolean> {
  if (!isTauri() || !isMainWindow()) return true;
  try {
    const res = await fetch(`${sidecarUrl}/health`, { cache: "no-store" });
    if (res.status >= 500) return false;
    await invoke("report_app_healthy");
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Telemetry (ADR-005 §7). Best-effort: no debe interrumpir el flujo.
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Buscar, preparar, instalar
// ---------------------------------------------------------------------------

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

// La versión ofrecida en el último check. El check, la descarga en segundo
// plano y el botón comparten esta referencia, así que el botón instala
// exactamente la versión que se preparó.
let offered: UpdateInfo | null = null;

export async function checkForUpdate(currentVersion: string, gymId?: string | null): Promise<CheckResult> {
  void reportTelemetry({ kind: "update_check", currentVersion });
  if (!isTauri()) {
    // Fuera de Tauri (dev en browser) — "sin update" para que la UI no rompa.
    return { available: false };
  }
  const plugin = await import("@tauri-apps/plugin-updater");
  const update = await plugin.check({
    timeout: 30_000,
    ...(gymId ? { headers: { "X-Tinta-Gym-ID": gymId } } : {}),
  });
  if (!update) {
    offered = null;
    return { available: false, current: currentVersion };
  }
  // La versión que se regresó por no arrancar no se vuelve a ofrecer.
  const skipped = await invoke<string | null>("get_skipped_update_version").catch(() => null);
  if (skipped && skipped === update.version) {
    offered = null;
    return { available: false, current: currentVersion };
  }
  const info: UpdateInfo = { version: update.version, notes: update.body ?? null, pubDate: update.date ?? null };
  offered = info;
  void reportTelemetry({ kind: "update_available", currentVersion, newVersion: update.version });
  return { available: true, current: currentVersion, info };
}

export interface PreparedFiles {
  /** Instalador verificado de la versión instalada (para regresar). */
  current: boolean;
  /** Instalador verificado de la versión nueva. */
  new: boolean;
}

// prepareUpdate deja listos los dos instaladores. Idempotente: lo ya
// guardado no se vuelve a bajar. Lanza si falla la red (el hook reintenta).
export async function prepareUpdate(currentVersion: string): Promise<PreparedFiles> {
  const target = offered;
  if (!target) return { current: false, new: false };
  void reportTelemetry({ kind: "update_download_started", newVersion: target.version });
  const files = await invoke<PreparedFiles>("prepare_update_files", {
    currentVersion,
    newVersion: target.version,
  });
  if (files.new) void reportTelemetry({ kind: "update_download_completed", newVersion: target.version });
  return files;
}

export interface ApplyResult {
  ok: boolean;
  /**
   * Por qué no se instaló: "not-ready" (falta un instalador),
   * "permission-denied" (Windows no dio permiso) u otro error.
   */
  reason?: string;
}

// applyUpdate instala la versión preparada. En Windows, si Windows arrancó
// el instalador, Rust cierra la app y esto no regresa. Si regresa, Tinta
// sigue abierta (Rust ya volvió a levantar el sidecar).
// `force` sólo desde el aviso de versión incompatible: instala aunque no
// esté el instalador de la versión actual.
export async function applyUpdate(currentVersion: string, opts: { force?: boolean } = {}): Promise<ApplyResult> {
  const target = offered;
  if (!target) return { ok: false, reason: "not-ready" };
  const newVersion = target.version;
  void reportTelemetry({ kind: "update_apply_started", newVersion });
  try {
    const res = await invoke<string>("apply_update", {
      from: currentVersion,
      to: newVersion,
      allowWithoutBackup: !!opts.force,
    });
    if (res === "permission-denied") {
      void reportTelemetry({ kind: "update_apply_failed", newVersion, reason: res });
      return { ok: false, reason: res };
    }
    return { ok: true };
  } catch (e) {
    const reason = errorText(e);
    void reportTelemetry({ kind: "update_apply_failed", newVersion, reason });
    if (reason.startsWith("no hay copia del instalador") || reason.startsWith("no está descargada")) {
      return { ok: false, reason: "not-ready" };
    }
    return { ok: false, reason };
  }
}

/** Sólo para pruebas: olvida la versión ofrecida. */
export function resetUpdaterState(): void {
  offered = null;
}
