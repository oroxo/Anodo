import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { AppLanguage } from '../shared/types.ts';
import {
  LOCALE_MAP,
  interpolate,
  translations,
  type TranslationDict,
} from './translations.ts';

const STORAGE_KEY = 'anodo_lang';

function detectInitialLanguage(): AppLanguage {
  if (typeof window === 'undefined') return 'es';
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved === 'es' || saved === 'en') return saved;
  } catch {
    // ignore storage errors
  }
  const nav = (typeof navigator !== 'undefined' ? navigator.language : 'es').toLowerCase();
  return nav.startsWith('en') ? 'en' : 'es';
}

interface I18nContextValue {
  lang: AppLanguage;
  locale: string;
  dict: TranslationDict;
  setLang: (next: AppLanguage) => void;
  fmt: (template: string, vars?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [lang, setLangState] = useState<AppLanguage>(detectInitialLanguage);

  const setLang = useCallback((next: AppLanguage) => {
    const normalized: AppLanguage = next === 'en' ? 'en' : 'es';
    setLangState(normalized);
    try {
      window.localStorage.setItem(STORAGE_KEY, normalized);
    } catch {
      // ignore storage errors
    }
  }, []);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = lang;
      document.title = translations[lang].common.documentTitle;
    }
  }, [lang]);

  const value = useMemo<I18nContextValue>(() => {
    return {
      lang,
      locale: LOCALE_MAP[lang],
      dict: translations[lang],
      setLang,
      fmt: interpolate,
    };
  }, [lang, setLang]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error('useI18n must be used within an I18nProvider');
  }
  return ctx;
}
