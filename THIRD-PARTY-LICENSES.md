# Third-Party Licenses, Asset Attributions & Trademark Notices

> **Dual-Licensing Scope / 代码与官方衍生资产许可分界**：
> - **SimMaster 源代码、构建脚本、通信协议与原创文档**采用 **MIT License**（见根目录 [LICENSE](./LICENSE)）。
> - **源自 DJI / RoboMaster 官方图纸与社区开源模型的 3D 赛场、道具与标准战车衍生文件**（位于 `assets/arenas/`、`assets/robots/`）沿用原协议 **Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0)**，**严禁用于商业用途**。
> - 桌面发行包随附的第三方原始许可全文统一归档于 `licenses/` 目录（如 `licenses/chromium.html`、`licenses/electron-LICENSE.txt`、`licenses/koffi-LICENSE.txt`、`licenses/mujoco-LICENSE.txt`）。

---

## 1. Web Frontend, Desktop Shell & Core Engine

### 1.1 Desktop Shell (Electron / Node.js)

| Component | Version | License | Source / Copyright |
| :--- | :--- | :--- | :--- |
| Electron | 35.x | MIT (`licenses/electron-LICENSE.txt`) | Copyright (c) Electron contributors · https://github.com/electron/electron |
| Chromium (bundled with Electron) | Electron 35 runtime | BSD-3-Clause & third-party (`licenses/chromium.html`) | Copyright The Chromium Authors · https://www.chromium.org/ |
| koffi | 2.10.x | MIT (`licenses/koffi-LICENSE.txt`) | Copyright (c) Niels Martignène · https://github.com/Koromix/koffi |

### 1.2 Web Application & UI (TypeScript / React / Three.js)

| Component | Version | License | Source / Copyright |
| :--- | :--- | :--- | :--- |
| Three.js (`three`) | 0.175.x | MIT | Copyright (c) Three.js Authors · https://github.com/mrdoob/three.js |
| React & React DOM (`react`, `react-dom`) | 19.x | MIT | Copyright (c) Meta Platforms, Inc. and affiliates · https://github.com/facebook/react |
| Zustand | 5.x | MIT | Copyright (c) Paul Henschel · https://github.com/pmndrs/zustand |
| Lucide React (`lucide-react`) | 0.475.x | ISC | Copyright (c) Lucide Contributors · https://github.com/lucide-icons/lucide |
| protobufjs | 7.4.x | BSD-3-Clause | Copyright (c) Daniel Wirtz · https://github.com/protobufjs/protobuf.js |
| meshoptimizer (JS/WASM) | 0.22.x | MIT | Copyright (c) Arseny Kapoulkine · https://github.com/zeux/meshoptimizer |
| mujoco-js | 0.0.x | MIT (wraps MuJoCo Apache-2.0) | https://github.com/zalo/mujoco_wasm |
| fflate | 0.8.x | MIT | Copyright (c) Arjun Barrett · https://github.com/101arrowz/fflate |
| Trystero | 0.21.x | MIT | Copyright (c) Dan Motzenbecker · https://github.com/dmotz/trystero |
| node-qrcode (`qrcode`) | 1.5.x | MIT | Copyright (c) Ryan Day · https://github.com/soldair/node-qrcode |
| Chakra Petch SemiBold | 1.000 | SIL OFL 1.1 (see §8) | Copyright 2018 The Chakra Petch Project Authors · https://github.com/google/fonts/tree/main/ofl/chakrapetch |

### 1.3 Local Engine & Sensor Runtime (.NET 8 / C#)

| Component | Version | License | Source / Copyright |
| :--- | :--- | :--- | :--- |
| .NET Runtime & Libraries | 8.0.x | MIT | Copyright (c) .NET Foundation and Contributors · https://github.com/dotnet/runtime |
| SkiaSharp | 2.88.9 | MIT | Copyright (c) Microsoft Corporation · https://github.com/mono/SkiaSharp |

---

## 2. Native 3D Rendering Engine (`SimRender` · C++17 / HLSL)

| Component | Version | License | Source / Copyright |
| :--- | :--- | :--- | :--- |
| DiligentCore (Diligent Engine) | v2.5.6 | Apache-2.0 | Copyright (c) 2019-2026 Diligent Graphics LLC · https://github.com/DiligentGraphics/DiligentCore |
| Dear ImGui | v1.91.9b | MIT | Copyright (c) 2014-2026 Omar Cornut · https://github.com/ocornut/imgui |
| cgltf | v1.15 | MIT | Copyright (c) 2018-2026 Johannes Kuhlmann · https://github.com/jkuhlmann/cgltf |
| meshoptimizer (C++ static decoder) | v0.22 | MIT | Copyright (c) Arseny Kapoulkine · https://github.com/zeux/meshoptimizer |
| libwebp (`webpdecoder`) | v1.5.0 | BSD-3-Clause | Copyright (c) Google Inc. · https://chromium.googlesource.com/webm/libwebp |
| stb_image | f056911 | MIT / Public Domain | Copyright (c) 2017 Sean Barrett · https://github.com/nothings/stb |
| DirectX Shader Compiler (`dxcompiler.dll`, `dxil.dll`, Windows only) | Windows SDK 10.0.26100 | NCSA / MIT-style | Copyright (c) Microsoft Corporation · https://github.com/microsoft/DirectXShaderCompiler |

> **Apache-2.0 Notice (DiligentCore)**：SimRender 静态链接了基于 Apache License 2.0 发布的 DiligentCore，完整协议文本见 https://www.apache.org/licenses/LICENSE-2.0 。

