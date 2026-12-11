# 图形客户端的第二种运行方式：Claude Code TUI

> **2026-12-11 搁置。** 用户认为在图形客户端里做 TUI 审批太复杂，决定不再推进：本分支只作存档，日常换回官方 0.3.28，`ccdt` 只保留本地打字（分支 `dev/ccdt-local-input`）。最后一次实验是用钩子代替终端里的审批、提问和表单，脚本为 `scripts/experiments/tui-hook-decisions.mjs`、`tui-hook-decide.mjs` 和 `tui-hook-elicitation-mcp.mjs`。结论：普通审批和提问可以完全交给钩子；计划批准只能拒绝；MCP 表单可由钩子作答，但不能和终端同时作答。

2026-12-10 立项。起因：图形客户端的每一轮经官方 Agent SDK 运行（入口标记 `sdk-ts`），社区多处实测这类入口消耗 5 小时额度比交互式 CLI 快约 1.5–3 倍（anthropics/claude-code#97074 等，本仓库 #136、#294、#390）。`ccdt` 已经能在服务端的伪终端里运行原版交互式 CLI，但要另开系统终端。

## 目标与边界

- 运行方式：**Claude SDK**（现有，默认）或 **Claude Code TUI**。由桌面客户端侧边栏左上角的“CC Desk Tunnel”处改成的切换来选；这是**全局**设置，切换后所有会话（含已有会话）从下一轮起按新方式运行，正在进行的一轮跑完再切（2026-12-10 用户决定，取代原先“只在新建会话时选择”）。
- TUI 方式复用 `ccdt` 的服务端路径：伪终端里运行原版交互式 CLI，不伪造、不覆盖入口标记。
- 图形客户端自己附着这个终端，不需要另开系统终端；输入框写进终端，对话按现有导入显示。
- CLI 需要人决定时（审批、提问、菜单、目录信任），客户端里展开真实的终端画面，由人操作；程序不代按、不解析画面去回答。
- 首版：先做桌面客户端，网页版之后。TUI 方式下界面照旧显示对话和输入框，CLI 需要人决定时自动展开终端，也可随时打开（用户已确认）。
- 额度节省不作为验收标准：仓库里只有社区报告，功能做出来后自行实测。

## 阶段

| 阶段 | 内容 | 规模 |
|---|---|---|
| 0 | 验证整条链路：桌面客户端不经 `ccdt` 自己打开并显示终端，手动完成信任、审批和提问；会话记录的入口标记为交互式，对话进入客户端 | 中 |
| 1 | 全局路由与切换边界：服务端持久化全局 `sdk \| tui`（默认 `sdk`），连接时下发、修改后广播；所有新轮次由服务端统一分流，客户端看不到终端不得变成 SDK 回退。切换按会话交接：正在跑的一轮跑完，排队项和后台任务唤起的下一轮也受边界约束，不双写。定时任务走同一入口；`compactIdle` 在 TUI 下不主动压缩；ACP 与网页版首版明确拒绝发轮次 | 中 |
| 2 | 服务端托管终端与安全投递：启动、附着、关闭拆开，无面板时服务端照常运行并保留终端；容量与空闲回收（等人不算空闲）；只在确认空白提示符时投递，不确定就不发回车、改为展开面板；每轮投递状态（已写入、CLI 已接收、已结束），断线结果未知不重投；用 hooks（`UserPromptSubmit`、`Stop`、`StopFailure`、`PermissionRequest`、`Elicitation`）、OSC 和原生记录导入判定轮次 | 大 |
| 3 | 桌面交付与程序入口：侧栏左上角开关、需要人决定时自动展开、接管与重连、草稿和模型等设置（TUI 下重开终端后生效）；联调定时任务与 `ccdt -p`（等人时返回 `awaiting_terminal`） | 中 |
| 4 | 网页版：放行附着和发送，保留执行通道限制 | 中 |

以下“调研”一节是 2026-12-10 基于 `main` 的 `6eb1673` 的只读调研结果（Codex 完成，关键结论已人工对照代码核对）。“已核实”指读代码确认，“推断”尚待实测。

## 调研

### 1. 内嵌终端的历史：移除是产品取舍，不是 PTY 路线失败

| 核查项 | 结论 |
|---|---|
| 何时加入 | **已核实（读代码）**：变更记录把内嵌原生终端列在 **0.1.x**。本地 Git 能追到的最早版本是 **2026-10-07、0.2.4** 的初始提交，已经有 `NativeTerminal.tsx`、`@xterm/xterm` 和 `addon-fit`；没有更早的新增提交可定位。`CHANGELOG.md:1179-1185`；`a33f9c2`。 |
| 何时移除 | **已核实（读代码）**：**2026-11-05**，`d479769` 删除内嵌组件、客户端终端收发代码、浏览器 `terminal.open` 白名单、相关 UI 测试和三个渲染依赖，由 PR **#166** 合入（`9a65b5b`）。记录先写进 0.3.10（`777b81c`），同日改列为 **0.3.11**（`3fa22cb`；`CHANGELOG.md:541-557`）。替代入口从桌面直接用当前连接在系统终端打开 `ccdt`。 |
| 为什么改用 `ccdt` | **已核实（读代码）**：明确写下的决定是**统一终端入口**。#97 要完整 Claude Code，#136 报告 SDK 五小时额度消耗更快；#139/#140 的 SSH + `docker exec` 方案需要服务器账号和 Docker 权限，也绕开现有 WSS。#9 的评估认可复用原版 CLI 与执行通道，同时指出重复做会话管理的维护成本。初版 `ccdt` 刻意不动内嵌版，等可用后再决定；旧内嵌版每次另起原生对话，`ccdt` 则接续所选会话。议题依据是仓库内引述。`docs/research/standalone-cli.md:3-16,44-55,140-144`；`docs/research/linux-client-and-tunnel.md:99-110`；`d479769`。 |
| 还剩什么 | **已核实（读代码）**：当前没有桌面 xterm renderer、Fit/WebGL 插件或旧面板；旧源码和测试可从 `d479769^` 查阅。仍在用的是**服务端** `@xterm/headless`、`@xterm/addon-serialize`、`node-pty`，以及 `ccdt` 的本地终端中继。`apps/desktop/package.json:14-55`；`apps/server/package.json:10-18`；`apps/server/src/native-terminal.ts:199-224`；`apps/cli/src/terminal.mjs:17-86`。 |

**已核实（读代码）**：仓库记录的具体问题分属不同层，不能都算作移除理由：

