# 桌宠（Femme Soule）技术说明

2026-12-14 的开发状态，供讨论优化方案用。素材的逐项清单见 [pet-asset-list.md](pet-asset-list.md)，皮肤包格式见 [pet-pack-spec.md](pet-pack-spec.md)，任务进度和待办见 [pet-redesign-status.md](pet-redesign-status.md)（主控会话维护）。

## 1. 现状一览

| 项目 | 状态 |
| :--- | :--- |
| 开发位置 | 工作树 `D:/ametyping/.ame-worktrees/pet-femme-soule`，分支 `feature/pet-femme-soule` |
| Git | 比 `main` 多 1 个提交 `7c8025a`（第一阶段）；之后的吧台场景等改动未提交；分支没有远端，未推送 |
| 桌面上运行的桌宠 | 就是这个工作树：`electron.exe D:\ametyping\.ame-worktrees\pet-femme-soule\app`，监听 `127.0.0.1:3940` |
| 素材 | 只在本机 `C:/Users/TOP/.ametyping/pet-packs/femme-soule/`，不进 Git |
| 测试 | `node --test app/*.test.js`：72 项全部通过 |
| 运行环境 | Electron 33（复用主仓库 `D:/ametyping/app/node_modules/electron`），纯 JS，已去掉原生键盘钩子 `uiohook-napi` |

1:1 下各状态的实机截图（从左到右、从上到下）：待机、思考（三杯显示三个会话）、等你审批、酒杯轮盘结果、选酒菜单、抛硬币、透明背景模式、面板收起（兔子玩偶）、无皮肤包时的内置占位皮。

![1:1 各状态](pet-shots/overview_1x1.png)

三种画面比例（1:1、4:3、16:9）：

![画面比例](pet-shots/aspects.png)

> `docs/pet-shots/` 里的截图含游戏美术，目录自带 `.gitignore`，不会被提交。

## 2. 整体结构

```text
游戏本体 .pak/.utoc/.ucas ─┐
画集 D:/DigitalArtbook ────┼─► tools/build-femme-pack.py ─► ~/.ametyping/pet-packs/femme-soule/
                           │   （离线构建，只读源文件）        manifest.json + anims/ audio/ items/ icons/ stage/
                           │
Electron 主进程 app/main.js ─► pet-pack:// 协议读皮肤包 ─► 渲染进程 app/index.html（Canvas 2D）
        ▲                                                       │
        └──── 127.0.0.1:3940 收 Claude/Codex/OpenCode 等钩子事件 ─┘ 通过 IPC 推送 claude / panel 事件
```

- **皮肤包和代码分离**：仓库里只有构建脚本、格式规范和渲染代码。没有皮肤包时，桌宠自动换成内置的矢量占位皮（几何酒杯 + 矢量小兔），所有状态照常可用。
- **`pet-pack://` 协议**：主进程注册，只允许读 `~/.ametyping/pet-packs/<packId>/` 之内的文件，拦截 `..`、反斜杠、盘符和 `%2e` 编码的路径穿越；转发 `Range` 请求，`<video>` 可以流式播放。

## 3. 离线构建（tools/）

| 文件 | 行数 | 职责 |
| :--- | ---: | :--- |
| `build-femme-pack.py` | 592 | 主流程：解析 `.pak` 索引、并行转码 68 个动画、并行解码音频、复制道具/图标、写 `manifest.json` |
| `femme_pack_iostore.py` | 263 | UE5 IoStore（`.utoc/.ucas`）读取、Oodle 解压、UEBA Bink 音频解码 |
| `femme_pack_stage.py` | 254 | 吧台场景：画集 P45 酒柜背景与留声机抠图、游戏贴图（木纹、桌垫）、酒杯与硬币精灵帧 |

关键技术点：

| 环节 | 做法 |
| :--- | :--- |
| 动画 | `.pak` 里的 mp4 未加密未压缩，按索引偏移直接读出。原片 2560×1440 纯绿幕，`ffmpeg colorkey + despill` 抠像，裁掉空白，统一按 1440→480 px 的比例缩放（换动作时人物大小不变），输出 `libvpx-vp9 yuva420p` |
| 玩家手部动画 | 13 个带哥特画框的片子先按实测内框裁掉画框再抠像 |
| 音频 | `.utoc/.ucas` 用 Oodle 压缩，借用本机另一款游戏的 `oo2core_7_win64.dll` 解压；从 `.uasset` 取 28 字节 UEBA 头拼上 `.ubulk` 数据，用 `vgmstream-cli` 解码（ffmpeg 自带的 binka 解码器对 UE5 音频输出是噪声），再转 Ogg |
| 贴图 | 从 `.uasset` 找 `PF_DXT1/DXT5/BC7/B8G8R8A8` 和 mip0 尺寸，用 Pillow 的 `bcn` 解码 |
| 留声机 | 从画集 P45 原画用 OpenCV GrabCut 抠出，保留最大连通块 |

