import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  check: vi.fn(),
  invoke: vi.fn(),
  post: vi.fn(),
  label: "main",
}));

vi.mock("@tauri-apps/plugin-updater", () => ({ check: (...a: unknown[]) => m.check(...a) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => m.invoke(...a) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: m.label }) }));
vi.mock("@/lib/api", () => ({ api: { post: (...a: unknown[]) => m.post(...a) } }));

import {
  applyUpdate,
  checkForUpdate,
  guardState,
  isMainWindow,
  prepareUpdate,
  reportHealthyOnce,
  resetUpdaterState,
} from "../updater";

function pretendInTauri(on: boolean) {
  const w = window as unknown as Record<string, unknown>;
  if (on) w.__TAURI_INTERNALS__ = {};
  else delete w.__TAURI_INTERNALS__;
}

function fakeUpdate(version = "1.3.0") {
  return { version, body: "Notas", date: "2026-11-28T00:00:00Z" };
}

// invoke responde por comando; lo no listado regresa undefined.
function commands(map: Record<string, unknown>) {
  m.invoke.mockImplementation(async (cmd: string) => {
    const v = map[cmd];
    if (v instanceof Error) throw v;
    return v;
  });
}

async function offer(version = "1.3.0") {
  m.check.mockResolvedValue(fakeUpdate(version));
  await checkForUpdate("1.2.10", "gym-1");
}

describe("updater", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetUpdaterState();
    pretendInTauri(true);
    m.label = "main";
    m.post.mockResolvedValue(undefined);
    commands({
      get_skipped_update_version: null,
      prepare_update_files: { current: true, new: true },
      apply_update: "permission-denied",
      update_guard_state: "normal",
    });
  });
  afterEach(() => {
    pretendInTauri(false);
    vi.unstubAllGlobals();
  });

  it("manda el gym al cloud para que los gyms piloto reciban primero", async () => {
    m.check.mockResolvedValue(null);
    const res = await checkForUpdate("1.2.10", "gym-1");
    expect(m.check).toHaveBeenCalledWith({ timeout: 30_000, headers: { "X-Tinta-Gym-ID": "gym-1" } });
    expect(res.available).toBe(false);
  });

  it("sin gym (antes de iniciar sesión) busca sin encabezado", async () => {
    m.check.mockResolvedValue(null);
    await checkForUpdate("1.2.10", null);
    expect(m.check).toHaveBeenCalledWith({ timeout: 30_000 });
  });

  it("no vuelve a ofrecer la versión que ya se regresó por no arrancar", async () => {
    commands({ get_skipped_update_version: "1.3.0" });
    m.check.mockResolvedValue(fakeUpdate("1.3.0"));
    const res = await checkForUpdate("1.2.10", "gym-1");
    expect(res.available).toBe(false);
    // Y no queda nada que preparar ni instalar.
    expect(await prepareUpdate("1.2.10")).toEqual({ current: false, new: false });
  });

  it("ofrece una versión distinta a la saltada", async () => {
    commands({ get_skipped_update_version: "1.3.0" });
    m.check.mockResolvedValue(fakeUpdate("1.3.1"));
    const res = await checkForUpdate("1.2.10", "gym-1");
    expect(res).toMatchObject({ available: true, info: { version: "1.3.1" } });
  });

  it("prepara en Rust los dos instaladores: el de la actual y el de la nueva", async () => {
    await offer("1.3.0");
    commands({ prepare_update_files: { current: false, new: true } });
    await expect(prepareUpdate("1.2.10")).resolves.toEqual({ current: false, new: true });
    expect(m.invoke).toHaveBeenCalledWith("prepare_update_files", {
      currentVersion: "1.2.10",
      newVersion: "1.3.0",
    });
  });

  it("sin versión ofrecida no prepara ni instala nada", async () => {
    expect(await prepareUpdate("1.2.10")).toEqual({ current: false, new: false });
    expect(await applyUpdate("1.2.10")).toEqual({ ok: false, reason: "not-ready" });
    expect(m.invoke).not.toHaveBeenCalled();
  });

  it("instala la versión que se preparó y reporta si Windows no dio permiso", async () => {
    await offer("1.3.0");
    const res = await applyUpdate("1.2.10");
    expect(m.invoke).toHaveBeenCalledWith("apply_update", {
      from: "1.2.10",
      to: "1.3.0",
      allowWithoutBackup: false,
    });
    expect(res).toEqual({ ok: false, reason: "permission-denied" });
  });

  it("forzado (versión incompatible) permite instalar sin el instalador de la actual", async () => {
    await offer("1.3.0");
    await applyUpdate("1.2.10", { force: true });
    expect(m.invoke).toHaveBeenCalledWith("apply_update", expect.objectContaining({ allowWithoutBackup: true }));
  });

  it("si falta un instalador regresa not-ready; otro error regresa su texto", async () => {
    await offer("1.3.0");
    commands({ apply_update: new Error("no hay copia del instalador de la versión 1.2.10") });
    expect(await applyUpdate("1.2.10")).toEqual({ ok: false, reason: "not-ready" });
    commands({ apply_update: new Error("no está descargada la versión 1.3.0") });
    expect(await applyUpdate("1.2.10")).toEqual({ ok: false, reason: "not-ready" });
    commands({ apply_update: new Error("disco lleno") });
    expect(await applyUpdate("1.2.10")).toEqual({ ok: false, reason: "disco lleno" });
  });

  it("avisa que la pantalla cargó sólo si el sidecar responde", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ status: 200 });
    vi.stubGlobal("fetch", fetchMock);
    await expect(reportHealthyOnce("http://127.0.0.1:9090")).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:9090/health", { cache: "no-store" });
    expect(m.invoke).toHaveBeenCalledWith("report_app_healthy", undefined);

    m.invoke.mockClear();
    fetchMock.mockResolvedValue({ status: 503 });
    await expect(reportHealthyOnce("http://127.0.0.1:9090")).resolves.toBe(false);
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(reportHealthyOnce("http://127.0.0.1:9090")).resolves.toBe(false);
    expect(m.invoke).not.toHaveBeenCalledWith("report_app_healthy", undefined);
  });

  it("el kiosko y la flotante no son la ventana principal y no reportan", async () => {
    m.label = "kiosk";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(isMainWindow()).toBe(false);
    await expect(reportHealthyOnce("http://127.0.0.1:9090")).resolves.toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    m.label = "checkin-float";
    expect(isMainWindow()).toBe(false);
  });

  it("el estado de la prueba cae a normal si Rust no responde", async () => {
    commands({ update_guard_state: "probation" });
    expect(await guardState()).toBe("probation");
    commands({ update_guard_state: new Error("x") });
    expect(await guardState()).toBe("normal");
  });
});
