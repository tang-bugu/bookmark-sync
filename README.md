# Bookmark Sync (Local)

跨浏览器书签同步，**完全在本机进行**。Chrome、Edge、Firefox 三个浏览器共用同一份书签，
没有账号、没有云端、没有注册，数据不出这台电脑。

```
┌────────────┐   ws://127.0.0.1:8787   ┌────────────┐
│  Chrome    │◄───────────────────────►│            │
└────────────┘                         │  本机桥    │      ~/.bookmark-sync/state.json
┌────────────┐                         │  (Node)    │◄──── 唯一的数据落地位置
│  Edge      │◄───────────────────────►│            │
└────────────┘                         │            │
┌────────────┐                         │            │
│  Firefox   │◄───────────────────────►│            │
└────────────┘                         └────────────┘
```

三个浏览器插件都只是客户端，彼此不直接通信。中间那个"本机桥"是一个零依赖的 Node 进程，
只监听 `127.0.0.1`（回环地址），局域网内其他机器连不上，也不做任何外发请求。

---

## 为什么不用 Native Messaging

常见做法是给每个浏览器注册一个 Native Messaging host，但那意味着：

- 三个浏览器 × 各自的注册方式（Chrome/Edge 改注册表，Firefox 写 JSON + 白名单）
- 每次装新浏览器都要重跑一遍安装脚本，路径写死、升级易碎
- Windows 上还要处理注册表权限和 32/64 位差异

这里改成**一个本地 WebSocket 服务 + 三个普通插件**：插件只需要放开 `connect-src ws://127.0.0.1:*`，
安装就是"加载已解压的扩展程序"，卸载就是删掉文件夹。代价是要手动起一个 `npm start` 的进程——
我们认为这个代价远小于三套安装器。

---

## 快速开始

### 1. 启动本机桥

需要 Node.js ≥ 18。

```bash
cd bookmark-sync
npm start
```

看到 `listening on ws://127.0.0.1:8787` 即就绪。**这个窗口要保持开着**，关掉就停止同步
（已经同步过的书签不受影响，只是暂停）。

### 2. 打包插件

```bash
npm run pack
```

生成三个可直接加载的目录：

| 目录 | 用于 | 清单版本 |
| --- | --- | --- |
| `dist/chrome` | Chrome | MV3 |
| `dist/edge` | Microsoft Edge | MV3 |
| `dist/firefox` | Firefox | MV2 |

### 3. 加载插件

**Chrome** — 地址栏输入 `chrome://extensions`，打开右上角「开发者模式」，
点「加载已解压的扩展程序」，选 `dist/chrome`。

**Edge** — 地址栏输入 `edge://extensions`，打开左下角「开发人员模式」，
点「加载解压缩的扩展」，选 `dist/edge`。

**Firefox** — 地址栏输入 `about:debugging#/runtime/this-firefox`，
点「临时载入附加组件」，选 `dist/firefox/manifest.json`。

> Firefox 的临时载入在重启后失效。要长期使用，需要用 `web-ext sign` 自签名，
> 或在 `about:config` 里把 `xpinstall.signatures.required` 设为 `false`（仅限 Nightly/ESR）。

三个浏览器都装好后，随便在哪个浏览器加一条书签，另一个浏览器约 1 秒内出现。

---

## 同步规则

| 场景 | 行为 |
| --- | --- |
| 新增 / 修改 / 移动 | 约 1 秒内推送到其他浏览器 |
| 删除 | 转成墓碑记录，30 天后清理，防止被其他浏览器推回来 |
| 两边同时改同一条 | 按最后修改时间（LWW）决胜；时间戳相同则按客户端 ID，结果**确定**且三个浏览器一致 |
| 排序 | 只在新建时参考对方的顺序；之后各自按本地顺序，避免来回抖动 |

### 根目录怎么对应

浏览器内部的根目录 id 各不相同，插件用「逻辑角色」做映射：

| 角色 | Chrome / Edge | Firefox |
| --- | --- | --- |
| `toolbar` | 书签栏 | 书签工具栏 |
| `other` | 其他书签 | 其他书签 |
| `menu` | — | 书签菜单 |
| `mobile` | 移动设备书签（若存在） | 移动书签 |

某个浏览器没有的角色会**降级到最接近的角色**（见 `ROLE_FALLBACK`）：Firefox 的「书签菜单」
在 Chrome 里落到「其他书签」，Chrome 的「移动设备书签」在 Firefox 里落到「其他书签」。

---

## 数据在哪

| 内容 | 位置 |
| --- | --- |
| 权威状态 | `%USERPROFILE%\.bookmark-sync\state.json` |
| 日志 | 同目录 `bridge.log` |
| 插件内的映射表 | 各浏览器的 `storage.local`（syncId ↔ 原生书签 id） |

`state.json` 是普通 JSON，可以直接备份或拷贝到另一台机器实现**手动**迁移。
删掉它等于重置同步基线，下次连接时会以当前浏览器内容重新协商。

> 注意：插件从不使用 `storage.sync`，因为那是浏览器厂商的云同步，与本项目的"不出本机"前提冲突。

---

## 配置

插件弹窗或设置页里可以改本机桥地址，默认 `ws://127.0.0.1:8787`。
改了端口的话，三个浏览器都要改，并且本机桥也要用同样的端口启动：

```bash
node bridge/cli.js start --port 9000
```

