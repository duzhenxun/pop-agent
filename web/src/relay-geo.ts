/**
 * 公网中继地区 / 机房显示格式化工具：
 *   - `country`（ISO 3166-1 alpha-2，如 `CN` / `HK` / `US`）→ 本地化国家/地区名；
 *   - `colo`（Cloudflare 3 位 IATA 机房码，如 `HKG` / `SIN` / `SEA`）→ 机房所在国家与城市。
 */
import type { Language } from "./language.ts";

type ColoEntry = {
	country: string;
	cityZh: string;
	cityEn: string;
};

/** 常见 Cloudflare 边缘机房 IATA → 所属国家码与城市名（未命中时优雅回退原机房码） */
const CF_COLO_MAP: Record<string, ColoEntry> = {
	// 亚太 / 东亚 / 东南亚
	HKG: { country: "HK", cityZh: "香港", cityEn: "Hong Kong" },
	MFM: { country: "MO", cityZh: "澳门", cityEn: "Macau" },
	TPE: { country: "TW", cityZh: "台北", cityEn: "Taipei" },
	KHH: { country: "TW", cityZh: "高雄", cityEn: "Kaohsiung" },
	SIN: { country: "SG", cityZh: "新加坡", cityEn: "Singapore" },
	NRT: { country: "JP", cityZh: "东京", cityEn: "Tokyo" },
	HND: { country: "JP", cityZh: "东京", cityEn: "Tokyo" },
	KIX: { country: "JP", cityZh: "大阪", cityEn: "Osaka" },
	FUK: { country: "JP", cityZh: "福冈", cityEn: "Fukuoka" },
	OKA: { country: "JP", cityZh: "冲绳", cityEn: "Okinawa" },
	ICN: { country: "KR", cityZh: "首尔", cityEn: "Seoul" },
	KUL: { country: "MY", cityZh: "吉隆坡", cityEn: "Kuala Lumpur" },
	JHB: { country: "MY", cityZh: "新山", cityEn: "Johor Bahru" },
	BKK: { country: "TH", cityZh: "曼谷", cityEn: "Bangkok" },
	CNX: { country: "TH", cityZh: "清迈", cityEn: "Chiang Mai" },
	SGN: { country: "VN", cityZh: "胡志明市", cityEn: "Ho Chi Minh City" },
	HAN: { country: "VN", cityZh: "河内", cityEn: "Hanoi" },
	DAD: { country: "VN", cityZh: "岘港", cityEn: "Da Nang" },
	MNL: { country: "PH", cityZh: "马尼拉", cityEn: "Manila" },
	CEB: { country: "PH", cityZh: "宿务", cityEn: "Cebu" },
	CGK: { country: "ID", cityZh: "雅加达", cityEn: "Jakarta" },
	DPS: { country: "ID", cityZh: "巴厘岛", cityEn: "Denpasar" },
	PNH: { country: "KH", cityZh: "金边", cityEn: "Phnom Penh" },
	BWN: { country: "BN", cityZh: "斯里巴加湾", cityEn: "Bandar Seri Begawan" },
	SYD: { country: "AU", cityZh: "悉尼", cityEn: "Sydney" },
	MEL: { country: "AU", cityZh: "墨尔本", cityEn: "Melbourne" },
	BNE: { country: "AU", cityZh: "布里斯班", cityEn: "Brisbane" },
	PER: { country: "AU", cityZh: "珀斯", cityEn: "Perth" },
	ADL: { country: "AU", cityZh: "阿德莱德", cityEn: "Adelaide" },
	AKL: { country: "NZ", cityZh: "奥克兰", cityEn: "Auckland" },
	DEL: { country: "IN", cityZh: "新德里", cityEn: "New Delhi" },
	BOM: { country: "IN", cityZh: "孟买", cityEn: "Mumbai" },
	MAA: { country: "IN", cityZh: "钦奈", cityEn: "Chennai" },
	BLR: { country: "IN", cityZh: "班加罗尔", cityEn: "Bengaluru" },
	HYD: { country: "IN", cityZh: "海得拉巴", cityEn: "Hyderabad" },
	CCU: { country: "IN", cityZh: "加尔各答", cityEn: "Kolkata" },
	PVG: { country: "CN", cityZh: "上海", cityEn: "Shanghai" },
	SHA: { country: "CN", cityZh: "上海", cityEn: "Shanghai" },
	PEK: { country: "CN", cityZh: "北京", cityEn: "Beijing" },
	CAN: { country: "CN", cityZh: "广州", cityEn: "Guangzhou" },
	SZX: { country: "CN", cityZh: "深圳", cityEn: "Shenzhen" },
	CTU: { country: "CN", cityZh: "成都", cityEn: "Chengdu" },
	WUH: { country: "CN", cityZh: "武汉", cityEn: "Wuhan" },
	XIY: { country: "CN", cityZh: "西安", cityEn: "Xi'an" },
	CKG: { country: "CN", cityZh: "重庆", cityEn: "Chongqing" },
	HGH: { country: "CN", cityZh: "杭州", cityEn: "Hangzhou" },
	NKG: { country: "CN", cityZh: "南京", cityEn: "Nanjing" },
	TAO: { country: "CN", cityZh: "青岛", cityEn: "Qingdao" },
	TSN: { country: "CN", cityZh: "天津", cityEn: "Tianjin" },
	DLC: { country: "CN", cityZh: "大连", cityEn: "Dalian" },
	// 北美
	SEA: { country: "US", cityZh: "西雅图", cityEn: "Seattle" },
	SJC: { country: "US", cityZh: "圣何塞", cityEn: "San Jose" },
	SFO: { country: "US", cityZh: "旧金山", cityEn: "San Francisco" },
	LAX: { country: "US", cityZh: "洛杉矶", cityEn: "Los Angeles" },
	SAN: { country: "US", cityZh: "圣地亚哥", cityEn: "San Diego" },
	PDX: { country: "US", cityZh: "波特兰", cityEn: "Portland" },
	LAS: { country: "US", cityZh: "拉斯维加斯", cityEn: "Las Vegas" },
	PHX: { country: "US", cityZh: "菲尼克斯", cityEn: "Phoenix" },
	SLC: { country: "US", cityZh: "盐湖城", cityEn: "Salt Lake City" },
	DEN: { country: "US", cityZh: "丹佛", cityEn: "Denver" },
	DFW: { country: "US", cityZh: "达拉斯", cityEn: "Dallas" },
	IAH: { country: "US", cityZh: "休斯敦", cityEn: "Houston" },
	AUS: { country: "US", cityZh: "奥斯汀", cityEn: "Austin" },
	ORD: { country: "US", cityZh: "芝加哥", cityEn: "Chicago" },
	MSP: { country: "US", cityZh: "明尼阿波利斯", cityEn: "Minneapolis" },
	DTW: { country: "US", cityZh: "底特律", cityEn: "Detroit" },
	ATL: { country: "US", cityZh: "亚特兰大", cityEn: "Atlanta" },
	MIA: { country: "US", cityZh: "迈阿密", cityEn: "Miami" },
	TPA: { country: "US", cityZh: "坦帕", cityEn: "Tampa" },
	CLT: { country: "US", cityZh: "夏洛特", cityEn: "Charlotte" },
	IAD: { country: "US", cityZh: "阿什本", cityEn: "Ashburn" },
	EWR: { country: "US", cityZh: "纽瓦克", cityEn: "Newark" },
	JFK: { country: "US", cityZh: "纽约", cityEn: "New York" },
	BOS: { country: "US", cityZh: "波士顿", cityEn: "Boston" },
	PHL: { country: "US", cityZh: "费城", cityEn: "Philadelphia" },
	HNL: { country: "US", cityZh: "檀香山", cityEn: "Honolulu" },
	YVR: { country: "CA", cityZh: "温哥华", cityEn: "Vancouver" },
	YYZ: { country: "CA", cityZh: "多伦多", cityEn: "Toronto" },
	YUL: { country: "CA", cityZh: "蒙特利尔", cityEn: "Montreal" },
	YYC: { country: "CA", cityZh: "卡尔加里", cityEn: "Calgary" },
	MEX: { country: "MX", cityZh: "墨西哥城", cityEn: "Mexico City" },
	QRO: { country: "MX", cityZh: "克雷塔罗", cityEn: "Queretaro" },
	// 欧洲
	LHR: { country: "GB", cityZh: "伦敦", cityEn: "London" },
	MAN: { country: "GB", cityZh: "曼彻斯特", cityEn: "Manchester" },
	EDI: { country: "GB", cityZh: "爱丁堡", cityEn: "Edinburgh" },
	FRA: { country: "DE", cityZh: "法兰克福", cityEn: "Frankfurt" },
	MUC: { country: "DE", cityZh: "慕尼黑", cityEn: "Munich" },
	DUS: { country: "DE", cityZh: "杜塞尔多夫", cityEn: "Dusseldorf" },
	HAM: { country: "DE", cityZh: "汉堡", cityEn: "Hamburg" },
	TXL: { country: "DE", cityZh: "柏林", cityEn: "Berlin" },
	BER: { country: "DE", cityZh: "柏林", cityEn: "Berlin" },
	AMS: { country: "NL", cityZh: "阿姆斯特丹", cityEn: "Amsterdam" },
	CDG: { country: "FR", cityZh: "巴黎", cityEn: "Paris" },
	MRS: { country: "FR", cityZh: "马赛", cityEn: "Marseille" },
	LYS: { country: "FR", cityZh: "里昂", cityEn: "Lyon" },
	MAD: { country: "ES", cityZh: "马德里", cityEn: "Madrid" },
	BCN: { country: "ES", cityZh: "巴塞罗那", cityEn: "Barcelona" },
	MXP: { country: "IT", cityZh: "米兰", cityEn: "Milan" },
	FCO: { country: "IT", cityZh: "罗马", cityEn: "Rome" },
	ZRH: { country: "CH", cityZh: "苏黎世", cityEn: "Zurich" },
	GVA: { country: "CH", cityZh: "日内瓦", cityEn: "Geneva" },
	VIE: { country: "AT", cityZh: "维也纳", cityEn: "Vienna" },
	WAW: { country: "PL", cityZh: "华沙", cityEn: "Warsaw" },
	PRG: { country: "CZ", cityZh: "布拉格", cityEn: "Prague" },
	ARN: { country: "SE", cityZh: "斯德哥尔摩", cityEn: "Stockholm" },
	CPH: { country: "DK", cityZh: "哥本哈根", cityEn: "Copenhagen" },
	OSL: { country: "NO", cityZh: "奥斯陆", cityEn: "Oslo" },
	HEL: { country: "FI", cityZh: "赫尔辛基", cityEn: "Helsinki" },
	DUB: { country: "IE", cityZh: "都柏林", cityEn: "Dublin" },
	BRU: { country: "BE", cityZh: "布鲁塞尔", cityEn: "Brussels" },
	LIS: { country: "PT", cityZh: "里斯本", cityEn: "Lisbon" },
	ATH: { country: "GR", cityZh: "雅典", cityEn: "Athens" },
	IST: { country: "TR", cityZh: "伊斯坦布尔", cityEn: "Istanbul" },
	OTP: { country: "RO", cityZh: "布加勒斯特", cityEn: "Bucharest" },
	SOF: { country: "BG", cityZh: "索菲亚", cityEn: "Sofia" },
	BUD: { country: "HU", cityZh: "布达佩斯", cityEn: "Budapest" },
	// 中东 / 南美 / 非洲
	DXB: { country: "AE", cityZh: "迪拜", cityEn: "Dubai" },
	DOH: { country: "QA", cityZh: "多哈", cityEn: "Doha" },
	RUH: { country: "SA", cityZh: "利雅得", cityEn: "Riyadh" },
	JED: { country: "SA", cityZh: "吉达", cityEn: "Jeddah" },
	TLV: { country: "IL", cityZh: "特拉维夫", cityEn: "Tel Aviv" },
	GRU: { country: "BR", cityZh: "圣保罗", cityEn: "Sao Paulo" },
	GIG: { country: "BR", cityZh: "里约热内卢", cityEn: "Rio de Janeiro" },
	EZE: { country: "AR", cityZh: "布宜诺斯艾利斯", cityEn: "Buenos Aires" },
	SCL: { country: "CL", cityZh: "圣地亚哥", cityEn: "Santiago" },
	BOG: { country: "CO", cityZh: "波哥大", cityEn: "Bogota" },
	LIM: { country: "PE", cityZh: "利马", cityEn: "Lima" },
	JNB: { country: "ZA", cityZh: "约翰内斯堡", cityEn: "Johannesburg" },
	CPT: { country: "ZA", cityZh: "开普敦", cityEn: "Cape Town" },
	CAI: { country: "EG", cityZh: "开罗", cityEn: "Cairo" },
	LOS: { country: "NG", cityZh: "拉各斯", cityEn: "Lagos" },
	NBO: { country: "KE", cityZh: "内罗毕", cityEn: "Nairobi" },
};

