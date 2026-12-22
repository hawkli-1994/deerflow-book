# 第十八章 · Computer Use 与智能浏览器控制

> **本章目标**：
> 1. 掌握 DeerFlow 2.3 中受 HITL 门控的 Computer Use（CUA）子系统架构，理解 `remote_cua` 桌面桥接与 `local_cua_driver` 本地有界驱动的安全边界、8 个底层驱动工具、同意租约（Consent Lease）与单 Worker 亲和性前提
> 2. 深入控制权仲裁（`idle` / `agent` / `human`）、瞬态观测注入（`ComputerObservationMiddleware`）、脱敏凭证输入（`computer_type_secret`）与实时桌面流协议（`/api/threads/{thread_id}/computer/stream`）
> 3. 理解智能浏览器控制（Agentic Browser Control）的 8 个 Playwright `browser_*` 工具、无障碍树 `[ref]` 寻址机制、DNS 固定（DNS-pinned）SOCKS5 SSRF 防护代理、提示词注入标签转义以及二进制 JPEG Browser Live WebSocket 流

---

## 18.1 为什么需要“操作系统级”与“浏览器级”两套自动化？

在 DeerFlow 2.0 中，Agent 与外界网页或环境的交互主要依赖无状态的 `web_fetch` / `web_capture` 以及沙箱内的 `bash` 工具。然而在企业与个人日常任务中，大量工作流运行在**有状态的交互式界面**之上：

- **重度前端应用与多步 Web 表单**：需要维持 Cookie、登录态、SPA 动态 DOM、弹窗与重定向链路，单纯抓取 HTML 无法完成操作。
- **原生桌面应用程序**：例如财税客户端、本地设计工具、企业内部桌面系统或需要图形界面操作的浏览器实例，无法仅靠命令行或 HTTP API 驱动。

DeerFlow 2.3 将这两类场景清晰拆分为两个**可选（opt-in）、默认关闭、进程局部（process-local）**的独立子系统：

| 维度 | Computer Use（`computer_use`） | 智能浏览器控制（`group: browser`） |
|------|--------------------------------|------------------------------------|
| **目标对象** | 原生桌面应用或隔离虚拟桌面（X11/macOS/Windows） | 有状态 Chromium 网页会话（Playwright） |
| **底层实现** | `remote_cua`（桌面桥接 / `cua-spacesd`）或 `local_cua_driver` | `deerflow.community.browser_automation`（Playwright） |
| **寻址方式** | 窗口无障碍树 `[N]` 编号（`element_index`）或像素坐标 `(x, y)` | 页面无障碍树稳定 `[ref]` 编号（`SnapshotElement`） |
| **安全门控** | **强制 HITL 审批**（`hitl_approval.enabled: true` + `always_ask_tools`）+ 时间有界租约 | DNS 固定 SOCKS5 SSRF 代理（`BrowserEgressProxy`）+ 提示词注入标签转义 |
| **人工接管 / 实时流** | `/api/threads/{thread_id}/computer/stream`（原始 PNG 二进制帧）+ 控制权仲裁 | `/api/threads/{thread_id}/browser/stream`（协商二进制 JPEG 帧或兼容 JSON/base64） |
| **多 Worker 约束** | **仅限单 Worker**（`GATEWAY_WORKERS=1`，`deployment.multi_instance: false`） | **仅限单 Worker**（`GATEWAY_WORKERS=1`，`WEB_CONCURRENCY` 未设置或为 `1`） |

---

## 18.2 Computer Use（CUA）架构与启用前提

### 18.2.1 整体分层架构

Computer Use 以**按会话（per-thread）绑定的 Sidecar** 形态集成在 Lead Agent 的工具与中间件链路中，核心状态全部保存在 Gateway 进程内存中：

