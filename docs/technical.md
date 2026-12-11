# YARC 技术与产品文档

本文档由原 `technical.md` 与 `design.md` 合并而来，是当前仓库的唯一权威项目文档。早期设计文档中的示例代码、伪数据库定义、旧技术选型和过时实现草案已移除。

## 项目概览

YARC（Yet Another Research Claw）是以 PDF 阅读为中心的 AI 学术研究工作台。

- **前端**：`apps/web`，Vue 3 + Vite + Tailwind CSS 4，状态管理使用 Pinia
- **PDF 阅读器**：`@embedpdf/vue-pdf-viewer` 与 EmbedPDF 插件体系
- **后端**：`apps/api`，Hono + TypeScript，统一监听 `PORT`（默认 3000），同时提供前端静态文件和 `/api/*`
- **数据库**：`packages/db`，Prisma + PostgreSQL/pgvector
- **共享包**：`packages/shared`，跨端类型和工具

## 产品与交互设计

### 核心理念

以 PDF 阅读为主工作区，将文献库、笔记、文件管理、检索和 AI 对话围绕当前文献组织。用户应能在“阅读 → 选中文本 → 提问/记录 → 检索/归档”的流程中少跳转、少等待。

### 功能优先级

| 优先级 | 功能 | 说明 |
|--------|------|------|
| P0 | PDF 阅读器 | 打开文献、翻页、缩放、文本选择 |
| P0 | 文献列表 | 左侧文献库，支持分类、搜索、排序和上传入口 |
| P0 | AI 对话 | 右侧面板，支持选中文本作为上下文提问 |
| P1 | 笔记系统 | 关联文献和页码的笔记、选中文本记录 |
| P1 | 文献上传 | PDF 上传、解析、向量化和元数据补全任务 |
| P2 | 文献搜索 | 本地关键词/向量搜索与 IEEE、Semantic Scholar 外部搜索 |
| P2 | 文献总结 | 基于解析文本生成摘要 |
| P2 | 文件管理 | `FILES_DIR` 工作区浏览、编辑、上传、下载 |
| P3 | 外观设置 | 主题、背景图片和模型可用性配置 |

### 主界面结构

主页面由三栏组成：

