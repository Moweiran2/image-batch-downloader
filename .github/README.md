# 批量图片下载器

在桌面版 Microsoft Edge 和 Chrome 里挑选、预览和批量保存图片、视频与动图。可在 Pixiv 跨页选择整部作品，或在 X 时间线按作者、日期和帖子整理媒体。

**[下载 v1.9.0 安装包](https://github.com/Moweiran2/image-batch-downloader/releases/download/v1.9.0/image-batch-downloader-1.9.0.zip)** · [更新说明](https://github.com/Moweiran2/image-batch-downloader/releases/tag/v1.9.0) · [完整使用指南](https://github.com/Moweiran2/image-batch-downloader/blob/v1.9.0/README.md) · [隐私说明](https://github.com/Moweiran2/image-batch-downloader/blob/v1.9.0/PRIVACY.md)

## 安装与升级

1. 下载上面的 `image-batch-downloader-1.9.0.zip`，解压到固定文件夹。
2. 打开 `edge://extensions` 或 `chrome://extensions`，开启开发人员模式。升级时请先等旧任务完成，停用旧版本。
3. 点击「加载解压缩的扩展」，选择直接包含 `manifest.json` 的文件夹。确认显示 1.9.0，刷新已打开的页面，检查保存位置和网站授权。

不同解压路径可能对应不同扩展 ID。保存目录授权、历史和队列不会自动迁移到另一个 ID。

## v1.9.0 更新

- **高清核验**　勾选后可在「工具 → 下载前核对」查看来源与像素实测状态。高清核验会继续下一批，失败项可单独重试。
- **Pixiv 与 X**　Pixiv 工作台增加画师查新补漏、失效编号重试、混合导出和 TXT / EPUB 小说保存。X 可续采当前图库、补扫遗漏、按全局历史选择未下载的媒体。
- **视频与恢复**　可暂停读取视频，选择点播优先清晰度、音轨与限速。满足校验和缓存条件的公开同源 HLS / DASH 点播可复用已下载分片。
- **B 站与多标签**　B 站工作台按公开分 P 或合集选择画面、音频、封面、字幕与弹幕，兼容分轨在本机合并。普通网页可在同一窗口一次选择最多 16 个已授权标签。
- **本地整理与隐私**　素材库扫描上限提高到 10,000 项，可按相似组选择最高像素候选。新增自选目录图片内容复核、历史过期清理、手动更新检查与 ZIP 摘要核对。

安装包 SHA-256 为 `d487c15d46472f54ac4a40c3e801ef1fda46c04948b58b6d5626950dcde6dff7`。

## 主要功能

| 使用场景 | 操作 |
| --- | --- |
| Pixiv 作品收藏 | 在「工具 → Pixiv 专区」读取画师、搜索、排行、收藏和关注动态。按标签、日期、收藏数、类型和尺寸筛选。多页静态作品逐页下载原图，Ugoira 可保存原始帧包和时间表，或转为 GIF、动态 WebP、APNG 和 WebM |
| X 时间线 | 在图库或侧栏连续采集，按帖子分组，按作者和日期筛选。可手动启用单帖悬浮下载。按需授权 `pbs.twimg.com` 和 `video.twimg.com`。循环播放的 MP4 归入动图 |
| 高清与去重 | 用「仅原图」禁止自动降级。普通页面可实测高清候选的像素。可按全局或按目录匹配历史，检查文件缺失，或仅对下一批忽略历史 |
| 下载中断 | 在任务中心暂停、继续、重试、补下首选文件，导出任务报告。支持限流等待、画师清单断点，以及符合条件的公开视频断点续传 |
| 本机整理 | 批量导入直链、自定义命名、查找相似图、转换静态图片、按容量拆成独立 ZIP。相似图需人工核对，扩展不会自动删除原件 |

画师页的「下载全部静态图」处理可访问的静态插画和漫画。需要动图或小说时请使用 Pixiv 专区，导出完成前保留工作台页面。B 站工作台仅处理公开可用的资源，单集音画合计最高 256 MiB。普通网页支持部分同源、公开、未加密的 HLS 和 DASH 点播。网站需要提供可访问的媒体，扩展无法获取未公开的原件或保存受保护的直播流。

## 自动化回归测试

在源码根目录使用 Node.js 24.4 或更新的 24.x 版本运行 `npm --prefix tests test`，可离线检查封面识别、预览与画质切换、断点恢复、文件保存、Pixiv 翻页和隐私隔离。真实 Edge 重启测试的环境要求和命令见 [测试说明](https://github.com/Moweiran2/image-batch-downloader/blob/v1.9.0/tests/README.md)。测试脚本随源码提供，扩展安装包不含测试依赖。

## 权限与隐私

- 下载历史、重启恢复和新作提醒默认关闭。需要时在隐私设置开启本机记录，或在 Pixiv 工作台主动订阅。恢复记录有效期最长 7 天。
- v1.9.0 沿用 v1.8.5 的权限范围。可选站点授权可设置为临时。扩展不申请读取 Cookie 的权限。Pixiv 的官方资料接口可能由浏览器附带本站登录状态，Pixiv 媒体和 X 媒体请求不带 Cookie。
- 只处理有权保存的内容，请遵守网站使用规则。

[MIT 许可](https://github.com/Moweiran2/image-batch-downloader/blob/v1.9.0/LICENSE) · [第三方组件与许可](https://github.com/Moweiran2/image-batch-downloader/blob/v1.9.0/vendor/NOTICE.txt)
