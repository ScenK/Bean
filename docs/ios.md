# Bean iOS：设计方案（草案）

> 状态：待 owner 确认，尚未实现。文中的现状以 2026-12-25 的代码为准。

## 目标

手机上的 Bean 是**个人助手**。最重要的一条标准：在手机、桌面、Discord 私信里和 Bean 说话，
是**同一段对话**，每一端都看得到，Bean 都记得。

已定的取舍：

- 只给 owner 用，不做群聊、频道、成员和管理员。
- 原生 iOS（SwiftUI）。不做 Android 和网页版。
- 可以开 TCP 服务，前提是访问策略安全。

## 核心决定：手机是「第三个 owner 私信」，不是「第二个桌面 shell」

Bean 现在有两种客户端：

| | 桌面 shell（`remote.ts`） | owner 私信（Discord / Teams bot） |
|---|---|---|
| 同时在线 | 一个 core 只允许一个 shell，后来的会挤掉前一个 | 不占 shell 名额，可与桌面并存 |
| Home | 独占打开；整份 transcript 由桌面保存 | 直接读写共享的主对话日志（`chatops_turns` 的 `main`） |
| 断线 | 正在回复的 Bean turn 会被中止 | turn 在服务端跑完，不依赖客户端在线 |

手机会频繁切后台、断网，所以适合右边这种。Home 同步的底子也已经在这里：桌面和 owner 私信
共用 `main` 日志，桌面通过 `mainSince` 拉取私信里的新消息。

因此新增 `@bean/ios`（`packages/ios-server/`）：和 Discord、Teams bot 一样的独立 Node 进程，
由 host 启动和看管，复用 core 的 `chatops/bot.ts`。这样 Mac app 内的 core 和 headless 的
`bean-core` 都能用（`core.sock` 目前只有 `bean-core` 会监听）。

直接得到的能力：主对话历史、记忆、Seeds、提醒、sprout、delegate、live session、一次性确认卡片。
adapter 只需实现 `BotEffects` 和 `CardBuilders`，卡片输出为 JSON，由 app 原生渲染。

`core.sock` 的「No TCP」规则**不用改**。它保护的是完整的 shell 权限；手机走另一个入口，
能做的事少得多。

## Home 同步

### 现有日志为什么不够

`main` 是给模型看的历史，不是给人看的 transcript：

- 超过 60 条或 200 KB 就压缩成摘要，只留最近 20 条。手机离线久了会缺消息。
- 卡片在里面只是一行文字，没有按钮和状态。
- `mainSince` 只返回 Discord / Teams 的行，不含桌面说的话。

### 新增 `home_feed` 表

`bean.db` 里一张给人看的、可增量同步的表：

```
id        消息或卡片的固定 id
rev       全表递增；新增或修改都会得到新的 rev
kind      user | bean | post | card | status
surface   desktop | discord | teams | ios
body      显示用的 markdown，或卡片 JSON
at        时间
```

- **写入点有两个，按来源分工，避免重复**：
  - 桌面、Discord、Teams 的消息：主对话的每次追加都经过 `insertTurnSeq`，在同一事务里写 feed。
  - 手机上的消息：由 `@bean/ios` 的 `BotEffects` 写，因为错误提示、live session 输出、图片和卡片不一定进日志。
    `insertTurnSeq` 遇到 `ios` 的行就跳过。
  - 提醒和 Bean 主动发来的消息两边都可能写，用现有的 `post:<id>` 作 feed id 去重。
  - 压缩只删日志，不动 feed；摘要不写入。
- **显示内容**：日志里有给模型的包装（引用块、sprout 围栏等），写入前按 `mapSyncedTurn` 的方式清理。
- **修改**：卡片状态变化就更新该行并换新的 `rev`。
- **同步**：手机记住最后的 `rev`，每次只要 `rev > cursor` 的行。重复拉取无害。
- **保留**：90 天，和桌面聊天一致。首次配对时，用已保存的桌面 Home transcript 回填。

桌面 v1 不改存储方式，只需让 `mainSince` 认识 `ios`。手机说的话会像现在的私信一样出现在 Home，
标注「via iPhone」。

### 发送

- 每条消息由手机生成 UUID，服务端去重。断网重发不会让 Bean 回答两次。
- 服务端先落库、回 ack，再跑 turn。锁屏或断线不影响回复。
- Bean 的回复目前是整段返回，不是流式的。v1 显示「正在思考」，live session 的输出则持续更新。

### 实时更新

- 前台：WebSocket。桌面和 bot 在别的进程写库，所以在有手机连接时轮询 SQLite 的
  `PRAGMA data_version`（约每秒一次），有变化才查 feed。
- 后台：靠推送；回到前台后按 `rev` 补齐。

### v1 的边界：卡片只能在发起的那一端确认

