# 桌宠皮肤包素材清单（femme-soule）

由 `tools/build-femme-pack.py` 生成的本地皮肤包的完整素材清单，按 2026-12-14 构建结果逐项列出。

- 位置：`C:/Users/TOP/.ametyping/pet-packs/femme-soule/`（只在本机，不进 Git）。
- 来源：游戏本体 `D:/SteamLibrary/steamapps/common/PUKEY_GODDESS_SHOT_TRICK`（只读）和画集 `D:/DigitalArtbook`（只读）。
- 素材版权属于 Alliance Arts / WHO YOU，仅供个人使用。

## 1. 总览

| 类别 | 数量 | 体积 | 格式 | 来源 |
| :--- | ---: | ---: | :--- | :--- |
| 角色与手部动画 | 68 | 16.76 MB | VP9 WebM，带透明通道，24 fps | 游戏 `.pak` 的 2560×1440 绿幕视频，ffmpeg 抠像 |
| 音频 | 858 | 33.18 MB | Ogg Vorbis | 游戏 `.utoc/.ucas`，Oodle 解压 + vgmstream 解码 |
| 道具图 | 41 | 13.68 MB | RGBA PNG | 画集 `Illust/Item` |
| 成就图标 | 35 | 0.25 MB | RGBA PNG，256×256 | 画集 `Illust/Achievement` |
| 吧台场景 | 45 | 3.08 MB | PNG | 画集 PDF 第 45 页 + 游戏贴图 |

## 2. 动画（anims/）

所有动画按同一比例尺缩放（1440p 原片统一缩到 480 px 参考高度），切换动作时人物大小不变。`来源` 列是游戏包里的原文件名。

### 清醒待机（A 档）（17 个）

| ID | 尺寸 | 时长 | 循环 | 来源 |
| :--- | :---: | ---: | :---: | :--- |
| `standby_a_01` | 456×480 | 2000 ms | 是 | `Fam/STANDBY_A_TYPEA_20261014/T_FAM_STANDBY_A_TYPEA_01/T_FAM_STANDBY_A_TYPEA_01.mp4` |
| `standby_a_02` | 456×480 | 2000 ms | 是 | `Fam/STANDBY_A_TYPEA_20261014/T_FAM_STANDBY_A_TYPEA_02/T_FAM_STANDBY_A_TYPEA_02.mp4` |
| `standby_a_03` | 456×480 | 2000 ms | 是 | `Fam/STANDBY_A_TYPEA_20261014/T_FAM_STANDBY_A_TYPEA_03/T_FAM_STANDBY_A_TYPEA_03.mp4` |
| `standby_a_04` | 456×480 | 2000 ms | 是 | `Fam/STANDBY_A_TYPEA_20261014/T_FAM_STANDBY_A_TYPEA_04/T_FAM_STANDBY_A_TYPEA_04.mp4` |
| `standby_a_05` | 456×480 | 2000 ms | 是 | `Fam/STANDBY_A_TYPEA_20261014/T_FAM_STANDBY_A_TYPEA_05/T_FAM_STANDBY_A_TYPEA_05.mp4` |
| `standby_a_06` | 456×480 | 2000 ms | 是 | `Fam/STANDBY_A_TYPEA_20261014/T_FAM_STANDBY_A_TYPEA_06/T_FAM_STANDBY_A_TYPEA_06.mp4` |
| `standby_a_07` | 456×480 | 2000 ms | 是 | `Fam/STANDBY_A_TYPEA_20261014/T_FAM_STANDBY_A_TYPEA_07/T_FAM_STANDBY_A_TYPEA_07.mp4` |
| `standby_a_08` | 456×480 | 2000 ms | 是 | `Fam/STANDBY_A_TYPEA_20261014/T_FAM_STANDBY_A_TYPEA_08/T_FAM_STANDBY_A_TYPEA_08.mp4` |
| `standby_a_09` | 456×480 | 2000 ms | 是 | `Fam/STANDBY_A_TYPEA_20261014/T_FAM_STANDBY_A_TYPEA_09/T_FAM_STANDBY_A_TYPEA_09.mp4` |
| `standby_a_10` | 456×480 | 2000 ms | 是 | `Fam/STANDBY_A_TYPEA_20261014/T_FAM_STANDBY_A_TYPEA_10/T_FAM_STANDBY_A_TYPEA_10.mp4` |
| `standby_a_11` | 456×480 | 2000 ms | 是 | `Fam/STANDBY_A_TYPEA_20261014/T_FAM_STANDBY_A_TYPEA_11/T_FAM_STANDBY_A_TYPEA_11.mp4` |
| `standby_a_12` | 456×480 | 2000 ms | 是 | `Fam/STANDBY_A_TYPEA_20261014/T_FAM_STANDBY_A_TYPEA_12/T_FAM_STANDBY_A_TYPEA_12.mp4` |
| `standby_a_13` | 456×480 | 2000 ms | 是 | `Fam/STANDBY_A_TYPEA_20261014/T_FAM_STANDBY_A_TYPEA_13/T_FAM_STANDBY_A_TYPEA_13.mp4` |
| `standby_a_14` | 456×480 | 2000 ms | 是 | `Fam/STANDBY_A_TYPEA_20261014/T_FAM_STANDBY_A_TYPEA_14/T_FAM_STANDBY_A_TYPEA_14.mp4` |
| `standby_a_15` | 456×480 | 2000 ms | 是 | `Fam/STANDBY_A_TYPEA_20261014/T_FAM_STANDBY_A_TYPEA_15/T_FAM_STANDBY_A_TYPEA_15.mp4` |
| `standby_a_blink` | 456×480 | 2000 ms | 是 | `Fam/STANDBY_A_TYPEA_20261014/T_FAM_STANDBY_A_TYPEA_MABATAKI/T_FAM_STANDBY_A_TYPEA_MABATAKI.mp4` |
| `standby_a_closed` | 456×480 | 84 ms | 是 | `Fam/STANDBY_A_TYPEA_20261014/T_FAM_STANDBY_A_TYPEA_CLOSED/T_FAM_STANDBY_A_TYPEA_CLOSE.mp4` |

