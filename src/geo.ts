/**
 * Определение страны квеста-дубля.
 * Порядок: api.discordquest.com/api/regions → ссылка (cta_config.link / application.link) → язык текста.
 */

export type CountrySource = 'override' | 'regions' | 'link' | 'language' | 'state';

export interface CountryGuess {
	countries: string[];
	source: CountrySource | null;
}

/** Часовые пояса для заголовка x-discord-timezone при записи через прокси. */
export const COUNTRY_TZ: Record<string, string> = {
	US: 'America/New_York', CA: 'America/Toronto', MX: 'America/Mexico_City', BR: 'America/Sao_Paulo',
	AR: 'America/Argentina/Buenos_Aires', CL: 'America/Santiago', CO: 'America/Bogota', PE: 'America/Lima',
	GB: 'Europe/London', IE: 'Europe/Dublin', DE: 'Europe/Berlin', AT: 'Europe/Vienna', CH: 'Europe/Zurich',
	FR: 'Europe/Paris', BE: 'Europe/Brussels', NL: 'Europe/Amsterdam', LU: 'Europe/Luxembourg',
	IT: 'Europe/Rome', ES: 'Europe/Madrid', PT: 'Europe/Lisbon', DK: 'Europe/Copenhagen',
	SE: 'Europe/Stockholm', NO: 'Europe/Oslo', FI: 'Europe/Helsinki', PL: 'Europe/Warsaw',
	CZ: 'Europe/Prague', SK: 'Europe/Bratislava', HU: 'Europe/Budapest', RO: 'Europe/Bucharest',
	GR: 'Europe/Athens', TR: 'Europe/Istanbul', UA: 'Europe/Kyiv', SA: 'Asia/Riyadh', AE: 'Asia/Dubai',
	IN: 'Asia/Kolkata', TH: 'Asia/Bangkok', VN: 'Asia/Ho_Chi_Minh', ID: 'Asia/Jakarta', PH: 'Asia/Manila',
	SG: 'Asia/Singapore', MY: 'Asia/Kuala_Lumpur', HK: 'Asia/Hong_Kong', TW: 'Asia/Taipei', CN: 'Asia/Shanghai',
	JP: 'Asia/Tokyo', KR: 'Asia/Seoul', AU: 'Australia/Sydney', NZ: 'Pacific/Auckland',
};

/** Язык → страны, где этот язык основной (первая — самая вероятная). */
const LANG_COUNTRIES: Record<string, string[]> = {
	de: ['DE', 'AT', 'CH'],
	fr: ['FR', 'BE', 'CA', 'CH'],
	es: ['ES', 'MX', 'AR', 'CL', 'CO'],
	it: ['IT'],
	pt: ['BR', 'PT'],
	nl: ['NL', 'BE'],
	pl: ['PL'],
	tr: ['TR'],
	sv: ['SE', 'DK', 'NO'],
	da: ['DK', 'NO', 'SE'],
	no: ['NO', 'DK', 'SE'],
	nb: ['NO', 'DK', 'SE'],
	fi: ['FI'],
	cs: ['CZ'],
	sk: ['SK'],
	hu: ['HU'],
	ro: ['RO'],
	el: ['GR'],
	id: ['ID'],
	vi: ['VN'],
	th: ['TH'],
	ja: ['JP'],
	ko: ['KR'],
	zh: ['TW', 'HK'],
	ar: ['SA', 'AE'],
};

/** Национальные домены. Generic-домены (.com/.gg/.io/.me/.co/.tv …) специально не включены. */
const TLD_COUNTRY: Record<string, string> = {
	de: 'DE', at: 'AT', ch: 'CH', fr: 'FR', be: 'BE', nl: 'NL', it: 'IT', es: 'ES', pt: 'PT',
	dk: 'DK', se: 'SE', no: 'NO', fi: 'FI', pl: 'PL', cz: 'CZ', sk: 'SK', hu: 'HU', ro: 'RO',
	gr: 'GR', tr: 'TR', ie: 'IE', uk: 'GB', jp: 'JP', kr: 'KR', tw: 'TW', hk: 'HK', sg: 'SG',
	th: 'TH', vn: 'VN', ph: 'PH', in: 'IN', au: 'AU', nz: 'NZ', ca: 'CA', br: 'BR', mx: 'MX',
	ar: 'AR', cl: 'CL', pe: 'PE', sa: 'SA', ae: 'AE', cn: 'CN', id: 'ID', my: 'MY', lu: 'LU',
};

