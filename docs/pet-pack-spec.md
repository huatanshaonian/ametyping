# Desktop Pet Pack Specification (`schemaVersion: 1`)

本规范定义本地桌宠皮肤包（Pet Pack）的目录结构、`manifest.json` 数据契约、渲染锚点约定以及动作/音频语义分类映射。

> **合规边界**：本仓库仅存放皮肤包规范与离线构建脚本（如 `tools/build-femme-pack.py`），**不包含任何商业游戏或画集的图像、视频与音频资源**。真实皮肤包产物默认由用户在本地构建至 `~/.ametyping/pet-packs/<packId>/`，由 Electron 主进程通过白名单本地路径/自定义协议按需加载；皮肤包缺失时宿主自动回退至内置无版权占位皮。

---

## 1. 目录结构

```text
~/.ametyping/pet-packs/<packId>/
├── manifest.json          # 皮肤包总清单（UTF-8 JSON）
├── anims/                 # 透明通道 VP9 WebM 动作视频（yuva420p, 24fps）
│   └── <animId>.webm
├── audio/                 # Chromium 原生可播音频（Ogg Vorbis）
│   └── <audioId>.ogg
├── items/                 # 透明 RGBA 道具 / 卡牌 / 钥匙 / 粒子 / 挂件 PNG
│   └── <filename>.png
└── icons/                 # 统一 RGBA 像素成就 / 状态徽章 PNG（256×256）
    └── <filename>.png
```

---

## 2. `manifest.json` Schema

### 2.1 顶层字段

| 字段 | 类型 | 必填 | 说明 |
| :--- | :--- | :---: | :--- |
| `schemaVersion` | `number` | 是 | 固定为 `1` |
| `id` | `string` | 是 | 皮肤包唯一 ID（目录名，如 `"femme-soule"`） |
| `name` | `string` | 是 | 展示名称 |
| `mascot` | `string` | 否 | 右下角面板折叠态专属小挂件相对路径（如 `"items/Item_usagi.png"`，替代原 P 酱折叠态形象） |
| `mascotIcon` | `string` | 否 | 折叠态像素风备选/托盘徽章相对路径（如 `"icons/Achievement_32.png"`） |
| `stage` | `StageSpec` | 否 | 吧台场景素材：`bg`（吧台后的酒柜）、`props.gramophone`（留声机）、`wood`（吧台木纹）、`mat`（桌垫）、`glass`（酒杯精灵帧：`start` / `loop` / `select` / `shuffle` 帧列表、对应 `*Frames` 原始帧号、`fps`、`width` / `height`、`baseY` / `bodyHeight`）、`coin`（抛硬币帧 `spin` / `spinFrames` 与两面 `faceYes` / `faceNo`） |
| `canvas` | `CanvasSpec` | 是 | 桌宠逻辑画布基准尺寸与安全留白比例 |
| `theme` | `ThemeSpec` | 否 | 配套桌面副窗（审批/早报/邮件/额度）色板变量 |
| `anims` | `Record<string, AnimEntry>` | 是 | 动作资源字典，键为语义化 `animId` |
| `audio` | `Record<string, AudioEntry>` | 否 | 音频资源字典，键为 `audioId` |
| `items` | `Record<string, ItemEntry>` | 否 | 道具/粒子/挂件静态图字典 |
| `icons` | `Record<string, IconEntry>` | 否 | 成就/状态图标字典 |
| `bindings` | `Record<string, string \| string[]>` | 是 | 宿主状态机事件 → `animId` 绑定表 |
| `audioBindings` | `Record<string, string[]>` | 否 | 宿主状态机/交互事件 → 精选 `audioId` 列表 |
| `notes` | `string[]` | 否 | 构建期附加说明或跳过的非兼容资源备注 |

### 2.2 `CanvasSpec` 与底边锚点约定

```json
{
  "width": 320,
  "height": 320,
  "padTopRatio": 0.22,
  "padSideRatio": 0.15
}
```