const COUNTRY_OVERRIDES: Record<string, { zh: string; en: string }> = {
	CN: { zh: "中国大陆", en: "China" },
	HK: { zh: "中国香港", en: "Hong Kong" },
	TW: { zh: "中国台湾", en: "Taiwan" },
	MO: { zh: "中国澳门", en: "Macau" },
	T1: { zh: "Tor 网络", en: "Tor" },
};

let displayNamesZh: Intl.DisplayNames | null | undefined;
let displayNamesEn: Intl.DisplayNames | null | undefined;

function getDisplayNames(language: Language): Intl.DisplayNames | null {
	if (language === "en") {
		if (displayNamesEn === undefined) {
			try {
				displayNamesEn = new Intl.DisplayNames(["en"], { type: "region" });
			} catch {
				displayNamesEn = null;
			}
		}
		return displayNamesEn;
	}
	if (displayNamesZh === undefined) {
		try {
			displayNamesZh = new Intl.DisplayNames(["zh-CN"], { type: "region" });
		} catch {
			displayNamesZh = null;
		}
	}
	return displayNamesZh;
}

export function countryDisplayName(code: string, language: Language): string {
	const upper = code.trim().toUpperCase();
	if (!upper) return "";
	const override = COUNTRY_OVERRIDES[upper];
	if (override) return language === "en" ? override.en : override.zh;
	if (/^[A-Z]{2}$/.test(upper)) {
		const resolved = getDisplayNames(language)?.of(upper);
		if (resolved && resolved !== upper) return resolved;
	}
	return upper;
}