外部依赖：ffmpeg（WinGet 版 8.1.1）、vgmstream-cli、本机 Steam 库里的 Oodle DLL、PyMuPDF、Pillow、numpy、OpenCV（可选，缺了就跳过留声机）。

> OpenCV 目前装在临时目录 `C:/Users/TOP/AppData/Local/Temp/opencode/pylib`，构建时要设 `PYTHONPATH`。不要装进 Anaconda base 环境：装 `opencv-python-headless` 5.x 会把 numpy 升到 2.x，和 scipy、numba 冲突（实测发生过，已恢复）。

构建命令：

```powershell
$env:PYTHONPATH = "C:\Users\TOP\AppData\Local\Temp\opencode\pylib"
python tools\build-femme-pack.py --workers 8          # 增量：已存在的文件跳过
python tools\build-femme-pack.py --workers 8 --force  # 全量重建
```

整包构建约 10 分钟（主要是 858 条音频），增量重建吧台场景只需删掉 `stage/` 目录再跑。

## 4. 运行时（app/）

### 4.1 模块

| 文件 | 行数 | 职责 |
| :--- | ---: | :--- |
| `main.js` | 501 | 主进程：窗口、托盘与右键菜单、设置持久化、画面比例与缩放、`pet-pack://`、空闲检测（`powerMonitor`） |
| `main-gestures.js` | 324 | 拖动与缩放手势、会话面板（bubble）窗口、兔子玩偶折叠态、给桌宠推送 `panel`（含最近 3 个会话） |
| `main-sessions.js` | 513 | 会话表、钩子 HTTP 服务、权限卡片；审批结束时推送 `approved` / `denied` |
| `main-demo.js` | 195 | 截图自测（`AME_DEMO_PET`） |
| `pet/pack-loader.js` | 137 | 皮肤包读取与协议（主进程） |
| `pet/state-machine.js` | 466 | 纯状态机，可在 Node 里单测：宿主状态 × 醉意档、喂酒、吐魂、抛硬币、酒杯轮盘、戳她、休眠 |
| `pet/video-stage.js` | 346 | 双 `<video>` 预加载无缝切换、按统一比例尺绘制人物、内置占位皮、像素级点击穿透 |
| `pet/bar-stage.js` | 261 | 吧台场景：酒柜背景、计分小牌、吧台木纹、桌垫 |
| `pet/bar-glasses.js` | 224 | 三只酒杯：原版精灵帧动画、会话状态着色、轮盘结果标签 |
| `pet/bar-props.js` | 292 | 吧台道具：酒瓶与选酒菜单、硬币、留声机、三把钥匙、右下角缩放三角 |
| `pet/particles-and-mascot.js` | 408 | 魂火（分前后两半实现遮挡）、庆祝粒子、等待徽章、兔子玩偶、对话气泡 |
| `pet/audio-engine.js` | 122 | 按事件播放音效/语音，带冷却；预留 TTS 接口 `speak()` |
| `pet/pet-renderer.js` | 533 | 主循环、输入分发、IPC 绑定、调试接口 `window.__petDebug` |
| `pet/dialog-theme.css` | 170 | 4 个副窗（会话面板、早报、邮件、额度）的 Pandemonium Dark 主题 |

所有文件都在项目 800 行硬上限以内。

### 4.2 每帧的绘制顺序（远到近）

1. 酒柜背景（0.8 px 模糊、压暗），随鼠标移动 0.35 倍；
2. 计分小牌，0.6 倍；
3. 身后半圈的魂火；
4. 法姆，1 倍视差，拖动时有弹簧倾角；
5. 吧台木纹、桌垫、三只酒杯、吧台道具；
6. 身前半圈的魂火、粒子、兔子玩偶、对话气泡。

画完后把画布缩到 1/4 读 alpha，鼠标所在像素 alpha > 20 才接收点击，其余区域点击穿透到桌面。

### 4.3 状态与交互