- **内嵌界面**：Claude Code 频繁重绘，旧实现加了 WebGL、DOM 回退和输出合帧；ACK 等实际渲染完成。旧窗口只显示一个终端、打开时锁住会话切换，焦点在终端内时跳过 GUI 快捷键。更早还发生过终端锁住整个服务的问题，已改为按会话互斥。`39a9a30`；`d479769^:apps/desktop/src/NativeTerminal.tsx:32-60,84-138`；`d479769^:apps/desktop/src/App.tsx:1170,1265-1285`；`60c4374`。
- **系统终端与键盘**：Windows 上以 Node 模式启动打包的 Electron，输出是 TTY、输入却不是，不能开 raw mode；控制台版 `node.exe` 可用。Windows ConPTY 曾抢答设备属性查询，令 CLI 不启用 OSC 7501；记录中的 Linux PTY 没有这个问题。`ccdt` 还修过读取列表后 stdin 被关闭、Windows 在按键回调里关读导致无法退出、POSIX 关窗口后写入失败，以及退出/断线后恢复光标、粘贴、鼠标、焦点和备用屏幕。`docs/research/linux-client-and-tunnel.md:110`；`docs/research/standalone-cli.md:91-104,234-240,255-261`；`apps/cli/src/terminal.mjs:1-4,109-121`。
- **连接与同步**：曾因 `leave` 提前回收设备和 PTY、GUI 停在旧记录直到重连、CLI 晚写导致末尾回答漏掉、空原生记录占住会话 ID、状态事件挤平工具耗时。它们都有独立的修复记录；移除提交没有把 raw mode、ConPTY、流控或快捷键列作下线原因。`docs/research/standalone-cli.md:224,276-278`；`CHANGELOG.md:520-527,555-568`；`d479769`。

### 2. 服务端两条运行路径

下表各项均为**已核实（读代码）**。

| 路径 | 调用链与行为 |
|---|---|
| **a. GUI → SDK** | `message.send` → `submit`：新建 `Run`、`NativeInput`，记录用户消息和状态；已有 SDK run 时可以追加。`native()` → `runClaude()` → 官方 SDK `query`，`NativeInput.stream()` 提供输入，传入 CLI 可执行文件、`resume` 或 `sessionId`、模型、effort、权限；SDK 走官方 stream-json，入口 `sdk-ts`。`ClaudeStream` 映射文本、思考、工具和结果，`emit` 发 `session.fragment` 并把完成片段记入历史。`apps/server/src/server.ts:1795-1885,928-989,805-845`；`apps/server/src/claude.ts:286-304,323-361,584-587`；`apps/server/src/claude-stream.ts:188-284`；`docs/native-runtime.md:7-9`。 |
| **a. SDK 审批 / 停止** | `canUseTool` 区分工具审批、`AskUserQuestion` 和 `ExitPlanMode`；服务器发 `approval.requested` / `awaiting_approval`，`approval.reply` 通过 pending 回调交还 SDK，先到的有效答复生效。`run.cancel` 关闭输入并 abort，拒绝未决审批，由适配器收尾；有后台任务时 SDK run 可跨轮存活。`apps/server/src/claude.ts:398-452,658-705`；`apps/server/src/server.ts:990-1048,1887-1901,1936-1955,1970-1986,881-913`。 |
| **b. `terminal.open` → PTY** | 已鉴权的非浏览器连接可请求；不是按客户端名称识别 `ccdt`。`continueSession` 现在仅为兼容而保留，**不读取**。新 PTY 用同一个 `nativeRoot`，以 `getSessionInfo` 决定 `--resume <sessionId>` 或 `--session-id <sessionId>`。`node-pty` 启动原版交互 CLI，不调用 `query()` 启动该进程，不传 `-p` 或 stream-json flags；合并环境后移除 `CLAUDE_CODE_ENTRYPOINT` 及 `CLAUDE_AGENT_SDK_*`。临时 `--settings` 合并提供方设置、状态 hooks、删除确认 hook 和 statusline；按需传设备 MCP；退出清理临时文件和空原生会话。`packages/protocol/src/index.ts:895-908`；`apps/server/src/server.ts:1228-1434`；`apps/server/src/native-terminal.ts:22-46,62-93,199-224`；`apps/server/src/terminal-transcript.ts:646-719`。 |
| **b. 重连 / 流控** | 服务端持续更新 headless 屏幕，重新附着先发整屏，再发实时输出，并恢复标题、键盘模式、光标等。输出按 UTF-8 字节 ACK：128 KiB 暂停，低于 32 KiB 恢复，积压 30 秒发 `terminal.detached(stalled)`；另一连接接手发 `taken`。断线保留 `PROXY_GRACE_SECONDS`，原生默认 300 秒；带旧 `terminalId` 重连只找原 PTY，已结束则报 `terminal_inactive`。显式关闭或所属连接发 `leave` 会结束 PTY。`apps/server/src/native-terminal.ts:264-341,391-423`；`apps/server/src/server.ts:387,1231-1235,1338-1348,1437-1486,3293-3305`；`apps/server/src/config.ts:38-40,57`。 |
| **c. 互斥** | 同一会话不能同时有 SDK run 和 PTY：开终端时查 `runs` 并预先占 `terminals`；终端占用时普通 `message.send`、`session.configure` 等被拒。订阅/历史、状态查询和终端命令走独立入口；空闲终端可分叉。不同会话可并行，共用进程数及内存门槛。`apps/server/src/server.ts:697-707,1235-1275,2271-2403`。 |
| **d. Transcript** | 开终端时用 SDK 读已有消息作去重基线；hook 给出 `transcript_path` 后，从尾部增量读 CLI JSONL。`fs.watch` 驱动，失败才轮询；`TerminalFollow` / `TerminalTranscript` 复用 `ClaudeStream` 把已写下的提示、回答、工具及压缩转换成会话事件。轮末若记录尚未齐，最多等 3 秒再结算；无 reader 或分支/回退时走 SDK 整读。`/clear`、`/resume` 换到另一个 native ID 后不把新对话混进来，并给提示。`apps/server/src/server.ts:1252-1260,1278-1288,1493-1592,1660-1672`；`apps/server/src/terminal-transcript.ts:56-151,249-373,414-461`。 |
| **e. 活动状态** | hooks 将提交/工具完成映射为 `working`、审批/部分通知映射为 `waiting`、`Stop` 等映射为 `idle`。服务端代答 OSC 7501：只采主对话，`blocked` 仅 `permission`/`question` 进入 `waiting`，不覆盖所有菜单。无 hook 时用 OSC 报告；工作中收到单独 Esc/Ctrl+C 且 2 秒内无新 hook，有空闲兜底。`run.status` 仍为 `running`、`surface:'terminal'`，活动写进 `activeRun.activity`，不是 SDK 的 `awaiting_approval`。`apps/server/src/native-terminal.ts:109-139,244-262`；`apps/server/src/terminal-transcript.ts:755-801`；`apps/server/src/server.ts:1493-1532,1648-1658`；`apps/server/src/store.ts:779-791`。 |
| **f. GUI 输入 → PTY** | 有终端时 `App.send()` 发 `terminal.send`，否则发 `message.send`。服务端校验终端 ID、拒绝 `waiting` 或屏幕不是空提示框；单行写入，多行、Tab 或超过 200 字符用括号粘贴，过滤控制字符，150 ms 后回车；行首 `!` 按普通文本处理。空闲终端的压缩按钮也走这条路径。`apps/desktop/src/App.tsx:1432-1463`；`apps/server/src/server.ts:1213-1226`；`apps/server/src/native-terminal.ts:346-381`。 |
| **g. 订阅额度** | statusline 把 CLI 提供的 JSON 写到终端状态文件，也继续执行用户自己的 statusline。解析 `rate_limits.five_hour` / `seven_day` 的百分比及重置时间，经 `Quotas.observeTerminal` 合并并向所有连接广播 `quota`；这条被动链路不查询额度接口。账号页主动刷新另走 `session.status`；终端占用时状态读取不 resume 该会话。`apps/server/src/terminal-transcript.ts:690-699`；`apps/server/src/native-controls.ts:83-102,257-275`；`apps/server/src/server.ts:343-348,1160-1198,1621-1646`。 |

