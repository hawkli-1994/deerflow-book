# 第十七章 · IM 渠道集成与定时任务调度

> **本章目标**：
> 1. 掌握 DeerFlow **零公网 IP 出站 IM 网关**（`backend/app/channels/`）的架构设计，深入对比 8 大核心出站 IM 传输层（及 Discord/GitHub 扩展）的协议特性与流式分发机制
> 2. 理解 `channel_connections` 用户绑定体系（一次性绑定码、单活跃所有者转移）、斜杠命令协议、附件安全隔离与 `channels.leader_lease` 多副本领导者租约
> 3. 深入持久化定时任务调度器（`backend/app/scheduler/` 与 `deerflow/scheduler/`）：`once`/`cron`/`interval` 调度、每用户公平并发控制（`scheduler.max_concurrent_runs_per_user`）、任务定义冻结与目标评估
> 4. 掌握多实例崩溃恢复协议（`scheduler.multi_instance`）以及基于事务性 Outbox 与密钥脱敏（`redact_egress_text`）的主动 IM 推送管道

---

## 17.1 架构总览：消息网关与定时调度的协同闭环

DeerFlow 2.1–2.3 将 Agent 从“仅在 Web 浏览器中被动响应”拓展为“**全天候跨端触达与自主巡检**”的生产级平台。这一演进由两大紧密协同的子系统共同承载：

- **IM 渠道与消息网关（`backend/app/channels/`）**：内置 38+ 模块，采用全出站长连接/长轮询（无公网 IP、无回调域名要求）接入主流聊天平台，通过 `MessageBus`、`ChannelManager` 与 `channel_connections` 将外部 IM 身份映射到 DeerFlow 个人账户桶（Memory、Uploads、Outputs、Custom Agent）。
- **持久化定时任务调度器（`backend/app/scheduler/` + `deerflow/scheduler/`）**：支持 `once`、`cron`、`interval` 三种持久化调度，以公平并发队列驱动无人值守 Agent 运行，并通过**事务性 Outbox** 与**密钥脱敏器**将执行结果主动推送到用户绑定的 IM 渠道。

```
┌────────────────────────────────────────────────────────────────────────────┐
│                     External IM Platforms (无公网 IP 要求)                  │
│  Telegram(Long-Poll) │ Slack(Socket) │ Feishu/Lark(WS) │ WeChat(iLink)     │
│  WeCom(WS) │ QQ(WS) │ DingTalk(Stream WS) │ Buzz(Nostr WS) [+ Discord]    │
└──────────────────┬──────────────────────────────────────▲──────────────────┘
                   │ Outbound Long-Poll / WebSocket       │ 主动推送 / 回复
┌──────────────────▼──────────────────────────────────────┴──────────────────┐
│                     Gateway Process — IM Channels & Scheduler              │
│                                                                            │
│  ┌──────────────────────────────┐     ┌──────────────────────────────────┐ │
│  │ ChannelService + Leadership  │     │ ScheduledTaskService             │ │
│  │ • channels.leader_lease      │     │ • once / cron / interval 轮询    │ │
│  │ • channel_leases 表仲裁      │     │ • 每用户公平并发队列             │ │
│  └──────────────┬───────────────┘     │ • 崩溃恢复 + 过期租约接管        │ │
│                 ▼                     └─────────────────┬────────────────┘ │
│  ┌──────────────────────────────┐                       │ 同事务写入 Outbox │
│  │ MessageBus (有界入站队列)     │                       ▼                  │
│  │ • inbound_queue_maxsize=1000 │     ┌──────────────────────────────────┐ │
│  │ • max_concurrency=5          │     │ Notification Delivery Worker     │ │
│  │ • shutdown_grace_period=3s   │     │ • _NOTICE_PRIORITY 单条去重      │ │
│  └──────────────┬───────────────┘     │ • redact_egress_text() 密钥脱敏  │ │
│                 ▼                     │ • 按频道/群组偏好投递            │ │
│  ┌──────────────────────────────┐     └─────────────────┬────────────────┘ │
│  │ ChannelManager (固定工作池)   │                       │                  │
│  │ • channel_connections 归属   │◄──────────────────────┘                  │
│  │ • runs.stream / runs.wait    │                                          │
│  │ • 附件隔离入库 & 沙箱同步     │                                          │
│  └──────────────┬───────────────┘                                          │
└─────────────────┼──────────────────────────────────────────────────────────┘
                  │ 内部鉴权 + CSRF Cookie/Header
                  ▼
       Gateway LangGraph API (/api/threads, /api/runs) + Shared SQL (SQLite/PG)
```

