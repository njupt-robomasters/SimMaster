# Third-Party Licenses, Asset Attributions & Trademark Notices

> **许可范围**
> - 除另有标注外，**SimMaster 源代码、构建与打包脚本、通信协议与原创文档**采用 [MIT License](./LICENSE)。`backend/qemu/` 中标有 `SPDX-License-Identifier: GPL-2.0-or-later` 的源码按 **GPL-2.0-or-later** 分发。
> - **源自 DJI / RoboMaster 官方图纸与高校战队开源机械结构的 3D 赛场、道具与战车衍生资产**（`assets/arenas/`、`assets/robots/`）沿用 **CC BY-NC-SA 4.0**（署名-非商业-相同方式共享），**严禁商用**。
> - **桌面发行包**在 `licenses/` 提供 Chromium、Electron 和 Koffi 许可。独立及桌面内置引擎的许可统一收录在各自的 `licenses/engine.txt`、`licenses/qemu.txt` 与 `licenses/render.txt`。详见[第 2–3 节](#2-原生-3d-光追渲染器render--c17--hlsl)。

---

## 1. 桌面外壳、Web 前端与本地引擎依赖

### 1.1 桌面外壳（Electron / Node.js）

| Component | Version | License | Source / Copyright |
| :--- | :--- | :--- | :--- |
| Electron | 35.x | MIT (`licenses/electron-LICENSE.txt`) | Copyright (c) Electron contributors · https://github.com/electron/electron |
| Chromium (bundled with Electron) | Electron 35 runtime | BSD-3-Clause & third-party (`licenses/chromium.html`) | Copyright The Chromium Authors · https://www.chromium.org/ |
| koffi | 2.10.x | MIT (`licenses/koffi-LICENSE.txt`) | Copyright (c) Niels Martignène · https://github.com/Koromix/koffi |

### 1.2 Web 应用与界面（TypeScript / React / Three.js）

| Component | Version | License | Source / Copyright |
| :--- | :--- | :--- | :--- |
| Three.js (`three`) | 0.175.x | MIT | Copyright (c) Three.js Authors · https://github.com/mrdoob/three.js |
| React & React DOM | 19.x | MIT | Copyright (c) Meta Platforms, Inc. and affiliates · https://github.com/facebook/react |
| Zustand | 5.x | MIT | Copyright (c) Paul Henschel · https://github.com/pmndrs/zustand |
| Lucide React | 0.475.x | ISC | Copyright (c) Lucide Contributors · https://github.com/lucide-icons/lucide |
| protobufjs | 7.4.x | BSD-3-Clause | Copyright (c) Daniel Wirtz · https://github.com/protobufjs/protobuf.js |
| meshoptimizer (JS/WASM) | 0.22.x | MIT | Copyright (c) Arseny Kapoulkine · https://github.com/zeux/meshoptimizer |
| mujoco-js | 0.0.7 | MIT (wraps MuJoCo Apache-2.0) | https://github.com/zalo/mujoco_wasm |
| fflate | 0.8.x | MIT | Copyright (c) Arjun Barrett · https://github.com/101arrowz/fflate |
| `@noble/ciphers` | 2.5.0 | MIT | Copyright (c) 2022 Paul Miller, Copyright (c) 2016 Thomas Pornin · https://github.com/paulmillr/noble-ciphers |
| `@noble/secp256k1` | 3.3.0 | MIT | Copyright (c) 2019 Paul Miller · https://github.com/paulmillr/noble-secp256k1 |
| Chakra Petch SemiBold | 1.000 | SIL OFL 1.1 (见 §6) | Copyright 2018 The Chakra Petch Project Authors · https://github.com/google/fonts/tree/main/ofl/chakrapetch |

### 1.3 本地引擎与物理（C++20 / C）

| Component | Version | License | Source / Copyright |
| :--- | :--- | :--- | :--- |
| CivetWeb | 1.16 | MIT | https://github.com/civetweb/civetweb |
| Asio | 1.36.0 | BSL-1.0 | https://github.com/chriskohlhoff/asio |
| nlohmann/json | 3.12.0 | MIT | https://github.com/nlohmann/json |
| pugixml | 1.16 | MIT | https://github.com/zeux/pugixml |
| miniz | 3.1.2 | MIT | https://github.com/richgel999/miniz |
| QuickJS-NG | 0.19.0 | MIT | Copyright Fabrice Bellard, Charlie Gordon, Ben Noordhuis and Saúl Ibarra Corretgé · https://github.com/quickjs-ng/quickjs |
| libjpeg-turbo | 3.2.2 | IJG / BSD-3-Clause | https://github.com/libjpeg-turbo/libjpeg-turbo |
| MuJoCo (`mujoco.dll` / `libmujoco.so` / `libmujoco.dylib`) | 3.17.0 | Apache-2.0 (`licenses/engine.txt`) | Copyright (c) DeepMind Technologies Limited · https://github.com/google-deepmind/mujoco |

---

## 2. 原生 3D 光追渲染器（`render` · C++17 / HLSL）

| Component | Version | License | Source / Copyright |
| :--- | :--- | :--- | :--- |
| DiligentCore (Diligent Engine) | v2.5.6 | Apache-2.0 | Copyright (c) 2019-2026 Diligent Graphics LLC · https://github.com/DiligentGraphics/DiligentCore |
| Dear ImGui | v1.91.9b | MIT | Copyright (c) 2014-2026 Omar Cornut · https://github.com/ocornut/imgui |
| cgltf | v1.15 | MIT | Copyright (c) 2018-2026 Johannes Kuhlmann · https://github.com/jkuhlmann/cgltf |
| meshoptimizer (C++ decoder) | v0.22 | MIT | Copyright (c) Arseny Kapoulkine · https://github.com/zeux/meshoptimizer |
| libwebp (`webpdecoder`) | v1.5.0 | BSD-3-Clause | Copyright (c) Google Inc. · https://chromium.googlesource.com/webm/libwebp |
| stb_image | f056911 | MIT / Public Domain | Copyright (c) 2017 Sean Barrett · https://github.com/nothings/stb |
| DirectX Shader Compiler (`dxcompiler.dll`, `dxil.dll`, Windows) | Windows SDK 10.0.26100 | NCSA / MIT-style | Copyright (c) Microsoft Corporation · https://github.com/microsoft/DirectXShaderCompiler |

> **Apache-2.0 Notice**：`render` 与本地物理引擎分别集成基于 Apache License 2.0 发布的 DiligentCore 与 MuJoCo，完整协议文本分别见随附 `licenses/render.txt`、`licenses/engine.txt` 或 https://www.apache.org/licenses/LICENSE-2.0 。

---

## 3. 单片机协同仿真与虚拟调试组件

This software is based in part on the work of the Independent JPEG Group.

独立包根目录和桌面包的 `resources/engine/` 采用同一布局。macOS 对应 `SimMaster.app/Contents/Resources/engine/`。第 1.3 节各库的授权文本与通用 GPL-2.0 全文收录在 `licenses/engine.txt`。

- **rmpp 出厂固件** 由 [南京邮电大学 Potential 战队](https://github.com/njupt-robomasters/rmpp) 提供。2027 版适配裁判通信协议，打包时移除 DWARF 调试信息并保留 ELF 符号表。选装的原始 ELF 与哈希清单位于 桌面包的 `resources/firmware/original/`。固件权利归对应作者所有。
- **[QEMU](https://www.qemu.org/) 9.2.4** 包含 SimMaster STM32 机器和 TCG，主程序采用 GPL-2.0-or-later。按 `licenses/qemu.txt` 顶部 NOTICE 区块的完整 Source SHA-256 查找[源码归档](https://github.com/njupt-robomasters/SimMaster/releases/tag/qemu-sources)，跨平台 `SimMaster-QEMU-Source-<sourceHash8>.zip` 附对应源码、构建脚本、依赖及校验记录。
- **QEMU 依赖** 包括 dtc `b6910bec`。Apple Silicon 包还静态链接 GLib 2.82.5、proxy-libintl 0.4、PCRE2 10.45 与 libffi 3.4.8。各组件的来源、哈希与库依赖许可统一收录在 `licenses/qemu.txt`，QEMU 与 dtc 适用的 GPL-2.0 全文见 `licenses/engine.txt`。
- **OpenOCD 配置脚本** 与本项目的虚拟调试桥 `openocd_proxy/bin/openocd` 配套使用。发行包选用 [Sysprogs OpenOCD 0.12.0](https://github.com/sysprogs/openocd)（2025-12-11）的 STM32F4/H7、接口与 Tcl 依赖，适用 GPL-2.0-or-later。仓库内 NanoXplore 两份配置适用 `BSD-3-Clause.txt`。`interface/simmaster.cfg` 为本项目原创。

---

## 4. 开源赛场、战车衍生资产与授权音乐归属

以下源自 RoboMaster 官方图纸与高校战队开源机械结构的 3D 衍生资产统一适用 **[CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)**（[法律正文](https://creativecommons.org/licenses/by-nc-sa/4.0/legalcode)）：

| 衍生资产 | 原开源作品与作者 | 来源链接 | SimMaster 修改摘要 |
| :--- | :--- | :--- | :--- |
| **2027 官方赛场与道具**<br>(`assets/arenas/`) | `RMU 2027 场地图纸 & 可移动道具开源`<br>DJI / RoboMaster 组委会 | [论坛 #1970956](https://bbs.robomaster.com/article/1970956) | STEP 轻量化压制为 `field.glb` / `props/*.glb`、MJCF 碰撞体与小地图；拆分可驱动关节与灯效子组件；修复漆线共面闪烁并统一右手 Z-up（米）坐标系。 |
| **轮腿步兵**<br>(`assets/robots/wheel_leg/`) | `【RM2026-串联腿步兵机械结构开源】`<br>南京航空航天大学金城学院 · Born of Fire 战队 | [论坛 #1938192](https://bbs.robomaster.com/article/1938192) | 二次修改与仿真适配：**调整电机型号、减速比、局部机械结构及控制板/传感器配置**（非原战队 1:1 实车参数，以 `robot.json` / `ecu.json` / `physics/mujoco.xml` 为准）；重建压缩网格、法线材质与运动学关节碰撞体。 |
| **过洞哨兵**<br>(`assets/robots/tunnel_sentry/`) | `【RM2026-元胤哨兵机器人机械结构开源】`<br>华南理工大学 · 华南虎战队 | [论坛 #1969791](https://bbs.robomaster.com/article/1969791) | 二次修改与仿真适配：**调整电机型号、减速比、局部机械结构及控制板/传感器配置**（非原战队 1:1 实车参数，以 `robot.json` / `ecu.json` / `physics/mujoco.xml` 为准）；重建分件材质、装甲挂点、折叠关节与碰撞体。 |

- **授权背景音乐**：《机甲之心》（`assets/audio/bgm/robot_heart.mp3`）由 **华南理工大学 · 华南虎战队 · RoboSouls** 创作，已取得华南理工大学华南虎战队授权用于 SimMaster 非商业展示与仿真体验，著作权归原作者及华南虎战队所有。
- **战队队徽**：`web/src/assets/images/credits/south-china-tigers.png`（华南理工大学 · 华南虎战队）与 `web/src/assets/images/credits/born-of-fire.png`（南京航空航天大学金城学院 · Born of Fire 战队）仅用于开源署名与授权致谢展示，标识权利归对应高校战队所有。
- **原创辅助资产**：机器人装甲板数字贴纸图集由脚本程序化绘制；独立体育馆外景（`assets/environments/shenzhen_bay_sports_center_gymnasium/`）由 SimMaster 原创构建。馆内使用 RoboMaster 字标、R 标与高校系列赛徽，旗帜题字使用演示新手书，其他文字用微软雅黑粗体离线栅格化。侧屏静帧来自 SimMaster 对上述赛场与道具的渲染。

---

## 5. 商标与官方视觉归属声明

- **RoboMaster / RMUC / RMUL** 名称与商标归 **SZ DJI Technology Co., Ltd.（深圳市大疆创新科技有限公司）/ RoboMaster 组委会** 所有。
- SimMaster 为社区非商业开源仿真项目，与大疆创新 / RoboMaster 组委会无官方从属或背书关系。

---

## 6. Chakra Petch SemiBold 字体许可（SIL OFL 1.1）

<details>
<summary>展开 SIL Open Font License 1.1 完整协议文本</summary>

~~~text
Copyright 2018 The Chakra Petch Project Authors (https://github.com/m4rc1e/Chakra-Petch.git)

This Font Software is licensed under the SIL Open Font License, Version 1.1.
This license is copied below, and is also available with a FAQ at:
http://scripts.sil.org/OFL


-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the fonts or their derivatives.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR
OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
OTHER DEALINGS IN THE SOFTWARE.
~~~

</details>
