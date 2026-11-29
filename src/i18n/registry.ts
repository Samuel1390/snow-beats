import { es } from './locales/es';
import { en } from './locales/en';
import {
    LanguageCode,
    LanguageMeta,
    TranslationDictionary,
    TranslationKey,
    TranslationParams,
} from './types';

export const DEFAULT_LANGUAGE: LanguageCode = 'es';

// Registro central escalable de idiomas disponibles en la UI
export const SUPPORTED_LANGUAGES: readonly LanguageMeta[] = [
    {
        code: 'es',
        nativeName: 'Español',
        englishName: 'Spanish',
        localeTag: 'es-ES',
    },
    {
        code: 'en',
        nativeName: 'English',
        englishName: 'English',
        localeTag: 'en-US',
    },
] as const;

export const LOCALES: Record<LanguageCode, TranslationDictionary> = {
    es,
    en,
};

export function isSupportedLanguage(code: string | null | undefined): code is LanguageCode {
    if (!code) return false;
    return Object.prototype.hasOwnProperty.call(LOCALES, code);
}

export function getLanguageMeta(code: LanguageCode): LanguageMeta {
    return SUPPORTED_LANGUAGES.find((item) => item.code === code) ?? SUPPORTED_LANGUAGES[0];
}

// Traduce una clave con interpolación segura {{param}} y respaldo automático al idioma por defecto
export function translate(
    language: LanguageCode,
    key: TranslationKey,
    params?: TranslationParams
): string {
    const dict = LOCALES[language] ?? LOCALES[DEFAULT_LANGUAGE];
    let text = dict[key] ?? LOCALES[DEFAULT_LANGUAGE][key] ?? key;

    if (params) {
        for (const [paramKey, paramValue] of Object.entries(params)) {
            text = text.replace(new RegExp(`\\{\\{${paramKey}\\}\\}`, 'g'), String(paramValue));
        }
    }
    return text;
}

// Alfabetos escalables por idioma para la píldora de indexación rápida
const LANGUAGE_ALPHABETS: Record<LanguageCode, readonly string[]> = {
    es: [
        '#', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M',
        'N', 'Ñ', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z',
    ],
    en: [
        '#', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M',
        'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z',
    ],
};

const MONTH_NAMES: Record<LanguageCode, readonly string[]> = {
    es: [
        'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
        'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
    ],
    en: [
        'January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December',
    ],
};

const SHORT_MONTH_NAMES: Record<LanguageCode, readonly string[]> = {
    es: ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'],
    en: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
};

export function getLanguageAlphabet(language: LanguageCode): readonly string[] {
    return LANGUAGE_ALPHABETS[language] ?? LANGUAGE_ALPHABETS[DEFAULT_LANGUAGE];
}

// Mapa estático O(1) de letras latinas acentuadas a ASCII base (sin regex ni String.normalize('NFD') en bucles)
const LATIN_BASE_MAP: Record<number, string> = {
    // À-Æ / à-æ
    192: 'a', 193: 'a', 194: 'a', 195: 'a', 196: 'a', 197: 'a',
    224: 'a', 225: 'a', 226: 'a', 227: 'a', 228: 'a', 229: 'a',
    // Ç / ç
    199: 'c', 231: 'c',
    // È-Ë / è-ë
    200: 'e', 201: 'e', 202: 'e', 203: 'e',
    232: 'e', 233: 'e', 234: 'e', 235: 'e',
    // Ì-Ï / ì-ï
    204: 'i', 205: 'i', 206: 'i', 207: 'i',
    236: 'i', 237: 'i', 238: 'i', 239: 'i',
    // Ò-Ö / ò-ö
    210: 'o', 211: 'o', 212: 'o', 213: 'o', 214: 'o', 216: 'o',
    242: 'o', 243: 'o', 244: 'o', 245: 'o', 246: 'o', 248: 'o',
    // Ù-Ü / ù-ü
    217: 'u', 218: 'u', 219: 'u', 220: 'u',
    249: 'u', 250: 'u', 251: 'u', 252: 'u',
    // Ý / ý / ÿ
    221: 'y', 253: 'y', 255: 'y',
};