---

## 17.2 八大出站 IM 传输层与消息网关

### 17.2.1 声明式 Channel Catalog 与传输矩阵

`backend/app/channels/catalog.py` 通过不可变数据类 `ChannelDefinition` 声明所有内置渠道的适配器路径、凭据字段、绑定模式与能力标记——**设置页、运行时与调度器均读取同一份目录，且在传输真正启动前不加载任何第三方平台 SDK**。

DeerFlow 官方文档（`docs/guide/im-channels.md`）定义了 **8 大核心出站 IM 传输**（零公网 IP 要求）；源码 `CHANNEL_DEFINITIONS` 中还包含同属出站模式的 **Discord（Gateway WebSocket）** 以及无需租约的 **GitHub Webhook**：

| 渠道 | 适配器类 | 传输协议（均无需公网 IP） | 绑定模式 | 流式输出 | 主动推送（私聊 / 群组） | 关键特性与限额 |
|------|----------|--------------------------|----------|----------|------------------------|----------------|
| **Telegram** | `TelegramChannel` | Bot API Long-Polling | `deep_link`（`/start <code>`） | ✅（编辑占位消息） | ❌ / ❌ | 附件上限 20 MB；图片尺寸被拒自动降级为文档重试一次；429 遵循 `RetryAfter`（≤60s） |
| **Slack** | `SlackChannel` | Socket Mode（`xapp-` + `xoxb-`） | `binding_code` | ❌（`runs.wait`） | ❌ / ❌ | 429 最多重试 3 次（`Retry-After` ≤15s）；停机等待最多 5s 完成 Socket 清理 |
| **Feishu / Lark** | `FeishuChannel` | 开放平台长连接 WebSocket | `binding_code` | ✅（Patch 卡片） | ✅ / ✅ | 附件上限 20 MB；单卡片正文预算 24 KB（规避 30 KB `230025`），超长自动续发最多 10 张卡片；支持交互式澄清按钮卡片（`card_interaction_enabled`） |
| **WeChat** | `WechatChannel` | Tencent iLink Long-Polling | `binding_code`（支持首登二维码 `wechat_qr`） | ❌ | ✅ / ❌（仅私聊） | 入/出站图片默认 20 MiB、文件 50 MiB；`state_dir` 持久化 `get_updates_buf` 游标与令牌；服务端长轮询提示范围 1–300s |
| **WeCom** | `WeComChannel` | 企微 AI Bot WebSocket（`wecom-aibot-python-sdk`） | `binding_code` | ✅（AI 卡片流式） | ✅ / ✅ | 内置 `qq.com` 与官方 COS 媒体域名白名单，支持 `allowed_media_hosts` 扩展 |
| **QQ** | `QQChannel` | QQ Bot WebSocket | `binding_code` | ❌ | ✅ / ✅ | 支持纯文本 C2C 与群 `@` 提及；每条源消息受限于 4/5 次被动回复配额 |
| **DingTalk** | `DingTalkChannel` | 钉钉 Stream Push（WebSocket） | `binding_code` | 可选（配置 `card_template_id` 开启打字机 AI Card） | ❌ / ❌ | 富文本与内联图片分离采集；Markdown 降级将表格转为带标签引用块；Token 缓存具备 2 小时兜底 |
| **Buzz** | `BuzzChannel` | Nostr Relay WebSocket（NIP-42 认证） | `binding_code` | ✅ | ❌ / ❌ | 基于事件去重与游标重放；过载时不推进重放游标以便 Relay 重放恢复 |
| *Discord*（扩展） | `DiscordChannel` | Discord Gateway WebSocket | `binding_code` | ❌ | ❌ / ❌ | `allowed_guilds` / `allowed_channels` / `mention_only` 自动开子线程；入站附件限 25 MiB |
| *GitHub*（非 IM） | `GitHubChannel` | 入站 Webhook | 无（`bind_mode=None`） | ❌ | ❌ / ❌ | `uses_transport_lease=False`，每个副本直接接收 Webhook，过载返回 `503` |

### 17.2.2 `MessageBus` 有界入站队列与同步/流式分发

`backend/app/channels/message_bus.py` 与 `manager.py` 将渠道 SDK 线程与 Agent 执行完全解耦，防止流量突发导致内存爆炸或协程泄漏。在 `config.yaml` 中通过三个顶层 `channels` 参数控制容量与生命周期：

