import { useMemo, useRef } from "react";
import { useCanWrite, READ_ONLY_MESSAGE } from "@/lib/writeAccess";
import { Loader2, Download, Printer, MessageCircle } from "lucide-react";
import { toast } from "sonner";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { useReceiptPdf, useSendReceipt } from "@/hooks/useBilling";
import { saveBlob } from "@/lib/tauri-bridge";
import { usePrintReceipt, useReceiptLogo, useReceiptView } from "@/hooks/useReceiptPrint";
import { usePrintPrefs } from "@/lib/printPrefs";
import { buildReceiptTicketHtml } from "@/lib/receiptTicket";
import { printing as pt } from "@/strings/printing";
import { notifySendReceiptOutcome } from "@/lib/receiptToasts";
import { billing as t } from "@/strings/billing";

interface Props {
  paymentId: string | null;
  folio?: string;
  open: boolean;
  onOpenChange(open: boolean): void;
}

// Nota: no hay botón "Copiar enlace" — no existe (todavía) un link público
// de comprobante; el que se copiaba antes era la URL local del app
// (tauri://…), inútil fuera de esta máquina. El canal para compartir es
// WhatsApp. Si algún día hay links públicos firmados, vuelve el botón.
export function ReceiptViewer({ paymentId, folio, open, onOpenChange }: Props) {
  const canWrite = useCanWrite();
  const opener = useRef<HTMLElement | null>(null);
  // La vista previa es el MISMO ticket que sale en papel (formato elegido
  // en Ajustes → Impresión). El PDF queda para "Descargar" y como respaldo
  // si el sidecar todavía no expone la vista del comprobante.
  const view = useReceiptView(open ? paymentId : null);
  const logo = useReceiptLogo(open && !!view.data?.gym.has_logo);
  const receipt = useReceiptPdf(open ? paymentId : null);
  const send = useSendReceipt(paymentId || "");
  const prefs = usePrintPrefs();
  const printer = usePrintReceipt();
  const ticketHtml = useMemo(
    () => (view.data ? buildReceiptTicketHtml(view.data, { format: prefs.format, logoDataUrl: logo.data }) : null),
    [view.data, logo.data, prefs.format],
  );

  async function download() {
    if (!receipt.data) return;
    try {
      const path = await saveBlob(receipt.data, `comprobante_${folio || paymentId || "pago"}.pdf`);
      if (path) toast.success(t.receipt.downloadOk(path));
      // path null = canceló el diálogo — silencio.
    } catch {
      toast.error(t.receipt.downloadError);
    }
  }

  function print() {
    if (!paymentId || printer.isPrinting) return;
    void printer.print(paymentId);
  }

  async function sendWhatsapp() {
    if (!canWrite || send.isPending) return;
    try {
      const res = await send.mutateAsync({ channel: "whatsapp" });
      notifySendReceiptOutcome(res);
    } catch {
      toast.error(t.payment.afterAction.whatsappError);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent aria-describedby={undefined} className="max-w-3xl h-[85vh] flex flex-col" onOpenAutoFocus={() => {
        opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      }} onCloseAutoFocus={event => {
        if (opener.current?.isConnected) { event.preventDefault(); opener.current.focus(); }
      }}>
        <DialogHeader>
          <DialogTitle>{folio ? t.receipt.title(folio) : "Comprobante de pago"}</DialogTitle>
        </DialogHeader>

        <div className="flex-1 overflow-hidden bg-muted/40 rounded-md border">
          {ticketHtml ? (
            <iframe
              title={pt.previewTitle(folio || view.data?.folio || "")}
              srcDoc={ticketHtml}
              sandbox=""
              className="w-full h-full bg-white"
            />
          ) : view.isLoading || receipt.isLoading ? (
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
              <Loader2 className="h-5 w-5 animate-spin mr-2" />
              {t.receipt.loading}
            </div>
          ) : receipt.objectUrl ? (
            <iframe
              title={folio ? `Comprobante ${folio}` : "Comprobante de pago"}
              src={receipt.objectUrl}
              className="w-full h-full bg-white"
            />
          ) : (
            <div className="p-6">
              <Alert variant="destructive">
                <AlertDescription>{t.receipt.error}</AlertDescription>
              </Alert>
            </div>
          )}
        </div>

        {!canWrite && <p className="text-sm text-muted-foreground">{READ_ONLY_MESSAGE}</p>}
        <div className="flex flex-wrap gap-2 justify-end pt-2">
          <Button variant="outline" onClick={download} disabled={!receipt.data}>
            <Download className="h-4 w-4" />
            {t.receipt.download}
          </Button>
          <Button variant="outline" onClick={print} disabled={!paymentId || printer.isPrinting || (!view.data && !receipt.data)}>
            {printer.isPrinting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Printer className="h-4 w-4" />}
            {t.receipt.print}
          </Button>
          <Button onClick={sendWhatsapp} disabled={!canWrite || send.isPending || !paymentId}>
            {send.isPending ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <MessageCircle className="h-4 w-4" />
            )}
            {t.receipt.sendWhatsapp}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
