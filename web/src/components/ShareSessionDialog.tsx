/**
 * 会话分享对话框（全引擎通用）：
 *   1. ☁️ 云分享公网短链（对接独立 share-service 如 s.xs25.cn，License Key 付费鉴权 + 额度显示 + 原地更新）；
 *   2. 💻 本机/内网临时只读链接（非 agent.xs25.cn 访问时自动生成本机内网 IP，手机同 Wi-Fi 可看）；
 *   3. ⬇️ 下载自包含单文件 HTML（离线可用、手机兼容）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../use-language.ts";

type ShareScope = "cloud" | "local";

type ShareItem = {
	token: string;
	scope?: ShareScope;
	conversationId: string;
	title: string;
	engine: string;
	engineLabel: string;
	createdAt: number;
	expiresAt: number | null;
	expired: boolean;
	viewCount: number;
	lastViewedAt: number | null;
	messageCount: number;
	hasCanvas: boolean;
	path: string;
	url: string;
};

type CloudAccount = {
	licenseId: string;
	keyPrefix: string;
	email?: string;
	label: string;
	plan: string;
	maxShares: number;
	activeShares: number;
	maxBytesPerShare: number;
	expiresAt: number | null;
};

type CloudInfo = {
	enabled: boolean;
	baseUrl: string;
	email?: string;
	hasApiKey: boolean;
	apiKeyPreview: string | null;
	account: CloudAccount | null;
	error: string | null;
};

type RedactSample = {
	preview: string;
	replacement: string;
	location: string;
};

type RedactCategorySummary = {
	category: string;
	label: string;
	labelEn: string;
	count: number;
	samples: RedactSample[];
};

type RedactReport = {
	total: number;
	byCategory: RedactCategorySummary[];
};

type RedactScanResult = {
	originalTitle: string;
	redactedTitle: string;
	titleChanged: boolean;
	report: RedactReport;
};

function parseCustomTermsInput(raw: string): string[] {
	return raw
		.split(/[\r\n,，]+/)
		.map((s) => s.trim())
		.filter((s) => s.length >= 2);
}

const SHARE_DIALOG_SIZE_KEY = "pop-agent:share-dialog-size:v1";
const SHARE_DIALOG_POS_KEY = "pop-agent:share-dialog-pos:v1";
const SHARE_DIALOG_MIN_WIDTH = 420;
const SHARE_DIALOG_MIN_HEIGHT = 320;

type DialogSize = { width: number; height: number };
type DialogPos = { x: number; y: number };
type ResizeDir = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

const RESIZE_AXES: Record<ResizeDir, { x: -1 | 0 | 1; y: -1 | 0 | 1; cursor: string }> = {
	n: { x: 0, y: -1, cursor: "ns-resize" },
	s: { x: 0, y: 1, cursor: "ns-resize" },
	e: { x: 1, y: 0, cursor: "ew-resize" },
	w: { x: -1, y: 0, cursor: "ew-resize" },
	ne: { x: 1, y: -1, cursor: "nesw-resize" },
	nw: { x: -1, y: -1, cursor: "nwse-resize" },
	se: { x: 1, y: 1, cursor: "nwse-resize" },
	sw: { x: -1, y: 1, cursor: "nesw-resize" },
};

function clampShareDialogSize(size: DialogSize, vw: number, vh: number): DialogSize {
	const maxW = Math.max(SHARE_DIALOG_MIN_WIDTH, vw - 24);
	const maxH = Math.max(SHARE_DIALOG_MIN_HEIGHT, vh - 24);
	return {
		width: Math.round(Math.min(maxW, Math.max(SHARE_DIALOG_MIN_WIDTH, size.width))),
		height: Math.round(Math.min(maxH, Math.max(SHARE_DIALOG_MIN_HEIGHT, size.height))),
	};
}

function clampShareDialogPos(pos: DialogPos, width: number, height: number, vw: number, vh: number): DialogPos {
	const maxX = Math.max(0, (vw - width) / 2 + Math.max(0, width - 96));
	const maxY = Math.max(0, (vh - height) / 2 + Math.max(0, height - 72));
	const minY = -Math.max(0, (vh - height) / 2 - 8);
	return {
		x: Math.round(Math.min(maxX, Math.max(-maxX, pos.x))),
		y: Math.round(Math.min(maxY, Math.max(minY, pos.y))),
	};
}

function readSavedShareSize(vw: number, vh: number): DialogSize | null {
	try {
		const raw = globalThis.localStorage?.getItem(SHARE_DIALOG_SIZE_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		if (
			typeof parsed?.width !== "number" ||
			typeof parsed?.height !== "number" ||
			!Number.isFinite(parsed.width) ||
			!Number.isFinite(parsed.height)
		) {
			return null;
		}
		return clampShareDialogSize({ width: parsed.width, height: parsed.height }, vw, vh);
	} catch {
		return null;
	}
}

function readSavedSharePos(): DialogPos {
	try {
		const raw = globalThis.localStorage?.getItem(SHARE_DIALOG_POS_KEY);
		if (!raw) return { x: 0, y: 0 };
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		const x = typeof parsed?.x === "number" && Number.isFinite(parsed.x) ? parsed.x : 0;
		const y = typeof parsed?.y === "number" && Number.isFinite(parsed.y) ? parsed.y : 0;
		return { x: Math.round(x), y: Math.round(y) };
	} catch {
		return { x: 0, y: 0 };
	}
}

function saveShareSize(size: DialogSize): void {
	try {
		globalThis.localStorage?.setItem(
			SHARE_DIALOG_SIZE_KEY,
			JSON.stringify({ width: Math.round(size.width), height: Math.round(size.height) }),
		);
	} catch {
		// 忽略存储受限
	}
}

function saveSharePos(pos: DialogPos): void {
	try {
		globalThis.localStorage?.setItem(
			SHARE_DIALOG_POS_KEY,
			JSON.stringify({ x: Math.round(pos.x), y: Math.round(pos.y) }),
		);
	} catch {
		// 忽略存储受限
	}
}

function clearSavedShareLayout(): void {
	try {
		globalThis.localStorage?.removeItem(SHARE_DIALOG_SIZE_KEY);
		globalThis.localStorage?.removeItem(SHARE_DIALOG_POS_KEY);
	} catch {
		// 忽略
	}
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const EXPIRY_OPTIONS: Array<{ value: string; zh: string; en: string }> = [
	{ value: "24", zh: "1 天", en: "1 day" },
	{ value: "72", zh: "3 天（默认）", en: "3 days (default)" },
	{ value: "168", zh: "7 天", en: "7 days" },
];

const PLAN_LABELS: Record<string, { zh: string; en: string }> = {
	monthly: { zh: "月卡", en: "Monthly" },
	yearly: { zh: "年卡", en: "Yearly" },
	lifetime: { zh: "永久版", en: "Lifetime" },
	custom: { zh: "定制版", en: "Custom" },
};

function formatShortTime(ts: number): string {
	const d = new Date(ts);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatDate(ts: number): string {
	const d = new Date(ts);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function fullUrlOf(item: Pick<ShareItem, "path" | "url">): string {
	if (/^https?:\/\//i.test(item.url)) return item.url;
	const hostPrefix = /^(\/h\/[A-Za-z0-9_-]{12,64})(?:\/|$)/.exec(window.location.pathname)?.[1] ?? "";
	return `${window.location.origin}${hostPrefix}${item.path}`;
}

function hostOf(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return url;
	}
}

async function readJsonSafe<T>(
	res: Response,
	t: (zh: string, en?: string) => string,
): Promise<{ ok: true; body: T } | { ok: false; message: string }> {
	const text = await res.text();
	try {
		return { ok: true, body: JSON.parse(text) as T };
	} catch {
		const looksLikeHtml = text.trimStart().startsWith("<");
		return {
			ok: false,
			message: looksLikeHtml
				? t(
						`服务端还没有最新分享接口（HTTP ${res.status}）—— 请重新编译并重启服务`,
						`The server does not have the latest share API yet (HTTP ${res.status}) — rebuild and restart`,
					)
				: t(`服务端返回的不是 JSON（HTTP ${res.status}）`, `Server did not return JSON (HTTP ${res.status})`),
		};
	}
}

export function ShareSessionDialog({
	conversationId,
	initialTitle,
	onClose,
}: {
	conversationId: string;
	initialTitle: string;
	onClose: () => void;
}) {
	const t = useT();
	const [title, setTitle] = useState(initialTitle);
	const [includeTools, setIncludeTools] = useState(false);
	const [includeCanvas, setIncludeCanvas] = useState(true);
	const [includeThinking, setIncludeThinking] = useState(false);
	const [redactSecrets, setRedactSecrets] = useState(true);
	const [redactPii, setRedactPii] = useState(false);
	const [customTermsText, setCustomTermsText] = useState("");
	const [customTermsOpen, setCustomTermsOpen] = useState(false);
	const [scanResult, setScanResult] = useState<RedactScanResult | null>(null);
	const [scanning, setScanning] = useState(false);
	const [scanDetailsOpen, setScanDetailsOpen] = useState(false);
	const [confirmUnsafeCloud, setConfirmUnsafeCloud] = useState(false);
	const [replaceExisting, setReplaceExisting] = useState(true);
	const [expiry, setExpiry] = useState("72");

	const [items, setItems] = useState<ShareItem[]>([]);
	const [isLan, setIsLan] = useState(false);
	const [localBaseUrl, setLocalBaseUrl] = useState<string | null>(null);
	const [cloud, setCloud] = useState<CloudInfo>({
		enabled: false,
		baseUrl: "https://s.xs25.cn",
		email: "",
		hasApiKey: false,
		apiKeyPreview: null,
		account: null,
		error: null,
	});
	const [configOpen, setConfigOpen] = useState(false);
	const [cfgEmail, setCfgEmail] = useState("");
	const [cfgKey, setCfgKey] = useState("");
	const [cfgEnabled, setCfgEnabled] = useState(true);
	const [savingCfg, setSavingCfg] = useState(false);

	const [loading, setLoading] = useState(true);
	const [creatingTarget, setCreatingTarget] = useState<ShareScope | null>(null);
	const [downloading, setDownloading] = useState(false);
	const [revokingKey, setRevokingKey] = useState<string | null>(null);
	const [copiedKey, setCopiedKey] = useState<string | null>(null);
	const [latestShare, setLatestShare] = useState<ShareItem | null>(null);
	const [latestRedactedCount, setLatestRedactedCount] = useState(0);
	const [bindNotice, setBindNotice] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	// 弹窗拖拽移动 + 四边/四角缩放（位置与尺寸持久化到 localStorage，双击标题栏或手柄恢复居中与默认大小）
	const dialogRef = useRef<HTMLDivElement | null>(null);
	const backdropDownRef = useRef(false);
	const [dragOffset, setDragOffset] = useState<DialogPos>(() =>
		typeof window === "undefined" ? { x: 0, y: 0 } : readSavedSharePos(),
	);
	const [dialogSize, setDialogSize] = useState<DialogSize | null>(() =>
		typeof window === "undefined" ? null : readSavedShareSize(window.innerWidth, window.innerHeight),
	);
	const latestPosRef = useRef<DialogPos>(dragOffset);
	latestPosRef.current = dragOffset;
	const latestSizeRef = useRef<DialogSize | null>(dialogSize);
	latestSizeRef.current = dialogSize;
	const dragStateRef = useRef<{
		startX: number;
		startY: number;
		originX: number;
		originY: number;
		minX: number;
		maxX: number;
		minY: number;
		maxY: number;
	} | null>(null);
	const resizeStateRef = useRef<{
		dir: ResizeDir;
		startX: number;
		startY: number;
		originW: number;
		originH: number;
		originX: number;
		originY: number;
		maxW: number;
		maxH: number;
	} | null>(null);

	const startDrag = useCallback(
		(event: React.PointerEvent<HTMLDivElement>) => {
			if (event.button !== 0) return;
			const target = event.target as HTMLElement | null;
			if (target?.closest("button, a, input, select, textarea")) return;
			const el = dialogRef.current;
			if (!el) return;
			const rect = el.getBoundingClientRect();
			const baseLeft = rect.left - dragOffset.x;
			const baseTop = rect.top - dragOffset.y;
			const margin = 48;
			const minX = -baseLeft - rect.width + margin;
			const maxX = window.innerWidth - baseLeft - margin;
			const minY = -baseTop + 8;
			const maxY = window.innerHeight - baseTop - margin;
			dragStateRef.current = {
				startX: event.clientX,
				startY: event.clientY,
				originX: dragOffset.x,
				originY: dragOffset.y,
				minX,
				maxX,
				minY,
				maxY,
			};
			document.documentElement.classList.add("is-modal-moving");
			event.preventDefault();
		},
		[dragOffset.x, dragOffset.y],
	);

	const startResize = useCallback(
		(dir: ResizeDir) => (event: React.PointerEvent<HTMLDivElement>) => {
			if (event.button !== 0) return;
			const el = dialogRef.current;
			if (!el) return;
			const rect = el.getBoundingClientRect();
			resizeStateRef.current = {
				dir,
				startX: event.clientX,
				startY: event.clientY,
				originW: rect.width,
				originH: rect.height,
				originX: dragOffset.x,
				originY: dragOffset.y,
				maxW: Math.max(SHARE_DIALOG_MIN_WIDTH, window.innerWidth - 24),
				maxH: Math.max(SHARE_DIALOG_MIN_HEIGHT, window.innerHeight - 24),
			};
			document.body.style.userSelect = "none";
			document.documentElement.style.cursor = RESIZE_AXES[dir].cursor;
			event.preventDefault();
			event.stopPropagation();
		},
		[dragOffset.x, dragOffset.y],
	);

	const resetLayout = useCallback(() => {
		setDragOffset({ x: 0, y: 0 });
		setDialogSize(null);
		clearSavedShareLayout();
	}, []);

	// 首次打开或视口缩放时夹回合法范围，避免历史保存的位置/尺寸跑到屏幕外
	useEffect(() => {
		const clampToViewport = () => {
			const el = dialogRef.current;
			const vw = window.innerWidth;
			const vh = window.innerHeight;
			const currentSize = latestSizeRef.current;
			if (currentSize) {
				const clampedSize = clampShareDialogSize(currentSize, vw, vh);
				if (clampedSize.width !== currentSize.width || clampedSize.height !== currentSize.height) {
					setDialogSize(clampedSize);
				}
			}
			const rect = el?.getBoundingClientRect();
			const w = currentSize?.width ?? rect?.width ?? Math.min(820, vw - 32);
			const h = currentSize?.height ?? rect?.height ?? Math.min(520, vh - 32);
			setDragOffset((prev) => {
				const next = clampShareDialogPos(prev, w, h, vw, vh);
				return next.x === prev.x && next.y === prev.y ? prev : next;
			});
		};
		clampToViewport();
		window.addEventListener("resize", clampToViewport);
		return () => window.removeEventListener("resize", clampToViewport);
	}, []);

	useEffect(() => {
		const onMove = (event: PointerEvent) => {
			const drag = dragStateRef.current;
			if (drag) {
				const nextX = Math.min(drag.maxX, Math.max(drag.minX, drag.originX + (event.clientX - drag.startX)));
				const nextY = Math.min(drag.maxY, Math.max(drag.minY, drag.originY + (event.clientY - drag.startY)));
				const nextPos = { x: Math.round(nextX), y: Math.round(nextY) };
				latestPosRef.current = nextPos;
				setDragOffset(nextPos);
				return;
			}
			const resize = resizeStateRef.current;
			if (resize) {
				const axis = RESIZE_AXES[resize.dir];
				const rawDw = axis.x * (event.clientX - resize.startX);
				const rawDh = axis.y * (event.clientY - resize.startY);
				const nextW =
					axis.x === 0
						? Math.round(resize.originW)
						: Math.round(Math.min(resize.maxW, Math.max(SHARE_DIALOG_MIN_WIDTH, resize.originW + rawDw)));
				const nextH =
					axis.y === 0
						? Math.round(resize.originH)
						: Math.round(Math.min(resize.maxH, Math.max(SHARE_DIALOG_MIN_HEIGHT, resize.originH + rawDh)));
				const actualDw = nextW - resize.originW;
				const actualDh = nextH - resize.originH;
				// flex 居中布局下同步补偿一半宽高差，保持被拖对侧的边/角固定不动
				const nextPos: DialogPos = {
					x: Math.round(resize.originX + (axis.x * actualDw) / 2),
					y: Math.round(resize.originY + (axis.y * actualDh) / 2),
				};
				const nextSize: DialogSize = { width: nextW, height: nextH };
				latestSizeRef.current = nextSize;
				latestPosRef.current = nextPos;
				setDialogSize(nextSize);
				setDragOffset(nextPos);
			}
		};
		const onUp = () => {
			if (!dragStateRef.current && !resizeStateRef.current) return;
			if (dragStateRef.current) {
				saveSharePos(latestPosRef.current);
				dragStateRef.current = null;
				document.documentElement.classList.remove("is-modal-moving");
			}
			if (resizeStateRef.current) {
				if (latestSizeRef.current) saveShareSize(latestSizeRef.current);
				saveSharePos(latestPosRef.current);
				resizeStateRef.current = null;
				document.body.style.userSelect = "";
				document.documentElement.style.cursor = "";
			}
		};
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp);
		window.addEventListener("pointercancel", onUp);
		return () => {
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
			window.removeEventListener("pointercancel", onUp);
			document.documentElement.classList.remove("is-modal-moving");
			document.body.style.userSelect = "";
			document.documentElement.style.cursor = "";
		};
	}, []);

	const cloudReady = cloud.enabled && cloud.hasApiKey && !cloud.error;
	const boundEmail = cloud.account?.email || cloud.email || "";

	const loadShares = useCallback(async () => {
		setLoading(true);
		setError(null);
		try {
			const res = await fetch(`/api/shares?conversationId=${encodeURIComponent(conversationId)}`);
			const parsed = await readJsonSafe<{
				ok?: boolean;
				items?: ShareItem[];
				publicBaseUrl?: string | null;
				isLan?: boolean;
				cloud?: CloudInfo;
				error?: { message?: string };
			}>(res, t);
			if (!parsed.ok) {
				setError(parsed.message);
				return;
			}
			const { body } = parsed;
			if (!res.ok || !body.ok) {
				setError(body.error?.message ?? t("读取分享列表失败", "Failed to load share links"));
				return;
			}
			setItems(body.items ?? []);
			setIsLan(body.isLan === true);
			setLocalBaseUrl(body.publicBaseUrl ?? null);
			if (body.cloud) {
				setCloud(body.cloud);
				setCfgEmail(body.cloud.account?.email || body.cloud.email || "");
				setCfgEnabled(body.cloud.enabled || !body.cloud.hasApiKey);
			}
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setLoading(false);
		}
	}, [conversationId, t]);

	useEffect(() => {
		void loadShares();
	}, [loadShares]);

	// 分享前自动扫描敏感信息（密钥 / Token / 密码 / 本机路径 / 可选 PII / 自定义词）
	useEffect(() => {
		const controller = new AbortController();
		const timer = setTimeout(() => {
			setScanning(true);
			const customRedactTerms = parseCustomTermsInput(customTermsText);
			void (async () => {
				try {
					const res = await fetch("/api/shares/scan", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						signal: controller.signal,
						body: JSON.stringify({
							conversationId,
							title: title.trim() || undefined,
							includeTools,
							includeCanvas,
							includeThinking,
							redactPii,
							customRedactTerms,
						}),
					});
					const parsed = await readJsonSafe<
						{ ok?: boolean; error?: { message?: string } } & Partial<RedactScanResult>
					>(res, t);
					if (controller.signal.aborted) return;
					if (parsed.ok && res.ok && parsed.body.ok && parsed.body.report) {
						setScanResult({
							originalTitle: parsed.body.originalTitle ?? title,
							redactedTitle: parsed.body.redactedTitle ?? title,
							titleChanged: parsed.body.titleChanged === true,
							report: parsed.body.report,
						});
					}
				} catch {
					// 扫描失败不阻塞分享主流程，忽略中止或旧版服务端无此接口的情况
				} finally {
					if (!controller.signal.aborted) setScanning(false);
				}
			})();
		}, 220);
		return () => {
			clearTimeout(timer);
			controller.abort();
		};
	}, [conversationId, title, includeTools, includeCanvas, includeThinking, redactPii, customTermsText, t]);

	useEffect(() => {
		if (redactSecrets) setConfirmUnsafeCloud(false);
	}, [redactSecrets]);

	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") onClose();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);

	const itemKey = (item: Pick<ShareItem, "token" | "scope">) => `${item.scope ?? "local"}:${item.token}`;

	const copyUrl = async (item: ShareItem) => {
		const url = fullUrlOf(item);
		const key = itemKey(item);
		try {
			await navigator.clipboard.writeText(url);
			setCopiedKey(key);
			setTimeout(() => setCopiedKey((current) => (current === key ? null : current)), 1600);
		} catch {
			setError(t("无法写入剪贴板，请手动复制链接", "Could not access clipboard; copy the link manually"));
		}
	};

	const saveCloudConfig = async (clearApiKey = false) => {
		setError(null);
		setBindNotice(null);
		const emailVal = cfgEmail.trim().toLowerCase();
		const keyVal = cfgKey.trim();
		if (!clearApiKey && cfgEnabled) {
			if (!cloud.hasApiKey && !keyVal) {
				setError(t("请粘贴云分享 Key", "Please paste your cloud share Key"));
				return;
			}
			if (!boundEmail && !emailVal) {
				setError(t("请填写绑定邮箱（将校验唯一性并与该 Key 绑定）", "Please enter an email address to bind with this Key"));
				return;
			}
			if (emailVal && !EMAIL_RE.test(emailVal)) {
				setError(t("邮箱格式不正确，请重新输入", "Invalid email address"));
				return;
			}
		}
		setSavingCfg(true);
		try {
			const res = await fetch("/api/shares/cloud-config", {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					baseUrl: cloud.baseUrl || "https://s.xs25.cn",
					...(clearApiKey ? { clearApiKey: true } : { email: emailVal }),
					...(keyVal ? { apiKey: keyVal } : {}),
					enabled: clearApiKey ? false : cfgEnabled,
				}),
			});
			const parsed = await readJsonSafe<{
				ok?: boolean;
				config?: Omit<CloudInfo, "account" | "error">;
				account?: CloudAccount | null;
				accountError?: string | null;
				activated?: boolean;
				error?: { message?: string };
			}>(res, t);
			if (!parsed.ok) {
				setError(parsed.message);
				return;
			}
			const { body } = parsed;
			if (!res.ok || !body.ok || !body.config) {
				setError(body.error?.message ?? t("保存云分享配置失败", "Failed to save cloud share settings"));
				return;
			}
			setCloud({
				...body.config,
				account: body.account ?? null,
				error: body.accountError ?? null,
			});
			if (clearApiKey) {
				setCfgEmail("");
				setCfgKey("");
				setConfigOpen(false);
				return;
			}
			if (body.accountError) {
				setError(body.accountError);
				return;
			}
			setCfgKey("");
			if (body.account?.email) setCfgEmail(body.account.email);
			if (body.activated) {
				setBindNotice(
					t(
						`✅ 云分享 Key 已激活并绑定邮箱 ${body.account?.email ?? emailVal}`,
						`✅ Cloud share Key activated and bound to ${body.account?.email ?? emailVal}`,
					),
				);
			}
			setConfigOpen(false);
			void loadShares();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setSavingCfg(false);
		}
	};

	const createLink = async (target: ShareScope, opts?: { forceRaw?: boolean; forceRedact?: boolean }) => {
		const useRedactSecrets = opts?.forceRedact === true ? true : redactSecrets;
		if (
			target === "cloud" &&
			!useRedactSecrets &&
			!opts?.forceRaw &&
			(scanResult?.report.total ?? 0) > 0
		) {
			setConfirmUnsafeCloud(true);
			return;
		}
		setConfirmUnsafeCloud(false);
		if (opts?.forceRedact === true && !redactSecrets) {
			setRedactSecrets(true);
		}
		setCreatingTarget(target);
		setError(null);
		try {
			const expiresInHours = Number(expiry);
			const customRedactTerms = parseCustomTermsInput(customTermsText);
			const res = await fetch("/api/shares", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					conversationId,
					target,
					title: title.trim() || undefined,
					includeTools,
					includeCanvas,
					includeThinking,
					redactSecrets: useRedactSecrets,
					redactPii,
					customRedactTerms,
					expiresInHours,
					replaceExisting: target === "cloud" && replaceExisting,
				}),
			});
			const parsed = await readJsonSafe<{
				ok?: boolean;
				share?: ShareItem;
				redaction?: { applied?: boolean; total?: number };
				account?: CloudAccount | null;
				error?: { message?: string };
			}>(res, t);
			if (!parsed.ok) {
				setError(parsed.message);
				return;
			}
			const { body } = parsed;
			if (!res.ok || !body.ok || !body.share) {
				setError(body.error?.message ?? t("生成分享链接失败", "Failed to create share link"));
				return;
			}
			const created = body.share;
			setLatestShare(created);
			setLatestRedactedCount(body.redaction?.applied ? Number(body.redaction.total ?? 0) : 0);
			if (body.account) {
				setCloud((prev) => ({ ...prev, account: body.account ?? prev.account, error: null }));
			}
			setItems((prev) => [created, ...prev.filter((item) => itemKey(item) !== itemKey(created))]);
			void copyUrl(created);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setCreatingTarget(null);
		}
	};

	const downloadHtml = async () => {
		setDownloading(true);
		setError(null);
		try {
			const customRedactTerms = parseCustomTermsInput(customTermsText);
			const res = await fetch("/api/shares/export-html", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					conversationId,
					title: title.trim() || undefined,
					includeTools,
					includeCanvas,
					includeThinking,
					redactSecrets,
					redactPii,
					customRedactTerms,
				}),
			});
			const contentDisposition = res.headers.get("content-disposition") ?? "";
			if (!res.ok || !contentDisposition.includes("attachment")) {
				const text = await res.text();
				try {
					const parsed = JSON.parse(text) as { error?: { message?: string } };
					setError(parsed.error?.message ?? t("导出 HTML 失败", "Failed to export HTML"));
				} catch {
					setError(
						text.trimStart().startsWith("<")
							? t("服务端还没有导出接口，请重启服务后再试", "Export endpoint unavailable — restart the server first")
							: t("导出 HTML 失败", "Failed to export HTML"),
					);
				}
				return;
			}
			const blob = await res.blob();
			const url = URL.createObjectURL(blob);
			const safeName = (title.trim() || "pop-agent-session").replace(/[\\/:*?"<>|]+/g, "-").slice(0, 60);
			const a = document.createElement("a");
			a.href = url;
			a.download = `${safeName}.html`;
			document.body.appendChild(a);
			a.click();
			a.remove();
			URL.revokeObjectURL(url);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setDownloading(false);
		}
	};

	const revoke = async (item: ShareItem) => {
		const scope = item.scope ?? "local";
		const key = itemKey(item);
		setRevokingKey(key);
		setError(null);
		try {
			const res = await fetch(`/api/shares/${encodeURIComponent(item.token)}?scope=${scope}`, { method: "DELETE" });
			const parsed = await readJsonSafe<{ ok?: boolean; account?: CloudAccount | null; error?: { message?: string } }>(
				res,
				t,
			);
			if (!parsed.ok || !res.ok || !parsed.body.ok) {
				setError((parsed.ok ? parsed.body.error?.message : parsed.message) ?? t("撤销失败，请重试", "Failed to revoke"));
				return;
			}
			if (parsed.body.account) {
				setCloud((prev) => ({ ...prev, account: parsed.body.account ?? prev.account }));
			}
			setItems((prev) => prev.filter((x) => itemKey(x) !== key));
			setLatestShare((prev) => (prev && itemKey(prev) === key ? null : prev));
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setRevokingKey(null);
		}
	};

	const planText = cloud.account
		? t(PLAN_LABELS[cloud.account.plan]?.zh ?? cloud.account.plan, PLAN_LABELS[cloud.account.plan]?.en ?? cloud.account.plan)
		: "";

	const dialogStyle: React.CSSProperties = {
		...(dragOffset.x !== 0 || dragOffset.y !== 0
			? { transform: `translate3d(${dragOffset.x}px, ${dragOffset.y}px, 0)` }
			: {}),
		...(dialogSize
			? {
					width: `${dialogSize.width}px`,
					height: `${dialogSize.height}px`,
					maxWidth: "calc(100vw - 24px)",
					maxHeight: "calc(100vh - 24px)",
				}
			: {}),
	};

	return (
		<div
			className="modal-backdrop share-backdrop"
			role="dialog"
			aria-modal="true"
			aria-label={t("分享会话", "Share session")}
			onPointerDown={(event) => {
				backdropDownRef.current = event.target === event.currentTarget;
			}}
			onClick={(event) => {
				if (backdropDownRef.current && event.target === event.currentTarget) onClose();
				backdropDownRef.current = false;
			}}
		>
			<div ref={dialogRef} className="modal share-dialog" style={dialogStyle}>
				<div
					className="share-dialog-head"
					onPointerDown={startDrag}
					onDoubleClick={(event) => {
						if ((event.target as HTMLElement | null)?.closest("button, a, input, select, textarea")) return;
						resetLayout();
					}}
					title={t("按住拖动位置，双击恢复居中与默认大小", "Drag to move, double-click to reset position and size")}
				>
					<strong>🔗 {t("分享会话", "Share session")}</strong>
					<span className="topbar-spacer" />
					<button type="button" className="btn btn-tiny" onClick={onClose} title={t("关闭", "Close")}>
						✕
					</button>
				</div>

				<div className="share-dialog-body">

				{/* 云分享服务（独立域名如 s.xs25.cn + License Key 付费校验） */}
				<div className={`share-cloud-box${cloudReady ? " is-ready" : ""}`}>
					<div className="share-cloud-bar">
						<div className="share-cloud-info">
							{cloudReady && cloud.account ? (
								<>
									<strong>☁️ {hostOf(cloud.baseUrl)}</strong>
									<span className="share-pill">{planText}</span>
									{boundEmail ? <span className="share-cloud-stat">{boundEmail} ·</span> : null}
									<span className="share-cloud-stat">
										{t(
											`已用 ${cloud.account.activeShares}/${cloud.account.maxShares}`,
											`${cloud.account.activeShares}/${cloud.account.maxShares} used`,
										)}
										{cloud.account.expiresAt
											? ` · ${t(`至 ${formatDate(cloud.account.expiresAt)}`, `until ${formatDate(cloud.account.expiresAt)}`)}`
											: ` · ${t("永久有效", "Lifetime")}`}
									</span>
								</>
							) : cloud.error ? (
								<span className="share-cloud-err">☁️ {cloud.error}</span>
							) : (
								<span className="share-cloud-muted">
									{t("☁️ 云端公网短链未激活（填写邮箱与 Key 立即激活 s.xs25.cn 短链）", "☁️ Cloud short link not active (enter email & Key)")}
								</span>
							)}
						</div>
						<button type="button" className="btn btn-tiny" onClick={() => setConfigOpen((v) => !v)}>
							{configOpen ? t("收起", "Hide") : cloud.hasApiKey ? t("配置 Key", "Config Key") : t("绑定 Key", "Bind Key")}
						</button>
					</div>

					{configOpen ? (
						<div className="share-cloud-form">
							<div className="share-cloud-grid">
								<input
									className="share-input"
									type="email"
									autoComplete="email"
									value={cfgEmail}
									onChange={(e) => setCfgEmail(e.target.value)}
									placeholder={
										boundEmail
											? t(`已绑定 ${boundEmail}`, `Bound: ${boundEmail}`)
											: t("绑定邮箱（如 name@example.com）", "Email (e.g. name@example.com)")
									}
									aria-label={t("绑定邮箱", "Email address")}
								/>
								<input
									className="share-input mono"
									type="text"
									autoComplete="off"
									spellCheck={false}
									value={cfgKey}
									onChange={(e) => setCfgKey(e.target.value)}
									placeholder={
										cloud.apiKeyPreview
											? t(`已保存 ${cloud.apiKeyPreview}（留空不变）`, `Saved ${cloud.apiKeyPreview} (leave blank to keep)`)
											: t("粘贴云分享 Key（pop_share_...）", "Paste cloud share Key (pop_share_...)")
									}
									aria-label={t("云分享 Key", "Cloud share Key")}
								/>
							</div>
							<div className="share-cloud-foot">
								<label className="share-check">
									<input type="checkbox" checked={cfgEnabled} onChange={(e) => setCfgEnabled(e.target.checked)} />
									<span>{t("启用云分享", "Enable cloud share")}</span>
								</label>
								<span className="topbar-spacer" />
								{cloud.hasApiKey ? (
									<button
										type="button"
										className="btn btn-tiny btn-danger"
										disabled={savingCfg}
										onClick={() => void saveCloudConfig(true)}
									>
										{t("清除 Key", "Clear Key")}
									</button>
								) : null}
								<button
									type="button"
									className="btn btn-tiny btn-primary"
									disabled={savingCfg}
									onClick={() => void saveCloudConfig(false)}
								>
									{savingCfg ? t("验证中…", "Verifying…") : t("保存并验证", "Save & Verify")}
								</button>
							</div>
						</div>
					) : null}
				</div>

				{bindNotice ? <div className="share-created-head">{bindNotice}</div> : null}

				<div className="share-field">
					<label className="share-label" htmlFor="share-title-input">
						{t("分享页标题", "Page title")}
					</label>
					<input
						id="share-title-input"
						className="share-input"
						value={title}
						onChange={(event) => setTitle(event.target.value)}
						placeholder={t("输入分享页标题", "Enter share title")}
					/>
				</div>

				<div className="share-checks">
					<label
						className="share-check"
						title={t(
							"自动打码 API 密钥（如 sk-…）、Token、私钥、配置密码和本机家目录路径",
							"Automatically mask API keys (e.g. sk-...), tokens, private keys, config passwords, and local home paths",
						)}
					>
						<input
							type="checkbox"
							checked={redactSecrets}
							onChange={(event) => setRedactSecrets(event.target.checked)}
						/>
						<span>🛡️ {t("自动脱敏密钥与路径", "Auto-redact secrets & paths")}</span>
					</label>
					<label
						className="share-check"
						title={t("同时打码邮箱地址、手机号与身份证号", "Also mask email addresses, phone numbers, and ID numbers")}
					>
						<input
							type="checkbox"
							checked={redactPii}
							onChange={(event) => setRedactPii(event.target.checked)}
						/>
						<span>{t("脱敏邮箱/手机", "Redact emails/phones")}</span>
					</label>
					<label className="share-check">
						<input type="checkbox" checked={includeCanvas} onChange={(event) => setIncludeCanvas(event.target.checked)} />
						<span>{t("包含右侧画布", "Include canvas")}</span>
					</label>
					{cloudReady ? (
						<label className="share-check" title={t("复用本会话已有的云短链并刷新内容，不消耗新额度", "Update existing cloud link for this session")}>
							<input type="checkbox" checked={replaceExisting} onChange={(event) => setReplaceExisting(event.target.checked)} />
							<span>{t("覆盖更新旧短链", "Update existing link")}</span>
						</label>
					) : null}
					<label className="share-check">
						<input type="checkbox" checked={includeThinking} onChange={(event) => setIncludeThinking(event.target.checked)} />
						<span>{t("包含思考过程", "Include thinking")}</span>
					</label>
					<label className="share-check">
						<input type="checkbox" checked={includeTools} onChange={(event) => setIncludeTools(event.target.checked)} />
						<span>{t("包含工具调用详情", "Include tool calls")}</span>
					</label>
				</div>

				{/* 分享前敏感信息扫描与脱敏预览 */}
				{(() => {
					const total = scanResult?.report.total ?? 0;
					const customCount = parseCustomTermsInput(customTermsText).length;
					const stateClass =
						total > 0 ? (redactSecrets ? "is-protected" : "is-danger") : "is-safe";
					return (
						<div className={`share-redact-box ${stateClass}`}>
							<div className="share-redact-head">
								<div className="share-redact-summary">
									{scanning && !scanResult ? (
										<span>🛡️ {t("正在扫描敏感信息…", "Scanning for sensitive info…")}</span>
									) : total > 0 ? (
										redactSecrets ? (
											<span>
												🛡️{" "}
												{t(
													`检测到 ${total} 处敏感信息，分享时将自动脱敏`,
													`${total} sensitive item(s) detected — will be auto-redacted`,
												)}
											</span>
										) : (
											<span>
												⚠️{" "}
												{t(
													`检测到 ${total} 处疑似敏感信息，已关闭自动脱敏，公网分享可能泄露！`,
													`${total} sensitive item(s) detected while auto-redaction is OFF!`,
												)}
											</span>
										)
									) : (
										<span>
											🛡️{" "}
											{redactSecrets
												? t("敏感信息预检通过（未发现常见密钥或敏感路径）", "Pre-check passed (no common secrets or paths found)")
												: t("未发现常见密钥或敏感路径（当前已关闭自动脱敏）", "No common secrets found (auto-redaction is off)")}
										</span>
									)}
									{total > 0 && scanResult ? (
										<span className="share-redact-chips">
											{scanResult.report.byCategory.map((cat) => (
												<span key={cat.category} className="share-redact-chip">
													{t(cat.label, cat.labelEn)} ×{cat.count}
												</span>
											))}
										</span>
									) : null}
								</div>
								<div className="share-redact-ops">
									{total > 0 && !redactSecrets ? (
										<button
											type="button"
											className="btn btn-tiny btn-primary"
											onClick={() => setRedactSecrets(true)}
										>
											{t("开启脱敏", "Enable")}
										</button>
									) : null}
									{total > 0 ? (
										<button
											type="button"
											className="btn btn-tiny"
											onClick={() => setScanDetailsOpen((v) => !v)}
										>
											{scanDetailsOpen ? t("收起明细", "Hide") : t("查看明细", "Details")}
										</button>
									) : null}
									<button
										type="button"
										className="btn btn-tiny"
										onClick={() => setCustomTermsOpen((v) => !v)}
									>
										{customCount > 0
											? t(`自定义词 (${customCount})`, `Custom (${customCount})`)
											: t("自定义脱敏词", "Custom terms")}
									</button>
								</div>
							</div>

							{scanResult?.titleChanged ? (
								<div className="share-redact-title-hint">
									<span>
										{redactSecrets
											? t(
													`标题含敏感信息，发布时将自动替换为：${scanResult.redactedTitle}`,
													`Title contains sensitive info; will be redacted to: ${scanResult.redactedTitle}`,
												)
											: t(
													"标题含疑似敏感信息，建议修改标题或开启自动脱敏",
													"Title appears to contain sensitive info — edit it or enable redaction",
												)}
									</span>
									<button
										type="button"
										className="btn btn-tiny"
										onClick={() => setTitle(scanResult.redactedTitle)}
									>
										{t("替换标题", "Apply to title")}
									</button>
								</div>
							) : null}

							{scanDetailsOpen && scanResult && total > 0 ? (
								<div className="share-redact-details">
									{scanResult.report.byCategory.map((cat) => (
										<div key={cat.category} className="share-redact-cat">
											<div className="share-redact-cat-name">
												{t(cat.label, cat.labelEn)}（{cat.count}）
											</div>
											{cat.samples.map((sample, idx) => (
												<div key={`${cat.category}-${idx}`} className="share-redact-sample">
													<span className="share-redact-loc">{sample.location}</span>
													<code className="share-redact-before">{sample.preview}</code>
													<span className="share-redact-arrow">→</span>
													<code className="share-redact-after">{sample.replacement}</code>
												</div>
											))}
										</div>
									))}
								</div>
							) : null}

							{customTermsOpen ? (
								<div className="share-redact-custom">
									<input
										className="share-input"
										value={customTermsText}
										onChange={(event) => setCustomTermsText(event.target.value)}
										placeholder={t(
											"输入额外要替换成 [已脱敏] 的词（逗号分隔，如内部域名、公司名、账号）",
											"Extra words to redact (comma-separated, e.g. internal domains, company names)",
										)}
										aria-label={t("自定义脱敏词", "Custom redaction terms")}
									/>
								</div>
							) : null}

							{confirmUnsafeCloud ? (
								<div className="share-redact-confirm">
									<span>
										⚠️{" "}
										{t(
											`当前已关闭自动脱敏，公网发布将原样暴露已检测到的 ${total} 处敏感信息，确定继续？`,
											`Auto-redaction is off. Publishing publicly will expose ${total} sensitive item(s). Continue?`,
										)}
									</span>
									<div className="share-redact-confirm-ops">
										<button
											type="button"
											className="btn btn-tiny btn-primary"
											disabled={creatingTarget !== null}
											onClick={() => void createLink("cloud", { forceRedact: true })}
										>
											{t("开启脱敏并发布", "Redact & Publish")}
										</button>
										<button
											type="button"
											className="btn btn-tiny btn-danger"
											disabled={creatingTarget !== null}
											onClick={() => void createLink("cloud", { forceRaw: true })}
										>
											{t("仍按原文发布", "Publish raw")}
										</button>
										<button
											type="button"
											className="btn btn-tiny"
											onClick={() => setConfirmUnsafeCloud(false)}
										>
											{t("取消", "Cancel")}
										</button>
									</div>
								</div>
							) : null}
						</div>
					);
				})()}

				<div className="share-actions-bar">
					<label className="share-expiry">
						<span>{t("有效期", "Expires")}</span>
						<select value={expiry} onChange={(event) => setExpiry(event.target.value)}>
							{EXPIRY_OPTIONS.map((opt) => (
								<option key={opt.value} value={opt.value}>
									{t(opt.zh, opt.en)}
								</option>
							))}
						</select>
					</label>
					{cloudReady ? (
						<button
							type="button"
							className="btn btn-tiny btn-primary"
							onClick={() => void createLink("cloud")}
							disabled={creatingTarget !== null || downloading}
						>
							{creatingTarget === "cloud" ? t("发布中…", "Publishing…") : `☁️ ${t("发布公网短链", "Publish link")}`}
						</button>
					) : null}
					<button
						type="button"
						className={`btn btn-tiny${cloudReady ? "" : " btn-primary"}`}
						onClick={() => void createLink("local")}
						disabled={creatingTarget !== null || downloading}
						title={
							localBaseUrl
								? t(`生成本地链接（${localBaseUrl}）`, `Create local link (${localBaseUrl})`)
								: undefined
						}
					>
						{creatingTarget === "local"
							? t("生成中…", "Creating…")
							: isLan
								? `💻 ${t("生成内网链接", "Create LAN link")}`
								: `💻 ${t("生成本机链接", "Create local link")}`}
					</button>
					<button
						type="button"
						className="btn btn-tiny"
						onClick={() => void downloadHtml()}
						disabled={creatingTarget !== null || downloading}
						title={t("导出为单个独立 .html 文件，发微信/钉钉离线可看", "Download a standalone offline .html file")}
					>
						{downloading ? t("导出中…", "Exporting…") : `⬇️ ${t("下载 HTML", "Download HTML")}`}
					</button>
				</div>

				{!cloudReady ? (
					<div className="side-panel-hint">
						{isLan
							? t(
									`本机链接使用局域网 IP（${localBaseUrl ?? ""}），同 Wi-Fi 手机或同事可直接打开；外网分享请配置云分享 Key 或点「下载 HTML」。`,
									`Local links use your LAN IP (${localBaseUrl ?? ""}); configure Cloud Share or download HTML for external sharing.`,
								)
							: t(
									"本机链接为 127.0.0.1 仅限本机预览；外网分享请配置云分享 Key 或点「下载 HTML」。",
									"Local links use 127.0.0.1 for local preview; configure Cloud Share or download HTML to send to others.",
								)}
					</div>
				) : null}

				{error ? <div className="side-error">{error}</div> : null}

				{latestShare ? (
					<div className="share-created">
						<div className="share-created-head">
							<span>
								✅{" "}
								{latestShare.scope === "cloud"
									? latestRedactedCount > 0
										? t(
												`已发布公网短链（已自动脱敏 ${latestRedactedCount} 处敏感信息，已尝试复制）`,
												`Public link published (${latestRedactedCount} item(s) redacted)`,
											)
										: t("已发布公网短链（已尝试复制）", "Public short link published")
									: latestRedactedCount > 0
										? t(
												`已生成只读链接（已自动脱敏 ${latestRedactedCount} 处敏感信息，已尝试复制）`,
												`Read-only link created (${latestRedactedCount} item(s) redacted)`,
											)
										: t("已生成只读链接（已尝试复制）", "Read-only link created")}
							</span>
						</div>
						<div className="share-created-row">
							<input className="share-input mono" readOnly value={fullUrlOf(latestShare)} onFocus={(e) => e.currentTarget.select()} />
							<button type="button" className="btn btn-tiny" onClick={() => void copyUrl(latestShare)}>
								{copiedKey === itemKey(latestShare) ? t("已复制", "Copied") : t("复制", "Copy")}
							</button>
							<a className="btn btn-tiny" href={fullUrlOf(latestShare)} target="_blank" rel="noopener noreferrer">
								{t("预览", "Open")}
							</a>
						</div>
					</div>
				) : null}

				<div className="share-list-wrap">
					<div className="share-list-head">
						<span>{t("本会话的分享链接", "Share links for this session")}</span>
						<span className="share-list-count">{items.length}</span>
					</div>
					{loading ? (
						<div className="side-panel-hint">{t("读取中…", "Loading…")}</div>
					) : items.length === 0 ? (
						<div className="side-panel-hint">
							{t(
								"还没有生成过分享链接。所有分享均为静态只读快照，不包含你的工作台密码或操作权限。",
								"No share links yet. All shares are static read-only snapshots without exposing workspace access.",
							)}
						</div>
					) : (
						<div className="share-list">
							{items.map((item) => {
								const key = itemKey(item);
								const isCloud = item.scope === "cloud";
								return (
									<div key={key} className={`share-row${item.expired ? " is-expired" : ""}`}>
										<div className="share-row-main">
											<div className="share-row-title" title={fullUrlOf(item)}>
												<span className={`share-scope-tag ${isCloud ? "is-cloud" : "is-local"}`}>
													{isCloud ? t("☁️ 公网", "☁️ Cloud") : isLan ? t("💻 内网", "💻 LAN") : t("💻 本机", "💻 Local")}
												</span>
												<span>{item.title}</span>
												{item.expired ? <span className="share-tag-expired">{t("已过期", "Expired")}</span> : null}
											</div>
											<div className="share-row-meta">
												<span>{formatShortTime(item.createdAt)}</span>
												<span>·</span>
												<span>
													{item.expiresAt === null
														? t("永不过期", "Never expires")
														: t(`至 ${formatShortTime(item.expiresAt)}`, `Until ${formatShortTime(item.expiresAt)}`)}
												</span>
												<span>·</span>
												<span>{t(`已看 ${item.viewCount} 次`, `${item.viewCount} views`)}</span>
											</div>
										</div>
										<div className="share-row-ops">
											{!item.expired ? (
												<>
													<button type="button" className="btn btn-tiny" onClick={() => void copyUrl(item)}>
														{copiedKey === key ? t("已复制", "Copied") : t("复制", "Copy")}
													</button>
													<a className="btn btn-tiny" href={fullUrlOf(item)} target="_blank" rel="noopener noreferrer">
														{t("打开", "Open")}
													</a>
												</>
											) : null}
											<button
												type="button"
												className="btn btn-tiny btn-danger"
												disabled={revokingKey === key}
												onClick={() => void revoke(item)}
											>
												{revokingKey === key ? "…" : t("撤销", "Revoke")}
											</button>
										</div>
									</div>
								);
							})}
						</div>
					)}
				</div>
				</div>

				{/* 四边与四角缩放手柄：按住可调大小，双击恢复居中与默认尺寸 */}
				<div className="share-resize-edge share-resize-n" onPointerDown={startResize("n")} onDoubleClick={resetLayout} aria-hidden="true" />
				<div className="share-resize-edge share-resize-s" onPointerDown={startResize("s")} onDoubleClick={resetLayout} aria-hidden="true" />
				<div className="share-resize-edge share-resize-e" onPointerDown={startResize("e")} onDoubleClick={resetLayout} aria-hidden="true" />
				<div className="share-resize-edge share-resize-w" onPointerDown={startResize("w")} onDoubleClick={resetLayout} aria-hidden="true" />
				<div className="share-resize-corner share-resize-nw" onPointerDown={startResize("nw")} onDoubleClick={resetLayout} aria-hidden="true" />
				<div className="share-resize-corner share-resize-ne" onPointerDown={startResize("ne")} onDoubleClick={resetLayout} aria-hidden="true" />
				<div className="share-resize-corner share-resize-sw" onPointerDown={startResize("sw")} onDoubleClick={resetLayout} aria-hidden="true" />
				<div
					className="share-resize-corner share-resize-se"
					onPointerDown={startResize("se")}
					onDoubleClick={(event) => {
						if ((event.target as HTMLElement | null)?.closest("button, a, input, select, textarea")) return;
						resetLayout();
					}}
					title={t("拖动调整窗口大小，双击恢复默认", "Drag to resize, double-click to reset")}
					aria-hidden="true"
				/>
			</div>
		</div>
	);
}
