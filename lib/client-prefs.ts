"use client";

/** Browser-side light/dark theme preference synced across tabs. */

export const THEME_KEY = "nimbus.theme";

export type ThemeMode = "light" | "dark";

export const browserStorage = {
  get: (key: string) => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set: (key: string, value: string) => {
    try {
      localStorage.setItem(key, value);
    } catch {}
  },
  remove: (key: string) => {
    try {
      localStorage.removeItem(key);
    } catch {}
  },
};

const themeListeners = new Set<() => void>();

export function subscribeTheme(cb: () => void) {
  themeListeners.add(cb);
  const onStorage = (e: StorageEvent) => {
    if (e.key === THEME_KEY || e.key === null) {
      const next = getThemeSnapshot();
      if (next) document.documentElement.setAttribute("data-theme", next);
      cb();
    }
  };
  window.addEventListener("storage", onStorage);
  return () => {
    themeListeners.delete(cb);
    window.removeEventListener("storage", onStorage);
  };
}

export function getThemeSnapshot(): ThemeMode | null {
  const val = browserStorage.get(THEME_KEY);
  return val === "dark" || val === "light" ? val : null;
}

export const getThemeServerSnapshot = (): ThemeMode | null => null;

export function setStoredTheme(mode: ThemeMode) {
  browserStorage.set(THEME_KEY, mode);
  document.documentElement.setAttribute("data-theme", mode);
  themeListeners.forEach((cb) => cb());
}

export function toggleStoredTheme(current: ThemeMode | null) {
  const isCurrentlyDark =
    current === "dark" ||
    (current === null &&
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches);
  setStoredTheme(isCurrentlyDark ? "light" : "dark");
}