```
┌─────────────────────────────────────────────────────────────────────────┐
│                     Web UI (Desktop Panel / Takeover Card)              │
│   GET/DELETE /api/threads/{id}/computer/session                         │
│   WS         /api/threads/{id}/computer/stream  (Binary PNG + Control)  │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    │
┌───────────────────────────────────▼─────────────────────────────────────┐
│                      Gateway (单 Worker 进程)                            │
│  ┌──────────────────────────────────────────────────────────────────┐   │
│  │  ComputerSessionManager (deerflow/computer/session.py)           │   │
│  │  • ComputerLease (TTL 15~60min / idle_timeout_seconds)           │   │
│  │  • SessionController (idle | agent | human, monotonic epoch)     │   │
│  │  • StoredObservation (纯内存保存无障碍文本/截图，绝不入库)         │   │
│  └──────────────────┬─────────────────────────────┬─────────────────┘   │
│                     │                             │                     │
│  ┌──────────────────▼──────────────┐  ┌───────────▼─────────────────┐   │
│  │ ComputerObservationMiddleware   │  │ ComputerTakeoverMiddleware  │   │
│  │ wrap_model_call 瞬态注入隐藏消息 │  │ 拦截 computer_request_takeover│  │
│  └─────────────────────────────────┘  └─────────────────────────────┘   │
└───────────────────┬───────────────────────────────┬─────────────────────┘
                    │ remote_cua (HTTP/S + MCP)     │ local_cua_driver (进程内/子进程)
┌───────────────────▼───────────────────┐  ┌────────▼─────────────────────┐
│  Isolated Desktop Runtime             │  │  Host Bounded cua-driver     │
│  • docker/desktop-bridge (MIT)        │  │  • EmbeddedPermissionMode    │
│  • 或第三方 cua-spacesd               │  │    .BOUNDED (apps 白名单)    │
│  • 仅暴露 8 个驱动工具                 │  │  • 仅限单用户本地非生产模式   │
└───────────────────────────────────────┘  └──────────────────────────────┘
```

### 18.2.2 三个强制部署前提（Fail-Closed）

DeerFlow 在注册任何桌面操作或会话工具之前，会严格检查三项部署前提（见 `backend/packages/harness/deerflow/computer/policy.py` 与 `docs/guide/computer-use.md`）：

1. **显式开启并指定后端**：在 `config.yaml` 中设置 `computer_use.enabled: true`，并配置 `backend: remote_cua` 或 `backend: local_cua_driver`。
2. **强制 HITL 审批门控**：必须同时开启 `hitl_approval.enabled: true`，且 `hitl_approval.always_ask_tools` 必须包含 `computer_session_start`。若启用了 `computer_use.local_driver.allow_agent_install: true`，还必须包含 `computer_install`；若配置了非空的 `computer_use.secrets`，还必须包含 `computer_type_secret`。
3. **单 Gateway Worker 亲和性**：桌面会话与同意租约均为**进程局部状态**，必须满足 `GATEWAY_WORKERS=1`、`WEB_CONCURRENCY` 未设置或为 `1`，以及 `deployment.multi_instance: false`。

> **Fail-Closed 降级行为**：当 `computer_use.enabled: true` 但缺少任意一项前提时，DeerFlow **不会注册任何桌面操作工具**，仅注册只读的 `computer_setup_status` 工具，以便 Agent 能够向操作者准确报告阻塞项。此外，同一个工具名绝不能同时出现在 `hitl_approval.allow_tools` 与 `hitl_approval.always_ask_tools` 中。

以下是推荐的生产/评估配置模式——用 `always_ask_tools` 守住会话启动与凭证输入，用 `allow_tools` 避免每次点击或观察都弹出审批卡片：

```yaml
hitl_approval:
  enabled: true
  always_ask_tools:
    - computer_session_start
    # 当 local_driver.allow_agent_install: true 时还需加入 computer_install
    # 当 computer_use.secrets 非空时还需加入 computer_type_secret
  allow_tools:
    - computer_setup_status
    - computer_observe
    - computer_click
    - computer_type
    - computer_key
    - computer_scroll
    - computer_drag
    - computer_request_takeover
    - computer_session_close

computer_use:
  enabled: true
  backend: remote_cua
  idle_timeout_seconds: 900
  lease:
    default_ttl_minutes: 15
    max_ttl_minutes: 60
  remote:
    base_url: https://desktop.internal:3211
    token: $CUA_ENV_TOKEN
```

