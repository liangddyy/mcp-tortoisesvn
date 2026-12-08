# 日志完整性与树冲突 P0 交付

## 工作区及基线

- 实施位置：`F:\_working\mcp\mcp-tortoisesvn`，真实主分支 `master`。
- 原仓库起初在 `fix/svn-query-output-and-redaction`，干净 HEAD `703d9e4643de673e7f3a95ab1c7a11bb2badc1e7`；`master` 与旧 child 均为 `805b482b798ab20f53ecc99e821b30d23e8cddeb`。
- 用户授权后，在干净原仓库运行 `git switch master`、`git merge --ff-only fix/svn-query-output-and-redaction`；主分支由 `805b482` 快进至 `703d9e4`，无空合并、无 merge commit。相关 child 已被该提交包含，保持不变。
- 保留现有 XML 解析、作者/日期/info/BASE/update 参数、编码与凭据脱敏实现。新 P0 修改未提交；未 push、未部署、未改运行配置、未重启共享服务。名义包版本仍为 1.0.0，不据此推断运行服务版本。
- 构建只写隔离的 `tmp/p0-build`，未写默认 `dist`；MCP 协议验证启动的是该目录下的独立测试子进程，不是共享服务。

关键修改位置：

- `src/types/index.ts:137`：分页与路径续取参数；`src/types/index.ts:557`：兼容增加状态类型字段。
- `src/tools/svn/svn-log.ts:90`：历史分页、额外探测、完整性元数据、路径预览及 raw 字节预算。
- `src/utils/log-pagination.ts:61`：签名游标；`src/utils/log-pagination.ts:109`：数值边界/peg 快照；`src/utils/log-pagination.ts:166`：路径续查元数据。
- `src/tools/svn/svn-log-paths.ts:7`：单修订路径续取及内容指纹校验，含合并子修订。
- `src/utils/mcp-result.ts:1` 与 `src/server.ts:137`：共享原有成功回包序列化，精确计算外壳开销；`src/server.ts:271`：只读新工具注册。
- `src/utils/svn-xml.ts:179`：保留 treeConflicted/switched/wcLocked；未改 revision 解析。
- `scripts/test-p0.mjs:1`：无新依赖的独立回归；`README.md` 与本文件：协议及交付说明。

## 接口协议

### svn_log

已有参数保留，新增 `cursor`、`maxBytes`（默认 65536，4096–1048576）、`pathLimit`（默认 100，1–1000）；`limit` 仍默认 30，新增上限 1000。

无显式范围时遵循 SVN 的本地 BASE/显式 peg/URL HEAD 至 r1 默认语义。数字、HEAD、BASE、COMMITTED、PREV、日期范围在首次读取时解析为数值，顺序跟随 start:end。默认不读取 changed paths；`verbose: true` 才读取。`stdout` 默认不返回，与源 703d9e4 一致；`includeRaw: true` 或 `xml: true` 可显式请求，仅返回当前页、不包含 lookahead。

响应保留 `success`、`entries`、可选 `stdout`/`stderr`，增加：

```json
{
  "range": {"start": 256485, "end": 256657, "inclusive": true, "order": "ascending"},
  "returnedCount": 30,
  "limit": 30,
  "maxBytes": 65536,
  "hasMore": true,
  "rangeExhausted": false,
  "pageComplete": true,
  "detailsDeferred": false,
  "complete": false,
  "nextCursor": "<opaque signed cursor>"
}
```

- SVN 查询 `limit + 1` 个顶层日志条目，用实际额外条目证明 `hasMore`。字节限制也可以提前结束当前页。续查从最后返回修订的下一数值开始，但穷尽判定从不依靠修订编号差。
- `pageComplete` 指当前页全部条目及合并历史子条目所请求字段是否完整，和历史记录范围是否穷尽无关。
- `rangeExhausted` 只描述固定范围的顶层历史已穷尽；`hasMore` 与之相反。
- `complete` 是保守的便捷结论：范围已穷尽、当前页完整、且历史链上没有曾经延迟的路径详情。曾经出现路径续取后 `detailsDeferred` 保持 true，服务不记录客户端是否另行读完它们，因此不会在最后一页重新虚报 complete。
- 总体完整判定：历史页合并至 `rangeExhausted: true`，并收集、消费所有页所有层级 `pathsPage.nextCursor`。客户端完成路径续取后自行计算总体完整，不要求最后历史页的 `complete` 变为 true。
- 所有成功响应的预算涵盖实际 MCP result 对象：`content` 数组、内部格式化 JSON 字符串及外层 JSON 转义，不仅是 entries；JSON-RPC 传输层的请求 ID 不在工具 result 内。
- 游标 HMAC 绑定原始查询条件、数值范围、数值 peg 和读取位置，不能伪造/更改。续查只传游标和必要认证即可；若重复目标、范围、verbose、合并历史、stopOnCopy、incremental、raw 选项，必须与首请求匹配。每页 `limit`、`maxBytes`、`pathLimit` 可调整。
- 游标不含 username/password 等认证选项，不持久化，服务重启或换实例明确失败；应重启相同数值范围读取。不要传带内嵌凭据的 URL。
- 超大单条消息、单个路径或无法放入预算的最小完整条目显式报 `SVN_LOG_ITEM_TOO_LARGE` 并给出所需字节，不删字段、不返回成功。提高预算、降低 limit 或关闭 raw 后重试；若最小单条超过 1 MiB，工具明确无法返回，而不是循环返回无法推进的成功空页。

