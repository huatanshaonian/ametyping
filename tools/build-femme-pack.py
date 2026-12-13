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
import ctypes
import glob
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

UE_PAK_MAGIC = b"\xe1\x12\x6f\x5a"
UEBA_TAG = b"ABEU"
UEBA_LEN = 28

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


def _read_fstring_buf(buf: bytes, pos: int) -> tuple[str, int]:
    n = struct.unpack_from("<i", buf, pos)[0]
    pos += 4
    if n == 0:
        return "", pos
    if n > 0:
        return buf[pos : pos + n].rstrip(b"\x00").decode("utf-8", "replace"), pos + n
    end = pos - n * 2
    return buf[pos:end].rstrip(b"\x00\x00").decode("utf-16-le", "replace"), end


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
        enc_idx = tail[pos - 1]
        if enc_idx != 0:
            raise RuntimeError(f"Encrypted pak index not supported: {pak_path}")
        _ver, idx_off, _idx_sz = struct.unpack_from("<IQQ", tail, pos + 4)

        f.seek(idx_off)
        _mount = _read_fstring_fp(f)
        _entry_cnt = struct.unpack("<I", f.read(4))[0]
        _seed = struct.unpack("<Q", f.read(8))[0]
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
                    comp_method = (flags >> 23) & 0x3F
                    if comp_method != 0:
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
        hdr_len = ftyp - 4
        f.seek(entry["file_off"] + hdr_len)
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
        anim_id = alias_map.get(name, f"player_{name.lower()}")
        return {"id": anim_id, "group": "player", "loop": False}

    # Fam/ animations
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


def ffprobe_json(ffprobe: str, path: Path) -> dict[str, Any]:
    cmd = [ffprobe, "-v", "error", "-show_format", "-show_streams", "-of", "json", str(path)]
    r = subprocess.run(cmd, capture_output=True, text=True, check=True)
    return json.loads(r.stdout)


