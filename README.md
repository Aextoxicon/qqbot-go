# qqbot（NapCat + TypeScript + yt-dlp）

一个最小可用的QQ机器人：NapCat负责QQ协议，Node/TypeScript负责业务，yt-dlp负责下载。

```
QQ ←→ NapCat ←反向WS(OneBot 11)→ qqbot ←exec→ yt-dlp ←→ 各站点
                                    └── 发视频 / 传群文件
```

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
  站点白名单默认bilibili.com、b23.tv、youtube.com、youtu.be、douyin.com、tiktok.com、xiaohongshu.com、weibo.com。
- **AI智能回复**：配置 `--ai-key` 后，对普通文本消息调用AI生成回复（默认SenseNova `sensenova-6.8-flash-lite`）；`/ai <问题>` 显式提问。默认5分钟/会话冷却；`--ai-judge` 开启时先启发式粗筛再让AI判断是否值得回。
- **命令**：`/ping` → `pong`；`/sysinfo` → 系统信息。

## 常用参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `-t, --token` | 空 | 与NapCat约定的access token |
| `--cookies` | 空 | cookies.txt（B站720P+ 必需） |
| `-p, --prefix` | `/` | 命令前缀，可多个用逗号分隔 |
| `--hosts` | 见功能 | 自动识别域名白名单；`*` 不限 |
| `--ai-key` | 空 | AI API key（留空关闭AI；也可用环境变量 `AI_API_KEY`） |
| `--ai-protocol` | `chat` | AI接口协议：`chat`（OpenAI Chat Completions）、`responses`（OpenAI Responses）、`anthropic`（Anthropic Messages） |
| `--ai-base` | `https://token.sensenova.cn/v1` | AI接口base URL，如 `https://api.openai.com/v1`、`https://api.anthropic.com/v1` |
| `--ai-model` | `sensenova-6.8-flash-lite` | AI模型ID |
| `--ai-cooldown` | `5m` | 同一会话AI回复冷却时间 |
| `--ai-judge` | 开 | 回复前内部判断；`--no-ai-judge` 关闭 |
| `--no-filesrv` | false | 关闭本地文件服务器（Linux/Docker共享文件时用） |

完整参数见 `node dist/main.js --help`。

## 没有NapCat时联调

```bash
node dist/main.js -a 127.0.0.1:8099 -t t -d /tmp/qqdl &
npm run mock -- --msg "/ping" --url ws://127.0.0.1:8099/onebot/v11/ws --token t
```

## macOS沙箱（重要）

QQ官方macOS客户端把NapCat装在App Sandbox里，读沙箱外路径一律 `EPERM`（OneBot侧 `retcode=1200`）。本项目内置文件服务器解决：NapCat从 `http://<addr>/dl/<文件名>` 自己下载。Linux/Docker若与本机共享文件，用 `--filemode local --no-filesrv` 关掉。

## 已知限制

- 只处理文本消息与卡片/转发里的链接；图片/语音段不解析。
- 不做断点续传；失败重下。