**作用域隔离**：
- 配置了显式 `tool_groups` 白名单的 Custom Agent 必须包含 `computer` 组才能获得 Computer Use 工具。
- Subagent、bootstrap 运行、嵌入式 `DeerFlowClient` 运行（如 TUI）以及禁用 HITL 的恢复运行**永远不会**获得 Computer Use 工具。

---

## 18.3 两种后端与 8 个底层驱动工具

### 18.3.1 8 个严格白名单驱动工具（`ALLOWED_DRIVER_TOOLS`）

无论底层是 `remote_cua` 还是 `local_cua_driver`，DeerFlow 与驱动层交互的调用面都被硬编码收敛在 `backend/packages/harness/deerflow/community/cua/driver_calls.py` 的 8 个工具中：

```python
# backend/packages/harness/deerflow/community/cua/driver_calls.py

ALLOWED_DRIVER_TOOLS = frozenset(
    {
        "list_windows",
        "get_window_state",
        "get_desktop_state",
        "click",
        "type_text",
        "press_key",
        "scroll",
        "drag",
    }
)
REQUIRED_DRIVER_TOOLS = ALLOWED_DRIVER_TOOLS - {"get_desktop_state"}
```

这种设计保证了**无 Shell 调用面（shell-less call surface）**：即使底层 `cua-driver` 本身提供超过 60 个工具（包括 `launch_app`、`run_script`、剪贴板操作等），DeerFlow 既不会列出也不会转发白名单之外的任何工具或参数。

### 18.3.2 远程隔离桌面后端（`remote_cua`）

`remote_cua` 通过 `httpx` 直接与运维提供的远程桌面运行时通信（仅调用 `GET /health` 与 `POST`/`DELETE /mcp`），支持两种运行时：

1. **MIT Desktop Bridge（`docker/desktop-bridge/`）**：
   - 完全基于 MIT 与 Debian 开源包构建（Xvfb、D-Bus、AT-SPI、Openbox、Firefox ESR + 锁定版本的 MIT `cua-driver`），不包含任何 FSL 或 AGPL 组件。
   - **单会话独占与状态重置**：桥接层为 Agent 与浏览器 Viewer 维护独立驱动连接（查看实时画面不会破坏 Agent 的快照令牌），同时只允许一个会话连接（其余并发会话返回 HTTP `503` / `CAPACITY_EXHAUSTED`）。最后一个会话关闭后默认从空家目录重启应用（可通过 `DESKTOP_RESET_ON_CLOSE=false` 保留配置）。
   - **传输安全**：非 loopback 的明文 `http://` 默认被拒绝，除非在内网显式设置 `computer_use.remote.allow_insecure_http: true`。
2. **Kubernetes 非特权桌面模板**：
   - Helm Chart（`computerUse.desktop`）与无 Helm 的 `docker/provisioner/desktop.py` 统一渲染四个对象：**单副本非特权 Deployment**（`runAsNonRoot`、`readOnlyRootFilesystem: true`、丢弃全部 Linux Capabilities、`automountServiceAccountToken: false`）、**ClusterIP Service**、**强制 Egress NetworkPolicy**（阻断 RFC1918 私网、`169.254.0.0/16` 云元数据、IPv6 ULA/link-local 及 NAT64 `64:ff9b::/96`）以及**仅放行 Gateway 的 Ingress NetworkPolicy**。
   - **共享桌面警示**：若多个用户共用同一 `remote.base_url` 端点，前序会话遗留的登录态可能暴露给下一会话；共享环境应通过 Desktop Bridge 自动重置或 `kubectl rollout restart` 清理 `emptyDir`。

### 18.3.3 本地有界驱动后端（`local_cua_driver`）

`local_cua_driver` 直接驱动 Gateway 宿主机上的白名单应用，采用极度严格的 **Fail-Closed 策略**：