def detect_union_bbox(ffmpeg: str, mp4_path: Path, src_w: int, src_h: int, pre_crop: tuple[int, int, int, int] | None, tmp_dir: Path) -> tuple[int, int, int, int, int]:
    """Sample frames across the clip to measure union non-green bounding box (x0, y0, x1, y1, bottom_gap)."""
    vf_parts = []
    if pre_crop:
        cx, cy, cw, ch = pre_crop
        vf_parts.append(f"crop={cw}:{ch}:{cx}:{cy}")
        eff_w, eff_h = cw, ch
    else:
        eff_w, eff_h = src_w, src_h
    vf_parts.append("fps=4")
    pat = tmp_dir / "s_%03d.png"
    subprocess.run([ffmpeg, "-y", "-v", "error", "-i", str(mp4_path), "-vf", ",".join(vf_parts), str(pat)], check=True)
    frames = sorted(tmp_dir.glob("s_*.png"))
    if not frames:
        # Fallback: single frame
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
        dur_ms = int(round(float(info["format"].get("duration", 0)) * 1000))
        has_alpha = {k.lower(): v for k, v in vst.get("tags", {}).items()}.get("alpha_mode") == "1"
        return anim_id, {
            "file": f"anims/{anim_id}.webm",
            "source": entry["rel"],
            "group": meta["group"],
            "width": int(vst["width"]),
            "height": int(vst["height"]),
            "fps": 24,
            "durationMs": dur_ms,
            "loop": meta["loop"],
            "bottomGapPx": 0,
            "hasAlpha": has_alpha,
        }

    with tempfile.TemporaryDirectory(prefix=f"femme_{anim_id}_") as td:
        td_path = Path(td)
        tmp_mp4 = td_path / "src.mp4"
        extract_pak_mp4(pak_path, entry, tmp_mp4)
        src_info = ffprobe_json(ffprobe, tmp_mp4)
        vst = next(s for s in src_info["streams"] if s["codec_type"] == "video")
        src_w, src_h = int(vst["width"]), int(vst["height"])

        # Detect gothic outer frame on Player clips (all except BLOODVOMIT)
        pre_crop: tuple[int, int, int, int] | None = None
        if entry["rel"].startswith("Player/") and "BLOODVOMIT" not in entry["rel"].upper():
            pre_crop = FRAMED_CROP_2560 if src_w >= 2500 else FRAMED_CROP_1920

        x0, y0, x1, y1, raw_bottom_gap = detect_union_bbox(ffmpeg, tmp_mp4, src_w, src_h, pre_crop, td_path)
        eff_w = pre_crop[2] if pre_crop else src_w
        eff_h = pre_crop[3] if pre_crop else src_h

        # Keep uniform world scale relative to 1440p reference (1/3 -> 480px) so character head/body scale never jumps!
        scale_factor = target_ref_h / (1440.0 if src_h >= 1400 else float(src_h))

        # Horizontal crop tightly around foreground union with safety margin; vertical crop aligns bottom edge flush (bottomGapPx=0)
        pad_x = 36
        pad_top = 36
        cx0 = max(0, x0 - pad_x)
        cx1 = min(eff_w - 1, x1 + pad_x)
        # Align bottom flush to actual foreground bottom if floating (e.g., standby_c_07 melted blob), else keep flush at eff_h
        cy1 = min(eff_h - 1, y1 + 4) if raw_bottom_gap > 20 else (eff_h - 1)
        cy0 = max(0, y0 - pad_top) if raw_bottom_gap > 20 else 0

        cw = round_even(cx1 - cx0 + 1)
        ch = round_even(cy1 - cy0 + 1)
        cx0 = min(cx0, eff_w - cw)
        cy0 = min(cy0, eff_h - ch)

        out_w = round_even(int(round(cw * scale_factor)))
        out_h = round_even(int(round(ch * scale_factor)))

        # Build ffmpeg filter graph
        filters = []
        if pre_crop:
            filters.append(f"crop={pre_crop[2]}:{pre_crop[3]}:{pre_crop[0]}:{pre_crop[1]}")
        filters.append(f"crop={cw}:{ch}:{cx0}:{cy0}")
        filters.append("colorkey=0x00ff00:0.24:0.08")
        filters.append("despill=green:mix=0.5")
        filters.append(f"scale={out_w}:{out_h}:flags=lanczos")
        filters.append("format=yuva420p")

        tmp_out = td_path / f"{anim_id}.webm"
        cmd = [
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
        ]
        subprocess.run(cmd, check=True)
        shutil.move(str(tmp_out), str(out_webm))

        out_info = ffprobe_json(ffprobe, out_webm)
        ovst = next(s for s in out_info["streams"] if s["codec_type"] == "video")
        dur_ms = int(round(float(out_info["format"].get("duration", 0)) * 1000))
        has_alpha = {k.lower(): v for k, v in ovst.get("tags", {}).items()}.get("alpha_mode") == "1"
        return anim_id, {
            "file": f"anims/{anim_id}.webm",
            "source": entry["rel"],
            "group": meta["group"],
            "width": int(ovst["width"]),
            "height": int(ovst["height"]),
            "fps": 24,
            "durationMs": dur_ms,
            "loop": meta["loop"],
            "bottomGapPx": 0,
            "sourceBottomGapPx": raw_bottom_gap,
            "hasAlpha": has_alpha,
        }


# ---------------------------------------------------------------------------
# UE5 IoStore (.utoc/.ucas) Oodle + UEBA Bink Audio extraction
# ---------------------------------------------------------------------------