const UNKNOWN_DATE_LABEL: Record<LanguageCode, string> = {
    es: 'Sin fecha',
    en: 'Unknown date',
};

// Genera una clave de ordenamiento ultrarrápida (0ms en Hermes vs segundos con localeCompare/Intl.Collator)
// En español (keepEnye=true), 'ñ'/'Ñ' mapea a 'n~' para ordenar estrictamente entre 'n' y 'o'
export function buildFastSortKey(rawText: string, language: LanguageCode): string {
    if (!rawText) return '';
    const keepEnye = language === 'es';
    const len = Math.min(rawText.length, 40);
    let start = 0;
    while (start < len && rawText.charCodeAt(start) <= 32) start++;
    if (start >= len) return '';

    let out = '';
    for (let i = start; i < len; i++) {
        const c = rawText.charCodeAt(i);
        if (c >= 97 && c <= 122) {
            out += rawText[i];
        } else if (c >= 65 && c <= 90) {
            out += String.fromCharCode(c + 32);
        } else if (c >= 48 && c <= 57) {
            out += rawText[i];
        } else if (c === 209 || c === 241) {
            // Ñ / ñ: 'n~' ordena después de 'nz' y antes de 'o' en comparación lexicográfica directa
            out += keepEnye ? 'n~' : 'n';
        } else {
            const mapped = LATIN_BASE_MAP[c];
            if (mapped) {
                out += mapped;
            } else if (c === 32) {
                out += ' ';
            } else {
                out += rawText[i].toLowerCase();
            }
        }
    }
    return out;
}

// Extrae la letra de índice en O(1) respetando el alfabeto del idioma actual (ej. Ñ propia en Español)
export function getTrackIndexLetter(rawText: string, language: LanguageCode): string {
    if (!rawText) return '#';
    const len = rawText.length;
    let i = 0;
    while (i < len && rawText.charCodeAt(i) <= 32) i++;
    if (i >= len) return '#';

    const c = rawText.charCodeAt(i);
    if (c >= 65 && c <= 90) return rawText[i];
    if (c >= 97 && c <= 122) return String.fromCharCode(c - 32);
    if (c === 209 || c === 241) {
        return language === 'es' ? 'Ñ' : 'N';
    }
    const mapped = LATIN_BASE_MAP[c];
    if (mapped) {
        return String.fromCharCode(mapped.charCodeAt(0) - 32);
    }
    return '#';
}

export function normalizeTrackTimestampMs(rawTimestamp: number): number {
    if (!rawTimestamp || !Number.isFinite(rawTimestamp) || rawTimestamp <= 0) return 0;
    // Algunos escáneres entregan segundos UNIX en lugar de milisegundos
    return rawTimestamp < 10_000_000_000 ? rawTimestamp * 1000 : rawTimestamp;
}

export function getTrackMonthBucket(
    rawTimestamp: number,
    language: LanguageCode
): { key: string; label: string; shortLabel: string } {
    const tsMs = normalizeTrackTimestampMs(rawTimestamp);
    if (tsMs <= 0) {
        return {
            key: 'unknown',
            label: UNKNOWN_DATE_LABEL[language] ?? UNKNOWN_DATE_LABEL[DEFAULT_LANGUAGE],
            shortLabel: '—',
        };
    }

    const d = new Date(tsMs);
    const year = d.getFullYear();
    if (year !== year) {
        return {
            key: 'unknown',
            label: UNKNOWN_DATE_LABEL[language] ?? UNKNOWN_DATE_LABEL[DEFAULT_LANGUAGE],
            shortLabel: '—',
        };
    }

    const monthIdx = d.getMonth();
    const months = MONTH_NAMES[language] ?? MONTH_NAMES[DEFAULT_LANGUAGE];
    const shortMonths = SHORT_MONTH_NAMES[language] ?? SHORT_MONTH_NAMES[DEFAULT_LANGUAGE];

    return {
        key: `${year}-${monthIdx < 9 ? '0' : ''}${monthIdx + 1}`,
        label: `${months[monthIdx]} ${year}`,
        shortLabel: shortMonths[monthIdx],
    };
}