### 微醺待机（B 档）（2 个）

| ID | 尺寸 | 时长 | 循环 | 来源 |
| :--- | :---: | ---: | :---: | :--- |
| `standby_b_01` | 460×480 | 1000 ms | 是 | `Fam/T_FAM_STANDBY_A_TYPEB.mp4` |
| `standby_b_02` | 486×480 | 500 ms | 是 | `Fam/T_FAM_STANDBY_A_TYPEB_02.mp4` |

### 烂醉待机（C 档）（6 个）

| ID | 尺寸 | 时长 | 循环 | 来源 |
| :--- | :---: | ---: | :---: | :--- |
| `standby_c_01` | 352×480 | 250 ms | 是 | `Fam/T_FAM_STANDBY_A_TYPEC_01.mp4` |
| `standby_c_03` | 376×480 | 250 ms | 是 | `Fam/T_FAM_STANDBY_A_TYPEC_03.mp4` |
| `standby_c_04` | 784×480 | 1959 ms | 是 | `Fam/T_FAM_STANDBY_A_TYPEC_04.mp4` |
| `standby_c_05` | 574×480 | 1000 ms | 是 | `Fam/T_FAM_STANDBY_A_TYPEC_05.mp4` |
| `standby_c_06` | 156×480 | 792 ms | 是 | `Fam/T_FAM_STANDBY_A_TYPEC_06.mp4` |
| `standby_c_07` | 426×372 | 1000 ms | 是 | `Fam/T_FAM_STANDBY_A_TYPEC_07.mp4` |

### 动作（29 个）

