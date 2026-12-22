# 桌宠重做：进度、待办与想法（2026-12-14）

协作项目：AmeMesh `桌宠重做与仓库规范化`（`proj_8246b85a9e`），交付档位 L1。
工作树：`D:/ametyping/.ame-worktrees/pet-femme-soule`，分支 `feature/pet-femme-soule`。

新角色：《Drunken Goddess Reflux / 酒鬼女神的酒诡》的恶魔酒保 Femme Soule（法姆）。核心功能不变，不再模拟敲键盘，外观和动效重新设计。

## 1. 已完成

### 1.1 本地皮肤包（T1）

素材只放在本机 `C:/Users/TOP/.ametyping/pet-packs/femme-soule/`，不进 Git。仓库里只有构建脚本 `tools/build-femme-pack.py` 和格式规范 `docs/pet-pack-spec.md`。

| 内容 | 数量与体积 | 来源 |
| :--- | :--- | :--- |
| 透明 VP9 WebM 动作 | 68 个，16.76 MB，24 fps | 游戏本体 `.pak` 内 2560×1440 绿幕原片，ffmpeg 抠像 |
| Ogg 音频 | 858 条，33.18 MB（144 SE + 6 ME + 708 条语音） | `.pak` 内音频，Oodle 解压 + vgmstream 解码 |
| RGBA 道具 PNG | 41 张（酒瓶、卡牌、钥匙、魂火、兔子玩偶） | 画集 `D:/DigitalArtbook/Illust/Item` |
| RGBA 像素图标 | 35 张 | 画集 `Illust/Achievement` |
| 吧台场景图 | `stage/bar_bg.png`、`stage/bar_counter.png` | 画集 PDF 第 45 页 |

语音实测：708 条，总时长 60.65 分钟，48 kHz 单声道，单条中位数 4.6 s，暂无文本标注。

### 1.2 桌宠引擎与副窗（T2，提交 `7c8025a`）

- 去掉 `uiohook-napi`。用户是否在电脑前改用 `powerMonitor.getSystemIdleTime()` 判断，拖拽结束改用 pointer capture。`app/` 不再有原生依赖。
- 新增 `app/pet/` 引擎：`pack-loader`、`state-machine`、`video-stage`、`particles-and-mascot`、`audio-engine`、`pet-renderer`。
  - 通过 `pet-pack://` 协议从本机目录流式读取素材，防路径穿越。没有皮肤包时用内置的无版权占位皮。
  - 按画面像素透明度判断鼠标是否点到角色，透明处点击穿透。
  - 状态：idle / thinking / waiting / approved / denied / done / sleep / drag，叠加醉意 A/B/C 三档，满 100 吐魂。
  - 右键吧台：投喂 12 款酒、抛硬币。
  - 右下角折叠态保留原 P 酱的全部功能，形象换成兔子玩偶 `Item_usagi.png`。
  - 音频按事件播放，`speak()` / `setTtsEndpoint()` 留给以后接 TTS。
- 主进程：审批后推送 `approved` / `denied`；旧配置 `scale: 0.36` 自动迁移；醉意、皮肤包、语音开关写进 `settings.json`。
- 4 个副窗（审批面板、早报、邮件、额度）改用公共样式 `app/pet/dialog-theme.css`（Pandemonium Dark 配色），去掉“糖糖”文案。
- 旧版糖糖代码和素材按用户决定保留不动（黑板 #29）。

### 1.3 顺手修的两个启动问题（T2B，同在 `7c8025a`）

| 问题 | 原因（实测） | 修法 |
| :--- | :--- | :--- |
| Windose 带模型拉起 OpenCode 时窗口闪退 | OpenCode v2.5.1 交互界面不认 `-m`，只有 `opencode run` 认 | 先用 `opencode api POST /api/session` 建好带模型的会话，再 `opencode -s <id>` 打开；Windows（`app/remote-control.js`）和 Linux（`headless/launch.js`）都改了 |
| 在 `.ame-worktrees` 下拉起 Codex 时闪退 | codex-cli 0.177.1 的 `-c` 把引号里的点也当层级分隔符 | `app/codex-trust.js` 改为一个内联表 `-c projects={'<path>'={trust_level='trusted'}}` |

### 1.4 验证（T3）

- `node --test app/*.test.js remote/test/launch-mesh-env.test.js remote/test/fleet.test.js`：107 项全部通过。
- `node remote/test/check-static.js`：通过（260 CJS + 157 ESM）。
- `git diff --check` 无错误；新增文件中没有 .webm/.ogg/.mp4。

### 1.5 提交后的外观打磨（黑板 #30、#31，**尚未提交**）