- 顶栏默认合并（设置 → 界面布局 → 合并顶栏，仅桌面端）：品牌、上传 PDF 和主题移到图标栏；论文搜索并入快速打开面板（`QuickOpen.vue` 的 `papers` 模式内嵌 `TopSearchBar embedded`）：`Ctrl+P` 和图标栏顶部的搜索按钮默认搜文件，输入 `?`（或全角 `？`）、按 `Ctrl+K` 或点面板顶部的「论文」切到论文搜索，空输入时退格返回文件。论文搜索的筛选和结果在面板内显示，面板关闭后结果保留；打开结果、保存或导入时面板自动收起；Agent 推送的搜索结果会直接打开论文模式。导入/解析/总结进度标记显示在标签栏右端（`statusTarget` Teleport）。AI 对话开关在标签栏最右侧，仍位于窗口右上角——停靠的对话打开时，对话自身的关闭按钮也在这个角落，开关不必远距离移动鼠标。标签栏在没有标签时也保留。对话停靠左侧（实验）时图标栏另有对话项。移动端和安装版 PWA 处于「窗口控件覆盖」模式时仍显示原顶栏（后者需要它作为可拖动的标题栏）。
- 布局切换动画（`lib/view-transition.ts`，可在设置中关闭，系统「减少动态效果」时自动关闭）：侧栏/对话开关、图标栏切换视图、对话位置、专注模式、LaTeX 与 Markdown 的分栏/仅编辑/仅 PDF/换位，以及文献库、论文、文件之间的标签切换，都通过 View Transitions API 过渡。切换前在 `<html>` 上加 `vt-layout`，仅在过渡期间给图标栏、侧栏、主区、对话、编辑器、LaTeX PDF 覆盖层和 Markdown 预览命名（`main.css`），各区域在新旧位置之间滑动并以裁切代替缩放；过渡期间暂停这些区域自身的 CSS 过渡。更新超过约 220ms（网络、确认对话框）时动画先行，其余变化直接显示，不会冻结页面。同类标签（文件之间）切换不加动画。图标栏的激活指示条在项目之间滑动，菜单弹出带缩放淡入。
- 最左侧是全局图标栏（`components/layout/AppRail.vue`，纯逻辑在 `lib/app-rail.ts`，仅桌面端）：文献库 / 笔记（阅读论文时）/ 文件 / 项目，进入科研项目后追加文件树 / Git / 历史和快速打开，底部是设置。左侧面板一次只显示一个，点击当前项收起或展开面板（同 `Ctrl+B`）；各面板分别记住宽度（`localStorage` 的 `yarc-sidebar-widths`，两处文件树共用一个宽度）。移动端（<768px）不显示图标栏，仍使用抽屉和面板内的导航按钮。
- 左侧栏：文献库、文件管理、设置三个模式；文献库内包含分类、文献列表、上传和文献操作。文件面板顶部有筛选框（按当前工作区的文件索引模糊匹配，含未展开的目录，`↑/↓/Enter` 打开，`Esc` 清除）、「定位当前文件」和「全部折叠」；文件夹展开状态按工作区分别保存（通用文件区沿用旧键，科研项目各自一份，新项目默认收起）。
- 中间区域：PDF 阅读器或文件编辑器；无文献时显示空状态；文件模式下支持 CodeMirror 编辑和 Markdown 预览。
  - 顶部是一条 32px 的标签栏（`components/layout/WorkbenchTabs.vue`，纯逻辑在 `lib/workbench-tabs.ts`），取代原先顶栏里的下拉切换器：左半部分是「文献库」和已打开的论文，右半部分是工作区文件，两部分之间留一段空隙；某一部分没有标签时不渲染，只有文献库而没有其它标签时整条标签栏不显示。
  - 进入文献库（含期刊浏览）即出现「文献库」标签，可按 × 关闭，是否打开保存在浏览器本地；论文标签沿用 `readerTabs`（会话内状态），文件标签沿用带工作区身份的最近文件列表（`projectId + path`），标签顺序单独持久化，不随最近使用顺序跳动。
  - 文件标签以 `projectId + path` 区分：点击其它工作区的文件先切换路由再加载文件。科研项目的文件用一个与文件图标等宽的项目首字徽标代替图标，完整的「项目 / 路径」在悬停提示中；标签宽度不随当前工作区变化。同一工作区内的同名文件附带所在目录。未保存/冲突状态显示为标签上的圆点，悬停变为关闭按钮；中键点击关闭标签。关闭当前标签回到上一个使用过的标签，没有可用历史时只在同一工作区内取相邻标签。
  - 标签栏右端是当前文件的图标按钮：Markdown 的编辑/预览/双栏/即时模式与换位，LaTeX 的编译、引擎、重新编译、取消、定位和 PDF 显隐（图标加文字），只读文件的系统打开。不再有「立即保存」按钮：实时文件自动同步，`Ctrl/⌘+S` 仍会立即写盘；语言和文件大小显示在编辑器状态栏。
  - 编辑器（`components/files/CodeEditor.vue`）在会话中只保留一个 CodeMirror 视图：切换文件时按 `projectId + path` 缓存并换入各自的 `EditorState`（`lib/editor-state-cache.ts`，LRU 最多 32 个），撤销历史、选区、折叠和滚动位置随文件保留；文件加载期间旧文档以只读方式留在屏幕上，不再闪出加载占位。删除或移动文件会丢弃对应缓存。实时文件通过 `lib/editor-ysync.ts` 绑定 Y.Text：来自服务端、Agent 或其他标签页的修改不进入撤销历史，`Ctrl/⌘+Z` 只撤销本人的编辑。
  - 编辑快捷键对齐 VS Code：多光标（`Ctrl+D`、`Ctrl+Shift+L`、`Ctrl+Alt+↑/↓`、`Alt` 拖动列选）、`Ctrl+G` 跳转到行、`Ctrl+Shift+[`/`]` 折叠；工作台快捷键：`Ctrl+P` 快速打开（最近文件 + 当前工作区文件索引）、`Ctrl+B` 侧栏、`Ctrl+Alt+B` AI 对话。右侧概览条在桌面端代替原生竖向滚动条，标出 Markdown/LaTeX 章节、搜索结果和光标位置。状态栏显示保存状态、行列（点击跳转）和缩进。默认语法配色来自 `main.css` 的 `--syntax-*` 变量，随明暗模式切换；编辑区保持透明，背景图仍可见。PDF 阅读器（文献阅读和 LaTeX 预览）同样只保留不透明的页面，页面周围、页间空隙和缩略图栏透出背景图（`main.css` 中 `body[data-app-background="on"]` 规则）。外观设置里的「PDF 纸张不透明度」（`theme.pdfPaperOpacity`，默认 100 = 白纸，仅有背景图时生效）低于 100 时，`PdfViewer` 对包住页面预览图和渲染瓦片的 `.pdf-page-paper` 施加 SVG 滤镜：像素 alpha 按 min(R,G,B) 降低，白色纸面透明、黑字和饱和色保持不透明，浅色填充和灰色会变淡。滤镜加在共同的包裹层上，避免瓦片与预览图重叠处 alpha 叠加。
  - 文件标签最多 16 个；已挂载的 PDF 阅读器和 LaTeX 预览仍最多保留 8 个。
  - LaTeX / Markdown 源文件使用单独的「正文字号」（`theme.editor.proseFontSize`，默认 15px；旧设置缺少该字段时取 15 与代码字号中较大者）和「正文最大行宽」（`proseMaxLineWidth`，默认 100 个字符，0 表示按编辑区宽度折行，需开启自动换行；LaTeX「布局」菜单里有 −/+ 快速调整，步长 4，超过 140 再加即不限）。编辑器设置带 `version` 字段：没有版本号的旧设置里的 88 视为旧默认值，读取时迁移到新默认值，其他取值保留（`lib/prose-line-width.ts`）。限制行宽时编辑器按字符数折行，编辑区更宽时文字列居中，并通过根元素的 `--code-editor-preferred-width` 报告所需宽度。代码文件不受影响。
  - LaTeX 编辑：`Ctrl/⌘+Enter` 立即编译（PDF 隐藏时先显示；焦点在 PDF 预览或页面空白处时同样有效），`Ctrl/⌘+S` 只保存。补全（`lib/latex-completion.ts`）覆盖 `\ref` 系列（`\eqref` `\cref` `\autoref` 等）和 `\cite` 系列（含 natbib/biblatex 变体与可选参数，逗号分隔多键），文献条目显示作者、年份和标题，也可按作者或标题筛选；用户定义的命令和环境（`\newcommand`、`\DeclareMathOperator`、`\newenvironment`、`\newtheorem` 等）一并补全，名称完全一致的排在最前。当前文件实时解析；同一文档的其它 `.tex`/`.bib`/`.sty` 由 `composables/useLatexProjectIndex.ts` 读取（只读，不创建实时会话），范围是文档主文件所在文件夹：项目设置中默认编译目标的入口文件夹包含当前文件时用它，否则用包含当前文件的其它目标、已编译入口或文件自身的文件夹；切换文件时超过 5 秒即刷新，每次编译前强制刷新。解析在 `lib/latex-project-index.ts`。
  - LaTeX 输入：在 `\begin{…}`（可带参数）行尾回车自动补 `\end{…}`，列表环境先放一个 `\item`；下方已有未配对、缩进不浅于本行的同名 `\end` 时不补。在 `\item` 行回车续写下一项，空 `\item` 上回车删除该项并减少一级缩进（`lib/latex-keymap.ts`）。补全环境时替换自动配对的右括号，多行插入沿用当前行缩进。`Ctrl+Shift+O` 或状态栏「大纲」打开符号面板：LaTeX 列出章节、图表标题和标签（Markdown 列出标题），按层级缩进、可筛选，从光标所在位置开始（`lib/editor-outline.ts` 的 `documentSymbols`）。
  - LaTeX 诊断：服务端把 `-file-line-error` 路径规范为相对源码根（`/workspace/x` 与 `./x` 都变为 `x`，TeX 发行版文件保持绝对路径，`diagnosticSourcePath`）。编译信息中带源文件和行号的条目可点击，按 SyncTeX 相同的坐标（项目构建加上目标的 `sourceRoot` 前缀）打开对应文件和行；同一构建中属于当前文件的错误和警告在编辑器中标出：整行底色、行号着色、悬停显示信息，概览条左缘有标记（`lib/editor-diagnostics.ts`）。标记随编辑移动，下一次构建替换；切换文件再回来时，同一构建的标记保留已随编辑移动的位置。
  - LaTeX 分栏默认按行宽自动分配：编辑器取其所需宽度（最多 55%），其余给 PDF；拖动分隔条改为固定比例并保存在 `yarc-latex-split-ratio`，双击分隔条或在布局菜单中恢复自动。编辑器可放在左侧或右侧（设置或布局菜单）。布局菜单还提供「仅编辑器」「仅 PDF」（在 PDF 中反向定位时回到分栏）和专注模式（收起侧栏与对话，再次切换恢复；Markdown 在标签栏有单独的专注按钮）。纯逻辑在 `lib/split-layout.ts`。
  - LaTeX 预览的 PDF 自动缩放有上限（默认 150%，即 10pt 正文约 15px，可在设置中改为 125%–200% 或不限）：预览区更宽时页面居中、两侧留白，窗口缩放时自动重算；手动缩放或点「宽」「页」后保持手动倍率直到下一次构建。实现见 `PdfViewer.vue` 的 `autoFitMaxZoom`，文献阅读器不受影响。
  - 文件树（`components/files/FileTree.vue`，纯逻辑在 `lib/workspace-tree.ts`）：刷新某个目录时与已加载的子目录合并，展开的文件夹不会收起重载，未变化的节点保持对象身份；实时变更事件在 80ms 内按目录汇总后逐一刷新，变更位于未加载目录时只刷新最近的已加载祖先。展开/收起按实际高度动画。重命名和移动共用同一流程：先把相关实时文件写盘，只有当前文件位于被改动项内时才随之切换到新路径；内联重命名在任意层级可用。上传期间文件树保持挂载。
  - LaTeX 编译在服务端进行，前端按文件（`projectId + path`）记住编译入口、构建 ID、PDF 显隐和引擎。已结束构建的元数据与日志一起保存在本次构建目录。浏览器刷新时按原工作区和构建 ID 查找：内存未命中时校验磁盘记录，并使用该构建的源码快照和产物，不自动编译。API 重启时未结束的任务不会恢复；缺少完整记录的旧版构建、已清理或不完整的构建也不可恢复。
  - 科研项目的 LaTeX 编译先将编译范围内的实时编辑写入磁盘，再复制源码并提交构建任务；编译不额外创建历史检查点，也不主动等待待处理的写作历史批次。自动写作历史仍按项目设置运行。
  - LaTeX 默认启用增量编译。同一工作区、源码根目录、入口、引擎和 Docker 镜像 ID 可复用当前 API 进程中上一次成功构建的辅助文件，由 `latexmk` 判断引用等处理步骤是否需要重跑。每次构建仍生成独立的源码快照、PDF 和 SyncTeX，不覆盖旧预览；源文件集合变化时从空输出目录编译。增量编译失败时，在剩余超时预算内从空目录重试一次。`LATEX_INCREMENTAL_ENABLED=false` 可关闭复用。
  - LaTeX 自动清理在 API 启动时、之后每小时及构建结束后尝试执行。仅处理 `LATEX_OUTPUT_DIR`（默认 `DATA_DIR/.latex-builds`）下由新版标记的已结束构建。构建归属各自的科研项目或通用工作区，独立按完成时间判断：失败或取消超过 5 天、成功超过 20 天才清理，不限制构建数量。排队和运行中的构建不清理；当前进程最近 15 分钟内访问过的构建暂缓删除。清理同步释放内存记录，不删除科研项目源码或历史检查点；旧版未标记目录不会自动删除。`LATEX_CLEANUP_ENABLED=false` 可关闭自动删除；输出目录应位于科研项目之外，并由单个 API 实例独占管理。
  - 项目列表、项目设置和全局设置页不是标签，停留在这些页面时没有激活的标签，但标签栏仍可用于切回论文或文件。
