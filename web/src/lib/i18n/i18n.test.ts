import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import operationsCatalog from "@/demo/operations.json";
import { duration, listOf, relativeTime } from "../format";
import { en } from "./en";
import {
  detectBrowserLocale,
  LOCALE_STORAGE_KEY,
  pluralCategory,
  readLocalePreference,
  registerLocaleDictionary,
  resolveLocale,
  translate,
  translatePlural,
  writeLocalePreference,
} from "./index";
import { operationDescription, operationLabel, OPERATIONS_COPY } from "./operations";
import { pl } from "./pl";

registerLocaleDictionary("pl", pl);

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, v),
    removeItem: (k: string) => void items.delete(k),
  };
}

describe("i18n locale detection and persistence", () => {
  beforeEach(() => {
    const storage = memoryStorage();
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("window", { localStorage: storage });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("detects Polish and English from browser language lists", () => {
    expect(detectBrowserLocale(["pl-PL", "en-US"])).toBe("pl");
    expect(detectBrowserLocale(["pl"])).toBe("pl");
    expect(detectBrowserLocale(["PL-pl"])).toBe("pl");
    expect(detectBrowserLocale(["en-US"])).toBe("en");
    expect(detectBrowserLocale(["en-US", "pl-PL"])).toBe("en");
    expect(detectBrowserLocale(["de-DE"])).toBe("en");
    expect(detectBrowserLocale(["de-DE", "pl-PL"])).toBe("pl");
    expect(detectBrowserLocale([], "pl-PL")).toBe("pl");
    expect(detectBrowserLocale([], "fr-FR")).toBe("en");
    expect(detectBrowserLocale([], "")).toBe("en");
  });

  it("persists and restores locale preference in localStorage", () => {
    expect(readLocalePreference()).toBe("system");
    writeLocalePreference("pl");
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("pl");
    expect(readLocalePreference()).toBe("pl");
    writeLocalePreference("en");
    expect(readLocalePreference()).toBe("en");
    writeLocalePreference("system");
    expect(readLocalePreference()).toBe("system");
  });

  it("resolves explicit overrides and system fallback", () => {
    expect(resolveLocale("pl", ["en-US"])).toBe("pl");
    expect(resolveLocale("en", ["pl-PL"])).toBe("en");
    expect(resolveLocale("system", ["pl-PL", "en-US"])).toBe("pl");
    expect(resolveLocale("system", ["de-DE"])).toBe("en");
  });

  it("interpolates variables safely and formats numbers per locale", () => {
    expect(translate("en", "channel.to", { channel: "SMS", names: "Alice" })).toBe("SMS to Alice");
    expect(translate("pl", "channel.to", { channel: "SMS", names: "Alicja" })).toBe("SMS do: Alicja");
    expect(translate("en", "channel.to", { channel: "{names}", names: "Bob" })).toBe("{names} to Bob");

    // Numeric values are formatted with Intl.NumberFormat; raw string codes stay verbatim.
    expect(translate("en", "templates.bytesUsed", { used: 1200, limit: 2048 })).toBe("1,200 of 2,048 bytes");
    expect(translate("en", "http.statusError", { status: "404" })).toBe("The server answered with status 404.");
  });

  it("handles English and Polish grammatical plural categories", () => {
    expect(pluralCategory("en", 0)).toBe("many");
    expect(pluralCategory("en", 1)).toBe("one");
    expect(pluralCategory("en", 2)).toBe("many");

    expect(pluralCategory("pl", 0)).toBe("many");
    expect(pluralCategory("pl", 1)).toBe("one");
    expect(pluralCategory("pl", 2)).toBe("few");
    expect(pluralCategory("pl", 4)).toBe("few");
    expect(pluralCategory("pl", 5)).toBe("many");
    expect(pluralCategory("pl", 12)).toBe("many");
    expect(pluralCategory("pl", 14)).toBe("many");
    expect(pluralCategory("pl", 22)).toBe("few");
    expect(pluralCategory("pl", 25)).toBe("many");
  });

  it("renders grammatically correct Polish strings for counts 1, 2, 5, 12, and 22", () => {
    const waiting = (n: number) =>
      translatePlural("pl", n, {
        one: "shell.waitingBadgeOne",
        few: "shell.waitingBadgeFew",
        many: "shell.waitingBadgeMany",
      });
    expect(waiting(1)).toBe("1 oczekuje na potwierdzenie");
    expect(waiting(2)).toBe("2 oczekują na potwierdzenie");
    expect(waiting(5)).toBe("5 oczekuje na potwierdzenie");
    expect(waiting(12)).toBe("12 oczekuje na potwierdzenie");
    expect(waiting(22)).toBe("22 oczekują na potwierdzenie");

    const minutes = (n: number) =>
      translatePlural("pl", n, {
        one: "forms.minuteOne",
        few: "forms.minuteFew",
        many: "forms.minuteMany",
      });
    expect([1, 2, 5, 12, 22].map(minutes)).toEqual(["minuta", "minuty", "minut", "minut", "minuty"]);

    const need = (n: number) =>
      translatePlural(
        "pl",
        n,
        { one: "incidents.needOne", few: "incidents.needFew", many: "incidents.needMany" },
        { prefix: "" },
      );
    expect(need(1)).toBe("1 incydent wymaga reakcji");
    expect(need(2)).toBe("2 incydenty wymagają reakcji");
    expect(need(5)).toBe("5 incydentów wymaga reakcji");
    expect(need(12)).toBe("12 incydentów wymaga reakcji");
    expect(need(22)).toBe("22 incydenty wymagają reakcji");

    const steps = (n: number) =>
      translatePlural("pl", n, {
        one: "simulator.stepsRanOne",
        few: "simulator.stepsRanFew",
        many: "simulator.stepsRanMany",
      });
    expect(steps(1)).toBe("Wykonano 1 krok.");
    expect(steps(2)).toBe("Wykonano 2 kroki.");
    expect(steps(5)).toBe("Wykonano 5 kroków.");
    expect(steps(12)).toBe("Wykonano 12 kroków.");
    expect(steps(22)).toBe("Wykonano 22 kroki.");

    // Polish deletion confirmation singular vs plural verbs
    expect(
      translatePlural("pl", 1, { one: "paths.deleteUsedOne", few: "paths.deleteUsedFew", many: "paths.deleteUsedMany" }, { rules: "Nocna" }),
    ).toBe("Reguła Nocna będzie nadal dopasowywać incydenty, ale nikogo nie powiadomi.");
    expect(
      translatePlural("pl", 2, { one: "paths.deleteUsedOne", few: "paths.deleteUsedFew", many: "paths.deleteUsedMany" }, { rules: "A i B" }),
    ).toBe("Reguły A i B będą nadal dopasowywać incydenty, ale nikogo nie powiadomią.");
    expect(
      translatePlural(
        "pl",
        1,
        { one: "templates.deleteUsedOne", few: "templates.deleteUsedFew", many: "templates.deleteUsedMany" },
        { paths: "Domyślna" },
      ),
    ).toBe("Ścieżka Domyślna wyśle zamiast tego ogólną wiadomość.");
    expect(
      translatePlural(
        "pl",
        2,
        { one: "templates.deleteUsedOne", few: "templates.deleteUsedFew", many: "templates.deleteUsedMany" },
        { paths: "A i B" },
      ),
    ).toBe("Ścieżki A i B wyślą zamiast tego ogólną wiadomość.");
  });

  it("renders natural Polish timeline sentences for machine and human actors", () => {
    expect(translate("pl", "timeline.opened", { actor: "Alertmanager" })).toBe("Incydent otwarty przez: Alertmanager");
    expect(translate("pl", "timeline.acknowledged", { actor: "operator" })).toBe("Potwierdzono (operator)");
    expect(translate("pl", "timeline.resolved", { actor: "operator" })).toBe("Rozwiązano incydent (operator)");
    expect(translate("pl", "timeline.falseAlarm", { actor: "operator" })).toBe("Oznaczono jako fałszywy alarm (operator)");
  });

  it("formats durations, lists, and relative times per locale", () => {
    expect(duration(90_000, "en")).toBe("1m 30s");
    expect(duration(90_000, "pl")).toBe("1 min 30 s");
    expect(listOf(["Alice", "Bob"], "en")).toBe("Alice and Bob");
    expect(listOf(["Alicja", "Bartek"], "pl")).toBe("Alicja i Bartek");
    const now = 1_700_000_000_000;
    expect(relativeTime(now - 2_000, now, "en")).toBe("just now");
    expect(relativeTime(now - 2_000, now, "pl")).toBe("przed chwilą");
    expect(relativeTime(now - 120_000, now, "pl")).toContain("min");
  });
});

describe("translation dictionary parity and hygiene", () => {
  const enKeys = Object.keys(en).sort();
  const plKeys = Object.keys(pl).sort();

  it("has identical key sets in English and Polish", () => {
    expect(plKeys).toEqual(enKeys);
  });

  it("has non-empty strings and matching placeholders for every key", () => {
    const placeholders = (text: string) => [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort();
    for (const key of enKeys as (keyof typeof en)[]) {
      expect(en[key].trim().length, `en.${key} must not be empty`).toBeGreaterThan(0);
      expect(pl[key].trim().length, `pl.${key} must not be empty`).toBeGreaterThan(0);
      expect(placeholders(pl[key]), `placeholders mismatch for ${key}`).toEqual(placeholders(en[key]));
    }
  });

  it("covers all catalog operations in both English and Polish", () => {
    expect(Object.keys(OPERATIONS_COPY.pl).sort()).toEqual(Object.keys(OPERATIONS_COPY.en).sort());
    for (const op of operationsCatalog) {
      expect(operationLabel(op.operation_id, "en", "")).not.toBe("");
      expect(operationLabel(op.operation_id, "pl", "")).not.toBe("");
      expect(operationDescription(op.operation_id, "en", "")).not.toBe("");
      expect(operationDescription(op.operation_id, "pl", "")).not.toBe("");
    }
  });

  it("falls back to English before lazily loading the Polish dictionary on demand", async () => {
    vi.resetModules();
    const fresh = await import("./index");
    expect(fresh.translate("pl", "channel.to", { channel: "SMS", names: "Alicja" })).toBe("SMS to Alicja");
    await expect(fresh.loadLocale("pl")).resolves.toBeUndefined();
    expect(fresh.translate("pl", "channel.to", { channel: "SMS", names: "Alicja" })).toBe("SMS do: Alicja");
  });

  it("uses only unmistakably synthetic phone examples (public open-source hygiene)", () => {
    const allValues = [...Object.values(en), ...Object.values(pl)];
    for (const value of allValues) {
      const phones = value.match(/\+\d{7,15}/g) ?? [];
      for (const phone of phones) {
        expect(phone).toMatch(/^\+155501\d{2}$/);
      }
    }
  });
});
