import { useInfiniteQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";

// Estado de entrega que resume el BE (notification.DeliveryState):
//   queued     → en cola (sale cuando haya internet / en su horario)
//   sent       → WhatsApp lo aceptó; aún sin acuse de entrega
//   delivered  → llegó al teléfono del socio
//   read       → el socio lo abrió (sólo si tiene confirmaciones de lectura)
//   failed / held / cancelled → no llegó; failure_reason explica por qué
export type DeliveryState = "queued" | "sent" | "delivered" | "read" | "failed" | "held" | "cancelled";

export interface MemberMessage {
  id: string;
  channel: "whatsapp" | "email" | "in_app" | string;
  template_key: string;
  kind: "receipt" | "reminder" | "welcome" | "broadcast" | "other";
  title: string;
  body: string;
  recipient_address: string;
  status: string;
  delivery_state: DeliveryState;
  created_at: string;
  scheduled_for: string;
  sent_at: string | null;
  delivered_at: string | null;
  read_at: string | null;
  failed_at: string | null;
  failure_reason: string | null;
}

interface MemberMessagesPage {
  items: MemberMessage[];
  total: number;
  page: number;
  page_size: number;
}

const PAGE_SIZE = 20;

// Historial de WhatsApp del socio. En desktop sale del SQLite local (funciona
// sin internet); los acuses "Entregado/Leído" llegan por sync cuando vuelve
// la conexión, así que refrescamos al enfocar la pestaña.
export function useMemberMessages(memberId: string | undefined) {
  return useInfiniteQuery({
    queryKey: ["members", memberId, "messages"],
    enabled: !!memberId,
    initialPageParam: 1,
    queryFn: ({ pageParam }) =>
      api.get<MemberMessagesPage>(`/api/v1/members/${memberId}/notifications`, {
        query: { page: pageParam, page_size: PAGE_SIZE },
      }),
    getNextPageParam: (last) =>
      last.page * last.page_size < last.total ? last.page + 1 : undefined,
    staleTime: 15_000,
    refetchOnWindowFocus: true,
  });
}