/** 格式化当前设备出口国家标签，如 `中国香港 (HK)` / `China (CN)` */
export function formatDeviceCountry(code: string, language: Language): string {
	const upper = code.trim().toUpperCase();
	if (!upper) return "";
	const name = countryDisplayName(upper, language);
	return name === upper ? upper : `${name} (${upper})`;
}

/** 解析中继机房 IATA 代码，返回紧凑展示名与完整提示 */
export function resolveRelayColo(
	colo: string,
	language: Language,
): { shortLabel: string; fullLabel: string; countryCode: string | null } {
	const upper = colo.trim().toUpperCase();
	const entry = CF_COLO_MAP[upper];
	if (!entry) {
		return { shortLabel: upper, fullLabel: upper, countryCode: null };
	}
	const countryName = countryDisplayName(entry.country, language);
	const cityName = language === "en" ? entry.cityEn : entry.cityZh;
	const shortLabel = `${countryName} (${upper})`;
	const fullLabel =
		cityName && !countryName.includes(cityName)
			? `${countryName} · ${cityName} (${upper})`
			: `${countryName} (${upper})`;
	return { shortLabel, fullLabel, countryCode: entry.country };
}

export function latencyTone(rttMs: number): "good" | "warn" | "slow" {
	if (rttMs < 100) return "good";
	if (rttMs < 250) return "warn";
	return "slow";
}
