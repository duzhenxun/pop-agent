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

`curl -s https://pop.xs25.cn/robots.txt` 会看到 Cloudflare 先塞进来一段托管内容，我们自己的文件排在它后面：

```
# BEGIN Cloudflare Managed content
User-agent: *
Content-Signal: search=yes,ai-train=no,use=reference
Allow: /

# Training crawlers
User-agent: GPTBot
Disallow: /
...
User-agent: Baiduspider
Disallow: /
...
# END Cloudflare Managed Content
```

**Baiduspider 被 Cloudflare 归进「训练类爬虫」**，所以它跟着 `GPTBot` / `ClaudeBot` 一起被整段 Disallow。
这条不改，百度侧做什么都没用（收录为零，站长平台提交也只会报「robots 限制」）。

### 关掉它：两条路，先选一条

| 绕法 | 效果 | 什么时候用 |
|---|---|---|
| `--allow-training`（只放开训练类爬虫） | 托管内容还在（`Content-Signal` 头保留），但那批指名 Disallow 全松开 | 还想保留「不接受 AI 训练」的立场 |
| `--fix`（不让 Cloudflare 托管 robots.txt） | robots.txt 完全以本仓库的 `docs/site/robots.txt` 为准 | **推荐**：规则只有一份，能在 git 里 review、能回滚 |

**A. 用脚本（要一个带 `Zone → Bot Management → Edit` 的 API token）**

```bash
CLOUDFLARE_API_TOKEN=xxx node scripts/cf-robots.mjs            # 先体检（Read 权限就够）
CLOUDFLARE_API_TOKEN=xxx node scripts/cf-robots.mjs --fix      # 或者 --allow-training
node scripts/cf-robots.mjs                                     # 再跑一次确认线上已生效（exit 0）
```

> wrangler 的 OAuth 登录态**不行**：实测 PUT 返回 `Authentication error`。要单独建 token。

**B. 网页上点（不用建 token）**

1. Cloudflare Dashboard → 选 `xs25.cn` 这个域
2. **Security → Settings**，用筛选器选 **Bot traffic**
3. 找到 **「Set your preference to block training in robots.txt」**，关掉
   （同一页还有 Managed robots.txt / Content Signals 的开关，要彻底交还控制权就一起关）

两个字段名记在这儿，以后看 API 对照：`ai_training`（训练类爬虫偏好）、`is_robots_txt_managed`（是否托管整份 robots.txt）。

改完确认（有 `Sitemap:` 行、没有 `Baiduspider … Disallow: /`、没有 `BEGIN Cloudflare Managed content`）：

```bash
curl -s https://pop.xs25.cn/robots.txt
```

> 顺带一提：这段托管内容还挡了 GPTBot / ClaudeBot / Bytespider 等一批 AI 抓取器。
> 对「AI 搜索里会不会提到你」有影响 —— 关掉它意味着这些都放开了。
> 真想挡，就在 `docs/site/robots.txt` 里显式写 User-agent 段，看得见、可 review、可回滚。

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
