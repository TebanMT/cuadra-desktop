import { MemoryRouter } from "react-router-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  check: vi.fn(),
  prepare: vi.fn(),
  apply: vi.fn(),
  readMarker: vi.fn(),
  clearMarker: vi.fn(),
  sync: { data: { state: "idle" } as { state: string } },
  toastError: vi.fn(),
}));

vi.mock("@/lib/updater", () => ({
  checkForUpdate: (...a: unknown[]) => m.check(...a),
  prepareUpdate: (...a: unknown[]) => m.prepare(...a),
  applyUpdate: (...a: unknown[]) => m.apply(...a),
  readRollbackMarker: () => m.readMarker(),
  clearRollbackMarker: () => m.clearMarker(),
}));
vi.mock("@/lib/tauri-bridge", () => ({ getAppVersion: async () => "1.2.10" }));
vi.mock("@/hooks/useSyncStatus", () => ({ useSyncStatus: () => m.sync }));
vi.mock("@/stores/useAuthStore", () => {
  const authState = { gym: { gym_id: "gym-piloto" }, readOnly: false };
  const useAuthStore = (selector: (s: typeof authState) => unknown) => selector(authState);
  useAuthStore.getState = () => authState;
  return { useAuthStore };
});
vi.mock("sonner", () => ({
  toast: { error: (...a: unknown[]) => m.toastError(...a), success: vi.fn() },
}));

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

describe("UpdaterShell", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetUpdaterStore();
    m.sync = { data: { state: "idle" } };
    m.readMarker.mockResolvedValue(null);
    m.clearMarker.mockResolvedValue(undefined);
    m.check.mockResolvedValue(offered);
    m.prepare.mockResolvedValue(true);
    m.apply.mockResolvedValue({ ok: true });
  });

  it("busca con el gym y avisa sólo cuando la versión ya está lista", async () => {
    let finish: (ok: boolean) => void = () => undefined;
    m.prepare.mockReturnValue(new Promise<boolean>((r) => (finish = r)));
    show();

    await waitFor(() => expect(m.check).toHaveBeenCalledWith("1.2.10", "gym-piloto"));
    await waitFor(() => expect(m.prepare).toHaveBeenCalledWith("1.2.10"));
    expect(screen.queryByText(/Hay una versión nueva de Tinta/)).not.toBeInTheDocument();

    finish(true);
    expect(await screen.findByText(/Hay una versión nueva de Tinta \(1\.3\.0\)/)).toBeInTheDocument();
  });

  it("no avisa si no hay versión nueva", async () => {
    m.check.mockResolvedValue({ available: false });
    show();
    await waitFor(() => expect(m.check).toHaveBeenCalled());
    expect(m.prepare).not.toHaveBeenCalled();
    expect(screen.queryByText(/Hay una versión nueva/)).not.toBeInTheDocument();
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

  it("al confirmar instala y muestra «Actualizando Tinta…»", async () => {
    m.apply.mockReturnValue(new Promise(() => undefined)); // en Windows la app se cierra
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Actualizar ahora" }));
    fireEvent.click(await screen.findByRole("button", { name: "Actualizar" }));

    await waitFor(() => expect(m.apply).toHaveBeenCalledWith("1.2.10"));
    expect(await screen.findByRole("heading", { name: "Actualizando Tinta…" })).toBeInTheDocument();
    expect(screen.queryByText(/Hay una versión nueva/)).not.toBeInTheDocument();
  });

  it("si no está lista al instalar, avisa y vuelve a prepararla", async () => {
    m.apply.mockResolvedValue({ ok: false, reason: "not-ready", restarting: false });
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Actualizar ahora" }));
    fireEvent.click(await screen.findByRole("button", { name: "Actualizar" }));

    await waitFor(() => expect(m.toastError).toHaveBeenCalled());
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
    });
    show();
    expect(await screen.findByText(/La versión 1\.3\.0 no arrancó bien, así que volvimos a la 1\.2\.10/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Cerrar aviso" }));
    await waitFor(() => expect(m.clearMarker).toHaveBeenCalled());
    expect(screen.queryByText(/no arrancó bien/)).not.toBeInTheDocument();
  });

  it("si no pudo regresar, pide llamar a soporte", async () => {
    m.check.mockResolvedValue({ available: false });
    m.readMarker.mockResolvedValue({
      at: "2026-11-28T10:00:00Z",
      failed_version: "1.3.0",
      previous_version: null,
      fail_count: 1,
      rolled_back: false,
    });
    show();
    expect(await screen.findByText(/Llama a soporte de Tinta/)).toBeInTheDocument();
  });
});
