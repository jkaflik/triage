import { useEffect, useState, useSyncExternalStore } from "react";
import { serverNow } from "./http";

/** Server time, refreshed on an interval shared by every component that asks for the same rate. */
const tickers = new Map<number, { now: number; listeners: Set<() => void>; timer?: number }>();

function ticker(everyMs: number) {
  let t = tickers.get(everyMs);
  if (!t) tickers.set(everyMs, (t = { now: serverNow(), listeners: new Set() }));
  return t;
}

export function useNow(everyMs = 1000): number {
  const [subscribe] = useState(() => (notify: () => void) => {
    const t = ticker(everyMs);
    t.listeners.add(notify);
    t.timer ??= window.setInterval(() => {
      t.now = serverNow();
      for (const l of t.listeners) l();
    }, everyMs);
    return () => {
      t.listeners.delete(notify);
      if (!t.listeners.size) {
        window.clearInterval(t.timer);
        t.timer = undefined;
      }
    };
  });
  return useSyncExternalStore(subscribe, () => ticker(everyMs).now);
}

const drafts = new Map<string, unknown>();

/** Form state that survives navigation, so leaving a half-edited screen does not lose the work. */
export function useDraft<T>(key: string, saved: T) {
  const [draft, setDraft] = useState<T | undefined>(() => drafts.get(key) as T | undefined);
  const value = draft ?? saved;
  const dirty = draft !== undefined && JSON.stringify(draft) !== JSON.stringify(saved);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  return {
    value,
    dirty,
    set: (next: T) => {
      drafts.set(key, next);
      setDraft(next);
    },
    clear: () => {
      drafts.delete(key);
      setDraft(undefined);
    },
  };
}

export type Theme = "light" | "dark" | "system";
const THEME_KEY = "triage.theme";
const systemDark = typeof window !== "undefined" && typeof window.matchMedia === "function"
  ? window.matchMedia("(prefers-color-scheme: dark)")
  : null;
const themeListeners = new Set<() => void>();

const readTheme = () => (typeof window !== "undefined" ? (localStorage.getItem(THEME_KEY) as Theme | null) : null) ?? "system";

export function applyTheme() {
  if (typeof document === "undefined") return;
  const theme = readTheme();
  document.documentElement.classList.toggle("dark", theme === "dark" || (theme === "system" && Boolean(systemDark?.matches)));
}
systemDark?.addEventListener("change", applyTheme);

export function useTheme() {
  const theme = useSyncExternalStore((notify) => {
    themeListeners.add(notify);
    return () => themeListeners.delete(notify);
  }, readTheme);
  return {
    theme,
    setTheme: (next: Theme) => {
      localStorage.setItem(THEME_KEY, next);
      applyTheme();
      for (const l of themeListeners) l();
    },
  };
}
