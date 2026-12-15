#!/usr/bin/env python3
"""Offline asset pipeline for building a local Femme Soule desktop pet pack.

Reads (read-only) from a locally installed copy of PUKEY_GODDESS_SHOT_TRICK
(.pak/.utoc/.ucas) and its DigitalArtbook (Illust/Item & Illust/Achievement),
then builds a self-contained local pet pack directory containing:
  - manifest.json
  - anims/*.webm   (68 transparent VP9 yuva420p animations, 24fps)
  - audio/*.ogg    (SE / ME / Voice decoded from UE5 UEBA Bink Audio)
  - items/*.png    (41 transparent RGBA item sprites)
  - icons/*.png    (35 unified RGBA achievement icons)

All copyrighted commercial assets are written strictly to --out (outside Git).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from femme_pack_stage import extract_stage  # noqa: E402
from femme_pack_iostore import IoStoreReader, decode_one_audio, ffprobe_json  # noqa: E402
from femme_pack_localize import enrich_audio_and_export_corpus, load_all_localization  # noqa: E402

UE_PAK_MAGIC = b"\xe1\x12\x6f\x5a"

# Exact inner chroma-key bounds verified on 2560x1440 and 1920x1080 framed player clips
FRAMED_CROP_2560 = (195, 200, 2170, 1040)  # x, y, w, h
FRAMED_CROP_1920 = (134, 145, 1652, 790)


def find_tool(explicit: str | None, name: str, extra_candidates: list[str]) -> str | None:
    if explicit and os.path.isfile(explicit):
        return explicit
    for cand in extra_candidates:
        if os.path.isfile(cand):
            return cand
    found = shutil.which(name)
    return found


def find_ffmpeg(explicit: str | None) -> str:
    winget = os.path.expandvars(r"%LOCALAPPDATA%\Microsoft\WinGet\Links\ffmpeg.exe")
    p = find_tool(explicit, "ffmpeg", [winget])
    if not p:
        raise FileNotFoundError("ffmpeg not found; pass --ffmpeg")
    return p


def find_ffprobe(explicit: str | None, ffmpeg_path: str) -> str:
    sib = str(Path(ffmpeg_path).with_name("ffprobe.exe" if os.name == "nt" else "ffprobe"))
    winget = os.path.expandvars(r"%LOCALAPPDATA%\Microsoft\WinGet\Links\ffprobe.exe")
    p = find_tool(explicit, "ffprobe", [sib, winget])
    if not p:
        raise FileNotFoundError("ffprobe not found; pass --ffprobe")
    return p


def find_vgmstream(explicit: str | None) -> str | None:
    cands = [
        os.path.expandvars(r"%LOCALAPPDATA%\Temp\opencode\vgmstream\vgmstream-cli.exe"),
        os.path.expanduser(r"~/.ametyping/tools/vgmstream/vgmstream-cli.exe"),
    ]
    return find_tool(explicit, "vgmstream-cli", cands)


def find_oodle_dll(explicit: str | None, pak_path: Path) -> str | None:
    if explicit and os.path.isfile(explicit):
        return explicit
    # Search sibling Steam games (read-only) if pak is inside steamapps/common
    steam_common = next((p for p in pak_path.parents if p.name.lower() == "common"), None)
    if steam_common and steam_common.is_dir():
        for name in ("oo2core_9_win64.dll", "oo2core_8_win64.dll", "oo2core_7_win64.dll", "oo2core_*_win64.dll"):
            matches = list(steam_common.glob(f"*/{name}"))
            if matches:
                return str(matches[0])
    return None


def _read_fstring_fp(fp) -> str:
    n = struct.unpack("<i", fp.read(4))[0]
    if n == 0:
        return ""
    if n > 0:
        return fp.read(n).rstrip(b"\x00").decode("utf-8", "replace")
    return fp.read(-n * 2).rstrip(b"\x00\x00").decode("utf-16-le", "replace")



def list_pak_movies(pak_path: Path) -> list[dict[str, Any]]:
    """Read-only UE5 Pak v11/v12 index parser returning Fam & Player MP4 entries."""
    entries: list[dict[str, Any]] = []
    with open(pak_path, "rb") as f:
        sz = os.path.getsize(pak_path)
        f.seek(max(0, sz - 512))
        tail = f.read()
        pos = tail.rfind(UE_PAK_MAGIC)
        if pos < 0:
            raise RuntimeError(f"UE pak magic not found in {pak_path}")
        if tail[pos - 1] != 0:
            raise RuntimeError(f"Encrypted pak index not supported: {pak_path}")
        _ver, idx_off, _idx_sz = struct.unpack_from("<IQQ", tail, pos + 4)

        f.seek(idx_off)
        _read_fstring_fp(f)          # mount point
        f.read(4 + 8)                # entry count, path hash seed
        if struct.unpack("<I", f.read(4))[0]:
            f.read(36)
        fd_off = 0
        if struct.unpack("<I", f.read(4))[0]:
            fd_off, _fd_sz = struct.unpack("<QQ", f.read(16))
            f.read(20)
        enc_sz = struct.unpack("<I", f.read(4))[0]
        enc_buf = f.read(enc_sz)

        f.seek(fd_off)
        dir_cnt = struct.unpack("<i", f.read(4))[0]
        for _ in range(dir_cnt):
            dn = _read_fstring_fp(f)
            fc = struct.unpack("<i", f.read(4))[0]
            for _ in range(fc):
                fn = _read_fstring_fp(f)
                eoff = struct.unpack("<i", f.read(4))[0]
                if ("Movie/Fam/" in dn or "Movie/Player/" in dn) and fn.lower().endswith(".mp4"):
                    flags = struct.unpack_from("<I", enc_buf, eoff)[0]
                    p = eoff + 4
                    if (flags >> 23) & 0x3F:
                        raise RuntimeError(f"Compressed pak movie not supported: {dn}{fn}")
                    is_off32 = (flags >> 31) & 1
                    is_u32 = (flags >> 30) & 1
                    file_off = struct.unpack_from("<I" if is_off32 else "<Q", enc_buf, p)[0]
                    p += 4 if is_off32 else 8
                    uncomp_sz = struct.unpack_from("<I" if is_u32 else "<Q", enc_buf, p)[0]
                    rel = dn.split("Movie/", 1)[1] + fn
                    entries.append({"rel": rel, "filename": fn, "file_off": file_off, "size": uncomp_sz})
    entries.sort(key=lambda e: e["rel"])
    return entries


def extract_pak_mp4(pak_path: Path, entry: dict[str, Any], dst_mp4: Path) -> None:
    with open(pak_path, "rb") as f:
        f.seek(entry["file_off"])
        hdr = f.read(64)
        ftyp = hdr.find(b"ftyp")
        if ftyp < 4:
            raise RuntimeError(f"MP4 header 'ftyp' not found for {entry['rel']}")
        f.seek(entry["file_off"] + ftyp - 4)
        data = f.read(entry["size"])
    dst_mp4.write_bytes(data)


def normalize_anim_meta(rel: str) -> dict[str, Any]:
    stem = Path(rel).stem.upper()
    if rel.startswith("Player/"):
        name = re.sub(r"^T_(?:PLAYER|PRERENDER)_", "", stem)
        name = re.sub(r"_A(?:_01)?$", "", name)
        alias_map = {
            "BLOODVOMIT": "player_blood_vomit",
            "COINTOSS": "player_coin_toss",
            "ICEPICK": "player_ice_pick",
            "PRAY_SOUL": "player_pray_soul",
            "PUKEYKISS": "player_pukey_kiss",
            "RESETSHOT": "player_reset_shot",
            "TWOHAND": "player_two_hand",
            "CRIME": "player_crime",
            "PUNISHMENT": "player_punishment",
        }
        return {"id": alias_map.get(name, f"player_{name.lower()}"), "group": "player", "loop": False}

    m = re.match(r"^T_FAM_STANDBY_A_TYPEA_(\d+)$", stem)
    if m:
        return {"id": f"standby_a_{m.group(1)}", "group": "standby_a", "loop": True}
    if stem == "T_FAM_STANDBY_A_TYPEA_MABATAKI":
        return {"id": "standby_a_blink", "group": "standby_a", "loop": True}
    if stem == "T_FAM_STANDBY_A_TYPEA_CLOSE":
        return {"id": "standby_a_closed", "group": "standby_a", "loop": True}
    if stem == "T_FAM_STANDBY_A_TYPEB":
        return {"id": "standby_b_01", "group": "standby_b", "loop": True}
    if stem == "T_FAM_STANDBY_A_TYPEB_02":
        return {"id": "standby_b_02", "group": "standby_b", "loop": True}
    m = re.match(r"^T_FAM_STANDBY_A_TYPEC_(\d+)$", stem)
    if m:
        return {"id": f"standby_c_{m.group(1)}", "group": "standby_c", "loop": True}

    fam_map = {
        "T_FAM_BOW_A": ("bow", False),
        "T_FAM_CHEERS_A_TYPEA": ("cheers_a", False),
        "T_FAM_CHEERS_A_TYPEA_STILL": ("cheers_a_still", True),
        "T_FAM_CHEERS_A_TYPEB": ("cheers_b", False),
        "T_FAM_CHEERS_A_TYPEC_01": ("cheers_c_01", False),
        "T_FAM_CHEERS_A_TYPEC_02": ("cheers_c_02", False),
        "T_FAM_DRINK_A_KEY": ("drink_a_key", False),
        "T_FAM_DRINK_A_TYPEA_01": ("drink_a_01", False),
        "T_FAM_DRINK_A_TYPEA_02": ("drink_a_02", False),
        "T_FAM_DRINK_A_TYPEC_01": ("drink_c_01", False),
        "T_FAM_DRINK_A_TYPEC_02": ("drink_c_02", False),
        "T_FAM_DRINK_B_TYPEA_01": ("drink_b_01", False),
        "T_FAM_DRINK_B_TYPEA_02": ("drink_b_02", False),
        "T_FAM_PUKE_A_03": ("puke_03", False),
        "T_FAM_PUKE_A_04": ("puke_04", False),
        "T_FAM_PUKE_A_05": ("puke_05", False),
        "T_FAM_PUKE_A_06": ("puke_06", False),
        "T_FAM_RESULT_A_TYPEA_02": ("result_a_02", False),
        "T_FAM_RESULT_A_TYPEB_02": ("result_b_02", False),
        "T_FAM_RESULT_A_TYPEC": ("result_c", False),
        "T_FAM_RULE_CUTIN": ("rule_cutin", False),
        "T_FAM_SHUFFLE_A_TYPEB": ("shuffle_b", False),
        "T_FAM_SUGGEST_A_TYPEA": ("proposal_a", True),
        "T_FAM_SUGGEST_A_TYPEB": ("proposal_b", True),
        "T_FAM_SUGGEST_A_TYPEC": ("proposal_c", True),
        "T_FAM_WIN_A_TYPEB": ("victory_b", True),
        "T_FAM_YES_A_TYPEA": ("proposal_accepted_a", False),
        "T_FAM_YES_A_TYPEB": ("proposal_accepted_b", False),
        "T_FAM_YES_A_TYPEC": ("proposal_accepted_c", False),
    }
    if stem in fam_map:
        aid, is_loop = fam_map[stem]
        return {"id": aid, "group": "action", "loop": is_loop}
    return {"id": stem.lower(), "group": "action", "loop": False}


def detect_union_bbox(ffmpeg: str, mp4_path: Path, src_w: int, src_h: int, pre_crop: tuple[int, int, int, int] | None, tmp_dir: Path) -> tuple[int, int, int, int, int]:
    """Sample frames across the clip to measure the union non-green box (x0, y0, x1, y1, bottom_gap)."""
    vf_parts = []
    if pre_crop:
        cx, cy, cw, ch = pre_crop
        vf_parts.append(f"crop={cw}:{ch}:{cx}:{cy}")
        eff_w, eff_h = cw, ch
    else:
        eff_w, eff_h = src_w, src_h
    vf_parts.append("fps=4")
    subprocess.run([ffmpeg, "-y", "-v", "error", "-i", str(mp4_path), "-vf", ",".join(vf_parts), str(tmp_dir / "s_%03d.png")], check=True)
    frames = sorted(tmp_dir.glob("s_*.png"))
    if not frames:
        vf_one = f"crop={pre_crop[2]}:{pre_crop[3]}:{pre_crop[0]}:{pre_crop[1]}" if pre_crop else "null"
        subprocess.run([ffmpeg, "-y", "-v", "error", "-i", str(mp4_path), "-vf", vf_one, "-vframes", "1", str(tmp_dir / "s_001.png")], check=True)
        frames = sorted(tmp_dir.glob("s_*.png"))

    x0_min, y0_min, x1_max, y1_max = eff_w, eff_h, -1, -1
    for fp in frames:
        arr = np.array(Image.open(fp).convert("RGB"))
        fg = ~((arr[:, :, 1] > 180) & (arr[:, :, 0] < 90) & (arr[:, :, 2] < 90))
        ys, xs = np.where(fg)
        if len(ys):
            x0_min = min(x0_min, int(xs.min()))
            y0_min = min(y0_min, int(ys.min()))
            x1_max = max(x1_max, int(xs.max()))
            y1_max = max(y1_max, int(ys.max()))
    if x1_max < 0:
        return 0, 0, eff_w - 1, eff_h - 1, 0
    return x0_min, y0_min, x1_max, y1_max, (eff_h - 1 - y1_max)


def round_even(v: int) -> int:
    return max(2, v - (v % 2))


def _has_alpha(stream: dict[str, Any]) -> bool:
    return {k.lower(): v for k, v in stream.get("tags", {}).items()}.get("alpha_mode") == "1"


def transcode_one_anim(
    pak_path: Path,
    entry: dict[str, Any],
    out_anims: Path,
    ffmpeg: str,
    ffprobe: str,
    target_ref_h: int,
    force: bool,
) -> tuple[str, dict[str, Any]]:
    meta = normalize_anim_meta(entry["rel"])
    anim_id = meta["id"]
    out_webm = out_anims / f"{anim_id}.webm"

    if out_webm.exists() and out_webm.stat().st_size > 1024 and not force:
        info = ffprobe_json(ffprobe, out_webm)
        vst = next(s for s in info["streams"] if s["codec_type"] == "video")
        return anim_id, {
            "file": f"anims/{anim_id}.webm",
            "source": entry["rel"],
            "group": meta["group"],
            "width": int(vst["width"]),
            "height": int(vst["height"]),
            "fps": 24,
            "durationMs": int(round(float(info["format"].get("duration", 0)) * 1000)),
            "loop": meta["loop"],
            "bottomGapPx": 0,
            "hasAlpha": _has_alpha(vst),
        }

    with tempfile.TemporaryDirectory(prefix=f"femme_{anim_id}_") as td:
        td_path = Path(td)
        tmp_mp4 = td_path / "src.mp4"
        extract_pak_mp4(pak_path, entry, tmp_mp4)
        src_info = ffprobe_json(ffprobe, tmp_mp4)
        vst = next(s for s in src_info["streams"] if s["codec_type"] == "video")
        src_w, src_h = int(vst["width"]), int(vst["height"])

        # Player clips (all except BLOODVOMIT) sit inside a gothic frame; crop to its inner green area first.
        pre_crop: tuple[int, int, int, int] | None = None
        if entry["rel"].startswith("Player/") and "BLOODVOMIT" not in entry["rel"].upper():
            pre_crop = FRAMED_CROP_2560 if src_w >= 2500 else FRAMED_CROP_1920

        x0, y0, x1, y1, raw_bottom_gap = detect_union_bbox(ffmpeg, tmp_mp4, src_w, src_h, pre_crop, td_path)
        eff_w = pre_crop[2] if pre_crop else src_w
        eff_h = pre_crop[3] if pre_crop else src_h

        # One world scale for every 1440p clip (480 px reference) so her size never jumps between actions.
        scale_factor = target_ref_h / (1440.0 if src_h >= 1400 else float(src_h))

        pad_x = 36
        pad_top = 36
        cx0 = max(0, x0 - pad_x)
        cx1 = min(eff_w - 1, x1 + pad_x)
        # A floating clip (e.g. standby_c_07) gets its bottom cropped to the subject so it rests on the floor.
        cy1 = min(eff_h - 1, y1 + 4) if raw_bottom_gap > 20 else (eff_h - 1)
        cy0 = max(0, y0 - pad_top) if raw_bottom_gap > 20 else 0

        cw = round_even(cx1 - cx0 + 1)
        ch = round_even(cy1 - cy0 + 1)
        cx0 = min(cx0, eff_w - cw)
        cy0 = min(cy0, eff_h - ch)
        out_w = round_even(int(round(cw * scale_factor)))
        out_h = round_even(int(round(ch * scale_factor)))

        filters = []
        if pre_crop:
            filters.append(f"crop={pre_crop[2]}:{pre_crop[3]}:{pre_crop[0]}:{pre_crop[1]}")
        filters += [
            f"crop={cw}:{ch}:{cx0}:{cy0}",
            "colorkey=0x00ff00:0.24:0.08",
            "despill=green:mix=0.5",
            f"scale={out_w}:{out_h}:flags=lanczos",
            "format=yuva420p",
        ]

        tmp_out = td_path / f"{anim_id}.webm"
        subprocess.run([
            ffmpeg, "-y", "-v", "error",
            "-i", str(tmp_mp4),
            "-vf", ",".join(filters),
            "-an", "-r", "24",
            "-c:v", "libvpx-vp9",
            "-pix_fmt", "yuva420p",
            "-auto-alt-ref", "0",
            "-crf", "30", "-b:v", "0",
            "-cpu-used", "4", "-row-mt", "1",
            "-metadata:s:v:0", "alpha_mode=1",
            str(tmp_out),
        ], check=True)
        shutil.move(str(tmp_out), str(out_webm))

        out_info = ffprobe_json(ffprobe, out_webm)
        ovst = next(s for s in out_info["streams"] if s["codec_type"] == "video")
        return anim_id, {
            "file": f"anims/{anim_id}.webm",
            "source": entry["rel"],
            "group": meta["group"],
            "width": int(ovst["width"]),
            "height": int(ovst["height"]),
            "fps": 24,
            "durationMs": int(round(float(out_info["format"].get("duration", 0)) * 1000)),
            "loop": meta["loop"],
            "bottomGapPx": 0,
            "sourceBottomGapPx": raw_bottom_gap,
            "hasAlpha": _has_alpha(ovst),
        }


def copy_items_and_icons(artbook_dir: Path, out_items: Path, out_icons: Path) -> tuple[dict[str, Any], dict[str, Any]]:
    items_manifest: dict[str, Any] = {}
    icons_manifest: dict[str, Any] = {}
    prefixes = (("item_bottle_", "bottle", "bottle_"), ("item_card_", "card", "card_"),
                ("item_key_", "key", "key_"), ("item_spirits_", "spirit", "spirit_"))

    for p in sorted((artbook_dir / "Illust" / "Item").glob("*.png")):
        low = p.stem.lower()
        cat, iid = "mascot", low.replace("item_", "")
        for pre, c, idp in prefixes:
            if low.startswith(pre):
                cat, iid = c, idp + low[len(pre):]
                break
        dst = out_items / p.name
        with Image.open(p) as im:
            w, h = im.size
            if im.mode != "RGBA":
                im.convert("RGBA").save(dst)
            elif not dst.exists() or dst.stat().st_size != p.stat().st_size:
                shutil.copy2(p, dst)
        items_manifest[iid] = {"file": f"items/{p.name}", "category": cat, "width": w, "height": h}

    for p in sorted((artbook_dir / "Illust" / "Achievement").glob("*.png")):
        dst = out_icons / p.name
        with Image.open(p) as im:
            w, h = im.size
            if im.mode != "RGBA":
                im.convert("RGBA").save(dst)
            elif not dst.exists() or dst.stat().st_size != p.stat().st_size:
                shutil.copy2(p, dst)
        icons_manifest[p.stem.lower()] = {"file": f"icons/{p.name}", "width": w, "height": h}

    return items_manifest, icons_manifest


BGM_CATALOG: list[tuple[str, str, str]] = [
    # Bar ambience (default front of list for desktop companionship)
    ("bgm_bgm070", "万魔殿吧台 · 序夜", "bar"),
    ("bgm_bgm080", "万魔殿吧台 · 渐深", "bar"),
    ("bgm_bgm090", "万魔殿吧台 · 微醺", "bar"),
    ("bgm_bgm100", "万魔殿吧台 · 暗面", "bar"),
    ("bgm_bgm140", "万魔殿吧台 · 终幕", "bar"),
    ("bgm_bgm120", "吧台闲谈 · 轻语", "bar"),
    ("bgm_bgm010", "主标题 · 酒鬼女神的酒诡", "story"),
    # Battle drinking phases (Level 1-5 x sober/tipsy/drunk)
    ("bgm_bgm020-1", "第一夜对酌 · 清醒", "battle"),
    ("bgm_bgm020-2", "第一夜对酌 · 微醺", "battle"),
    ("bgm_bgm020-4", "第一夜对酌 · 沉醉", "battle"),
    ("bgm_bgm030-1", "第二夜对酌 · 清醒", "battle"),
    ("bgm_bgm030-2", "第二夜对酌 · 微醺", "battle"),
    ("bgm_bgm030-4", "第二夜对酌 · 沉醉", "battle"),
    ("bgm_bgm040-1", "第三夜对酌 · 清醒", "battle"),
    ("bgm_bgm040-2", "第三夜对酌 · 微醺", "battle"),
    ("bgm_bgm040-4", "第三夜对酌 · 沉醉", "battle"),
    ("bgm_bgm050-1", "第四夜对酌 · 清醒", "battle"),
    ("bgm_bgm050-2", "第四夜对酌 · 微醺", "battle"),
    ("bgm_bgm050-4", "第四夜对酌 · 沉醉", "battle"),
    ("bgm_bgm060_1", "第五夜对酌 · 清醒", "battle"),
    ("bgm_bgm060_2", "第五夜对酌 · 微醺", "battle"),
    ("bgm_bgm060_4", "第五夜对酌 · 沉醉", "battle"),
    # Story, gallery & endings
    ("bgm_bgm110", "画廊与梵的房间", "story"),
    ("bgm_bgm130", "胜负落定 · 凯旋", "story"),
    ("bgm_bgm150_2", "醉意失足 · 余波", "story"),
    ("bgm_bgm160", "幽廊秘闻", "story"),
    ("bgm_bgm170", "终局挑战", "story"),
    ("bgm_bgm180", "夜谈 · 秘密", "story"),
    ("bgm_bgm190", "深渊前夜", "story"),
    ("bgm_bgm200", "终幕余韵", "story"),
    ("bgm_bgm210", "真结局 · 尾声", "story"),
]


def build_bgm_tracks(audio: dict[str, Any]) -> list[dict[str, Any]]:
    tracks: list[dict[str, Any]] = []
    seen: set[str] = set()
    for aid, title, group in BGM_CATALOG:
        e = audio.get(aid)
        if not e or e.get("kind") != "bgm":
            continue
        seen.add(aid)
        tracks.append({
            "id": aid,
            "file": e["file"],
            "title": title,
            "group": group,
            "durationMs": e.get("durationMs", 0),
        })
    for aid, e in sorted(audio.items()):
        if e.get("kind") == "bgm" and aid not in seen:
            tracks.append({
                "id": aid,
                "file": e["file"],
                "title": aid.replace("bgm_", "").upper(),
                "group": "story",
                "durationMs": e.get("durationMs", 0),
            })
    return tracks


def build_bindings(anims: dict[str, Any], audio: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    def has_a(*ids: str) -> list[str]:
        return [i for i in ids if i in anims]

    def pick_audio(kind: str, cat: str, limit: int = 24) -> list[str]:
        items = [(k, v) for k, v in sorted(audio.items()) if v["kind"] == kind and v["category"] == cat]
        if kind == "voice":
            # Prefer officially localized voice lines so subtitle and speech match 1:1
            items.sort(key=lambda kv: (0 if kv[1].get("zh") else 1, kv[0]))
        return [k for k, _ in items[:limit]]

    # Animation bindings aligned with game's CT_MovieSource_Fam_V3 expression & drink rules
    bindings = {
        "welcome": "bow" if "bow" in anims else next(iter(anims), ""),
        # Natural sober idle only (blink, calm default, relaxed, gentle smile) — no yami/tears/panic
        "idleA": has_a("standby_a_blink", "standby_a_01", "standby_a_03", "standby_a_05", "standby_a_06"),
        # Main story Level 4 (Yami / darkened face) standby pool (includes tabletop-crawling standby_c_01)
        "idleYami": has_a("standby_a_12", "standby_a_10", "standby_c_01", "standby_a_11", "standby_a_02"),
        "idleB": has_a("standby_b_01", "standby_b_02"),
        # Clean drunk idle only (flushed sway & counter lean) — exclude blackout c_04 and lone-hand c_05/c_06
        "idleC": has_a("standby_c_03", "standby_c_01"),
        "melted": has_a("standby_c_07"),
        # Thinking: shuffle opener then focused/observing expressions
        "thinking": has_a("shuffle_b", "standby_a_11", "standby_a_03", "standby_a_02", "standby_b_01"),
        "waiting": has_a("proposal_a", "proposal_b", "proposal_c"),
        "approved": has_a("proposal_accepted_a", "proposal_accepted_b", "proposal_accepted_c"),
        "denied": has_a("standby_a_12", "standby_a_10", "standby_a_08"),
        "annoyed": has_a("standby_a_12", "standby_a_10", "standby_a_13"),
        "poke": has_a("standby_a_04", "standby_a_15", "standby_a_07", "standby_a_02", "standby_a_05"),
        "done": has_a("victory_b", "cheers_b", "cheers_a"),
        "donePartial": has_a("result_a_02", "result_b_02", "result_c"),
        # Game's Weak vs Strong drink separation per drunk tier
        "cheersA": has_a("cheers_a"),
        "cheersB": has_a("cheers_b"),
        "cheersC": has_a("cheers_c_02", "cheers_c_01"),
        "drinkWeakA": has_a("drink_a_01"),
        "drinkStrongA": has_a("drink_a_02"),
        "drinkWeakB": has_a("drink_b_01"),
        "drinkStrongB": has_a("drink_b_02"),
        "drinkWeakC": has_a("drink_c_01"),
        "drinkStrongC": has_a("drink_c_02"),
        "drinkA": has_a("cheers_a", "drink_a_01", "drink_a_02"),
        "drinkB": has_a("cheers_b", "drink_b_01", "drink_b_02"),
        "drinkC": has_a("cheers_c_02", "drink_c_01", "drink_c_02"),
        "drinkKey": has_a("drink_a_key"),
        # Puke sequence without story blackout silhouette puke_06
        "puke": has_a("puke_03", "puke_04", "puke_05"),
        "drag": has_a("standby_a_14"),
        "sleep": has_a("standby_a_closed", "standby_c_07"),
        "coinToss": has_a("player_coin_toss"),
        "bell": has_a("player_bell"),
    }

    audio_bindings = {
        "welcome": pick_audio("voice", "welcome", 16) + pick_audio("se", "welcome", 3),
        "shuffle": pick_audio("se", "shuffle", 6),
        "cheers": pick_audio("voice", "cheers", 16) + pick_audio("se", "cheers", 4),
        "drink": pick_audio("voice", "drink", 32) + pick_audio("se", "drink", 4),
        "puke": pick_audio("se", "puke", 6) + pick_audio("voice", "puke", 8),
        "proposal": pick_audio("voice", "proposal", 20) + pick_audio("se", "proposal", 4),
        "accept": pick_audio("voice", "accept", 14) + pick_audio("se", "accept", 4),
        "reject": pick_audio("voice", "reject", 14) + pick_audio("se", "reject", 4),
        "victory": pick_audio("voice", "victory", 12) + pick_audio("me", "victory", 6),
        "click": [k for k in pick_audio("se", "click", 10) if k not in ("se_clicklefthand2", "se_clickrighthand2")][:8],
        "coin": ["se_cointoss"] if "se_cointoss" in audio else pick_audio("se", "coin", 4),
        "bell": ["se_trick_bell"] if "se_trick_bell" in audio else pick_audio("se", "bell", 4),
        "chat": pick_audio("voice", "chat", 60),
        "trick": pick_audio("voice", "trick", 24) + pick_audio("se", "trick", 6),
    }
    return bindings, audio_bindings


THEME = {
    "id": "pandemonium-dark",
    "bg": "#110C12",
    "surface": "#1C0C14",
    "surfaceElevated": "#291822",
    "border": "#53263B",
    "accent": "#CE7EAA",
    "accentStrong": "#9C466F",
    "accentDeep": "#8F2F58",
    "gold": "#C9A25B",
    "spirit": "#9394C1",
    "spiritDeep": "#4A6181",
    "text": "#F5EAF0",
    "textMuted": "#B89CA9",
}


def _run_parallel(workers: int, jobs: list, label: str, every: int) -> list:
    results = []
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futs = [pool.submit(*job) for job in jobs]
        for n, fut in enumerate(as_completed(futs), 1):
            results.append(fut.result())
            if n % every == 0 or n == len(futs):
                print(f"[{label}] {n}/{len(futs)} done")
    return results


def main() -> int:
    ap = argparse.ArgumentParser(description="Build local Femme Soule desktop pet pack (read-only on sources).")
    ap.add_argument("--pak", default=r"D:\SteamLibrary\steamapps\common\PUKEY_GODDESS_SHOT_TRICK\PUKEY_GODDESS_SHOT_TRICK\Content\Paks\PUKEY_GODDESS_SHOT_TRICK-Windows.pak")
    ap.add_argument("--artbook", default=r"D:\SteamLibrary\steamapps\common\PUKEY_GODDESS_SHOT_TRICK\DigitalArtbook")
    default_out = r"D:\ametyping-pet-packs\femme-soule" if os.name == "nt" and os.path.isdir("D:\\") else os.path.expanduser(r"~/.ametyping/pet-packs/femme-soule")
    ap.add_argument("--out", default=default_out)
    ap.add_argument("--ffmpeg", default=None)
    ap.add_argument("--ffprobe", default=None)
    ap.add_argument("--vgmstream", default=None)
    ap.add_argument("--oodle-dll", default=None)
    ap.add_argument("--ref-height", type=int, default=480, help="Uniform reference height for 1440p character animations")
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--skip-audio", action="store_true")
    ap.add_argument("--force", action="store_true", help="Re-encode even if output already exists")
    args = ap.parse_args()

    pak_path = Path(args.pak)
    artbook_dir = Path(args.artbook)
    out_dir = Path(args.out)
    out_anims, out_audio, out_items, out_icons, out_stage = (out_dir / d for d in ("anims", "audio", "items", "icons", "stage"))
    for d in (out_anims, out_audio, out_items, out_icons, out_stage):
        d.mkdir(parents=True, exist_ok=True)

    ffmpeg = find_ffmpeg(args.ffmpeg)
    ffprobe = find_ffprobe(args.ffprobe, ffmpeg)
    print(f"[tools] ffmpeg={ffmpeg}")
    print(f"[tools] ffprobe={ffprobe}")

    # 1. Transcode all character / player animations from the .pak
    movie_entries = list_pak_movies(pak_path)
    print(f"[anims] Found {len(movie_entries)} movies in pak; transcoding with {args.workers} workers...")
    jobs = [(transcode_one_anim, pak_path, e, out_anims, ffmpeg, ffprobe, args.ref_height, args.force) for e in movie_entries]
    anims_manifest = dict(sorted(_run_parallel(args.workers, jobs, "anims", 10), key=lambda kv: kv[0]))

    # 2. Audio (and the reader the stage props also need) from .utoc/.ucas
    audio_manifest: dict[str, Any] = {}
    audio_notes: list[str] = []
    utoc_path = pak_path.with_suffix(".utoc")
    ucas_path = pak_path.with_suffix(".ucas")
    oodle_dll = find_oodle_dll(args.oodle_dll, pak_path)
    reader = IoStoreReader(utoc_path, ucas_path, oodle_dll) if (utoc_path.exists() and ucas_path.exists() and oodle_dll) else None
    if not args.skip_audio:
        vgmstream = find_vgmstream(args.vgmstream)
        if not (reader and vgmstream):
            msg = f"Audio extraction skipped: utoc={utoc_path.exists()}, ucas={ucas_path.exists()}, vgmstream={vgmstream}, oodle={oodle_dll}"
            print(f"[audio] WARN: {msg}")
            audio_notes.append(msg)
        else:
            print(f"[audio] vgmstream={vgmstream}")
            print(f"[audio] oodle_dll={oodle_dll}")
            pairs: list[tuple[str, str, int, int]] = []
            for path, uid in reader.files.items():
                if not path.endswith(".ubulk"):
                    continue
                for folder, kind in (("/Audio/SE/", "se"), ("/Audio/ME/", "me"), ("/Audio/Voice/", "voice"), ("/Audio/BGM/", "bgm")):
                    if folder in path:
                        uasset_path = path[:-6] + ".uasset"
                        if uasset_path in reader.files:
                            pairs.append((kind, path.split(folder, 1)[1][:-6], reader.files[uasset_path], uid))
                        break
            pairs.sort()
            print(f"[audio] Found {len(pairs)} SE/ME/Voice/BGM UEBA assets; decoding with {args.workers} workers...")
            jobs = [(decode_one_audio, reader, k, s, ua, ub, out_audio, vgmstream, ffmpeg, ffprobe, args.force) for k, s, ua, ub in pairs]
            results = _run_parallel(args.workers, jobs, "audio", 100)
            audio_manifest = dict(sorted((r for r in results if r), key=lambda kv: kv[0]))
            skipped = sum(1 for r in results if not r)
            if skipped:
                audio_notes.append(f"{skipped} non-UEBA or unsupported audio chunks skipped.")

    # 3. Official localization enrichment (1:1 voice text + official drink/key names + TTS corpus)
    loc_table = load_all_localization(reader)
    texts_manifest, loc_stats = enrich_audio_and_export_corpus(audio_manifest, loc_table, out_dir)
    print(f"[localize] loc_keys={len(loc_table)}, matched_voice={loc_stats['matchedVoice']}/{loc_stats['totalVoice']}, tts_ready={loc_stats['ttsReady']}")

    # 4. Items & icons from the artbook, bar stage from artbook P45 + original game props
    items_manifest, icons_manifest = copy_items_and_icons(artbook_dir, out_items, out_icons)
    stage_manifest = extract_stage(artbook_dir, out_stage, reader, args.force)
    print(f"[static] items={len(items_manifest)}, icons={len(icons_manifest)}, stage={bool(stage_manifest)}")

    # 5. manifest.json
    bindings, audio_bindings = build_bindings(anims_manifest, audio_manifest)
    bgm_tracks = build_bgm_tracks(audio_manifest)
    manifest = {
        "schemaVersion": 2,
        "id": "femme-soule",
        "name": "Femme Soule",
        "mascot": "items/Item_usagi.png",
        "mascotIcon": "icons/Achievement_32.png",
        "stage": stage_manifest,
        "texts": texts_manifest,
        "voiceCorpus": "voice_corpus.jsonl",
        # Logical canvas height is fixed; the width follows the user's aspect choice (1:1 / 4:3 / 16:9).
        "canvas": {"width": 360, "height": 360, "padTopRatio": 0.12, "padSideRatio": 0.10},
        "theme": THEME,
        "anims": anims_manifest,
        "audio": audio_manifest,
        "bgmTracks": bgm_tracks,
        "items": items_manifest,
        "icons": icons_manifest,
        "bindings": bindings,
        "audioBindings": audio_bindings,
        "notes": audio_notes,
    }
    manifest_path = out_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[done] Wrote {manifest_path} (anims={len(anims_manifest)}, audio={len(audio_manifest)}, items={len(items_manifest)}, icons={len(icons_manifest)})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