- AI 对话面板有三种位置（`lib/chat-form.ts`）：停靠右侧（占用工作区宽度）、浮动（盖在右侧上方、从标签栏下方开始，不改变编辑器和 PDF 宽度）以及实验性的左侧停靠（需在设置中开启，与左侧面板共用位置，打开一个即收起另一个）。「写作」（文件视图中的 LaTeX / Markdown 文件）与其他页面分别记住位置和开关：两者默认都停靠右侧并打开；在写作时改为浮动或关闭对话，只影响写作（开关在本次会话内记住，位置长期保存）。`Ctrl+Alt+B` 或右上角按钮开关对话。位置可在对话标题栏的位置按钮或设置中切换。
- 右侧栏：AI 对话面板；支持会话、分支、模型选择、推理力度、流式输出和停止生成。流式文本按显示帧均匀释放（`lib/stream-pacing.ts`，最多落后约 200ms）；正文、思考和工具参数由面板内的小组件自行读取，流式期间只重渲染增长中的部分，历史消息不随之重渲染；正文用增量 Markdown 渲染，工具卡片折叠时不渲染详情；切换会话时以骨架占位代替空状态。对话作用域（通用对话或某个科研项目）与左侧/中间页面解耦，在标题栏左侧的作用域标签中切换，并保存在浏览器本地；打开文献、文件、设置等页面不会改变对话，显式进入某个项目工作区时会选中该项目的对话，但打开跨项目文件链接或切换文件标签不会改变对话。`@current` 按对话作用域换算路径：项目对话引用通用区公开文件或临时 PDF 时使用 `../../` 路径；引用其他科研项目的文件时，前端附带所属 `projectId`，后端换算为相对对话工作区的路径（项目对话为 `../<directoryName>/…`，通用对话默认为 `projects/<directoryName>/…`）；通用区受保护目录的文件仍会提示无法引用。
  - 输入 `@current` 时显示目标文件的工作区与路径，或文献库论文标题。主消息发送前按对话工作区核对 `@file`、`/read` 和发送时的 `@current`；只有引用其他工作区文件时才列出外部文件，一次确认后发送。取消或文件不可引用时保留草稿。文献库论文和临时论文（临时 PDF 阅读器）不算跨工作区文件，`@current` 指向它们时不弹确认。
  - 科研项目之间不再对 Agent 隔离：read/edit/write 工具可读写任一已登记项目的文件，按路径查找所属项目，并交给该项目的实时文件服务处理（历史基线、实时编辑合并、变更事件）。各项目的 `.git`、敏感文件和符号链接仍被拒绝；`@file` 和消息中的 `[FILE:…]` 链接同样接受这些路径，点击后先切换到目标项目。通用文件接口 `/api/files/*` 仍不暴露 `projects/`，项目文件的浏览和编辑继续走 `/api/projects/:id/files/*`。