- **仅限单用户本地非生产模式**：在生产环境（`DEER_FLOW_ENV` / `ENVIRONMENT` 为 `prod` 或 `production`）、开启鉴权（未设置 `DEER_FLOW_AUTH_DISABLED=1`）或多 Worker / 多实例部署中一律拒绝启动，管理员角色也无法绕过。
- **有界应用清单（Bounded Manifest）**：每次会话生成专属能力清单（`version: 3`、`launch: false`、`desktop.display: false`），仅允许操作 `computer_use.local_driver.apps` 中通过 `bundle_id`（macOS）或绝对 `executable` 路径声明的应用，并以 `EmbeddedPermissionMode.BOUNDED` 启动子进程（同时关闭遥测 `CUA_DRIVER_RS_TELEMETRY_ENABLED=false`）。
- **离线/受控安装**：可通过 Capability Center 面板（调用 `POST /api/capabilities/installations`，`plugin_id: "computer-use"`）或审批 `computer_install` 安装锁定版本及 SHA-256 校验和的 `cua-driver` wheel；离线环境可设置 `DEER_FLOW_CUA_DRIVER_WHEEL_PATH` 指向本地 wheel 文件，零网络请求完成校验解压。
- **无远程实时流**：`local_cua_driver` 不暴露 `/computer/stream`，人工接管直接在宿主机桌面完成。

---

## 18.4 Agent 工具集、租约生命周期与控制权仲裁

### 18.4.1 12 个 Agent 侧 `computer_*` 工具

Agent 同一轮次只能串行调用一个 `computer_*` 工具，并发调用会立即返回 `CONTROLLER_BUSY`：

| 工具名 | 风险层级 | 核心职责 |
|--------|----------|----------|
| `computer_setup_status` | 只读 | 检查配置、阻塞项、驱动安装、macOS 权限（辅助功能/屏幕录制）与活跃会话状态 |
| `computer_session_start` | 同意门控（`always_ask_tools`） | 申请带时间上限的会话租约（`full` 或 `observe_only` 作用域） |
| `computer_install` | 同意门控（可选） | 仅当 `local_driver.allow_agent_install: true` 时注册，安装锁定版本 `cua-driver` |
| `computer_observe` | 只读 / 瞬态采集 | 列出窗口或采集指定窗口的无障碍树与可选截图（写入进程内存，不入 `ToolMessage`） |
| `computer_click` | 操作（`full` 租约） | 按 `element_index` 或像素坐标 `(x, y)` 点击 |
| `computer_type` | 操作（`full` 租约） | 向元素或焦点窗口输入普通文本（**严禁输入密码/密钥**） |
| `computer_type_secret` | 同意门控 + 操作（可选） | 仅当 `computer_use.secrets` 非空时注册，按引用名 `secret_ref` 输入运维环境变量中的凭证 |
| `computer_key` | 操作（`full` 租约） | 发送按键及 `cmd`/`ctrl`/`alt`/`shift` 修饰键 |
| `computer_scroll` | 操作（`full` 租约） | 在窗口、元素或坐标位置滚动 |
| `computer_drag` | 操作（`full` 租约） | 像素坐标间拖拽（需基于含截图的快照） |
| `computer_request_takeover` | 移交控制权 | 暂停当前 Run，请求用户在桌面完成登录、MFA 或验证码等人工步骤 |
| `computer_session_close` | 生命周期 | 立即关闭当前桌面会话（幂等） |

### 18.4.2 凭证安全输入（`computer_type_secret`）

由于 `computer_type` 的参数会进入工具调用记录、Checkpoint 与审批卡片，DeerFlow 专门提供 `computer_type_secret(snapshot_id, secret_ref, element_index?)`：

```yaml
computer_use:
  secrets:
    crm_password: CRM_DESKTOP_PASSWORD   # 必须写裸环境变量名，严禁写 $CRM_DESKTOP_PASSWORD
```

- **零明文落盘**：配置中仅保存环境变量名（加载器拒绝包含 `$` 展开或非法字符的条目）；工具参数、审批卡片、`ToolMessage`、Checkpoint、Run Journal、LangSmith/Langfuse/Monocle 追踪及日志中**只出现 `secret_ref`**，绝不出现密钥值。
- **二次观测脱敏与边界**：后续 `computer_observe` 会在送入模型前将无障碍树文本中与当前已配置环境变量完全匹配的子串替换为 `[redacted secret]`，但无法覆盖纯文本输入框渲染出的**截图字节**，因此只应对密码框使用并在审批前通过桌面面板确认目标输入框。