---

## 故障排查

| 现象 | 原因 / 处理 |
| --- | --- |
| 弹窗显示「未连接」 | 本机桥没起。跑 `npm start`，然后点「立即同步」 |
| 只有部分书签发过来 | 检查该书签是否在某个角色缺失的根目录下；看桥日志有没有 `orphan` |
| 改了没反应 | MV3 的 Service Worker 会被回收，插件靠 `chrome.alarms` 每 30 秒唤醒重连。等一会儿或点「立即同步」 |
| 书签重复出现 | 说明 `create()` 没返回原生 id，检查 `docs/PLATFORM.md` 的适配器契约 |
| 端口被占用 | `node bridge/cli.js status` 查状态，或换 `--port` |

日志在 `%USERPROFILE%\.bookmark-sync\bridge.log`；插件侧日志在各浏览器的扩展管理页
「检查视图 → Service Worker / 背景页」的控制台。

---

## 开发

```bash
npm test      # 全部测试：单元 + 端到端（node --test，无依赖）
npm run pack  # 重新打包 dist/
```

`test/` 里有两类测试：

- **单元测试**（`merge-core.test.js`、`identity.test.js` 及 `test/*.test.mjs`）——把生产源码字节放进
  `vm` 里跑，断言合并规则、身份归一、墓碑、几何位置等纯逻辑。
- **端到端测试**（`e2e.test.mjs`）——真的起一个桥（`port: 0` 随机端口 + 临时状态文件），
  真的用 `sync-client.js` 连上去，模拟两三个浏览器的书签树，验证「新增会传播」「删除会传播且不复活」
  「三个浏览器有同一批书签时不会变成三份」这类用户可见行为。
- **加载测试**（`load.test.mjs`）——用最小的假 `chrome`/`browser` 全局变量，把 `boot.js` 和两个
  `platform.js` 真的执行一遍，断言 `__BSBoot` 接口、keepalive 闹钟、消息处理和三端适配器契约都在。

三类都要有，原因都是踩过的坑：单元测试全绿的时候，产品曾经连一个书签都同步不了（缺 export、
`readLocal()` 返回空树、广播早于首次快照），这些只有走真实 socket 才暴露；而 `boot.js` 里少一个
`)` 曾经让三个浏览器全部装不上，因为没有任何测试会去加载它。所以 `scripts/build.js` 现在还会对
`dist/` 里每个 `.js` 做一次 `vm.Script` 解析校验，打包出不能解析的文件就直接失败。

### 目录结构

```
bookmark-sync/
├── bridge/                 本机桥（Node，零依赖）
│   ├── cli.js              start / status / export / import / reset
│   ├── ws-server.js        手写 RFC 6455 帧收发（只用 node:net + node:crypto）
│   ├── bridge.js           连接管理、快照、push、广播、peers
│   ├── store.js            状态、原子写、身份归一（resolveIdentities）
│   └── load-core.js        在 Node 里加载 shared/ 的经典脚本
├── extension/src/
│   ├── shared/
│   │   ├── merge-core.js   LWW 树合并引擎（三端 + Node 测试共用同一份源码）
│   │   ├── protocol.js     线协议编解码
│   │   ├── sync-client.js  同步状态机（连接、diff、应用远端）
│   │   ├── boot.js         生命周期、MV3 keepalive、message API
│   │   └── ui/             弹窗与设置页
│   ├── chromium/           manifest.json (MV3) + platform.js + background.js
│   └── firefox/            manifest.json (MV2) + platform.js
├── scripts/
│   ├── build.js            打包 dist/{chrome,edge,firefox}
│   ├── icons.js            纯 Node 生成 PNG 图标
│   └── smoke.js            最小加载自检
├── test/                   单元 + 端到端测试
└── docs/
    ├── PROTOCOL.md         线协议 v1 规范
    ├── PLATFORM.md         适配器契约
    └── INSTALL.md          安装细节与常见问题
```

共享源码刻意写成**经典脚本**（挂 `globalThis.__BS` 之类的全局），不是 ES module。
原因是同一份字节要能跑在 MV3 service worker（`importScripts`）、Firefox MV2 背景页
（`background.scripts` 顺序执行）和 Node 测试（`vm` 里直接跑）三个环境里，编译步骤越少越好。

---

## 安全边界

- 桥只 bind 回环地址；代码里没有监听 `0.0.0.0` 的分支。
- 不发起任何出站请求（无遥测、无更新检查、无字体）。
- 插件 `host_permissions` 为空，只申请 `bookmarks` / `storage` / `alarms`。
- CSP 限定 `connect-src` 为 `ws://127.0.0.1:*` 与 `ws://localhost:*`。
- 由于监听在回环，任何**本机进程**都能连上来读写书签状态——这是本机同步的固有边界，
  没有跨机器的攻击面，但也别把敏感信息（比如带 token 的链接）当站点标题存。

---

## 已知限制

- 书签**图标（favicon）不同步**。各浏览器的图标缓存格式互不兼容，硬搬会污染数据库。
- Firefox 容器标签页（container tab）与书签的关联不会跨浏览器保留。
- 没有"仅同步某些文件夹"的白名单功能，所有角色根目录下的内容都会同步。
- 冲突按行级 LWW 解决，不做三方合并——同一个文件夹两边各加了子项都能保住，
  但同一个书签两边改了不同字段时只保留胜出方。
