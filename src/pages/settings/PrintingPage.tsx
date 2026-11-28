import { useId, useState } from "react";
import { Loader2, Printer } from "lucide-react";
import { toast } from "sonner";
import { PageContainer } from "@/components/shared/PagePrimitives";
import { SettingsBackLink } from "@/components/settings/SettingsBackLink";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { PAPER_FORMATS, usePrintPrefs, writePrintPrefs, type PaperFormat } from "@/lib/printPrefs";
import { printReceiptView } from "@/hooks/useReceiptPrint";
import type { ReceiptView } from "@/lib/receiptTicket";
import { useAuthStore } from "@/stores/useAuthStore";
import { GymLogoField } from "@/components/settings/GymLogoField";
import { canAccessFeature } from "@/lib/features";
import { useCanWrite } from "@/lib/writeAccess";
import { gymLogo } from "@/strings/gymLogo";
import { printing as pt } from "@/strings/printing";

const t = pt.settings;

// Ticket de ejemplo para la prueba: mismo formato que uno real, con datos
// claramente ficticios y un pie que dice que no es comprobante.
function sampleView(gymName: string): ReceiptView {
  const now = new Date();
  const date = new Intl.DateTimeFormat("es-MX", { day: "numeric", month: "short", year: "numeric" }).format(now);
  const time = new Intl.DateTimeFormat("es-MX", { hour: "2-digit", minute: "2-digit", hour12: false }).format(now);
  return {
    payment_id: "prueba",
    kind: "other",
    title: t.testTicketTitle,
    gym: { name: gymName || "Tu gimnasio", has_logo: true },
    folio: "PRUEBA",
    date,
    time,
    member: { full_name: "Socio de ejemplo", member_number: "123" },
    membership: { plan_name: "Mensualidad", start_date: date, expiry_date: date },
    lines: [{ label: "Mensualidad", value: "$0.00" }],
    totals: [{ label: "Total", value: "$0.00", emphasis: true }],
    method: "Efectivo",
    footer: [t.testFooter],
  };
}

// Ajustes → Impresión de tickets. Preferencias de ESTA computadora (no del
// gym): tamaño de papel y auto-impresión al cobrar inscripción/renovación.
// Abierta a dueño y operador: quien está en el mostrador es quien sabe qué
// impresora tiene enfrente.
export default function PrintingPage() {
  const prefs = usePrintPrefs();
  const gymName = useAuthStore((s) => s.gym?.name ?? "");
  const gym = useAuthStore((s) => s.gym);
  const isOwner = useAuthStore((s) => s.user?.role === "owner");
  const canWrite = useCanWrite();
  const showLogo = canAccessFeature(gym, "branding");
  const logoTitleId = useId();
  const [testing, setTesting] = useState(false);
  const legendId = useId();
  const autoId = useId();
  const autoHintId = useId();

  function setFormat(value: string) {
    if (!PAPER_FORMATS.includes(value as PaperFormat)) return;
    writePrintPrefs({ format: value as PaperFormat });
    toast.success(t.saved);
  }

  function setAuto(value: boolean) {
    writePrintPrefs({ autoPrintMembership: value });
    toast.success(t.saved);
  }

  async function testPrint() {
    setTesting(true);
    try {
      await printReceiptView(sampleView(gymName), prefs.format);
    } catch {
      toast.error(pt.error);
    } finally {
      setTesting(false);
    }
  }

  return (
    <PageContainer contentWidth="form" className="space-y-6">
      <header className="space-y-1">
        <SettingsBackLink />
        <h1 className="text-3xl font-bold text-foreground" style={{ letterSpacing: "-0.02em" }}>
          {t.title}
        </h1>
        <p className="text-sm text-muted-foreground">{t.subtitle}</p>
      </header>

      <section aria-labelledby={legendId} className="rounded-xl border border-border bg-card p-5 space-y-3">
        <h2 id={legendId} className="font-semibold">
          {t.paperLegend}
        </h2>
        <RadioGroup value={prefs.format} onValueChange={setFormat} aria-labelledby={legendId} className="gap-1">
          {PAPER_FORMATS.map((f) => {
            const id = `${legendId}-${f}`;
            return (
              <Label
                key={f}
                htmlFor={id}
                className="flex min-h-12 cursor-pointer items-start gap-3 rounded-md px-2 py-2 font-normal hover:bg-muted"
              >
                <RadioGroupItem id={id} value={f} className="mt-0.5" />
                <span>
                  <span className="block font-medium">{t.paper[f].label}</span>
                  <span className="block text-sm text-muted-foreground">{t.paper[f].hint}</span>
                </span>
              </Label>
            );
          })}
        </RadioGroup>
      </section>

      {showLogo && (
        <section aria-labelledby={logoTitleId} className="rounded-xl border border-border bg-card p-5 space-y-3">
          <h2 id={logoTitleId} className="font-semibold">
            {gymLogo.title}
          </h2>
          <GymLogoField canEdit={isOwner && canWrite} />
        </section>
      )}

      <section className="rounded-xl border border-border bg-card p-5">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <Label htmlFor={autoId} className="font-semibold">
              {t.autoLabel}
            </Label>
            <p id={autoHintId} className="text-sm text-muted-foreground">
              {t.autoHint}
            </p>
          </div>
          <Switch
            id={autoId}
            aria-describedby={autoHintId}
            checked={prefs.autoPrintMembership}
            onCheckedChange={setAuto}
          />
        </div>
      </section>

      <section className="rounded-xl border border-border bg-card p-5 space-y-3">
        <div className="space-y-1">
          <h2 className="font-semibold">{t.testTitle}</h2>
          <p className="text-sm text-muted-foreground">{t.testBody}</p>
        </div>
        <Button variant="outline" onClick={() => void testPrint()} disabled={testing}>
          {testing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Printer className="h-4 w-4" />}
          {t.testButton}
        </Button>
      </section>
    </PageContainer>
  );
}