### 18.4.3 同意租约与 5 条终止路径

每个租约默认时长 `computer_use.lease.default_ttl_minutes`（15 分钟），硬上限 `max_ttl_minutes`（60 分钟，即使在审批卡片上编辑也无法突破）。会话通过以下 5 条路径之一终止：

1. 租约 TTL 或空闲超时（`idle_timeout_seconds`，默认 900 秒）到期；
2. Agent 调用 `computer_session_close`；
3. 用户通过 `DELETE /api/threads/{thread_id}/computer/session` 立即撤销（Web UI 中的 **End session** 按钮无二次确认，充当急停开关）；
4. 所属会话被删除（`DELETE /api/threads/{thread_id}`）；
5. Gateway 进程关闭。

### 18.4.4 控制权状态机与单调 `epoch`

`SessionController`（`deerflow/computer/session.py`）维护单一控制者状态（`idle`、`agent`、`human`）与单调递增的快照纪元 `epoch`：

```
          工具调用开始                        工具调用结束
  ┌──────┐ ─────────► ┌───────┐ ─────────► ┌──────┐
  │ idle │            │ agent │            │ idle │
  └──┬───┘ ◄───────── └───────┘            └──▲───┘
     │ WS takeover                            │ WS release / 断开 (epoch++)
     ▼                                        │
  ┌───────┐ ──────────────────────────────────┘
  │ human │  (期间 Agent 调用一律返回 CONTROLLER_BUSY)
  └───────┘
```

- **释放必回 `idle`**：`human` 释放控制权或 WebSocket 断开时，控制权只会回到 `idle`（绝不直接交回 `agent`），同时递增 `epoch`，迫使 Agent 在下次操作前重新调用 `computer_observe` 获取最新快照（否则触发 `STALE_SNAPSHOT`）。
- **写操作超时防盲重试**：若 `computer_click` 等写动作超时或与后端失联，系统会递增 `epoch` 并返回 `outcome_unknown: true`，要求 Agent 先重新观察屏幕再决定是否重试。
- **人工接管中断**：`ComputerTakeoverMiddleware` 拦截 `computer_request_takeover`，发出结构化 `human_input_request`（`source: "computer_takeover"`）并以 `goto=END` 暂停当前 Run。Web UI 渲染接管卡片（**Take over / Release / Done / Cancel**）；用户在桌面完成后点击 **Done** 或发送新消息即可开启下一轮次。

---

## 18.5 瞬态观测隔离与实时桌面流协议

### 18.5.1 `ComputerObservationMiddleware` 零持久化不变量

为了防止敏感屏幕像素、窗口标题与无障碍树内容泄露到数据库、分享快照或外部可观测平台，`backend/packages/harness/deerflow/computer/middleware.py` 强制执行三项不变量：

1. **仅在 `wrap_model_call` / `awrap_model_call` 中瞬态注入**：从进程内 `ComputerSessionManager` 取出本轮 `StoredObservation`（包含经 `neutralize_untrusted_tags` 与可选 PII 脱敏的无障碍文本，以及最多 `observation.max_frames` = 1~2 张 PNG 帧），构造带 `hide_from_ui: True` 标记的 `HumanMessage` 注入模型请求，**绝不作为 `ThreadState` 更新返回**，因此不会进入 Checkpoint、Run Journal 或 Share Snapshot。
2. **追踪系统主动剥离**：LangSmith 与 Langfuse 回调会从模型输入中剔除该注入消息；对于在模型客户端内部记录 `message.content` 的 Monocle，DeerFlow 会对携带桌面观测的模型调用**跳过 Monocle Span**（若当前 `monocle_apptrace` 版本无法加护，开启 `computer_use.enabled` 时 Monocle 初始化会直接失败）。
3. **非视觉模型保护**：未声明 `supports_vision: true` 的模型及 Codex Responses 模型（`_llm_type == "codex-responses"`）不会采集或接收图像块，`computer_observe` 会报告 `screenshot: "unavailable_model"`。

### 18.5.2 实时桌面流协议（`/api/threads/{thread_id}/computer/stream`）