核心交互流：

- 打开应用后进入主页面，登录成功后加载文献库和远端主题。
- 点击文献后进入 `/paper/:id`，中间区域加载 PDF，右侧对话可携带当前文献上下文。
- 在 PDF 中选择文本后，可用于 AI 提问或创建笔记。
- 上传 PDF 后创建解析任务；解析完成后自动触发向量化和元数据补全。
- 后台任务和文件变更通过 SSE 推送，前端按文献状态或文件事件刷新。
- 任务状态（`lib/paper-job-status.ts`）：除「导入到文库」和论文总结外，上传、重新解析等来源的 MinerU 解析、向量和元数据任务也进入进度标记：执行中显示「解析 已结束/总数」，全部结束后显示「解析完成」或「解析结束 · 失败 n」，按 × 关闭。点击任一进度标记打开「任务队列」面板：本轮失败项及原因、后台执行中和排队中的任务（`GET /api/tasks?status=active|pending` 与 `/api/tasks/stats`，排队最多列 50 项）、本轮已完成项；面板打开时收到任务状态事件会合并刷新队列；上一轮结束后新任务开始时重新计数。进度标记只记录本页面收到的事件；文献列表行对未完成或失败的文献显示持久标记（待解析/解析中/解析失败/待向量化/向量生成中/向量失败），解析失败的悬停提示和文献详情显示 `metadata.jobError` 中的原因。

## 常用命令

```bash
# 安装依赖
pnpm install

# 启动 Docker PostgreSQL/pgvector
pnpm docker:db:up

# 初始化或更新数据库
pnpm db:migrate
pnpm db:seed

# 本地开发
pnpm dev

# 一步启动数据库和开发服务
pnpm docker:dev

# 类型检查 / 构建
pnpm build
```

## 运行模型

- 默认运行路径是宿主机 Node.js；Docker 只用于启动 PostgreSQL/pgvector。
- `pnpm dev` 会先构建前端，再同时运行 `apps/web` 的 Vite build watch 和 API watch。
- 浏览器访问入口为 `http://localhost:3000`。
- API 会从 `apps/web/dist` 提供前端资源；前端改动需要等 build watch 产出后刷新页面。
- `docker-compose.yml` 将 PostgreSQL 绑定到宿主机 `127.0.0.1:${POSTGRES_PORT:-5432}`。
- 应用默认数据库连接为 `postgresql://yarc:yarc@localhost:5432/yarc`。

## 目录结构

```text
yarc-v2/
├── apps/
│   ├── api/                          # Hono 后端
│   │   └── src/
│   │       ├── routes/               # 路由（按资源分）
│   │       ├── services/             # 业务逻辑
│   │       ├── lib/                  # 中间件、工具、配置
│   │       ├── data/                 # 内置数据，如期刊分级
│   │       └── index.ts              # 入口（API + WebSocket + 静态资源）
│   └── web/                          # Vue 前端
│       └── src/
│           ├── components/           # 组件
│           ├── pages/                # 页面
│           ├── stores/               # Pinia 状态
│           ├── composables/          # 组合函数
│           ├── lib/                  # 前端工具
│           └── styles/               # 样式
├── packages/
│   ├── db/                           # Prisma schema、client 导出、seed
│   └── shared/                       # 共享类型和工具
├── data/                             # 运行时数据
│   ├── papers/                       # PDF 文件
│   ├── files/                        # 用户文件工作区
│   ├── backgrounds/                  # 背景图片
│   └── postgres/                     # Docker 数据库数据
└── docs/
    └── technical.md                  # 当前合并文档
```

## 代码约定

### TypeScript

- 使用 ESM；本地后端相对导入保留 `.js` 后缀，例如 `../lib/config.js`。
- 保持 `strict` TypeScript 通过。
- 避免用 `any` 绕过类型，除非是在第三方接口、WebSocket、流式响应等边界处，且范围要小。
- 代码风格：单引号、无分号、两空格缩进。

### 后端（apps/api）

- 路由放在 `apps/api/src/routes`，负责 HTTP 参数、状态码和响应形状。
- 业务逻辑放在 `apps/api/src/services`。
- 通用能力放在 `apps/api/src/lib`。
- 数据库访问通过 `@yarc/db` 导出的 `prisma`，不要创建额外的 PrismaClient。
- 错误响应格式：`{ error: { code, message } }`。

### 前端（apps/web）

- 使用 Vue SFC 与 `<script setup lang="ts">`。
- 组件放 `apps/web/src/components`，页面放 `apps/web/src/pages`，Pinia store 放 `apps/web/src/stores`。
- 可复用请求逻辑放 `apps/web/src/composables`。
- 路径别名 `@/*` 指向 `apps/web/src/*`。
- 共享类型优先放入 `packages/shared`。

## 前端页面路由

当前路由由 `apps/web/src/router.ts` 定义：

| 路径 | 说明 |
|------|------|
| `/` | 主页面（文献库 + PDF / 文件编辑器 + AI 对话） |
| `/login` | 登录页 |
| `/papers` | 重定向到 `/` |
| `/paper/:id` | 打开指定文献 |
| `/files` | 主页面的文件管理模式 |
| `/settings` | 主页面的设置模式 |

## API 路由

### 公开或认证跳过

```text
POST   /api/auth/login
POST   /api/auth/logout
GET    /api/auth/me
GET    /api/health
GET    /api/settings/models
GET    /api/pi/models
```

其余 `/api/*` 默认经过认证中间件。`POST /api/integrations/antigravity` 例外：要求专用连接令牌，不接受网页登录凭据，未配置令牌时关闭。

### Antigravity 文献插件

