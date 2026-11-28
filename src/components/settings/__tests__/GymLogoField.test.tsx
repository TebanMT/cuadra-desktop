import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { renderWithProviders } from "@/test/utils";
import { resetReceiptLogoMemo } from "@/hooks/useReceiptPrint";
import { GymLogoField } from "../GymLogoField";

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn(), blob: vi.fn(), postFormData: vi.fn() },
  };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const noLogo = () => vi.mocked(api.blob).mockResolvedValue({ blob: new Blob([], { type: "" }) });

function picker(): HTMLInputElement {
  return document.querySelector('input[type="file"]') as HTMLInputElement;
}

describe("GymLogoField", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetReceiptLogoMemo();
  });

  it("el dueño sube una imagen con un botón; sin pegar URLs", async () => {
    noLogo();
    vi.mocked(api.postFormData).mockResolvedValue({ logo_url: "https://media.example.test/logo.png" });
    renderWithProviders(<GymLogoField canEdit />);
    expect(await screen.findByText("Sin logo")).toBeInTheDocument();
    expect(screen.queryByRole("textbox")).toBeNull();

    const file = new File([new Uint8Array([137, 80, 78, 71])], "logo.png", { type: "image/png" });
    await userEvent.upload(picker(), file);

    await waitFor(() => expect(api.postFormData).toHaveBeenCalledTimes(1));
    const [path, fd] = vi.mocked(api.postFormData).mock.calls[0];
    expect(path).toBe("/api/v1/gyms/me/logo");
    expect((fd as FormData).get("file")).toBe(file);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Logo guardado. Ya sale en los tickets."));
  });

  it("rechaza antes de subir una imagen de más de 5 MB", async () => {
    noLogo();
    renderWithProviders(<GymLogoField canEdit />);
    await screen.findByText("Sin logo");
    const big = new File([new Uint8Array(5 * 1024 * 1024 + 1)], "logo.png", { type: "image/png" });
    await userEvent.upload(picker(), big);
    expect(api.postFormData).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("La imagen pesa más de 5 MB. Usa una más ligera.");
  });

  it("muestra el error del servidor (p.ej. sin internet)", async () => {
    noLogo();
    const { ApiError } = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
    vi.mocked(api.postFormData).mockRejectedValue(
      new ApiError(503, "http_503", "Necesitas internet para cambiar el logo. Revisa tu conexión e intenta de nuevo.", null),
    );
    renderWithProviders(<GymLogoField canEdit />);
    await screen.findByText("Sin logo");
    await userEvent.upload(picker(), new File([new Uint8Array([1])], "logo.png", { type: "image/png" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Necesitas internet para cambiar el logo. Revisa tu conexión e intenta de nuevo."),
    );
  });

  it("el operador sólo ve la vista previa", async () => {
    noLogo();
    renderWithProviders(<GymLogoField canEdit={false} />);
    expect(await screen.findByText("Sólo el dueño puede cambiar el logo.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /logo/i })).toBeNull();
  });
});