| ID | 尺寸 | 时长 | 循环 | 来源 |
| :--- | :---: | ---: | :---: | :--- |
| `bow` | 456×480 | 1417 ms | 否 | `Fam/T_FAM_BOW_A.mp4` |
| `cheers_a` | 464×480 | 1000 ms | 否 | `Fam/T_FAM_CHEERS_A_TYPEA.mp4` |
| `cheers_a_still` | 456×480 | 250 ms | 是 | `Fam/T_FAM_CHEERS_A_TYPEA_Still.mp4` |
| `cheers_b` | 538×480 | 1292 ms | 否 | `Fam/T_FAM_CHEERS_A_TYPEB.mp4` |
| `cheers_c_01` | 364×480 | 1292 ms | 否 | `Fam/T_FAM_CHEERS_A_TYPEC_01.mp4` |
| `cheers_c_02` | 462×480 | 3417 ms | 否 | `Fam/T_FAM_CHEERS_A_TYPEC_02.mp4` |
| `drink_a_01` | 442×480 | 3292 ms | 否 | `Fam/T_FAM_DRINK_A_TYPEA_01.mp4` |
| `drink_a_02` | 744×480 | 3584 ms | 否 | `Fam/T_FAM_DRINK_A_TYPEA_02.mp4` |
| `drink_a_key` | 686×480 | 2875 ms | 否 | `Fam/T_FAM_DRINK_A_KEY.mp4` |
| `drink_b_01` | 438×480 | 2625 ms | 否 | `Fam/T_FAM_DRINK_B_TYPEA_01.mp4` |
| `drink_b_02` | 744×480 | 2917 ms | 否 | `Fam/T_FAM_DRINK_B_TYPEA_02.mp4` |
| `drink_c_01` | 656×480 | 3500 ms | 否 | `Fam/T_FAM_DRINK_A_TYPEC_01.mp4` |
| `drink_c_02` | 810×480 | 4334 ms | 否 | `Fam/T_FAM_DRINK_A_TYPEC_02.mp4` |
| `proposal_a` | 460×480 | 584 ms | 是 | `Fam/T_FAM_SUGGEST_A_TYPEA.mp4` |
| `proposal_accepted_a` | 392×480 | 334 ms | 否 | `Fam/T_FAM_YES_A_TYPEA.mp4` |
| `proposal_accepted_b` | 392×480 | 334 ms | 否 | `Fam/T_FAM_YES_A_TYPEB.mp4` |
| `proposal_accepted_c` | 392×480 | 334 ms | 否 | `Fam/T_FAM_YES_A_TYPEC.mp4` |
| `proposal_b` | 460×480 | 584 ms | 是 | `Fam/T_FAM_SUGGEST_A_TYPEB.mp4` |
| `proposal_c` | 460×480 | 584 ms | 是 | `Fam/T_FAM_SUGGEST_A_TYPEC.mp4` |
| `puke_03` | 388×480 | 1000 ms | 否 | `Fam/T_FAM_PUKE_A_03.mp4` |
| `puke_04` | 746×480 | 4959 ms | 否 | `Fam/T_FAM_PUKE_A_04.mp4` |
| `puke_05` | 516×480 | 1000 ms | 否 | `Fam/T_FAM_PUKE_A_05.mp4` |
| `puke_06` | 824×480 | 5500 ms | 否 | `Fam/T_FAM_PUKE_A_06.mp4` |
| `result_a_02` | 520×480 | 542 ms | 否 | `Fam/T_FAM_RESULT_A_TYPEA_02.mp4` |
| `result_b_02` | 520×480 | 542 ms | 否 | `Fam/T_FAM_RESULT_A_TYPEB_02.mp4` |
| `result_c` | 732×480 | 959 ms | 否 | `Fam/T_FAM_RESULT_A_TYPEC.mp4` |
| `rule_cutin` | 412×414 | 1750 ms | 否 | `Fam/T_FAM_RULE_CUTIN.mp4` |
| `shuffle_b` | 462×480 | 959 ms | 否 | `Fam/T_FAM_SHUFFLE_A_TYPEB.mp4` |
| `victory_b` | 514×480 | 500 ms | 是 | `Fam/T_FAM_WIN_A_TYPEB.mp4` |

### 玩家第一人称手部（14 个）

| ID | 尺寸 | 时长 | 循环 | 来源 |
| :--- | :---: | ---: | :---: | :--- |
| `player_bell` | 722×346 | 3375 ms | 否 | `Player/T_PLAYER_BELL_A.mp4` |
| `player_blood_vomit` | 852×480 | 2875 ms | 否 | `Player/T_PLAYER_BLOODVOMIT_A.mp4` |
| `player_coin_toss` | 722×346 | 1250 ms | 否 | `Player/T_PLAYER_COINTOSS_A_01.mp4` |
| `player_crime` | 734×350 | 6292 ms | 否 | `Player/T_PRERENDER_CRIME.mp4` |
| `player_doping` | 722×346 | 4167 ms | 否 | `Player/T_PLAYER_DOPING_A.mp4` |
| `player_hammer` | 722×346 | 3375 ms | 否 | `Player/T_PLAYER_HAMMER_A.mp4` |
| `player_ice_pick` | 722×346 | 3375 ms | 否 | `Player/T_PLAYER_ICEPICK_A.mp4` |
| `player_lighter` | 722×346 | 3375 ms | 否 | `Player/T_PLAYER_LIGHTER_A.mp4` |
| `player_pray` | 722×346 | 4125 ms | 否 | `Player/T_PLAYER_PRAY_A.mp4` |
| `player_pray_soul` | 722×346 | 4125 ms | 否 | `Player/T_PLAYER_PRAY_SOUL_A.mp4` |
| `player_pukey_kiss` | 722×346 | 12250 ms | 否 | `Player/T_PLAYER_PUKEYKISS_A.mp4` |
| `player_punishment` | 734×350 | 6542 ms | 否 | `Player/T_PRERENDER_PUNISHMENT.mp4` |
| `player_reset_shot` | 722×346 | 5959 ms | 否 | `Player/T_PLAYER_RESETSHOT_A.mp4` |
| `player_two_hand` | 722×346 | 5959 ms | 否 | `Player/T_PLAYER_TWOHAND_A.mp4` |

