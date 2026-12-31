import en from './locales/en.js'
import zhCN from './locales/zh-CN.js'

export const DEFAULT_LANGUAGE = 'en'

export const SUPPORTED_LANGUAGES = ['en', 'zh-CN']

const PACKS = {
  en,
  'zh-CN': zhCN
}

let currentLanguage = DEFAULT_LANGUAGE

export function normalizeLanguage(value) {
  const tag = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-')
  if (tag === 'zh' || tag.startsWith('zh-')) return 'zh-CN'
  return DEFAULT_LANGUAGE
}

export function getLanguage() {
  return currentLanguage
}

export function setLanguage(value) {
  currentLanguage = normalizeLanguage(value)
  return currentLanguage
}

function interpolate(text, vars) {
  if (!vars) return text
  return text.replace(/\{(\d+)\}/g, (match, index) =>
    vars[index] === undefined || vars[index] === null ? match : String(vars[index])
  )
}

function translate(key, vars) {
  const pack = PACKS[currentLanguage] || PACKS[DEFAULT_LANGUAGE]
  let text = pack[key]
  if (text === undefined) text = PACKS[DEFAULT_LANGUAGE][key]
  if (text === undefined) text = key
  return interpolate(text, vars)
}

/**
 * Translate a static key: tr('key') or a template: tr`Hello ${name}`.
 * Template literals are compiled to keys with numbered placeholders
 * ("Hello {0}") so both language packs keep the same argument order.
 */
export function tr(first, ...rest) {
  if (Array.isArray(first)) {
    const key = first
      .map((part, index) => (index < rest.length ? `${part}{${index}}` : part))
      .join('')
    return translate(key, rest)
  }
  return translate(String(first), rest.length ? rest[0] : null)
}

export function languageLabel(value) {
  const normalized = normalizeLanguage(value)
  return normalized === 'zh-CN' ? '简体中文' : 'English'
}
