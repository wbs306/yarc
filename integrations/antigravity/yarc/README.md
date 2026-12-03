# YARC 文献 · Antigravity 插件

在 Antigravity 桌面 App 的会话侧栏（常驻 Sidecar UI）秒开查看当前对话的论文引用、详情与 PDF，或检索 YARC 文献库、IEEE Xplore 与 Semantic Scholar 并直接发送到当前对话。Gemini 仍由 Antigravity 正常调用；插件不使用 ACP、headless 或 Gemini 凭据。4 个 MCP 工具由 `mcp_config.json` 提供，CLI 与对话模型可直接调用。

## 安装与连接

1. 在 YARC 服务端启动环境配置 `ANTIGRAVITY_YARC_TOKEN`（至少 32 字符的专用令牌）。已有令牌可直接使用；配置后四个工具默认可用，无需另配写入令牌。此令牌可读取、修改和删除整个实例的文献、分类和笔记，不按科研项目隔离；如果此前把同一个令牌发给了只应只读的使用者，请在升级前轮换。未配置令牌时接口关闭。不要复用网页登录密码或其他应用令牌，也不要把值放进项目文件。
2. 在 Antigravity 桌面 App 中安装此本地插件。可从仓库根在**装有 `agy` 的那台机器**执行以下官方管理命令（仅用于验证和安装，不用于运行模型）：

   ```sh
   agy plugin validate ./integrations/antigravity/yarc
   agy plugin install ./integrations/antigravity/yarc
   ```

   也可把完整的 `yarc` 插件目录复制到 `~/.gemini/config/plugins/yarc/`（全局）或当前工作区的 `.agents/plugins/yarc/`（工作区级），再在 **Customizations → Installed** 启用并重启 Antigravity。更新仓库源码不会自动更新已复制安装的版本，升级时请同步覆盖已安装目录并重启 Antigravity（以及刷新 MCP 服务）。

3. **MCP 工具连接与 Sidecar 自动复用**：在 **Customizations → Installed → YARC 文献 → MCP** 填写 `YARC_ORIGIN` 和第 1 步的 **YARC 连接令牌**（设置键仍为 `YARC_READ_TOKEN`，已有值无需重填）。地址示例 `http://127.0.0.1:3000`；异机使用受信的 HTTPS origin。YARC MCP 服务启动后会自动按安装作用域把有效地址与令牌写入 `~/.cache/yarc-antigravity-sidecar/mcp-connection/`（目录 `0700`、文件 `0600`），供同插件的 Sidecar 面板直接复用。
4. **侧栏 Sidecar 面板（可选手动覆盖）**：自 `0.13.0` 起，侧栏面板由常驻本地 Sidecar（`sidecars/yarc_library/`）提供，打开即可显示、无需每次冷启动沙箱 iframe。若已启用并配置 YARC MCP，侧栏会自动复用 MCP 的连接配置，无需再填一遍；仅查看「回答引用」列表也无需令牌。只有在未启用 MCP 或需要单独覆盖地址/令牌时，才需展开面板底部的「**YARC 连接设置**」手动保存（保存于 Sidecar 私有目录且权限为 `0600`）。
5. 切换到「文献检索」标签，选择来源、输入关键词并搜索（本地库可留空浏览）。勾选最多 8 篇论文，可选填写附加提问，点击「**发送到当前对话**」即可把论文信息和摘要直接发到当前对话；点击才会发送，不要发送不希望提供给 Gemini 的内容。

## 随插件安装的 Skill