仅在 `remote_cua` 且 `computer_use.stream.enabled: true` 时可用，单会话最多允许 **1 个 Viewer**（第二个连接在握手完成前以关闭码 `4409` 拒绝；会话结束时发送 `{"type": "closed", "reason": "SESSION_ENDED"}` 并以 `4410` 关闭）：

| 方向 | 消息类型 | 说明 |
|------|----------|------|
| Server → Client | `hello` | 首帧元数据：`backend`、`controller`、`human_input`、`lease_expires_in_seconds`、`takeover_requested`、`takeover_reason` |
| Server → Client | `frame_format` | 在首帧前或 MIME 变化时发送（`{"type": "frame_format", "mime": "image/png"}`） |
| Server → Client | **Binary Frame** | 来自后端的原始 PNG 字节流，零转码直推 |
| Server → Client | `control` / `takeover_requested` / `takeover_cleared` / `input_rejected` | 控制权变更、边沿触发接管通知、输入拒绝码（`CONTROLLER_BUSY` / `NOT_CONTROLLER` 等） |
| Client → Server | `takeover` / `release` | 申请或释放人工控制权 |
| Client → Server | `click` / `scroll` / `key` / `text` | 仅在持有 `human` 控制权时生效；坐标 `nx`/`ny` 按最新帧宽高归一化到 `0..1`；`text` 永不记录日志或持久化 |

---

## 18.6 智能浏览器控制（Agentic Browser Control）

如果任务完全发生在 Web 页面中，相比启动完整桌面环境，DeerFlow 的**智能浏览器控制**（`backend/packages/harness/deerflow/community/browser_automation/`）提供了更轻量、更精确的 Playwright 驱动闭环。

### 18.6.1 可选依赖、启用配置与单 Worker 约束

Playwright 作为可选 extra 发布，避免核心安装包膨胀：

```bash
cd backend
uv sync --extra browser
uv run playwright install chromium
```

在 `config.yaml` 的 `tools:` 列表中取消注释 `group: browser` 的 8 个工具。其中启动参数与 URL 安全策略以 `browser_navigate` 为唯一规范配置源（Canonical Source），其余 7 个工具与 Browser Live 端点共享同一配置：

```yaml
tools:
  - name: browser_navigate
    group: browser
    use: deerflow.community.browser_automation.tools:browser_navigate_tool
    headless: true                 # 生产环境保持 true
    timeout_ms: 30000
    viewport_width: 1280
    viewport_height: 720
    # allow_private_addresses: false  # SSRF 守卫，同时作用于固定出口代理
    # cdp_url: http://127.0.0.1:9222  # 附加到本地已有 Chrome 时需显式开启 allow_unguarded_cdp: true
    # allow_unguarded_cdp: false
```

- **启动校验与特性发现**：若配置了 `browser_navigate` 但环境缺少 Playwright，Gateway 会在启动阶段直接失败；`/api/features` 仅在后端真正具备浏览器能力时向前端暴露 Browser UI。
- **单 Worker 亲和性**：与 Computer Use 一样，`BrowserSessionManager` 持有进程局部 Playwright 会话，开启时必须保证 `GATEWAY_WORKERS=1` 且 `WEB_CONCURRENCY` 未设置或为 `1`。

### 18.6.2 8 个 Playwright `browser_*` 工具与 `[ref]` 寻址

每次导航或交互后，`BrowserSession` 都会提取页面最新的无障碍树快照（`PageSnapshot`），为每个可交互元素分配稳定的数字索引 `[ref]`（`SnapshotElement`），形成 **`navigate → observe → act`** 闭环，避免模型盲猜易碎的 CSS/XPath 选择器：

| 工具名 | 说明 |
|--------|------|
| `browser_navigate` | 导航到经 SSRF 审查的 HTTP(S) URL 并返回首份 `[ref]` 快照 |
| `browser_snapshot` | 获取当前页面的最新交互元素 `[ref]` 列表与标题/URL |
| `browser_click` | 按 `[ref]` 索引点击目标元素并返回更新后的快照 |
| `browser_type` | 向指定 `[ref]` 输入框填入文本（可选提交） |
| `browser_get_text` | 提取当前页面可见正文文本 |
| `browser_back` | 浏览器历史后退一步并刷新快照 |
| `browser_screenshot` | 将当前页面截图原子发布到 `outputs/`，绝不覆盖已有文件（自动递增如 `report-1.png`） |
| `browser_close` | 关闭当前会话的 Playwright 浏览器实例并释放资源 |

