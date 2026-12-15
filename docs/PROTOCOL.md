# Bookmark Sync — 协议规范 v1

本机同步的总线契约。**所有实现必须严格遵循本文件**，改动需同步更新版本号。

## 0. 为什么需要一个本机桥

三个浏览器彼此完全隔离，扩展之间无法直接通信。要"本机同步、不需要服务器"，只有两条路：

1. **Native Messaging**：每个浏览器注册一个本地可执行程序。缺点是三套安装注册流程（Chrome 注册表 / Edge 注册表 / Firefox JSON），且每次通信都要拉起进程。
2. **本机回环 WebSocket 桥**（本方案）：一个零依赖 Node 守护进程监听 `ws://127.0.0.1:8787`，三个扩展各自连上去。

方案 2 的数据**从不离开本机**（只走 loopback，不监听公网地址），没有账号、没有云端、没有第三方。
比方案 1 少一半安装步骤，且能在三个浏览器之间做真正的多路合并。

## 1. 传输层

- 地址：`ws://127.0.0.1:8787`（端口可用 `--port` 覆盖）
- 子协议：`bookmark-sync.v1`
- 帧：JSON 文本帧，UTF-8
- 桥**只监听 127.0.0.1**，绝不监听 `0.0.0.0`
- 每个连接在握手后立即发送 `hello`，桥回 `welcome`

## 2. 消息信封

```json
{ "t": "<type>", "id": "<可选，请求 id>", ...payload }
```

`t` 是消息类型。带 `id` 的消息是请求，对端必须以同 `id` 回 `ack` 或 `error`。

## 3. 消息类型

### 3.1 客户端 → 桥

| t | 载荷 | 说明 |
|---|---|---|
| `hello` | `{clientId, clientName, browser, version, protocol}` | 连接后第一条。`clientId` 必须持久化且全局唯一（每浏览器一个）。 |
| `snapshot` | `{nodes:[Node], baseRev}` | 客户端全量视图。桥用于首次对齐与漂移修复。`baseRev` 是客户端上次看到的 `rev`。 |
| `push` | `{ops:[Node]}` | 增量变更（新增/改/删都用一个 Node 表示，删除靠 `deleted:true`）。 |
| `ping` | `{}` | 心跳，30s 一次。 |

### 3.2 桥 → 客户端

| t | 载荷 | 说明 |
|---|---|---|
| `welcome` | `{rev, serverTime, peers:[Peer], protocol}` | 握手应答。`rev` 为当前全局版本号。 |
| `sync` | `{rev, upserts:[Node], deletes:[string]}` | 要求客户端把本地状态调整到 `rev`。 |
| `ack` | `{id, rev}` | 确认收到请求。 |
| `peers` | `{peers:[Peer]}` | 在线客户端变化时广播。 |
| `error` | `{id?, code, message}` | 错误。 |

`Peer` = `{clientId, clientName, browser, lastSeen}`。

## 4. Node 记录

单个书签或文件夹。**所有字段必须存在**。

```json
{
  "id": "8f14e45fceea167a5a36dedd4bea2543",
  "kind": "node",
  "role": null,
  "type": "bookmark",
  "parentId": "root:toolbar",
  "title": "Example",
  "url": "https://example.com/",
  "pos": 1.5,
  "mtime": 1764740000123,
  "client": "chrome-work",
  "deleted": false
}
```

| 字段 | 类型 | 约束 |
|---|---|---|
| `id` | string | 32 位小写 hex，全局唯一，**跨浏览器稳定** |
| `kind` | `"node"` \| `"root"` | 普通节点为 `node` |
| `role` | string \| null | 仅 root 使用 |
| `type` | `"bookmark"` \| `"folder"` | |
| `parentId` | string | 父级 `id`，或 `root:<role>` |
| `title` | string | 可为空串 |
| `url` | string \| null | `type=bookmark` 时必填且非空 |
| `pos` | number | 同级排序位，用浮点插值 |
| `mtime` | number | 毫秒时间戳，**最后一次修改时刻** |
| `client` | string | 写入者 `clientId`，用于 LWW 平局裁决 |
| `deleted` | boolean | 软删除墓碑 |

### 4.1 逻辑根

各浏览器的根结构不同，统一映射到四个**逻辑根**：

| role | Chrome / Edge | Firefox |
|---|---|---|
| `toolbar` | `"1"` (Bookmarks Bar) | `"toolbar_____"` |
| `other` | `"2"` (Other Bookmarks) | `"unfiled_____"` |
| `menu` | 无（映射到 other） | `"menu________"` |
| `mobile` | 无（映射到 other） | `"mobile______"` |

根节点的 `id` 固定为 `root:<role>`。**根记录永不同步**，由每个客户端按上表本地解析。

> 浏览器缺失某个逻辑根时（例如 Chrome 没有 `menu`），该 role 下的内容落到 `other`。

## 5. 合并规则

桥持有**唯一权威状态**。客户端只做两件事：上报自己的变更、应用桥下发的差异。

### 5.1 裁决

```
wins(a, b):
  a.mtime > b.mtime                        → true
  a.mtime < b.mtime                        → false
  a.mtime == b.mtime && a.client > b.client → true   // 确定性平局裁决
  否则 false
```

### 5.2 规则

1. 未知 `id` 的节点直接插入。
2. 已知 `id` 且 `wins(incoming, current)` 则覆盖，否则丢弃。
3. 内容完全相同的更新**只推进 mtime/client**，不产生广播（避免回声风暴）。
4. `deleted:true` 是墓碑，参与同一套裁决；墓碑保留 30 天后再物理清理。
5. 拒绝会形成环的写入（`parentId` 是自己的后代）。
6. 拒绝 `type=bookmark` 但 `url` 为空、或 `kind=node` 但 `parentId` 为空的记录。

### 5.3 删除语义

删除一个文件夹 = 该文件夹及其**整个子树**全部打墓碑，同一个 `mtime`/`client` 戳。
客户端本地删除时必须走同一逻辑（浏览器删除文件夹时本身也会连带删除子项，需对齐）。

### 5.4 排序

同父节点按 `pos` 升序。新建时取前后邻居的中点：`pos = (prev + next) / 2`。
两端开口时 `prev ± 1`。若相邻距离 < 1e-6，客户端触发**重排**（同父下按当前顺序重新赋 `0,1,2,...`）并推送。

## 6. 客户端状态机

```
DISCONNECTED --connect--> CONNECTED --hello/welcome--> SYNCING
SYNCING --收到 sync--> 应用差异 --> IDLE
IDLE --本地 bookmark 事件--> 攒批(2s) --> push --> 回 IDLE
```

- **回环抑制**：应用远端差异时必须加锁，期间本地变更事件不上报，否则会无限回声。
- **首次连接**：客户端先发 `snapshot`（本地全量），桥合并后回 `sync` 全量差异。
- **断线重连**：指数退避，1s → 30s 上限。重连后重新 `hello` + `snapshot`。
- **离线写入**：断线期间的本地变更照常记录，重连时以 `push` 补发。

## 7. 身份

- Chrome/Edge：`chrome.storage.local` 里持久化 `clientId`；同步 ID 存 `chrome.storage.local` 的 `idMap`（浏览器原生 id ↔ 同步 id）。
- Firefox：同上，用 `browser.storage.local`。
- 桥的状态存在 `~/.bookmark-sync/state.json`，原子写入（先写 `.tmp` 再 rename）。

## 8. 版本

`protocol: 1`。桥与客户端 `protocol` 不匹配时，桥回 `error{code:"protocol"}` 并断开。