const STOPWORDS: Record<string, string[]> = {
	en: ['the', 'and', 'to', 'your', 'for', 'with', 'earn', 'play', 'watch', 'win', 'get', 'claim', 'of', 'in', 'on', 'now'],
	de: ['und', 'der', 'die', 'das', 'mit', 'für', 'dein', 'deine', 'dir', 'dich', 'zu', 'ein', 'eine', 'im', 'ist', 'den', 'auf', 'sichere', 'verdiene', 'erhalte', 'spiele', 'finde', 'jetzt', 'beweise'],
	fr: ['et', 'le', 'la', 'les', 'des', 'pour', 'ton', 'ta', 'tes', 'avec', 'du', 'un', 'une', 'dans', 'gagne', 'obtiens', 'joue', 'gagner', 'vos', 'votre', 'au', 'aux'],
	es: ['y', 'el', 'la', 'los', 'las', 'para', 'tu', 'con', 'del', 'un', 'una', 'en', 'gana', 'consigue', 'juega', 'por', 'ganar', 'obtén', 'encuentra'],
	it: ['e', 'il', 'la', 'gli', 'le', 'per', 'tuo', 'tua', 'con', 'del', 'un', 'una', 'nel', 'vinci', 'ottieni', 'gioca', 'di', 'trova', 'vincere', 'prove', 'della'],
	pt: ['e', 'o', 'os', 'para', 'seu', 'sua', 'com', 'da', 'um', 'uma', 'ganhe', 'jogue', 'receba', 'ganhar', 'você', 'jogar', 'assista'],
	nl: ['en', 'de', 'het', 'een', 'voor', 'je', 'jouw', 'met', 'van', 'om', 'verdien', 'speel', 'te', 'verdienen', 'probeer', 'betreed'],
	pl: ['dla', 'twój', 'twoje', 'zdobądź', 'graj', 'się', 'aby', 'odbierz', 'jak', 'oraz', 'nagrodę'],
	tr: ['ve', 'bir', 'için', 'ile', 'kazan', 'oyna', 'kazanmak'],
	sv: ['och', 'för', 'med', 'din', 'ditt', 'att', 'ett', 'tjäna', 'spela', 'på'],
	da: ['og', 'med', 'din', 'dit', 'et', 'tjen', 'spil', 'på', 'smid', 'ringen', 'optjen'],
	no: ['og', 'med', 'din', 'ditt', 'å', 'et', 'tjen', 'spill', 'på'],
	fi: ['ja', 'sinun', 'pelaa', 'ansaitse', 'saat'],
	cs: ['tvůj', 'získej', 'hraj', 'jako', 'odměnu'],
	id: ['dan', 'untuk', 'dengan', 'kamu', 'dapatkan', 'mainkan', 'di', 'yang'],
	vi: ['và', 'cho', 'với', 'của', 'bạn', 'nhận', 'chơi'],
};

