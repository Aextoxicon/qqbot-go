# qqbot（NapCat + TypeScript + yt-dlp）

一个最小可用的QQ机器人：NapCat负责QQ协议，Node/TypeScript负责业务，yt-dlp负责下载。

```
                      ┌─ 手动：在WorkBuddy会话说"处理QQ消息" ─┐
QQ ←→ NapCat ←反向WS→ qqbot ─写→ queue/inbox ─读→ MCP server ←┤
       ↑                  ↑读outbox              (外部AI)      │
       └──── 发回复 ──────┘    └──── 写send_reply ─────────────┘
                    yt-dlp ←exec→ qqbot ←exec→ 运维工具(沙箱)
```

AI 判断已**完全移交**给外部 WorkBuddy 会话：bot 进程只做收发、下载和文件队列，不再调用任何 AI API。外部 AI 通过 MCP server 读取 inbox、生成回复写回 outbox。

## 快速开始

```bash
# 依赖（Node 22+、ffmpeg、yt-dlp）
brew install ffmpeg && pipx install yt-dlp

# 安装并构建
npm install && npm run build

# 启动（默认监听127.0.0.1:8080）
node dist/main.js --token your-secret --cookies ./cookies.txt
```

## 功能

- **下载视频**：发 `/dl <链接或BV号>` 或直接发链接/BV号；B站小程序卡片自动提取真实地址。
  站点白名单默认bilibili.com、b23.tv、bili2233.cn、youtube.com、youtu.be、douyin.com、tiktok.com、xiaohongshu.com、weibo.com。
- **AI智能回复（默认关闭，需 `--ai` 开启）**：普通文本消息写入 `queue/inbox`，由 WorkBuddy 会话里的 AI 通过 MCP 读取并回复；`/ai <问题>` 显式提问同样入队。群聊默认1分钟、私聊10秒/会话冷却，群聊被@时忽略冷却；`--ai-judge` 开启时先启发式粗筛（纯规则）。每个会话的最近20条对话历史落盘在 `queue/history/`（`/ai summary` 查看）。群聊默认不启用，主人（`--mention-to`）发 `/enable` 启用、`/disable` 关闭；品牌争论（吊打/完爆/智商税等）不回复并清理相关上下文。
- **命令**：`/ping` → `pong`；`/sysinfo` → 系统信息。
- **@联动**：群里有人@机器人时，在本群@`--mention-to`（默认关闭，用 `QQBOT_MENTION_TO` 或 `--mention-to` 指定主人QQ）；该账号自己发起的下载不回「...」引用。
- **主人专属AI任务**：主人私聊 `/task <任务>`，任务写入 inbox 由外部 AI 处理，AI 通过 MCP 调用受限运维工具并把结果回复。仅限私聊+`--mention-to`账号；工具白名单、参数强校验、沙箱加固，见下方专章。

## 常用参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `-t, --token` | 空 | 与NapCat约定的access token |
| `--cookies` | 空 | cookies.txt（B站720P+ 必需） |
| `-p, --prefix` | `/` | 命令前缀，可多个用逗号分隔 |
| `--hosts` | 见功能 | 自动识别域名白名单；`*` 不限 |
| `--ai` | 关 | AI 功能总开关；开启后才入队、响应 /ai /task /enable |
| `--ai-key` | 空 | AI API key（留空关闭AI；也可用环境变量 `AI_API_KEY`） |
| `--ai-protocol` | `chat` | AI接口协议：`chat`（OpenAI Chat Completions）、`responses`（OpenAI Responses）、`anthropic`（Anthropic Messages） |
| `--ai-base` | `https://token.sensenova.cn/v1` | AI接口base URL，如 `https://api.openai.com/v1`、`https://api.anthropic.com/v1` |
| `--ai-model` | `sensenova-6.8-flash-lite` | AI模型ID |
| `--ai-cooldown` | `5m` | 同一会话AI回复冷却时间 |
| `--ai-judge` | 开 | 回复前内部判断；`--no-ai-judge` 关闭 |
| `--no-filesrv` | false | 关闭本地文件服务器（Linux/Docker共享文件时用） |
| `--no-tools` | 开 | 保留项：MCP运维工具总开关的配置文件仍读取（见专章） |
| `--no-tools-sandbox` | 开 | 关闭内核沙箱加固，降级为应用层白名单 |
| `--tools-profile` | 项目根目录`sandbox-profile.sb` | 沙箱策略模板路径 |
| `--tools-timeout` | `10s` | 单个工具执行超时 |
| `--tool-confirm` | `1m` | 保留项（确认码机制已随AI移交取消） |