[本地 Antigravity 插件](../integrations/antigravity/yarc/README.md)通过 stdio MCP 暴露 `yarc_search_papers`、`yarc_papers`、`yarc_categories` 和 `yarc_notes`，与内置聊天共用参数定义和执行逻辑，不暴露 `yarc_system`。配置专用连接令牌后，四个工具的读写动作默认可用，无需第二个令牌。外部查询和 PDF 下载默认开启，可在服务端显式关闭；MCP 预览返回 Markdown 而非服务端路径，远程导入接受公开 HTTPS 或调用方提供的 PDF 字节，不读取服务端文件路径。侧栏显式选择来源，可把文献附到会话；`abstractLookup` 用于后续取摘要，外部编号不作为本地论文 ID 使用。

插件的 `skills/` 随包分发 `np-hard-definition`、`paper-summary` 和 `idea-propose`，包含论文标签分类与必读清单。Antigravity 直接发现这些 Skill；需要读写文献时，Skill 使用同一 MCP 连接。插件不读取或自动注入 `ANTIGRAVITY.md`，需要时由用户手动提供。

回答引用标签默认位于侧栏首位。插件无需发消息即可直接读取选中的 Antigravity 本地会话日志，按最终回复分组提取 `paper://` 引用并分页展示。`Stop` Hook 登记最近活跃的会话作为来源，宿主会话 ID、侧栏选择或显式输入会话 ID 都可用于定位；读取历史不会扫描其他会话日志。面板点击论文时，`yarc_resolve_reference` 只返回详情或候选；有 PDF 时服务端签发短期阅读凭据。只有用户点击「阅读 PDF」调用 `yarc_open_pdf`，才向一个已登录 YARC 窗口发送定向 SSE，复用本地或外部临时阅读器。这两个侧栏阅读动作不接受任意下载 URL、不写入库、不上传整份对话，也不拦截 Antigravity 正文链接。

### 文献管理

```text
GET    /api/papers
GET    /api/papers/search
POST   /api/papers
POST   /api/papers/upload
POST   /api/papers/import-from-search
GET    /api/papers/import-jobs/:id
GET    /api/papers/:id
PUT    /api/papers/:id
DELETE /api/papers/:id
GET    /api/papers/:id/pdf
HEAD   /api/papers/:id/pdf
POST   /api/papers/:id/summarize
POST   /api/papers/:id/enrich
POST   /api/papers/:id/reparse
```

PDF 文件接口保留 `HEAD`、Range、ETag 和缓存语义。

后台 PDF 导入支持 `pdfBase64`（旧别名 `file`），以及 `pdfUrl` / `openAccessPdf.url` / `pdfPath` 中的 HTTP(S) URL、`file://` URL 或本地路径。本地绝对路径可位于项目和 `DATA_DIR` 之外，但必须是服务进程可读取的普通文件；相对路径以发起导入的 Agent 当前工作区为基准（项目对话为项目根，普通 HTTP 导入为 `DATA_DIR`）。本地路径指服务器文件，不是浏览器所在设备的路径。导入保留 50MB 限制和 `%PDF-` 文件头校验；其他 URL 协议明确报错。此导入能力不改变通用/项目文件接口的路径隔离规则，也不提供完整文件系统沙箱。

### 分类与搜索分类

```text
GET    /api/categories
POST   /api/categories
PUT    /api/categories/:id
DELETE /api/categories/:id

GET    /api/search-categories
GET    /api/search-categories/flat
GET    /api/search-categories/:id
POST   /api/search-categories
PUT    /api/search-categories/:id
DELETE /api/search-categories/:id
GET    /api/search-categories/:id/papers
POST   /api/search-categories/:id/papers
DELETE /api/search-categories/:categoryId/papers/:paperId
POST   /api/search-categories/move-paper
GET    /api/search-categories/search
```

### 笔记

```text
GET    /api/notes/:paperId
POST   /api/notes/:paperId
GET    /api/notes/detail/:id
PUT    /api/notes/:id
DELETE /api/notes/:id
```

### 对话与流式聊天

```text
GET    /api/conversations
POST   /api/conversations
GET    /api/conversations/:id
DELETE /api/conversations/:id
GET    /api/conversations/:id/messages
PUT    /api/conversations/:id/selection
GET    /api/conversations/:id/context-usage
PUT    /api/conversations/:id/title
GET    /api/conversations/:id/streaming-message
POST   /api/conversations/:id/streaming-message/:messageId/stop

WS     /api/chat?conversation_id=...
```

WebSocket 支持发送新消息（含 `editMessageId` 编辑、`retryMessageId` 重试失败轮次）、附着到仍在进行的流式消息、回放缓冲事件和停止生成。`GET /messages` 返回当前路径的消息和路径上的思考级别；用户消息如有其他版本会带 `variants: { index, total, entryIds }`。`PUT /selection { entryId }` 切换到某个版本（生成中返回 409）。

刷新恢复对话时，前端利用本地保存的会话 ID，将历史消息请求与会话列表请求并行发出；只有服务器列表确认会话仍属于当前作用域后才展示预取内容。请求失败和工作区切换会安全回退或丢弃预取结果，不在浏览器持久化聊天正文，也不再在浏览器保存分支选择；模型设置和运行时初始化不阻塞已有历史的首次显示。

重连时，`streaming-message` 的 `excludedMessageIds` 标记已提交但不在当前 Session 路径上的旧消息（例如 `context_compact` 切到摘要分支前的消息）。前端不再从回放中恢复这些消息，但仍推进事件游标，避免它们被追加到压缩后的内容下方。普通 Pi compaction 不改变原始会话路径，压缩前消息仍按路径顺序保留；尚未写入元数据的当前叶节点后继也不会被误排除。

### 搜索

```text
GET    /api/search
GET    /api/search/download-pdf
```

`/api/search` 支持参数：

| 参数 | 说明 |
|------|------|
| `q` | 搜索关键词，必填 |
| `source` | `semantic_scholar`、`ieee`、`local`、`vector` |
| `field` | `all`、`title`、`author`、`abstract`、`year`、`journal`、`venue`、`doi` |
| `page` | 页码 |
| `limit` | 每页数量 |
| `year_from` / `year_to` | 年份范围 |

### 任务、文件、设置和 Agent

