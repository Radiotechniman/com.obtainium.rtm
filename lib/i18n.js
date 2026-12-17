'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_LANG = 'en';

/**
 * Recursively merge fallback and target plain objects so missing keys
 * in a non-English locale automatically fall back to English.
 *
 * @param {Record<string, any>} fallback
 * @param {Record<string, any>} target
 * @returns {Record<string, any>}
 */
function deepMergeWithFallback(fallback, target) {
  if (!fallback || typeof fallback !== 'object') {
    return target;
  }
  const result = { ...fallback };
  if (!target || typeof target !== 'object') {
    return result;
  }
  for (const [key, value] of Object.entries(target)) {
    if (
      value !== null
      && typeof value === 'object'
      && !Array.isArray(value)
      && fallback[key] !== null
      && typeof fallback[key] === 'object'
      && !Array.isArray(fallback[key])
    ) {
      result[key] = deepMergeWithFallback(fallback[key], value);
    } else if (value !== undefined && value !== null && value !== '') {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Resolve a dot-separated key path in an object.
 *
 * @param {Record<string, any>} obj
 * @param {string} keyPath
 * @returns {string|undefined}
 */
function resolvePath(obj, keyPath) {
  if (!obj || typeof keyPath !== 'string') return undefined;
  const parts = keyPath.split('.');
  let current = obj;
  for (const part of parts) {
    if (current === null || typeof current !== 'object' || !(part in current)) {
      return undefined;
    }
    current = current[part];
  }
  return typeof current === 'string' ? current : undefined;
}

/**
 * Interpolate `__param__` placeholders in a localized string.
 *
 * @param {string} template
 * @param {Record<string, string|number>} [params]
 * @returns {string}
 */
function interpolate(template, params) {
  if (!params || typeof template !== 'string') return template;
  return template.replace(/__([a-zA-Z0-9_]+)__/g, (match, name) => {
    if (Object.prototype.hasOwnProperty.call(params, name) && params[name] !== undefined && params[name] !== null) {
      return String(params[name]);
    }
    return match;
  });
}

class I18n {
  /**
   * @param {string} [localesDir]
   * @param {string} [defaultLang]
   */
  constructor(localesDir = path.join(__dirname, '..', 'locales'), defaultLang = DEFAULT_LANG) {
    this.localesDir = localesDir;
    this.defaultLang = defaultLang;
    this.cache = new Map();
    this.reload();
  }

  /**
   * Load or reload all JSON locale files from the locales directory.
   */
  reload() {
    this.cache.clear();
    if (!fs.existsSync(this.localesDir)) return;
    const files = fs.readdirSync(this.localesDir).filter((f) => f.endsWith('.json'));
    for (const file of files) {
      const lang = path.basename(file, '.json').toLowerCase();
      try {
        const raw = fs.readFileSync(path.join(this.localesDir, file), 'utf8');
        this.cache.set(lang, JSON.parse(raw));
      } catch (err) {
        // Ignore malformed locale files while keeping fallback intact
      }
    }
  }

  /**
   * Normalize language code (e.g. 'nl-NL' -> 'nl').
   *
   * @param {string} [lang]
   * @returns {string}
   */
  normalizeLang(lang) {
    if (!lang || typeof lang !== 'string') return this.defaultLang;
    const clean = lang.trim().toLowerCase();
    if (this.cache.has(clean)) return clean;
    const primary = clean.split(/[-_]/)[0];
    if (this.cache.has(primary)) return primary;
    return this.defaultLang;
  }

  /**
   * Return sorted list of available locale codes.
   *
   * @returns {string[]}
   */
  listLanguages() {
    return Array.from(this.cache.keys()).sort();
  }

  /**
   * Return full translation dictionary for a language, merged with English fallback.
   *
   * @param {string} [lang]
   * @returns {Record<string, any>}
   */
  getTranslations(lang) {
    const fallback = this.cache.get(this.defaultLang) || {};
    const normalized = this.normalizeLang(lang);
    if (normalized === this.defaultLang) {
      return deepMergeWithFallback(fallback, {});
    }
    const target = this.cache.get(normalized) || {};
    return deepMergeWithFallback(fallback, target);
  }

  /**
   * Translate a key with optional interpolation parameters and automatic fallback to English.
   *
   * @param {string} key
   * @param {Record<string, string|number>} [params]
   * @param {string} [lang]
   * @returns {string}
   */
  t(key, params = {}, lang = this.defaultLang) {
    const normalized = this.normalizeLang(lang);
    const primaryDict = this.cache.get(normalized);
    const fallbackDict = this.cache.get(this.defaultLang);

    const template = resolvePath(primaryDict, key)
      ?? resolvePath(fallbackDict, key)
      ?? key;

    return interpolate(template, params);
  }

  /**
   * Create a bound translator for a specific language.
   *
   * @param {string} lang
   * @returns {(key: string, params?: Record<string, string|number>) => string}
   */
  forLanguage(lang) {
    const normalized = this.normalizeLang(lang);
    return (key, params = {}) => this.t(key, params, normalized);
  }
}

const defaultI18n = new I18n();

module.exports = {
  I18n,
  i18n: defaultI18n,
  t: (key, params, lang) => defaultI18n.t(key, params, lang),
  deepMergeWithFallback,
  interpolate,
};