```yaml
channels:
  langgraph_url: http://localhost:8001/api   # Docker Compose 中须改为 http://gateway:8001/api
  gateway_url: http://localhost:8001         # Docker Compose 中须改为 http://gateway:8001
  inbound_queue_maxsize: 1000                # 待处理队列 + 渠道预留消息上限（默认 1000）
  max_concurrency: 5                         # ChannelManager 固定长驻工作协程数（默认 5）
  shutdown_grace_period_seconds: 3           # 优雅停机排空窗口（默认 3 秒）
  session:
    assistant_id: lead_agent                 # 设为自定义 Agent 名时自动路由至 lead_agent + agent_name
    context:
      thinking_enabled: true
      is_plan_mode: false
      subagent_enabled: false
```

**入站准入、过载保护与优雅停机的核心机制**：

1. **固定工作池 + 非阻塞准入**：`ChannelManager` 仅启动 `max_concurrency` 个常驻 Worker，在 Worker 内部**同步 await** 处理函数而非为每条消息 `create_task`，从而将系统最大并发严格封顶为 `inbound_queue_maxsize + max_concurrency`。
2. **满载快速失败（不等待空位）**：当队列已满时，Slack/Discord/Feishu/DingTalk/Telegram/WeChat/WeCom 在发送“Working on it...”确认前直接丢弃消息并输出限流告警；Buzz 保持重放水位不变并重连等待 Relay 重放；GitHub Webhook 返回 `503`。
3. **两阶段优雅停机**：停机时立即关闭新消息准入并取消后续监听器，但**保持渠道传输连接存活**最多 `shutdown_grace_period_seconds` 以排空已受理消息；超时后再取消并等待所有 Worker、Watcher 及 SDK 线程提交的协程结束，最后才关闭底层 SDK 资源。
4. **同步 vs 流式分发**：`ChannelManager` 根据适配器实例的 `supports_streaming` 属性（无实例时回退到 `ChannelDefinition.supports_streaming`）决定调用 `langgraph_sdk` 的 `runs.stream(messages-tuple + values)`（流式节流发送 `publish_outbound(is_final=False)` 更新占位消息/卡片）还是 `runs.wait()`（等待终态后发送最终文本）。流式渠道遇到后端 `error` 事件会按传输失败走统一的回复与重试路径。

---

## 17.3 `channel_connections` 用户绑定、斜杠命令与附件安全

### 17.3.1 一次性绑定码与单活跃所有者转移

仅靠 `channels.*` 机器人凭据无法区分多用户部署中的个人资产归属。启用 `channel_connections.enabled: true`（配置模型见 `backend/packages/harness/deerflow/config/channel_connections_config.py`）后，用户在 Web 端 **Settings → Channels** 发起个人绑定，流程如下：

```
Browser (Settings)        Gateway (/api/channels)       Connection Store         Provider Worker (IM)
       │                            │                          │                          │
       ├─ POST /{provider}/connect ►│                          │                          │
       │                            ├─ 写入哈希绑定码 (600s TTL)►│                          │
       │◄─ 返回一次性 code / 深链 ───┤                          │                          │
       │                                                                                  │
       │         (用户在 IM 中发送 /connect <code>，Telegram 为 /start <code>)               │
       │                                                       │◄─ confirm_binding(code) ─┤
       │                                                       │   单事务提交：             │
       │                                                       │   1. 核销单次码            │
       │                                                       │   2. 吊销原所有者活跃行    │
       │                                                       │   3. 写入新 owner_user_id  │
       │                                                       ├─ confirmed / invalid ───►│
```

三大核心安全不变量（详见 `backend/docs/IM_CHANNEL_CONNECTIONS.md`）：
1. **先绑后验**：平台 Worker 在应用 `allowed_users` 白名单过滤**之前**消费 `/connect <code>`（由 `secrets.token_urlsafe(16)` 生成，600 秒过期、单次有效），使尚未加入白名单的用户也能完成首次绑定；绑定完成后，常规消息仍受 `allowed_users` 门禁约束。
2. **数据库级单活跃所有者唯一约束**：通过部分唯一索引 `uq_channel_connection_active_identity`（`WHERE status != 'revoked'`）保证任意 `(provider, external account, workspace)` 在高并发写入下最多归属一个 DeerFlow 用户。后绑定者胜出，`upsert_connection()` 会自动吊销前所有者的活跃记录并清除其凭据。
3. **严格用户桶隔离**：绑定生效后，所有入站消息由 `_channel_storage_user_id(msg)` 路由至 `owner_user_id` 对应的 Memory、Uploads、Outputs 与 Custom Agent，且在分发前再次执行 `_get_bound_identity_rejection()` 复验绑定有效性。