const DIACRITIC_HINTS: Array<[RegExp, string, number]> = [
	[/ß/, 'de', 3], [/[äöü]/, 'de', 1], [/[ñ¿¡]/, 'es', 3], [/[çêèë]/, 'fr', 1], [/[ãõ]/, 'pt', 3],
	[/[ąęłśźżń]/, 'pl', 3], [/[ığş]/, 'tr', 3], [/å/, 'sv', 1], [/[øæ]/, 'da', 2], [/[řůě]/, 'cs', 3],
	[/[őű]/, 'hu', 3], [/[đươạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/, 'vi', 3],
];

export function normalizeCountry(code?: string | null): string | null {
	if (!code || typeof code !== 'string') return null;
	const c = code.trim().toUpperCase();
	if (c === 'UK') return 'GB';
	return /^[A-Z]{2}$/.test(c) ? c : null;
}

const uniq = (list: (string | null | undefined)[]) =>
	Array.from(new Set(list.filter((x): x is string => !!x)));

/** Достаёт строку локали вида de, de-DE, es_mx, pt-br. */
function parseLocale(raw?: string | null): { lang?: string; country?: string } {
	if (!raw) return {};
	const m = raw.trim().toLowerCase().match(/^([a-z]{2})(?:[-_]([a-z]{2}))?$/);
	if (!m) return {};
	return { lang: m[1], country: m[2] ? normalizeCountry(m[2]) ?? undefined : undefined };
}

/** Страна по ссылке: домен страны, локаль в пути или в query. */
export function countriesFromUrl(raw?: string | null): { strong: string[]; weak: string[] } {
	const strong: string[] = [];
	const weak: string[] = [];
	if (!raw) return { strong, weak };
	let url: URL;
	try {
		url = new URL(raw.trim());
	} catch {
		return { strong, weak };
	}
	const host = url.hostname.toLowerCase();
	if (/(^|\.)discord\.(com|gg)$/.test(host)) return { strong, weak };

	const parts = host.split('.');
	const tld = parts[parts.length - 1];
	const sld = parts[parts.length - 2];
	if (TLD_COUNTRY[tld]) strong.push(TLD_COUNTRY[tld]);
	else if (tld === 'co' && sld === 'com') strong.push('CO');
	// поддомены вида de.example.com / mx.example.com
	if (parts.length > 2) {
		const sub = parseLocale(parts[0]);
		if (sub.country) strong.push(sub.country);
		else if (parts[0].length === 2 && TLD_COUNTRY[parts[0]] && parts[0] !== 'id') weak.push(TLD_COUNTRY[parts[0]]);
	}

	// локаль в пути: /de/, /es-mx/, /pt_br/
	for (const seg of url.pathname.split('/').filter(Boolean).slice(0, 3)) {
		const loc = parseLocale(seg);
		if (loc.country) strong.push(loc.country);
		else if (loc.lang && LANG_COUNTRIES[loc.lang]) weak.push(...LANG_COUNTRIES[loc.lang]);
	}

	// локаль в query
	for (const key of ['gl', 'country', 'region', 'cc', 'market']) {
		const v = url.searchParams.get(key);
		const c = normalizeCountry(v);
		if (c) strong.push(c);
	}
	for (const key of ['locale', 'lang', 'hl', 'language']) {
		const loc = parseLocale(url.searchParams.get(key));
		if (loc.country) strong.push(loc.country);
		else if (loc.lang && LANG_COUNTRIES[loc.lang]) weak.push(...LANG_COUNTRIES[loc.lang]);
	}
	return { strong: uniq(strong), weak: uniq(weak) };
}

/** Определяет язык текста. Английский/неизвестный → null. */
export function detectLanguage(text: string): string | null {
	if (!text) return null;
	if (/[\uac00-\ud7af]/.test(text)) return 'ko';
	if (/[\u3040-\u30ff]/.test(text)) return 'ja';
	if (/[\u0e00-\u0e7f]/.test(text)) return 'th';
	if (/[\u4e00-\u9fff]/.test(text)) return 'zh';
	if (/[\u0600-\u06ff]/.test(text)) return 'ar';
	if (/[\u0370-\u03ff]/.test(text)) return 'el';

	const lower = text.toLowerCase();
	const tokens = lower.split(/[\s.,!?:;"'`()[\]{}«»“”„…\-–—/\\|+*=_#@&%$^~<>0-9’‘]+/).filter(Boolean);
	const score: Record<string, number> = {};
	for (const [lang, words] of Object.entries(STOPWORDS)) {
		const set = new Set(words);
		score[lang] = tokens.reduce((n, t) => n + (set.has(t) ? 1 : 0), 0);
	}
	for (const [re, lang, w] of DIACRITIC_HINTS) {
		if (re.test(lower)) score[lang] = (score[lang] ?? 0) + w;
	}
	const ranked = Object.entries(score).sort((a, b) => b[1] - a[1]);
	const [best, second] = ranked;
	if (!best || best[1] < 2) return null;
	if (second && best[1] - second[1] < 1) return null; // слишком неоднозначно
	return best[0] === 'en' ? null : best[0];
}

/** Собирает все тексты квеста: название, описание задач, награды, видео. */
export function collectQuestText(config: any): string {
	const out: string[] = [];
	const KEYS = /^(quest_name|game_title|task_description|description|title|name|name_with_article|video_title|video_end_cta_title|video_end_cta_subtitle|button_label)$/;
	const walk = (v: any, key = '', depth = 0) => {
		if (depth > 8 || v == null) return;
		if (typeof v === 'string') {
			if (KEYS.test(key)) out.push(v);
			return;
		}
		if (Array.isArray(v)) return v.forEach((x) => walk(x, key, depth + 1));
		if (typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, k, depth + 1);
	};
	walk(config?.messages);
	walk(config?.task_config_v2);
	walk(config?.task_config);
	walk(config?.rewards_config);
	walk(config?.video_metadata?.messages);
	walk(config?.cta_config);
	return out.join(' \n ');
}

export interface RegionInfo {
	include: string[];
	isGlobal: boolean;
}

/** Парсит ответ api.discordquest.com/api/regions в Map(questId → страны). */
export function parseRegions(raw: unknown): Map<string, RegionInfo> {
	const map = new Map<string, RegionInfo>();
	const list: any[] = Array.isArray(raw)
		? raw
		: raw && typeof raw === 'object' && Array.isArray((raw as any).quests)
			? (raw as any).quests
			: [];
	for (const entry of list) {
		const id = entry?.quest_id ?? entry?.id;
		if (!id) continue;
		const regions = entry.regions;
		const includeRaw: unknown[] = Array.isArray(regions)
			? regions
			: Array.isArray(regions?.include)
				? regions.include
				: [];
		const include = uniq(includeRaw.map((x) => normalizeCountry(typeof x === 'string' ? x : null)));
		const info: RegionInfo = { include, isGlobal: entry.is_global !== false && include.length === 0 };
		map.set(String(id), info);
		if (entry.replacement_id) map.set(String(entry.replacement_id), info);
	}
	return map;
}

/** Итоговый список стран-кандидатов для квеста. */
export function guessCountries(
	questId: string,
	config: any,
	regions: Map<string, RegionInfo>,
	overrides: Record<string, string | string[]> = {},
): CountryGuess {
	const ov = overrides[questId];
	if (ov) {
		const list = uniq((Array.isArray(ov) ? ov : [ov]).map(normalizeCountry));
		if (list.length) return { countries: list, source: 'override' };
	}

	const reg = regions.get(questId);
	if (reg && reg.include.length) return { countries: reg.include, source: 'regions' };

	const links = [config?.cta_config?.link, config?.application?.link];
	const fromLinks = links.map(countriesFromUrl);
	const strong = uniq(fromLinks.flatMap((x) => x.strong));
	const weakLink = uniq(fromLinks.flatMap((x) => x.weak));

	const lang = detectLanguage(collectQuestText(config));
	const langCountries = lang ? LANG_COUNTRIES[lang] ?? [] : [];

	if (strong.length) {
		// если язык текста подтверждает страну из ссылки — она первая
		const both = strong.filter((c) => langCountries.includes(c));
		// если язык явно другой (польский текст, а ссылка .be) — верим языку
		const head = both.length ? both : langCountries;
		return { countries: uniq([...head, ...strong, ...langCountries, ...weakLink]), source: both.length || !langCountries.length ? 'link' : 'language' };
	}
	if (langCountries.length) {
		// если в ссылке есть язык (roblox.com/es/) — он уточняет порядок
		const ordered = weakLink.length ? uniq([...weakLink.filter((c) => langCountries.includes(c)), ...langCountries]) : langCountries;
		return { countries: ordered, source: 'language' };
	}
	if (weakLink.length) return { countries: weakLink, source: 'link' };
	return { countries: [], source: null };
}
