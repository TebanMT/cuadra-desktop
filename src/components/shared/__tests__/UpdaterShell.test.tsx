import { MemoryRouter } from "react-router-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  check: vi.fn(),
  prepare: vi.fn(),
  apply: vi.fn(),
  readMarker: vi.fn(),
  clearMarker: vi.fn(),
  guard: vi.fn(),
  main: true,
  sync: { data: { state: "idle" } as { state: string } },
  toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));

vi.mock("@/lib/updater", () => ({
  checkForUpdate: (...a: unknown[]) => m.check(...a),
  prepareUpdate: (...a: unknown[]) => m.prepare(...a),
  applyUpdate: (...a: unknown[]) => m.apply(...a),
  readRollbackMarker: () => m.readMarker(),
  clearRollbackMarker: () => m.clearMarker(),
  guardState: () => m.guard(),
  isMainWindow: () => m.main,
}));
vi.mock("@/lib/tauri-bridge", () => ({
  getAppVersion: async () => "1.2.10",
  listenEvent: async () => () => undefined,
}));
vi.mock("@/hooks/useSyncStatus", () => ({ useSyncStatus: () => m.sync }));
vi.mock("@/stores/useAuthStore", () => {
  const authState = { gym: { gym_id: "gym-piloto" }, readOnly: false };
  const useAuthStore = (selector: (s: typeof authState) => unknown) => selector(authState);
  useAuthStore.getState = () => authState;
  return { useAuthStore };
});
vi.mock("sonner", () => ({ toast: m.toast }));

import { UpdaterShell } from "../UpdaterShell";
import { resetUpdaterStore } from "@/hooks/useUpdater";

function show() {
  return render(
    <MemoryRouter>
      <UpdaterShell />
    </MemoryRouter>,
  );
}

const offered = { available: true, info: { version: "1.3.0", notes: null, pubDate: null } };
const bothReady = { current: true, new: true };

async function openConfirmAndInstall() {
  fireEvent.click(await screen.findByRole("button", { name: "Actualizar ahora" }));
  fireEvent.click(await screen.findByRole("button", { name: "Actualizar" }));
}