```text
GET    /api/tasks
GET    /api/tasks/stats
GET    /api/tasks/:id
POST   /api/tasks/:id/cancel
POST   /api/tasks/:id/retry

GET    /api/files
GET    /api/files/content
PUT    /api/files/content
POST   /api/files/file
POST   /api/files/directory
PATCH  /api/files/path
DELETE /api/files/path
POST   /api/files/upload
GET    /api/files/download
GET    /api/files/image

GET    /api/settings
PUT    /api/settings/:key
GET    /api/settings/models
GET    /api/settings/prompt-defaults
GET    /api/settings/themes/active
PUT    /api/settings/themes/active
GET    /api/settings/pi-enabled-models
PUT    /api/settings/pi-enabled-models
GET    /api/settings/background-images
POST   /api/settings/background-images

GET    /api/rankings/all
GET    /api/rankings/custom
PUT    /api/rankings/custom
GET    /api/rankings/search
GET    /api/rankings/:name

POST   /api/agent/auto-classify
GET    /api/events
```

`/api/events` 是 SSE 通道，用于推送文献状态、任务状态、文件变更和搜索结果等事件。

## 搜索功能

搜索功能在 `apps/api/src/services/search.service.ts` 中实现，当前为 TypeScript 原生实现：

- **本地向量搜索**：通过 `embeddingService` 生成查询向量，使用 pgvector 在 `paper_chunks` 中检索相似内容。
- **本地关键词搜索**：使用 Prisma raw SQL / PostgreSQL `ILIKE` 检索标题、作者、摘要、年份、期刊/会议等字段。
- **IEEE Xplore**：直接调用 IEEE Xplore API，需要 `IEEE_API_KEY`。
- **Semantic Scholar**：直接调用 Semantic Scholar Graph API，`SEMANTIC_SCHOLAR_API_KEY` 可选。

上传或重新解析 PDF 后，后台任务会触发解析、分块和向量化；向量搜索依赖 `paper_chunks.embedding` 已生成。Embedding 客户端优先请求 Base64 Float32，仍接受 JSON 数值数组；服务明确拒绝编码参数时，会退回不带该参数的请求。两种响应都按 `EMBEDDING_DIMENSIONS` 保留一致的向量前缀，传输格式变化不需要重建向量索引。

## 数据库

Prisma schema 位于 `packages/db/prisma/schema.prisma`。

主要模型：

| 模型 | 表 | 说明 |
|------|----|------|
| `Paper` | `papers` | 文献信息、PDF 路径、解析/向量化/总结状态、元数据 |
| `Category` | `categories` | 文献分类树 |
| `Note` | `notes` | 关联文献和页码的笔记 |
| `Conversation` | `conversations` | AI 对话列表项；仅保存标题、绑定论文、模型和 Pi session 指针等元数据 |
| `PaperChunk` | `paper_chunks` | PDF 文本块和 pgvector 向量 |
| `Task` | `tasks` | 后台任务记录 |
| `Setting` | `settings` | 系统设置 |

对话历史以 **Pi SessionManager JSONL** 为唯一数据源：用户消息、助手消息、工具调用、思考过程、compaction 和分支内容都从 Pi session 文件读取。数据库不再保存 `Message`、`MessageBranch` 或 `StreamEvent` 表。

**一个对话 = 一个 Pi session 文件**（`services/pi-session-store.ts`）：

- 文件位于 `data/.pi/agent/sessions/<conversationId>/`，路径记录在 `conversations.pi_session_file`（唯一）。Pi 在第一条消息时才创建文件，文件落盘后才记录路径；已记录但丢失的文件会报错，不会静默换成空会话；对话目录里尚未记录的文件（落盘与写库之间崩溃）会被采纳。
- 编辑消息、重试失败轮次和 `/tree` 导航都是**同一文件内的兄弟分支**：Worker 先 `navigateTree(被替换的用户消息)` 回到其父节点再提问，不复制前缀。Pi 的 `newSession`/`fork`/`switchSession` 命令动作在 YARC 中被拒绝。
- 「版本」切换器由服务端按树计算：用户消息按最近的位置祖先（用户/助手消息、compaction、branch_summary）分组，跳过 model/thinking 变更、label、custom 等条目；摘要之后的新轮次不会成为被丢弃路径的版本。
- 当前路径按「最新事件为准」解析：若文件中最新条目晚于最后一次显式选择（`pi_selected_entry_id`/`pi_selected_at`，由版本切换和无摘要的树导航写入），就是该条目；否则是所选条目下最新的条目。追加消息不需要写库；Worker 每次运行前都按此规则对齐其内存叶节点。
- 会话文件只由该对话的 Runtime Worker 写入；API 进程只读解析后的内存副本（按 path+mtime+size 缓存），/btw、上下文用量回退和子代理控制均使用内存副本。唯一例外是 Worker 不存在时补写失败轮次（启动前失败、重启恢复）。
- 旧的「每个分支一个文件」数据用 `pnpm --filter @yarc/api migrate:pi-sessions`（默认只读预演，`-- --apply` 执行，`-- --rollback <备份目录>` 回滚）合并：按 entry ID 取并集并逐分支校验路径与显示内容一致，原文件移入 `data/.pi/agent/session-migration-backups/<时间>/`。执行前须停止 API；未迁移的对话会在启动日志中告警。

Web 对话的 Pi Extension 由长生命周期 Runtime Worker 承载。每个活动对话拥有独立 Worker、Extension module cache、Session runtime 和 Web TUI surface（运行时 key 中的 `branchId` 恒为 `main`，仅为协议兼容保留）；不同 conversation 可并行，同一 conversation 仍只允许一个主生成 producer。最终消息在 Pi `message_end` 后同步写入 JSONL并执行提交屏障，Worker 回收不承担消息保存。生成中的 prompt/delta 临时记录到 `data/.pi/agent/runtime-streams`，正常提交后清理，API 重启时恢复为 aborted turn。

浏览器刷新或切换对话只 detach WebSocket subscriber，后台 Runtime 和 StreamBuffer 继续生成。Pi package 安装、更新、启用、禁用或卸载后会重建空闲 Worker；正在生成的 Worker 在 settled 后重建，以清除 Extension module cache。Web 对话的模型和思考级别按 conversation 保存，不会因 `AgentSession.setModel()` 或 `setThinkingLevel()` 改写全局 `settings.json` 默认值；默认值仅由设置页显式修改。`pi-context` 的 `/acm` 启用标记会在同一 API 进程内的 Runtime 重建后自动恢复；API 完全重启后需要重新执行 `/acm`。

