/**
 * 「@ 提及」面板（在输入框上方弹出，`@` 后面开始打字时出现）。
 *
 * 结构与交互跟斜杠命令面板（`SlashPalette`）**刻意一致**：↑↓ 选择、Enter/Tab 插入、Esc 关掉、
 * 鼠标点也行 —— 两个浮层出现在同一个位置，手感和快捷键不该有两套。
 * 键盘事件归 Composer 管（它才是 textarea 的 owner），这里只负责画 + 报告「点了第几条」。
 */
import { useEffect, useRef } from "react";
import { fileTypeOf } from "../file-type.ts";
import { useT } from "../use-language.ts";
import type { MentionRow } from "../at-mentions.ts";
import { BotAvatarBadge } from "../bots/SidebarBots.tsx";
import type { GroupMentionOption } from "../bots/mentions.ts";
import { EngineLogo } from "./EngineLogo.tsx";

/** 分组标题：面板里靠它把「委派引擎 / 挑选入口 / 最近 / 搜索结果」分开，不然几拨东西混成一列 */
const GROUP_LABEL: Record<MentionRow["group"], { zh: string; en: string } | null> = {
	engine: { zh: "委派 · 引擎", en: "Delegate · Engines" },
	browse: { zh: "添加", en: "Add" },
	recent: { zh: "最近用过", en: "Recent" },
	result: null,
};

