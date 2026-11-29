import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import userEvent from "@testing-library/user-event";
import { useAuthStore } from "@/stores/useAuthStore";
import { api } from "@/lib/api";
import { renderWithProviders } from "@/test/utils";
import { ReceiptViewer } from "../ReceiptViewer";

const { printTicketHtml } = vi.hoisted(() => ({ printTicketHtml: vi.fn(async () => {}) }));
vi.mock("@/lib/receiptTicket", async () => {
  const actual = await vi.importActual<typeof import("@/lib/receiptTicket")>("@/lib/receiptTicket");
  return { ...actual, printTicketHtml };
});

const receiptView = {
  payment_id: "pay-1",
  kind: "membership_renewal",
  title: "Comprobante de renovación",
  gym: { name: "Gym Fuerza", has_logo: false },
  folio: "MEM-000087",
  date: "27 nov 2026",
  membership: { plan_name: "Mensualidad", start_date: "27 nov 2026", expiry_date: "27 dic 2026" },
  lines: [{ label: "Mensualidad", value: "$500.00" }],
  totals: [{ label: "Total", value: "$500.00", emphasis: true }],
  footer: ["Este no es un comprobante fiscal."],
};

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    api: {
      get: vi.fn(),
      post: vi.fn(),
      patch: vi.fn(),
      put: vi.fn(),
      delete: vi.fn(),
      blob: vi.fn(async () => ({
        blob: new Blob(["fake-pdf"], { type: "application/pdf" }),
        filename: "comprobante.pdf",
      })),
    },
  };
});

describe("ReceiptViewer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.setState({ readOnly: false });
    if (!URL.createObjectURL) {
      // jsdom shim
      URL.createObjectURL = vi.fn(() => "blob:fake");
      URL.revokeObjectURL = vi.fn();
    }
  });

  it("muestra la vista previa del ticket que se imprime y lo manda al diálogo de impresión", async () => {
    vi.mocked(api.get).mockResolvedValue(receiptView);
    renderWithProviders(
      <ReceiptViewer paymentId="pay-1" folio="MEM-000087" open onOpenChange={() => {}} />
    );
    const preview = await screen.findByTitle("Vista previa del ticket MEM-000087");
    expect(preview.getAttribute("srcdoc")).toContain("Comprobante de renovación");
    expect(preview.getAttribute("srcdoc")).toContain("27 dic 2026");

    await userEvent.click(screen.getByRole("button", { name: /imprimir/i }));
    await waitFor(() => expect(printTicketHtml).toHaveBeenCalledWith(expect.stringContaining("MEM-000087"), "80mm"));
    expect(api.get).toHaveBeenCalledWith("/api/v1/payments/pay-1/receipt");
  });

  it("si no hay vista del comprobante, cae al PDF", async () => {
    vi.mocked(api.get).mockRejectedValue(new Error("404"));
    renderWithProviders(
      <ReceiptViewer paymentId="pay-1" folio="MEM-000087" open onOpenChange={() => {}} />
    );

    await waitFor(() => {
      const iframe = document.querySelector("iframe");
      expect(iframe).not.toBeNull();
      expect(iframe?.getAttribute("src")).toMatch(/^blob:/);
    });

    expect(screen.getByRole("button", { name: /descargar/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /imprimir/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /enviar por whatsapp/i })).toBeInTheDocument();
  });

  it("permite consultar el comprobante sin permitir envíos en solo lectura", async () => {
    useAuthStore.setState({ readOnly: true });
    renderWithProviders(<ReceiptViewer paymentId="pay-1" open onOpenChange={() => {}} />);
    await waitFor(() => expect(screen.getByRole("button", { name: /descargar/i })).toBeEnabled());
    expect(screen.getByRole("button", { name: /imprimir/i })).toBeEnabled();
    const send = screen.getByRole("button", { name: /enviar por whatsapp/i });
    expect(send).toBeDisabled();
    await userEvent.click(send);
    expect(api.post).not.toHaveBeenCalled();
    expect(screen.getByText(/la recepción está en solo lectura/)).toBeVisible();
  });

  it("Escape cierra el comprobante y devuelve el foco al botón que lo abrió", async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return <>
        <button onClick={event => { event.currentTarget.focus(); setOpen(true); }}>Ver comprobante</button>
        <ReceiptViewer paymentId="pay-1" folio="MEM-000087" open={open} onOpenChange={setOpen} />
      </>;
    }
    renderWithProviders(<Harness />);
    const opener = screen.getByRole("button", { name: "Ver comprobante" });
    await userEvent.click(opener);
    expect(screen.getByRole("dialog", { name: /MEM-000087/ })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(opener).toHaveFocus());
  });
});