- **画面比例**：`canvas.height` 固定，宽度由用户设置 `aspect`（`1:1` 默认 / `4:3` / `16:9`）决定，主进程按 `height × ratio` 设置窗口宽度。
- **统一世界尺度**：所有角色动作按同一参考基准缩放（例如 1440p 原片统一按 `refHeight / 1440` 等比缩放），切动作时角色头身比例保持恒定，不因单帧裁切宽窄不同而跳变。
- **底边对齐**：渲染层以画布底部中心 `(canvas.width / 2, canvas.height)` 为锚点绘制角色视频帧：
  - `bottomGapPx === 0` 表示该动作底边已严丝合缝贴齐窗口/任务栏下沿（包括原本悬空的趴卧/融化态，在离线裁切阶段已将底边贴齐前景下沿）。
  - 若某动作 `bottomGapPx > 0`，渲染层可将其向下微调相应逻辑像素或保留自然留白。
- **安全留白**：上方预留 `padTopRatio`（约 22%）、左右各预留 `padSideRatio`（约 15%），供悬浮粒子、折叠态未读挂件、抛起道具及拖拽弹簧倾角使用，避免被窗口裁切。
- **点击穿透**：宿主通过 Canvas 2D 绘制当前 `<video>` 帧及叠加层，按指针处像素 Alpha（推荐阈值 `alpha > 20`）驱动 `pet.setHit(bool)`，实现不规则透明轮廓精准穿透。

### 2.3 `AnimEntry`

```json
{
  "file": "anims/bow.webm",
  "source": "Fam/T_FAM_BOW_A.mp4",
  "group": "action",
  "width": 344,
  "height": 480,
  "fps": 24,
  "durationMs": 1417,
  "loop": false,
  "bottomGapPx": 0,
  "sourceBottomGapPx": 0,
  "hasAlpha": true
}
```

- `group` 取值：`"standby_a" | "standby_b" | "standby_c" | "action" | "player"`
- 编码硬要求：`libvpx-vp9`、`-pix_fmt yuva420p`、`-auto-alt-ref 0`、流标签 `alpha_mode=1`、宽高均为偶数，确保 Electron/Chromium `<video>` 原生硬件/软件透明解码。

### 2.4 `AudioEntry`

```json
{
  "file": "audio/se_cointoss.ogg",
  "source": "SE/Cointoss",
  "kind": "se",
  "category": "coin",
  "durationMs": 612
}
```

- `kind` 取值：`"se"`（音效）、`"me"`（短音乐特效）、`"voice"`（角色语音）
- `category` 语义分类表：

| `category` | 含义与适用触发点 |
| :--- | :--- |
| `welcome` | 启动欢迎、开场问候、推门铃声 |
| `shuffle` | `thinking` 起手洗牌/切瓶/回合开始 |
| `cheers` | 干杯、举杯、碰杯 |
| `drink` | 饮酒吞咽与酒后反应 |
| `puke` | 醉意爆表吐魂演出 |
| `proposal` | `waiting` 等待审批/选项提示/规则弹窗 |
| `accept` | `approved` 审批通过、确认反馈、获得灵魂/钥匙 |
| `reject` | `denied` 审批拒绝、取消、错误/锁定反馈 |
| `victory` | `done` 任务完工庆祝、升级/胜利短曲 |
| `click` | 普通点击、切换标签、翻页、菜单交互 |
| `coin` | 抛硬币决策与金币声 |
| `bell` | 摇铃提醒、门铃强提示 |
| `trick` | 其余卡牌/道具演出音效与语音 |
| `chat` | 空闲日常短闲聊语音 |
| `ambient` | 魂火循环光晕、环境/脚步声 |
| `system` | 设置、暂停、退出等系统菜单语音 |
| `story` | 剧情/结局语音存档（按需选用） |

### 2.5 `ItemEntry` & `IconEntry`

```json
{
  "file": "items/Item_Bottle_Water.png",
  "category": "bottle",
  "width": 1080,
  "height": 1080
}
```

- `items.<id>.category` 取值：`"bottle"`（投喂饮品）、`"card"`（卡牌/提示卡）、`"key"`（审批/解锁钥匙）、`"spirit"`（魂火悬浮粒子）、`"mascot"`（折叠态未读小挂件）。
- `icons.<id>`：统一 `RGBA` 格式的 `256×256` 像素徽章，用于系统托盘、副窗状态角标或成就图鉴。

---

## 3. 宿主状态机绑定表（`bindings`）

供 `app/pet/` 引擎读取（若某字段为空数组或动作缺失，引擎应安全回退至 `idleA[0]` 或内置占位皮）：