### 状态与动画的对应（bindings）

| 状态 | 使用的动画 |
| :--- | :--- |
| `welcome` | `bow` |
| `idleA` | `standby_a_blink`, `standby_a_01`, `standby_a_02`, `standby_a_03`, `standby_a_04`, `standby_a_05`, `standby_a_06`, `standby_a_07`, `standby_a_08`, `standby_a_09`, `standby_a_10`, `standby_a_11`, `standby_a_12`, `standby_a_13`, `standby_a_14`, `standby_a_15`, `standby_a_closed` |
| `idleB` | `standby_b_01`, `standby_b_02` |
| `idleC` | `standby_c_01`, `standby_c_03`, `standby_c_04`, `standby_c_05`, `standby_c_06`, `standby_c_07` |
| `thinking` | `shuffle_b`, `standby_b_01`, `standby_b_02`, `standby_a_09`, `standby_a_11` |
| `waiting` | `proposal_a`, `proposal_b`, `proposal_c`, `standby_c_01` |
| `approved` | `proposal_accepted_a`, `proposal_accepted_b`, `proposal_accepted_c`, `cheers_a` |
| `denied` | `standby_a_10`, `standby_a_08`, `standby_a_13` |
| `done` | `victory_b`, `cheers_b`, `cheers_a` |
| `donePartial` | `result_a_02`, `result_b_02`, `result_c` |
| `drinkA` | `cheers_a`, `drink_a_01`, `drink_a_02`, `drink_a_key` |
| `drinkB` | `cheers_b`, `drink_b_01`, `drink_b_02` |
| `drinkC` | `cheers_c_01`, `cheers_c_02`, `drink_c_01`, `drink_c_02` |
| `puke` | `puke_03`, `puke_04`, `puke_05`, `puke_06` |
| `drag` | `standby_a_14` |
| `sleep` | `standby_a_closed`, `standby_c_07` |
| `coinToss` | `player_coin_toss` |
| `bell` | `player_bell` |

## 3. 音频（audio/）

共 858 条：音效 SE 144 条、短音乐 ME 6 条、角色语音（ななひら，日语）708 条。分类由构建脚本按游戏内的文件名前缀自动判断，可能不准。

| 分类 | SE | ME | 语音 | 用途 |
| :--- | ---: | ---: | ---: | :--- |
| `story` | 0 | 0 | 220 | 剧情与结局（目前没用到） |
| `chat` | 0 | 0 | 200 | 闲聊 |
| `trick` | 18 | 0 | 96 | 卡牌与道具 |
| `drink` | 2 | 0 | 65 | 喝酒 |
| `ambient` | 58 | 0 | 0 | 环境声 |
| `proposal` | 4 | 0 | 21 | 等你审批 |
| `cheers` | 4 | 0 | 18 | 干杯 |
| `reject` | 7 | 0 | 14 | 审批拒绝 |
| `puke` | 12 | 0 | 8 | 吐魂 |
| `accept` | 6 | 0 | 14 | 审批通过 |
| `welcome` | 0 | 0 | 20 | 启动问候 |
| `victory` | 3 | 6 | 10 | 任务完成 |
| `system` | 0 | 0 | 18 | 系统菜单 |
| `click` | 16 | 0 | 0 | 普通点击 |
| `shuffle` | 7 | 0 | 0 | 开始任务洗杯 |
| `bell` | 3 | 0 | 4 | 摇铃 |
| `coin` | 4 | 0 | 0 | 抛硬币 |