- 画布改为 16:9（基准 480×270），对照原游戏喝酒画面搭景：霓虹酒柜、羊头计分板（`FEMME` 醉意、`AI` 活跃会话数）、吧台、桌垫、三只 Shot 杯，waiting 时杯顶出现 `?`。
- 场景三档可切换：完整酒吧（默认）、透明背景加吧台、纯人物。
- 魂火分身前、身后两层绘制，有前后遮挡。
- 滚轮缩放（0.55–1.80），缩放时底边中心不动。
- 休眠改用闭眼动作 `standby_a_closed`。

## 2. 截图

截图里有游戏美术，所以不放进仓库，只留本机路径。截图在临时目录，可能会被清理，需要长期保留请移到别处。

- 16:9 完整酒吧待机：`C:/Users/TOP/AppData/Local/Temp/opencode/pet_t2_bar169_shots/pet_idle.png`
- 16:9 思考态加兔子玩偶：`C:/Users/TOP/AppData/Local/Temp/opencode/pet_t2_bar169_shots/pet_bar_full.png`
- 透明背景加吧台，等待审批：`C:/Users/TOP/AppData/Local/Temp/opencode/pet_t2_bar169_shots/pet_bar_transparent.png`
- 早期 8 种状态与 4 个副窗：`C:/Users/TOP/AppData/Local/Temp/opencode/pet_t2_shots/`
- 抠像质量检查：`C:/Users/TOP/AppData/Local/Temp/opencode/pet_pack_qa.png`

## 3. 还没做

| 事项 | 说明 |
| :--- | :--- |
| 提交 #30/#31 的打磨 | 9 个文件未提交，提交前要重跑单测 |
| 气泡位置 | 16:9 透明吧台模式下，“轮到你签契约啦”气泡下沿压到角尖几像素 |
| 合入 main | L1 只到分支提交，未合入、未推送、未部署 |
| 主目录仍有启动问题 | Windose 实际从 `D:/ametyping`（main）运行，合入前带模型拉起 OpenCode、在 `.ame-worktrees` 拉起 Codex 仍会闪退 |
| 改名与仓库整理 | 定新名字；清理根目录杂物（mp3/wav/zip/`Microsoft/`/`.magpie-backups/`/`*.bak-*`）；hook 脚本收进子目录；`app/` 拆分桌宠界面与会话内核；加根 `package.json`；更新 README、打包名、安装脚本里的 GitHub 地址 |
| 旧版糖糖归档 | 改名阶段统一建归档分支再清理 |
| Windose 网页桌面主题 | 新桌宠用顺手后再做，可沿用 Pandemonium Dark 配色 |
| 语音模型 | 见第 4 节，3 个问题待定 |
| 语音控制 | 未开始 |
| 看门狗 | 项目看门狗已暂停，继续推进时要恢复 |

已知限制：

- OpenCode 服务端建会话时不检查模型名是否存在，写错的模型要到第一次提问才报错。
- Codex 已把 `-c` 标为弃用，以后可能移除，届时信任目录要改写 `config.toml`。
- Codex 新传参没在真实终端里目视确认信任弹窗消失，`greet` 自动确认仍作兜底。

## 4. 想法

### 语音模型（TTS）

- 用 GPT-SoVITS 在 60 分钟干声上微调。开工前到 GitHub 确认当前版本和训练要求；训练耗时没实测过，以实际为准。
- 文本标注优先从 `.pak` 里提取官方日文台词表，按语音 ID 对应；对不上的用 Whisper / FunASR 转写再抽查。
- 清洗：去掉短于 1 s 的，切分长于 10 s 的，剔除 `drink`、`puke` 里的非语言声音。
- 推理时按状态选参考音频（问候用 `welcome`，拒绝用 `reject`），语气跟状态一致。
- 固定台词提前生成好放进皮肤包，只有动态文本实时合成。
- 用日语数据说中文大概率带口音，要先接受这个预期。
- 待定：以中文还是日语为主；在 dell97 还是本机 5080 训练；是否先提取官方台词表。
- 声音属于真人声优，数据和模型只在本机或私有 NAS 自用。

### 语音控制

- 不用训练：按键说话 + SenseVoice / faster-whisper 识别，接现有 `remote-control.js` 接口，再用 TTS 回答。
- 批准权限这类操作，语音触发后要再确认一次。

### 其他

- 官方简中台词也可以拿来当气泡文案，比自己编的更贴人设。
- 计分板现在显示醉意和会话数，也可以换成额度余量或任务进度。
- 35 个成就图标可以做成里程碑，比如测试全绿、任务结项时点亮。
- 醉意目前只靠投喂增长，可以考虑和 AI 用量挂钩。
- 皮肤包格式是通用的，以后糖糖也能打包成一个皮肤包，和法姆互相切换。
