# 前端技术栈与实现约定

[评审入口](proposal.md) · [工作台交互](workbench.md) · [全栈架构](design.md) · [公开契约](contracts.md) · [验收](acceptance.md) · [任务](tasks.md)

Sandbox 采用和 Ramulus Web 相同的分层思路。一个轻量 Web 入口负责启动，同一个 React 工作台覆盖桌面、平板和手机。数据由独立 TypeScript SDK 提供，平台能力通过接口注入。单机安装仍由 Go 服务提供编译好的静态资源。

本稿参考 `ramulus-ai/ramulus` 修订 `40d52acf3f010141d7a9eac5258061625661c51e`。表中是该修订的直接依赖基线，以对应包的 `package.json`、`pnpm-workspace.yaml` 和 `pnpm-lock.yaml` 为准。独立仓的[版本目录](../../../pnpm-workspace.yaml)与[锁文件](../../../pnpm-lock.yaml)已固定这些依赖。兼容性、体积、许可证和离线重建情况见[实施记录](implementation.md)。

## 选型与加载时机

| 层次 | 主仓参考 | Sandbox 的决定 |
| --- | --- | --- |
| 运行与包管理 | `node@24.22.2`、`pnpm@10.28.1` | 开发及构建采用 Node 24 和 pnpm workspace。外部包使用 `catalog:`，内部包使用 `workspace:*`。预编译单机用户无需运行这些工具 |
| 语言与构建 | `typescript@6.0.3`、`vite@7.3.8`、`@vitejs/plugin-react@5.2.0` | M1 采用严格 ESM 和 TSX。Vite 构建浏览器，`tsc --noEmit` 单独检查类型。SDK 单独产出 ESM 与声明文件 |
| UI 运行时 | `react@19.3.1`、`react-dom@19.3.1` | M1 采用 `createRoot`、`StrictMode`、局部错误边界和 `Suspense`。全站单个 React 根实例，按功能拆分 |
| 状态与契约 | `zustand@5.1.0`、`zod@4.6.7` | M1 用 Zustand 管理界面意图，SDK 管理资源。Zod 校验外部输入输出，按领域导入协议模块 |
| 虚拟列表 | `@tanstack/react-virtual@3.14.34` | M1 小列表直接渲染，超过 200 项的目录加载虚拟列表。M4 审计页沿用。服务端分页与窗口渲染各自负责数据量和 DOM 数量 |
| 语言 | `i18next@27.2.12`、`i18next-icu@2.7.1`、`intl-messageformat@12.2.1` | M1 单独的语言运行时，按当前语言加载词典，ICU 处理复数和选择，`Intl` 负责日期、相对时间、列表和数字 |
| 文本编辑 | `@codemirror/state@6.7.6`、`@codemirror/view@6.44.3`、`@codemirror/commands@6.11.2`、`@codemirror/search@6.7.3` | M2 服务支持条件写且用户进入编辑器时加载。M1 小文本预览沿用纯文本 |
| 语法与输入 | `@codemirror/language@6.13.1`、`@codemirror/language-data@6.5.2`、`@lezer/highlight@1.2.5`、`@codemirror/autocomplete@6.20.4` | M2 按文件类型加载语言扩展。首批提供高亮、括号配对和查找，未知语言退回纯文本，不要求语言服务器 |
| 终端 | `@xterm/xterm@6.0.0`、`@xterm/addon-fit@0.11.0`、`@xterm/addon-search@0.16.0`、`@xterm/addon-unicode11@0.9.0` | M2 仅在打开已获授权的 PTY 时加载终端和样式。先用 DOM 渲染，尺寸适配、搜索和中文字符宽度分别验收 |
| 质量检查 | `@biomejs/biome@2.6.11`、`knip@6.56.0` | M1 用 Biome 检查格式和代码，Knip 检查无效导出与依赖，另设包边界和静态资源检查 |
| 测试 | `vitest@4.1.12`、`happy-dom@21.0.4`、`@testing-library/react@16.3.3` | M1 用 Vitest 测协议和缓存，组件测试用真实控件及合成数据。布局、软键盘、性能、CSP 和终端连接须另做真机或浏览器验证 |

**有意保留的差异。** 主仓的类型检查脚本使用 `tsrs@7.1.0-beta.tsrs5`。Sandbox 先以稳定 TypeScript 编译器完成独立检查。等测到类型检查成为瓶颈，再比较替换收益与不同架构的兼容性。主仓的 Turbo 和全局虚拟存储配置也不作为首次安装条件。

## 源码对照与模块边界

首列均为主仓路径，`UI/` 代指 `packages/workbench-ui/src/`。右列是 Sandbox 的设计边界。主仓代码作为设计依据，独立检出、构建和运行时均不解析 `@ramulus/*` 私有工作区包。

