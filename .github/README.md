# 批量图片下载器

在桌面版 Microsoft Edge 和 Chrome 里挑选、预览和批量保存图片、视频与动图。可在 Pixiv 跨页选择整部作品，或在 X 时间线按作者、日期和帖子整理媒体。

**[下载 v1.8.5 安装包](https://github.com/Moweiran2/image-batch-downloader/releases/download/v1.8.5/image-batch-downloader-1.8.5.zip)** · [更新说明](https://github.com/Moweiran2/image-batch-downloader/releases/tag/v1.8.5) · [完整使用指南](https://github.com/Moweiran2/image-batch-downloader/blob/v1.8.5/README.md) · [隐私说明](https://github.com/Moweiran2/image-batch-downloader/blob/v1.8.5/PRIVACY.md)

## 安装与升级

1. 下载上面的 `image-batch-downloader-1.8.5.zip`，解压到固定文件夹。
2. 打开 `edge://extensions` 或 `chrome://extensions`，开启开发人员模式。升级时请先等旧任务完成，停用旧版本。
3. 点击「加载解压缩的扩展」，选择直接包含 `manifest.json` 的文件夹。确认显示 1.8.5，刷新已打开的页面，检查保存位置和网站授权。

不同解压路径可能对应不同扩展 ID。保存目录授权、历史和队列不会自动迁移到另一个 ID。

## v1.8.5 更新

- **B 站封面**　过滤空地址和视频详情页，识别懒加载图片、CSS 背景及常见的封面缩放格式。图库合并同一张封面的重复项，优先使用已有的小图。
- **慢网预览**　「优先高清」可先显示已加载的缩略图，部分超时和服务器错误会自动重试一次。出现「备用预览」时，可点击「重试原图」。切图或关闭预览会取消等待。
- **画质切换**　从「当前显示」切到「仅原图」时，已勾选的图片按新结果匹配，无法确认的项目会提示重新选择。原图解码后，筛选和排序使用实际像素。备用视频的尺寸不再覆盖原片信息。
- **保存与恢复**　连续重启后保留备用文件标记，仍可补下首选文件。重新授权同一文件夹时先核对原有保存记录，减少重复写入。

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

在源码根目录使用 Node.js 24.4 或更新的 24.x 版本运行 `npm --prefix tests test`，可离线检查封面识别、预览与画质切换、断点恢复、文件保存、Pixiv 翻页和隐私隔离。真实 Edge 重启测试的环境要求和命令见 [测试说明](https://github.com/Moweiran2/image-batch-downloader/blob/v1.8.5/tests/README.md)。测试脚本随源码提供，扩展安装包不含测试依赖。

## 权限与隐私

- 下载历史、重启恢复和新作提醒默认关闭。需要时在隐私设置开启本机记录，或在 Pixiv 工作台主动订阅。恢复记录有效期最长 7 天。
- v1.8.5 沿用 v1.8.3 的权限范围。可选站点授权可设置为临时。扩展不申请读取 Cookie 的权限。Pixiv 的官方资料接口可能由浏览器附带本站登录状态，Pixiv 媒体和 X 媒体请求不带 Cookie。
- 只处理有权保存的内容，请遵守网站使用规则。

[MIT 许可](https://github.com/Moweiran2/image-batch-downloader/blob/v1.8.5/LICENSE) · [第三方组件与许可](https://github.com/Moweiran2/image-batch-downloader/blob/v1.8.5/vendor/NOTICE.txt)