页面重连（刷新、切回对话）时先用 `GET /api/conversations/:id/streaming-message` 取回本次运行的重放日志，再从其末尾序号接入 WebSocket。重放日志只存在于 API 内存（`lib/stream-buffer.ts`），与 Pi JSONL 和崩溃恢复日志无关；为了不让长时间运行拖慢重连，它只保留恢复界面所需的内容：相邻的正文、思考和工具参数增量合并为一条；工具的完整参数到达（`tool_call`）后，此前流式传输的参数增量被清空，只留占位以保持工具卡片的位置；终端界面（`agent_ui_tui_output`）每个 surface 只保留最新一帧。在线订阅者仍逐条收到全部事件。响应超过约 2 MB 时，API 日志按事件类型记录条数和大小（不含内容）。前端（`stores/chat.ts` 的 `attachStream`）按约 24 ms 一片应用重放事件，片间让出主线程；期间切换对话会放弃这次重放。

### MinerU 与 llama.cpp 生命周期

MinerU 和 llama.cpp 默认由外部进程管理，YARC 只调用其 HTTP API。配置按需启动后，`ModelServiceManager` 会在请求进入 pending queue 时先检查健康地址；健康服务已存在时，若没有显式 `stopCommand` 则视为外部所有，不会由 YARC 停止；配置了 `stopCommand` 则表示明确允许管理器接管该 supervisor-managed 服务。健康检查失败时执行配置的启动命令，等待服务健康后继续请求。只有 pending queue 和活动 lease 都为空，且持续空闲达到 TTL 后，才执行停止命令；没有配置停止命令时，才回收由本进程直接启动的进程组。API 关闭时也会释放由本进程创建或启动命令声明接管的服务。

Docker、systemd 等 supervisor 应配置成对的 `*_START_COMMAND` 和 `*_STOP_COMMAND`，因为启动命令本身通常只是短暂的控制进程，不能通过杀掉它来停止容器或 unit。例如：

```text
MINERU_START_COMMAND=docker start my-mineru-container
MINERU_STOP_COMMAND=docker stop -t 30 my-mineru-container

LLAMA_CPP_ON_DEMAND=true
LLAMA_CPP_START_COMMAND=systemctl --user start llama-server.service
LLAMA_CPP_STOP_COMMAND=systemctl --user stop llama-server.service
```

使用 Compose 时只操作目标服务，例如 `docker compose ... up -d mineru` / `docker compose ... stop mineru`，不要使用会影响其他服务的 `docker compose down`。MinerU 设置 `MINERU_START_COMMAND` 后启用托管；如果使用 supervisor，还应设置 `MINERU_STOP_COMMAND`。llama.cpp 还必须同时设置 `LLAMA_CPP_ON_DEMAND=true` 和 `LLAMA_CPP_START_COMMAND`，并在 systemd/Docker 场景设置 `LLAMA_CPP_STOP_COMMAND`。按需管理器不负责修改 llama.cpp 的模型路由策略；如需限制多模型常驻，应另外使用 llama.cpp router 的 `--models-max`，并优先使用其自身的 `--sleep-idle-seconds`。

### MinerU 云端解析

`MINERU_PROVIDER=cloud` 时，`mineru.service.ts` 改用 MinerU 官方精准解析 API（`MINERU_CLOUD_API_URL`，默认 `https://mineru.net/api/v4`），需要 `MINERU_API_TOKEN`：先 `POST /file-urls/batch` 申请上传链接（`model_version` 取 `MINERU_CLOUD_MODEL_VERSION`，默认 `vlm`；语言 `en`，开启公式和表格），再把 PDF `PUT` 到签名链接，按 3 秒起、最长 15 秒的间隔轮询 `GET /extract-results/batch/{batch_id}`，`done` 后下载 `full_zip_url`。响应中 `code` 非 0、状态 `failed` 或超过 `MINERU_CLOUD_TIMEOUT_MS` 都会让解析任务失败（`MINERU_ERROR` / `MINERU_TIMEOUT`），错误信息不含 token 和签名链接；轮询和下载的网络错误、429、5xx 会有限重试。超时后云端任务可能仍在运行并计入额度。文件超过 200MB 时在上传前拒绝；页数和每日额度以 MinerU 服务端为准。

云端模式不启动或停止本地 MinerU，`ModelServiceManager` 只作为并发闸门，正式解析任务和临时 PDF 预览仍共享 `maxConcurrentParses`。本地和云端 ZIP 都整理为同一套产物：`mineru/artifacts/` 下的 `paper.md`、`paper_content_list.json`、`paper_content_list_v2.json`、`paper_middle.json`（云端 `layout.json`）和 `images/`，不保存云端附带的原 PDF 副本与 `*_model.json`；`mineru/result.json` 记录 `provider`、`backend`（请求的模型版本；MinerU 实际使用的后端见 `paper_middle.json` 的 `_backend`，例如云端 `vlm` 目前为 `hybrid`）和 `task_id`（云端为 `batch_id`）。下游向量化、摘要和统计无需区分来源。

修改 schema 后执行：

```bash
pnpm db:migrate
pnpm db:generate
```

不要手写或修改已有迁移。种子逻辑在 `packages/db/src/seed.ts`。

## 后台任务与实时更新

`apps/api/src/services/job-queue.service.ts` 提供进程内队列，任务类型包括：

- `parse_pdf`
- `generate_embedding`
- `summarize`
- `enrich_metadata`

任务会写入 `tasks` 表，默认最多并发 2 个。服务启动时调用 `recoverJobs()` 恢复未完成任务，并通过 `sseHub` 推送 `paper-status` 等事件。

## 文件管理与安全边界

文件管理根目录来自 `FILES_DIR`，默认与 `DATA_DIR` 一致。`file.service.ts` 会限制路径穿越、隐藏敏感路径，并保护以下区域：

- `.env` 和 `.env.*`，但允许 `.env.example`
- `.pi/auth.json`
- `.pi/models.json`
- `papers/` PDF 存储目录
- 根目录和 `.pi` 关键目录

文件变更 watcher 会通过 SSE 发出 `files-changed`，只有 `AGENTS.md`、Pi settings/keybindings、prompt/skill/theme/extension 等实际被 Runtime 读取的资源变更时才触发 Pi 服务重载；普通工作区文件变更不会重建 Runtime。

## 环境变量

环境变量集中在 `apps/api/src/lib/config.ts`：