### svn_log_paths

新增一个小的只读入口，避免反复携带同一修订的大消息，支持单修订及合并子修订的任意数量路径。参数仅 `cursor`（必需）、`limit`（默认 100，1–1000）、`maxBytes`（同上）与已有通用认证参数。

日志预览的 `pathsPage` 和续取响应都有 `offset`、`returnedCount`、`totalCount`、`hasMore`、`complete`、`nextCursor`；续取响应另有 `success`、`revision`、`paths`、`maxBytes`。按 offset 拼接，不按修订重复创建日志条目。保留 action/path/kind/copyFromPath/copyFromRevision，路径内容指纹变化则明确失败。每次续取按固定数值修订从仓库根只读重读并校验，不使用缓存/附件。

## 可直接转发的最小示例

调用实际 MCP 工具 `svn_log`：

```json
{"paths":"F:\\_workspaceC\\QGame","revisionRange":{"start":{"type":"number","value":256485},"end":{"type":"number","value":256657}},"limit":30,"maxBytes":65536}
```

接收第一页为 `p` 后调用 `svn_log`：

```json
{"cursor":"<p.nextCursor>","limit":30,"maxBytes":65536}
```

持续拼接 `entries`，直到 `rangeExhausted: true` / `hasMore: false`。摘要模式每页 `pageComplete` 为 true，最后页 `complete: true`；不要以 `success: true`、`returnedCount < limit` 或修订号差替代完整性检查。

查看超大单修订路径，调用 `svn_log`：

```json
{"paths":"F:\\_workspaceC\\QGame","revisionRange":{"start":{"type":"number","value":256646},"end":{"type":"number","value":256646}},"verbose":true,"pathLimit":20,"maxBytes":65536}
```

若 `entries[0].pathsPage.hasMore`，保留预览 `entries[0].paths`，然后调用 `svn_log_paths`：

```json
{"cursor":"<entries[0].pathsPage.nextCursor>","limit":100,"maxBytes":65536}
```

将响应 paths 接在 offset 位置，沿该工具自身 `nextCursor` 继续，直至 `complete: true`。即使日志页已 `rangeExhausted: true`，未读完这些路径仍不能称详情完整。合并历史 `children` 的 pathsPage 同样处理。

树冲突读取，调用 `svn_status`：

```json
{"paths":"F:\\_workspaceC\\QGame","verbose":true}
```

逐项检查 `entries[].treeConflicted`，不能只看 `status`。`status: "normal", treeConflicted: true` 仍有树冲突。每个条目自己的 `revision` 保留；`switched`、`wcLocked` 同为兼容新增字段。

## 验证

仅在临时新建 SVN 仓库与其测试 WC 中执行 fixture 写操作，绝未对用户 SVN WC 执行 update/revert/resolve/commit；生产对照 XML/报告只读。没有新增依赖或大型测试框架。

```powershell
npm run typecheck
npm.cmd run build -- --outDir tmp/p0-build
$env:SVN_MCP_REFERENCE_XML='F:/_workspaceC/QGame/.autotask/check_bug/runs/2026-12-03-180032/incremental-log.xml'
node scripts/test-p0.mjs tmp/p0-build
```

验证证据与最终回归结果见协调者交付消息及 `tmp/p0-regression.log`。脚本保留临时 fixture 和 `evidence/summary.json`，输出其绝对路径。使用 Windows Node 22.18.0 与 SVN 1.8.17；查阅本机 `svn help log` 及 TortoiseSVN automation 官方页面（HTTP 200），未操作 Tortoise GUI。

类型检查、隔离生产构建、17 组回归与 `git diff --check` 均通过。针对修改文件运行 ESLint 时，现有 `eslint.config.js` 导入未安装的 `typescript-eslint`，报 `ERR_MODULE_NOT_FOUND`，未进入源码 lint；未为此引入依赖或修改无关配置。PowerShell 的 `npm.ps1` 首次转发额外构建参数失败，改用上列 `npm.cmd` 命令已成功；最初 fixture 的超大中文提交消息因旧 SVN 默认 ACP 导入而不同，fixture 明确传 `--encoding UTF-8` 后完整回归通过，不是修改产品编码逻辑。

最终回归证据：`F:\_working\mcp\mcp-tortoisesvn\tmp\p0-regression.log`；临时仓库及机器可读摘要：`F:\User\TEMP\svn-mcp-p0-CNSLxF\evidence\summary.json`。真实 fixture 的 40 条目标路径历史在默认 30 条限制下跨页完整合并；4096 字节限制下分为 17、17、6 条，均与无 limit 原生 SVN XML 比较一致。最终在该回归之后再次运行 typecheck、隔离 build、diff whitespace 检查，全部退出码 0。测试脚本的 stdio 子进程明确使用临时 cwd 与日志目录，未启动或替代共享服务。

回归涵盖：超过 30 条、空结果、实际升序/降序、修订号间隙、逐页无漏无重、372 路径与 copy 元数据、完整 MCP 外壳字节上限、固定 HEAD/peg、错误/篡改/不匹配游标、超大消息与不可返回单项、opt-in raw、local BASE/旧 peg/远端删除、URL+相对目标、合并历史子路径续取、真实独立 stdio MCP、item=normal 树冲突与混合 BASE。参考生产 XML 核对 42 条、剔除边界前 r256484 后 41 条、372 changed paths、66051 字节。