class IoStoreReader:
    def __init__(self, utoc_path: Path, ucas_path: Path, oodle_dll: str):
        self.utoc_path = utoc_path
        self.ucas_path = ucas_path
        self.u = utoc_path.read_bytes()
        (
            self.hdr_sz,
            self.entry_cnt,
            self.comp_blk_cnt,
            self.comp_blk_sz,
            self.comp_meth_cnt,
            self.comp_meth_len,
            self.blk_unit,
            self.dir_idx_sz,
            self.part_cnt,
        ) = struct.unpack_from("<IIIIIIIII", self.u, 20)

        self.off_lens_off = self.hdr_sz + self.entry_cnt * 12
        oodle_pos = self.u.find(b"Oodle\x00")
        if oodle_pos < 0:
            raise RuntimeError("Oodle compression method not found in .utoc")
        self.comp_blks_off = oodle_pos - self.comp_blk_cnt * 12

        self.dll = ctypes.CDLL(oodle_dll)
        self.decomp = self.dll.OodleLZ_Decompress
        self.decomp.argtypes = [
            ctypes.c_void_p, ctypes.c_ssize_t,
            ctypes.c_void_p, ctypes.c_ssize_t,
            ctypes.c_int, ctypes.c_int, ctypes.c_int,
            ctypes.c_void_p, ctypes.c_ssize_t,
            ctypes.c_void_p, ctypes.c_void_p,
            ctypes.c_void_p, ctypes.c_ssize_t,
            ctypes.c_int,
        ]
        self.decomp.restype = ctypes.c_ssize_t
        self._lock = threading.Lock()
        self.files = self._parse_dir_index()

    def _parse_dir_index(self) -> dict[str, int]:
        mp_pos = self.u.rfind(b"../../../")
        if mp_pos < 4:
            raise RuntimeError("Directory index mount point not found in .utoc")
        _mp, p = _read_fstring_buf(self.u, mp_pos - 4)
        dir_cnt = struct.unpack_from("<I", self.u, p)[0]; p += 4
        dirs = [struct.unpack_from("<IIII", self.u, p + i * 16) for i in range(dir_cnt)]
        p += dir_cnt * 16
        file_cnt = struct.unpack_from("<I", self.u, p)[0]; p += 4
        files = [struct.unpack_from("<III", self.u, p + i * 12) for i in range(file_cnt)]
        p += file_cnt * 12
        str_cnt = struct.unpack_from("<I", self.u, p)[0]; p += 4
        strings = []
        for _ in range(str_cnt):
            s, p = _read_fstring_buf(self.u, p)
            strings.append(s)

        mapping: dict[str, int] = {}

        def walk(di: int, prefix: str) -> None:
            if di == 0xFFFFFFFF or di >= len(dirs):
                return
            ni, fc, ns, ff = dirs[di]
            cur = prefix + (strings[ni] + "/" if ni != 0xFFFFFFFF and ni < len(strings) else "")
            fi = ff
            while fi != 0xFFFFFFFF and fi < len(files):
                fni, nf, ud = files[fi]
                mapping[cur + strings[fni]] = ud
                fi = nf
            walk(fc, cur)
            walk(ns, prefix)

        if dirs:
            walk(0, "")
        return mapping

    def read_chunk(self, entry_idx: int) -> bytes:
        b = self.u[self.off_lens_off + entry_idx * 10 : self.off_lens_off + (entry_idx + 1) * 10]
        offset = int.from_bytes(b[:5], "big")
        length = int.from_bytes(b[5:10], "big")
        if length == 0:
            return b""
        first_blk = offset // self.blk_unit
        last_blk = (offset + length - 1) // self.blk_unit
        in_blk_start = offset % self.blk_unit

        chunks = []
        with open(self.ucas_path, "rb") as cf:
            for bi in range(first_blk, last_blk + 1):
                raw = self.u[self.comp_blks_off + bi * 12 : self.comp_blks_off + (bi + 1) * 12]
                blk_off = int.from_bytes(raw[:5], "little")
                comp_sz = int.from_bytes(raw[5:8], "little")
                uncomp_sz = int.from_bytes(raw[8:11], "little")
                meth = raw[11]
                cf.seek(blk_off)
                buf = cf.read(comp_sz)
                if meth == 0:
                    chunks.append(buf[:uncomp_sz])
                else:
                    out = ctypes.create_string_buffer(uncomp_sz)
                    with self._lock:
                        ret = self.decomp(buf, comp_sz, out, uncomp_sz, 1, 1, 0, None, 0, None, None, None, 0, 3)
                    if ret != uncomp_sz:
                        raise RuntimeError(f"Oodle decompress failed on block {bi}: got {ret}, expected {uncomp_sz}")
                    chunks.append(out.raw)
        joined = b"".join(chunks)
        return joined[in_blk_start : in_blk_start + length]


