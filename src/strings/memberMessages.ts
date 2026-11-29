import type { DeliveryState } from "@/hooks/useMemberMessages";

// Historial de WhatsApp en el perfil del socio.
export const memberMessages = {
  tab: "WhatsApp",
  loading: "Cargando mensajes…",
  error: "No pudimos cargar los mensajes.",
  retry: "Reintentar",
  intro:
    "Todo lo que el gym le ha enviado por WhatsApp. «Entregado» confirma que llegó a su teléfono; «Leído» aparece sólo si el socio tiene activadas las confirmaciones de lectura. Los estados se actualizan cuando hay internet.",
  noPhone: "Este socio no tiene teléfono registrado, así que no recibe mensajes por WhatsApp.",
  empty: "Aún no se le ha enviado ningún mensaje.",
  listLabel: (n: number) => `${n} ${n === 1 ? "mensaje" : "mensajes"} enviados`,
  more: (n: number) => `Ver ${n} más`,
  sentTo: (phone: string) => `Enviado a ${phone}`,
  pendingAck:
    "Todavía no hay confirmación de entrega. Si el equipo estuvo sin internet, se actualiza al reconectar.",
  states: {
    queued: "En cola",
    sent: "Enviado",
    delivered: "Entregado",
    read: "Leído",
    failed: "No se entregó",
    held: "No se envió",
    cancelled: "Cancelado",
  } satisfies Record<DeliveryState, string>,
  timeline: {
    created: "Creado",
    sent: "Enviado",
    delivered: "Entregado",
    read: "Leído",
    failed: "Falló",
  },
};
