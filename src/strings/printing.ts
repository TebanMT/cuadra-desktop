import type { PaperFormat } from "@/lib/printPrefs";

// Ticket impreso y Ajustes → Impresión (preferencias de ESTA computadora).
export const printing = {
  printTicket: "Imprimir ticket",
  preparing: "Preparando ticket…",
  error: "No pudimos abrir la impresión del ticket. Intenta de nuevo.",
  pdfPrinted: "Enviado a la impresora.",
  pdfOpened: "Abrí el comprobante en tu visor de PDF — imprímelo desde ahí.",
  previewTitle: (folio: string) => `Vista previa del ticket ${folio}`,
  settings: {
    sectionTitle: "Impresión de tickets",
    sectionBody: "Tamaño de papel y si el ticket se imprime solo al cobrar.",
    title: "Impresión de tickets",
    subtitle:
      "Estos ajustes son de esta computadora. Si tienes otra recepción con otra impresora, configúrala allá.",
    paperLegend: "Tamaño de papel",
    paper: {
      "80mm": { label: "Rollo de 80 mm", hint: "La impresora de tickets más común en mostrador." },
      "58mm": { label: "Rollo de 58 mm", hint: "Impresoras de tickets compactas o portátiles." },
      letter: { label: "Hoja carta", hint: "Impresora normal de oficina (láser o de tinta)." },
    } satisfies Record<PaperFormat, { label: string; hint: string }>,
    autoLabel: "Imprimir el ticket al cobrar inscripción o renovación",
    autoHint:
      "Viene apagado. Si esta computadora tiene impresora, enciéndelo: en cuanto se registra el cobro se abre el diálogo de impresión con el ticket listo. Ahí eliges la impresora; Windows la recuerda para la próxima vez.",
    testTitle: "Prueba de impresión",
    testBody: "Imprime un ticket de ejemplo para revisar que el papel y la impresora queden bien.",
    testButton: "Imprimir ticket de prueba",
    testTicketTitle: "Ticket de prueba",
    testFooter: "Ticket de prueba. No es un comprobante de pago.",
    saved: "Guardado en esta computadora.",
  },
};