待确认的卡片存在各自进程的内存里，10 分钟过期。手机发起的卡片在手机上确认；桌面发起的卡片在手机上
只显示为只读记录。跨设备确认需要把卡片存储移进 `bean.db`，留到 v2。

## 连接与安全

现状更正：只有 Teams bot 真正监听 TCP 端口；Discord bot 是主动连出去的。所以 Teams 是这里的先例，
但它靠微软签发的 token 验证请求，手机需要我们自己的验证。

能给 Bean 发消息的人就能让它在你的电脑上跑 agent，所以按「拿到就等于拿到电脑」来设防：

1. **网络**：服务只监听 `127.0.0.1`，由 `tailscale serve` 提供 tailnet 内的 HTTPS。不支持公网暴露。
2. **配对**：桌面设置页或 `bean-core pair-ios` 显示二维码，内含地址和一次性配对码（5 分钟有效，
   限制尝试次数）。
3. **设备凭证**：配对后发一个 256 位随机 token。手机存 Keychain，仅本机可用；服务端只存哈希。
   每台设备可单独撤销，撤销会立即断开连接。
4. **操作白名单，默认拒绝**：同步、发消息、点卡片、停止任务、上传图片、登记推送。没有配置、API key、
   项目路径、终端或文件读取。
5. **输入限制**：先验证再读 body；限制大小、并发和频率；图片只收 PNG / JPEG / WebP，由手机转换 HEIC。

实现前按 `.memory/convention-new-external-surface.md` 再过一遍。

## 推送

core 直接连 APNs，不经过我们的服务器。只推四种：Bean 的回复（app 不在前台时）、提醒、Bean 主动发来的
消息、等待确认或已结束的任务。

- 推送会经过 Apple，所以默认只写「Bean 有新消息」，不带正文。可在设置里打开预览。
- Home 消息现在会复制到所有可达的 owner 私信。手机推送启用后，Discord 那份改为静音，避免响两次。
- 需要付费的 Apple Developer 账号。APNs key 放在 core 机器上，所以这个方案只适合自用和 TestFlight；
  以后公开上架，要另做一个推送中转。

## App

代码放 `apps/ios/`，在 pnpm workspace 之外。iPhone 和 iPad 用同一个 target；v1 的 iPad 只做自适应宽度。

| v1 做 | v1 不做 |
|---|---|
| Home 对话，长消息完整显示 | 群聊和频道 |
| 真正的表格（可横向滚动）和代码块 | 其他桌面聊天的列表 |
| 引用整条或选中的一段 | sprout 编辑、设置、笔记管理 |
| 确认卡片，长指令可编辑 | 终端 |
| delegate 进度、停止、结果 | 跨设备确认卡片 |
| 图片、推送 | 语音、小组件、Siri |
| 离线阅读，联网后补发 | iPad 分栏 |

最初的三个痛点：表格用原生表格；卡片没有平台字数限制；引用带的是 feed id 和选中的原文，服务端取整条
消息，不再有「被切成几段」的问题。

## 实施顺序

每一步都能单独验证和合并。

1. **Feed**：`home_feed`、写入、回填。测试：桌面和 Discord 的消息都进 feed；压缩后不丢；重复写入不重复。
2. **服务端**：`@bean/ios`、配对、验证、同步、发消息；把 `ios` 加进各处 surface 类型和 `mainSince`。
   用命令行测试客户端验收：发一条，桌面 Home 能看到；断线期间的回复能补齐。
3. **App 基础版**：配对、Home、markdown 和表格、引用、离线缓存。**到这里已经可以日常使用。**
4. **卡片和任务**：确认、编辑、进度、停止。
5. **推送和图片**。

第 1、2 步可以在 Linux 上开发和测试。第 3 步起需要 Mac 和 Xcode；CI 用 macOS runner 编译和跑单元测试。

## 主要风险

- **surface 类型散落各处**：`"discord" | "teams"` 在源码里出现 45 处，有些逻辑还默认「另一个 bot」
  只有一个（如跨私信镜像）。第 2 步要逐处判断，不能只改类型。
- **core 所在电脑睡眠时手机连不上**。app 要明确显示离线，并保留未发送的消息。长期在线建议用 `bean-core`。
- **两端同时发消息**：两个 turn 可能互相看不到对方刚说的话。Discord 和桌面之间今天就是这样，v1 接受。
- **主对话切换**：手机依赖 `main` 日志已启用（`mainCutover`）；未启用时拒绝配对并说明原因。

## 待确认

1. 手机和 core 机器都装 Tailscale，可以吗？（方案按「可以」写）
2. 有没有付费 Apple Developer 账号？没有的话第 1–4 步照做，推送暂缓。
3. v1 不做跨设备确认卡片，可以接受吗？
