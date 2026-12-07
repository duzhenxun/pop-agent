import { File as ExpoFile } from "expo-file-system";
import * as Haptics from "expo-haptics";
import * as ImagePicker from "expo-image-picker";
import { useEffect, useMemo, useRef, useState } from "react";
import {
	ActivityIndicator,
	Alert,
	FlatList,
	Image,
	KeyboardAvoidingView,
	Modal,
	PermissionsAndroid,
	Platform,
	Pressable,
	ScrollView,
	StyleSheet,
	Text,
	TextInput,
	View,
} from "react-native";
import { PopVoiceCall } from "../../modules/pop-voice-call";
import type { ConnectionState, PopAgentClient } from "../api/client";
import { MarkdownText } from "../components/MarkdownText";
import { DEFAULT_PROCESS_PREFS, loadAndroidAsrMode, loadProcessPrefs, loadTtsPrefs, type ProcessPrefs } from "../storage/hosts";
import { LIGHT_THEME, type AppTheme } from "../theme";
import { SequentialAudioPlayer } from "../voice/audio-session";
import type {
	ActionItem,
	ApprovalDecision,
	AttachmentRef,
	ErrorBlock,
	MessageBlock,
	ModelOption,
	PairedHost,
	RunningState,
	Snapshot,
	ThinkingBlock,
	ToolBlock,
	UiMessage,
} from "../types";
import { SessionsModal } from "./SessionsModal";
import { VoiceCallModal } from "./VoiceCallModal";

type ProcessGroupView = {
	key: string;
	thinking: ThinkingBlock | null;
	tools: ToolBlock[];
};

type TurnSegment =
	| { kind: "process"; groups: ProcessGroupView[] }
	| { kind: "text"; text: string; index: number }
	| { kind: "error"; block: ErrorBlock; index: number };

type StagedAttachment = AttachmentRef & { localUri?: string };

type UserContentPart = { kind: "text"; text: string } | { kind: "image"; alt: string; url: string };

/** 与 Web 版 `web/src/attachments.ts` 对齐：把图片附件写入消息正文 Markdown 引用，确保电脑端和手机端刷新后都可见 */
function buildImagesMarkdown(attachments: AttachmentRef[]): string {
	const lines = attachments
		.filter((item) => item.kind === "image")
		.map((item) => `![${item.name}](/api/uploads/${item.id})`);
	return lines.length > 0 ? `\n\n${lines.join("\n")}` : "";
}

/** 解析用户气泡里的 `![alt](url)` 图片引用与正文文本 */
function parseUserContentParts(raw: string): UserContentPart[] {
	const parts: UserContentPart[] = [];
	const regex = /!\[([^\]]*)\]\(([^)\s]+)\)/g;
	let cursor = 0;
	let match: RegExpExecArray | null;
	while ((match = regex.exec(raw)) !== null) {
		if (match.index > cursor) {
			const before = raw.slice(cursor, match.index).trim();
			if (before) parts.push({ kind: "text", text: before });
		}
		parts.push({ kind: "image", alt: match[1] || "图片", url: match[2] });
		cursor = match.index + match[0].length;
	}
	if (cursor < raw.length) {
		const tail = raw.slice(cursor).trim();
		if (tail) parts.push({ kind: "text", text: tail });
	}
	return parts;
}

function resolveMediaUrl(hostBaseUrl: string, rawUrl: string): string {
	const trimmed = rawUrl.trim();
	if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith("file://") || trimmed.startsWith("data:")) {
		return trimmed;
	}
	const base = hostBaseUrl.replace(/\/+$/, "");
	return trimmed.startsWith("/") ? `${base}${trimmed}` : `${base}/${trimmed}`;
}

/** 1:1 复刻 Web 版 `web/src/turn-segments.ts`：按发生顺序切片，思考与工具按「想 → 调工具」分组，同类报错合并计数 */
function buildTurnSegments(blocks: MessageBlock[]): {
	segments: TurnSegment[];
	thinkingCount: number;
	toolCount: number;
} {
	const segments: TurnSegment[] = [];
	let current: Extract<TurnSegment, { kind: "process" }> | null = null;
	let thinkingCount = 0;
	let toolCount = 0;

	for (let index = 0; index < blocks.length; index += 1) {
		const block = blocks[index];
		if (!block) continue;
		if (block.kind === "thinking" || block.kind === "tool") {
			if (!current) {
				current = { kind: "process", groups: [] };
				segments.push(current);
			}
			if (block.kind === "thinking") {
				thinkingCount += 1;
				current.groups.push({ key: `think-${index}`, thinking: block, tools: [] });
				continue;
			}
			toolCount += 1;
			const lastGroup = current.groups[current.groups.length - 1];
			if (lastGroup) lastGroup.tools.push(block);
			else current.groups.push({ key: `lead-${index}`, thinking: null, tools: [block] });
			continue;
		}
		current = null;
		if (block.kind === "text") {
			segments.push({ kind: "text", text: block.text, index });
			continue;
		}
		segments.push({ kind: "error", block, index });
	}

	const errorLastAt = new Map<string, number>();
	const errorCounts = new Map<string, number>();
	for (let index = 0; index < segments.length; index += 1) {
		const seg = segments[index];
		if (!seg || seg.kind !== "error") continue;
		const key = `${seg.block.code}\u0000${seg.block.message}`;
		errorLastAt.set(key, index);
		errorCounts.set(key, (errorCounts.get(key) ?? 0) + (seg.block.count ?? 1));
	}
	if (errorLastAt.size === 0) return { segments, thinkingCount, toolCount };

	const merged: TurnSegment[] = [];
	for (let index = 0; index < segments.length; index += 1) {
		const seg = segments[index];
		if (!seg) continue;
		if (seg.kind !== "error") {
			merged.push(seg);
			continue;
		}
		const key = `${seg.block.code}\u0000${seg.block.message}`;
		if (errorLastAt.get(key) !== index) continue;
		merged.push({ kind: "error", block: { ...seg.block, count: errorCounts.get(key) ?? 1 }, index });
	}
	return { segments: merged, thinkingCount, toolCount };
}

/** 1:1 复刻 Web 版 `web/src/process-fold.ts`：最后一段结论之前的全部过程与中间说明统一收进单条折叠栏 */
function computeFoldLayout(segments: readonly TurnSegment[]) {
	let firstProcessAt = -1;
	let lastProcessAt = -1;
	let lastAnswerAt = -1;
	segments.forEach((seg, index) => {
		if (seg.kind === "process") {
			if (firstProcessAt < 0) firstProcessAt = index;
			lastProcessAt = index;
			return;
		}
		if (seg.kind === "error" || seg.text.trim() !== "") lastAnswerAt = index;
	});
	const hasProcess = firstProcessAt >= 0;
	return {
		firstProcessAt,
		lastProcessAt,
		lastAnswerAt,
		hasProcess,
		hasAnswer: hasProcess && lastAnswerAt >= 0,
		insideFold: (index: number) => hasProcess && index < lastAnswerAt,
	};
}

function resolveProcessView(input: {
	running: boolean;
	prefs: ProcessPrefs;
	manual: boolean | null;
}): "all" | "collapsed" {
	if (input.manual !== null) return input.manual ? "all" : "collapsed";
	if (input.running) return input.prefs.autoFoldRunning ? "collapsed" : "all";
	if (input.prefs.autoCollapse) return "collapsed";
	return input.prefs.thinkingOpen || input.prefs.toolOpen ? "all" : "collapsed";
}

function lastOpenAssistantId(messages: readonly UiMessage[]): string | null {
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const msg = messages[i];
		if (msg.role === "assistant" && msg.endedAt === undefined) return msg.id;
	}
	return null;
}

function formatDurationCompact(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "";
	const sec = Math.max(1, Math.round(ms / 1000));
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	const rem = sec % 60;
	return rem > 0 ? `${min}m${rem}s` : `${min}m`;
}