| 主仓实现 | 在 Sandbox 中怎样采用 |
| --- | --- |
| `apps/web/src/main.tsx`、`UI/Workbench.tsx` | `apps/web` 组装 SDK、浏览器平台、语言和首个路由。`packages/workbench-ui` 公开工作台挂载和释放入口、平台类型及基础样式。卸载释放订阅、计时器和观察器 |
| `packages/client/src/resource-cache.ts`、`UI/model/use-host-resource.ts`、`UI/host.tsx` | `sdk/typescript` 提供同步读取、请求合并、局部订阅和失效。React 适配放入工作台 `model/`，SDK 可在无 DOM 的 Node 中运行 |
| `UI/state/ui-store.ts`、`UI/shell/context.ts`、`UI/ui/KeepAlivePanels.tsx` | `state/` 创建每个会话自己的界面状态，`shell/` 统一管理视口、面板可见性、快捷键和返回顺序。工作区切换复用舞台 |
| `UI/ui/Wizard.tsx`、`UI/ui/Disclosure.tsx`、`UI/ui/BottomSheet.tsx`、`UI/ui/use-presence.ts` | 由 `ui/` 提供向导、可访问的展开控件、底部面板及进出场管理。`features/` 只描述领域选择、权限、校验和提交 |
| `packages/i18n/src/runtime.ts`、`UI/i18n.tsx` | `packages/i18n` 提供语言解析、词典加载、消息格式化与类型化键。工作台提供 React 上下文，语言切换不重建会话 |
| `UI/workbench/preview/SourcePreview.tsx`、`UI/workbench/preview/source-highlight.ts`、`UI/workbench/TerminalView.tsx` | `features/files` 和 `features/terminal` 各自管理命令式组件的挂载、尺寸、主题、焦点和销毁。任务列表通过 SDK 取摘要 |
| `UI/vite-perf-plugin.ts`、`UI/ui/lazy-chunk.tsx`、`apps/web/vite.config.ts` | 独立配置 Vite 入口、依赖分块、局部加载失败恢复及资源清单，适配 Go 静态服务 |
| `UI/fixtures/index.ts`、`packages/workbench-ui/vitest.config.ts`、`UI/styles/design-tokens-audit.test.ts` | 用相同工作台和合成 SDK 验证界面状态。测试入口单独构建，发布包清单禁止含测试入口、测试数据和开发开关 |

`api/contracts` 与 `sdk/typescript` 沿用 Apache-2.0，不依赖 React、Zustand、工作台、UI 词典、服务端或 Go 内部模块。`packages/i18n` 属于管理界面，随核心双许可。SDK 返回稳定错误码与结构化参数，界面按键翻译。开发期先把 UI 词典和 CLI 文案按错误码对齐，保留已有 Go CLI 的独立构建方式。

### 编译环境

- 根配置对齐 `ES2023`、`NodeNext`、`strict`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、`noImplicitOverride`、`noFallthroughCasesInSwitch`、`verbatimModuleSyntax`、`isolatedModules` 和 `erasableSyntaxOnly`。对公开包执行单独的声明消费测试。
- Web 和 UI 使用 `react-jsx`、`DOM`、`DOM.Iterable`。只有 Web 入口引入 `vite/client`，UI 不读取环境变量或 Node 全局。允许工具链直接解析 TS 扩展名的内部引用。发布 SDK 的导入路径与导出表必须能在干净消费者中解析。
- 每个包经 `exports` 暴露有限入口。工作台提供基础样式入口，功能样式随功能加载。测试用例通过独立入口注入模拟 SDK，不能借生产查询参数开启。生产入口不得深层导入其他包的 `src`。

## 一次任务如何更新三个视图

以「提交任务后切到文件，再从详情返回」为例。侧栏、任务页和详情面板同时需要状态。三处订阅同一授权范围下的任务摘要，只有打开报告或终端的视图订阅相应内容。

1. 用户在运行编辑器确认后，由同一处理函数生成一次操作键并调用 SDK。挂载、重渲染、严格模式重复执行副作用和路由恢复都不得发出写请求。界面只记录「正在提交」和本次意图，收到回执后再绑定任务。
2. SDK 以服务器、身份、项目、授权版本和资源标识分区。`peek` 同步读取，`read` 合并同键进行中的请求，`subscribe` 按资源通知，`invalidate` 只使受影响的记录过期。最后一名读取者退出时才可取消共享读取。取消等待不取消远端任务。
3. 工作台通过 `useSyncExternalStore` 订阅稳定快照。数据不变时保持引用稳定。Zustand 使用 `createStore` 和带选择器的 `useStore`，保存分栏、当前选择和未提交意图。任务状态、文件内容版本和操作回执只在 SDK 中维护。
4. 按行输出按字节游标续接，在可见视图中按动画帧批量刷新。仅正文变化时不重绘侧栏与工作区树。切到文件后保留任务摘要，忙卷展示解除写入锁的条件。确认清理后再使文件列表及保护摘要失效。
5. 身份变化优先于视图保活。丢弃旧投影、草稿、命令历史、面板和异步回调，拒绝迟到响应。跨标签页只广播退出和失效。主仓 `packages/client/src/shared-sse.ts` 的多标签页流复用留待 M4 单独评审，沿用当前[事件与授权约束](contracts.md)。

### 用量明细和汇总