Antigravity 按[插件目录约定](https://antigravity.google/docs/build-plugins#directory-structure)自动发现 `skills/` 下的 Skill。更新并启用完整插件后，可以按任务自动触发，也可以在聊天中输入对应命令；无需单独安装 Skill。

| 命令 | 用途 |
|---|---|
| [`/np-hard-definition`](skills/np-hard-definition/SKILL.md) | 理解 NP 难性并检查归约方向。 |
| [`/paper-summary`](skills/paper-summary/SKILL.md) | 精读论文并整理中文 Markdown 笔记，附[标签分类表](skills/paper-summary/references/tag_taxonomy.yaml)。 |
| [`/idea-propose`](skills/idea-propose/SKILL.md) | 根据文献提出部署优化研究问题，附[必读论文清单](skills/idea-propose/references/must_read_paper.md)。 |

使用 Skill 查询或保存 YARC 文献时，仍通过现有 MCP 连接。必读清单的本地论文 ID 若不适用于当前文献库，可按标题查找；研究项目的 `works/` 文件不随插件打包。

## 外部搜索

IEEE / Semantic Scholar 查询、外部 PDF 预览与下载默认可用。只有需要禁止联网查询或下载时，才在 YARC 服务端设置 `ANTIGRAVITY_ALLOW_EXTERNAL_SEARCH=false`。与内置工具一致，`yarc_search_papers` 的 `search` 不传 `source` 时默认 IEEE；查本地库必须传 `source:"local"`，侧栏会按当前选中的来源显式传入。外部查询会向上游发送关键词或论文标识，可能消耗配额。

## 工具与引用

四个模型工具与 YARC 内置聊天共用参数定义和执行逻辑。`yarc_system` 不对 MCP 暴露；侧栏界面、历史引用同步、详情解析与 PDF 打开均由常驻 Sidecar 提供，不在 MCP 中暴露界面入口。

| 工具 | 动作 |
|---|---|
| `yarc_search_papers` | `search`、`abstract`、单篇或批量 `preview`、`import`（正式入库任务）；支持 IEEE Early Access、刊会和年份筛选。 |
| `yarc_papers` | `list`、`read`、`save`、`classify`、`update`、`delete`；`read` 支持 `metadata`、`summary`、`pages`、`chunks`、`full_text`；库内文献与搜索收藏遵循内置工具的分支行为。 |
| `yarc_categories` | `list`、`create`、`update`、`delete`；支持 `library` 和 `search` 分类，以及内置的批量操作。 |
| `yarc_notes` | `list`、`create`、`update`、`delete`、`sync`；支持笔记类型、页码和批量操作，`sync` 只同步对应论文已经关联的 Markdown 笔记。 |

- MCP `preview` 返回 `markdown`，不返回服务端路径；未完成时用 `temporaryId` 再查。这个解析缓存不出现在通用文件区，也不进入 LaTeX 源码快照，和「阅读 PDF」使用的 YARC 临时阅读器互不影响。批量结果在 `previews` 中，单篇 Markdown 上限 40,000 字符，可按 `mode:"pages"` 取不同页段。MCP 不接收服务端文件路径或 `file://`；导入本地 PDF 时由调用方提供 `papers[].pdfBase64` 等 PDF 字节，或使用公开 HTTPS 下载源。远程 PDF 下载不复用服务端浏览器会话或订阅 Cookie；需要登录的 PDF 可由用户提供字节后导入。
- MCP 分页的 `page`、`limit` 上限为 100；批量数组最多 100 项，预览最多 10 篇。请求上限 70 MiB（含 Base64 和 JSON 开销，单份 PDF 仍限 50 MiB）。反向代理和宿主也可能有更低限制。
- 论文结果附 `citationMarkdown`；外部论文的 `abstractLookup` 可直接传给 `yarc_search_papers` 取摘要。不要把外部编号传给库内 `yarc_papers.read`，也不要编造论文标识。

## 按回复查看历史引用、详情和 PDF

1. 更新 YARC API 与插件并重启 Antigravity。默认打开「回答引用」，「文献检索」在第二个标签。读 PDF 时请保持原有的已登录 YARC 窗口打开。
2. 不用发消息。面板只读取**当前或选中的对话**现有的 `transcript.jsonl`，按最终回复分组提取 `paper://` 引用。较新的在前，点「加载更早的回复」继续查看；没有引用的回复也保留一组。切换对话后自动跟随 `window.sidecar.conversationId`，清除旧结果并读取新的对话。
3. 当 `window.sidecar.conversationId` 不可用（例如独立浏览器打开）时，面板自动回退到来源下拉菜单。来源菜单来自 `Stop` Hook 最近登记的对话；未登记或安装前的旧对话，只要本机日志仍在，可通过「按会话 ID 读取旧对话」直接读取。不会遍历其他对话日志，也不会上传回复正文或工具输出。无法读取时仍可手动粘贴。
4. `Stop` Hook 负责登记后续完成的对话。工作区安装仅登记该工作区的会话；全局安装覆盖启用插件的工作区。登记缓存位于 `~/.cache/yarc-antigravity-citations/automatic/`，每个安装作用域显示最近 24 小时的最多 24 个来源。这个限制不影响单个已选对话的历史回复。
5. **点论文标题**只在 Antigravity 面板显示标题、作者、摘要等信息，或让你选择候选，不切换 YARC 窗口。**点「阅读 PDF」**才通知最近连接且支持该功能的一个已登录 YARC 窗口：库内使用阅读器，外部可读 PDF 使用临时阅读器，不自动入库。没有 PDF 来源就不显示阅读按钮。外部解析遵守 `ANTIGRAVITY_ALLOW_EXTERNAL_SEARCH`。不会另开标签页或强制把浏览器切到前台。

## 手动使用规则

自 0.12.0 起，插件不再自动读取或注入 `ANTIGRAVITY.md`。需要时可把规则内容手动提供给 Antigravity。更新完整插件后重新打开 Antigravity，让宿主重新加载 Hook；无需重启 YARC API。旧对话已经收到的规则不会被撤回，如需不带旧规则的上下文，请新开对话。

## 验证状态

侧栏不内嵌 PDF 阅读器，也不拦截 Antigravity 正文链接。MCP 预览提供 MinerU 解析后的 Markdown。已用模拟服务、Sidecar 路由测试与合成 transcript 验证 MCP、Sidecar HTTP 接口、引用提取及窗口定向分发；仍需在更新安装插件并重启 Antigravity 后，实测 Sidecar 面板冷/热开启速度、切换对话自动刷新以及「发送到当前对话」。

从仓库根执行 `node --test integrations/antigravity/yarc/*.test.mjs` 运行独立插件测试。
