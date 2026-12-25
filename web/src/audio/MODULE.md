# web/src/audio

比赛音频与 UI 合成音效管理模块，统一控制 BGM 切换、裁判倒计时提示音、WebAudio 合成短音效及静音/音量持久化。

## 关键入口文件
- `AudioManager.ts`：导出单例 `audioManager` 与 `AUDIO_TRACKS` 曲目表（`prep_3min`、`match_loop`、`robot_heart`、`countdown_5s`、`match_end`）；支持用户手势解锁 `AudioContext`、BGM/SFX 独立音量与静音（`simmaster.audio.v1`）以及无 MP3 文件时的 WebAudio 合成音效回退（`ui-click`、`hitmarker`、`launch-17mm`、`launch-42mm` 等）。
- `index.ts`：统一导出 `AudioManager` 及其状态/事件类型。

## 契约与不变量
- 音频资源优先经 `AssetManager` 的缓存 ObjectURL 加载，缺失或未下载完成时平滑降级不阻塞主线程。
- 音量钳制在 `[0, 1]`，无浏览器 `AudioContext`（如 Node/Vitest 无头环境）时安全空操作。

## 依赖边界与测试
- **上游依赖**：仅可选注入 `@/assets/AssetManager` 读接口。
- **禁止依赖**：不依赖 `sim/`、`render/`、`net/` 或 `ui/`。
- **测试**：`__tests__/AudioManager.test.ts`。
