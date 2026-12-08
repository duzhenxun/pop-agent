/**
 * 新会话空白页全区拖放 → 转发给主输入框（Composer）的轻量事件桥。
 *
 * 与 `composer-focus.ts` / `composer-actions.ts` 同一套做法：避免把文件上传、路径提取
 * 逻辑在 App 里抄第二份，全页任意位置松手都走 Composer 唯一那条管线。
 */
type DropHandler = (dataTransfer: DataTransfer) => void;

let handler: DropHandler | null = null;

export function registerComposerDropHandler(next: DropHandler): () => void {
	handler = next;
	return () => {
		if (handler === next) handler = null;
	};
}

export function forwardDropToComposer(dataTransfer: DataTransfer): boolean {
	if (!handler) return false;
	handler(dataTransfer);
	return true;
}
