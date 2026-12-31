# 批量图片下载器

在桌面版 Microsoft Edge 和 Chrome 里挑选、预览和批量保存图片、视频与动图。可在 Pixiv 跨页选择整部作品，或在 X 时间线按作者、日期和帖子整理媒体。

**[下载 v1.8.3 安装包](https://github.com/Moweiran2/image-batch-downloader/releases/download/v1.8.3/image-batch-downloader-1.8.3.zip)** · [更新说明](https://github.com/Moweiran2/image-batch-downloader/releases/tag/v1.8.3) · [完整使用指南](https://github.com/Moweiran2/image-batch-downloader/blob/v1.8.3/README.md) · [隐私说明](https://github.com/Moweiran2/image-batch-downloader/blob/v1.8.3/PRIVACY.md)

## 安装与升级

1. 下载上面的 `image-batch-downloader-1.8.3.zip`，解压到固定文件夹。
2. 打开 `edge://extensions` 或 `chrome://extensions`，开启开发人员模式。升级时请先等旧任务完成，停用旧版本。
3. 点击「加载解压缩的扩展」，选择直接包含 `manifest.json` 的文件夹。确认显示 1.8.3，刷新已打开的页面，检查保存位置和网站授权。

不同解压路径可能对应不同扩展 ID。保存目录授权、历史和队列不会自动迁移到另一个 ID。

## 自 v1.8.0 以来的修复

- **视频续传**　预览和下载同时进行时，下载任务独立保留断点。恢复记录暂时不可读时推迟清理，撤销其他网站的授权也不会清空所有视频进度。
- **文件保存**　重启后核对自选目录中的文件。遇到文件缺失、大小改变或写入冲突时提示核查。暂时无法访问目录时保留回执，恢复访问后可重试核验。
- **Pixiv**　搜索翻页可跨过有明确后页的广告页。遇到异常空页可以重试，分图清单缺少原图时重新获取。已取消的作品不会因为延迟的限流响应重新排队。
- **隐私与授权**　临时站点授权撤销失败后保留待处理项并重试。改进无痕模式切换、画师订阅和目录选择的清理逻辑。

## 主要功能

| 使用场景 | 操作 |
| --- | --- |
| Pixiv 作品收藏 | 在「工具 → Pixiv 专区」读取画师、搜索、排行、收藏和关注动态。按标签、日期、收藏数、类型和尺寸筛选。多页静态作品逐页下载原图，Ugoira 可保存原始帧包和时间表，或转为 GIF、动态 WebP、APNG 和 WebM |
| X 时间线 | 在图库或侧栏连续采集，按帖子分组，按作者和日期筛选。可手动启用单帖悬浮下载。按需授权 `pbs.twimg.com` 和 `video.twimg.com`。循环播放的 MP4 归入动图 |
| 高清与去重 | 用「仅原图」禁止自动降级。普通页面可实测高清候选的像素。可按全局或按目录匹配历史，检查文件缺失，或仅对下一批忽略历史 |
| 下载中断 | 在任务中心暂停、继续、重试、补下首选文件，导出任务报告。支持限流等待、画师清单断点，以及符合条件的公开视频断点续传 |
| 本机整理 | 批量导入直链、自定义命名、查找相似图、转换静态图片、按容量拆成独立 ZIP。相似图需人工核对，扩展不会自动删除原件 |

画师全部作品的快捷入口处理可访问的静态插画和漫画。需要动图时请使用 Pixiv 专区，导出完成前保留工作台页面。普通网页支持部分同源、公开、未加密的 HLS 和 DASH 点播。网站需要提供可访问的媒体，扩展无法获取未公开的原件或保存受保护的直播流。

## 自动化回归测试

在源码根目录运行 `node --test tests/transfer.test.mjs tests/worker.test.mjs tests/pixiv.test.mjs tests/privacy-switch.test.mjs tests/save.test.mjs`，可离线检查断点恢复、磁盘故障、文件保存、Pixiv 翻页和隐私隔离。真实 Edge 重启测试的环境要求和命令见 [测试说明](https://github.com/Moweiran2/image-batch-downloader/blob/v1.8.3/tests/README.md)。测试脚本随源码提供，扩展安装包不含测试依赖。

## 权限与隐私

- 下载历史、重启恢复和新作提醒默认关闭。需要时在隐私设置开启本机记录，或在 Pixiv 工作台主动订阅。恢复记录有效期最长 7 天。
- v1.8.3 沿用 v1.8.0 的权限范围。可选站点授权可设置为临时。扩展不申请读取 Cookie 的权限。Pixiv 的官方资料接口可能由浏览器附带本站登录状态，Pixiv 媒体和 X 媒体请求不带 Cookie。
- 只处理有权保存的内容，请遵守网站使用规则。

[MIT 许可](https://github.com/Moweiran2/image-batch-downloader/blob/v1.8.3/LICENSE) · [第三方组件与许可](https://github.com/Moweiran2/image-batch-downloader/blob/v1.8.3/vendor/NOTICE.txt)
