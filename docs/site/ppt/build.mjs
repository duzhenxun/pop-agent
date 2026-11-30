// 把 deck.template.html 里的 {{name}} 占位符替换成 assets/<name>.jpg 的 base64，
// 产出一个自包含的单文件 HTML（可以单独发给别人 / 拷到别的机器直接放映）。
//
// 目录就是官网的子目录 docs/site/ppt，所以产物直接写 index.html：
//   线上放映地址 https://pop.xs25.cn/ppt/
//   要单独发给别人，把 index.html 改名发出去即可（它不依赖任何外部文件）。
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const tpl = readFileSync(join(here, "deck.template.html"), "utf8");

const used = [...tpl.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]);
const names = [...new Set(used)];

let html = tpl;
let total = 0;
for (const name of names) {
	const buf = readFileSync(join(here, "assets", `${name}.jpg`));
	total += buf.length;
	html = html.replaceAll(`{{${name}}}`, `data:image/jpeg;base64,${buf.toString("base64")}`);
}

const leftovers = html.match(/\{\{\w+\}\}/g);
if (leftovers) {
	console.error("未替换的占位符:", leftovers.join(", "));
	process.exit(1);
}

const out = join(here, "index.html");
writeFileSync(out, html);
console.log(`✔ ${out}`);
console.log(`  图片 ${names.length} 张（${names.join(", ")}），原始 ${(total / 1024).toFixed(0)} KB`);
console.log(`  产物 ${(html.length / 1024 / 1024).toFixed(2)} MB`);