### 3. GUI 能否直接做附着客户端？

**已核实（读代码）**：协议的附着单位是**连接**，执行通道的归属单位是**会话所在设备**。`terminal.open` 带 `requestId`、`sessionId`、`cols`（20–400）、`rows`（5–160），可带 `terminalId`；没有单独的 `terminal.attach` 消息。先注册 `terminal.opened/data/detached/closed` 接收，再请求 open；同一连接以 `sessionId + terminalId` 发无逐键响应的 `terminal.input/resize/ack`。原始控制只认当前 owner；`terminal.send/close` 则不要求是 owner。`packages/protocol/src/index.ts:895-922,1006-1034,1282-1306`；`apps/server/src/server.ts:1204-1226,1437-1474,3170-3192`；`apps/cli/src/terminal.mjs:24-77`。

| 场景 | 今天能做什么 |
|---|---|
| **桌面** | **已核实（读代码）**：通用 `ProxyClient.request` 和 Electron 桥可以传 `terminal.open`；桥也能转回终端帧。但 GUI 没有终端帧分发、ACK、键盘中继或渲染面板，菜单只是拉起系统终端的 `ccdt`。当前完整附着实现只有 `apps/cli`。`apps/desktop/src/client.ts:469-482,747-765,1140-1180`；`apps/desktop/electron/proxy-bridge.mjs:375-413,564-567`；`apps/desktop/src/App.tsx:1159-1170,1589-1601`；`apps/cli/src/terminal.mjs:17-87`。 |
| **浏览器** | **已核实（读代码）**：和桌面共享 `App` / `ProxyClient`，使用无设备身份的 Web 登录；服务端允许 `terminal.send/close`，但 `terminal.open` 返回 `web_forbidden`。原始控制解析已有 owner 校验，放行 open 才能让浏览器成为 owner。当前 `docs/server-web.md:20` 的“打开终端”与第 13 行及代码冲突，以代码和测试为准。`apps/desktop/src/App.tsx:171-182`；`apps/desktop/src/client.ts:350-371`；`apps/server/src/web-commands.ts:3-29`；`apps/server/src/server.ts:3507-3511,3537-3549`；`apps/server/test/web-server.test.ts:496-512`。 |
| **没有 `ccdt`** | **已核实（读代码）**：新开 PTY 时，设备会话要求其设备的 `door/ssh` 就绪；不要求承载执行的连接就是渲染 owner。桌面可以自己提供通道，远程设备也可以由别的在线连接承载；服务端普通会话不需要客户端 SSH。附着已有 PTY 先于 `target()` 检查，不会迁移执行设备。设备离线后即使仍能显示画面，也不会由浏览器顶替执行通道；席位回收会结束该设备的 PTY。`apps/server/src/server.ts:599-628,1228-1244,3259-3285,3306-3330`；`docs/cli.md:127-133`。 |

**推断**：桌面只要补 renderer 和生命周期，就能独立完成操作，无须 `ccdt` 进程。浏览器放行后也能独立操作**服务端**会话；设备项目仍需在线的执行通道。若今天只补一个 `terminal.open` 按钮，前端不会 ACK 或回应 TUI，输出积压后会 detach，等待人工的 CLI 依然无人操作。`apps/desktop/src/client.ts:747-765`；`apps/server/src/native-terminal.ts:276-309`；`apps/server/src/server.ts:1235-1244,1476-1486`。

### 4. 会话模型：持久化“首选运行方式”，与当前占用分开

- **已核实（读代码）**：`Session` 已有 `nativeRoot`、`permissionMode`、`model`、`effort` 和临时的 `activeRun`，没有持久 runtime。`SessionStore` 把元数据存为 `sessions.metadata` JSON；创建默认 `auto / null / null`，分叉复制源元数据但清空 `activeRun`。桌面本机普通会话先建工作目录，本机/远端项目用 `session.create`，浏览器普通会话用 `server.session.create`。`packages/protocol/src/index.ts:549-605,674-696`；`apps/server/src/store.ts:93-106,538-598,623-650`；`apps/desktop/src/App.tsx:1208-1279`。
- **推断**：新增持久的 `sdk | tui` 字段到 `sessionSchema` 和两个创建命令，旧记录及不传字段的调用默认 `sdk`；显式规定分叉继承。JSON 元数据无需新增 SQL 列，但创建请求的去重比较要包含 mode。不能用 `activeRun.surface` 替代：一个默认 SDK 的历史会话依然可以临时在 `ccdt` 打开。`packages/protocol/src/index.ts:549-605,674-696`；`apps/server/src/store.ts:547-578,623-650`；`apps/server/src/server.ts:1228-1239,1406-1418`。
- **已核实（读代码）**：图形端权限菜单、模型菜单和 effort 控件发 `session.configure`；模型及支持的 effort 来自 CLI 报告的能力，切模型会清掉旧 effort；运行中配置被锁。SDK 使用会话值，模型回退到服务端 `CLAUDE_MODEL`。TUI **已实现** `--model`、`--effort`、`--permission-mode`，其中协议 `default` 映为 CLI `manual`；它读取的是启动时的会话值。终端里切换设置不能沿用 SDK 的 `native.mode → adoptMode` 回写路径。`apps/desktop/src/Composer.tsx:467-489`；`apps/desktop/src/ComposerControls.tsx:76-88,275-299`；`apps/server/src/store.ts:814-837`；`apps/server/src/config.ts:62`；`apps/server/src/claude.ts:330-352`；`apps/server/src/native-terminal.ts:79-93`；`apps/server/src/server.ts:812-845,1586-1592`。
- **已核实（读代码）**：**可以交替续聊，不能让两个进程同时写同一会话。** 仓库记有真实 CLI 对本地模拟 API 进行 `--session-id` → `--resume` → SDK `query({resume})` → `--resume` 的记录，四轮写入同一 JSONL；另有 Windows 部署下终端 → GUI → `ccdt -r` 的上下文验证。今天“接着聊”只是关闭 PTY，下次 GUI 发送自然走 SDK，并没有保存切换选择。`docs/research/standalone-cli.md:191-205,265-270`；`apps/desktop/src/App.tsx:1040-1047,1432-1441`。**推断**：首版在新建时选模式即可；以后若加切换，只在 SDK run 结束或 PTY 关闭并完成导入后改 mode，保持同一个 `sessionId/nativeRoot`。`apps/server/src/server.ts:1204-1211,1360-1404`。