完整的逐条列表（ID、来源文件、时长）见 `manifest.json` 的 `audio` 字段。

## 4. 道具图（items/）

![道具图一览](pet-shots/items.png)

| ID | 类别 | 尺寸 | 在桌宠里的用途 |
| :--- | :--- | :---: | :--- |
| `bottle_asmoretto` | bottle | 1080×1080 | 点吧台上的酒瓶后弹出的 12 瓶酒；当前那瓶摆在吧台左侧 |
| `bottle_astarquila` | bottle | 1080×1080 | 点吧台上的酒瓶后弹出的 12 瓶酒；当前那瓶摆在吧台左侧 |
| `bottle_beelzebourbon` | bottle | 1080×1080 | 点吧台上的酒瓶后弹出的 12 瓶酒；当前那瓶摆在吧台左侧 |
| `bottle_belphemead` | bottle | 1080×1080 | 点吧台上的酒瓶后弹出的 12 瓶酒；当前那瓶摆在吧台左侧 |
| `bottle_hellmouth` | bottle | 1080×1080 | 点吧台上的酒瓶后弹出的 12 瓶酒；当前那瓶摆在吧台左侧 |
| `bottle_hellquila` | bottle | 1080×1080 | 点吧台上的酒瓶后弹出的 12 瓶酒；当前那瓶摆在吧台左侧 |
| `bottle_hellspiritus` | bottle | 1080×1080 | 点吧台上的酒瓶后弹出的 12 瓶酒；当前那瓶摆在吧台左侧 |
| `bottle_leviavit` | bottle | 1080×1080 | 点吧台上的酒瓶后弹出的 12 瓶酒；当前那瓶摆在吧台左侧 |
| `bottle_lucifabsinthe` | bottle | 1080×1080 | 点吧台上的酒瓶后弹出的 12 瓶酒；当前那瓶摆在吧台左侧 |
| `bottle_mamontreau` | bottle | 1080×1080 | 点吧台上的酒瓶后弹出的 12 瓶酒；当前那瓶摆在吧台左侧 |
| `bottle_satavodka` | bottle | 1080×1080 | 点吧台上的酒瓶后弹出的 12 瓶酒；当前那瓶摆在吧台左侧 |
| `bottle_water` | bottle | 1080×1080 | 点吧台上的酒瓶后弹出的 12 瓶酒；当前那瓶摆在吧台左侧 |
| `card_baddrunk` | card | 450×800 | 未使用 |
| `card_breakthrough` | card | 450×800 | 未使用 |
| `card_check` | card | 450×800 | 未使用 |
| `card_cooldown` | card | 450×800 | 未使用 |
| `card_demonblessing` | card | 450×800 | 未使用 |
| `card_demonliver` | card | 450×800 | 未使用 |
| `card_doping` | card | 450×800 | 未使用 |
| `card_heavenhell` | card | 450×800 | 未使用 |
| `card_madnessbell` | card | 450×800 | 等待审批时的提醒徽章（Madnessbell） |
| `card_pukeykiss` | card | 450×800 | 未使用 |
| `card_resetshot` | card | 450×800 | 未使用 |
| `card_twohand` | card | 450×800 | 未使用 |
| `key_goddess` | key | 900×1600 | 摆在吧台右侧，点击显示名字 |
| `key_gold` | key | 900×1600 | 摆在吧台右侧，点击显示名字 |
| `key_silver` | key | 900×1600 | 摆在吧台右侧，点击显示名字 |
| `usagi` | mascot | 340×340 | 面板收起时右下角的兔子玩偶 |
| `spirit_base` | spirit | 1080×1080 | 思考时绕身飘的魂火、吐魂后可点击收集的魂火 |
| `spirit_goldkey` | spirit | 1080×1080 | 思考时绕身飘的魂火、吐魂后可点击收集的魂火 |
| `spirit_normaltrick` | spirit | 1080×1080 | 思考时绕身飘的魂火、吐魂后可点击收集的魂火 |
| `spirit_passivenormal` | spirit | 1080×1080 | 思考时绕身飘的魂火、吐魂后可点击收集的魂火 |
| `spirit_passivespecial` | spirit | 1080×1080 | 思考时绕身飘的魂火、吐魂后可点击收集的魂火 |
| `spirit_silverkey` | spirit | 1080×1080 | 思考时绕身飘的魂火、吐魂后可点击收集的魂火 |
| `spirit_specialtrick050` | spirit | 1080×1080 | 思考时绕身飘的魂火、吐魂后可点击收集的魂火 |
| `spirit_specialtrick060` | spirit | 1080×1080 | 思考时绕身飘的魂火、吐魂后可点击收集的魂火 |
| `spirit_specialtrick070` | spirit | 1080×1080 | 思考时绕身飘的魂火、吐魂后可点击收集的魂火 |
| `spirit_specialtrick080` | spirit | 1080×1080 | 思考时绕身飘的魂火、吐魂后可点击收集的魂火 |
| `spirit_specialtrick090` | spirit | 1080×1080 | 思考时绕身飘的魂火、吐魂后可点击收集的魂火 |
| `spirit_specialtrick100` | spirit | 1080×1080 | 思考时绕身飘的魂火、吐魂后可点击收集的魂火 |
| `spirit_specialtrick110` | spirit | 1080×1080 | 思考时绕身飘的魂火、吐魂后可点击收集的魂火 |