完整参数见 `node dist/main.js --help`。

> `--ai` 是 AI 相关功能的总开关，**默认关闭**。未开启时：普通消息不入队、`/ai`、`/task`、`/enable`、`/disable` 均提示「AI 功能已关闭」。需要恢复时在启动参数里加 `--ai`。
>
> `--ai-key` / `--ai-base` / `--ai-model` / `--ai-system` / `--ai-timeout` 在 AI 移交后不再被 bot 进程使用（保留仅为兼容旧启动脚本）。AI 的判断、系统提示词、模型都由外部 WorkBuddy 会话与 MCP server 决定。

### AI 模型配置说明

AI 移交后，bot 进程本身不再调用 AI API，所以 `~/.zshrc` 与 plist 里的 `AI_API_KEY` / `API_URL` / `AI_MODEL_ID` 对 bot 不再起作用（保留仅为兼容）。实际用哪个模型由外部 WorkBuddy 会话决定。

历史上 `~/.zshrc` 曾设置：

```bash
export AI_API_KEY="sk-你的key"
export API_URL="https://api.deepseek.com"
export AI_MODEL_ID="deepseek-v4-flash"
```

旧的 `deepseek-chat` / `deepseek-reasoner` 模型名已于 2026-07-24 弃用。这些仅作为参考记录，不再影响机器人运行。

## 没有NapCat时联调

```bash
node dist/main.js -a 127.0.0.1:8099 -t t -d /tmp/qqdl &
npm run mock -- --msg "/ping" --url ws://127.0.0.1:8099/onebot/v11/ws --token t
```

## macOS沙箱（重要）

QQ官方macOS客户端把NapCat装在App Sandbox里，读沙箱外路径一律 `EPERM`（OneBot侧 `retcode=1200`）。本项目内置文件服务器解决：NapCat从 `http://<addr>/dl/<文件名>` 自己下载。Linux/Docker若与本机共享文件，用 `--filemode local --no-filesrv` 关掉。

## MCP 与 AI 移交（外部AI处理）

AI 判断已从 bot 进程移到 WorkBuddy 会话。bot 只负责把消息落盘到 `queue/inbox`，外部 AI 通过 MCP server 读写队列。

### 队列目录

```
queue/
  inbox/    待处理的QQ消息（每条一个json，含历史上下文）
  outbox/   AI写回的回复（bot每2秒轮询发送）
  history/  每个会话最近20条对答（chatKey: g群号 / pQQ号）
  done/     已处理归档（超过1天清理）
```

inbox/outbox 超过10分钟自动清理。bot 进程重启不丢上下文——全部在文件里。

### MCP server

项目自带 `dist/mcp-server.js`，用 stdio 传输，已在 `~/.workbuddy/mcp.json` 注册为 `qqbot-queue`。暴露工具：

| 工具 | 用途 |
|---|---|
| `list_inbox` | 列出待处理消息 |
| `get_inbox` | 读某条全文与历史 |
| `send_reply` | 把回复写入 outbox（可引用原消息），并归档该 inbox 项 |
| `mark_handled` | 标记不回复（NO_REPLY/闲聊） |
| `get_history` | 读某会话的落盘历史 |
| `get_status`/`get_disk`/`get_log`/`list_downloads`/`cleanup_downloads` | 受限运维工具（见下） |

### 触发方式