**多标签页恢复语义**：关闭登录弹窗等子标签页后，控制权自动回到同一会话中存活的标签页并保留 Cookie 与站点存储；若所有标签页均关闭，下一次浏览器动作会在同一会话内打开新标签页。DeerFlow 托管的浏览器会将恢复后的标签页置前，而 CDP 附加模式则保持用户当前焦点标签。

### 18.6.3 纵深安全防护：DNS 固定 SOCKS5 SSRF 代理与提示词注入转义

智能浏览器面临两类最典型的 Web 攻击面——**DNS 重绑定（DNS Rebinding）SSRF** 与 **网页间接提示词注入（Indirect Prompt Injection）**。DeerFlow 在源码层构建了双重纵深防御：

#### 1. DNS 固定本地 SOCKS5 代理（`BrowserEgressProxy`）

如果只在导航前做一次 `validate_public_http_url` 检查，攻击者控制的 DNS 服务器可以在首次检查时返回公网 IP，而在 Chromium 真正发起 TCP 连接（或加载子资源、302 重定向）时返回 `169.254.169.254` 或内网 IP。

`backend/packages/harness/deerflow/community/browser_automation/egress.py` 通过为每个浏览器会话启动一个绑定在 `127.0.0.1` 随机端口的 **SOCKS5 代理（`BrowserEgressProxy`）** 彻底根治该问题：

```
Chromium ──(SOCKS5 CONNECT domain:port)──► BrowserEgressProxy (127.0.0.1:<ephemeral>)
                                                  │
                                                  ▼ 1. 通过独立线程池 + 8 并发信号量解析域名
                                                  ▼ 2. resolve_public_addresses() 过滤私网/元数据 IP
                                                  ▼ 3. 仅向已审查通过的 IP 直接建立 TCP 隧道
                                           Target Public Server
```

- **单次解析并固定 IP**：Chromium 通过 SOCKS5 发送域名本身而非自行解析；代理仅解析一次并直接连接通过审查的 IP 地址（不解析隧道内加密字节，支持 HTTP/HTTPS/WebSocket；注意 WebRTC UDP 不在代理覆盖范围内）。
- **防解析器饥饿**：DNS 解析运行在独立的 8 线程 `ThreadPoolExecutor` 与 `BoundedSemaphore(8)` 之上，饱和时立即 Fail-Closed 拒绝，防止阻塞事件循环。
- **CDP 附加模式 Fail-Closed**：通过 `cdp_url` 附加到外部 Chrome 时无法强制启用子资源/重定向代理守卫，因此必须显式配置 `allow_unguarded_cdp: true` 才会放行。

#### 2. 网页内容提示词注入标签转义

网页内容属于不可信外部输入。在浏览器结果返回给模型前，DeerFlow 会复用与 `web_fetch` 一致的净化逻辑（`neutralize_untrusted_tags`），对页面 URL、标题、无障碍元素名称及可见文本中的框架结构标签（如 `<system-reminder>`）进行转义，并中和伪造的 `--- BEGIN/END USER INPUT ---` 分隔符。需要明确的是，该机制仅消除**伪造的框架结构边界**，不能替代上层对网页普通自然语言诱导指令的审查。

### 18.6.4 二进制 JPEG Browser Live WebSocket 流

Gateway 的 `backend/app/gateway/routers/browser.py` 为前端工作区提供两条实时控制面端点：

- `POST /api/threads/{thread_id}/browser/navigate`：允许用户在前端浏览器面板直接输入 URL 导航并返回截图产物路径。
- `WS /api/threads/{thread_id}/browser/stream`：双向实时流。客户端可通过查询参数 `?frame_format=binary` 协商**二进制 JPEG 帧传输**（未携带该参数的旧客户端自动回退为 JSON/base64 帧），避免 base64 33% 体积膨胀与主线程解码开销：