### 5. GUI 已有的能力，以及真正缺的部分

- **已核实（读代码）**：侧栏和对话底部已有终端状态及持有端名称；等待时禁用 Composer，其他状态尝试向 PTY 发送；隐藏 SDK 停止按钮。“接着聊”确认后关闭别处 PTY，忙时提示可能打断。完成和待确认已有通知；服务端也用终端焦点报告判断是否已经有人在看。**`awaiting_terminal` 是 `ccdt -p` / `wait` 的结果状态，不是 GUI 或 `RunStatus` 枚举**；GUI 读的是 `activity:'waiting'`。`apps/desktop/src/Sidebar.tsx:28-35`；`apps/desktop/src/App.tsx:634-653,1040-1047`；`apps/desktop/src/Composer.tsx:384-396,492-503`；`apps/desktop/src/Conversation.tsx:1560-1582,1629-1638`；`apps/desktop/src/notifications.ts:261-279`；`apps/server/src/server.ts:372-383,3171-3185`；`apps/cli/src/agent.mjs:233-281`。
- **推断**：恢复按需加载的嵌入面板，共用桌面/Web renderer，保留一个可随时点开的 **“打开终端”**。首次打开就显示实际屏幕；本会话进入 `waiting` 时自动展开，非当前会话只提醒、不抢焦点。目录信任、登录、`/model` 等菜单不都发 `waiting`，所以不能只在该状态挂载面板。终端按键（方向键、Enter、Esc、Ctrl+C、粘贴等）走 `terminal.input`，由人操作；不转换成 `approval.reply`，也不代按。`docs/native-runtime.md:19-21`；`apps/server/src/native-terminal.ts:115-139,355-381`；`apps/server/src/server.ts:1889-1899,3170-3188`；`d479769^:apps/desktop/src/NativeTerminal.tsx:84-139`。
- **已核实（读代码）**：结构化 transcript 已经能边写边显示，无需等 PTY 退出，也不是“每轮重读整份”。前端消费 `session.event`，以 `idle`/结束折叠轮次。它能显示 CLI 持久化的内容，不能还原尚未写盘的逐 token 输出、审批对话框或完整 TUI 表格。`apps/server/src/server.ts:1544-1592`；`apps/server/src/terminal-transcript.ts:56-59,107-128`；`apps/desktop/src/client.ts:747-758`；`apps/desktop/src/transcript.ts:312-345,407-414`。**推断**：首版保留这套 transcript，以真实面板承接即时画面；不要解析 ANSI 来补聊天，重点验收末尾回答先于或伴随轮次收尾可见。`apps/server/src/server.ts:1506-1529,1565-1582`。

### 6. 有序改动、风险与先验实验

以下为**推断**；S＝局部改动，M＝跨边界联动，L＝需要跨平台及生命周期验收。

| 顺序 / 规模 | 改动及验收门槛 |
|---|---|
| **0 · M：先验证一条真链路** | 用当前固定 CLI 与同一 `terminal.open` 在 Linux 服务端打开 PTY，验证 Electron、Chromium 能显示并**手动**完成首次信任、权限批准/拒绝、提问和菜单。验证最终 CLI argv/环境及模拟请求身份仍是交互 `cli`，不改写 SDK 入口；实测会话交替续写和晚到的 JSONL。Windows 验证 Electron 的焦点、IME、粘贴、Esc/Ctrl+C，以及 Windows 设备的 SSH 执行；历史 ConPTY 问题属于系统终端/测试路径，不能用它代替嵌入面板验收。`docs/native-runtime.md:7-9,17-21`；`docs/research/standalone-cli.md:104,191-205,265-270`；`apps/server/src/native-terminal.ts:22-46,79-93`。 |
| **1 · M：协议、存储和路由** | `packages/protocol/src/index.ts`、`apps/server/src/store.ts`、`server.ts`：持久化 runtime，保留旧会话/旧 `ccdt` 用法。TUI 模式无 PTY 时，GUI 可显式打开；其他发送入口要么复用就绪 PTY，要么明确提示先打开，**不能悄悄走 SDK**。把 `message.send`/`run.continue`、空闲压缩和定时任务都纳入对照；尤其 `compactIdle()` 现在能绕开客户端直接调用 `submit()`。`apps/server/src/server.ts:760-803,1792-1809,2356-2403`；`apps/desktop/src/App.tsx:1341-1386`。 |
| **2 · L：GUI 终端传输与所有权** | `apps/desktop/src/client.ts` + 新面板、`apps/desktop/package.json`：复用协议，按渲染完成 ACK，保留 UTF-8/尺寸边界、重连快照、键盘与焦点模式；旧组件可参考，不恢复“卸载组件就关 PTY”。明确区分收起面板、断线、显式关闭、接管；重连不能自动抢回别人已接手的 PTY，现有 `terminalId` 只校验实例。验证两个窗口和 GUI/`ccdt` 同时附着、掉线回连、停 ACK、窗口关闭/桌面 `leave`，以及接管过程中旧帧不会进新面板。对 `terminal.send`、定时压缩和人手按键验证空提示框检查后到回车之间不串输入。`apps/server/src/server.ts:1217-1226,1231-1235,1437-1486,3170-3192,3293-3330`；`apps/server/src/native-terminal.ts:312-353`；`d479769^:apps/desktop/src/NativeTerminal.tsx:141-169`。 |
| **3 · M：创建选择和操作界面** | `App.tsx`、`Conversation.tsx`、`Composer.tsx`、样式与 i18n：普通/项目/远端新建都提供 **Claude SDK / Claude Code TUI**；TUI 启动前复用现有模型、effort、权限控件，启动后设置由真实 TUI 操作，GUI 区分“下次启动偏好”和当前值。覆盖等待时展开、手动打开未被识别的菜单、切回聊天时不丢草稿，以及 Esc/Ctrl+C 不触发 GUI 动作。用当前 CLI 验证 `manual`/`plan`/`auto` 等行为；`bypassPermissions` 不假定与 SDK 等效。`apps/desktop/src/App.tsx:1208-1279,1432-1478,2054-2086`；`apps/server/src/native-terminal.ts:79-93,355-381`；`docs/roadmap.md:51`。 |
| **4 · M：Web 与程序调用联调** | `apps/server/src/web-commands.ts`、`server.ts`：显式允许已登录 Web 打开/附着，并把打开计入用户活动；继续禁止浏览器注册执行通道。先验证服务端普通会话、再验证已有在线设备项目；覆盖浏览器撤销、移动端焦点及重连，不把原始画面写进聊天历史。`apps/cli/src/tasks.mjs`、`agent.mjs`、`acp.mjs`：明确“需在终端处理”及取消语义，避免把编辑器里的操作误当成 PTY 审批。`apps/server/src/web-commands.ts:3-29,50-67`；`apps/server/src/server.ts:3421-3444,3507-3511,3537-3549`；`docs/native-runtime.md:17`。 |

