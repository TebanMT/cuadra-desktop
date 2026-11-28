import type { PaperFormat } from "@/lib/printPrefs";

// Ticket impreso de recepción. Se arma en HTML a partir de la MISMA vista que
// usa el PDF del backend (GET /payments/:id/receipt → billingApp.ReceiptView),
// así que el papel y el PDF de WhatsApp dicen exactamente lo mismo. Se imprime
// con el diálogo de Windows (window.print() del WebView): el operador elige la
// impresora una vez y Windows la recuerda.

export type ReceiptKind =
  | "membership_enrollment"
  | "membership_renewal"
  | "plan_change"
  | "product"
  | "credit_sale"
  | "balance_settlement"
  | "refund"
  | "other";

export interface ReceiptRow {
  label: string;
  value: string;
  emphasis?: boolean;
}

export interface ReceiptView {
  payment_id: string;
  kind: ReceiptKind | string;
  title: string;
  gym: {
    name: string;
    razon_social?: string;
    rfc?: string;
    address?: string;
    whatsapp?: string;
    has_logo: boolean;
  };
  folio: string;
  date: string;
  time?: string;
  registered_at?: string;
  member?: { full_name: string; member_number?: string; folio?: string };
  membership?: { plan_name: string; start_date: string; expiry_date?: string };
  lines: ReceiptRow[];
  totals: ReceiptRow[];
  discount_note?: string;
  method?: string;
  operator_name?: string;
  footer: string[];
}

interface PageSpec {
  /** Ancho físico de la hoja/rollo. */
  widthMm: number;
  /** Margen lateral dentro de la hoja (zona que la térmica no imprime). */
  padMm: number;
  thermal: boolean;
}

const PAGE: Record<PaperFormat, PageSpec> = {
  "80mm": { widthMm: 80, padMm: 4, thermal: true },
  "58mm": { widthMm: 58, padMm: 3, thermal: true },
  letter: { widthMm: 215.9, padMm: 18, thermal: false },
};

export function pageWidthMm(format: PaperFormat): number {
  return PAGE[format].widthMm;
}

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export function escapeHtml(s: string | number | null | undefined): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ESC[c]);
}

function rows(items: Array<{ label: string; value: string; strong?: boolean; className?: string }>): string {
  const html = items
    .filter((r) => r.value !== "" && r.value !== undefined)
    .map(
      (r) =>
        `<div class="row${r.className ? ` ${r.className}` : ""}"><dt>${escapeHtml(r.label)}</dt><dd${
          r.strong ? ' class="b"' : ""
        }>${escapeHtml(r.value)}</dd></div>`,
    )
    .join("");
  return html ? `<dl class="rows">${html}</dl>` : "";
}

const CSS = `
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:#fff;color:#000}
body{font-family:Arial,"Helvetica Neue",Helvetica,sans-serif;font-size:var(--fs);line-height:1.3;
  -webkit-print-color-adjust:exact;print-color-adjust:exact}
.ticket{width:100%;max-width:var(--page-w);margin:0 auto;padding:3mm var(--pad) 8mm;background:#fff}
p{margin:0}
.gym{text-align:center}
.logo{display:block;margin:0 auto 2mm;max-width:var(--logo-w);max-height:var(--logo-h);filter:grayscale(1) contrast(1.15)}
.gym-name{font-size:var(--fs-gym);font-weight:700;line-height:1.15;margin-bottom:.8mm}
.gym-info p{font-size:var(--fs-small)}
hr{border:0;border-top:1px dashed #000;margin:2.2mm 0}
h1{font-size:var(--fs-title);font-weight:700;text-align:center;text-transform:uppercase;letter-spacing:.04em;margin:0 0 1.5mm}
.rows{margin:0}
.row{display:flex;justify-content:space-between;align-items:baseline;gap:2mm;margin:.4mm 0}
.row dt{flex:0 1 auto;margin:0}
.row dd{flex:1 1 auto;margin:0;text-align:right;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.b{font-weight:700}
.vigencia{border:1.5px solid #000;border-radius:1.5mm;padding:1.2mm 2mm;margin:2mm 0 0}
.vigencia .vence{font-size:var(--fs-total);font-weight:700}
.vigencia .vence dd{font-weight:700}
table{width:100%;border-collapse:collapse}
th{font-weight:700;text-align:left;border-bottom:1px solid #000;padding:0 0 .6mm}
th:last-child,td:last-child{text-align:right;white-space:nowrap;padding-left:2mm}
td{padding:.5mm 0;vertical-align:top;font-variant-numeric:tabular-nums}
.totals{margin-top:1.5mm}
.totals .total{font-size:var(--fs-total);font-weight:700;border-top:1px solid #000;padding-top:.8mm;margin-top:.8mm}
.totals .total dd{font-weight:700}
.meta{margin-top:1.5mm}
footer{text-align:center;font-size:var(--fs-small)}
footer p+p{margin-top:.6mm}
body.thermal{--fs:9pt;--fs-small:7.5pt;--fs-title:10.5pt;--fs-gym:12pt;--fs-total:11.5pt;--logo-w:38mm;--logo-h:20mm}
body.narrow{--fs:8pt;--fs-small:7pt;--fs-title:9pt;--fs-gym:10.5pt;--fs-total:10pt;--logo-w:30mm;--logo-h:16mm}
body.letter{--fs:10.5pt;--fs-small:9pt;--fs-title:13pt;--fs-gym:17pt;--fs-total:13pt;--logo-w:45mm;--logo-h:24mm}
body.letter .ticket{max-width:150mm;margin:0 auto;padding-top:16mm}
body.letter .gym{display:flex;align-items:center;gap:6mm;text-align:left}
body.letter .logo{margin:0}
body.letter hr{border-top-style:solid;margin:4mm 0}
body.letter h1{text-align:left;margin-bottom:3mm}
body.letter .vigencia{padding:2.5mm 4mm}
body.letter th,body.letter td{padding-top:1.2mm;padding-bottom:1.2mm}
body.letter tbody tr+tr td{border-top:1px solid #ddd}
body.letter footer{text-align:left}
@media screen{html,body{background:#e9e7e3}.ticket{margin:16px auto;box-shadow:0 1px 4px rgba(0,0,0,.18)}}
`;

