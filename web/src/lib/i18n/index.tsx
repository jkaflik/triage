import { createContext, use, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { en, type TranslationDict, type TranslationKey } from "./en";

export type Locale = "en" | "pl";
export type LocalePreference = "system" | Locale;
export type { TranslationDict, TranslationKey };

export const LOCALE_STORAGE_KEY = "triage.locale";

const DICTIONARIES: Partial<Record<Locale, TranslationDict>> = { en };
const LOCALE_LOADERS = new Map<Locale, Promise<void>>();
const BCP47: Record<Locale, string> = { en: "en-US", pl: "pl-PL" };
const NUMBER_FORMATS = new Map<Locale, Intl.NumberFormat>();

/** Registers a locale dictionary synchronously (used by `loadLocale` and unit tests). */
export function registerLocaleDictionary(locale: Locale, dict: TranslationDict): void {
  DICTIONARIES[locale] = dict;
}

/** Lazily loads the dictionary for `locale` if not already loaded. English is always bundled. */
export function loadLocale(locale: Locale): Promise<void> {
  if (DICTIONARIES[locale]) return Promise.resolve();
  let pending = LOCALE_LOADERS.get(locale);
  if (!pending) {
    pending = (async () => {
      if (locale === "pl") {
        const mod = await import("./pl");
        DICTIONARIES.pl = mod.pl;
      }
    })().finally(() => {
      LOCALE_LOADERS.delete(locale);
    });
    LOCALE_LOADERS.set(locale, pending);
  }
  return pending;
}

function formatInterpolatedNumber(locale: Locale, value: number): string {
  let fmt = NUMBER_FORMATS.get(locale);
  if (!fmt) {
    fmt = new Intl.NumberFormat(BCP47[locale]);
    NUMBER_FORMATS.set(locale, fmt);
  }
  return fmt.format(value);
}

/**
 * Resolves the browser's preferred supported locale.
 * Inspects `languages` (falling back to `[language]`, then `navigator.languages` / `navigator.language`):
 * the first entry matching `"pl"` (case-insensitive, e.g. `pl`, `pl-PL`) resolves to `"pl"`,
 * the first entry matching `"en"` resolves to `"en"`, and anything else falls back to `"en"`.
 */
export function detectBrowserLocale(languages?: readonly string[] | null, language?: string | null): Locale {
  const nav = typeof navigator !== "undefined" ? navigator : undefined;
  const list =
    languages && languages.length > 0
      ? languages
      : language
        ? [language]
        : nav?.languages && nav.languages.length > 0
          ? nav.languages
          : nav?.language
            ? [nav.language]
            : [];

  for (const entry of list) {
    const lower = entry.trim().toLowerCase();
    if (!lower) continue;
    if (lower === "pl" || lower.startsWith("pl-")) return "pl";
    if (lower === "en" || lower.startsWith("en-")) return "en";
  }
  return "en";
}

function safeStorage(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readLocalePreference(): LocalePreference {
  try {
    const raw = safeStorage()?.getItem(LOCALE_STORAGE_KEY) ?? null;
    if (raw === "en" || raw === "pl" || raw === "system") return raw;
  } catch {
    // Storage unavailable (e.g. private mode / SSR).
  }
  return "system";
}

export function writeLocalePreference(preference: LocalePreference): void {
  try {
    safeStorage()?.setItem(LOCALE_STORAGE_KEY, preference);
  } catch {
    // Ignore storage quota or sandbox errors.
  }
}

export function resolveLocale(
  preference: LocalePreference,
  languages?: readonly string[] | null,
  language?: string | null,
): Locale {
  return preference === "system" ? detectBrowserLocale(languages, language) : preference;
}

export function translate(
  locale: Locale,
  key: TranslationKey,
  vars?: Record<string, string | number>,
): string {
  const template = DICTIONARIES[locale]?.[key] ?? en[key];
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(vars, name)) return match;
    const raw = vars[name];
    return typeof raw === "number" ? formatInterpolatedNumber(locale, raw) : String(raw);
  });
}

