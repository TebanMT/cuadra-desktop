import { useSyncExternalStore } from "react";

// Preferencias de impresión POR COMPUTADORA. Cada recepción puede tener una
// impresora distinta (térmica de 80 mm en el mostrador, láser en la oficina),
// así que no viven en el gym ni se sincronizan: localStorage de esta máquina.
// Si el storage falla (webview restringido), se usan los valores por defecto
// y el ticket igual se imprime.

export type PaperFormat = "80mm" | "58mm" | "letter";

export interface PrintPrefs {
  format: PaperFormat;
  /** Abrir el diálogo de impresión al registrar inscripción o renovación. */
  autoPrintMembership: boolean;
}

export const PAPER_FORMATS: readonly PaperFormat[] = ["80mm", "58mm", "letter"];

// La auto-impresión viene APAGADA: muchas recepciones no tienen impresora y,
// encendida de fábrica, cada inscripción o renovación les abriría un diálogo
// de impresión que no pidieron (decisión 28-nov-2026, antes de 1.2.10). La PC
// que sí tiene impresora la enciende en Ajustes → Impresión; el botón
// «Imprimir ticket» del aviso «Cobro registrado» sale siempre.
export const DEFAULT_PRINT_PREFS: PrintPrefs = {
  format: "80mm",
  autoPrintMembership: false,
};

const KEY = "tinta.print.prefs.v1";
const listeners = new Set<() => void>();
let cached: PrintPrefs | null = null;

function parse(raw: string | null): PrintPrefs {
  if (!raw) return DEFAULT_PRINT_PREFS;
  try {
    const v = JSON.parse(raw) as Partial<PrintPrefs>;
    return {
      format: PAPER_FORMATS.includes(v.format as PaperFormat) ? (v.format as PaperFormat) : DEFAULT_PRINT_PREFS.format,
      autoPrintMembership:
        typeof v.autoPrintMembership === "boolean" ? v.autoPrintMembership : DEFAULT_PRINT_PREFS.autoPrintMembership,
    };
  } catch {
    return DEFAULT_PRINT_PREFS;
  }
}

export function readPrintPrefs(): PrintPrefs {
  if (cached) return cached;
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(KEY);
  } catch {
    raw = null;
  }
  cached = parse(raw);
  return cached;
}

export function writePrintPrefs(patch: Partial<PrintPrefs>): PrintPrefs {
  const next = { ...readPrintPrefs(), ...patch };
  cached = next;
  try {
    window.localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // Sin storage la preferencia dura lo que dure la sesión del programa.
  }
  listeners.forEach((l) => l());
  return next;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  const onStorage = (e: StorageEvent) => {
    if (e.key !== KEY) return;
    cached = parse(e.newValue);
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function usePrintPrefs(): PrintPrefs {
  return useSyncExternalStore(subscribe, readPrintPrefs, () => DEFAULT_PRINT_PREFS);
}

/** Sólo para pruebas: olvida el valor en memoria. */
export function resetPrintPrefsCache() {
  cached = null;
}
