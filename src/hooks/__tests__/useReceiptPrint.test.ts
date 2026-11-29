import { describe, it, expect, vi, beforeEach } from "vitest";

const { printTicketHtml, printPdf } = vi.hoisted(() => ({
  printTicketHtml: vi.fn(async () => {}),
  printPdf: vi.fn(async () => "opened" as const),
}));
vi.mock("@/lib/receiptTicket", async () => {
  const actual = await vi.importActual<typeof import("@/lib/receiptTicket")>("@/lib/receiptTicket");
  return { ...actual, printTicketHtml };
});

vi.mock("@/lib/tauri-bridge", () => ({ printPdf }));

vi.mock("@/lib/api", () => ({
  api: {
    get: vi.fn(),
    blob: vi.fn(),
  },
}));

import { api } from "@/lib/api";
import { readPrintPrefs, resetPrintPrefsCache, writePrintPrefs } from "@/lib/printPrefs";
import {
  autoPrintMembershipReceipt,
  printReceipt,
  resetAutoPrinted,
  resetReceiptLogoMemo,
} from "../useReceiptPrint";

const view = {
  payment_id: "pay-1",
  kind: "membership_enrollment",
  title: "Comprobante de inscripción",
  gym: { name: "Gym", has_logo: false },
  folio: "MEM-1",
  date: "27 nov 2026",
  lines: [],
  totals: [],
  footer: [],
};

describe("impresión de comprobantes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    resetPrintPrefsCache();
    resetAutoPrinted();
    resetReceiptLogoMemo();
    vi.mocked(api.get).mockResolvedValue(view);
  });

  it("imprime el ticket HTML en el formato de esta PC", async () => {
    writePrintPrefs({ format: "58mm" });
    await expect(printReceipt("pay-1")).resolves.toBe("dialog");
    expect(api.get).toHaveBeenCalledWith("/api/v1/payments/pay-1/receipt");
    expect(printTicketHtml).toHaveBeenCalledWith(expect.stringContaining("Comprobante de inscripción"), "58mm");
    // Sin logo configurado ni se pide.
    expect(api.blob).not.toHaveBeenCalled();
  });

  it("si el ticket HTML falla, cae al PDF para no quedarse sin comprobante", async () => {
    vi.mocked(api.get).mockRejectedValue(new Error("404"));
    vi.mocked(api.blob).mockResolvedValue({ blob: new Blob(["pdf"], { type: "application/pdf" }) });
    await expect(printReceipt("pay-1")).resolves.toBe("pdf_opened");
    expect(api.blob).toHaveBeenCalledWith("/api/v1/payments/pay-1/receipt.pdf");
    expect(printPdf).toHaveBeenCalled();
  });

  it("auto-impresión: viene apagada; no imprime hasta que esta PC la enciende", () => {
    expect(readPrintPrefs().autoPrintMembership).toBe(false);
    expect(autoPrintMembershipReceipt("pay-1")).toBe(false);
    expect(api.get).not.toHaveBeenCalled();
    writePrintPrefs({ autoPrintMembership: true });
    expect(autoPrintMembershipReceipt("pay-2")).toBe(true);
  });

  it("auto-impresión: una sola vez por cobro", async () => {
    writePrintPrefs({ autoPrintMembership: true });
    expect(autoPrintMembershipReceipt("pay-1")).toBe(true);
    expect(autoPrintMembershipReceipt("pay-1")).toBe(false);
    expect(autoPrintMembershipReceipt(undefined)).toBe(false);
    await vi.waitFor(() => expect(printTicketHtml).toHaveBeenCalledTimes(1));
  });
});