**已核实（读代码）**：`ccdt -p -r` 和 `tell` 在已有 PTY 时走 `terminal.send`，不是启动 `claude -p`；空闲时会等 CLI 开始处理，`-p`/`wait` 遇等待返回 `awaiting_terminal`。`-p` 的模型/effort/权限覆盖却在检测终端前执行 `session.configure`，会被占用锁拒绝。ACP 也走 `terminal.send`，但把终端 idle/waiting 都归为 `end_turn`；`session/cancel` 发 `run.cancel`，而它只查 SDK 的 `runs`，因此不会中断 PTY。`apps/cli/src/tasks.mjs:173-250,351-392`；`apps/cli/src/agent.mjs:128-144,233-281`；`apps/cli/src/acp.mjs:645-655,748-838,875-882`；`apps/server/src/server.ts:1889-1899,2356-2378`。**推断**：在接 GUI 前用现有 `ccdt` 做基线，实测空闲、工作中、菜单中、等确认四态，特别检查 ACP 是否把“等人”当“完成”、配置覆盖失败时有没有写入、取消后是否仍在运行；GUI 附着后重复这组场景。`apps/server/src/server.ts:1217-1226`；`apps/cli/src/acp.mjs:798-838,875-882`。

### 7. 测试入口与 Linux 可运行性

| 范围 | 已有入口与覆盖 |
|---|---|
| **脚本** | **已核实（读代码）**：根 `npm test` 用 Node 24 的 `node --test --test-timeout=60000` 跑 server、protocol、i18n、desktop main、CLI。`npm run test:ui` 先 build，再用 Playwright Chromium 和 `scripts/dev.mjs --fresh`；开发文档列出 Electron 与浏览器准备步骤。`package.json:8-26`；`playwright.config.ts:4-29`；`docs/development.md:64-70`。 |
| **服务端 / 协议** | **已核实（读代码）**：`native-terminal` 覆盖 UTF-8/ACK 背压、OSC、整屏重连、argv/env、粘贴和空提示框；`terminal-transcript` 覆盖逐段导入、时间、hooks/statusline、回退和文件监听；协议测帧形状/边界，Web 测试锁定当前“不许 open”，server 测模拟模式拒绝终端。`apps/server/test/native-terminal.test.ts:76-164,226-257,481-499`；`apps/server/test/terminal-transcript.test.ts:67-132,209,551-623,789,970`；`packages/protocol/test/protocol.test.ts:129-165`；`apps/server/test/web-server.test.ts:496-512`；`apps/server/test/server.test.ts:1253-1261`。 |
| **CLI / GUI** | **已核实（读代码）**：CLI 测 relay、ACK、按键、resize、断线/接管和 `awaiting_terminal`；还有真实 PTY 驱动模拟服务的 raw 键盘测试。GUI 的 `terminal-held` / `terminal-turns` 用模拟 WebSocket 验证占用、接续及逐轮折叠；`ccdt-open` 验证外部终端入口，不是嵌入渲染。旧 WebGL/按键/ACK 用例可从删除提交的父版本恢复改写。`apps/cli/test/cli.test.mjs:130-235`；`apps/cli/test/tty.test.mjs:14-31,95-104`；`apps/cli/test/agent.test.mjs:1070-1137`；`apps/desktop/test/terminal-held.spec.ts:15,75`；`apps/desktop/test/terminal-turns.spec.ts:106-116`；`apps/desktop/test/ccdt-open.spec.ts:25-26`；`d479769^:apps/desktop/test/native-terminal.spec.ts:86-104`。 |
| **Linux** | **已核实（读代码）**：Ubuntu 24.04 CI 用 Node 24、`zsh`、系统 `xterm`、`xvfb` 执行 `xvfb-run -a npm test`，还有 Linux arm64 测试入口。真实 PTY 的键盘用例只跳过 Windows；`ccdt-open.spec.ts` 明确只跑 Windows，不能用 Linux 的通过替代 Windows 真机验收。`.github/workflows/check.yml:14-53,65-80`；`apps/cli/test/tty.test.mjs:14-21`；`apps/desktop/test/ccdt-open.spec.ts:25-26`。 |

核查基线为 `main` 的 `6eb1673`。本次仅作本地只读调查；未运行测试、构建或安装，未联网，也未打开凭据数据或 `deploy/` 下的文件。

### 结论与建议

**推断**：**复用现有的交互 PTY，把 GUI 做成它的附着客户端；不要另建运行器，也不要原样复活旧终端抽屉。** 首版把运行方式存到会话，SDK 保持默认；TUI 明确保持原版 CLI、单一操作者，以及随时可展开的真实画面。最高价值的先验验证是：**不启动 `ccdt`，从 GUI 在同一个 PTY 里手动处理信任、审批和提问，随后在同一会话看到完整的一轮记录；再用浏览器复验。** 这条链路走通，剩余工作主要是所有权、断线恢复和入口一致性。额度节省不作验收承诺：仓库记录了社区报告和入口身份实测，没有证实 **1.5–3 倍**的消耗差。`apps/server/src/server.ts:1228-1244,1437-1486,1493-1582`；`docs/research/standalone-cli.md:124-134,191-205`。
## 进度与交接（2026-12-10）

### 方向调整（2026-12-10）
- 用户决定：运行方式改为侧边栏左上角的全局切换，已有会话也跟着切；TUI 下照旧显示对话，需要时弹终端。“阶段”表 1–4 行已按 Codex 的设计重写（报告 `~/codex-briefs/ccdt-tui-mode/global-design-report.md`，关键代码引用已人工核对）。最大的风险：输入框的回车落进 CLI 的确认框造成误确认；切换后旧进程抢跑下一轮。阶段 2 动工前，先用回显程序和隔离配置下的两版 CLI（2.1.321、2.1.341）验证这两点，不登录真实账号。
- 实测不得再登录 Claude（用户要求，防止账号出问题）。阶段 0 的终端链路先用回显程序代替 CLI 测：`CLAUDE_PATH=$HOME/.cache/ccdt-tui-test/echo-cli`（仓库外的测试脚本，不涉及账号）；需要账号的验收另定方案。

### 环境
- 工作区 `~/Code/cc-desk-tunnel-tui`，分支 `dev/gui-tui-runtime`，基于 `main` 的 `6eb1673`。**尚未提交**，提交或推送前先问用户。另一个工作区 `~/Code/cc-desk-tunnel-ui`（`feat/ui-redesign`）与本功能无关，不要动。
- 项目要求 Node 24：装在 `~/.local/opt/node24`（v24.24.0），每条 npm/node 命令前先 `export PATH=$HOME/.local/opt/node24/bin:$PATH`。系统自带的 Node 22 没动。依赖已装（`npm ci`），Electron 已装（`npm run setup:desktop`）。
- 给 Codex 的任务说明和报告在 `~/codex-briefs/ccdt-tui-mode/`：`brief.md`/`report.md` 是调研，`phase0-brief.md`/`phase0-report.md` 是阶段 0 实现。Codex 在笔记本上用 `codex exec -C <工作区> --sandbox workspace-write` 运行（通过 `services run`）；沙箱里不能监听端口、不能启动 Chromium，所以完整测试要在沙箱外跑。

