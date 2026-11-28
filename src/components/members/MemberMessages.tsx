import { useState } from "react";
import { format, parseISO } from "date-fns";
import { es } from "date-fns/locale";
import {
  AlertCircle,
  Ban,
  Check,
  CheckCheck,
  ChevronDown,
  Clock,
  Loader2,
  PauseCircle,
  Phone,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useMemberMessages, type DeliveryState, type MemberMessage } from "@/hooks/useMemberMessages";
import { memberMessages as t } from "@/strings/memberMessages";

// Historial de WhatsApp del perfil del socio. Sólo consulta: no hay reenvío
// desde aquí (cada mensaje cuesta). Sirve como evidencia ante reclamos del
// tipo "nunca me avisaron que vencía" y para políticas como "si no te llega
// tu comprobante, el mes es gratis".
export function MemberMessages({ memberId, hasPhone }: { memberId: string; hasPhone: boolean }) {
  const q = useMemberMessages(memberId);

  if (q.isLoading) {
    return (
      <div className="flex items-center justify-center py-6 text-sm text-muted-foreground gap-2">
        <Loader2 className="h-4 w-4 animate-spin" />
        <span>{t.loading}</span>
      </div>
    );
  }
  if (q.isError) {
    return (
      <div role="alert" className="py-6 text-center text-sm space-y-2">
        <p className="text-destructive">{t.error}</p>
        <Button variant="outline" size="sm" onClick={() => void q.refetch()}>
          {t.retry}
        </Button>
      </div>
    );
  }

  const items = q.data?.pages.flatMap((p) => p.items) ?? [];
  const total = q.data?.pages[0]?.total ?? 0;

  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">{t.intro}</p>
      {!hasPhone && (
        <p className="rounded-md border border-warning/40 bg-warning-soft px-3 py-2 text-sm">
          {t.noPhone}
        </p>
      )}
      {items.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">{t.empty}</p>
      ) : (
        <>
          <ul className="divide-y divide-border" aria-label={t.listLabel(total)}>
            {items.map((m) => (
              <MessageRow key={m.id} message={m} />
            ))}
          </ul>
          {q.hasNextPage && (
            <div className="flex justify-center">
              <Button
                variant="outline"
                size="sm"
                onClick={() => void q.fetchNextPage()}
                disabled={q.isFetchingNextPage}
              >
                {q.isFetchingNextPage && <Loader2 className="h-4 w-4 animate-spin" />}
                {t.more(total - items.length)}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

const STATE_STYLE: Record<DeliveryState, { icon: typeof Check; className: string }> = {
  read: { icon: CheckCheck, className: "text-primary" },
  delivered: { icon: CheckCheck, className: "text-success" },
  sent: { icon: Check, className: "text-muted-foreground" },
  queued: { icon: Clock, className: "text-muted-foreground" },
  failed: { icon: AlertCircle, className: "text-destructive" },
  held: { icon: PauseCircle, className: "text-warning" },
  cancelled: { icon: Ban, className: "text-muted-foreground" },
};

function fmtWhen(value: string | null | undefined): string {
  if (!value) return "";
  try {
    return format(parseISO(value), "d MMM yyyy, HH:mm", { locale: es });
  } catch {
    return "";
  }
}

// Momento que mejor describe el estado actual (el último acuse recibido).
function stateMoment(m: MemberMessage): string | null {
  switch (m.delivery_state) {
    case "read":
      return m.read_at;
    case "delivered":
      return m.delivered_at;
    case "sent":
      return m.sent_at;
    case "failed":
      return m.failed_at;
    case "queued":
      return m.scheduled_for;
    default:
      return null;
  }
}

function MessageRow({ message: m }: { message: MemberMessage }) {
  const [open, setOpen] = useState(false);
  const style = STATE_STYLE[m.delivery_state] ?? STATE_STYLE.sent;
  const Icon = style.icon;
  const moment = stateMoment(m);
  const detailsId = `msg-${m.id}`;
  const timeline: Array<[string, string | null]> = [
    [t.timeline.created, m.created_at],
    [t.timeline.sent, m.sent_at],
    [t.timeline.delivered, m.delivered_at],
    [t.timeline.read, m.read_at],
    [t.timeline.failed, m.failed_at],
  ];

  return (
    <li className="py-3">
      <button
        type="button"
        className="flex w-full items-start gap-3 text-left rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-expanded={open}
        aria-controls={detailsId}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon className={cn("h-5 w-5 shrink-0 mt-0.5", style.className)} strokeWidth={2.25} aria-hidden />
        <div className="flex-1 min-w-0">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3">
            <p className="font-medium text-sm">{m.title}</p>
            <p className="text-xs text-muted-foreground tabular-nums">{fmtWhen(m.created_at)}</p>
          </div>
          <p className={cn("text-xs font-medium", style.className)}>
            {t.states[m.delivery_state] ?? m.delivery_state}
            {moment && m.delivery_state !== "queued" ? ` · ${fmtWhen(moment)}` : ""}
          </p>
          {m.failure_reason && <p className="text-xs text-muted-foreground">{m.failure_reason}</p>}
          {!open && m.body && <p className="mt-1 text-sm text-muted-foreground line-clamp-2">{m.body}</p>}
        </div>
        <ChevronDown
          className={cn("h-4 w-4 shrink-0 mt-1 text-muted-foreground transition-transform", open && "rotate-180")}
          aria-hidden
        />
      </button>
      {open && (
        <div id={detailsId} className="mt-2 ml-8 space-y-2">
          {m.body && (
            <p className="rounded-md border bg-muted/30 px-3 py-2 text-sm whitespace-pre-wrap">{m.body}</p>
          )}
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Phone className="h-3.5 w-3.5" aria-hidden />
            {t.sentTo(m.recipient_address)}
          </p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
            {timeline
              .filter(([, v]) => !!v)
              .map(([label, v]) => (
                <div key={label} className="contents">
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="tabular-nums">{fmtWhen(v)}</dd>
                </div>
              ))}
          </dl>
          {(m.delivery_state === "sent" || m.delivery_state === "queued") && (
            <p className="text-xs text-muted-foreground">{t.pendingAck}</p>
          )}
        </div>
      )}
    </li>
  );
}