describe("UpdaterShell", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetUpdaterStore();
    m.main = true;
    m.sync = { data: { state: "idle" } };
    m.guard.mockResolvedValue("normal");
    m.readMarker.mockResolvedValue(null);
    m.clearMarker.mockResolvedValue(undefined);
    m.check.mockResolvedValue(offered);
    m.prepare.mockResolvedValue(bothReady);
    m.apply.mockResolvedValue({ ok: true });
  });

  it("busca con el gym y avisa sólo cuando los dos instaladores están listos", async () => {
    let finish: (files: { current: boolean; new: boolean }) => void = () => undefined;
    m.prepare.mockReturnValue(new Promise((r) => (finish = r)));
    show();

    await waitFor(() => expect(m.check).toHaveBeenCalledWith("1.2.10", "gym-piloto"));
    await waitFor(() => expect(m.prepare).toHaveBeenCalledWith("1.2.10"));
    expect(screen.queryByText(/Hay una versión nueva de Tinta/)).not.toBeInTheDocument();

    finish(bothReady);
    expect(await screen.findByText(/Hay una versión nueva de Tinta \(1\.3\.0\)/)).toBeInTheDocument();
  });

  it("sin el instalador de la versión actual no ofrece instalar", async () => {
    m.prepare.mockResolvedValue({ current: false, new: true });
    show();
    await waitFor(() => expect(m.prepare).toHaveBeenCalled());
    expect(screen.queryByText(/Hay una versión nueva/)).not.toBeInTheDocument();
  });

  it("no avisa si no hay versión nueva", async () => {
    m.check.mockResolvedValue({ available: false });
    show();
    await waitFor(() => expect(m.check).toHaveBeenCalled());
    expect(m.prepare).not.toHaveBeenCalled();
    expect(screen.queryByText(/Hay una versión nueva/)).not.toBeInTheDocument();
  });

  it("en el kiosko y la flotante no busca ni pinta nada", async () => {
    m.main = false;
    show();
    await new Promise((r) => setTimeout(r, 20));
    expect(m.guard).not.toHaveBeenCalled();
    expect(m.check).not.toHaveBeenCalled();
    expect(m.readMarker).not.toHaveBeenCalled();
  });

  it("con una versión a prueba no busca otra", async () => {
    m.guard.mockResolvedValue("probation");
    show();
    await waitFor(() => expect(m.guard).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(m.check).not.toHaveBeenCalled();
  });

  it("nunca instala sin confirmación", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Actualizar ahora" }));
    expect(await screen.findByText("¿Actualizar Tinta ahora?")).toBeInTheDocument();
    expect(m.apply).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Ahora no" }));
    await waitFor(() => expect(screen.queryByText("¿Actualizar Tinta ahora?")).not.toBeInTheDocument());
    expect(m.apply).not.toHaveBeenCalled();
  });

  it("al confirmar vuelve a preguntar al cloud, instala y muestra «Actualizando Tinta…»", async () => {
    m.apply.mockReturnValue(new Promise(() => undefined)); // en Windows la app se cierra
    show();
    await openConfirmAndInstall();

    await waitFor(() => expect(m.apply).toHaveBeenCalledWith("1.2.10", { force: false }));
    expect(m.check).toHaveBeenCalledTimes(2);
    expect(await screen.findByRole("heading", { name: "Actualizando Tinta…" })).toBeInTheDocument();
    expect(screen.queryByText(/Hay una versión nueva/)).not.toBeInTheDocument();
  });

  it("si Windows no da permiso, Tinta sigue y el aviso vuelve", async () => {
    m.apply.mockResolvedValue({ ok: false, reason: "permission-denied" });
    show();
    await openConfirmAndInstall();

    await waitFor(() => expect(m.toast.warning).toHaveBeenCalled());
    expect(screen.queryByRole("heading", { name: "Actualizando Tinta…" })).not.toBeInTheDocument();
    expect(await screen.findByText(/Hay una versión nueva de Tinta/)).toBeInTheDocument();
  });

  it("una versión que ya no se ofrece no se instala", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Actualizar ahora" }));
    m.check.mockResolvedValue({ available: false });
    fireEvent.click(await screen.findByRole("button", { name: "Actualizar" }));

    await waitFor(() => expect(m.toast.info).toHaveBeenCalled());
    expect(m.apply).not.toHaveBeenCalled();
  });

  it("si falta un instalador al instalar, avisa y lo vuelve a preparar", async () => {
    m.apply.mockResolvedValue({ ok: false, reason: "not-ready" });
    show();
    await openConfirmAndInstall();

    await waitFor(() => expect(m.toast.error).toHaveBeenCalled());
    await waitFor(() => expect(m.prepare).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("heading", { name: "Actualizando Tinta…" })).not.toBeInTheDocument();
  });

  it("«Más tarde» esconde el aviso", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Recordarme más tarde" }));
    await waitFor(() => expect(screen.queryByText(/Hay una versión nueva/)).not.toBeInTheDocument());
  });

  it("avisa la vuelta atrás con la versión a la que regresó", async () => {
    m.check.mockResolvedValue({ available: false });
    m.readMarker.mockResolvedValue({
      at: "2026-11-28T10:00:00Z",
      failed_version: "1.3.0",
      previous_version: "1.2.10",
      fail_count: 1,
      rolled_back: true,
      reason: "la pantalla principal no cargó",
    });
    show();
    expect(await screen.findByText(/La versión 1\.3\.0 no arrancó bien, así que volvimos a la 1\.2\.10/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Cerrar aviso" }));
    await waitFor(() => expect(m.clearMarker).toHaveBeenCalled());
    expect(screen.queryByText(/no arrancó bien/)).not.toBeInTheDocument();
  });

  it("si se siguió con la versión nueva, pide llamar a soporte", async () => {
    m.check.mockResolvedValue({ available: false });
    m.readMarker.mockResolvedValue({
      at: "2026-11-28T10:00:00Z",
      failed_version: "1.3.0",
      previous_version: "1.2.10",
      fail_count: 3,
      rolled_back: false,
      reason: "no se confirmó en varios arranques",
    });
    show();
    expect(await screen.findByText(/seguimos con ella.*llama a soporte de Tinta/)).toBeInTheDocument();
  });

  describe("versión incompatible", () => {
    beforeEach(() => {
      m.sync = { data: { state: "schema_upgrade_required" } };
    });

    it("sin versión disponible deja seguir trabajando", async () => {
      m.check.mockResolvedValue({ available: false });
      show();
      expect(await screen.findByText(/Todavía no hay una versión nueva disponible/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Seguir trabajando" }));
      await waitFor(() =>
        expect(screen.queryByText(/Todavía no hay una versión nueva disponible/)).not.toBeInTheDocument(),
      );
    });

    it("instala aunque falte el instalador de la versión actual", async () => {
      m.prepare.mockResolvedValue({ current: false, new: true });
      m.apply.mockReturnValue(new Promise(() => undefined));
      show();
      expect(await screen.findByText(/no tenemos la versión que usas ahora/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Actualizar ahora" }));
      await waitFor(() => expect(m.apply).toHaveBeenCalledWith("1.2.10", { force: true }));
    });
  });
});
