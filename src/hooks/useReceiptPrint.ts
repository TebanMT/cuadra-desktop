import { useCallback, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { printPdf } from "@/lib/tauri-bridge";
import { readPrintPrefs, type PaperFormat } from "@/lib/printPrefs";
import { buildReceiptTicketHtml, printTicketHtml, type ReceiptView } from "@/lib/receiptTicket";
import { printing as t } from "@/strings/printing";

export function fetchReceiptView(paymentId: string): Promise<ReceiptView> {
  return api.get<ReceiptView>(`/api/v1/payments/${paymentId}/receipt`);
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

// El logo lo sirve el sidecar desde su copia en disco, así que también sale
// sin internet. 204 = el gym no tiene logo (o nunca se pudo descargar).
let logoMemo: { at: number; value: string | null } | null = null;
const LOGO_TTL_MS = 5 * 60_000;

export async function fetchReceiptLogo(): Promise<string | null> {
  if (logoMemo && Date.now() - logoMemo.at < LOGO_TTL_MS) return logoMemo.value;
  let value: string | null = null;
  try {
    const res = await api.blob("/api/v1/receipts/logo");
    if (res.blob.size > 0 && res.blob.type.startsWith("image/")) value = await blobToDataUrl(res.blob);
  } catch {
    value = null; // sin logo nunca bloquea el ticket
  }
  logoMemo = { at: Date.now(), value };
  return value;
}

/** Sólo para pruebas. */
export function resetReceiptLogoMemo() {
  logoMemo = null;
}

export function useReceiptView(paymentId: string | null | undefined) {
  return useQuery({
    queryKey: ["payments", paymentId, "receipt-view"],
    queryFn: () => fetchReceiptView(paymentId!),
    enabled: !!paymentId,
    staleTime: 30_000,
  });
}

export function useReceiptLogo(enabled: boolean) {
  return useQuery({
    queryKey: ["receipts", "logo"],
    queryFn: fetchReceiptLogo,
    enabled,
    staleTime: LOGO_TTL_MS,
  });
}

export async function printReceiptView(view: ReceiptView, format: PaperFormat = readPrintPrefs().format) {
  const logo = view.gym.has_logo ? await fetchReceiptLogo() : null;
  await printTicketHtml(buildReceiptTicketHtml(view, { format, logoDataUrl: logo }), format);
}

// printReceipt — ticket HTML con el diálogo de Windows. Si el ticket HTML no
// se puede armar (sidecar viejo sin /receipt, WebView sin print), cae al PDF
// por el camino anterior para que recepción nunca se quede sin comprobante.
export async function printReceipt(paymentId: string): Promise<"dialog" | "pdf_printed" | "pdf_opened"> {
  try {
    await printReceiptView(await fetchReceiptView(paymentId));
    return "dialog";
  } catch {
    const pdf = await api.blob(`/api/v1/payments/${paymentId}/receipt.pdf`);
    const mode = await printPdf(new Uint8Array(await pdf.blob.arrayBuffer()));
    return mode === "printed" ? "pdf_printed" : "pdf_opened";
  }
}

function notify(outcome: Awaited<ReturnType<typeof printReceipt>>) {
  if (outcome === "pdf_printed") toast.success(t.pdfPrinted);
  else if (outcome === "pdf_opened") toast.info(t.pdfOpened);
}

// Auto-impresión al cobrar inscripción/renovación (preferencia por PC). Un
// mismo cobro se imprime sola UNA vez por sesión del programa aunque la
// pantalla se vuelva a montar (StrictMode, volver atrás, location.state).
const autoPrinted = new Set<string>();

export function autoPrintMembershipReceipt(paymentId: string | null | undefined): boolean {
  if (!paymentId || autoPrinted.has(paymentId)) return false;
  if (!readPrintPrefs().autoPrintMembership) return false;
  autoPrinted.add(paymentId);
  void printReceipt(paymentId)
    .then(notify)
    .catch(() => toast.error(t.error));
  return true;
}

/**
 * Lo mínimo que necesita el aviso «Cobro registrado» del perfil del socio
 * (Imprimir ticket / Ver comprobante). Lo arma la renovación con la
 * respuesta completa del cobro, o la inscripción al salir del paso de huella.
 */
export interface MembershipReceiptNotice {
  payment_id: string;
  folio: string;
  paid?: number;
  new_expiry?: string;
}

/** Sólo para pruebas. */
export function resetAutoPrinted() {
  autoPrinted.clear();
}

export function usePrintReceipt() {
  const [pending, setPending] = useState(false);
  const print = useCallback(async (paymentId: string) => {
    setPending(true);
    try {
      notify(await printReceipt(paymentId));
    } catch {
      toast.error(t.error);
    } finally {
      setPending(false);
    }
  }, []);
  return { print, isPrinting: pending };
}
