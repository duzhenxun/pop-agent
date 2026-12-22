/**
 * 轻量事件总线：在对话区 / 新会话页的分支菜单里点击「N 个文件有未提交改动」时，
 * 打开右侧分栏的「文件」页签，切到对应仓库目录，并自动进入「改动过的文件」清单模式。
 */

const OPEN_CHANGED_FILES_EVENT = "pop-agent:open-changed-files";

export type OpenChangedFilesDetail = {
	root?: string;
};

export function requestOpenChangedFiles(root?: string): void {
	window.dispatchEvent(
		new CustomEvent<OpenChangedFilesDetail>(OPEN_CHANGED_FILES_EVENT, {
			detail: root ? { root } : {},
		}),
	);
}

export function onOpenChangedFiles(handler: (detail: OpenChangedFilesDetail) => void): () => void {
	const listener = (event: Event) => {
		const detail = (event as CustomEvent<OpenChangedFilesDetail>).detail ?? {};
		handler(detail);
	};
	window.addEventListener(OPEN_CHANGED_FILES_EVENT, listener);
	return () => window.removeEventListener(OPEN_CHANGED_FILES_EVENT, listener);
}
