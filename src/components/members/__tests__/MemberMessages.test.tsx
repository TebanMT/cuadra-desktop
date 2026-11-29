import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "@/lib/api";
import { renderWithProviders } from "@/test/utils";
import { MemberMessages } from "../MemberMessages";
import type { MemberMessage } from "@/hooks/useMemberMessages";

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return { ...actual, api: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), put: vi.fn(), delete: vi.fn(), blob: vi.fn() } };
});

function msg(p: Partial<MemberMessage>): MemberMessage {
  return {
    id: "n-1",
    channel: "whatsapp",
    template_key: "expiry_reminder_today",
    kind: "reminder",
    title: "Aviso de vencimiento (vence hoy)",
    body: "Hola Ana, tu membresía vence hoy.",
    recipient_address: "+525512345678",
    status: "sent",
    delivery_state: "delivered",
    created_at: "2026-11-27T14:00:00Z",
    scheduled_for: "2026-11-27T14:00:00Z",
    sent_at: "2026-11-27T14:00:05Z",
    delivered_at: "2026-11-27T14:00:09Z",
    read_at: null,
    failed_at: null,
    failure_reason: null,
    ...p,
  };
}

describe("MemberMessages", () => {
  beforeEach(() => vi.clearAllMocks());

  it("lista los mensajes con su estado de entrega y abre el detalle", async () => {
    vi.mocked(api.get).mockResolvedValue({
      items: [
        msg({}),
        msg({
          id: "n-2",
          title: "Comprobante de pago de membresía",
          delivery_state: "failed",
          status: "failed",
          delivered_at: null,
          failed_at: "2026-11-26T10:00:00Z",
          failure_reason: "El número no tiene WhatsApp o no es válido.",
        }),
      ],
      total: 2,
      page: 1,
      page_size: 20,
    });
    renderWithProviders(<MemberMessages memberId="m-1" hasPhone />);

    expect(await screen.findByText("Aviso de vencimiento (vence hoy)")).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith("/api/v1/members/m-1/notifications", { query: { page: 1, page_size: 20 } });
    expect(screen.getByText(/^Entregado ·/)).toBeInTheDocument();
    expect(screen.getByText(/^No se entregó/)).toBeInTheDocument();
    expect(screen.getByText("El número no tiene WhatsApp o no es válido.")).toBeInTheDocument();
    // Sin botón de reenvío: es sólo consulta.
    expect(screen.queryByRole("button", { name: /reenviar/i })).toBeNull();

    const row = screen.getByRole("button", { name: /Aviso de vencimiento/ });
    expect(row).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(row);
    expect(row).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Enviado a +525512345678")).toBeInTheDocument();
  });

  it("explica cuando aún no hay mensajes y el socio no tiene teléfono", async () => {
    vi.mocked(api.get).mockResolvedValue({ items: [], total: 0, page: 1, page_size: 20 });
    renderWithProviders(<MemberMessages memberId="m-1" hasPhone={false} />);
    expect(await screen.findByText("Aún no se le ha enviado ningún mensaje.")).toBeInTheDocument();
    expect(screen.getByText(/no tiene teléfono registrado/)).toBeInTheDocument();
  });

  it("pagina con «Ver más»", async () => {
    vi.mocked(api.get)
      .mockResolvedValueOnce({ items: [msg({})], total: 2, page: 1, page_size: 1 })
      .mockResolvedValueOnce({ items: [msg({ id: "n-2", title: "Mensaje masivo del gym" })], total: 2, page: 2, page_size: 1 });
    renderWithProviders(<MemberMessages memberId="m-1" hasPhone />);
    await userEvent.click(await screen.findByRole("button", { name: "Ver 1 más" }));
    await waitFor(() => expect(screen.getByText("Mensaje masivo del gym")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /Ver \d+ más/ })).toBeNull();
  });
});