export function MentionPalette({
	rows,
	botOptions = [],
	active,
	loading = false,
	error = null,
	onPick,
	onPickBot,
	onPickEngine,
	onHover,
	onBrowse,
	onOpenFile,
}: {
	rows: MentionRow[];
	/** 群聊上下文中的 @群成员 候选（置顶于文件/引擎候选之上） */
	botOptions?: GroupMentionOption[];
	/** 当前高亮的第几条（键盘选择） */
	active: number;
	loading?: boolean;
	/** 搜索失败的一句话（没工作区 / 接口报错）；有它就顶替「没有匹配」的提示 */
	error?: string | null;
	/** 选中一个文件/最近项（面板不负责改草稿，composer 那边统一处理光标与替换） */
	onPick: (row: Extract<MentionRow, { kind: "file" }>) => void;
	/** 选中群成员 / @所有人 */
	onPickBot?: (option: GroupMentionOption) => void;
	/** 选中一个其它引擎：插入 `@引擎` 提及，发送时并行只读交叉验证 */
	onPickEngine?: (row: Extract<MentionRow, { kind: "engine" }>) => void;
	onHover: (index: number) => void;
	/** 选中「文件和文件夹 / 文件夹」：让服务端弹原生选择框 */
	onBrowse: (target: "file" | "dir") => void;
	/** 行尾那颗「在右侧打开」：不往草稿里插引用，直接把这个文件开到右边分栏里 */
	onOpenFile?: (path: string) => void;
}) {
	const t = useT();
	const listRef = useRef<HTMLDivElement | null>(null);

	// 键盘移动时把高亮那条滚进视野（面板最多显示 ~8 条，选到底部不该被裁掉）
	useEffect(() => {
		const row = listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`);
		row?.scrollIntoView({ block: "nearest" });
	}, [active]);

	let lastGroup: MentionRow["group"] | null = null;

	return (
		<div className="slash-panel mention-panel" role="listbox" aria-label={t("@ 提及文件", "Mention a file")}>
			<div className="slash-head">
				<span>{t("↑↓ 选择 · Enter/Tab 插入 · Esc 关闭", "↑↓ to choose · Enter/Tab to insert · Esc to close")}</span>
				<span className="slash-count">
					{loading ? t("搜索中…", "Searching…") : `${rows.length} ${t("项", "items")}`}
				</span>
			</div>
			<div className="slash-list" ref={listRef}>
				{botOptions.length > 0 ? (
					<div className="mention-bot-section">
						<div className="mention-bot-heading">{t("群成员 · @ 点名", "Group Members · @Mention")}</div>
						{botOptions.map((opt) => (
							<button
								key={opt.key}
								type="button"
								role="option"
								className="mention-bot-item"
								onMouseDown={(event) => {
									event.preventDefault();
									onPickBot?.(opt);
								}}
							>
								{opt.kind === "all" ? (
									<>
										<span aria-hidden="true">👥</span>
										<span className="mention-name">@{opt.label}</span>
										<span className="mention-bot-item-desc">{opt.description}</span>
									</>
								) : (
									<>
										<BotAvatarBadge profile={opt.profile} size={18} />
										<span className="mention-name">@{opt.profile.label}</span>
										<span className="mention-bot-item-desc">
											{opt.profile.description || opt.profile.id}
										</span>
									</>
								)}
							</button>
						))}
					</div>
				) : null}
				{rows.map((row, index) => {
					const heading = row.group === lastGroup ? null : GROUP_LABEL[row.group];
					lastGroup = row.group;
					return (
						<div
							key={
								row.kind === "engine"
									? `engine:${row.name}`
									: row.kind === "browse"
										? `browse:${row.target}`
										: `${row.group}:${row.path}`
							}
						>
							{heading ? <div className="mention-group">{t(heading.zh, heading.en)}</div> : null}
							<button
								type="button"
								data-index={index}
								role="option"
								aria-selected={index === active}
								className={`slash-row mention-row${index === active ? " slash-row-on" : ""}`}
								title={
									row.kind === "engine"
										? `@${row.token} — ${t("委派该引擎执行任务（留空默认交叉验证上一轮，支持多选分工），完成后自动回流", "Delegate a task to this engine (leave blank to verify last reply; supports multi-engine tasks)")}`
										: row.kind === "browse"
											? undefined
											: `@${row.path}`
								}
								onMouseEnter={() => onHover(index)}
								onMouseDown={(event) => {
									// 保住 textarea 的焦点：插入之后光标要接着停在草稿里
									event.preventDefault();
									if (row.kind === "engine") onPickEngine?.(row);
									else if (row.kind === "browse") onBrowse(row.target);
									else onPick(row);
								}}
							>
								{row.kind === "engine" ? (
									<>
										<span className="mention-icon" aria-hidden="true">
											<EngineLogo engine={row.name} size={16} />
										</span>
										<span className="mention-name">
											{row.isCurrent ? `${t(row.label)}（${t("当前", "Current")}）` : t(row.label)}
										</span>
										<span className="mention-path">
											{t("指派该引擎执行任务", "Delegate task to this engine")}
										</span>
										<span className="mention-engine-tag mono">@{row.token}</span>
									</>
								) : row.kind === "browse" ? (
									<>
										<span className="mention-icon" aria-hidden="true">
											{row.target === "file" ? "📄" : "📁"}
										</span>
										<span className="mention-name">
											{row.target === "file" ? t("文件和文件夹", "Files and folders") : t("文件夹", "Folder")}
										</span>
										<span className="mention-path">
											{row.target === "file"
												? t("从这台电脑选择", "Pick from this computer")
												: t("选择一个文件夹", "Pick a folder")}
										</span>
									</>
								) : (
									<>
										<FileBadge name={row.name} isDir={row.isDir} />
										<span className="mention-name mono">{row.name}</span>
										{/* 路径给**从项目根开始的完整一条**（含文件名）：
										    `1212.json` 这种同名文件靠它才分得清是哪个目录里的 */}
										<span className="mention-path">{row.path}</span>
										{/* 目录不能开预览（那是「读文件」），所以只有文件行给这颗按钮 */}
										{onOpenFile && !row.isDir ? (
											<span
												className="mention-open"
												role="button"
												title={t("在右侧面板打开这个文件", "Open this file in the side panel")}
												aria-label={t("在右侧面板打开", "Open in the side panel")}
												onMouseDown={(event) => {
													// 只开文件，不插引用：所以不能让它冒泡到行的 onMouseDown（那一下是「选中」）
													event.preventDefault();
													event.stopPropagation();
													onOpenFile(row.path);
												}}
											>
												<svg viewBox="0 0 16 16" aria-hidden="true">
													<path d="M9.5 2.5H13.5V6.5" />
													<path d="M13.5 2.5 8 8" />
													<path d="M12.5 9.5V13.5H2.5V3.5H6.5" />
												</svg>
											</span>
										) : null}
									</>
								)}
							</button>
						</div>
					);
				})}
				{rows.length === 0 ? (
					<div className="slash-empty">
						{error ?? (loading ? t("搜索中…", "Searching…") : t("没有匹配的文件", "No matching files"))}
					</div>
				) : error ? (
					<div className="slash-empty">{error}</div>
				) : null}
			</div>
		</div>
	);
}

/** 行首那个类型小标：复用文件树的 `.filetree-type` + `.filetype-<tone>`（同一套颜色，不另起一套） */
function FileBadge({ name, isDir }: { name: string; isDir: boolean }) {
	if (isDir) {
		return (
			<span className="mention-icon" aria-hidden="true">
				📁
			</span>
		);
	}
	const badge = fileTypeOf(name);
	if (!badge) {
		return (
			<span className="mention-icon" aria-hidden="true">
				·
			</span>
		);
	}
	return (
		<span className={`filetree-type filetype-${badge.tone}`} aria-hidden="true">
			{badge.label}
		</span>
	);
}