def classify_audio(kind: str, stem: str) -> str:
    s = stem.upper()
    if kind == "me":
        return "victory"
    if kind == "se":
        if any(k in s for k in ("DOORBELL", "TRICK_BELL", "MADNESSBELL")):
            return "bell"
        if "COINTOSS" in s or "COIN" in s:
            return "coin"
        if any(k in s for k in ("CHEERS", "PUTGLASS", "SELECTGLASS", "FOCUSGLASS")):
            return "cheers"
        if any(k in s for k in ("DRINKING",)):
            return "drink"
        if any(k in s for k in ("PUKE", "VOMIT")):
            return "puke"
        if any(k in s for k in ("BOTTLECHANGE", "ROTATEBOARD", "TAKETRICKCARD", "TRICKCARDSERVE", "ROUNDSTART", "SWITCHPHASE", "JUDGEBOTTLE")):
            return "shuffle"
        if any(k in s for k in ("OPENDIALOG", "OPENINFOPANEL", "FEMMETRICK_RULE", "SPECIALBOTTLE")):
            return "proposal"
        if any(k in s for k in ("CLICKBUTTON_IMPORTANT", "CHALLENGEBONUS", "SOUL_GAIN", "REWARDKEY", "KEYREVEAL", "UNLOCK")):
            return "accept"
        if any(k in s for k in ("CANCEL", "ERROR", "LOCKED", "LOST", "EXTINGUISH")):
            return "reject"
        if any(k in s for k in ("LEVELUP", "STATUP", "ROUNDCOUNTUP")):
            return "victory"
        if any(k in s for k in ("CLICK", "FOCUS", "CHECKBUTTON", "ARTNEXT", "TEXTNEXT", "SWITCHTAB", "OPENMENU", "MEMO", "BOOK", "SLIDER")):
            return "click"
        if any(k in s for k in ("TRICK_", "FEMMETRICK_", "KISS", "FAMPUNCH", "PUKEYKISS")):
            return "trick"
        return "ambient"

    # Voice (Nanahira Japanese voice lines)
    if s.startswith(("SYS_STARTUP", "BAR_F_START")):
        return "welcome"
    if s.startswith("BATTLE_CHEERS"):
        return "cheers"
    if s.startswith(("BATTLE_BOTTLE", "BATTLE_D-HIGH", "BATTLE_D-LOW")):
        return "drink"
    if s.startswith(("BATTLE_B-CHOICE", "BAR_F_NEXTBATTLE")):
        return "proposal"
    if s.startswith("BATTLE_B-CONFIRM"):
        return "accept"
    if s.startswith("BATTLE_B-CANCEL"):
        return "reject"
    if s.startswith("BATTLE_WIN"):
        return "victory"
    if "MADNESSBELL" in s:
        return "bell"
    if "PUKEYKISS" in s:
        return "puke"
    if s.startswith(("BATTLE_TRICK", "BATTLE_F-TRICK", "BATTLE_D-TRICK", "BATTLE_DRAW")):
        return "trick"
    if s.startswith("BAR_TALK"):
        return "chat"
    if s.startswith("SYS_"):
        return "system"
    return "story"


