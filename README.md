# ENKI Orca Cloudflare Usage

独立维护的 Orca 社区插件。通过浏览器授权，在聊天右侧栏查看 Workers、Pages Functions、D1、Workers KV 和 R2 用量。Cloudflare 产品名称用于标识数据来源。

## 本地安装

需要 Orca 桌面版 1.4.300 或以上、可用的系统密钥库、系统浏览器与 Cloudflare 网络连接。Orca **设置 → 插件**需已启用。本版本已验收的平台为 macOS，浏览器授权在本机完成。

1. 如使用候选包 `enki-orca-cloudflare-usage-v0.5.12.zip`，比对随包提供的 SHA-256 后解压。确认安装路径指向包含 `orca-plugin.json` 的目录。
2. 用解压后的实际绝对路径替换示例路径，运行 `orca plugin install /absolute/path/to/enki-orca-cloudflare-usage --environment local --json`。
3. 审阅 Orca 返回的来源、版本、执行权限与文件指纹。确认后运行返回的完整 `--approve` 命令。来源或文件变化时，重新审阅新指纹。
4. 从聊天右侧栏选择 **ENKI Orca Cloudflare Usage**，或运行 `orca plugin open local.cloudflare-quota --panel quota --environment local --json`。

Orca 以 `trusted-worker` 运行独立 Node 进程。进程具有当前系统用户的权限，可访问该用户能访问的文件和网络。清单授予自有存储和密钥 SDK 权限 `storage:own`、`secrets:own`。面板的 Dashboard 按钮经 Orca 打开 Cloudflare 的固定 HTTPS 域名。

## 授权与刷新

