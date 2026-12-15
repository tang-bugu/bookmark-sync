# 安装指南

本文给出三个浏览器的完整安装步骤、验证方法和常见问题。
概览见 [README](../README.md)。

---

## 前置条件

- Node.js **18 或更高**（`node -v` 检查）。本机桥不用任何 npm 依赖，因此**不需要** `npm install`。
- 三个浏览器装在**同一台机器**上。跨机器同步不在本项目范围内（可以把 `state.json`
  手动拷走，见下文「迁移」）。

---

## 第一步：启动本机桥

```bash
cd bookmark-sync
npm start
```

等价于 `node bridge/cli.js start`。期望输出：

```
bookmark-sync bridge listening on ws://127.0.0.1:8787
state: C:\Users\<你>\.bookmark-sync\state.json
```

**保持这个终端窗口开着。** 关掉 = 暂停同步。要让它开机自启见文末。

检查运行状态（另开一个终端）：

```bash
node bridge/cli.js status
```

端口冲突时换一个，三个浏览器也要同步改：

```bash
node bridge/cli.js start --port 9000
```

---

## 第二步：打包插件

```bash
npm run pack
```

产物：

```
dist/chrome/     ← Chrome
dist/edge/       ← Edge
dist/firefox/    ← Firefox
```

打包脚本会校验 manifest 里引用的每一个文件都存在，缺文件直接报错而不是产出一个装不上的包。

---

## 第三步：按浏览器安装

### Chrome

1. 地址栏打开 `chrome://extensions`
2. 右上角打开 **开发者模式**
3. 点 **加载已解压的扩展程序**
4. 选择 `dist/chrome` 文件夹
5. 记下卡片上显示的 **ID**（应由固定密钥推导为 `pjadjikjnoaonehkdakocbmlpffhgmee`）

### Microsoft Edge

1. 地址栏打开 `edge://extensions`
2. 左下角打开 **开发人员模式**
3. 点 **加载解压缩的扩展**
4. 选择 `dist/edge` 文件夹

Edge 和 Chrome 用同一套 MV3 代码，`dist/edge` 只是改了显示名，方便你在扩展列表里区分。

### Firefox

**临时载入（适合试用，重启后失效）**

1. 地址栏打开 `about:debugging#/runtime/this-firefox`
2. 点 **临时载入附加组件…**
3. 选择 `dist/firefox/manifest.json`（注意是**文件**，不是文件夹）

**长期安装**

Firefox 正式版强制签名。三条路：

| 方式 | 说明 |
| --- | --- |
| `web-ext sign` 自签名 | `npx web-ext sign --source-dir dist/firefox --api-key ... --api-secret ...`，需要 AMO 账号，自签名包只能在本机装 |
| Developer Edition / Nightly + 关闭签名检查 | `about:config` → `xpinstall.signatures.required` → `false`，然后从 `about:addons` 的齿轮菜单「从文件安装附加组件」选打包好的 `.zip` |
| 一直用临时载入 | 每次重启浏览器重新载入一次，30 秒的事 |

---

## 第四步：验证

1. 三个浏览器都点一下工具栏的插件图标，弹窗状态应为 **已连接，空闲**。
   「已连接浏览器」里应能看到另外两个。
2. 在 Chrome 里加一条书签（随便一个网页，Ctrl+D）。
3. 切到 Firefox，**约 1 秒内**该条应出现在书签工具栏。
4. 在 Firefox 里把这条书签改名，回 Chrome 看是否同步。
5. 在 Edge 里删掉它，看另外两个是否消失。

五步都过，同步链路就是通的。

### 快速自检清单

| 检查项 | 期望 |
| --- | --- |
| 桥进程 | `npm start` 输出 `listening on ws://127.0.0.1:8787` |
| `node bridge/cli.js status` | 列出已连接的客户端，数量 = 你开的浏览器数 |
| 弹窗状态点 | 绿色（空闲）/ 橙色（同步中）/ 红色（未连接） |
| `%USERPROFILE%\.bookmark-sync\state.json` | 存在，且 `nodes` 数量与书签总数接近 |

---

## 故障排查

**弹窗一直是「未连接」**

- 桥没起 → `npm start`
- 端口不一致 → 设置页里核对地址，默认 `ws://127.0.0.1:8787`
- 浏览器控制台报 CSP 错误 → 确认 `manifest.json` 里 `connect-src` 含 `ws://127.0.0.1:*`

**只有 Chrome → Firefox 单向通**

- 看桥日志：`type bridge.log`（Windows）
- 通常是 Firefox 的某个根目录角色缺失，节点变 orphan。日志里搜 `orphan`。

**书签重复**

- 说明 `create()` 没把原生 id 返回给引擎，引擎以为没建成，下一轮又推一次。
- 处理：清掉 `state.json` 和插件存储里的 `idMap` 后重新同步；并按
  [PLATFORM.md](PLATFORM.md) 检查适配器。

**删掉的书签又回来了**

- 墓碑被清了但原生记录还在，或某个浏览器离线时把旧状态推回来了。
- 看 `state.json` 里该 syncId 是否还有 `deleted: true` 与未过期的 `mtime`。

**改了端口后某个浏览器不同步**

- 三个浏览器的设置页都要改成新端口；桥也要用 `--port` 起在同一个端口。

---

## 让桥开机自启（可选）

### Windows — 任务计划程序

1. 打开「任务计划程序」→「创建任务」
2. 常规：勾选「不管用户是否登录都要运行」或「只在用户登录时运行」（推荐后者）
3. 触发器：新建 →「登录时」
4. 操作：新建 → 程序填 `node.exe` 的完整路径，参数填
   `"C:\01Code\01 ws\dsh\bookmark-sync\bridge\cli.js" start`，起始于填
   `C:\01Code\01 ws\dsh\bookmark-sync`
5. 设置：勾选「如果任务失败，每隔 1 分钟重启一次」

### macOS / Linux — 用户级 systemd

`~/.config/systemd/user/bookmark-sync.service`：

```ini
[Unit]
Description=Bookmark Sync local bridge
After=network.target

[Service]
ExecStart=/usr/bin/node /path/to/bookmark-sync/bridge/cli.js start
Restart=on-failure

[Install]
WantedBy=default.target
```

然后 `systemctl --user enable --now bookmark-sync`。

---

## 迁移到另一台机器

同步状态是单个 JSON 文件：

```bash
# 旧机器
copy %USERPROFILE%\.bookmark-sync\state.json D:\backup\

# 新机器：先装插件、起桥，再把这一个文件放回去
```

放回去之后重启桥，新机器上的浏览器会按该状态补齐书签。
注意 `clientId` 存在各浏览器的 `storage.local` 里，**不会**跟着 `state.json` 走——
在新机器上会被视为新客户端，这不影响正确性。

---

## 卸载

1. 三个浏览器里各删掉插件
2. 停掉桥进程
3. 删掉 `%USERPROFILE%\.bookmark-sync\`（含 `state.json` 与 `bridge.log`）
4. 删掉项目目录

浏览器里已同步的书签**不会**被删除——插件从不清理本地书签，只增改。
