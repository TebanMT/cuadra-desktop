import { describe, it, expect, beforeEach } from "vitest";
import { DEFAULT_PRINT_PREFS, readPrintPrefs, resetPrintPrefsCache, writePrintPrefs } from "../printPrefs";

describe("printPrefs", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetPrintPrefsCache();
  });

  it("por defecto: rollo de 80 mm y sin auto-impresión", () => {
    expect(readPrintPrefs()).toEqual(DEFAULT_PRINT_PREFS);
    expect(DEFAULT_PRINT_PREFS).toEqual({ format: "80mm", autoPrintMembership: false });
  });

  it("guarda en esta computadora y sobrevive al reinicio del programa", () => {
    writePrintPrefs({ format: "58mm", autoPrintMembership: false });
    resetPrintPrefsCache();
    expect(readPrintPrefs()).toEqual({ format: "58mm", autoPrintMembership: false });
  });

  it("ignora valores corruptos o desconocidos", () => {
    window.localStorage.setItem("tinta.print.prefs.v1", JSON.stringify({ format: "a4", autoPrintMembership: "sí" }));
    expect(readPrintPrefs()).toEqual(DEFAULT_PRINT_PREFS);
    resetPrintPrefsCache();
    window.localStorage.setItem("tinta.print.prefs.v1", "{no es json");
    expect(readPrintPrefs()).toEqual(DEFAULT_PRINT_PREFS);
  });
});