def decode_one_audio(
    reader: IoStoreReader,
    kind: str,
    rel_stem: str,
    uasset_idx: int,
    ubulk_idx: int,
    out_audio: Path,
    vgmstream: str,
    ffmpeg: str,
    ffprobe: str,
    force: bool,
) -> tuple[str, dict[str, Any]] | None:
    safe_stem = re.sub(r"[^a-zA-Z0-9_\-]+", "_", rel_stem).strip("_").lower()
    audio_id = f"{kind}_{safe_stem}"
    out_ogg = out_audio / f"{audio_id}.ogg"
    cat = classify_audio(kind, rel_stem)

    if out_ogg.exists() and out_ogg.stat().st_size > 256 and not force:
        info = ffprobe_json(ffprobe, out_ogg)
        dur_ms = int(round(float(info["format"].get("duration", 0)) * 1000))
        return audio_id, {
            "file": f"audio/{audio_id}.ogg",
            "source": f"{kind.upper()}/{rel_stem}",
            "kind": kind,
            "category": cat,
            "durationMs": dur_ms,
        }

    uasset = reader.read_chunk(uasset_idx)
    ubulk = reader.read_chunk(ubulk_idx)
    p = uasset.find(UEBA_TAG)
    if p < 0 or p + UEBA_LEN > len(uasset):
        return None
    ueba_hdr = uasset[p : p + UEBA_LEN]
    ver, ch = ueba_hdr[4], ueba_hdr[5]
    rate = struct.unpack_from("<I", ueba_hdr, 8)[0]
    if ver != 1 or ch not in (1, 2) or rate < 8000 or rate > 192000:
        return None

    with tempfile.TemporaryDirectory(prefix="femme_aud_") as td:
        td_p = Path(td)
        bp = td_p / "in.binka"
        wp = td_p / "out.wav"
        op = td_p / "out.ogg"
        bp.write_bytes(ueba_hdr + ubulk)
        r = subprocess.run([vgmstream, "-o", str(wp), str(bp)], capture_output=True, text=True)
        if r.returncode != 0 or not wp.exists() or wp.stat().st_size < 44:
            return None
        subprocess.run(
            [ffmpeg, "-y", "-v", "error", "-i", str(wp), "-c:a", "libvorbis", "-q:a", "4", str(op)],
            check=True,
        )
        shutil.move(str(op), str(out_ogg))

    info = ffprobe_json(ffprobe, out_ogg)
    dur_ms = int(round(float(info["format"].get("duration", 0)) * 1000))
    return audio_id, {
        "file": f"audio/{audio_id}.ogg",
        "source": f"{kind.upper()}/{rel_stem}",
        "kind": kind,
        "category": cat,
        "durationMs": dur_ms,
    }


def copy_items_and_icons(artbook_dir: Path, out_items: Path, out_icons: Path) -> tuple[dict[str, Any], dict[str, Any]]:
    items_manifest: dict[str, Any] = {}
    icons_manifest: dict[str, Any] = {}

    item_src = artbook_dir / "Illust" / "Item"
    for p in sorted(item_src.glob("*.png")):
        stem = p.stem
        low = stem.lower()
        if low.startswith("item_bottle_"):
            cat = "bottle"
            iid = "bottle_" + low.replace("item_bottle_", "")
        elif low.startswith("item_card_"):
            cat = "card"
            iid = "card_" + low.replace("item_card_", "")
        elif low.startswith("item_key_"):
            cat = "key"
            iid = "key_" + low.replace("item_key_", "")
        elif low.startswith("item_spirits_"):
            cat = "spirit"
            iid = "spirit_" + low.replace("item_spirits_", "")
        else:
            cat = "mascot"
            iid = low.replace("item_", "")

        dst = out_items / p.name
        with Image.open(p) as im:
            w, h = im.size
            if im.mode != "RGBA":
                im.convert("RGBA").save(dst)
            elif not dst.exists() or dst.stat().st_size != p.stat().st_size:
                shutil.copy2(p, dst)
        items_manifest[iid] = {"file": f"items/{p.name}", "category": cat, "width": w, "height": h}

    icon_src = artbook_dir / "Illust" / "Achievement"
    for p in sorted(icon_src.glob("*.png")):
        iid = p.stem.lower()
        dst = out_icons / p.name
        with Image.open(p) as im:
            w, h = im.size
            if im.mode != "RGBA":
                im.convert("RGBA").save(dst)
            elif not dst.exists() or dst.stat().st_size != p.stat().st_size:
                shutil.copy2(p, dst)
        icons_manifest[iid] = {"file": f"icons/{p.name}", "width": w, "height": h}

    return items_manifest, icons_manifest