### 阶段 0：代码已完成，待真人实测
- 改动（Codex 实现，已人工看过）：
  - 新增 `apps/desktop/src/NativeTerminal.tsx`（xterm 面板）、`apps/desktop/src/terminalRelay.ts`（附着、ACK、重连、输入、尺寸、关闭）。
  - `App.tsx`：会话菜单新增“在此窗口打开终端”（仅 Electron），与“用 ccdt 打开”并列；等你确认时自动展开；面板收起或切会话不关终端，只有面板里的“关闭终端”才发 `terminal.close`；焦点在终端时按键不触发客户端快捷键。
  - `client.ts`：终端帧分发和控制帧发送。
  - 协议：`terminal.open` 新增可选 `takeover`。服务端：`takeover: false` 且终端由别的连接持有时报 `terminal_held`（重连不自动抢，点“接管终端”才接过来）；省略时保持 ccdt 的原行为。
  - `native-terminal.ts`：所有权变更或断线后作废旧快照，避免旧画面发给新持有者。没有改动 CLI 的启动方式、环境变量和会话记录导入。
  - 中英文文案、`apps/desktop/README.md`，以及客户端、协议和 native-terminal 的测试。
  - `apps/desktop/package.json` 加回 `@xterm/xterm` 6.0.0、`@xterm/addon-fit` 0.11.0、`@xterm/addon-webgl` 0.19.0。
- 自测（沙箱外，Node 24）：`typecheck`、`format:check`、`build`、`git diff --check` 都通过。`npm test` 共 1225 项：1166 通过，58 跳过，1 失败。失败的是 `apps/cli/test/cli.test.mjs` 的 “ccdt bin follows CC_DESK_TUNNEL_SERVICE…”：连本机模拟服务端时连接被中断，单独重跑 3 次都通过，属于偶发，和本改动无关。`npm run check` 只检查 Git 索引，新文件要先暂存，提交前再跑一次。
- 已知的小问题，留到阶段 1–2：`terminalPanels` 里的条目从不移除；面板卸载时不向服务端 detach，靠停止 ACK 后服务端判定 stalled；跨平台焦点和 IME、多窗口还没验证。

### 再次调整（2026-12-10 晚）
- 用户决定：客户端**默认用 TUI**（取代原先“默认 SDK”）；SDK 仍可在左上角切换。服务端没有原生 Claude 适配器（离线模拟）时只能是 SDK。阶段 3 落实默认值。
- 用户日常改用终端 `ccdt`，另起分支 `dev/ccdt-local-input`（工作区 `~/Code/cc-desk-tunnel-input`）做 ccdt 默认本地打字，与本功能并行。
- 连接服务端往返约 215 ms（笔记本经 Mihomo 代理到 us-east-2），逐键回显的交互都会明显卡；TUI 模式下在客户端输入框打字可避开。

### 阶段 1：代码已完成（2026-12-10），未提交
- Codex 按 `~/codex-briefs/ccdt-tui-mode/phase1-brief.md` 实现，中途因 Codex 额度用完停止，没有写出报告；之后由 Claude 审查和收尾。阶段 0 改动的快照在 `~/codex-briefs/ccdt-tui-mode/phase0-snapshot/`，可用来单独比对阶段 1。
- 内容：服务端 `apps/server/src/runtime.ts` 保存 `runtime.json`（`sdk | tui`，默认 `sdk`，读坏了报错而不是悄悄回到 SDK）；协议升到 35（`runtime.set`、`runtime.state`、`ready.runtime`，`device.desktop`，`message.send.source`，`response.terminal`），桌面版本号 0.3.29，CHANGELOG 已写；`server.ts` 的 `routeTurn` 统一分流 `message.send`、`run.continue`、`session.compact`、`terminal.send` 和空闲压缩；切到 TUI 时 SDK 进程退役（`native-input.ts` 的 `retire`，`claude.ts` 的 `UserPromptSubmit` 钩子挡住旧进程自己排队的下一轮，只等后台任务的进程直接收尾）；桌面端发消息、压缩、定时任务都改为发 `message.send`，由服务端决定去向；ACP、`ccdt -p`/`tell`、网页版按设计拒绝或显示服务端的错误。
- Claude 收尾时改了两处：①测试 “runtime is desktop-set…” 一直失败，原因是测试里伪造的历史缺 `native.session` 事件，空闲压缩被 `submit` 以“没有原生会话”拒绝，生产代码无误，已补上事件；②定时任务在 TUI 下遇到终端忙或 SDK 一轮仍在收尾时原本直接报失败，改为两种模式都下一轮重试（`schedule_deferred`），只有没有终端这类无法投递的情况才报失败，并补了测试。
- 自测（沙箱外，Node 24）：`typecheck`、`format:check`、`build`、`git diff --check` 通过；`npm test` 1237 项：1179 通过，58 跳过，0 失败。`npm run check` 只检查暂存区，提交前暂存后再跑。
- 尚无切换界面：阶段 3 在侧栏左上角做开关，客户端状态里已有 `runtime`。TUI 下没有终端时目前只提示先打开终端，阶段 2 改为服务端自动启动。

### 阶段 2：已完成并验证（2026-12-10），未提交
- Codex 实现（`~/codex-briefs/ccdt-tui-mode/phase2-brief.md`、`phase2-fix1-brief.md` 及对应报告）。Claude 用真实 CLI 跑实验时发现两处问题，交回修正：①全新配置的 2.1.341 默认全屏渲染（备用缓冲区），服务端永远判为未就绪；现在服务端按需启动的终端在自己的 `--settings` 里写 `"tui": "default"`（经典渲染），手动打开的终端沿用用户设置，备用缓冲区一律交给真人；②经典渲染下，输入框有字后状态行的提示会变，原先要求粘贴前后状态行完全相同，所以从不按回车；现在只允许同一位置、同一权限模式的单行状态栏里提示文字变化，多出的行、菜单选项或认不出的内容仍拦住回车。
- Claude 沙箱外验证：`typecheck`、`format:check`、`git diff --check` 通过；`npm test` 1254 项：1196 通过，58 跳过，0 失败。实验脚本 `scripts/experiments/tui-delivery.mjs`（临时 HOME 与配置目录、假 API key、本地模拟接口，不碰账号）在 CLI 2.1.341 和仓库锁定的 2.1.321 上全部通过：全屏拒投、经典就绪与投递（含中文多行）、目录信任与审批画面不按键、提问、`/model` 菜单、Esc 中断、401 触发 `StopFailure`、后台任务完成自行唤起新一轮。报告在 `.local/tui-2.1.341-both.json`、`.local/tui-2.1.321-both.json`。
- 服务端实际是 2.1.340，未单独跑实验；部署前应在服务端用同一脚本对它跑一次。
- 原仓库 `main`（e6ce2bc）已加入持久排队（协议 35）和自定义 Claude Code 版本。分析见 `~/codex-briefs/upstream-review/report.md`：建议先给本分支提交检查点，再移到新 `main` 上，协议改用 36；排队出队要接进 `routeTurn`，否则 TUI 下排队消息会走 SDK；托管终端可固定到已验证的 CLI 版本。

