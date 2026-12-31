import type { Locale } from './types'
import en from './locales/en'
import zhCN from './locales/zh-CN'

const PACKS: Record<Locale, Record<string, string>> = {
  en,
  'zh-CN': zhCN
}

let currentLanguage: Locale = 'en'

export function normalizeLocale(value: unknown): Locale {
  const tag = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-')
  return tag === 'zh' || tag.startsWith('zh-') ? 'zh-CN' : 'en'
}

export function getWorkerLanguage(): Locale {
  return currentLanguage
}

export function setWorkerLanguage(value: unknown): Locale {
  currentLanguage = normalizeLocale(value)
  return currentLanguage
}

function interpolate(text: string, values: readonly unknown[] | null): string {
  if (!values || values.length === 0) return text
  return text.replace(/\{(\d+)\}/g, (match, index) => {
    const value = values[Number(index)]
    return value === undefined || value === null ? match : String(value)
  })
}

function translate(key: string, values: readonly unknown[] | null): string {
  const pack = PACKS[currentLanguage] || PACKS.en
  const text = pack[key] ?? PACKS.en[key] ?? key
  return interpolate(text, values)
}

/**
 * Translate a static key: trw('key') or a template: trw`Hello ${name}`.
 * Tagged templates are compiled to numbered placeholders ("Hello {0}")
 * so both language packs keep the same argument order.
 */
export function trw(key: string): string
export function trw(strings: TemplateStringsArray, ...values: unknown[]): string
export function trw(first: string | readonly string[], ...rest: unknown[]): string {
  if (Array.isArray(first)) {
    const parts = first as readonly string[]
    const key = parts
      .map((part, index) => (index < rest.length ? `${part}{${index}}` : part))
      .join('')
    return translate(key, rest)
  }
  return translate(String(first), null)
}
