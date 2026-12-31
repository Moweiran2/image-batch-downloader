# 媒体下载器回归测试

使用 Node.js 24.4 或更新的 24.x 版本。在源码根目录运行。发行 ZIP 仅包含扩展，浏览器运行扩展时无需 Node.js 或测试依赖。

## 离线测试

```sh
npm --prefix tests test
```

- `transfer.test.mjs` 直接加载扩展的传输和设置模块，模拟网络响应、浏览器存储和工作线程。用例检查预览与下载并发、续传范围、校验标识、服务器拒绝与重试、配置读取失败、缓存隔离、临时读错和清理失败。
- `worker.test.mjs` 加载实际的写入线程及项目使用的校验模块，模拟不同的读写返回值、磁盘配额耗尽、刷盘失败及文件大小改变。通过条件包括关闭句柄、不误报成功、正确保留可重试的片段及最终字节一致。

- `preview.test.mjs` 验证画质切换时的勾选迁移、原图请求重试、临时断网、权限拒绝、取消、备用图和视频尺寸隔离。
- `bili.test.mjs` 模拟空图片地址、B 站导航、同一封面的多种尺寸、带签名的地址和备用预览的来源限制。
- `save.test.mjs` 模拟文件写入、回执验证、目录选择与冲突，覆盖关闭选择页、切换无痕模式和提交失败。
- `pixiv.test.mjs` 模拟搜索分页、广告页和异常分图清单，确认清理后迟到的响应不会重新填充缓存。未模拟的请求被拒绝。
- `privacy-switch.test.mjs` 检查清理、订阅、无痕切换和撤销站点权限同时发生时的最终状态。

## 在 Microsoft Edge 中重启和恢复

使用安装了桌面版 Edge 的 Windows。先从锁文件安装测试驱动，再运行测试。安装依赖时需访问 npm，实际测试素材由本机产生。

```sh
npm --prefix tests ci --ignore-scripts --no-audit --no-fund
node --test tests/edge-resume.cjs
```

1. 创建本次专用的临时配置，加载扩展副本。仅在副本中允许回环测试站点。用画布和 MediaRecorder 生成 WebM，仅监听随机的本机端口。
2. 服务端发出 5 MiB 后保持连接。确认视频片段已写入浏览器的源私有文件系统（OPFS），然后关闭 Edge。重启同一临时配置，在手动确认前检查没有向测试站点发起新请求。继续后校验 Range 起点与最终 SHA-256。
3. 在扩展的无痕模式中两次解码视频，确认未复用预览、没有新增视频断点，且测试站点未收到预置的虚构 Cookie。
4. 分别模拟恢复库首次不可读、清理片段被拒绝、工作线程无法打开文件。每个故障只注入对应的测试副本。验证重启或重试后可以继续下载或完成清理。

5. 测试待确认的目录阻止清理、网站授权撤销的作用范围、旧版和新版保存回执核验，以及取消 Pixiv 作品后迟到的限流响应。仅在测试副本中替换事件源和接口响应。

所有用例使用合成数据。既不读取日常浏览器配置，也不登录真实网站。这些测试不涵盖突然断电、真实硬盘损坏、第三方站点策略或其他浏览器版本。浏览器临时目录默认位于系统临时路径，可用 `RESUME_TEST_TMP` 指定已有的可写父目录。

## 自动运行

当前仓库的 [GitHub Actions 工作流](../.github/workflows/resume.yml) 在推送至 main、拉取请求和手动触发时，运行其中列出的 Node 测试与 Edge 恢复测试。上方的完整离线命令会额外覆盖预览、封面以及 1.9.0 新增模块。

[完整回归配置示例](regression.example.yml) 供有工作流管理权限的维护者使用。示例使用 Node.js 24，Linux 运行全部离线用例，Windows 运行三个 Edge 测试文件以及视频分片恢复和音画合并测试。示例文件放在 tests 目录，不会自动触发。可在 Windows PowerShell 中手动运行完整 Edge 回归。

```powershell
npm --prefix tests ci --ignore-scripts --no-audit --no-fund
npm --prefix tests run test:edge
$env:VIDEO190_EDGE = '1'
node --test --test-concurrency=1 --test-name-pattern="real Edge" tests/video190.test.mjs tests/bilimux190.test.mjs
```

测试使用隔离配置与合成数据，请勿使用日常浏览器配置目录。
