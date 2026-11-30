# 搜得到：百度 / Google / Bing

> 目标很具体：别人搜 **PopAgent** 或 **pop-agent** 时，能找到这个项目。
> 现状（2026-11-27 实测）不是「没优化」，是**三件事各卡在不同环节**，得分开修。

---

## 1. 体检结果

| 引擎 | 现状 | 卡在哪 |
|---|---|---|
| **Google** | 已能搜到 `pop.xs25.cn` | 但排在同名产品后面，且没有 Search Console 数据可看 |
| **Bing** | `site:pop.xs25.cn` **一条都没有** | 站点刚上线，Bing 还没抓过（已用 IndexNow 推了一次） |
| **百度** | **一条都不会有** | Cloudflare 托管 robots 把 `Baiduspider` 整段 `Disallow: /` |

```
# 自己复验（百度需要登录，另两个可以直接看）
https://cn.bing.com/search?q=site%3Apop.xs25.cn
https://www.google.com/search?q=site%3Apop.xs25.cn
https://www.baidu.com/s?wd=site%3Apop.xs25.cn
```

---

## 2. 必须先做的一件事：放行百度

`curl -s https://pop.xs25.cn/robots.txt` 会看到 Cloudflare 注入的一段托管内容，里面：

```
User-agent: Baiduspider
Disallow: /
```

**这条不改，百度侧做什么都没用**（收录为零，站长平台提交也只会报「robots 限制」）：

> Cloudflare Dashboard → 选 `xs25.cn` zone → Security → **AI Crawl Control / Bots** →
> 找到 managed robots.txt（Content Signals）→ 把 **Baiduspider 放行**，
> 或者直接关掉这个托管注入（关掉之后 `docs/site/robots.txt` 自己那份生效）。

改完确认：

```bash
curl -s https://pop.xs25.cn/robots.txt | grep -i -A1 baiduspider || echo "已放行"
```

> 顺带一提：这段托管内容还挡了 GPTBot / ClaudeBot / Bytespider 等一批 AI 抓取器。
> 对「AI 搜索里能不能提到你」有影响——本项目要不要被 AI 训练/引用，是个取舍，这里只提醒存在这个开关。

---

## 3. 三个站长平台（各 10 分钟，都要你本人登录）

### 百度搜索资源平台 <https://ziyuan.baidu.com>

1. 添加站点 `https://pop.xs25.cn/`（带协议）
2. 验证方式选 **HTML 标签**：把 `<meta name="baidu-site-verification" content="xxx" />` 加进两个页面的 `<head>`
   （`docs/site/index.html`、`docs/site/zh.html`，位置紧跟 `theme-color` 那行）
3. 资源提交 → **sitemap**：`https://pop.xs25.cn/sitemap.xml`
4. 资源提交 → **普通收录 → API 提交**：拿到 token 后把两个 URL 主动推一遍

   ```bash
   # token 换成站长平台给你的，站名换成验证后的那个
   curl -s -H 'Content-Type:text/plain' \
     --data-binary $'https://pop.xs25.cn/\nhttps://pop.xs25.cn/zh' \
     "http://data.zz.baidu.com/urls?site=https://pop.xs25.cn&token=YOUR_TOKEN"
   ```
5. **别忘了 ICP**：没有备案的域名，百度收录慢且权重低。这是现实约束，不是技术问题。

### Google Search Console <https://search.google.com/search-console>

1. 添加「网域」资源（DNS 验证，最省事）或「网址前缀」`https://pop.xs25.cn/`
2. 站点地图 → 提交 `sitemap.xml`
3. 用 **网址检查** 逐个请求编入索引（`/` 和 `/zh`）
4. 一周后回来看 **效果 → 查询**：确认 `popagent`、`pop-agent` 这些词有没有出现、排第几

### Bing Webmaster Tools <https://www.bing.com/webmasters>

1. 支持**直接从 Google Search Console 导入**，导入比手动验证快
2. 提交 sitemap；IndexNow 已经接好了（下面 §4），不用再配

---

## 4. 仓库里已经做好的信号

| 件 | 位置 | 作用 |
|---|---|---|
| `<title>` 带品牌词 | 两个页面 | 搜索结果标题 |
| 正文首段出现 **PopAgent** | `.lede` 第一句 | 品牌词匹配不只看标题，正文没有品牌词是常见失分点（原来 h1 是口号、正文没提过 PopAgent） |
| `SoftwareApplication` JSON-LD | 两个页面 | 让引擎知道这是免费的开发者工具 |
| `WebSite` + `Organization` JSON-LD | 两个页面 | **品牌搜索时标题上方的站名**靠它 |
| 双向 `hreflang` + `x-default` | 两个页面 + sitemap | 中英两版不被当成重复内容 |
| `robots.txt` / `sitemap.xml` | `docs/site/` | 爬虫入口 |
| **IndexNow** | `docs/site/e264b1e4….txt` + `scripts/indexnow.mjs` | 改了页面推一下，Bing/Yandex/Naver 立刻来抓；Google 不参与这套 |

**每次改完页面，发完站点，跑一次：**

```bash
wrangler pages deploy docs/site --project-name=pop-agent --branch=main --commit-dirty=true
node scripts/indexnow.mjs
```

---

## 5. 绕不过去的现实：`PopAgent` 这个词已经有人用了

`popagent.ai` 是一款**同名的 Mac 原生 agent**（图拉鼎 / Tutu Studio），已正式发布，X 上传播很广；
Bing 搜 `popAgent` 的首页几乎全是它（实测我们只出现了 GitHub 仓库，官网一次都没出现）。
另外 GitHub 上还有一个做量化交易的 `HowardLiYH/PopAgent`。

这意味着：**纯品牌词短期抢不到第一**，别在上面硬拼。可行的三条：

1. **永远带品类词**。「PopAgent coding agent 工作台」「pop-agent npm」「PopAgent web UI for Codex」——
   这些组合词对手没有内容，而我们的仓库、npm 页、README 已经在这些查询里排前面。
2. **让仓库和 npm 页做品牌入口**。搜 `pop-agent`（带连字符）时，npm 与 GitHub 天然靠前，
   这是最稳的一条路：README 首行已经把两者都写了。
3. **外链比站内优化更能拉动品牌词**。首发帖（V2EX / Linux.do / Show HN）、awesome-selfhosted、
   AlternativeTo 这些带链接的页面，权重远高于自己在页面上改几个字。

> 长期选择（需要你拍板）：给项目加个能区分的副标识，比如 **PopAgent Workbench**。
> 只改副标题不动代码，就能让搜索与分享时不再和 `popagent.ai` 混在一起。

---

## 6. 比 SEO 更急的一个问题：应用包同名

- 我们发的 macOS 应用是 **`PopAgent.app`**（`electron-builder.yml` 的 `productName: PopAgent`，`appId: com.popagent.app`）
- `popagent.ai` 也是一款 **Mac agent**，装到 `/Applications` 下极可能也叫 `PopAgent.app`

后果比搜不到更难看：用户装第二个时会被系统问「是否替换」，**互相覆盖**；
而我们 README 里那条修复 Gatekeeper 的命令 `codesign --force --deep --sign - /Applications/PopAgent.app`
可能作用到**别人的应用**上。

修改成本不高但要一起改的地方（**这次没动，等你决定**）：`productName`（→ `PopAgent Workbench`）、
`appId`、DMG 文件名与稳定副本名、官网下载按钮、README 全部路径引用、以及已装用户的升级路径。
