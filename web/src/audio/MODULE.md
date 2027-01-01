# web/src/audio

比赛配乐、阶段提示音和战斗音效共用一个 Web Audio 输出。音频文件按原样读取。

## 入口与分工
- `AudioManager.ts` 提供 `audioManager`、设置读写、手势解锁和播放编排。通过 `index.ts` 导出。
- `audioTracks.ts` 定义曲目 ID、文件路径、通道和默认循环方式。倒计时与结算提示音走音效通道。
- `AudioOutput.ts` 按需建立音频图，分配增益，合并同曲解码请求并随上下文释放缓存。
- `BgmPlayer.ts` 管理背景音乐的请求、淡出、暂停和进度。切换目标会使旧请求失效。
- `CuePlayer.ts` 管理单次阶段提示音的播放位置、结束和取消。结算提示音播完才恢复背景音乐。
- `SfxPlayer.ts` 播放可重叠的战斗音效，`GameplaySfxController.ts` 根据比赛事件选择音效。
- `RoomAudioPlayback.ts` 按房间时钟校对播放位置，处理暂停和阶段切换。

## 契约与测试
- 同步读取 `simmaster.audio.v1`，音量限制在 `[0, 1]`。静音时不新建或唤醒音频上下文，保留目标曲目。
- 优先通过 `AssetManager` 读取音频。Web Audio 不可用时可用媒体元素播放原文件，不合成替代音效。
- 依赖资产读取接口、比赛契约与房间时钟类型，播放器不依赖渲染和 UI。
- `__tests__/` 覆盖 F5 静音、播放和取消、音频加载、房间时钟与比赛音效。