```python
# backend/app/gateway/routers/browser.py

async def _send_browser_frame(websocket: WebSocket, data: bytes, *, binary: bool) -> None:
    if binary:
        await websocket.send_bytes(data)
        return
    payload = {"type": "frame", "data": base64.b64encode(data).decode("ascii")}
    await websocket.send_text(json.dumps(payload))
```

前端 Browser Live 客户端仅保留每次屏幕刷新周期内最新的一帧待渲染图像并主动释放被替换的 Object URL；建连握手具备 **10 秒超时**，握手停滞或断线后按上限退避策略最多自动重连 **6 次**（成功后重置重试预算），清晰区分超时与其他连接错误并提供手动重连引导。

---

## 18.7 关键源码索引

| 子系统 | 文件路径 | 职责 |
|--------|----------|------|
| Computer Use 配置 | `backend/packages/harness/deerflow/config/computer_use_config.py` | `ComputerUseConfig`、租约/观测/流/远程/本地白名单与 `secrets` 校验 |
| Computer Use 策略 | `backend/packages/harness/deerflow/computer/policy.py` | 前提检查、`ComputerBlocker`、视觉模型门控 |
| 会话与仲裁 | `backend/packages/harness/deerflow/computer/session.py` | `ComputerSessionManager`、`ComputerLease`、`SessionController`（`epoch`） |
| 瞬态观测与接管 | `backend/packages/harness/deerflow/computer/middleware.py` | `ComputerObservationMiddleware`、`ComputerTakeoverMiddleware` |
| CUA 驱动映射 | `backend/packages/harness/deerflow/community/cua/driver_calls.py` | 8 个 `ALLOWED_DRIVER_TOOLS` 白名单映射与错误归一化 |
| 远程/本地后端 | `backend/packages/harness/deerflow/community/cua/{remote,local}_backend.py` | `remote_cua` HTTP(S) MCP 客户端与 `local_cua_driver` 有界驱动 |
| Computer 路由 | `backend/app/gateway/routers/computer.py` | `GET`/`DELETE /computer/session` 与 `WS /computer/stream` |
| MIT 桌面桥接 | `docker/desktop-bridge/` | MIT + Debian 隔离桌面镜像与 8 工具过滤桥接服务 |
| 浏览器 SSRF 代理 | `backend/packages/harness/deerflow/community/browser_automation/egress.py` | `BrowserEgressProxy` 本地 DNS 固定 SOCKS5 代理 |
| 浏览器会话与快照 | `backend/packages/harness/deerflow/community/browser_automation/session.py` | `BrowserSessionManager`、`PageSnapshot`、`SnapshotElement`（`[ref]`） |
| 浏览器工具集 | `backend/packages/harness/deerflow/community/browser_automation/tools.py` | 8 个 `browser_*` 工具、原子截图发布与 URL 审查 |
| Browser Live 路由 | `backend/app/gateway/routers/browser.py` | `POST /browser/navigate` 与 `WS /browser/stream`（二进制 JPEG 协商） |

---

## 本章小结

1. **按场景选型**：纯 Web 交互优先选用轻量且带 `[ref]` 无障碍寻址与 DNS 固定 SSRF 代理的**智能浏览器控制**；原生桌面应用或完整虚拟桌面任务选用强制 HITL 门控的 **Computer Use**。
2. **安全默认 Fail-Closed**：无论是 Computer Use 的三项部署前提、8 工具白名单、纯内存瞬态观测与 `secret_ref` 脱敏输入，还是浏览器的本地 SOCKS5 出口固定与 `allow_unguarded_cdp` 显式确认，都将高危能力收敛在最小权限边界内。
3. **单 Worker 拓扑约束**：两者均依赖进程局部状态与本地驱动/浏览器句柄，生产部署务必确认 `GATEWAY_WORKERS=1` 与 `deployment.multi_instance: false`（或在多实例集群中关闭此类进程局部工具）。

---

**导航**：上一章 [第十七章 · IM 渠道集成与定时任务调度](./17-im-channels-scheduled-tasks.md) ｜ 下一章 [第十九章 · Terminal Workbench、Projects 与会话分享](./19-tui-projects-sharing.md)