### 移到上游 main（2026-12-10）

- 基于 `e6ce2bc`，保留上游队列的 `0.3.29 → 35`；TUI 端、服务端与 `ccdt` 一起升到 `0.3.30 / 36`。队列通过 `routeTurn` 按全局设定分流；托管 PTY 的队列按轮推进，不等进程退出。停止、失败或结果未知时暂停，已写出不重放；`ccdt -p --queue` 用条目 ID 查终端回执。
- 托管终端沿用上游 Claude Code 的 `terminal` 槽位并请求经典渲染器。自动投递只在 2.1.321 / 2.1.341 的阶段 2 隔离实验中验证过；2.1.340 和其他版本应单独验证，锁定已验证版本留待后续。移植后在允许环回且禁止外网的环境复跑 `npm test` 与下文两条 CLI 实验。

- 已提交 `9f4a317`（分支 `dev/gui-tui-runtime-v2`，推到用户自己的仓库，不向上游提）。Claude 沙箱外复验：`npm test` 1284 项 0 失败；两版 CLI 实验全部通过。

### 阶段 3：进行中（2026-12-10，Claude 自己做，Codex 额度用完）

- 已完成：侧栏左上角的 CC Desk Tunnel 变成运行方式开关（`apps/desktop/src/Sidebar.tsx`），下面一行写当前去向，点开菜单选“Claude Code 终端”或“Agent SDK”；离线模拟里 TUI 一项禁用并说明原因；浏览器里的服务端页面只显示不切换。服务端带 Claude Code 时默认 TUI（`main.ts` 设 `defaultRuntime`，`readRuntime` 用它作缺省；保存过的选择优先），没有原生适配器时一律 SDK。测试：`runtime.test.ts`、`server.test.ts` 新增默认值用例，`apps/desktop/test/runtime-switch.spec.ts` 用模拟服务验证开关和截图（`.local/screenshots/运行方式/`）。
- 2.1.340（服务端实际用的版本，从服务端复制二进制到笔记本）用同一实验全部通过；报告 `.local/tui-2.1.340-both.json`。
- 设置生效：托管终端空闲且没有待发消息时，`session.configure` 放行（`store.configure` 的 `restartable`，`server.ts` 命令入口不再按“开在 ccdt 终端”拒绝），终端标 `restarting`，空闲即关闭（不等查看者），队列不往它派发；之后的新一轮在它关闭后用新设置 `--resume` 开新终端。终端在工作或有待发消息时仍返回 `run_active`。桌面端在这种状态下不再禁用权限、模型、effort 控件。测试 `a settings change restarts the idle managed terminal…`。
- 通知：终端等待时按 `terminalWait` 区分标题（审批、提问、消息还没发进终端），正文带原因。待发消息框加了样式（`.terminal-draft`）。
- 多窗口与输入法已按代码核对：运行方式切换广播到所有窗口；TUI 下输入框的内容整条以括号粘贴送进终端，中文输入法不受影响；终端面板里直接打字走 xterm 的输入法组合。
- `ccdt` 本地打字已合进本分支（`4d4171d`），并适配投递回执（`ffe7a70`）：服务端回 `pending`（暂存）或 `unknown`（可能已写入）时，本机清掉草稿、不重发，在输入框下说明。

### 部署与实测（2026-12-10 晚）

- 服务端：Claude 在服务里受 Landlock 限制，写不了 `/data/program`，笔记本也没有到 AWS 主机的 SSH，所以只能由用户在主机上升级。做法：笔记本上 `node scripts/package-server.mjs .local/release/cc-desk-tunnel-server-0.3.30.tar.gz` 打包，复制到服务端数据目录的 `home/` 下，用户在主机上运行 `sudo cc-desk-tunnel backup`，再运行 `sudo cc-desk-tunnel upgrade --from <数据目录>/home/cc-desk-tunnel-server-0.3.30.tar.gz`。已完成：健康检查报 0.3.30、协议 36、`claude-code`；`service.env` 里的 `CLAUDE_PATH`（2.1.340）照常生效；没有 `runtime.json`，所以默认 TUI。
- 笔记本：`.deb` 用 `npm run package:linux` 构建。本地构建缺项目主页，需临时在配置里加 `extraMetadata.homepage`，这一改动没有提交。产物在 `artifacts/linux/CC-Desk-Tunnel-0.3.30-linux-amd64.deb`，用户已安装。`~/.bashrc` 的 `ccdt` 别名指向本工作区；`ccdt-old` 是 0.3.28 版（`~/Code/cc-desk-tunnel-input`）。
- 实测：用户在桌面客户端发消息，确认处理它的是服务端 PTY 里的交互式 CLI：入口为 `cli`，运行在 `pts/0`，启动命令是 `claude --resume <id> --permission-mode auto`。
- 注意：服务端仍跟踪上游发布（`PROXY_RELEASE_REPO` 默认值）。上游以后出 0.3.31 等更高版本时，客户端会提示升级，点了会被原版覆盖；要先把上游合进本分支。

### 用户反馈与下一步：TUI 下在图形界面审批（未开始，等新会话讨论）

- 用户觉得图形界面里弹出终端很突兀。现在 TUI 下需要人决定的事都只画在 CLI 自己的画面里，所以客户端展开真实终端，让用户亲手操作：审批、提问、表单、目录信任、消息没送进去、认不出的画面，以及用户主动用 `/model`、`/config`、Esc 等。
- 实验（2.1.340，隔离环境；脚本是 `tui-delivery.mjs` 的临时副本，在用户的 `settings.json` 里加 `PermissionRequest` 命令钩子；钩子用 `scripts/experiments/permission-hook-decide.mjs`，参数是模式和延迟毫秒）：
  - 钩子输出 `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}`：工具直接执行，不出审批框，屏幕显示“Allowed by PermissionRequest hook”。
  - `behavior: "deny"` 加 `message`：工具被拒，Claude 收到这条理由。
  - 钩子还在等时，CLI **同时**画出自己的审批框，两者并存。
  - 审批框已显示时，钩子晚 6 秒返回 allow：框自动消失，工具执行，这一轮正常结束。
- 设计方向（用户暂不开工）：
  - 服务端给托管终端挂一个阻塞的决策钩子（超时设长），把审批转成和 SDK 一样的审批卡片；用户点了以后，服务端把决定交给钩子；终端里的审批框留作兜底，哪边先答都可以。
  - 终端那边先答掉时，撤回客户端上的卡片。需要审批时不再自动展开终端。
  - 提问（`AskUserQuestion`）、表单、目录信任仍要弹终端，另想办法。
  - **安全**：决定只能由服务端交给钩子，不能经过 CLI 和它的工具能写的文件，否则 Claude 能伪造“允许”，自己批准自己；应让钩子连服务端的本地通道等待答复。
