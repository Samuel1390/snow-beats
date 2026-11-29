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

// Extrae la letra de índice respetando el alfabeto del idioma actual (ej. Ñ propia en Español)
export function getTrackIndexLetter(rawText: string, language: LanguageCode): string {
    const trimmed = (rawText || '').trim();
    if (!trimmed) return '#';

    const alphabet = getLanguageAlphabet(language);
    const firstChar = trimmed.charAt(0);

    // En español la Ñ conserva su propia posición entre N y O
    if (alphabet.includes('Ñ') && (firstChar === 'Ñ' || firstChar === 'ñ')) {
        return 'Ñ';
    }
    if (alphabet.includes('Ñ') && trimmed.normalize('NFD').startsWith('N\u0303')) {
        return 'Ñ';
    }
    if (alphabet.includes('Ñ') && trimmed.normalize('NFD').startsWith('n\u0303')) {
        return 'Ñ';
    }

    const folded = firstChar
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toUpperCase();

    if (folded.length === 1 && alphabet.includes(folded) && folded !== '#') {
        return folded;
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
        const unknown = translate(language, 'songs.unknownDate');
        return { key: 'unknown', label: unknown, shortLabel: '—' };
    }

    const d = new Date(tsMs);
    if (Number.isNaN(d.getTime())) {
        const unknown = translate(language, 'songs.unknownDate');
        return { key: 'unknown', label: unknown, shortLabel: '—' };
    }

    const year = d.getFullYear();
    const monthIdx = d.getMonth();
    const months = MONTH_NAMES[language] ?? MONTH_NAMES[DEFAULT_LANGUAGE];
    const shortMonths = SHORT_MONTH_NAMES[language] ?? SHORT_MONTH_NAMES[DEFAULT_LANGUAGE];
    const mm = String(monthIdx + 1).padStart(2, '0');

    return {
        key: `${year}-${mm}`,
        label: `${months[monthIdx]} ${year}`,
        shortLabel: shortMonths[monthIdx],
    };
}