## 5. 成就图标（icons/）

`Achievement_01.png` 到 `Achievement_35.png`，共 35 张，256×256。目前只用了 `Achievement_32.png` 作托盘图标。

## 6. 吧台场景（stage/）

![吧台场景素材](pet-shots/stage.png)

| 文件 | 尺寸 | 来源 | 用途 |
| :--- | :---: | :--- | :--- |
| `stage/bar_bg.png` | 1200×810 | 画集 P45，中间三个拱门 | 吧台后的酒柜，轻微虚化 |
| `stage/props/gramophone.png` | 282×420 | 画集 P45，GrabCut 抠图 | 吧台左侧的留声机 |
| `stage/wood.png` | 512×512 | 游戏 `T_Table01_C` | 吧台木纹（程序调成暗樱桃色） |
| `stage/mat.png` | 1080×396 | 游戏 `T_MAT_BASE` | 吧台中央的哥特桌垫 |
| `stage/glass/start_*.png`（6 帧） | 213×292 | 游戏 `T_GLASS_A_*` | 酒杯动画：倒酒 |
| `stage/glass/loop_*.png`（4 帧） | 213×292 | 游戏 `T_GLASS_A_*` | 酒杯动画：待机 |
| `stage/glass/select_*.png`（9 帧） | 213×292 | 游戏 `T_GLASS_A_*` | 酒杯动画：被选中 |
| `stage/glass/shuffle_*.png`（8 帧） | 213×292 | 游戏 `T_GLASS_A_*` | 酒杯动画：洗杯 |
| `stage/coin/spin_*.png`（12 帧） | 160×160 | 游戏 `T_COINFLIP_A` | 抛硬币旋转 |
| `stage/coin/face_yes.png`、`stage/coin/face_no.png` | 160×160 | 游戏 `T_COINFLIP_I` | 硬币落地后的两面 |

## 7. 游戏包里有、但没用上的素材

| 素材 | 位置 | 没用的原因 |
| :--- | :--- | :--- |
| 计分板与山羊头骨 | `Enviroment/Prop/Mesh/SM_Board01` + `T_Board01_C` | 只有 3D 模型，试过用程序渲染，缺游戏的风格化着色，效果不好，已撤掉 |
| 留声机、沙漏、蜡烛、宝箱等 3D 道具 | `Enviroment/Prop/Mesh/*`、`Fab_Asset/*` | 同上，只有 3D 模型和 UV 贴图 |
| 沙漏（画集 P45 原画） | 画集 PDF 第 45 页 | 抠图边缘不干净 |
| 酒架霓虹瓶子 | `T_SideBottle_*`、`T_CenterTopBottle_*` 等 | 用户要求去掉后排酒瓶 |
| 金/银钥匙魂火动画 | `Character/Ghost/Texture/T_GHOST_A_00_*` | 还没接入 |
| 卡牌各等级贴图 | `Prop/Card/T_CARD_I_*` | 还没接入 |
| 剧情、结局语音（220 条 `story`） | `Audio/Voice/EVE_*`、`END_*` 等 | 不适合在桌宠里随机播放 |
| 过场预渲染视频 | `Movie/Event/*.mp4` | 不在构建范围内 |
