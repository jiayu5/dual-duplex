# Dual-Duplex Agent

用浏览器和实时语音模型通话。助手说话时，你可以直接插话、点击「手动打断」，也可以在通话中切换模型或音色，继续使用同一条 WebRTC 连接。

项目使用 TypeScript 和 Node.js。默认启动本地模拟器，无需云端账号。想直接体验 Qwen 语音对话，请先安装依赖，再按 [Qwen 配置](#qwen) 填写凭据。

## 首次运行

准备 Node.js 22 或更高版本、npm，以及支持 WebRTC 和麦克风的浏览器。项目使用 Node.js 24 验证。

```bash
git clone https://github.com/jiayu5/dual-duplex.git
cd dual-duplex
npm ci
cp -n .env.example .env
npm run dev
```

1. 打开 [本地通话页面](http://127.0.0.1:3000)，选择「本地 Mock 全双工模拟器（免 Key）」。
2. 点击「开始全双工通话」，允许浏览器使用麦克风。说一句话后停顿，页面应显示「已检测到你的语音输入」，随后播放提示音并逐步显示模拟回复。
3. 提示音播放时再次说话，或点击「手动打断」，检查播放是否停止。也可以在通话中发送文字。

**Mock 只检测音量并播放合成提示音。** 要听到自然语音并识别实际说话内容，请配置云端模型。按 Ctrl+C 停止开发服务。

<a id="qwen"></a>
## 接入 Qwen 实时语音

编辑项目根目录的 `.env`，更新已有的同名变量。以下示例使用百炼 MaaS 工作空间，需把两个占位值换成该工作空间的实际配置。

```dotenv
DEFAULT_PROVIDER=qwen
DASHSCOPE_API_KEY=<工作空间的 API Key>
QWEN_REALTIME_URL=<工作空间 CSV 中的 apiHost>
QWEN_REALTIME_MODEL=qwen3.8-omni-flash-realtime
QWEN_REALTIME_VOICE=Tina
```

- **工作空间地址**可以填裸主机名，也可以填完整的 `wss://<apiHost>/api-ws/v1/realtime`。非本地地址需使用加密连接。当前适配器会拒绝将 Qwen 3.8 请求发到公共 DashScope 域名。
- **公共 DashScope** 用户可只填写 `DEFAULT_PROVIDER=qwen` 和 `DASHSCOPE_API_KEY`，将上述其余三项留空。项目默认选择 `qwen3-omni-flash-realtime` 和 `Cherry`。可用模型与音色取决于账号权限。
- **页面临时配置**可在「设置 / Key」中填写。若在页面指定自定义 Qwen 地址，须同时在页面提供 API Key，服务端不会向该地址转发环境变量里的密钥。

修改 `.env` 后重启服务并刷新页面。确认所选模型和音色，开始通话后说「请从一数到十」，听到前三个数字时插话「停一下，改用英文」。检查旧回复是否停止、新回复是否按指令继续。

## 其他模型与配置

将 `DEFAULT_PROVIDER` 设为下表中的 ID，按需填写对应变量。完整选项见 [.env.example](.env.example)。

| ID | 服务 | 主要配置 |
| --- | --- | --- |
| `mock` | 本地模拟器 | 无需凭据 |
| `qwen` | 百炼 Qwen-Omni | 见上方 [Qwen 配置](#qwen) |
| `openai` | OpenAI Realtime 或兼容网关 | `OPENAI_API_KEY`，兼容网关另填 `OPENAI_BASE_URL` |
| `gateway-openai` | 动态凭据网关 | `GATEWAY_AUTH_SERVER_URL`、`GATEWAY_USER_TOKEN`、`GATEWAY_CLIENT_ID` |
| `gemini` | Gemini Live | `GEMINI_API_KEY`，可调整 `GEMINI_LIVE_MODEL` |
| `doubao` | 豆包实时语音 | `DOUBAO_API_KEY`，旧版凭据选项见模板 |

OpenAI 兼容网关可用 `OPENAI_REALTIME_URL` 覆盖自动推导的 WebSocket 地址，用 `OPENAI_MODEL_DISCOVERY` 控制是否查询 `/model/info`。动态凭据网关默认通过 `POST /llm/key` 换取短期密钥，路径可用 `GATEWAY_AUTH_KEY_PATH` 修改。

## 连接与排查

浏览器通过 `POST /api/webrtc/offer` 完成协商。音频走 WebRTC Opus 音轨（48 kHz），文字、打断指令和字幕走 DataChannel。Node.js 网关负责重采样和编解码，再由适配器连接模型。切换模型会建立新的上游会话，不保证保留原模型的对话上下文。

```bash
curl http://127.0.0.1:3000/api/health
curl http://127.0.0.1:3000/api/providers
```

| 现象 | 检查方法 |
| --- | --- |
| 页面打不开 | 健康接口应返回 `{"ok":true,"transport":"webrtc"}`。若端口被占用，修改 `.env` 中的 `PORT` 并重启。 |
| 页面能打开但无法通话 | 先用 Mock 测试，检查麦克风权限、输入设备和 WebRTC 网络连接。从其他设备访问时需为浏览器提供安全上下文。 |
| 云端连接失败 | 在 `/api/providers` 核对 `defaultProvider`、模型和音色。`envConfigured` 仅反映环境变量是否填写，无法验证密钥有效性或模型权限。 |
| 改了配置仍使用旧凭据 | 检查「设置 / Key」中保存的值，清空对应字段并保存，再重启服务和刷新页面。 |

## 隐私与部署

- 默认监听 `127.0.0.1:3000`，适合本地开发。服务未提供用户登录和用量限制，请勿直接暴露到公网。
- `.env` 仅保留在本地。页面保存的凭据位于当前标签页的 `sessionStorage`，通话时会发往本地网关。请只使用可信的网关地址。
- 使用云端模型时，音频和文字会发送给所选服务商，可能产生费用。服务端会向控制台输出最终转录文本，分享日志前请移除敏感内容。

## 开发与测试

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 监听代码变化并重启服务 |
| `npm start` | 通过 tsx 启动服务，不监听文件变化 |
| `npm run build` | 运行 `tsc --noEmit` 类型检查，不生成构建产物 |
| `npm test` | 运行 Vitest 测试，包括 WebRTC、会话切换和适配器协议 |
| `npm run test:watch` | 修改代码时自动重跑相关测试 |

- [浏览器端](public/app.js) 管理麦克风、通话控制和字幕。[服务入口](src/server.ts) 提供静态页面、HTTP 信令和 `/ws` 接口。
- [WebRTC 音频桥](src/webrtc/opus-rtp.ts) 处理 Opus RTP 与 PCM 转换。[会话管理](src/session/duplex-session.ts) 负责适配器切换和事件转发。
- 新增模型时，在 [适配器目录](src/adapters/) 实现 [RealtimeModelAdapter](src/adapters/types.ts)，注册到 [registry.ts](src/adapters/registry.ts)，并更新 [配置与凭据检测](src/config.ts)、环境变量模板和 [测试](tests/)。页面根据适配器声明生成模型、音色和凭据表单。