- 用户另问 Claude Desktop 能否像 Claude Code 一样转发：Claude Desktop 是闭源图形应用，没有供外部程序启动、接管输入输出的接口，没法同样转发。接近的做法是把本服务的部分能力做成 MCP 给它用，或者编辑器走 `ccdt acp`。用户若想继续，需要先说清“转发”具体指什么。

### 下一步：真人实测（用户在笔记本前操作）
1. 启动本地真实服务端（在 CC Desk Tunnel 会话里直接运行 `services run`，不经 ssh）：
   ```
   services run tui-real-server --cwd /home/windiff/Code/cc-desk-tunnel-tui --shell bash -- bash -lc 'export PATH=$HOME/.local/opt/node24/bin:$PATH; unset CC_DESK_TUNNEL_SERVICE CC_DESK_TUNNEL_SCHEDULES CC_DESK_TUNNEL_SHELL; R=$PWD/.local/real; PROXY_ADAPTER=claude-code PROXY_HOST=127.0.0.1 PROXY_PORT=8791 PROXY_TLS_CERT=$R/tls/cert.pem PROXY_TLS_KEY=$R/tls/key.pem PROXY_TOKEN=$(cat $R/token) PROXY_DATA_DIR=$R/data PROXY_RELEASE_REPO=none CLAUDE_CONFIG_DIR=$R/claude-config exec npm run server'
   ```
   自签名证书、令牌和指纹都在 `.local/real/`（已被 git 忽略）：`tls/`、`token`、`fingerprint`。Claude 配置目录是单独的 `.local/real/claude-config`，不动 `~/.claude`，因此第一次要在客户端里登录 Claude。
2. 启动开发版客户端。**必须直接调用 Electron 并带 `--user-data-dir`**：用 `npm run desktop -- --user-data-dir=…` 时参数会被 npm 吃掉，开发版就会和正在运行的安装版（`/opt/CC Desk Tunnel`，本会话就是通过它连到笔记本的）共用 `~/.config/CC Desk Tunnel`。
   ```
   services run tui-real-desktop --cwd /home/windiff/Code/cc-desk-tunnel-tui/apps/desktop --shell bash -- bash -lc 'export PATH=$HOME/.local/opt/node24/bin:$PATH DISPLAY=:0; unset CC_DESK_TUNNEL_SERVICE CC_DESK_TUNNEL_SCHEDULES CC_DESK_TUNNEL_SHELL; exec ../../node_modules/.bin/electron . --user-data-dir=/home/windiff/Code/cc-desk-tunnel-tui/.local/real/electron'
   ```
   启动后确认 `.local/real/electron/logs/client.log` 里有 “Client … started”，且安装版的 `~/.config/CC Desk Tunnel/logs/client.log` 没有新的启动记录。开发版不会改 `~/.local/bin/ccdt`：只有打包版才链接。
3. 用户在开发版里：
   - 选“远程代理”连接：地址 `wss://127.0.0.1:8791/ws`，令牌用 `cat .local/real/token` 取，指纹用 `.local/real/fingerprint` 里的。
   - 登录 Claude，新建普通会话（不选项目）。
   - 在会话菜单里点“在此窗口打开终端”，依次验证：目录信任；工具批准和拒绝各一次（只批准读文件、`ls` 这类安全操作，本地测试没有容器隔离）；提问；`/model` 菜单和 Esc；Ctrl+C；中文输入；多行粘贴；收起再展开；输入框发消息进终端，且对话显示在客户端；“关闭终端”后 CLI 退出、对话保留。
4. 验收入口标记：在 `.local/real/claude-config/projects/**/<会话>.jsonl` 里核对，终端这几轮的 `entrypoint` 应为 `cli`，不是 `sdk-ts`（如果先用 SDK 发过一条，那一条是 `sdk-ts`）。并检查本文“阶段”表第 0 行的其余要求。
5. 结果写回本节。运行方式采用上面的全局路线，不新增会话字段；服务端分流及手动开终端的规则见[全局运行方式](../native-runtime.md#全局运行方式)。

### 阶段 2：托管终端验收

实验使用隔离 HOME、临时 CLI 配置、合成 API key 和本机模拟 Messages API。服务端部署用 2.1.340；本地已用 `--version` 核对 2.1.321 和 2.1.341。已有 2.1.341 报告显示：全屏在备用缓冲区；经典模式的输入框下方会随粘贴换提示，但模式不变。旧实验里的 `printf` 未触发权限确认；模拟 401 在采样结束时还在重试。新脚本为权限命令写明确的 `ask` 规则，禁用模拟请求重试，并重新验证这些信号。

在允许环回监听的 Linux 环境、从仓库根目录运行。需要强制断外网时，使用仅启用环回的网络命名空间；脚本本身禁用非必要流量、只绑定环回，并把子进程 HTTP 代理指向不支持外连的本地接口。

```sh
export PATH="$HOME/.local/opt/node24/bin:$PATH"
node scripts/experiments/tui-delivery.mjs --cli "$HOME/.local/bin/claude" --out .local/tui-2.1.341-both.json
node scripts/experiments/tui-delivery.mjs --cli node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude --out .local/tui-2.1.321-both.json
```

也可不传 `--out`，默认输出当前目录的 `tui-delivery-report.json`；2.1.340 在同样隔离条件下换成部署机二进制再跑一次。报告的 `timeline` 包含原始 OSC、主会话状态、PTY 写入和屏幕，`hooks` 与 `transcript` 供逐条对照：

- `fullscreen/startup` 验证备用屏幕上的空闲输入框也不写粘贴或回车；`classic/startup` 验证托管 `--settings` 覆盖实验的全屏偏好，无需查看者或 ACK 即能投递单行和中文多行，原生记录中的多行文字必须逐字相符。
- 在目录信任、工具确认、提问、`/model` 补全列表和模型选择框上均不能写入探针或 Enter。每项先确认**实际**打开了对应画面；模拟服务没有提供该工具时不算通过。
- 核对 Esc 的 working→idle、模拟 401 的失败与 `StopFailure`、`Stop` 和 JSONL 尾部的落盘先后，以及后台任务完成后无需新 Enter 就有下一轮。未出现的 hook 或缺失的结束证据不能记为成功。
- 守卫不发回车就报失败并保留证据，不用模拟手动输入掩盖投递失败。失败项附缓冲区、光标、主会话 OSC、钩子、模拟 API 和屏幕尾部。

夹具覆盖在粘贴与 Enter 之间插入对话框及查看者按键。真实 PTY 的观察结果不能替代 CLI 自身的原子提交接口：服务端只能依据已收到并解析的输出，最后一次检查到 CLI 读取回车之间仍有异步窗口。三版实测结果决定能否启用默认 TUI；阶段 3 再做开关、完整草稿与重试界面、设置生效和跨平台联调。