/** Grammatical plural category for English (`one` / `many`) and Polish (`one` / `few` / `many`). */
export function pluralCategory(locale: Locale, count: number): "one" | "few" | "many" {
  const abs = Math.abs(Math.trunc(count));
  if (abs === 1) return "one";
  if (locale === "pl") {
    const mod10 = abs % 10;
    const mod100 = abs % 100;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return "few";
  }
  return "many";
}

export function translatePlural(
  locale: Locale,
  count: number,
  keys: { one: TranslationKey; few: TranslationKey; many: TranslationKey },
  vars?: Record<string, string | number>,
): string {
  const category = pluralCategory(locale, count);
  return translate(locale, keys[category], { count, ...vars });
}

let activeLocale: Locale | null = null;

/** Current active locale for non-React helpers (`oidc.ts`, `http.ts`, `domain.ts`). */
export function getCurrentLocale(): Locale {
  return activeLocale ?? resolveLocale(readLocalePreference());
}

export function setActiveLocale(locale: Locale | null): void {
  activeLocale = locale;
}

export function tStatic(key: TranslationKey, vars?: Record<string, string | number>): string {
  return translate(getCurrentLocale(), key, vars);
}

export interface I18nContextValue {
  locale: Locale;
  preference: LocalePreference;
  setPreference: (next: LocalePreference) => void;
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
  tp: (
    count: number,
    keys: { one: TranslationKey; few: TranslationKey; many: TranslationKey },
    vars?: Record<string, string | number>,
  ) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function LocaleProvider({ children }: { children: ReactNode }) {
  const [preference, setPreferenceState] = useState<LocalePreference>(readLocalePreference);
  const [browserLocale, setBrowserLocale] = useState<Locale>(() => detectBrowserLocale());
  const [dictVersion, setDictVersion] = useState(0);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onLanguageChange = () => setBrowserLocale(detectBrowserLocale());
    window.addEventListener("languagechange", onLanguageChange);
    return () => window.removeEventListener("languagechange", onLanguageChange);
  }, []);

  const locale: Locale = preference === "system" ? browserLocale : preference;

  useEffect(() => {
    let cancelled = false;
    if (!DICTIONARIES[locale]) {
      void loadLocale(locale)
        .then(() => {
          if (!cancelled) setDictVersion((v) => v + 1);
        })
        .catch(() => {
          // Keep English fallback when a lazy locale chunk fails to load.
        });
    }
    return () => {
      cancelled = true;
    };
  }, [locale]);

  useEffect(() => {
    setActiveLocale(locale);
    if (typeof document !== "undefined") {
      document.documentElement.lang = locale;
    }
  }, [locale]);

  const setPreference = useCallback((next: LocalePreference) => {
    writeLocalePreference(next);
    setPreferenceState(next);
    setActiveLocale(next === "system" ? detectBrowserLocale() : next);
  }, []);

  const t = useCallback(
    (key: TranslationKey, vars?: Record<string, string | number>) => {
      void dictVersion;
      return translate(locale, key, vars);
    },
    [locale, dictVersion],
  );

  const tp = useCallback(
    (
      count: number,
      keys: { one: TranslationKey; few: TranslationKey; many: TranslationKey },
      vars?: Record<string, string | number>,
    ) => {
      void dictVersion;
      return translatePlural(locale, count, keys, vars);
    },
    [locale, dictVersion],
  );

  const value = useMemo<I18nContextValue>(
    () => ({ locale, preference, setPreference, t, tp }),
    [locale, preference, setPreference, t, tp],
  );

  return <I18nContext value={value}>{children}</I18nContext>;
}

export function useI18n(): I18nContextValue {
  const ctx = use(I18nContext);
  if (ctx) return ctx;
  const locale = getCurrentLocale();
  return {
    locale,
    preference: readLocalePreference(),
    setPreference: writeLocalePreference,
    t: (key, vars) => translate(locale, key, vars),
    tp: (count, keys, vars) => translatePlural(locale, count, keys, vars),
  };
}
