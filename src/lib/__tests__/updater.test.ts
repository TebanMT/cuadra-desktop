import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { checkMock, invokeMock, relaunchMock, postMock } = vi.hoisted(() => ({
  checkMock: vi.fn(),
  invokeMock: vi.fn(),
  relaunchMock: vi.fn(),
  postMock: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-updater", () => ({ check: (...a: unknown[]) => checkMock(...a) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invokeMock(...a) }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: () => relaunchMock() }));
vi.mock("@/lib/api", () => ({ api: { post: (...a: unknown[]) => postMock(...a) } }));

import { applyUpdate, checkForUpdate, prepareUpdate, resetUpdaterState } from "../updater";

function pretendInTauri(on: boolean) {
  const w = window as unknown as Record<string, unknown>;
  if (on) w.__TAURI_INTERNALS__ = {};
  else delete w.__TAURI_INTERNALS__;
}

function fakeUpdate(version = "1.3.0") {
  return {
    version,
    body: "Notas",
    date: "2026-11-28T00:00:00Z",
    download: vi.fn(async () => undefined),
    install: vi.fn(async () => undefined),
  };
}

// invoke responde por comando; lo no listado regresa undefined.
function commands(map: Record<string, unknown>) {
  invokeMock.mockImplementation(async (cmd: string) => {
    const v = map[cmd];
    if (v instanceof Error) throw v;
    return v;
  });
}

describe("updater", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetUpdaterState();
    pretendInTauri(true);
    postMock.mockResolvedValue(undefined);
    relaunchMock.mockResolvedValue(undefined);
    commands({ get_skipped_update_version: null, prefetch_rollback_installer: true });
  });
  afterEach(() => pretendInTauri(false));

  it("manda el gym al cloud para que los gyms piloto reciban primero", async () => {
    checkMock.mockResolvedValue(null);
    const res = await checkForUpdate("1.2.10", "gym-1");
    expect(checkMock).toHaveBeenCalledWith({ headers: { "X-Tinta-Gym-ID": "gym-1" } });
    expect(res.available).toBe(false);
  });

  it("sin gym (antes de iniciar sesión) busca sin encabezado", async () => {
    checkMock.mockResolvedValue(null);
    await checkForUpdate("1.2.10", null);
    expect(checkMock).toHaveBeenCalledWith(undefined);
  });

  it("no vuelve a ofrecer la versión que ya se regresó por no arrancar", async () => {
    checkMock.mockResolvedValue(fakeUpdate("1.3.0"));
    commands({ get_skipped_update_version: "1.3.0" });
    const res = await checkForUpdate("1.2.10", "gym-1");
    expect(res.available).toBe(false);
  });

  it("ofrece una versión distinta a la saltada", async () => {
    checkMock.mockResolvedValue(fakeUpdate("1.3.1"));
    commands({ get_skipped_update_version: "1.3.0" });
    const res = await checkForUpdate("1.2.10", "gym-1");
    expect(res).toMatchObject({ available: true, info: { version: "1.3.1" } });
  });

  it("prepara: baja la nueva una sola vez y guarda el instalador de la actual", async () => {
    const upd = fakeUpdate();
    checkMock.mockResolvedValue(upd);
    await checkForUpdate("1.2.10", "gym-1");

    await expect(prepareUpdate("1.2.10")).resolves.toBe(true);
    await expect(prepareUpdate("1.2.10")).resolves.toBe(true);

    expect(upd.download).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("prefetch_rollback_installer", { currentVersion: "1.2.10" });
  });

  it("no instala nada que no se haya bajado", async () => {
    const upd = fakeUpdate();
    checkMock.mockResolvedValue(upd);
    await checkForUpdate("1.2.10", "gym-1");

    const res = await applyUpdate("1.2.10");
    expect(res).toEqual({ ok: false, reason: "not-ready", restarting: false });
    expect(upd.install).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalledWith("prepare_update", expect.anything());
  });

  it("instala: primero respaldo y prueba (Rust), luego el instalador", async () => {
    const upd = fakeUpdate();
    checkMock.mockResolvedValue(upd);
    await checkForUpdate("1.2.10", "gym-1");
    await prepareUpdate("1.2.10");

    const order: string[] = [];
    invokeMock.mockImplementation(async (cmd: string) => {
      order.push(cmd);
      return cmd === "prefetch_rollback_installer" ? true : undefined;
    });
    upd.install.mockImplementation(async () => {
      order.push("install");
    });

    const res = await applyUpdate("1.2.10");
    expect(res.ok).toBe(true);
    expect(order).toEqual(["prepare_update", "install"]);
    expect(invokeMock).toHaveBeenCalledWith("prepare_update", { from: "1.2.10", to: "1.3.0" });
  });

  it("sin copia del instalador de la actual no apaga nada ni reinicia", async () => {
    const upd = fakeUpdate();
    checkMock.mockResolvedValue(upd);
    await checkForUpdate("1.2.10", "gym-1");
    await prepareUpdate("1.2.10");
    commands({ prepare_update: new Error("no hay copia del instalador de la versión 1.2.10") });

    const res = await applyUpdate("1.2.10");
    expect(res).toEqual({ ok: false, reason: "not-ready", restarting: false });
    expect(upd.install).not.toHaveBeenCalled();
    expect(relaunchMock).not.toHaveBeenCalled();
  });

  it("si falla el instalador, cancela la prueba y reinicia la app", async () => {
    const upd = fakeUpdate();
    checkMock.mockResolvedValue(upd);
    await checkForUpdate("1.2.10", "gym-1");
    await prepareUpdate("1.2.10");
    upd.install.mockRejectedValue(new Error("boom"));

    const res = await applyUpdate("1.2.10");
    expect(res).toMatchObject({ ok: false, reason: "boom", restarting: true });
    expect(invokeMock.mock.calls.map((c) => c[0])).toContain("cancel_prepared_update");
    expect(relaunchMock).toHaveBeenCalledTimes(1);
  });

  it("si falla el respaldo (otro error), reinicia para levantar la base otra vez", async () => {
    const upd = fakeUpdate();
    checkMock.mockResolvedValue(upd);
    await checkForUpdate("1.2.10", "gym-1");
    await prepareUpdate("1.2.10");
    commands({ prepare_update: new Error("no pude copiar la base") });

    const res = await applyUpdate("1.2.10");
    expect(res).toMatchObject({ ok: false, restarting: true });
    expect(upd.install).not.toHaveBeenCalled();
    expect(relaunchMock).toHaveBeenCalledTimes(1);
  });
});