单个页面请求同时读取明细和所需的最新汇总。工作台在当前组件内保留上次确认的用量版本、日期范围和查询入口。翻页传递版本和游标，只有服务确认版本相同才沿用旧汇总。切换项目、凭据或权限时销毁旧视图，禁止把账目写入浏览器持久缓存。读取失败时禁止下载不完整结果，可按同一游标重新查询。页面标题承接翻页后的键盘焦点。日期选择和时间范围统一使用 UTC，按界面语言格式化。详见[团队用量页](../../../packages/workbench-ui/README.md#team-cost-review)。

## 组件、视觉与设备适配

- **同一壳层。** 桌面与移动使用一份路由、选择和任务模型。用浏览器哈希与带类型的路由解析函数管理已知视图。`shell` 统一监听可视视口、键盘与缩放，按[四档布局](workbench.md)调整面板。局部区域使用容器查询。旋转或调整尺寸时保留舞台身份、文本选区和滚动锚点。
- **有限保活。** 切换页签时优先保留当前工作区和最近使用的面板。隐藏面板退出焦点顺序和读屏树，暂停观察器、动画和非必要更新。淘汰前保存非敏感布局和滚动锚点，未保存内容由当前会话单独保护。切换身份时立即清理。
- **流程组件。** 配对和恢复共用 `WizardRail`、`WizardStep`、`WizardOptionCard`、`WizardToggleRow` 和 `WizardFooter` 的交互约定。命名用轻表单，资源上限用 `Disclosure`，移动详情用 `BottomSheet`。确认和危险动作有单独的焦点恢复、键盘退出和重复提交保护。
- **原生 CSS 与图标。** 参考 `UI/styles/index.css`，从调色板、基础令牌、壳层、共享控件到移动与触控覆盖。功能样式使用局部类名，延迟加载后不得覆盖全局断点和触控目标。使用类型化 SVG 图标名、系统字体与等宽回退。需要新增字体时只打包经验证的本地字形并附许可。
- **动效。** 轻量反馈使用 CSS 过渡，需取消和反向的面板动效使用 Web Animations API。拖动更新 `transform`，内容滚到顶部后再交接给面板。`pointercancel`、切后台和关闭中重新打开都要恢复焦点及滚动。减少动效时直接完成状态切换。
- **多语言。** `system`、`zh-CN`、`en` 共用语义键。等待新词典时保留原语言，最新一次选择生效后整体切换。加载失败可重试。测试两份词典键名、占位参数、英文复数、中文长路径与硬编码文案。切换语言不得重新创建终端或重发操作。

## 轻量交付与延迟加载

| 时机 | 允许加载 | 验证要点 |
| --- | --- | --- |
| 打开登录页 | 首屏主题、语言、连接控件和必需的认证代码 | 保持 `/static/` 同源外部脚本和样式，不读取管理令牌文件，不预取未授权的资源 |
| 进入工作区 | 壳层、最近列表、任务摘要和对应的 SDK 模块 | 对已确认身份并行读取可见资源。只加载当前词典，侧栏切换不重复初始化 |
| 打开大目录 | 虚拟列表和目录构建逻辑 | 键使用卷和相对路径，折叠、筛选与回退维持焦点。虚拟化不会减少 v1 全量目录传输，另测网络和解析开销 |
| 开始编辑 | CodeMirror、相关样式和当前语言扩展 | 使用 `Compartment` 更新语言、主题和只读状态。保存前校验版本，冲突保留草稿，卸载销毁编辑器 |
| 打开 PTY | xterm.js、终端样式和启用的插件 | 通过 `ResizeObserver` 监听可见容器，在尺寸稳定后合并调整。关闭时释放插件和订阅，按行终端始终不下载 PTY 代码 |
| 管理项目或查看审计 | 实际授权的管理功能和对应契约 | 直接访问受限地址仍由服务端检查。匿名或普通用户路径不得提前加载管理页 |

Vite 将 React、协议和国际化等共享依赖按实际复用情况分块。编辑器、终端及其功能样式从动态入口导入，避免通过聚合导出或统一第三方分块进入首屏。加载边界放在面板内。网络抖动可重试该功能，版本切换导致资源失效时先保护草稿、核对待确认操作，再提示刷新。主仓的首屏主题习惯用同源外部启动文件实现，保持当前 Go 服务的 CSP。M1 不引入 Service Worker、远程中继或开发代理自动注入管理员身份。

在 M2 验证 CodeMirror 和 xterm.js 的运行时样式能在生产 CSP 下工作。若需要动态样式授权，先评审受限方案并验证真实浏览器。不得靠全站放宽策略解决问题。未通过时保留纯文本预览和按行终端。终端自动链接与 WebGL 加速按需求单独评审。富文本、文档转换、图表及桌面和移动原生外壳不进入基础包。

## 交付判据

沿用 [A05、A07、A10 至 A15](acceptance.md)。提交版本差异表、干净 SDK 消费测试、分块清单、首屏网络记录和真实浏览器结果。首屏预算按实际加载的 JS 与 CSS 计算，不能靠改变分块名称或延迟到首个可用帧之前规避统计。新增依赖若不能满足已有预算，先定位加载路径，移除无用代码或缩小功能入口，再决定是否调整选型。