| 绑定键 | 对应宿主事件 / 交互 | 行为说明 |
| :--- | :--- | :--- |
| `welcome` | 启动 / 唤醒 | 播放一次开场鞠躬，随后切入 `idle` |
| `idleA` | `idle`（清醒档，醉意 0–40%） | 首位为默认眨眼基态，定时随机切表情差分 |
| `idleB` | `idle`（微醺档，醉意 40–80%） | 亢奋待机 / 摇摆节奏循环 |
| `idleC` | `idle`（烂醉档，醉意 80–99%） | 探头、晕晃、只伸手抛杯、融化趴边 |
| `thinking` | `pet.onClaude('thinking')` | 首位起手过渡，后续循环期待/审视态 + 魂火粒子 |
| `waiting` | `pet.onClaude('waiting')` | 强提醒期待态，持续等待用户审批/回复 |
| `approved` | `pet.onClaude('approved')` | 审批通过瞬态反馈（播放一次回落） |
| `denied` | `pet.onClaude('denied')` | 审批拒绝瞬态反馈（黑化/嫌弃 2s 回落） |
| `done` | `pet.onClaude('done')` | 完工庆祝（播放 3–4s 回落 `idle`） |
| `donePartial` | `pet.onClaude('done-partial')` | 部分完成温和收尾 |
| `drinkA` / `drinkB` / `drinkC` | 右键喂酒（按当前醉意档） | 依次播放干杯与饮酒动画 |
| `puke` | 醉意 ≥ 100% | 吐魂演出并生成可点击魂火粒子，结束后清零醉意 |
| `drag` | `pet.onWinMove(dx, dy)` | 拖拽拎起时的受惊表情 + Canvas 弹簧倾角 |
| `sleep` | 长时挂机 / 深夜模式 | 趴边融化或闭眼休眠态 |
| `coinToss` / `bell` | 右键彩蛋 / 摇铃强提醒 | 第一人称手部透明演出覆盖层 |
| `mascot`（顶层字段） | `pet.onPanel` 折叠态 | 右下角小挂件形象（`"items/Item_usagi.png"`，另附 `"icons/Achievement_32.png"` 作像素风备选），保留待机/跳动提醒/休眠/点击展开完整交互 |

---

## 4. 配套色板契约（`theme`）

桌面 4 个副窗（`bubble.html`、`morning.html`、`mail-notice.html`、`quota-notice.html`）可读取 `manifest.theme`（或默认 `pandemonium-dark`）映射为公共 CSS 变量（如 `dialog-theme.css`）：

| `theme` 字段 | 建议默认色值 | 用途 |
| :--- | :--- | :--- |
| `bg` | `#110C12` | 弹窗最外层底色 |
| `surface` | `#1C0C14` | 卡片内容底色 |
| `surfaceElevated` | `#291822` | 悬浮块 / 按钮底色 |
| `border` | `#53263B` | 默认细边框 |
| `accent` | `#CE7EAA` | 主亮粉强调色 |
| `accentStrong` | `#9C466F` | 主操作按钮 / 激活态 |
| `accentDeep` | `#8F2F58` | 按压态 / 警示深红 |
| `gold` | `#C9A25B` | 哥特双线外框 / 高优审批高亮 |
| `spirit` / `spiritDeep` | `#9394C1` / `#4A6181` | 思考态 / 信息 / 魂火冷蓝 |
| `text` / `textMuted` | `#F5EAF0` / `#B89CA9` | 正文与次级说明文字 |

---

## 5. 离线构建命令示例

```powershell
python tools/build-femme-pack.py `
  --pak "D:\SteamLibrary\steamapps\common\PUKEY_GODDESS_SHOT_TRICK\PUKEY_GODDESS_SHOT_TRICK\Content\Paks\PUKEY_GODDESS_SHOT_TRICK-Windows.pak" `
  --artbook "D:\DigitalArtbook" `
  --out "$HOME\.ametyping\pet-packs\femme-soule" `
  --workers 8
```

- 默认启用**增量跳过**：已生成且非空的 `.webm`/`.ogg` 不会重复转码；如需全量重建传 `--force`。
- 若本地暂未准备 `vgmstream-cli` 或 `oo2core_*_win64.dll`，脚本会自动跳过音频并在 `manifest.notes` 中记录原因，不影响视频、道具与图标生成（亦可显式传 `--skip-audio`）。