function formatClockTime(ts?: number | null): string {
	if (!ts || !Number.isFinite(ts)) return "";
	const d = new Date(ts);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function compactTokens(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return "0";
	if (n < 1000) return String(Math.round(n));
	if (n < 1_000_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
	return `${(n / 1_000_000).toFixed(2).replace(/\.00$/, "")}M`;
}

function formatUsageSummary(usage?: UiMessage["usage"]): string[] {
	if (!usage) return [];
	const items: string[] = [];
	if (usage.input > 0) items.push(`in ${compactTokens(usage.input)}`);
	if (usage.output > 0) items.push(`out ${compactTokens(usage.output)}`);
	const cacheTotal = (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
	if (cacheTotal > 0) items.push(`cache ${compactTokens(cacheTotal)}`);
	if (typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost > 0) {
		items.push(`$${usage.cost < 0.01 ? usage.cost.toFixed(4) : usage.cost.toFixed(2)}`);
	}
	return items;
}

function extractPlainTextOfMessage(item: UiMessage): string {
	return item.blocks
		.filter((b): b is { kind: "text"; text: string } => b.kind === "text")
		.map((b) => b.text.trim())
		.filter(Boolean)
		.join("\n\n");
}

const THINKING_LEVEL_LABELS: Record<string, string> = {
	off: "关",
	minimal: "最低",
	low: "低",
	medium: "中",
	high: "高",
	xhigh: "很高",
	max: "最高",
};

function formatThinkingLevel(level?: string | null): string {
	const key = (level ?? "").trim();
	if (!key) return "默认";
	return THINKING_LEVEL_LABELS[key] ?? key;
}

/** 格式化模型名用于显示（保留核心模型名，去掉冗长 provider/ 前缀但保留清晰辨识度） */
function formatModelDisplay(modelId?: string | null, models?: ModelOption[]): string {
	const raw = (modelId ?? "").trim();
	if (!raw) return "";
	const matched = models?.find((m) => m.id === raw);
	if (matched?.label && matched.label.trim()) return matched.label.trim();
	const slash = raw.lastIndexOf("/");
	return slash >= 0 && slash < raw.length - 1 ? raw.slice(slash + 1) : raw;
}

function ThinkingRow({ block, defaultOpen, theme }: { block: ThinkingBlock; defaultOpen: boolean; theme: AppTheme }) {
	const [open, setOpen] = useState(defaultOpen);
	const preview = block.text.replace(/\s+/g, " ").trim();

	return (
		<View style={[styles.thinkingBlock, { backgroundColor: theme.bgElev }]}>
			<Pressable style={styles.thinkingHead} onPress={() => setOpen((v) => !v)}>
				<Text style={[styles.thinkingLabel, { color: theme.textWhisper }]}>思考</Text>
				<Text style={[styles.thinkingPreview, { color: theme.textWhisper }]} numberOfLines={1}>
					{preview}
				</Text>
				<Text style={[styles.thinkingCaret, { color: theme.textWhisper }]}>{open ? "▾" : "▸"}</Text>
			</Pressable>
			{open ? (
				<View style={[styles.thinkingBodyWrap, { borderTopColor: theme.border }]}>
					<Text style={[styles.thinkingBody, { color: theme.textDim }]} selectable>
						{block.text.trim()}
					</Text>
				</View>
			) : null}
		</View>
	);
}

function ToolRow({ block, defaultOpen, theme }: { block: ToolBlock; defaultOpen: boolean; theme: AppTheme }) {
	const [open, setOpen] = useState(defaultOpen);
	const statusSymbol =
		block.status === "running" ? "…" : block.status === "ok" ? "✓" : block.status === "failed" ? "✕" : "■";
	const statusColor =
		block.status === "running"
			? theme.accent
			: block.status === "ok"
				? theme.green
				: block.status === "failed"
					? theme.red
					: theme.textFaint;

	return (
		<View style={[styles.toolRowWrap, { backgroundColor: open ? theme.bgElev : "transparent" }]}>
			<Pressable style={styles.toolHead} onPress={() => setOpen((v) => !v)}>
				<Text style={[styles.toolIcon, { color: statusColor }]}>{statusSymbol}</Text>
				<Text style={[styles.toolName, { color: theme.textDim }]} numberOfLines={1}>
					{block.name}
				</Text>
				<Text style={[styles.toolArgs, { color: theme.textWhisper }]} numberOfLines={1}>
					{block.argsSummary}
				</Text>
				{block.outputExcerpt ? (
					<Text style={[styles.thinkingCaret, { color: theme.textWhisper }]}>{open ? "▾" : "▸"}</Text>
				) : null}
			</Pressable>
			{open && block.outputExcerpt ? (
				<View style={[styles.toolOutputWrap, { backgroundColor: theme.codeBg, borderColor: theme.codeBorder }]}>
					<Text style={[styles.toolOutput, { color: theme.textDim }]} selectable>
						{block.outputExcerpt}
					</Text>
				</View>
			) : null}
		</View>
	);
}

function AssistantMessageView({
	item,
	models,
	fallbackModel,
	engineLabel,
	live,
	streamingExtra,
	activeTool,
	awaitingApproval,
	processPrefs,
	isReading,
	onToggleRead,
	onCopy,
	copied,
	theme,
}: {
	item: UiMessage;
	models?: ModelOption[];
	fallbackModel?: string | null;
	engineLabel: string;
	live: boolean;
	streamingExtra: string;
	activeTool: RunningState["activeTool"];
	awaitingApproval: boolean;
	processPrefs: ProcessPrefs;
	isReading: boolean;
	onToggleRead: (msgId: string, text: string) => void;
	onCopy: (msgId: string, text: string) => void;
	copied: boolean;
	theme: AppTheme;
}) {
	const running = live && item.endedAt === undefined;
	const [manualOpen, setManualOpen] = useState<boolean | null>(null);
	const wasRunningRef = useRef(running);

	// 复刻 Web `shouldForgetManual`：跑完那一帧把手动展开状态交回设置默认（跑完自动收起）
	useEffect(() => {
		if (wasRunningRef.current && !running) {
			setManualOpen(null);
		}
		wasRunningRef.current = running;
	}, [running]);

	// 正在流式的这条消息：将增量 delta 合并到末尾正文块（不再在列表底部另画第二条重复气泡）
	const effectiveBlocks = useMemo<MessageBlock[]>(() => {
		if (!live || !streamingExtra) return item.blocks;
		const copy = [...item.blocks];
		const last = copy[copy.length - 1];
		if (last && last.kind === "text") {
			copy[copy.length - 1] = { ...last, text: last.text + streamingExtra };
		} else {
			copy.push({ kind: "text", text: streamingExtra });
		}
		return copy;
	}, [item.blocks, live, streamingExtra]);

	const { segments, thinkingCount, toolCount } = useMemo(() => buildTurnSegments(effectiveBlocks), [effectiveBlocks]);
	const layout = useMemo(() => computeFoldLayout(segments), [segments]);
	const view = resolveProcessView({ running, prefs: processPrefs, manual: manualOpen });
	const showAll = view === "all";

	const modelLabel = formatModelDisplay(item.model || fallbackModel, models);
	const stamp = formatClockTime(item.endedAt ?? item.ts);
	const durationLabel = item.endedAt && item.ts ? formatDurationCompact(item.endedAt - item.ts) : "";
	const usageParts = useMemo(() => formatUsageSummary(item.usage), [item.usage]);
	const fullReplyText = useMemo(() => extractPlainTextOfMessage(item), [item]);

	const summaryParts: string[] = [];
	if (thinkingCount > 0) summaryParts.push(`${thinkingCount} 段思考`);
	if (toolCount > 0) summaryParts.push(`${toolCount} 次工具`);
	if (durationLabel) summaryParts.push(`耗时 ${durationLabel}`);
	const foldSummary = summaryParts.join(" · ") || "执行过程";

	const foldButton = (
		<Pressable style={styles.processToggle} onPress={() => setManualOpen(!showAll)}>
			<Text style={[styles.processCaret, { color: theme.textFaint }]}>{showAll ? "▾" : "▸"}</Text>
			<Text style={[styles.processSummary, { color: theme.textDim }]}>{foldSummary}</Text>
		</Pressable>
	);

	return (
		<View style={styles.assistantTurn}>
			{/* Web 版 `.msg-head`：蓝色模型名抬头 + 生成中徽标 / 轻灰时间尾注 */}
			<View style={styles.msgHead}>
				{modelLabel ? (
					<Text style={[styles.msgModel, { color: theme.accent }]} numberOfLines={1}>
						{modelLabel}
					</Text>
				) : (
					<Text style={[styles.msgRole, { color: theme.textDim }]} numberOfLines={1}>
						{engineLabel}
					</Text>
				)}
				{running ? (
					<View style={[styles.liveBadge, { backgroundColor: theme.accentSoft }]}>
						<Text style={[styles.liveBadgeText, { color: theme.accent }]}>
							{awaitingApproval ? "等待审批" : "生成中"}
						</Text>
					</View>
				) : null}
				{item.stopped ? <Text style={[styles.msgStoppedTag, { color: theme.textFaint }]}>已停止</Text> : null}
			</View>

			{segments.map((seg, idx) => {
				if (seg.kind === "process") {
					if (view === "collapsed") {
						return idx === layout.firstProcessAt ? (
							<View key={`${item.id}-fold-${idx}`} style={styles.processWrap}>
								{foldButton}
							</View>
						) : null;
					}
					const visibleGroups = seg.groups
						.map((group) => ({
							...group,
							tools: group.tools.filter((tool) => !(running && tool.status === "running")),
						}))
						.filter((group) => group.thinking !== null || group.tools.length > 0);
					const groupsNode =
						visibleGroups.length > 0 ? (
							<View style={styles.processExpandedList}>
								{visibleGroups.map((group) => (
									<View key={group.key} style={styles.processGroup}>
										{group.thinking ? (
											<ThinkingRow block={group.thinking} defaultOpen={processPrefs.thinkingOpen} theme={theme} />
										) : null}
										{group.tools.map((tool, tIdx) => (
											<ToolRow
												key={tool.toolCallId || `${group.key}-${tIdx}`}
												block={tool}
												defaultOpen={processPrefs.toolOpen}
												theme={theme}
											/>
										))}
									</View>
								))}
							</View>
						) : null;
					if (idx !== layout.firstProcessAt) {
						return groupsNode ? (
							<View key={`${item.id}-proc-${idx}`} style={styles.processWrap}>
								{groupsNode}
							</View>
						) : null;
					}
					return (
						<View key={`${item.id}-fold-${idx}`} style={styles.processWrap}>
							{foldButton}
							{groupsNode}
						</View>
					);
				}

				if (seg.kind === "text") {
					if (seg.text.trim() === "") return null;
					// 复刻 Web `hidesNarration`：折叠态下隐藏最后结论之前的中间说明
					if (
						view === "collapsed" &&
						layout.hasProcess &&
						(layout.insideFold(idx) || (!running && !layout.hasAnswer))
					) {
						return null;
					}
					return <MarkdownText key={`${item.id}-t-${seg.index}`} text={seg.text} theme={theme} />;
				}

				return (
					<View
						key={`${item.id}-e-${seg.index}`}
						style={[styles.errorBox, { backgroundColor: theme.redBg, borderColor: theme.red }]}
					>
						<Text style={[styles.errorBoxText, { color: theme.redText }]}>
							✕ {seg.block.message}
							{seg.block.count && seg.block.count > 1 ? ` (×${seg.block.count})` : ""}
						</Text>
					</View>
				);
			})}

			{/* 正在跑的那一步工具或思考提示，固定贴在本条助手消息最底部（不再另起第二块气泡） */}
			{running && activeTool ? (
				<Text style={[styles.activeToolText, { color: theme.textDim }]} numberOfLines={1}>
					… 正在执行 {activeTool.name} · {activeTool.argsSummary}
				</Text>
			) : running && segments.length === 0 ? (
				<Text style={[styles.thinkingPlaceholder, { color: theme.textFaint }]}>
					{awaitingApproval ? "等待你在上方审批…" : "思考中…"}
				</Text>
			) : null}

			{/* 1:1 复刻 Web 版 `.msg-foot`：用量 (in/out/cache/$) · 朗读/停止 · 复制 · 完整日期时间 */}
			<View style={[styles.msgFoot, { borderTopColor: theme.border }]}>
				{usageParts.length > 0 ? (
					<Text style={[styles.msgUsageText, { color: theme.textFaint }]}>{usageParts.join(" · ")}</Text>
				) : null}

				{!running && fullReplyText ? (
					<Pressable style={styles.footActionBtn} onPress={() => onToggleRead(item.id, fullReplyText)}>
						<Text
							style={[
								styles.footActionText,
								{ color: isReading ? theme.accent : theme.textFaint },
								isReading && styles.footActionActive,
							]}
						>
							{isReading ? "■ 停止" : "朗读"}
						</Text>
					</Pressable>
				) : null}

				{!running && fullReplyText ? (
					<Pressable style={styles.footActionBtn} onPress={() => onCopy(item.id, fullReplyText)}>
						<Text style={[styles.footActionText, { color: copied ? theme.green : theme.textFaint }]}>
							{copied ? "已复制" : "复制"}
						</Text>
					</Pressable>
				) : null}

				{stamp ? <Text style={[styles.footStampRight, { color: theme.textFaint }]}>{stamp}</Text> : null}
			</View>
		</View>
	);
}

/** 模型选择弹层：对话页顶栏和「设置」tab 共用（2026-12-05 导出给 SettingsScreen） */
export function ModelPickerModal({
	visible,
	models,
	currentModelId,
	theme,
	onSelect,
	onClose,
}: {
	visible: boolean;
	models: ModelOption[];
	currentModelId?: string | null;
	theme: AppTheme;
	onSelect: (modelId: string) => void;
	onClose: () => void;
}) {
	return (
		<Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
			<Pressable style={styles.pickerBackdrop} onPress={onClose}>
				<Pressable
					style={[styles.pickerSheet, { backgroundColor: theme.bg, borderColor: theme.border }]}
					onPress={() => undefined}
				>
					<View style={[styles.pickerHead, { borderBottomColor: theme.border }]}>
						<Text style={[styles.pickerTitle, { color: theme.text }]}>切换模型</Text>
						<Pressable style={styles.pickerCloseBtn} onPress={onClose}>
							<Text style={[styles.pickerCloseText, { color: theme.textFaint }]}>完成</Text>
						</Pressable>
					</View>
					<ScrollView style={styles.pickerList} showsVerticalScrollIndicator={false}>
						{models.length === 0 ? (
							<Text style={[styles.pickerEmpty, { color: theme.textFaint }]}>当前引擎暂无可选模型</Text>
						) : (
							models.map((item) => {
								const active = item.id === currentModelId;
								return (
									<Pressable
										key={item.id}
										style={[styles.pickerRow, active && { backgroundColor: theme.accentSoft }]}
										onPress={() => {
											onSelect(item.id);
											onClose();
										}}
									>
										<View style={styles.pickerRowText}>
											<Text
												style={[
													styles.pickerLabel,
													{ color: active ? theme.accent : theme.text },
													active && styles.pickerLabelActive,
												]}
												numberOfLines={1}
											>
												{item.label || item.id}
											</Text>
											{item.label && item.label !== item.id ? (
												<Text style={[styles.pickerId, { color: theme.textFaint }]} numberOfLines={1}>
													{item.id}
												</Text>
											) : null}
										</View>
										{active ? <Text style={[styles.pickerCheck, { color: theme.accent }]}>✓</Text> : null}
									</Pressable>
								);
							})
						)}
					</ScrollView>
				</Pressable>
			</Pressable>
		</Modal>
	);
}

/** 思考强度选择弹层：对话页顶栏和「设置」tab 共用 */
export function ThinkingPickerModal({
	visible,
	levels,
	currentLevel,
	theme,
	onSelect,
	onClose,
}: {
	visible: boolean;
	levels: string[];
	currentLevel?: string | null;
	theme: AppTheme;
	onSelect: (level: string) => void;
	onClose: () => void;
}) {
	return (
		<Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
			<Pressable style={styles.pickerBackdrop} onPress={onClose}>
				<Pressable
					style={[styles.pickerSheet, { backgroundColor: theme.bg, borderColor: theme.border }]}
					onPress={() => undefined}
				>
					<View style={[styles.pickerHead, { borderBottomColor: theme.border }]}>
						<Text style={[styles.pickerTitle, { color: theme.text }]}>思考强度</Text>
						<Pressable style={styles.pickerCloseBtn} onPress={onClose}>
							<Text style={[styles.pickerCloseText, { color: theme.textFaint }]}>完成</Text>
						</Pressable>
					</View>
					<ScrollView style={styles.pickerList} showsVerticalScrollIndicator={false}>
						{levels.map((level) => {
							const active = level === currentLevel;
							const label = formatThinkingLevel(level);
							return (
								<Pressable
									key={level}
									style={[styles.pickerRow, active && { backgroundColor: theme.accentSoft }]}
									onPress={() => {
										onSelect(level);
										onClose();
									}}
								>
									<View style={styles.pickerRowText}>
										<Text
											style={[
												styles.pickerLabel,
												{ color: active ? theme.accent : theme.text },
												active && styles.pickerLabelActive,
											]}
											numberOfLines={1}
										>
											{label}
										</Text>
										{label !== level ? (
											<Text style={[styles.pickerId, { color: theme.textFaint }]} numberOfLines={1}>
												{level}
											</Text>
										) : null}
									</View>
									{active ? <Text style={[styles.pickerCheck, { color: theme.accent }]}>✓</Text> : null}
								</Pressable>
							);
						})}
					</ScrollView>
				</Pressable>
			</Pressable>
		</Modal>
	);
}

/** 对齐 Web 版 `VoiceInputBadge` 的精致线性电容麦矢量图标（纯 RN 几何绘制，零字符集依赖） */
function MicGlyph({ color }: { color: string }) {
	return (
		<View style={micStyles.wrap}>
			{/* 麦头圆角胶囊 */}
			<View style={[micStyles.capsule, { borderColor: color, backgroundColor: `${color}22` }]} />
			{/* U 型托架弧 */}
			<View style={[micStyles.arc, { borderColor: color }]} />
			{/* 底部竖杆与横底座 */}
			<View style={[micStyles.stem, { backgroundColor: color }]} />
			<View style={[micStyles.base, { backgroundColor: color }]} />
		</View>
	);
}

/** 对齐 Web 版 `StopGlyph`：听写中红色圆角停止方块 */
function StopGlyph({ color }: { color: string }) {
	return <View style={[micStyles.stopSquare, { backgroundColor: color }]} />;
}

const micStyles = StyleSheet.create({
	wrap: {
		width: 18,
		height: 18,
		alignItems: "center",
		justifyContent: "flex-start",
	},
	capsule: {
		width: 6.5,
		height: 9.5,
		borderRadius: 3.25,
		borderWidth: 1.6,
		marginTop: 1,
	},
	arc: {
		width: 11.5,
		height: 6,
		borderBottomLeftRadius: 6,
		borderBottomRightRadius: 6,
		borderWidth: 1.6,
		borderTopWidth: 0,
		marginTop: -4.2,
	},
	stem: {
		width: 1.6,
		height: 2.3,
	},
	base: {
		width: 6.5,
		height: 1.6,
		borderRadius: 0.8,
	},
	stopSquare: {
		width: 9,
		height: 9,
		borderRadius: 2.2,
	},
});

export function ChatScreen({
	host,
	client,
	connection,
	connectionDetail,
	snapshot,
	streamingExtra,
	theme = LIGHT_THEME,
	onOpenHosts,
	onToggleTheme,
}: {
	host: PairedHost;
	client: PopAgentClient;
	connection: ConnectionState;
	connectionDetail: string;
	snapshot: Snapshot | null;
	streamingExtra: string;
	theme?: AppTheme;
	onOpenHosts: () => void;
	onToggleTheme?: () => void;
}) {
	const [draft, setDraft] = useState("");
	const [inputFocused, setInputFocused] = useState(false);
	const [attachments, setAttachments] = useState<StagedAttachment[]>([]);
	const [previewImageUrl, setPreviewImageUrl] = useState<string | null>(null);
	const [uploading, setUploading] = useState(false);
	const [sending, setSending] = useState(false);
	const [sessionsOpen, setSessionsOpen] = useState(false);
	const [voiceOpen, setVoiceOpen] = useState(false);
	const [promptsOpen, setPromptsOpen] = useState(false);
	const [gitBranch, setGitBranch] = useState<string | null>(null);
	const [thinkBusy, setThinkBusy] = useState(false);
	const thinkGuardRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const [processPrefs, setProcessPrefs] = useState<ProcessPrefs>(DEFAULT_PROCESS_PREFS);
	const [copiedId, setCopiedId] = useState<string | null>(null);
	const [readingMsgId, setReadingMsgId] = useState<string | null>(null);
	const [dictating, setDictating] = useState(false);
	const listRef = useRef<FlatList<UiMessage> | null>(null);
	const lastApprovalIdRef = useRef<string | null>(null);
	const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const readAbortRef = useRef<AbortController | null>(null);
	const fallbackAudioRef = useRef(new SequentialAudioPlayer());
	const draftRef = useRef(draft);
	draftRef.current = draft;
	const dictatingRef = useRef(false);
	const dictationPrefixRef = useRef("");
	const dictationSubsRef = useRef<Array<{ remove(): void } | null>>([]);

	useEffect(() => {
		void loadProcessPrefs().then(setProcessPrefs);
		return () => {
			if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
			readAbortRef.current?.abort();
			fallbackAudioRef.current.stop();
		};
	}, []);

	const handleCopyMessage = (msgId: string, text: string) => {
		if (!text.trim()) return;
		PopVoiceCall.copyText(text);
		void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
		setCopiedId(msgId);
		if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
		copyTimerRef.current = setTimeout(() => {
			setCopiedId((cur) => (cur === msgId ? null : cur));
		}, 2000);
	};

	const stopReadAloud = async () => {
		readAbortRef.current?.abort();
		readAbortRef.current = null;
		setReadingMsgId(null);
		if (PopVoiceCall.isAvailable) {
			await PopVoiceCall.stopSpeaking();
		} else {
			fallbackAudioRef.current.stop();
		}
	};

	const handleToggleReadAloud = async (msgId: string, text: string) => {
		void Haptics.selectionAsync();
		if (readingMsgId === msgId) {
			await stopReadAloud();
			return;
		}
		await stopReadAloud();
		const controller = new AbortController();
		readAbortRef.current = controller;
		setReadingMsgId(msgId);
		const prefs = await loadTtsPrefs();
		let playedAny = false;
		let cancelled = false;
		try {
			await client.streamTts(text, {
				provider: prefs.provider,
				voice: prefs.voice,
				rate: prefs.rate,
				concise: false,
				signal: controller.signal,
				onSegment: async (seg) => {
					if (controller.signal.aborted || cancelled) return;
					playedAny = true;
					if (PopVoiceCall.isAvailable) {
						const r = await PopVoiceCall.speakAudioBase64(seg.audioBase64, "mp3");
						if (r.cancelled) cancelled = true;
					} else {
						await fallbackAudioRef.current.playBase64Segment(seg.audioBase64, seg.contentType, seg.index);
					}
				},
			});
			if (!playedAny && !controller.signal.aborted && !cancelled && PopVoiceCall.isAvailable) {
				await PopVoiceCall.speakSystemTts(text, 0.52, "zh-CN");
			}
		} finally {
			if (readAbortRef.current === controller) {
				readAbortRef.current = null;
				setReadingMsgId(null);
			}
		}
	};

	const approval = snapshot?.pendingApproval ?? null;
	const running = snapshot?.running;
	const activeConversationId = snapshot?.active.conversationId ?? null;
	const runningConvIds = useMemo(() => {
		const ids = new Set<string>();
		if (running && running.status !== "idle" && running.conversationId) {
			ids.add(running.conversationId);
		}
		for (const [id, state] of Object.entries(snapshot?.runningByConversation ?? {})) {
			if (state && state.status !== "idle") ids.add(id);
		}
		return ids;
	}, [running, snapshot?.runningByConversation]);
	const isBusy =
		(running?.status === "streaming" || running?.status === "awaiting_approval") &&
		(!running?.conversationId || running.conversationId === activeConversationId);
	const isActiveRunning = isBusy || Boolean(activeConversationId && runningConvIds.has(activeConversationId));
	const hasOtherRunning =
		runningConvIds.size > (activeConversationId && runningConvIds.has(activeConversationId) ? 1 : 0);
	const messages = snapshot?.active.messages ?? [];
	const liveMessageId = isBusy ? lastOpenAssistantId(messages) : null;
	const pendingLiveText = liveMessageId === null ? (running?.streamingText ?? "") + streamingExtra : "";
	const reversedMessages = useMemo(() => [...messages].reverse(), [messages]);
	const models = snapshot?.models ?? [];
	const fallbackModelId = models[0]?.id ?? null;
	const currentModelLabel =
		formatModelDisplay(snapshot?.model, models) ||
		formatModelDisplay(fallbackModelId, models) ||
		"选择模型";
	const activeConvMeta = snapshot?.conversations.find((c) => c.id === activeConversationId);
	const matchedProjectByConv = snapshot?.piProjects?.find((p) =>
		p.sessions.some((s) => s.id === activeConversationId),
	);
	const activeWorkspace =
		snapshot?.active.workspace ||
		activeConvMeta?.workspace ||
		matchedProjectByConv?.cwd ||
		snapshot?.workspace ||
		"";
	const matchedProject =
		matchedProjectByConv ||
		snapshot?.piProjects?.find((p) => p.cwd === activeWorkspace);
	const currentProjectName =
		matchedProject?.name ||
		activeWorkspace.replace(/\/+$/, "").split("/").filter(Boolean).pop() ||
		"默认项目";
	const actions: ActionItem[] = snapshot?.actions ?? [];

	useEffect(() => {
		let alive = true;
		if (connection !== "connected" || !activeWorkspace) {
			setGitBranch(null);
			return;
		}
		void client.fetchGitBranch(activeWorkspace).then((res) => {
			if (!alive) return;
			setGitBranch(res.isRepo ? res.branch : null);
		});
		return () => {
			alive = false;
		};
	}, [client, connection, activeWorkspace, activeConversationId]);

	const activeEngineLabel = useMemo(() => {
		const id = snapshot?.engine ?? "pi";
		const matched = snapshot?.engines?.find((e) => e.name === id);
		return matched?.label || id;
	}, [snapshot?.engine, snapshot?.engines]);

	// 会话标题：依次从 conversations / piProjects / active.title 查找，绝不回落到 host.name 避免顶部重复显示两次电脑名
	const activeConvTitle = useMemo(() => {
		const activeId = snapshot?.active.conversationId;
		if (activeId) {
			const fromFlat = snapshot?.conversations.find((c) => c.id === activeId)?.title?.trim();
			if (fromFlat) return fromFlat;
			for (const proj of snapshot?.piProjects ?? []) {
				const hit = proj.sessions.find((s) => s.id === activeId)?.title?.trim();
				if (hit) return hit;
			}
		}
		const fromActive = snapshot?.active.title?.trim();
		if (fromActive) return fromActive;
		return "新会话";
	}, [snapshot?.active.conversationId, snapshot?.active.title, snapshot?.conversations, snapshot?.piProjects]);

	useEffect(() => {
		listRef.current?.scrollToOffset({ offset: 0, animated: false });
	}, [activeConversationId]);

	useEffect(() => {
		if (approval && approval.requestId !== lastApprovalIdRef.current) {
			lastApprovalIdRef.current = approval.requestId;
			void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
		} else if (!approval) {
			lastApprovalIdRef.current = null;
		}
	}, [approval]);

	const pickAndUploadPhoto = async (source: "camera" | "library") => {
		if (uploading) return;
		try {
			const perm =
				source === "camera"
					? await ImagePicker.requestCameraPermissionsAsync()
					: await ImagePicker.requestMediaLibraryPermissionsAsync();
			if (!perm.granted) {
				Alert.alert("需要权限", source === "camera" ? "请在系统设置中允许相机权限" : "请在系统设置中允许访问相册");
				return;
			}
			const result =
				source === "camera"
					? await ImagePicker.launchCameraAsync({ mediaTypes: ["images"], quality: 0.78 })
					: await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], quality: 0.78 });
			if (result.canceled || !result.assets?.[0]) return;
			const asset = result.assets[0];
			setUploading(true);
			const bytes = await new ExpoFile(asset.uri).bytes();
			const name = asset.fileName || `photo-${Date.now()}.jpg`;
			const mime = asset.mimeType || "image/jpeg";
			const uploaded = await client.uploadAttachment(bytes, { name, mime });
			setUploading(false);
			if (!uploaded.ok) {
				Alert.alert("上传失败", uploaded.error);
				return;
			}
			void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
			setAttachments((prev) => [...prev, { ...uploaded.attachment, localUri: asset.uri }]);
		} catch (err) {
			setUploading(false);
			Alert.alert("图片处理失败", err instanceof Error ? err.message : "无法读取图片");
		}
	};

	const openPhotoPicker = () => {
		Alert.alert("添加图片", "选择图片来源", [
			{ text: "拍照", onPress: () => void pickAndUploadPhoto("camera") },
			{ text: "从相册选择", onPress: () => void pickAndUploadPhoto("library") },
			{ text: "取消", style: "cancel" },
		]);
	};

	const sendTextNow = async (rawText: string, stagedAttachments: StagedAttachment[] = []) => {
		const text = rawText.trim();
		if ((!text && stagedAttachments.length === 0) || sending) return;
		setSending(true);
		listRef.current?.scrollToOffset({ offset: 0, animated: true });
		const cleanRefs: AttachmentRef[] = stagedAttachments.map(({ localUri: _localUri, ...ref }) => ref);
		const imgMd = buildImagesMarkdown(cleanRefs);
		const bodyText = text ? `${text}${imgMd}` : imgMd ? imgMd.trim() : "请查看这张图片";
		const res = await client.sendMessage(bodyText, {
			conversationId: activeConversationId ?? undefined,
			mode: isBusy ? "steer" : "now",
			attachments: cleanRefs,
		});
		setSending(false);
		return res;
	};

	const stopInlineDictation = () => {
		if (!dictatingRef.current) return;
		dictatingRef.current = false;
		setDictating(false);
		for (const sub of dictationSubsRef.current) sub?.remove();
		dictationSubsRef.current = [];
		void PopVoiceCall.stopSession();
	};

	useEffect(() => {
		return () => {
			if (dictatingRef.current) {
				dictatingRef.current = false;
				for (const sub of dictationSubsRef.current) sub?.remove();
				dictationSubsRef.current = [];
				void PopVoiceCall.stopSession();
			}
		};
	}, []);

	// 切换会话时停止当前输入框听写，防止串会话
	useEffect(() => {
		stopInlineDictation();
	}, [activeConversationId]);

	const toggleInlineDictation = async () => {
		if (dictatingRef.current) {
			void Haptics.selectionAsync();
			stopInlineDictation();
			return;
		}
		if (!PopVoiceCall.isAvailable) {
			Alert.alert("语音听写不可用", "当前环境未包含原生语音识别模块");
			return;
		}
		if (Platform.OS === "android") {
			const granted = await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
			if (!granted) {
				const status = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO, {
					title: "需要麦克风权限",
					message: "语音输入需要访问麦克风将你说的话实时转成文字。",
					buttonPositive: "允许",
					buttonNegative: "取消",
				});
				if (status !== PermissionsAndroid.RESULTS.GRANTED) {
					Alert.alert("未授予麦克风权限", "请在系统设置中开启麦克风权限后重试");
					return;
				}
			}
		}

		void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
		const existing = draftRef.current;
		dictationPrefixRef.current = existing && !/[\s\n]$/.test(existing) ? `${existing} ` : existing;
		dictatingRef.current = true;
		setDictating(true);

		const subs = [
			PopVoiceCall.addListener("onPartialTranscript", (e) => {
				if (!dictatingRef.current) return;
				const nextText = typeof e.text === "string" ? e.text : "";
				// 跳过 Android 电脑端 ASR 的状态占位字
				if (!nextText || nextText === "正在收音…" || nextText === "电脑端识别中…") return;
				setDraft(`${dictationPrefixRef.current}${nextText}`);
			}),
			PopVoiceCall.addListener("onUtteranceFinal", (e) => {
				if (!dictatingRef.current) return;
				const finalText = typeof e.text === "string" ? e.text.trim() : "";
				if (finalText) {
					const committed = `${dictationPrefixRef.current}${finalText}`;
					dictationPrefixRef.current = `${committed} `;
					setDraft(committed);
				}
				// 定稿一句后自动续听下一句，直到用户再次点击停止或发送
				if (dictatingRef.current) {
					setTimeout(() => {
						if (dictatingRef.current) void PopVoiceCall.startListening();
					}, 120);
				}
			}),
			PopVoiceCall.addListener("onSessionError", (e) => {
				if (!dictatingRef.current) return;
				stopInlineDictation();
				if (e.message) Alert.alert("语音输入中断", e.message);
			}),
		];
		dictationSubsRef.current = subs;

		try {
			const asrMode = Platform.OS === "android" ? await loadAndroidAsrMode() : "auto";
			const res = await PopVoiceCall.startSession({
				locale: "zh-CN",
				silenceMs: 1800,
				speechThresholdDb: -24,
				bargeInThresholdDb: -21,
				preferOnDevice: true,
				dictationOnly: true,
				baseUrl: host.baseUrl,
				token: host.token,
				...(Platform.OS === "android" ? { asrMode } : {}),
			});
			if (!dictatingRef.current) return;
			if (!res.ok) {
				stopInlineDictation();
				Alert.alert("语音输入启动失败", "请稍后再试");
				return;
			}
			await PopVoiceCall.startListening();
		} catch (err) {
			stopInlineDictation();
			Alert.alert("语音输入启动失败", err instanceof Error ? err.message : "未知错误");
		}
	};

	const handleSend = async () => {
		stopInlineDictation();
		const text = draft.trim();
		if ((!text && attachments.length === 0) || sending) return;
		const pendingAttachments = attachments;
		setDraft("");
		setAttachments([]);
		const res = await sendTextNow(text, pendingAttachments);
		if (res && !res.ok) {
			setDraft(text);
			setAttachments(pendingAttachments);
		}
	};

	const handleApprove = async (requestId: string, decision: ApprovalDecision) => {
		void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
		await client.approve(requestId, decision);
	};

	const handleTriggerThink = () => {
		if (thinkBusy || isBusy || !activeConversationId) return;
		void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
		setThinkBusy(true);
		const timeoutSec = snapshot?.settings?.thinkTimeoutSec ?? 20;
		const count = Math.min(3, snapshot?.settings?.thinkCount ?? 3);
		if (thinkGuardRef.current) clearTimeout(thinkGuardRef.current);
		thinkGuardRef.current = setTimeout(() => setThinkBusy(false), (timeoutSec + 5) * 1000);
		void client.refreshActions(activeConversationId, count).finally(() => {
			if (thinkGuardRef.current) {
				clearTimeout(thinkGuardRef.current);
				thinkGuardRef.current = null;
			}
			setThinkBusy(false);
		});
	};

	const dotColor =
		connection === "connected"
			? theme.green
			: connection === "offline" || connection === "revoked"
				? theme.red
				: theme.amber;
	const hasSendContent = Boolean(draft.trim() || attachments.length > 0);

	return (
		<KeyboardAvoidingView
			style={[styles.root, { backgroundColor: theme.bg }]}
			behavior={Platform.OS === "ios" ? "padding" : undefined}
			keyboardVerticalOffset={Platform.OS === "ios" ? 8 : 0}
		>
			{/* 顶栏：会话标题（绝不重复显示电脑名）+ 电脑/引擎副标 + 精简快捷按钮 */}
			<View style={[styles.topBar, { backgroundColor: theme.bg, borderBottomColor: theme.border }]}>
				<Pressable style={styles.titleWrap} onPress={onOpenHosts}>
					<View style={styles.titleRow}>
						{isActiveRunning ? (
							<ActivityIndicator size="small" color={theme.accent} style={styles.titleSpinner} />
						) : null}
						<Text style={[styles.sessionTitle, { color: theme.text }]} numberOfLines={1}>
							{activeConvTitle}
						</Text>
					</View>
					<View style={styles.statusRow}>
						<View style={[styles.dot, { backgroundColor: dotColor }]} />
						<Text style={[styles.statusSub, { color: theme.textFaint }]} numberOfLines={1}>
							{connection === "connected" ? `${host.name} · ${activeEngineLabel}` : connectionDetail || connection}
						</Text>
					</View>
				</Pressable>

				<Pressable style={[styles.voiceBtn, { backgroundColor: theme.accent }]} onPress={() => setVoiceOpen(true)}>
					<Text style={[styles.voiceBtnText, { color: theme.onAccent }]}>语音</Text>
				</Pressable>
			</View>

			{/* 审批强提醒卡片 */}
			{approval ? (
				<View style={[styles.approvalBanner, { backgroundColor: theme.amberBg, borderBottomColor: theme.amberBorder }]}>
					<Text style={[styles.approvalTitle, { color: theme.amber }]}>! 需要审批 · {approval.toolName}</Text>
					<Text style={[styles.approvalArgs, { color: theme.text }]} numberOfLines={3}>
						{approval.argsSummary}
					</Text>
					{approval.riskNote ? (
						<Text style={[styles.approvalRisk, { color: theme.textDim }]}>{approval.riskNote}</Text>
					) : null}
					<View style={styles.approvalRow}>
						<Pressable
							style={[styles.approvalBtn, styles.btnAllow]}
							onPress={() => void handleApprove(approval.requestId, "once")}
						>
							<Text style={styles.approvalBtnText}>允许本次</Text>
						</Pressable>
						<Pressable
							style={[styles.approvalBtn, styles.btnAlways]}
							onPress={() => void handleApprove(approval.requestId, "always")}
						>
							<Text style={styles.approvalBtnText}>总是允许</Text>
						</Pressable>
						<Pressable
							style={[styles.approvalBtn, styles.btnDeny]}
							onPress={() => void handleApprove(approval.requestId, "deny")}
						>
							<Text style={styles.approvalBtnText}>拒绝</Text>
						</Pressable>
					</View>
				</View>
			) : null}

			{/* 对话消息流（复刻 Web 版 messages.css：用户淡蓝靠右气泡 + 助手无框整行 + 蓝色模型名抬头） */}
			{messages.length === 0 && !isBusy ? (
				<View style={[styles.emptyWrap, { flex: 1, justifyContent: "center" }]}>
					<Text style={[styles.emptyTitle, { color: theme.text }]}>已连接到 {host.name}</Text>
					<Text style={[styles.emptyHint, { color: theme.textFaint }]}>
						点左上角「☰」切换项目与会话，或在下方直接发送消息
					</Text>
				</View>
			) : (
				<FlatList
					ref={listRef}
					data={reversedMessages}
					inverted
					keyExtractor={(item) => item.id}
					contentContainerStyle={styles.listContent}
					keyboardShouldPersistTaps="handled"
					initialNumToRender={12}
					maxToRenderPerBatch={10}
					windowSize={9}
					renderItem={({ item }) =>
						item.role === "user" ? (
							<View style={styles.userTurn}>
								<View
									style={[
										styles.userBubble,
										{ backgroundColor: theme.userBubbleBg, borderColor: theme.userBubbleBorder },
									]}
								>
									{item.blocks.map((block, idx) => {
										if (block.kind !== "text") return null;
										const parts = parseUserContentParts(block.text);
										return (
											<View key={`${item.id}-${idx}`} style={styles.userBubbleParts}>
												{parts.map((part, pIdx) => {
													if (part.kind === "text") {
														return (
															<Text
																key={`${item.id}-${idx}-t-${pIdx}`}
																style={[styles.userText, { color: theme.userBubbleText }]}
																selectable
															>
																{part.text}
															</Text>
														);
													}
													const resolvedUrl = resolveMediaUrl(host.baseUrl, part.url);
													return (
														<Pressable
															key={`${item.id}-${idx}-i-${pIdx}`}
															style={[styles.userImgWrap, { borderColor: theme.border, backgroundColor: theme.bgElev }]}
															onPress={() => setPreviewImageUrl(resolvedUrl)}
														>
															<Image
																source={{
																	uri: resolvedUrl,
																	headers: { Authorization: `Bearer ${host.token}` },
																}}
																style={styles.userImg}
																resizeMode="cover"
															/>
														</Pressable>
													);
												})}
											</View>
										);
									})}
								</View>
								<View style={styles.userFootRow}>
									{extractPlainTextOfMessage(item) ? (
										<>
											<Pressable
												style={styles.footActionBtn}
												onPress={() => {
													const t = extractPlainTextOfMessage(item)
														.replace(/!\[[^\]]*\]\([^)\s]+\)/g, "")
														.trim();
													if (t) setDraft(t);
													void Haptics.selectionAsync();
												}}
											>
												<Text style={[styles.footActionText, { color: theme.textFaint }]}>↩ 重填</Text>
											</Pressable>
											<Pressable
												style={styles.footActionBtn}
												onPress={() =>
													handleCopyMessage(
														item.id,
														extractPlainTextOfMessage(item)
															.replace(/!\[[^\]]*\]\([^)\s]+\)/g, "")
															.trim(),
													)
												}
											>
												<Text
													style={[
														styles.footActionText,
														{ color: copiedId === item.id ? theme.green : theme.textFaint },
													]}
												>
													{copiedId === item.id ? "已复制" : "复制"}
												</Text>
											</Pressable>
										</>
									) : null}
									{item.ts ? (
										<Text style={[styles.userFootStamp, { color: theme.textFaint }]}>{formatClockTime(item.ts)}</Text>
									) : null}
								</View>
							</View>
						) : (
							<AssistantMessageView
								item={item}
								models={models}
								fallbackModel={snapshot?.model}
								engineLabel={activeEngineLabel}
								live={item.id === liveMessageId}
								streamingExtra={item.id === liveMessageId ? streamingExtra : ""}
								activeTool={item.id === liveMessageId ? (running?.activeTool ?? null) : null}
								awaitingApproval={item.id === liveMessageId && running?.status === "awaiting_approval"}
								processPrefs={processPrefs}
								isReading={readingMsgId === item.id}
								onToggleRead={(id, text) => void handleToggleReadAloud(id, text)}
								onCopy={handleCopyMessage}
								copied={copiedId === item.id}
								theme={theme}
							/>
						)
					}
					ListHeaderComponent={
						isBusy && liveMessageId === null ? (
							<View style={styles.assistantTurn}>
								<View style={styles.msgHead}>
									<Text style={[styles.msgModel, { color: theme.accent }]} numberOfLines={1}>
										{currentModelLabel}
									</Text>
									<View style={[styles.liveBadge, { backgroundColor: theme.accentSoft }]}>
										<Text style={[styles.liveBadgeText, { color: theme.accent }]}>
											{running?.status === "awaiting_approval" ? "等待审批" : "生成中"}
										</Text>
									</View>
								</View>
								{running?.activeTool ? (
									<Text style={[styles.activeToolText, { color: theme.textDim }]} numberOfLines={1}>
										… 正在执行 {running.activeTool.name} · {running.activeTool.argsSummary}
									</Text>
								) : null}
								{pendingLiveText ? (
									<MarkdownText text={pendingLiveText} theme={theme} />
								) : (
									<Text style={[styles.thinkingPlaceholder, { color: theme.textFaint }]}>
										{running?.status === "awaiting_approval" ? "等待你在上方审批…" : "思考中…"}
									</Text>
								)}
							</View>
						) : !isBusy && actions.length > 0 ? (
							<View style={styles.actionsWrap}>
								{actions.slice(0, 5).map((act) => (
									<Pressable
										key={act.id}
										style={[styles.actionChip, { backgroundColor: theme.bgElev, borderColor: theme.border }]}
										onPress={() => {
											void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
											void sendTextNow(act.prompt);
										}}
									>
										<Text style={[styles.actionChipText, { color: theme.textDim }]} numberOfLines={1}>
											{act.label}
										</Text>
									</Pressable>
								))}
							</View>
						) : undefined
					}
				/>
			)}

			{/* 底部 Web 同款输入区：上方轻巧工具条（项目/分支 + 想想 + 提示词）+ 下方一体化圆角输入框 */}
			<View style={[styles.composerDock, { backgroundColor: theme.bg }]}>
				{/* 输入框上方工具栏 */}
				<ScrollView
					horizontal
					showsHorizontalScrollIndicator={false}
					contentContainerStyle={styles.composerTopbar}
					keyboardShouldPersistTaps="handled"
				>
					<View
						style={[
							styles.toolChip,
							{
								backgroundColor: theme.bgElev,
								borderColor: theme.border,
							},
						]}
					>
						<View style={[styles.modelDot, { backgroundColor: theme.accent }]} />
						<Text style={[styles.toolChipText, { color: theme.text }]} numberOfLines={1}>
							{gitBranch ? `${currentProjectName} · ${gitBranch}` : currentProjectName}
						</Text>
					</View>

					<Pressable
						style={[
							styles.toolChip,
							{
								backgroundColor: theme.bgElev,
								borderColor: theme.border,
								opacity: thinkBusy || isBusy || !activeConversationId ? 0.5 : 1,
							},
						]}
						onPress={handleTriggerThink}
						disabled={thinkBusy || isBusy || !activeConversationId}
					>
						<Text style={[styles.toolChipText, { color: theme.textDim }]}>
							{thinkBusy ? "想想…" : "想想"}
						</Text>
					</Pressable>

					<Pressable
						style={[styles.toolChip, { backgroundColor: theme.bgElev, borderColor: theme.border }]}
						onPress={() => {
							void Haptics.selectionAsync();
							setPromptsOpen(true);
						}}
					>
						<Text style={[styles.toolChipText, { color: theme.textDim }]}>提示词</Text>
					</Pressable>

					{(snapshot?.settings?.quickPhrases ?? []).map((phrase, idx) => {
						const phraseText = typeof phrase === "string" ? phrase : (phrase?.text ?? "");
						if (!phraseText.trim()) return null;
						return (
							<Pressable
								key={`${phraseText}-${idx}`}
								style={[styles.toolChip, { backgroundColor: theme.bgElev, borderColor: theme.border }]}
								onPress={() => {
									void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
									void sendTextNow(phraseText);
								}}
								onLongPress={() => {
									void Haptics.selectionAsync();
									setDraft((prev) => (prev ? `${prev} ${phraseText}` : phraseText));
								}}
								disabled={isBusy}
							>
								<Text style={[styles.toolChipText, { color: theme.textDim }]} numberOfLines={1}>
									{phraseText}
								</Text>
							</Pressable>
						);
					})}
				</ScrollView>

				{/* 一体化 Web `.composer` 圆角框 */}
				<View
					style={[
						styles.composerBox,
						{
							backgroundColor: theme.bgElev,
							borderColor: inputFocused ? theme.accent : theme.borderStrong,
						},
					]}
				>
					{attachments.length > 0 ? (
						<ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.attachBar}>
							{attachments.map((att) => (
								<Pressable
									key={att.id}
									style={[styles.attachChip, { backgroundColor: theme.bg, borderColor: theme.border }]}
									onPress={() => setAttachments((prev) => prev.filter((item) => item.id !== att.id))}
								>
									{att.localUri ? <Image source={{ uri: att.localUri }} style={styles.attachThumb} /> : null}
									<Text style={[styles.attachChipText, { color: theme.textDim }]} numberOfLines={1}>
										{att.name} ×
									</Text>
								</Pressable>
							))}
						</ScrollView>
					) : null}

					<View style={styles.composerRow}>
						<Pressable
							style={[
								styles.inlineMicBtn,
								dictating && {
									backgroundColor: theme.redBg,
									borderColor: theme.red,
									borderWidth: 1,
									borderRadius: 16,
								},
							]}
							onPress={() => void toggleInlineDictation()}
						>
							{dictating ? <StopGlyph color={theme.red} /> : <MicGlyph color={theme.textFaint} />}
						</Pressable>

						<TextInput
							style={[styles.composerInput, { color: theme.text }]}
							value={draft}
							onChangeText={setDraft}
							onFocus={() => setInputFocused(true)}
							onBlur={() => setInputFocused(false)}
							multiline
							placeholder={isBusy ? "正在跑…输入中途插话" : "消息…"}
							placeholderTextColor={theme.textFaint}
							textAlignVertical="center"
						/>

						{isBusy && !hasSendContent ? (
							<Pressable
								style={[styles.sendBtn, { backgroundColor: theme.red, borderColor: theme.red }]}
								onPress={() => void client.interrupt(activeConversationId ?? undefined)}
							>
								<Text style={[styles.sendBtnText, { color: "#ffffff" }]}>停止</Text>
							</Pressable>
						) : (
							<Pressable
								style={[
									styles.sendBtn,
									hasSendContent && !sending
										? { backgroundColor: theme.accent, borderColor: theme.accent }
										: { backgroundColor: theme.bgElev2, borderColor: theme.border },
								]}
								onPress={() => void handleSend()}
								disabled={!hasSendContent || sending}
							>
								<Text
									style={[styles.sendBtnText, { color: hasSendContent && !sending ? theme.onAccent : theme.textFaint }]}
								>
									{isBusy ? "插话" : "发送"}
								</Text>
							</Pressable>
						)}
					</View>
				</View>
			</View>

			{/* 图片全屏预览弹层 */}
			<Modal
				visible={previewImageUrl !== null}
				transparent
				animationType="fade"
				onRequestClose={() => setPreviewImageUrl(null)}
			>
				<Pressable style={styles.lightboxBackdrop} onPress={() => setPreviewImageUrl(null)}>
					{previewImageUrl ? (
						<Image
							source={{
								uri: previewImageUrl,
								headers: { Authorization: `Bearer ${host.token}` },
							}}
							style={styles.lightboxImg}
							resizeMode="contain"
						/>
					) : null}
					<Pressable style={styles.lightboxCloseBtn} onPress={() => setPreviewImageUrl(null)}>
						<Text style={styles.lightboxCloseText}>关闭</Text>
					</Pressable>
				</Pressable>
			</Modal>

			<SessionsModal
				visible={sessionsOpen}
				snapshot={snapshot}
				theme={theme}
				onClose={() => setSessionsOpen(false)}
				onNewChat={(workspace) => void client.newConversation(workspace)}
				onSelectConversation={(id) => void client.switchConversation(id)}
				onSelectEngine={(engine) => void client.setEngine(engine)}
				onToggleTheme={onToggleTheme}
			/>

			<Modal visible={promptsOpen} transparent animationType="fade" onRequestClose={() => setPromptsOpen(false)}>
				<Pressable style={styles.pickerBackdrop} onPress={() => setPromptsOpen(false)}>
					<Pressable
						style={[styles.pickerSheet, { backgroundColor: theme.bg, borderColor: theme.border }]}
						onPress={(e) => e.stopPropagation()}
					>
						<View style={[styles.pickerHead, { borderBottomColor: theme.border }]}>
							<Text style={[styles.pickerTitle, { color: theme.text }]}>快捷提示词</Text>
							<Pressable style={styles.pickerCloseBtn} onPress={() => setPromptsOpen(false)}>
								<Text style={[styles.pickerCloseText, { color: theme.accent }]}>关闭</Text>
							</Pressable>
						</View>
						<ScrollView style={styles.pickerList}>
							{(snapshot?.settings?.templates ?? []).filter((tpl) => !tpl.hidden).length === 0 ? (
								<Text style={[styles.pickerEmpty, { color: theme.textFaint }]}>
									暂无提示词模板，可在电脑端「提示词」里添加。
								</Text>
							) : (
								(snapshot?.settings?.templates ?? [])
									.filter((tpl) => !tpl.hidden)
									.map((tpl) => (
										<Pressable
											key={tpl.id}
											style={[styles.pickerRow, { borderColor: theme.border }]}
											onPress={() => {
												setPromptsOpen(false);
												void Haptics.selectionAsync();
												setDraft((prev) => (prev.trim() ? `${prev.trimEnd()}\n${tpl.text}` : tpl.text));
											}}
										>
											<View style={styles.pickerRowText}>
												<Text style={[styles.pickerLabel, { color: theme.text }]} numberOfLines={1}>
													{tpl.name}
												</Text>
												{tpl.description || tpl.text ? (
													<Text style={[styles.pickerId, { color: theme.textFaint }]} numberOfLines={2}>
														{tpl.description || tpl.text}
													</Text>
												) : null}
											</View>
										</Pressable>
									))
							)}
						</ScrollView>
					</Pressable>
				</Pressable>
			</Modal>

			<VoiceCallModal
				visible={voiceOpen}
				client={client}
				snapshot={snapshot}
				theme={theme}
				onApprove={(requestId, decision) => void handleApprove(requestId, decision)}
				onClose={() => setVoiceOpen(false)}
			/>
		</KeyboardAvoidingView>
	);
}