---

## 3. Physics Engine (`SimMaster.Physics` · Native C Library)

| Component | Version | License | Source / Copyright |
| :--- | :--- | :--- | :--- |
| MuJoCo (`mujoco.dll` / `libmujoco.so` / `libmujoco.dylib`) | 3.17.0 | Apache-2.0 (`licenses/mujoco-LICENSE.txt`) | Copyright (c) DeepMind Technologies Limited · https://github.com/google-deepmind/mujoco |

> **Apache-2.0 Notice (MuJoCo)**：SimMaster 本地引擎在进程内通过原生 C 动态库调用基于 Apache License 2.0 发布的 MuJoCo 物理引擎，完整协议文本见随附的 `licenses/mujoco-LICENSE.txt` 或 https://www.apache.org/licenses/LICENSE-2.0 。

---

## 4. MCU Co-Simulation Components

- **RMPP 出厂固件**由战队提供，离线适配 2027 裁判通信协议并裁剪调试符号。机器人包内的 `firmware/*.elf` 由固件作者保留权利。
- **Renode 1.17.1** 随桌面发行包提供便携运行时（`resources/runtime/renode/`）及其组件许可文件。Renode 主程序采用 BSD-3-Clause，Copyright © Antmicro。https://github.com/renode/renode
- **SimMaster.OpenOcd** 为本项目自研虚拟调试桥。使用实体探针时通过进程外命令行与 TCP 接口调用用户本机安装的 **OpenOCD**（GPL-2.0-or-later）。https://openocd.org/

---

## 5. Development & Build Tools (Not Distributed in Release Builds)

- **Vite** (`6.x`, MIT) / **TypeScript** (`5.7.x`, Apache-2.0) / **Tailwind CSS** (`4.x`, MIT) / **Vitest** (`3.x`, MIT) / **jsdom** (`26.x`, MIT)
- **electron-builder** (`25.x`, MIT) / **@gltf-transform** (`4.x`, MIT) / **sharp** (`0.34.x`, Apache-2.0)
- **xUnit** (`2.9.2`, Apache-2.0) / **Microsoft.NET.Test.Sdk** (`17.11.1`, MIT)
- **CMake** (BSD-3-Clause) / **Ninja** (Apache-2.0)
- **Microsoft Visual Studio Build Tools & Windows SDK**（仅 Windows 源码编译期按微软官方条款由开发者本机安装，不随仓库或发行包再分发）

---

## 6. Derivative Arena, Prop & Robot Assets (CC BY-NC-SA 4.0)

以下源自官方赛场图纸与开源战车模型的衍生资产统一适用 **Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International (CC BY-NC-SA 4.0)**：
- 协议摘要：https://creativecommons.org/licenses/by-nc-sa/4.0/
- 法律正文：https://creativecommons.org/licenses/by-nc-sa/4.0/legalcode

### 6.1 RMUC 2027 (7V7) & RMUL 2027 (3V3 / 1V1) 赛场与道具资产
- **原作品**：RoboMaster 2027 官方开源赛场图纸（RMUC 7V7 / RMUL 3V3 / RMUL 1V1）
- **原作者 / 许可方**：DJI / RoboMaster Organizing Committee（大疆创新 / RoboMaster 组委会）
- **官方下载页**：https://bbs.robomaster.com/article/1970956?source=4
- **SimMaster 所作编辑与修改摘要**：
  1. 将官方 STEP 图纸转换与轻量化为运行时渲染网格（`field.glb`、`props/*.glb`）、开源 MuJoCo MJCF 碰撞模型（`assets/arenas/*/physics/arena.xml`）和俯视小地图（`minimap*.png`）；
  2. 将基地、前哨站、飞镖发射站、能量机关、科技核心拆分为可独立驱动姿态与灯效的子组件（`assets/arenas/rmuc2027_7v7/physics/props.xml`）；
  3. 修复地面漆线共面闪烁（Z-fighting），补充 PBR 纹理、贴纸挂接与暗场灯光基准，并按 2027 官方协议统一右手 Z-up（米）坐标系。

### 6.2 轮腿步兵与过洞哨兵 (`assets/robots/`)

- 轮腿步兵根据 26 串联腿总装的 SolidWorks 多色导出模型重建，保留装甲平面，拆分锐边法线与材质，适配 MuJoCo 关节和碰撞。
- 过洞哨兵源自华南理工大学华南虎战队开源的 2026 元胤哨兵机械结构图纸，经南京邮电大学 Potential 战队的 RMLAB 转换，SimMaster 重建分件材质、法线、装甲挂点和碰撞模型。
- 机器人装甲编号图集按制作规范给出的安装尺寸，由 SimMaster 的 CAD 脚本绘制数字轮廓。

RMLAB 转换成果随附许可全文

~~~text
MIT License

Copyright (c) 2026 南京邮电大学Potential战队

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
~~~

---

## 7. Trademark & Brand Assets Notice (商标与官方视觉归属声明)

- `assets/images/brand/` 下的官方标志（`emblem.png`、`wordmark.png`）以及 **RoboMaster / RMUC / RMUL** 名称与商标归 **SZ DJI Technology Co., Ltd.（深圳市大疆创新科技有限公司）/ RoboMaster 组委会** 所有。
- SimMaster 为社区开源非商业仿真项目，与大疆创新 / RoboMaster 组委会无官方从属或背书关系；上述视觉素材仅用于非商业 RoboMaster 赛事仿真界面展示。

---

## 8. Chakra Petch SemiBold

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
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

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
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
DEALINGS IN THE SOFTWARE.
~~~
