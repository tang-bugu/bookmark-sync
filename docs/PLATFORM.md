# 平台适配器契约

`extension/src/shared/sync-client.js` 里所有跟浏览器相关的调用，都通过一个**平台适配器**对象完成。
Chrome/Edge 与 Firefox 各实现一份，共享引擎一行都不用改。

适配器文件必须是**经典脚本**（无 `import`/`export`），挂到全局 `__BSPlatform` 上。

## 接口

```js
self.__BSPlatform = {
  name: 'chrome',        // 显示名
  browser: 'chrome',     // chrome | edge | firefox

  init(),                                  // 每次启动调用一次，做本地恢复
  roots(),                                 // => {toolbar, other, menu, mobile}
  listTree(),                              // => [TreeRow]
  create({parentNativeId, type, title, url, index}),  // => nativeId
  update(nativeId, {title, url}),          // 局部更新，字段缺省表示不改
  move(nativeId, parentNativeId),          // 改父级
  remove(nativeId),                        // 删节点（文件夹会连带子树）
  onChanged(cb),                           // 注册变更回调，cb 无参
  storageGet(keys),                        // => Promise<object>
  storageSet(obj)                          // => Promise<void>
};
```

除 `init/roots/onChanged` 外**全部返回 Promise**。所有失败应抛出，由引擎记录后继续。

## TreeRow

```js
{
  nativeId: '12',            // 浏览器自己的 id，字符串
  parentNativeId: '1',       // 父 id；根的父为 null 或 undefined
  type: 'bookmark'|'folder',
  title: 'Example',
  url: 'https://example.com/',  // folder 时为 null
  index: 3                  // 在同级中的位置，从 0 开始
}
```

`listTree()` 必须返回**整棵可达树**（三个逻辑根下的所有节点），并且**不含根自身**。
引擎自己会从 `roots()` 出发做 BFS，因此行与行之间的顺序不重要，但每行必须齐全。

## roots()

返回本浏览器实际拥有的逻辑根到原生 id 的映射：

```js
// Chrome / Edge
{ toolbar: '1', other: '2' }
// Firefox
{ toolbar: 'toolbar_____', other: 'unfiled_____',
  menu: 'menu________', mobile: 'mobile______' }
```

缺失的 role **不要**填假值，直接不写 key 或写 `null`。引擎会用
`ROLE_FALLBACK`（`menu→other`, `mobile→other`, `toolbar→other`, `other→toolbar`）
把缺失 role 下的内容挂到本浏览器有的根上。

## onChanged

只需在**任意**本地书签变动后调用一次 `cb()`，不需要传变更详情。
引擎不做事件级增量，而是 debounce 400ms 后重新 diff 整棵树，这样能天然吸收
"移动被拆成 remove+create"、"重排引发 index 全变"等各浏览器语义差异。

**不需要**在应用远端变更时抑制回调：引擎有 `applying` 锁，会在锁内忽略回调。

## create 的返回值很关键

`create()` 必须返回新节点的原生 id（Chrome 是 string，Firefox 是 string，注意别返回数字）。
引擎立刻用它建立 `syncId ↔ nativeId` 映射；返回空值会导致该节点在下次 diff 时被当成"本地新增"再推一遍，形成重复。

## 各自实现要点

### Chrome / Edge（MV3）

- API 在 `chrome.bookmarks`，MV3 service worker 里全部是 Promise 风格（回调风格已被弃用但兼容）。
- 根 id 固定：`"1"` = Bookmarks Bar，`"2"` = Other Bookmarks，`"3"` = Mobile Bookmarks（部分版本不存在）。
  **不要**假设 `"3"` 存在，用 `getTree()` 探测。
- 没有 `menu` 概念。Firefox 的 `menu` 内容靠 `ROLE_FALLBACK` 落到 `other`。
- `move()` 用 `chrome.bookmarks.move(id, {parentId})`。
- `create({index})` 里 `index` 必须是整数，`undefined` 就别传。
- 变更事件：`onCreated/onRemoved/onChanged/onMoved` 四个都要挂。

### Firefox（MV2）

- API 在 `browser.bookmarks`，**原生 Promise**，不需要 promisify。
- 根 id 是魔法字符串：`toolbar_____` / `unfiled_____` / `menu________` / `mobile______`。
- `menu` 是真实存在的根，Firefox 的"书签菜单"就是这个。
- 变更事件统一为 `browser.bookmarks.onChanged(type, id, info)`，`type` 是
  `"created"|"removed"|"changed"|"moved"|"childrenReordered"`，挂一个就够。
- MV2 用 `background.scripts`（后台页），不是 service worker，全局变量在页面生命周期内持续存在。

## 存储

- 存档：`idMap` → `{ "<syncId>": "<nativeId>" }`
- 存档：`clientId` → 32 位 hex，首次生成后永不变
- Chrome/Edge 用 `chrome.storage.local`，Firefox 用 `browser.storage.local`
- **不要**用 `storage.sync`——那会走浏览器厂商的云，违背"本机同步"的前提。

## 桥地址

默认 `ws://127.0.0.1:8787`，存在 `chrome.storage.local` 的 `bridgeUrl` 键里，可在选项页改。