const styles = StyleSheet.create({
	root: { flex: 1 },
	topBar: {
		flexDirection: "row",
		alignItems: "center",
		paddingHorizontal: 10,
		paddingVertical: 7,
		borderBottomWidth: StyleSheet.hairlineWidth,
		gap: 6,
	},
	iconBtn: {
		width: 32,
		height: 32,
		borderRadius: 8,
		borderWidth: 1,
		justifyContent: "center",
		alignItems: "center",
	},
	iconBtnText: { fontSize: 15 },
	menuRunBadge: {
		position: "absolute",
		top: 3,
		right: 3,
		width: 7,
		height: 7,
		borderRadius: 4,
		borderWidth: 1,
	},
	titleWrap: { flex: 1, minWidth: 0, paddingHorizontal: 2 },
	titleRow: { flexDirection: "row", alignItems: "center", gap: 5 },
	titleSpinner: { transform: [{ scale: 0.68 }], marginLeft: -2, marginRight: -2 },
	sessionTitle: { fontSize: 14, fontWeight: "700", flexShrink: 1 },
	statusRow: { flexDirection: "row", alignItems: "center", gap: 5, marginTop: 1 },
	dot: { width: 6, height: 6, borderRadius: 3 },
	statusSub: { fontSize: 11, flex: 1 },
	pillBtn: {
		borderWidth: 1,
		paddingHorizontal: 8,
		paddingVertical: 5,
		borderRadius: 8,
	},
	pillBtnText: { fontSize: 11.5, fontWeight: "600" },
	voiceBtn: {
		paddingHorizontal: 10,
		paddingVertical: 5,
		borderRadius: 8,
	},
	voiceBtnText: { fontSize: 11.5, fontWeight: "700" },

	approvalBanner: {
		borderBottomWidth: 1,
		paddingHorizontal: 14,
		paddingVertical: 11,
		gap: 6,
	},
	approvalTitle: { fontSize: 13.5, fontWeight: "700" },
	approvalArgs: { fontSize: 12.5, lineHeight: 18 },
	approvalRisk: { fontSize: 12 },
	approvalRow: { flexDirection: "row", gap: 8, marginTop: 4 },
	approvalBtn: { flex: 1, borderRadius: 8, paddingVertical: 8, alignItems: "center" },
	btnAllow: { backgroundColor: "#16a34a" },
	btnAlways: { backgroundColor: "#1f6feb" },
	btnDeny: { backgroundColor: "#dc2626" },
	approvalBtnText: { color: "#ffffff", fontSize: 12.5, fontWeight: "700" },

	/**
	 * 对话流留白：与 web 手机壳一致 —— 左右 10（responsive.css:132-137）、
	 * 顶部 24（chat.css:72-73 给首个气泡的呼吸）、条间距 14。
	 * 以前左右是 14：手机上比网页版窄一截，同一段话换行位置都不一样。
	 */
	listContent: {
		paddingHorizontal: 10,
		paddingTop: 24,
		paddingBottom: 12,
		gap: 14,
	},
	emptyWrap: { padding: 24, alignItems: "center", gap: 6 },
	emptyTitle: { fontSize: 16, fontWeight: "700" },
	emptyHint: { fontSize: 13, textAlign: "center", lineHeight: 20 },

	/* Web `.msg-user`：靠右淡蓝气泡 + 下方轻灰时间 */
	userTurn: {
		alignSelf: "flex-end",
		maxWidth: "84%",
		alignItems: "flex-end",
		gap: 4,
	},
	userBubble: {
		borderWidth: 1,
		borderRadius: 12,
		borderBottomRightRadius: 4,
		paddingHorizontal: 12,
		paddingVertical: 9,
	},
	userBubbleParts: { gap: 8 },
	userText: { fontSize: 15, lineHeight: 22 },
	userImgWrap: {
		borderRadius: 10,
		borderWidth: 1,
		overflow: "hidden",
		width: 196,
		height: 156,
	},
	userImg: { width: "100%", height: "100%" },
	userFootRow: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "flex-end",
		flexWrap: "wrap",
		gap: 10,
		paddingRight: 2,
	},
	userFootStamp: { fontSize: 11 },
	msgFoot: {
		flexDirection: "row",
		alignItems: "center",
		flexWrap: "wrap",
		gap: 6,
		marginTop: 8,
		paddingTop: 6,
		borderTopWidth: StyleSheet.hairlineWidth,
	},
	msgUsageText: {
		fontSize: 10,
		fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
	},
	footActionBtn: {
		paddingVertical: 1,
	},
	footActionText: {
		fontSize: 10.5,
		fontWeight: "500",
	},
	footActionActive: {
		fontWeight: "700",
	},
	footStampRight: {
		fontSize: 10,
		marginLeft: "auto",
	},

	/* Web `.msg-assistant`：无框整行 + `.msg-head` 蓝色模型名抬头 */
	assistantTurn: {
		alignSelf: "stretch",
		paddingVertical: 2,
		gap: 6,
	},
	msgHead: {
		flexDirection: "row",
		alignItems: "center",
		gap: 8,
		marginBottom: 1,
	},
	msgModel: {
		fontSize: 12,
		fontWeight: "600",
		flexShrink: 1,
	},
	msgRole: {
		fontSize: 12,
		fontWeight: "600",
	},
	msgStoppedTag: {
		fontSize: 11,
	},
	msgStamp: {
		fontSize: 11,
		marginLeft: "auto",
	},
	assistantFootStamp: {
		fontSize: 11,
		marginTop: 2,
	},
	liveBadge: {
		borderRadius: 6,
		paddingHorizontal: 6,
		paddingVertical: 1,
	},
	liveBadgeText: {
		fontSize: 11,
		fontWeight: "600",
	},

	/* Web `.msg-tools-toggle` 过程折叠 */
	processWrap: { gap: 4 },
	processToggle: {
		flexDirection: "row",
		alignItems: "center",
		alignSelf: "flex-start",
		gap: 6,
		paddingVertical: 2,
	},
	processCaret: { fontSize: 11, width: 11 },
	processSummary: { fontSize: 13, fontWeight: "500" },
	processExpandedList: { gap: 4, paddingLeft: 2, marginTop: 2 },
	processGroup: { gap: 3 },

	/* Web `.thinking-block` */
	thinkingBlock: {
		borderRadius: 6,
		overflow: "hidden",
	},
	thinkingHead: {
		flexDirection: "row",
		alignItems: "center",
		gap: 6,
		paddingHorizontal: 8,
		paddingVertical: 5,
	},
	thinkingLabel: { fontSize: 12, fontWeight: "500" },
	thinkingPreview: { fontSize: 12, flex: 1 },
	thinkingCaret: { fontSize: 11 },
	thinkingBodyWrap: {
		borderTopWidth: StyleSheet.hairlineWidth,
		paddingHorizontal: 10,
		paddingVertical: 8,
	},
	thinkingBody: { fontSize: 12.5, lineHeight: 19 },
	thinkingPlaceholder: { fontSize: 13.5, lineHeight: 20 },

	/* Web `.tool` 平铺单行 */
	toolRowWrap: {
		borderRadius: 6,
		overflow: "hidden",
	},
	toolHead: {
		flexDirection: "row",
		alignItems: "center",
		gap: 6,
		paddingHorizontal: 6,
		paddingVertical: 4,
	},
	toolIcon: { fontSize: 12, fontWeight: "700", width: 14, textAlign: "center" },
	toolName: { fontSize: 12.5, fontWeight: "500", maxWidth: "42%" },
	toolArgs: {
		fontSize: 12,
		flex: 1,
		fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
	},
	toolOutputWrap: {
		marginHorizontal: 6,
		marginBottom: 6,
		borderRadius: 6,
		borderWidth: 1,
		padding: 8,
	},
	toolOutput: {
		fontSize: 11.5,
		lineHeight: 17,
		fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
	},
	activeToolText: { fontSize: 12.5, marginBottom: 2 },

	errorBox: {
		borderRadius: 8,
		borderWidth: StyleSheet.hairlineWidth,
		paddingHorizontal: 10,
		paddingVertical: 8,
	},
	errorBoxText: { fontSize: 13, lineHeight: 19 },

	/* 下一步建议操作（贴在最新回复下方） */
	actionsWrap: {
		flexDirection: "row",
		flexWrap: "wrap",
		gap: 6,
		paddingTop: 4,
	},
	actionChip: {
		borderWidth: 1,
		borderRadius: 999,
		paddingHorizontal: 11,
		paddingVertical: 6,
		maxWidth: "100%",
	},
	actionChipText: {
		fontSize: 12.5,
		fontWeight: "500",
	},

	/* Web 版底部输入区（`.composer-topbar` + 一体化 `.composer`） */
	composerDock: {
		paddingTop: 4,
		paddingBottom: 6,
	},
	composerTopbar: {
		paddingHorizontal: 12,
		paddingBottom: 6,
		gap: 6,
		alignItems: "center",
	},
	toolChip: {
		flexDirection: "row",
		alignItems: "center",
		gap: 5,
		borderWidth: 1,
		borderRadius: 999,
		paddingHorizontal: 10,
		paddingVertical: 4,
		maxWidth: 210,
	},
	modelDot: {
		width: 6,
		height: 6,
		borderRadius: 3,
	},
	toolChipText: {
		fontSize: 12,
		fontWeight: "500",
		flexShrink: 1,
	},
	toolChipCaret: {
		fontSize: 10,
	},

	composerBox: {
		marginHorizontal: 10,
		borderWidth: 1,
		borderRadius: 12,
		overflow: "hidden",
	},
	attachBar: {
		paddingHorizontal: 10,
		paddingTop: 8,
		paddingBottom: 2,
		gap: 6,
	},
	attachChip: {
		flexDirection: "row",
		alignItems: "center",
		gap: 6,
		borderWidth: 1,
		borderRadius: 8,
		paddingHorizontal: 6,
		paddingVertical: 4,
		maxWidth: 200,
	},
	attachThumb: { width: 24, height: 24, borderRadius: 4 },
	attachChipText: { fontSize: 11.5, flexShrink: 1 },
	lightboxBackdrop: {
		flex: 1,
		backgroundColor: "rgba(2, 6, 23, 0.94)",
		justifyContent: "center",
		alignItems: "center",
		padding: 16,
	},
	lightboxImg: { width: "100%", height: "82%" },
	lightboxCloseBtn: {
		marginTop: 14,
		paddingHorizontal: 20,
		paddingVertical: 9,
		borderRadius: 999,
		backgroundColor: "rgba(255, 255, 255, 0.16)",
	},
	lightboxCloseText: { color: "#ffffff", fontSize: 14, fontWeight: "600" },

	composerRow: {
		flexDirection: "row",
		alignItems: "center",
		paddingHorizontal: 8,
		paddingVertical: 6,
		gap: 6,
	},
	inlineMicBtn: {
		width: 34,
		height: 34,
		borderRadius: 17,
		justifyContent: "center",
		alignItems: "center",
	},
	inlineMicIcon: {
		fontSize: 16,
	},
	composerInput: {
		flex: 1,
		minHeight: 36,
		maxHeight: 132,
		paddingHorizontal: 4,
		paddingTop: Platform.OS === "ios" ? 7 : 6,
		paddingBottom: Platform.OS === "ios" ? 7 : 6,
		fontSize: 16,
		lineHeight: 22,
	},
	sendBtn: {
		borderRadius: 8,
		borderWidth: 1,
		paddingHorizontal: 12,
		height: 32,
		justifyContent: "center",
		alignItems: "center",
	},
	sendBtnText: {
		fontSize: 13.5,
		fontWeight: "600",
	},

	/* 模型选择弹层 */
	pickerBackdrop: {
		flex: 1,
		backgroundColor: "rgba(15, 23, 42, 0.35)",
		justifyContent: "flex-end",
	},
	pickerSheet: {
		borderTopLeftRadius: 16,
		borderTopRightRadius: 16,
		borderTopWidth: 1,
		maxHeight: "62%",
		paddingBottom: 24,
	},
	pickerHead: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
		paddingHorizontal: 16,
		paddingVertical: 13,
		borderBottomWidth: StyleSheet.hairlineWidth,
	},
	pickerTitle: { fontSize: 15, fontWeight: "700" },
	pickerCloseBtn: { paddingHorizontal: 4, paddingVertical: 2 },
	pickerCloseText: { fontSize: 14, fontWeight: "600" },
	pickerList: { paddingHorizontal: 10, paddingTop: 6 },
	pickerEmpty: { textAlign: "center", paddingVertical: 28, fontSize: 13 },
	pickerRow: {
		flexDirection: "row",
		alignItems: "center",
		paddingHorizontal: 12,
		paddingVertical: 11,
		borderRadius: 10,
		gap: 8,
	},
	pickerRowText: { flex: 1, minWidth: 0, gap: 1 },
	pickerLabel: { fontSize: 14 },
	pickerLabelActive: { fontWeight: "700" },
	pickerId: { fontSize: 11.5 },
	pickerCheck: { fontSize: 15, fontWeight: "700" },
});
