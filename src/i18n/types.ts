export const SUPPORTED_LOCALES = ['en', 'de', 'pt-BR', 'es', 'tr'] as const;

export type Locale = typeof SUPPORTED_LOCALES[number];

export const DEFAULT_LOCALE: Locale = 'en';

export const LOCALE_LABELS: Record<Locale, string> = {
  en: 'English',
  de: 'Deutsch',
  'pt-BR': 'Português (Brasil)',
  es: 'Español',
  tr: 'Türkçe',
};

export const LOCALE_FLAGS: Record<Locale, string> = {
  en: '🇬🇧',
  de: '🇩🇪',
  'pt-BR': '🇧🇷',
  es: '🇪🇸',
  tr: '🇹🇷',
};

export interface PluralForms {
  one: string;
  other: string;
}

export type TranslationValue = string | PluralForms;

export type TranslationParams = Record<string, string | number>;