### 17.3.2 斜杠命令与会话级状态绑定

IM 聊天窗口内置了一套完整的斜杠命令（`backend/app/channels/commands.py`），无命令前缀的消息则作为普通对话路由至对应 Thread：

| 命令 | 作用与持久化行为 |
|------|------------------|
| `/new` | 开启一条全新对话 Thread |
| `/status` | 查看当前绑定 Thread 与运行状态 |
| `/models` / `/model [name\|default]` | 列出可用模型；为**当前对话**固定模型（经调用方可见模型列表校验并写入 Thread 元数据，重启后保留，下一条消息立即生效；`/model default` 清除固定） |
| `/memory` | 查看当前账户的记忆摘要 |
| `/agent list` / `/agent use <name>` | 列出个人 Custom Agents；开启**新对话**并将 `agent_name` 写入渠道与标准路由元数据（绝不中途篡改已有对话的 Agent；Web UI 打开同一 Thread 时自动沿用该 Custom Agent；`/agent use lead_agent` 切回默认 Agent） |
| `/goal <condition>` / `/goal clear` / `/goal from-chat [hint]` | 管理对话目标；`/goal from-chat` 调用非思考默认模型汇总近期共识并通过 Checkpoint CAS（冲突返回 409）原子保存目标后启动单次运行 |
| `/bootstrap [text]` | 在当前对话启动 Agent 引导配置；若作用于默认 Agent（会改写全局 `SOUL.md`），仅连接所有者为管理员时放行 |
| `/help` | 显示命令帮助 |

### 17.3.3 附件安全与隔离入库流水线

IM 渠道的入站/出站附件处理遵循严格的隔离与防覆盖策略（见 `backend/app/channels/inbound_files.py`、`sandbox_files.py` 与 `message_bus.py`）：

1. **并发同名防覆盖**：共享入站流水线与飞书/钉钉嵌入式下载会为同名文件自动分配互不冲突的最终文件名（即使并发上传相同文件名），并将最终文件名传入 Agent 与 Sandbox 同步，绝不覆盖对话中已有文件；重命名原件与 Markdown 伴生文件先写入私密源快照，仅在完整拷贝落盘后才对外可见。
2. **能力回调清理（`_cleanup`）**：适配器私密暂存目录不以路径形式暴露删除权限，而是通过 `INBOUND_FILE_CLEANUP_KEY = "_cleanup"` 附带可调用清理回调。`cleanup_inbound_files()` 在事件循环外线程中通过 `await_drained()` 确保即使发生协程取消也能释放暂存文件；启动期还会清理超过 24 小时的遗留 `.<state-file>.deerflow-*.tmp` 暂存文件（保留符号链接与匿名文件）。
3. **媒体域名与体积熔断**：WeChat 与 WeCom 的入站媒体下载强制流式校验字节上限（如 WeChat 默认图片 20 MiB、文件 50 MiB）并限制源主机在内置官方域名及显式配置的 `allowed_media_hosts` 后缀白名单内；WeChat 出站文件在读取加密前实时检查体积，防止文件在解析后增长导致发送截断前缀。
4. **独立沙箱归还与回复降级**：飞书/钉钉附件同步完成后会将独立临时 Sandbox 归还至资源池而不打断活跃运行；若生成的文件部分或全部上传失败，DeerFlow 在平台仍允许回复时发送一条合并提示列出未送达文件名，回复窗口已过期时仅记日志而不越界转为推送消息。

---

## 17.4 多副本领导者租约（`channels.leader_lease`）与高可用

当 Gateway 以多 Worker（`GATEWAY_WORKERS > 1`）或多 Pod 副本部署时，如果每个副本都使用同一套 Bot 凭据向 IM 平台发起出站连接，会导致严重故障：Telegram 对第二个轮询器直接返回 `409 Conflict`，Discord 会向每个副本重复投递消息导致双倍回复，且进程内 `ChannelManager` 状态发生分裂。

DeerFlow 通过**按渠道维度的分布式领导者租约**解决该问题，核心实现位于：
- 配置模型：`backend/packages/harness/deerflow/config/channel_leader_lease_config.py`
- 租约仲裁：`backend/app/channels/leadership.py`
- 数据库表：`channel_leases`（`deerflow.persistence.channel_leases`）

