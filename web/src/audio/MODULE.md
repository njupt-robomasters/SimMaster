# web/src/audio

比赛配乐、阶段提示音与官方战斗音效共用单一 Web Audio 输出，所有 `assets/audio/` 文件原样无损读取。

## 入口与分工
- `AudioManager.ts`：提供 `audioManager`、设置同步读写、手势解锁与播放编排；经 `index.ts` 导出。
- `audioTracks.ts`：定义曲目 ID、文件路径、通道与默认循环方式（默认 BGM 为「机甲之心」`robot_heart.mp3`；倒计时与结算提示音走音效通道）。
- `AudioOutput.ts`：按需建立音频图、分配增益、合并同曲解码请求并随上下文释放缓存。
- `BgmPlayer.ts`（背景音乐淡出/暂停/游标保活）、`CuePlayer.ts`（阶段提示音，结算音播完才恢复 BGM）、`SfxPlayer.ts` & `GameplaySfxController.ts`（官方战斗并发音效）、`RoomAudioPlayback.ts`（按房主时钟校对播放位置）。

## 契约与红线
- **音频红线**：除已批准保留的「机甲之心」BGM 外，**严禁新增任何官方 2026 客户端之外的额外音效**（现存 25 条游戏音频 100% 源自官方客户端原声，严禁自造伪 UI 点击合成音）。
- 同版 F5 在 `t = 0 ms` 同步读取静音与音量（钳制 `[0, 1]`）；静音时不新建/唤醒音频上下文，静音切页保留播放游标不重创播放器。
- 优先经 `AssetManager` 读取原文件；依赖资产读取接口、比赛契约与房间时钟类型，不依赖渲染与 UI。
- **测试**：`__tests__/` 覆盖 F5 静音、播放/取消、音频加载、房间时钟与比赛音效。