def build_bindings(anims: dict[str, Any], audio: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    def has_a(*ids: str) -> list[str]:
        return [i for i in ids if i in anims]

    def pick_audio(kind: str, cat: str, limit: int = 8) -> list[str]:
        return [k for k, v in sorted(audio.items()) if v["kind"] == kind and v["category"] == cat][:limit]

    bindings = {
        "welcome": "bow" if "bow" in anims else next(iter(anims), ""),
        "idleA": has_a("standby_a_blink", *(f"standby_a_{i:02d}" for i in range(1, 16)), "standby_a_closed"),
        "idleB": has_a("standby_b_01", "standby_b_02"),
        "idleC": has_a("standby_c_01", "standby_c_03", "standby_c_04", "standby_c_05", "standby_c_06", "standby_c_07"),
        "thinking": has_a("shuffle_b", "standby_b_01", "standby_b_02", "standby_a_09", "standby_a_11"),
        "waiting": has_a("proposal_a", "proposal_b", "proposal_c", "standby_c_01"),
        "approved": has_a("proposal_accepted_a", "proposal_accepted_b", "proposal_accepted_c", "cheers_a"),
        "denied": has_a("standby_a_10", "standby_a_08", "standby_a_13"),
        "done": has_a("victory_b", "cheers_b", "cheers_a"),
        "donePartial": has_a("result_a_02", "result_b_02", "result_c"),
        "drinkA": has_a("cheers_a", "drink_a_01", "drink_a_02", "drink_a_key"),
        "drinkB": has_a("cheers_b", "drink_b_01", "drink_b_02"),
        "drinkC": has_a("cheers_c_01", "cheers_c_02", "drink_c_01", "drink_c_02"),
        "puke": has_a("puke_03", "puke_04", "puke_05", "puke_06"),
        "drag": has_a("standby_a_14"),
        "sleep": has_a("standby_c_07", "standby_a_closed"),
        "coinToss": has_a("player_coin_toss"),
        "bell": has_a("player_bell"),
    }

    audio_bindings = {
        "welcome": pick_audio("voice", "welcome", 6) + pick_audio("se", "welcome", 3),
        "shuffle": pick_audio("se", "shuffle", 6),
        "cheers": pick_audio("voice", "cheers", 8) + pick_audio("se", "cheers", 4),
        "drink": pick_audio("voice", "drink", 8) + pick_audio("se", "drink", 4),
        "puke": pick_audio("se", "puke", 6) + pick_audio("voice", "puke", 4),
        "proposal": pick_audio("voice", "proposal", 8) + pick_audio("se", "proposal", 4),
        "accept": pick_audio("voice", "accept", 8) + pick_audio("se", "accept", 4),
        "reject": pick_audio("voice", "reject", 8) + pick_audio("se", "reject", 4),
        "victory": pick_audio("voice", "victory", 8) + pick_audio("me", "victory", 6),
        "click": pick_audio("se", "click", 8),
        "coin": pick_audio("se", "coin", 4),
        "bell": pick_audio("se", "bell", 4),
        "chat": pick_audio("voice", "chat", 16),
    }
    return bindings, audio_bindings


def main() -> int:
    ap = argparse.ArgumentParser(description="Build local Femme Soule desktop pet pack (read-only on sources).")
    ap.add_argument("--pak", default=r"D:\SteamLibrary\steamapps\common\PUKEY_GODDESS_SHOT_TRICK\PUKEY_GODDESS_SHOT_TRICK\Content\Paks\PUKEY_GODDESS_SHOT_TRICK-Windows.pak")
    ap.add_argument("--artbook", default=r"D:\DigitalArtbook")
    ap.add_argument("--out", default=os.path.expanduser(r"~/.ametyping/pet-packs/femme-soule"))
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
    out_anims = out_dir / "anims"
    out_audio = out_dir / "audio"
    out_items = out_dir / "items"
    out_icons = out_dir / "icons"
    for d in (out_anims, out_audio, out_items, out_icons):
        d.mkdir(parents=True, exist_ok=True)

    ffmpeg = find_ffmpeg(args.ffmpeg)
    ffprobe = find_ffprobe(args.ffprobe, ffmpeg)
    print(f"[tools] ffmpeg={ffmpeg}")
    print(f"[tools] ffprobe={ffprobe}")

    # 1. Transcode all 68 animations from .pak
    movie_entries = list_pak_movies(pak_path)
    print(f"[anims] Found {len(movie_entries)} movies in pak; transcoding with {args.workers} workers...")
    anims_manifest: dict[str, Any] = {}
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        futs = {
            pool.submit(transcode_one_anim, pak_path, e, out_anims, ffmpeg, ffprobe, args.ref_height, args.force): e["rel"]
            for e in movie_entries
        }
        done_cnt = 0
        for fut in as_completed(futs):
            aid, info = fut.result()
            anims_manifest[aid] = info
            done_cnt += 1
            if done_cnt % 10 == 0 or done_cnt == len(movie_entries):
                print(f"[anims] {done_cnt}/{len(movie_entries)} done (last={aid} {info['width']}x{info['height']})")
    anims_manifest = dict(sorted(anims_manifest.items()))

    # 2. Extract & transcode audio from .utoc/.ucas
    audio_manifest: dict[str, Any] = {}
    audio_notes: list[str] = []
    if not args.skip_audio:
        utoc_path = pak_path.with_suffix(".utoc")
        ucas_path = pak_path.with_suffix(".ucas")
        vgmstream = find_vgmstream(args.vgmstream)
        oodle_dll = find_oodle_dll(args.oodle_dll, pak_path)
        if not (utoc_path.exists() and ucas_path.exists() and vgmstream and oodle_dll):
            msg = f"Audio extraction skipped: utoc={utoc_path.exists()}, ucas={ucas_path.exists()}, vgmstream={vgmstream}, oodle={oodle_dll}"
            print(f"[audio] WARN: {msg}")
            audio_notes.append(msg)
        else:
            print(f"[audio] vgmstream={vgmstream}")
            print(f"[audio] oodle_dll={oodle_dll}")
            reader = IoStoreReader(utoc_path, ucas_path, oodle_dll)
            # Pair .uasset and .ubulk under Audio/{SE,ME,Voice}
            pairs: list[tuple[str, str, int, int]] = []
            for path, uid in reader.files.items():
                if not path.endswith(".ubulk"):
                    continue
                for folder, kind in (("/Audio/SE/", "se"), ("/Audio/ME/", "me"), ("/Audio/Voice/", "voice")):
                    if folder in path:
                        uasset_path = path[:-6] + ".uasset"
                        if uasset_path in reader.files:
                            rel_stem = path.split(folder, 1)[1][:-6]
                            pairs.append((kind, rel_stem, reader.files[uasset_path], uid))
                        break
            pairs.sort()
            print(f"[audio] Found {len(pairs)} SE/ME/Voice UEBA assets; decoding with {args.workers} workers...")
            skipped = 0
            with ThreadPoolExecutor(max_workers=args.workers) as pool:
                futs = [
                    pool.submit(decode_one_audio, reader, k, s, ua, ub, out_audio, vgmstream, ffmpeg, ffprobe, args.force)
                    for k, s, ua, ub in pairs
                ]
                done_cnt = 0
                for fut in as_completed(futs):
                    res = fut.result()
                    if res:
                        audio_manifest[res[0]] = res[1]
                    else:
                        skipped += 1
                    done_cnt += 1
                    if done_cnt % 100 == 0 or done_cnt == len(pairs):
                        print(f"[audio] {done_cnt}/{len(pairs)} processed (ok={len(audio_manifest)}, skipped={skipped})")
            audio_manifest = dict(sorted(audio_manifest.items()))
            if skipped:
                audio_notes.append(f"{skipped} non-UEBA or unsupported audio chunks skipped.")

    # 3. Copy items & icons from DigitalArtbook
    items_manifest, icons_manifest = copy_items_and_icons(artbook_dir, out_items, out_icons)
    print(f"[static] items={len(items_manifest)}, icons={len(icons_manifest)}")

    # 4. Write manifest.json
    bindings, audio_bindings = build_bindings(anims_manifest, audio_manifest)
    manifest = {
        "schemaVersion": 1,
        "id": "femme-soule",
        "name": "Femme Soule",
        "mascot": "items/Item_usagi.png",
        "mascotIcon": "icons/Achievement_32.png",
        "canvas": {"width": 320, "height": 320, "padTopRatio": 0.22, "padSideRatio": 0.15},
        "theme": {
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
        },
        "anims": anims_manifest,
        "audio": audio_manifest,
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