### 17.4.1 配置项与启动门禁

```yaml
channels:
  leader_lease:
    enabled: auto       # auto（默认）| true | false
    lease_seconds: 30   # 租约有效期（最小 3s）；每 lease_seconds // 3 秒续约一次
    grace_seconds: 10   # 过期宽限期（最小 0s），吸收慢续约抖动
```

`ChannelLeaderLeaseConfig` 使用 `ConfigDict(extra="forbid")` 防止拼写错误静默失效。当 `enabled: auto` 时，Gateway 检测到任意多进程信号（`GATEWAY_WORKERS` / `WEB_CONCURRENCY > 1`、`deployment.multi_instance: true` 或 `DEER_FLOW_MULTI_INSTANCE=1`）自动开启租约，单实例部署则零开销跳过；**若多进程部署启用了 IM 渠道却显式设置 `enabled: false`，Gateway 会在启动阶段直接拒绝启动**。GitHub Webhook 声明了 `uses_transport_lease=False`，不受租约限制。

### 17.4.2 本地单调时钟与 Fail-Closed 租约算法

`ChannelLeadership`（`backend/app/channels/leadership.py`）在无须各节点物理时钟严格同步的前提下，确保同一时刻最多只有一个实例运行某渠道的传输连接：

```python
# backend/app/channels/leadership.py 核心不变量

class ChannelLeadership:
    def __init__(self, repo, *, owner_id, lease_seconds, grace_seconds, clock=time.monotonic):
        self.renew_interval = float(max(1, int(lease_seconds) // 3))
        self.operation_timeout = max(0.5, self.renew_interval / 2)
        ...

    def holds(self, provider: str) -> bool:
        """仅在距离本地截止时间仍大于一个续约周期时返回 True（Fail-Closed）。"""
        held = self._held.get(provider)
        return held is not None and self._clock() + self.renew_interval < held.deadline
```

其容错设计包含四个精巧细节：
1. **以发送时刻 `t` 计算本地截止时间**：续约/抢占请求在本地单调时钟 `t` 发出，数据库按自身时钟写入过期时间（必不早于 `t`），且其他节点必须等待 `lease_seconds + grace_seconds` 后才可接管。持有者仅在 `now + renew_interval < t + lease_seconds` 期间认为租约安全，完全免疫主机间时钟偏移。
2. **Fail-Closed 主动停机**：无论数据库是否响应，一旦 `holds(provider)` 转为 `False`，`ChannelService` 立即停止该渠道传输。若数据库明确拒绝续约（`RenewOutcome.LOST`，说明被新 `epoch` 接管），传输立刻中止；若仅发生网络超时/异常（`RenewOutcome.UNCONFIRMED`），则继续沿本地截止时间倒计时并在下一周期重试。
3. **有界数据库超时**：所有仓储调用受限于 `operation_timeout = max(0.5, renew_interval / 2)`，防止慢查询阻塞续约超过安全窗口。
4. **最坏故障切换时间**：约为 `lease_seconds + grace_seconds + renew_interval`（默认配置下约 50 秒）；每轮监督还会通过 `observe_all()` 缓存所有同伴节点的租约视图，供 `get_status()` 与通知认领过滤器判断各渠道当前 Leader。

---

## 17.5 持久化定时任务调度器（`scheduler/`）

定时任务子系统由应用层调度服务 `backend/app/scheduler/service.py`、核心调度规则库 `backend/packages/harness/deerflow/scheduler/` 以及 REST API `backend/app/gateway/routers/scheduled_tasks.py` 组成，在 Web 端 `/workspace/scheduled-tasks` 提供全生命周期管理。

### 17.5.1 `SchedulerConfig` 全量配置参考

以下是 `backend/packages/harness/deerflow/config/scheduler_config.py` 中的精确字段与默认值：

```yaml
scheduler:
  enabled: false                    # 开启后台定时轮询；关闭时创建任务返回 409 scheduler_not_running
  tool_enabled: false               # 是否在交互对话中暴露 schedule_task / stop_scheduled_task 工具
  multi_instance: false             # 多 Pod 模式开关（启动期只读，须全集群协同重启）
  poll_interval_seconds: 5          # 轮询间隔（1–300s，默认 5s）
  lease_seconds: 120                # 调度执行租约时长（5–3600s，默认 120s）
  max_concurrent_runs: 3            # 全局同时 launching/running 的定时运行上限（1–32，默认 3）
  max_concurrent_runs_per_user: 2   # 单用户并发上限（0–32，默认 2；0 表示关闭单用户封顶）
  queue_timeout_seconds: 3600       # 排队超时阈值（60–604800s，默认 1 小时），超时记为 skipped
  min_once_delay_seconds: 60        # 一次性任务新定时距当前时间的最小延迟（1–86400s，默认 60s）
  recursion_limit: 1000             # 调度运行的 LangGraph 递归步数上限（派发时实时读取，上限受 AppConfig.max_recursion_limit 钳制）
```

