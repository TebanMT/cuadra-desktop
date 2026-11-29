import { describe, it, expect, vi, afterEach } from "vitest";
import { buildReceiptTicketHtml, escapeHtml, printTicketHtml, releaseStuckScreenLock, type ReceiptView } from "../receiptTicket";

const view: ReceiptView = {
  payment_id: "pay-1",
  kind: "membership_renewal",
  title: "Comprobante de renovación",
  gym: {
    name: "Gym <Fuerza>",
    razon_social: "Fuerza SA de CV",
    rfc: "FUE010101AAA",
    address: "Av. Juárez 10",
    whatsapp: "+52 55 1234 5678",
    has_logo: true,
  },
  folio: "MEM-000087",
  date: "27 nov 2026",
  time: "10:42",
  member: { full_name: "Ana López", member_number: "123" },
  membership: { plan_name: "Mensualidad", start_date: "27 nov 2026", expiry_date: "27 dic 2026" },
  lines: [{ label: "Mensualidad", value: "$500.00" }],
  totals: [
    { label: "Subtotal", value: "$500.00" },
    { label: "Total", value: "$500.00", emphasis: true },
  ],
  method: "Efectivo",
  operator_name: "Luis",
  footer: ["Este no es un comprobante fiscal.", "Conserva este comprobante como respaldo de tu pago y tu vigencia."],
};

function parse(html: string) {
  return new DOMParser().parseFromString(html, "text/html");
}

describe("buildReceiptTicketHtml", () => {
  it("incluye folio, socio, vigencia, forma de pago y quién atendió", () => {
    const doc = parse(buildReceiptTicketHtml(view, { format: "80mm" }));
    const text = doc.body.textContent ?? "";
    expect(doc.querySelector("h1")?.textContent).toBe("Comprobante de renovación");
    expect(text).toContain("MEM-000087");
    expect(text).toContain("27 nov 2026, 10:42");
    expect(text).toContain("Ana López");
    expect(text).toContain("No. de socio");
    const vigencia = doc.querySelector(".vigencia")?.textContent ?? "";
    expect(vigencia).toContain("Mensualidad");
    expect(vigencia).toContain("Vence27 dic 2026");
    expect(text).toContain("Efectivo");
    expect(text).toContain("AtendióLuis");
    expect(doc.querySelector(".total")?.textContent).toBe("Total$500.00");
    expect(text).toContain("Conserva este comprobante");
  });

  it("escapa el texto del gym y del socio", () => {
    const html = buildReceiptTicketHtml({ ...view, member: { full_name: '<img src=x onerror="alert(1)">' } }, { format: "80mm" });
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("Gym &lt;Fuerza&gt;");
    expect(escapeHtml(`"a"&'b'`)).toBe("&quot;a&quot;&amp;&#39;b&#39;");
  });

  it("ajusta la hoja al formato elegido", () => {
    expect(buildReceiptTicketHtml(view, { format: "80mm" })).toContain("@page{size:80mm 297mm;margin:0}");
    expect(buildReceiptTicketHtml(view, { format: "58mm" })).toContain('class="thermal narrow"');
    expect(buildReceiptTicketHtml(view, { format: "letter" })).toContain("@page{size:letter;margin:0}");
  });

  it("sólo acepta el logo como imagen embebida", () => {
    const withLogo = parse(buildReceiptTicketHtml(view, { format: "80mm", logoDataUrl: "data:image/png;base64,AAAA" }));
    expect(withLogo.querySelector("img.logo")?.getAttribute("src")).toBe("data:image/png;base64,AAAA");
    const remote = parse(buildReceiptTicketHtml(view, { format: "80mm", logoDataUrl: "https://evil.example/x.png" }));
    expect(remote.querySelector("img")).toBeNull();
  });

  it("omite renglones vacíos (sin socio ni vigencia en una venta)", () => {
    const doc = parse(
      buildReceiptTicketHtml(
        { ...view, kind: "product", title: "Comprobante de pago", member: undefined, membership: undefined, operator_name: undefined },
        { format: "80mm" },
      ),
    );
    expect(doc.querySelector(".vigencia")).toBeNull();
    expect(doc.body.textContent).not.toContain("Socio");
    expect(doc.body.textContent).not.toContain("Atendió");
  });
});

describe("printTicketHtml", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.getElementById("tinta-print-frame")?.remove();
  });

  it("imprime sólo el ticket desde un iframe y lo retira al terminar", async () => {
    const printSpy = vi.fn();
    const append = document.body.appendChild.bind(document.body);
    vi.spyOn(document.body, "appendChild").mockImplementation(<T extends Node>(node: T): T => {
      const out = append(node);
      if (node instanceof HTMLIFrameElement && node.contentWindow) {
        node.contentWindow.print = printSpy;
      }
      return out;
    });

    await printTicketHtml(buildReceiptTicketHtml(view, { format: "80mm" }), "80mm");

    const frame = document.getElementById("tinta-print-frame") as HTMLIFrameElement;
    expect(frame).not.toBeNull();
    expect(frame.contentDocument?.querySelector("h1")?.textContent).toBe("Comprobante de renovación");
    expect(printSpy).toHaveBeenCalledTimes(1);

    frame.contentWindow?.dispatchEvent(new Event("afterprint"));
    await new Promise((r) => setTimeout(r, 0));
    expect(document.getElementById("tinta-print-frame")).toBeNull();
  });

  // 28-nov-2026: la auto-impresión arrancaba mientras el modal de cobro se
  // cerraba; print() congelaba su salida y la app quedaba bloqueada. Ahora
  // espera a que el modal termine de cerrarse.
  it("no abre la impresión mientras un modal se está cerrando", async () => {
    const printSpy = vi.fn();
    const append = document.body.appendChild.bind(document.body);
    vi.spyOn(document.body, "appendChild").mockImplementation(<T extends Node>(node: T): T => {
      const out = append(node);
      if (node instanceof HTMLIFrameElement && node.contentWindow) node.contentWindow.print = printSpy;
      return out;
    });
    const closing = document.createElement("div");
    closing.setAttribute("role", "dialog");
    closing.setAttribute("data-state", "closed");
    document.body.style.pointerEvents = "none";
    append(closing);

    const done = printTicketHtml(buildReceiptTicketHtml(view, { format: "80mm" }), "80mm");
    await new Promise((r) => setTimeout(r, 150));
    expect(printSpy).not.toHaveBeenCalled();

    closing.remove();
    document.body.style.pointerEvents = "";
    await done;
    expect(printSpy).toHaveBeenCalledTimes(1);
  });
});

describe("releaseStuckScreenLock", () => {
  afterEach(() => {
    document.body.style.pointerEvents = "";
    document.body.innerHTML = "";
  });

  it("libera la pantalla si quedó bloqueada sin ningún modal abierto", () => {
    document.body.style.pointerEvents = "none";
    releaseStuckScreenLock();
    expect(document.body.style.pointerEvents).toBe("");
  });

  it("no toca el bloqueo de un modal abierto", () => {
    const open = document.createElement("div");
    open.setAttribute("role", "dialog");
    open.setAttribute("data-state", "open");
    document.body.appendChild(open);
    document.body.style.pointerEvents = "none";
    releaseStuckScreenLock();
    expect(document.body.style.pointerEvents).toBe("none");
  });
});