export interface TicketOptions {
  format: PaperFormat;
  /** data: URL del logo (PNG normalizado por el backend), o null. */
  logoDataUrl?: string | null;
}

// buildReceiptTicketHtml devuelve un documento HTML completo y autocontenido
// (sin recursos externos: el logo va como data: URL) listo para imprimirse
// o previsualizarse en un iframe.
export function buildReceiptTicketHtml(v: ReceiptView, { format, logoDataUrl }: TicketOptions): string {
  const spec = PAGE[format];
  const bodyClass = format === "letter" ? "letter" : format === "58mm" ? "thermal narrow" : "thermal";
  const gymLines = [v.gym.razon_social, v.gym.address, v.gym.rfc ? `RFC: ${v.gym.rfc}` : "", v.gym.whatsapp ? `WhatsApp: ${v.gym.whatsapp}` : ""]
    .filter(Boolean)
    .map((s) => `<p>${escapeHtml(s)}</p>`)
    .join("");
  const logo = logoDataUrl && /^data:image\//.test(logoDataUrl) ? `<img class="logo" src="${escapeHtml(logoDataUrl)}" alt="">` : "";

  const when = v.time ? `${v.date}, ${v.time}` : v.date;
  const head = rows([
    { label: "Folio", value: v.folio, strong: true },
    { label: "Fecha", value: when },
    { label: "Registrado", value: v.registered_at ?? "" },
  ]);

  const member = v.member
    ? `<hr>${rows([
        { label: "Socio", value: v.member.full_name, strong: true },
        { label: "No. de socio", value: v.member.member_number ?? "", strong: true },
      ])}`
    : "";

  const membership = v.membership
    ? `<section class="vigencia" aria-label="Vigencia">${rows([
        { label: "Plan", value: v.membership.plan_name, strong: true },
        { label: "Inicio", value: v.membership.start_date },
        { label: "Vence", value: v.membership.expiry_date ?? "", className: "vence" },
      ])}</section>`
    : "";

  const lines = v.lines.length
    ? `<table><thead><tr><th>Concepto</th><th>Importe</th></tr></thead><tbody>${v.lines
        .map((l) => `<tr><td>${escapeHtml(l.label)}</td><td>${escapeHtml(l.value)}</td></tr>`)
        .join("")}</tbody></table>`
    : "";

  const totals = v.totals.length
    ? `<dl class="rows totals">${v.totals
        .map(
          (t) =>
            `<div class="row${t.emphasis ? " total" : ""}"><dt>${escapeHtml(t.label)}</dt><dd>${escapeHtml(t.value)}</dd></div>`,
        )
        .join("")}</dl>`
    : "";

  const meta = rows([
    { label: "Motivo del descuento", value: v.discount_note ?? "" },
    { label: "Forma de pago", value: v.method ?? "" },
    { label: "Atendió", value: v.operator_name ?? "" },
  ]);

  const footer = v.footer.length ? `<hr><footer>${v.footer.map((f) => `<p>${escapeHtml(f)}</p>`).join("")}</footer>` : "";

  // @page provisional: el alto real del rollo se inyecta al imprimir, una vez
  // medido el contenido (printTicketHtml). Margen 0 = Chromium no agrega
  // encabezados/pies (fecha, "about:blank") al ticket.
  const page = spec.thermal ? `@page{size:${spec.widthMm}mm 297mm;margin:0}` : `@page{size:letter;margin:0}`;

  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>${escapeHtml(
    `${v.title} ${v.folio}`,
  )}</title><style>${page}:root{--pad:${spec.padMm}mm;--page-w:${spec.widthMm}mm}${CSS}</style></head><body class="${bodyClass}"><main class="ticket"><header class="gym">${logo}<div class="gym-info"><p class="gym-name">${escapeHtml(
    v.gym.name,
  )}</p>${gymLines}</div></header><hr><h1>${escapeHtml(v.title)}</h1>${head}${member}${membership}<hr>${lines}${totals}<div class="meta">${meta}</div>${footer}</main></body></html>`;
}

const FRAME_ID = "tinta-print-frame";
const PX_TO_MM = 25.4 / 96;

function waitForImages(doc: Document): Promise<unknown> {
  const pending = Array.from(doc.images)
    .filter((img) => !img.complete)
    .map(
      (img) =>
        new Promise<void>((resolve) => {
          img.addEventListener("load", () => resolve(), { once: true });
          img.addEventListener("error", () => resolve(), { once: true });
        }),
    );
  const fonts = (doc as Document & { fonts?: { ready?: Promise<unknown> } }).fonts?.ready;
  return Promise.race([
    Promise.all([...pending, fonts]),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ]);
}

// Un modal de Radix que se está cerrando sigue montado (data-state="closed")
// hasta el animationend de su salida; ahí se desmonta y suelta el bloqueo de
// la pantalla (pointer-events:none en <body>). print() congela la página
// mientras el diálogo de impresión está abierto, y si cae justo en esa
// salida —la auto-impresión arranca al cerrar el modal de cobro— el modal
// se queda congelado encima de toda la app (28-nov-2026: cancelar la
// impresión dejaba la recepción inservible). Por eso se imprime sólo cuando
// ningún modal está a medio cerrar.
const CLOSING_LAYER = '[role="dialog"][data-state="closed"], [role="alertdialog"][data-state="closed"]';
const OPEN_LAYER =
  '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [role="menu"][data-state="open"]';

function screenBusy(): boolean {
  if (document.querySelector(CLOSING_LAYER)) return true;
  // Bloqueo sin ningún modal abierto = un cierre todavía en curso.
  return document.body.style.pointerEvents === "none" && !document.querySelector(OPEN_LAYER);
}

export async function waitForDialogsToSettle(timeoutMs = 2000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (screenBusy() && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 50));
  }
}

// Red de seguridad tras imprimir: si no hay ningún modal abierto pero la
// pantalla quedó bloqueada, se libera. Nunca toca un modal abierto.
export function releaseStuckScreenLock(): void {
  if (document.body.style.pointerEvents === "none" && !document.querySelector(OPEN_LAYER)) {
    document.body.style.pointerEvents = "";
  }
}

// printTicketHtml escribe el ticket en un iframe fuera de pantalla y abre el
// diálogo de impresión de ese iframe (sólo el ticket, no la pantalla del
// programa). En papel térmico mide el contenido y fija el alto de la página
// para que el rollo corte justo al final del ticket.
export async function printTicketHtml(html: string, format: PaperFormat): Promise<void> {
  document.getElementById(FRAME_ID)?.remove();
  const spec = PAGE[format];
  const frame = document.createElement("iframe");
  frame.id = FRAME_ID;
  frame.title = "Ticket para imprimir";
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  frame.style.cssText = `position:fixed;left:-10000px;top:0;width:${spec.widthMm}mm;height:10px;border:0;opacity:0;pointer-events:none;`;
  document.body.appendChild(frame);

  const win = frame.contentWindow;
  const doc = frame.contentDocument;
  if (!win || !doc) {
    frame.remove();
    throw new Error("print_frame_unavailable");
  }
  doc.open();
  doc.write(html);
  doc.close();
  await waitForImages(doc);

  if (spec.thermal) {
    // Se mide el ticket (no el documento): en pantalla lleva un margen de
    // vista previa que en papel no existe.
    const ticket = doc.querySelector(".ticket");
    const heightPx = ticket ? ticket.getBoundingClientRect().height : doc.documentElement.scrollHeight;
    if (heightPx > 0) {
      const style = doc.createElement("style");
      style.textContent = `@page{size:${spec.widthMm}mm ${Math.ceil(heightPx * PX_TO_MM) + 2}mm;margin:0}`;
      doc.head.appendChild(style);
    }
  }

  // El iframe se quita al cerrar el diálogo (afterprint). Si el WebView no
  // emite el evento, se reemplaza en la siguiente impresión o a los 10 min.
  const cleanup = () => frame.remove();
  win.addEventListener(
    "afterprint",
    () =>
      setTimeout(() => {
        cleanup();
        releaseStuckScreenLock();
      }, 0),
    { once: true },
  );
  setTimeout(cleanup, 10 * 60_000);
  await waitForDialogsToSettle();
  win.focus();
  win.print();
  // print() regresa al cerrar el diálogo (Chromium/WebView2), imprima o
  // cancele el operador.
  setTimeout(releaseStuckScreenLock, 0);
}