### 17.5.2 `once`、`cron` 与 `interval` 调度与夏令时语义

调度器原生支持三类持久化触发方式，并针对跨时区与夏令时（DST）边界做了细致处理：

- **一次性任务（`once`）**：`schedule_spec.run_at` 保留秒及小数秒精度。带显式 UTC 偏移量的时间戳统一按 UTC 存储和返回；无偏移量的本地时间绑定在任务时区上（仅修改时区时保持相同挂钟时间）。表单与 API 拒绝落入夏令时“跳过小时”的新建本地时间；落入“重复小时”的本地时间默认取第一次出现。仅修改标题/提示词时保留原始触发时间与精度，即使已落入 `min_once_delay_seconds` 窗口内仍允许保存。
- **Cron 周期任务（`cron`）**：采用标准五段式语法（最长 256 字符），提供预检接口 `POST /api/scheduled-tasks/preview-cron`（需 `threads:read` 权限，返回未来 1–10 次 UTC `run_at` 与带偏移 `local_time`，不落库不预占资源）。遇到夏令时跳过时刻时自动顺延至当日偏移后时刻；若升级后某任务的时区从系统时区库中消失，调度器会自动暂停该任务并记录错误原因，绝不阻塞其他任务轮询。
- **固定间隔任务（`interval`）**：编辑或复制时保留已保存的间隔周期（包含运维放行的亚分钟级间隔），直到用户显式修改。

### 17.5.3 对话内调度工具与无人值守运行策略

同时开启 `scheduler.enabled: true` 与 `scheduler.tool_enabled: true` 后，交互式对话中的 Agent 可调用 `schedule_task` 执行创建、更新、列举、暂停、恢复、删除、保存运行备忘（每任务最多 10 条 × 500 字符）或弹出“立即试跑”卡片（自然语言本身不会直接触发试跑，须用户点击卡片按钮经鉴权端点触发）。

为了防止失控，系统施加了严格护栏：
1. **无人值守策略**：定时任务与手动试跑均不暴露 `ask_clarification` 工具；原生子 Agent 及恢复后的持久批任务均继承该非交互限制。
2. **工具创建配额**：每名所有者最多持有 **20 个**活跃的工具创建任务（含已暂停）；工具创建的亚小时级高频任务必须提供结束条件（`max_runs` 或 `end_at`）。
3. **目标评估与安全上限**：
   - `goal_objective`（单次运行目标，最多 9 轮 Agent 回合 + 每轮评估器核验，支持可披露的低风险可逆假设 `relied_on_assumption`）未达成时记为 `unmet`（区别于 `failed`）。**连续 3 次合格的自动 `unmet` 会自动暂停周期任务**（成功重置计数；手动试跑、中断、执行异常与评估器异常不计入也不重置）。
   - `stop_condition`（独立字段存储，不混入任务指令）：仅在单次运行启动时追加到提示词，满足后由运行中的 Agent 调用 `stop_scheduled_task` 并在终态落库时暂停计划。
   - `max_runs`（仅统计自动触发，不计手动试跑）与 `end_at` 优先级高于暂停请求；恢复已耗尽上限的任务返回 `409 limits_exhausted`，除非在 `POST /api/scheduled-tasks/{task_id}/resume` 请求体中同步续期。

### 17.5.4 每用户公平并发控制与执行期定义冻结

调度器将到期触发持久化为 `queued` 行（支持重启后保留），通过以下机制保证多租户公平性与语义一致性：

1. **双层并发封顶与按所有者轮询**：
   - 全局同时处于 `launching` 或 `running` 状态的定时运行数不得超过 `scheduler.max_concurrent_runs`（默认 3）；排队中的 `queued` 行不消耗该配额。
   - 单个任务所有者同时启动或运行的数量不得超过 `min(scheduler.max_concurrent_runs_per_user, scheduler.max_concurrent_runs)`（默认 2；设为 `0` 时取消单用户上限）。
   - 等待队列按**所有者轮转（owner by owner）**出队，即使单个用户堆积了大量到期任务，也绝不会饿死其他用户的任务。
   - 等待超过 `scheduler.queue_timeout_seconds` 的记录不会被启动、不占用公平队列槽位，最终标记为 `skipped`（历史文案：`"Skipped: it waited too long for a free slot"`）。