选择 **通过 Cloudflare 登录**，在系统浏览器完成 Cloudflare OAuth。插件使用 PKCE 和临时本机回调，请求用户及账户读取、账户用量读取和续签。编辑权限时保留 **Account Analytics Read**。单账户自动连接，多账户可在面板中选择。旧的本地连接继续沿用原插件身份及存储。 [Cloudflare MCP](https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/) · [Cloudflare OAuth 权限](https://developers.cloudflare.com/changelog/post/2026-08-22-wrangler-mcp-optional-oauth-scopes/)

OAuth 凭据保存在 Orca 的系统密钥库，阈值和用量缓存存放于插件本地存储。打开面板时立即先渲染同账户可用缓存及上次更新时间，再在后台异步刷新；跨 UTC 日或账期切换时会标注旧窗口日期且不计入当日占比或需关注，新窗口返回后再切换；无缓存时先显示卡片占位布局，避免整块空白等待。有可见面板时约每分钟刷新一次，也可手动刷新。刷新失败保留可用旧读数并准确提示。**退出登录**在本机清除连接、密钥和用量缓存，Cloudflare 端仍可独立管理授权。

## 读数与局限

面板同时展示用量和适用的 **Free 参考**。浏览器授权无法确认套餐，已有 Paid 连接仍可看当日观测和 Free 参考。当前窗口读数完整且可比较并达到设定比例时进入「需关注」：确认 Free 套餐提示需关注或超限，未确认或 Paid 账户的可比参考进度以「参考提醒」（满 100% 注明超参考）提示，不报实质超限；部分、过期、缓存及键数未知等读数不计入。部分、过期及采样时点不一致的容量保留读数、范围和明细。完整 Analytics 读数仍可能是估算，实际限额和账单以 Cloudflare 为准。可在顶部 **需关注**（需关注设置）调整各产品的触发比例（1%–100% 整数，默认 80%）。

| 产品 | 读数口径 |
| --- | --- |
| Workers / Pages Functions | 共享 Free 参考为每天 100,000 次请求。同一 UTC 窗口下，若另一路查询正常并返回明确 0 或确认无调用记录，按 0 计入共享总量并展示正常百分比；两路均有调用时在脚本清单完整无重叠时合并。仅当单源查询失败、缺字段、窗口未对齐或无法排除重叠时降级，明确提示原因并在可靠单源读数下提供保守的「已观测参考」占比（区别于共享进度且不触发需关注）。纯静态请求免费。 |
| D1 | 显示账户与数据库读写行数。Free 参考为每日读取 500 万行、写入 10 万行，账户容量 5 GB、每库 500 MB，最多 10 库。浏览器授权可读到各库近期容量，覆盖范围和采样时点可能不同。 |
| Workers KV | 顶部卡片同时展示近期存储（附带谨慎的「已观测」参考占比，不计入需关注）及当日操作状态。对读、写和删除显示可见请求数（明确标示「仅请求」），Free 额度按键计算，批量请求的键数未知时不与按键限额算百分比；列出按请求计量并按 1,000 次/日算占比。若上游 Operations Analytics 返回空结果或失败，明细各自明示原因，不以存储键数倒推访问量。 |
| R2 | 首次只读授权不含账单权限，无法自动获取账期；面板将近期桶容量（时点体积，不与 10 GB·月相除）与 UTC 当日总操作分开展示，并在顶部卡片直出同窗确认的 PutObject / GetObject 等主要操作读数。可在 R2 明细内按 Cloudflare 账单页手动确认当前 R2 账期（起含止不含，≤31 天）：账期确认且分类完整时，分别按 Standard Class A（100 万）与 Class B（1,000 万）计算独立占比与提醒；分类未完整覆盖时仅展示已观测分项数，不作账期百分比。IA 分开计费，10 GB·月存储需可验证的账单读数。 |

日用量在 UTC 00:00（台北 08:00）换日。历史按产品选择，顶部卡片继续显示当期读数：Workers / Pages、D1、Workers KV 为 UTC 当日，R2 为近期桶容量及当日或已确认账期的操作。Workers 可查最近 90 天，D1 和 KV 最多 31 天，较早月份可能仅覆盖部分区间。R2 历史需有已确认的对应账期。Analytics 可能延迟、采样或限制返回条数。缺数显示为破折号，已读取的零显示为 0。

[Workers 定价](https://developers.cloudflare.com/workers/platform/pricing/) · [Pages Functions 定价](https://developers.cloudflare.com/pages/functions/pricing/) · [D1 定价](https://developers.cloudflare.com/d1/platform/pricing/) · [D1 限制](https://developers.cloudflare.com/d1/platform/limits/) · [KV 定价](https://developers.cloudflare.com/kv/platform/pricing/) · [R2 定价](https://developers.cloudflare.com/r2/pricing/) · [Cloudflare 账单用量](https://developers.cloudflare.com/billing/manage/billable-usage/)

## 验收

从干净解压目录以绝对路径依次运行 `orca plugin validate`、`orca plugin inspect`、`orca plugin test` 和 `orca plugin check`，可加 `--json`。离线测试以本机回调、模拟 OAuth 和假 Cloudflare 服务覆盖授权、账户选择、续签、读取、缓存和刷新。可用 320px 宽的面板检查明暗主题下的标题和图标。

## 将来的 GitHub 分发

仓库使用 `enki-orca-cloudflare-usage`，插件源码位于仓库根目录，版本标签与清单版本保持一致。公开仓库和对应标签可访问后，可通过 `orca plugin install OWNER/enki-orca-cloudflare-usage@v0.5.12 --json` 安装对应版本，其中 `OWNER` 为实际仓库所有者。

当前侧栏的 **GitHub** 按钮展开可选取的预定仓库地址。准备正式发布时，在 [panel/panel.mjs](panel/panel.mjs) 的 `GITHUB_REPOSITORY` 中把 `url` 核对为实际可访问的仓库 HTTPS 地址，并将 `published` 设为 `true`，即可通过 Orca 打开仓库页面。

在仓库根目录从本地版本标签构建候选 ZIP 并生成校验文件：

```sh
git archive --format=zip --prefix=enki-orca-cloudflare-usage/ \
  --output=../enki-orca-cloudflare-usage-v0.5.12.zip v0.5.12 \
  -- LICENSE README.md orca-plugin.json panel src
(cd .. && shasum -a 256 enki-orca-cloudflare-usage-v0.5.12.zip > enki-orca-cloudflare-usage-v0.5.12.zip.sha256)
```

清单技术 ID `cloudflare-quota` 用于延续安装身份。本地目录安装使用 `local.cloudflare-quota`，沿用已有的连接、缓存和阈值。Git 安装使用 `<所有者>.cloudflare-quota`，拥有独立的存储和密钥，需要重新授权。

## 许可证

[MIT](LICENSE)
