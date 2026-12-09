/**
 * 从主仓同步公共分享渲染器（server/share/share-html.ts）与产品/Agent SVG 图标到 share-service/：
 *   - 主仓 server/share/share-html.ts 保持单一真相源；
 *   - share-service/ 同步后零跨目录耦合，可独立 `npm run build` 或独立 `docker build`。
 */
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const SVC_ROOT = resolve(HERE, "..");
const REPO_ROOT = resolve(SVC_ROOT, "..");

const sourceRenderer = resolve(REPO_ROOT, "server/share/share-html.ts");
const targetRenderer = resolve(SVC_ROOT, "src/share-html.ts");

const raw = readFileSync(sourceRenderer, "utf8");
const adapted =
	`// ⚠️ 由 scripts/sync-renderer.mjs 从主仓 server/share/share-html.ts 自动同步，请勿只改此文件\n` +
	raw
		.replace(
			/import type \{[^}]+\} from "\.\.\/protocol\.js";\nimport type \{ ShareSnapshot \} from "\.\/share-store\.js";/,
			'import type { CanvasDoc, CanvasNode, CanvasNodeKind, CanvasNodeStatus, MessageBlock, ShareSnapshot, UiMessage } from "./types.js";',
		)
		.replace(
			/const WEB_ASSET_ROOTS = \[[\s\S]*?\];/,
			`const WEB_ASSET_ROOTS = [\n\tresolve(HERE, "../assets"),\n\tresolve(HERE, "../../assets"),\n\tresolve(HERE, "../../web/public"),\n];`,
		);

writeFileSync(targetRenderer, adapted, "utf8");

// 同步产品 logo 与各 Agent SVG 图标
const assetsRoot = resolve(SVC_ROOT, "assets");
const iconsDir = resolve(assetsRoot, "icons/engines");
mkdirSync(iconsDir, { recursive: true });
copyFileSync(resolve(REPO_ROOT, "web/public/favicon.svg"), resolve(assetsRoot, "favicon.svg"));
const srcIconsDir = resolve(REPO_ROOT, "web/public/icons/engines");
for (const file of readdirSync(srcIconsDir)) {
	if (file.endsWith(".svg")) copyFileSync(resolve(srcIconsDir, file), resolve(iconsDir, file));
}

console.log("[share-service] synced share-html.ts and SVG assets");