2. **执行期任务定义冻结**：只要任务存在处于 `queued`、`launching` 或 `running` 的实例，其提示词、复用线程与调度定义即被冻结，避免持久化实例静默读到中途修改的定义。暂停或删除任务会取消尚在 `queued` 的实例，但若存在 `launching`/`running` 实例则须待其终结后重试变更。
3. **历史按状态过滤分页**：`GET /api/scheduled-tasks/{task_id}/runs?status=failed&limit=50&offset=0` 支持在分页前按实例状态（`queued`、`launching`、`running`、`success`、`failed`、`skipped`、`interrupted`、`unmet`）精准过滤。

---

## 17.6 崩溃恢复、多实例协同与密钥脱敏主动推送

### 17.6.1 多实例部署约束与崩溃恢复

定时调度器默认仅支持单实例运行。若存在 `GATEWAY_WORKERS > 1` 或多 Pod 副本且开启了 `scheduler.enabled: true`，Gateway 会在启动阶段执行强校验——运维必须二选一：
- **单点调度**：仅在唯一一个 Gateway Pod 上启用 `scheduler.enabled: true`；
- **集群协同调度**：同时启用以下四项（均为启动期只读配置，变更须协同重启全部 Pod）：
  1. `scheduler.multi_instance: true`
  2. 共享 PostgreSQL 数据库
  3. `run_ownership.heartbeat_enabled: true`
  4. `run_events.backend: db`

在多实例模式下，`scheduler.max_concurrent_runs` 自动成为**集群级全局并发上限**（不随副本数倍增）。启动与周期恢复流程会：
- 保留同伴 Pod 仍持有有效心跳的活跃运行；
- 将过期的 `launching` 认领记录原子退回 `queued` 队列；
- 仅接管租约已过期的运行，并通过代际围栏阻断陈旧节点的延迟写入或误释放新认领槽位；
- 若某次运行的完成回调失败，下一轮调度轮询会直接根据持久化终态运行记录完成终结，而不会一直卡在 `running` 直到重启；
- 单条记录的存储/记账异常仅记日志并跳过，绝不阻断同一轮询周期内其余健康任务的派发。

### 17.6.2 事务性 Outbox 与主动 IM 通知

当 `channel_connections.enabled: true` 时，定时任务可将结果与生命周期变更主动推送给任务所有者已绑定且支持主动推送的 IM 应用（当前包括 **WeCom、Feishu/Lark、WeChat 私聊与 QQ 私聊**；任务表单还支持通过 **Also notify a group (optional)** 额外绑定一个已接入 Bot 的群组，支持 Feishu/WeCom/QQ）。

核心可靠性与隐私保障（源码见 `backend/app/scheduler/service.py` 与 `notification_delivery.py`）：

1. **同事务入队防重**：通知消息在记录运行终态的**同一个数据库事务**内写入持久化 Outbox，因此崩溃恢复或租约丢失后的重放绝不会向同一目标重复入队。
2. **单次运行单条优先级裁决**：每次运行实例对每个目标最多排队一条消息，按 `_NOTICE_PRIORITY` 严格择优合并：
   ```python
   # backend/app/scheduler/service.py
   _NOTICE_PRIORITY: tuple[str, ...] = (
       "task_stopped",   # 命中 stop_condition 被 Agent 暂停
       "task_paused",    # 连续 3 次 goal 未达标自动暂停
       "task_finished",  # 达到 max_runs 或 end_at 完结（一次性任务不重复报 finish）
       "run_failed",     # 运行失败
       "run_unmet",      # 目标未达成
       "run_completed",  # 运行成功
   )
   ```
   手动“立即试跑”、重启中断、启动失败与排队超时均保持静默不打扰。
3. **差异化退避与断连即弃**：渠道/传输层中断时暂停投递而不消耗重试次数（最长保留约 1 天）；平台侧拒绝则重试约 15 分钟后标记 `failed`；若用户在投递等待期间解绑了该 IM 身份或关闭了 **Settings → Notifications → IM notifications** 开关，待发记录会直接取消/丢弃，绝不向已解绑账号推送。
4. **独立自解释文案**：通知使用用户的 Web UI 语言（缺省回退 `channel_connections.notification_locale`），仅包含任务标题、状态说明、单行结果摘要（已自动剔除前置 `<think>` 推理标签）与 `"Open DeerFlow → Scheduled tasks for details."`，**刻意不包含内部 ID、时间戳或内网死链 URL**。