- **手动（即时，推荐）**：在 WorkBuddy 会话说「处理QQ消息」，AI 会用 MCP 拉 inbox 处理。手动输入 `消息内容` 会立即写入 inbox，因此这是实时的方式。
- **定时兜底**：已建 automation「QQ机器人AI消息处理」，每小时跑一次处理积压消息。注意平台限制**最小间隔1小时**，做不到分钟级；所以靠手动触发保证实时性。
- MCP 配置改动后需在连接器页面点一次「信任」才会激活。

### 修改系统提示词

系统提示词现在由外部 AI 会话决定（不再是 `src/config.ts` 的 `DEFAULT_AI_SYSTEM`）。上一版默认提示词为：简洁明了、最高信息量、不寒暄不铺垫不复述、严禁 Markdown、利用历史上下文。若要在 automation 里调整，改它 prompt 中的第5步。

## AI任务执行（主人专属，macOS）

本节说的是用 `sandbox-exec` 约束**工具子进程**，与 NapCat 的 App Sandbox 是两回事。工具由外部 AI 经 MCP 调用，不要求模型支持 Function Calling（MCP 原生就是工具调用协议）。

### 用法

主人私聊（`--mention-to` 指定的 QQ，用 `QQBOT_MENTION_TO` 或 `--mention-to` 配置）发：

```
/task 看看服务状态和磁盘空间
```

消息写入 inbox，外部 AI 读取后调用相应 MCP 工具执行，把结果整理成简洁中文回复写回 outbox。工具是只读或低风险运维，**无需二次确认码**（交互确认由 AI 会话本身承担）。仅限私聊 + 主人账号，非主人静默忽略。

### 可用工具

| 工具 | 动作 | 性质 |
|---|---|---|
| `get_status` | `launchctl list com.user.qqbot` | 只读 |
| `get_disk` | `df -h /` | 只读 |
| `get_log` | `tail -n <lines> ~/Library/Logs/qqbot.err.log`，1–200行 | 只读 |
| `list_downloads` | `ls -lt <下载目录>` | 只读 |
| `cleanup_downloads` | `find <下载目录> -mmin +5 -delete` | 有限运维 |

工具是固定argv映射，AI只能选工具名和受限参数（行数被限制在1–200），无法传任意shell字符串。非主人、非私聊一律静默忽略。

### 三层防护

1. **应用层**：工具名白名单、参数强校验、`execFile`无shell、cwd锁定项目目录、最小环境变量（不继承`AI_API_KEY`）、超时、输出截断4000字、每次执行写审计日志。
2. **内核层**：命令经`sandbox-exec -f <策略>`启动，策略默认拒绝一切，仅放行上述二进制、项目/日志/LaunchAgents只读、下载目录可写，显式拒绝`~/.ssh`和钥匙串。模板为项目根目录的`sandbox-profile.sb`，占位符运行时替换。
3. **交互层**：工具调用由外部 AI 会话发起，主人能在会话中看到执行过程；日志内容视为不可信数据，不得据此触发额外高风险操作。原确认码机制已随 AI 移交取消。

### 沙箱降级与自检

启动时自动探测`sandbox-exec`。不可用时（非macOS、系统限制、或启动它的进程自身被沙箱禁止嵌套apply）会打印警告并降级到应用层白名单，功能仍可用但少了内核隔离。WorkBuddy工具沙箱内无法嵌套调用`sandbox-exec`（`sandbox_apply: Operation not permitted`），所以bot需要从普通终端或LaunchAgent启动才能启用内核沙箱。

在普通终端自检：

```bash
printf '(version 1)\n(deny default)\n(allow process-exec (literal "/bin/echo"))\n' > /tmp/sb-probe.sb
sandbox-exec -f /tmp/sb-probe.sb /bin/echo ok
```

输出`ok`即沙箱可用。`get_status`返回非零说明`com.user.qqbot`尚未注册，是正常的诊断结果而非故障。

## 已知限制

- 只处理文本消息与卡片/转发里的链接；图片/语音段不解析。
- 不做断点续传；失败重下。