| 输入 | 表现 |
| :--- | :--- |
| AI 开始任务（`thinking`） | 洗杯动画，人物换思考动作，魂火绕身，思考越久魂火等级越高 |
| 等你审批（`waiting`） | 期待动作，对应的杯子是粉色并浮现 `?`，左上角出现提醒卡牌 |
| 审批通过 / 拒绝 | 兴奋 / 黑化表情约 2 秒 |
| 完成（`done`） | 胜利动作 + 庆祝粒子 |
| 三只杯子 | 最近 3 个会话：蓝=进行中，粉=等审批，金=完成，灰=空闲；点击打开该会话的面板 |
| 点空杯子 | 酒杯轮盘：1°/3°/9° 随机，你挑一杯，她喝另一杯；她喝的度数 ×4 计入醉意 |
| 点酒瓶 | 弹出 12 瓶酒，选一瓶请她喝（纯净水醒酒） |
| 点硬币 | 原版硬币帧旋转两圈后落地，显示 YES / NO |
| 点留声机 / 钥匙 | 一句台词 / 钥匙名字 |
| 醉意 | 0–39 清醒、40–79 微醺、80–99 烂醉，各有一套待机动作；≥100 吐魂，吐出可点击收集的魂火，醉意清零 |
| 长时间无操作或深夜 | 闭眼休眠 |
| 右下角小三角 | 拖动缩放，0.55–1.8 倍，左上角不动 |
| 右键 | 菜单：吧台场景（完整 / 透明背景 / 纯人物）、画面比例、大小、皮肤包、音效与语音开关等 |

## 5. 自测方法

```powershell
$env:AME_PROFILE = "$env:TEMP\pet_demo_profile"   # 临时配置，不碰正式 settings.json
$env:AME_PORT = "3999"                            # 不和正在运行的桌宠抢 3940
$env:AME_DEMO = "C:\path\to\shots"
$env:AME_DEMO_PET = "1"
$env:AME_DEMO_ASPECTS = "1:1,4:3,16:9"
$env:AME_DEMO_MODES = "idle,bar_full,waiting,shot,menu,coin,bar_transparent,collapsed,placeholder"
& D:\ametyping\app\node_modules\electron\dist\electron.exe D:\ametyping\.ame-worktrees\pet-femme-soule\app
```

每种比例 × 状态输出一张 `pet_<比例>_<状态>.png`，再截 4 个副窗。设 `AME_DEMO_SKIP_DIALOGS=1` 可跳过副窗。

## 6. 已知问题

看本文开头的截图能发现的问题：

| 问题 | 位置 |
| :--- | :--- |
| 1:1 下吧台右侧太挤：三把钥匙、硬币、兔子玩偶挤在一起，硬币很难看清 | `bar-props.js` 的布局 |
| 1:1 下留声机被画面左边缘切掉一部分 | 同上 |
| 计分小牌在小尺寸下字很小 | `bar-stage.js` 的 `drawScoreboard` |
| 酒杯轮盘醉意涨得快：一杯 9° 就 +36，两杯接近吐魂 | `state-machine.js` 的 `pickShot` |
| 音频分类靠文件名前缀猜，没有逐条听过，可能有归错的 | `femme_pack_iostore.py` 的 `classify_audio` |
| 708 条语音没有文本标注，气泡台词是另写的，和语音内容对不上 | — |
| 内置占位皮只有杯子，没有吧台道具 | `bar-props.js` 依赖皮肤包 |

试过但效果不好、已撤掉的：

- **计分板和山羊头骨的 3D 渲染**：游戏里它们只有 3D 模型。用程序从模型渲染了一张正面图，但游戏用的是风格化着色（描边、色阶），简单光照渲染出来发灰发平，和手绘画风不搭。
- **后排霓虹酒瓶**：用户觉得多余，已去掉。
- **画集原画里的沙漏**：抠图边缘不干净。

## 7. 可以讨论的方向

| 方向 | 说明 | 难点 |
| :--- | :--- | :--- |
| 3D 道具风格化渲染 | 用 Blender 给留声机、计分板等做卡通材质和描边，渲染成 2D 图 | 每个道具都要手调，工作量大 |
| 布局按比例重排 | 1:1 和 4:3 只放少量道具，16:9 放全 | 需要给每种比例单独排版 |
| 语音转写 | 用 Whisper 给 708 条语音生成日文字幕，按内容重新分类，气泡显示原台词 | 需要跑一次批处理，台词还要翻译 |
| 本地 TTS | `audio-engine.js` 已留 `speak(text)` 和 `setTtsEndpoint(url)` 接口，可接 GPT-SoVITS 等用法姆的声音读新台词 | 需要训练声音模型 |
| 更多原版素材 | 金/银钥匙的魂火动画、卡牌各等级贴图都已在游戏包里定位，还没接入 | 见素材清单第 7 节 |
| 合入 main | 按 L1 规则要用户确认；旧版糖糖代码暂时保留，等仓库规范化阶段统一归档 | — |