### 17.6.3 出站密钥脱敏引擎（`redact_egress_text`）

任何发往第三方 IM 平台的任务标题、停止条件与结果摘要，在离站前都会经过 `backend/app/scheduler/notification_text.py` 中的 `redact_egress_text()` 进行多阶段脱敏，将命中敏感片段替换为 `[redacted]`：

```python
# backend/app/scheduler/notification_text.py（脱敏流水线顺序）

def redact_egress_text(text: str) -> str:
    """在推送至外部 IM 平台前尽可能擦除潜在密钥。"""
    if not text:
        return text
    redacted = text
    # 1. 整块私钥最先匹配，防止后续行级规则破坏起始分隔符导致密钥体裸露
    for pattern in _EGRESS_BLOCK_PATTERNS:        # -----BEGIN ... PRIVATE KEY----- ... -----END ...-----
        redacted = pattern.sub("[redacted]", redacted)
    # 2. URL 嵌入凭据（如 postgres://user:pass@host -> postgres://[redacted]@host）
    redacted = _URL_USERINFO_RE.sub(_redact_url_userinfo, redacted)
    # 3. Digest 认证头与标准 Authorization 头（Bearer / Basic / Token）
    redacted = _DIGEST_HEADER_RE.sub(_redact_digest_header, redacted)
    redacted = _AUTH_HEADER_RE.sub(_redact_auth_header, redacted)
    # 4. Cookie 头整行值擦除（含分号分隔的全部键值对）
    redacted = _COOKIE_HEADER_RE.sub(_redact_cookie_header, redacted)
    # 5. 高置信度密钥形态与键值赋值
    #    AWS (AKIA/ASIA...), GitHub (ghp_/github_pat_...), Slack (xox...),
    #    OpenAI/通用 (sk-...), Google (AIza...), 以及 token/password/api_key/secret/signature=...
    for pattern in _EGRESS_SECRET_PATTERNS:
        ...
    return redacted
```

> **脱敏边界提示**：`Cookie` 与 `Authorization: Digest` 请求头由于包含多段键值对，匹配规则会替换至**行尾**（同行后续文本也会一并擦除）；该机制为尽力而为（best-effort）的最后一道防线，转发外部通知前仍应人工核对敏感上下文。

---

## 本章小结

1. **全出站零公网 IM 网关**：`backend/app/channels/` 通过声明式 `CHANNEL_DEFINITIONS` 统一托管 Telegram、Slack、Feishu/Lark、WeChat、WeCom、QQ、DingTalk、Buzz（及 Discord/GitHub）传输，借助 `MessageBus` 有界入站队列与固定工作池避免并发雪崩，并按适配器能力自动路由至流式或同步执行路径。
2. **严密的用户归属与安全隔离**：`channel_connections` 以 600 秒一次性绑定码与数据库部分唯一索引 `uq_channel_connection_active_identity` 实现无竞态单活跃所有者转移；附件流水线结合同名去重、`_cleanup` 能力回调与 `allowed_media_hosts` 白名单杜绝越权与覆盖。
3. **高可用多副本仲裁**：`channels.leader_lease` 基于 `channel_leases` 表与本地单调时钟 Fail-Closed 截止时间，保证多副本部署下每个 IM 渠道始终仅由单一 Leader 维持长连接。
4. **公平、持久、可恢复的定时调度**：`scheduler/` 支持 `once`/`cron`/`interval` 与完整夏令时语义，以 `max_concurrent_runs_per_user` 实现按用户轮转公平调度，结合执行期定义冻结、3 次 `unmet` 自动暂停与 `scheduler.multi_instance` 集群租约恢复保障生产可靠性。
5. **事务性脱敏主动推送**：定时结果与生命周期通知在终态同事务写入 Outbox，经 `_NOTICE_PRIORITY` 去重与 `redact_egress_text()` 多阶段密钥擦除后安全投递至已绑定的个人或群组 IM 渠道。

---

**导航**：上一章 [第十六章 · 全栈插件体系与 Capability Center](./16-plugins-capability-center.md) ｜ 下一章 [第十八章 · Computer Use 与智能浏览器控制](./18-computer-use-browser-control.md)