| 变量 | 说明 | 默认值 |
|------|------|--------|
| `PORT` | 服务端口 | `3000` |
| `DATABASE_URL` | PostgreSQL 连接 | `postgresql://yarc:yarc@localhost:5432/yarc` |
| `JWT_SECRET` | JWT 密钥 | `dev-secret` |
| `PASSWORD_HASH` | 登录密码哈希 | 空（禁用认证） |
| `DATA_DIR` | 数据目录 | `./data` |
| `PAPERS_DIR` | PDF 存储目录 | `./data/papers` |
| `FILES_DIR` | 用户文件目录 | `DATA_DIR` |
| `MINERU_API_URL` | MinerU PDF 解析服务 | `http://localhost:8000` |
| `MINERU_START_COMMAND` / `MINERU_STOP_COMMAND` | MinerU 启动 / 停止命令；Docker 等 supervisor 应成对配置 | 空 |
| `MINERU_START_CWD` | MinerU 启停命令工作目录 | 空 |
| `MINERU_HEALTH_URL` | MinerU 健康地址；为空时从 API origin 推导 `/health` | 空 |
| `MINERU_START_TIMEOUT_MS` / `MINERU_IDLE_TTL_MS` | MinerU 启动超时 / 空闲停止 TTL | `120000` / `300000` |
| `MINERU_PROVIDER` | MinerU 解析来源：`local` 或 `cloud`；其他值会让解析失败 | `local` |
| `MINERU_API_TOKEN` | 云端模式 API Token | 空 |
| `MINERU_CLOUD_API_URL` | 云端精准解析 API 地址 | `https://mineru.net/api/v4` |
| `MINERU_CLOUD_MODEL_VERSION` | 云端模型：`vlm` 或 `pipeline` | `vlm` |
| `MINERU_CLOUD_TIMEOUT_MS` | 单篇云端解析总超时 | `1800000` |
| `EMBEDDING_API_URL` | Embedding 服务 | `http://localhost:15263/v1/embeddings` |
| `EMBEDDING_MODEL` | Embedding 模型名 | `Qwen3-Embedding-8B` |
| `EMBEDDING_DIMENSIONS` | Embedding 维度 | `1536` |
| `LLAMA_CPP_ON_DEMAND` | 是否启用 llama.cpp 按需托管；还需配置启动命令 | `false` |
| `LLAMA_CPP_START_COMMAND` / `LLAMA_CPP_STOP_COMMAND` | llama.cpp/router 启动 / 停止命令；systemd 等 supervisor 应成对配置 | 空 |
| `LLAMA_CPP_START_CWD` | llama.cpp 启停命令工作目录 | 空 |
| `LLAMA_CPP_HEALTH_URL` | llama.cpp 健康地址；为空时从 Embedding API origin 推导 `/health` | 空 |
| `LLAMA_CPP_START_TIMEOUT_MS` / `LLAMA_CPP_IDLE_TTL_MS` | llama.cpp 启动超时 / 空闲停止 TTL | `120000` / `300000` |
| `IEEE_API_KEY` | IEEE Xplore API Key | 空 |
| `SEMANTIC_SCHOLAR_API_KEY` | Semantic Scholar API Key | 空 |
| `PI_CLI_COMMAND` | Pi CLI 命令 | `pi` |
| `PI_CHAT_TOOLS` | Pi 聊天可用工具 | `all` |
| `ANTIGRAVITY_YARC_TOKEN` | Antigravity 专用连接令牌；至少 32 字符，可读写文献、分类和笔记 | 空（关闭端点） |
| `ANTIGRAVITY_ALLOW_EXTERNAL_SEARCH` | 外部查询、公开 PDF 预览与下载、导入时的外部元数据补全；仅在需要禁止联网时设为 `false` | `true` |
| `PI_CHAT_TIMEOUT_MS` | Pi 聊天超时 | `120000` |
| `PI_RUNTIME_IDLE_TTL_MS` | 空闲 Runtime Worker 回收时间 | `900000` |
| `PI_RUNTIME_MAX_ACTIVE` | 最大活动 Runtime Worker 数 | `12` |
| `PI_RUNTIME_START_TIMEOUT_MS` | Runtime Worker 启动超时 | `30000` |
| `PI_RUNTIME_JOURNAL_RETENTION_MS` | 已失活 Runtime journal 的保留时间；后台每小时清理 | `86400000` |
| `PI_EXTENSION_UI_TIMEOUT_MS` | Extension UI 默认超时 | `300000` |
| `PI_SESSION_DURABILITY` | Session 最终消息耐久级别：`strict`/`normal` | `strict` |
| `SUMMARY_TIMEOUT_MS` | 总结生成超时 | `300000` |
| `PDF_CACHE_DAYS` | PDF 缓存天数 | `2` |
| `CORS_ORIGIN` | CORS origin | `http://localhost:3000` |

不要读取、输出、提交或硬编码真实密钥。需要配置时使用 `.env.example` 作为模板，不要把真实 `.env` 内容写入文档或代码。

## Docker 数据库

| 文件 | 说明 |
|------|------|
| `docker-compose.yml` | PostgreSQL/pgvector 数据库 |
| `.env.example` | 环境变量模板 |

当前项目默认不从 Docker 启动应用容器；应用在宿主机通过 `pnpm dev` 或 `pnpm start` 运行。Docker Compose 只负责数据库：

- 使用 `pgvector/pgvector:pg16`
- 数据持久化到 `./data/postgres`
- 端口只绑定到宿主机 `127.0.0.1:${POSTGRES_PORT:-5432}`，避免默认暴露到局域网
- 开发默认连接串为 `postgresql://yarc:yarc@localhost:5432/yarc`

## 构建与检查

根据改动范围选择执行：

| 改动范围 | 检查命令 |
|----------|----------|
| 仅 API / DB | `pnpm --filter @yarc/api build` |
| 仅前端 | `pnpm --filter @yarc/web build` |
| 跨包改动 | `pnpm build` |
| Prisma schema | `pnpm db:migrate` → `pnpm db:generate` |

## 已移除或弃用内容

- `docs/design.md` 已合并进本文档，不再单独维护。
- 早期设计中的 `vue-pdf-viewer` 示例代码、Fastify/BullMQ 结构、手写 SQL schema、缓存示例代码和旧页面草图不再作为实现依据。
- 搜索不再依赖 Python 微服务，当前实现位于 `apps/api/src/services/search.service.ts`。
