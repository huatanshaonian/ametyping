"""UE5 IoStore (.utoc/.ucas) reader with Oodle decompression, plus UEBA Bink Audio decoding.

Imported by build-femme-pack.py. Reads the game container read-only.
"""

from __future__ import annotations

import ctypes
import json
import re
import shutil
import struct
import subprocess
import tempfile
import threading
from pathlib import Path
from typing import Any

UEBA_TAG = b"ABEU"
UEBA_LEN = 28


def read_fstring_buf(buf: bytes, pos: int) -> tuple[str, int]:
    n = struct.unpack_from("<i", buf, pos)[0]
    pos += 4
    if n == 0:
        return "", pos
    if n > 0:
        return buf[pos : pos + n].rstrip(b"\x00").decode("utf-8", "replace"), pos + n
    end = pos - n * 2
    return buf[pos:end].rstrip(b"\x00\x00").decode("utf-16-le", "replace"), end


def ffprobe_json(ffprobe: str, path: Path) -> dict[str, Any]:
    cmd = [ffprobe, "-v", "error", "-show_format", "-show_streams", "-of", "json", str(path)]
    r = subprocess.run(cmd, capture_output=True, text=True, check=True)
    return json.loads(r.stdout)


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
        _mp, p = read_fstring_buf(self.u, mp_pos - 4)
        dir_cnt = struct.unpack_from("<I", self.u, p)[0]; p += 4
        dirs = [struct.unpack_from("<IIII", self.u, p + i * 16) for i in range(dir_cnt)]
        p += dir_cnt * 16
        file_cnt = struct.unpack_from("<I", self.u, p)[0]; p += 4
        files = [struct.unpack_from("<III", self.u, p + i * 12) for i in range(file_cnt)]
        p += file_cnt * 12
        str_cnt = struct.unpack_from("<I", self.u, p)[0]; p += 4
        strings = []
        for _ in range(str_cnt):
            s, p = read_fstring_buf(self.u, p)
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
    if kind == "bgm":
        return "bgm"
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


def measure_leading_silence_ms(ffmpeg: str, audio_path: Path, thresh_db: float = -50.0) -> float:
    """Measure leading silence duration (ms) below thresh_db using mono 24 kHz PCM."""
    raw = subprocess.check_output(
        [ffmpeg, "-v", "error", "-i", str(audio_path), "-ac", "1", "-ar", "24000", "-f", "f32le", "pipe:1"]
    )
    n = len(raw) // 4
    if n <= 0:
        return 0.0
    samples = struct.unpack(f"<{n}f", raw)
    thresh = 10.0 ** (thresh_db / 20.0)
    onset = next((i for i, s in enumerate(samples) if abs(s) >= thresh), n)
    return onset / 24.0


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

    def entry(dur_ms: int, trim_start_ms: int = 0) -> tuple[str, dict[str, Any]]:
        meta: dict[str, Any] = {
            "file": f"audio/{audio_id}.ogg",
            "source": f"{kind.upper()}/{rel_stem}",
            "kind": kind,
            "category": cat,
            "durationMs": dur_ms,
        }
        if trim_start_ms > 0:
            meta["trimStartMs"] = trim_start_ms
        return audio_id, meta

    if out_ogg.exists() and out_ogg.stat().st_size > 256 and not force:
        info = ffprobe_json(ffprobe, out_ogg)
        dur_ms = int(round(float(info["format"].get("duration", 0)) * 1000))
        trim_ms = 0
        if kind not in ("se", "bgm"):
            lead_ms = measure_leading_silence_ms(ffmpeg, out_ogg, -46.0)
            if lead_ms >= 180.0 and lead_ms < dur_ms - 120.0:
                trim_ms = int(round(max(0.0, lead_ms - 60.0)))
        return entry(dur_ms, trim_ms)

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

    trim_ms = 0
    with tempfile.TemporaryDirectory(prefix="femme_aud_") as td:
        td_p = Path(td)
        bp = td_p / "in.binka"
        wp = td_p / "out.wav"
        op = td_p / "out.ogg"
        bp.write_bytes(ueba_hdr + ubulk)
        r = subprocess.run([vgmstream, "-o", str(wp), str(bp)], capture_output=True, text=True)
        if r.returncode != 0 or not wp.exists() or wp.stat().st_size < 44:
            return None
        cmd = [ffmpeg, "-y", "-v", "error"]
        af: list[str] = []
        if kind == "se":
            # Game cutscene SEs often carry 0.8-3.2s of pure digital-zero windup
            # (e.g. se_trick_bell 1245ms, se_cointoss 887ms). Strip dead leading
            # silence while preserving a 12ms attack margin for snappy desktop triggers.
            lead_ms = measure_leading_silence_ms(ffmpeg, wp, -50.0)
            if lead_ms >= 35.0:
                cut_sec = max(0.0, (lead_ms - 12.0) / 1000.0)
                cmd += ["-ss", f"{cut_sec:.4f}"]
                af.append("afade=t=in:d=0.005")
        elif kind == "bgm":
            # Preserve exact seamless loop boundaries for game BGM tracks.
            pass
        else:
            # Keep raw voice/ME bytes untouched (preserves TTS training corpus),
            # but record trimStartMs in manifest when cutscene silence >= 180ms.
            lead_ms = measure_leading_silence_ms(ffmpeg, wp, -46.0)
            if lead_ms >= 180.0:
                trim_ms = int(round(max(0.0, lead_ms - 60.0)))
        cmd += ["-i", str(wp)]
        if af:
            cmd += ["-af", ",".join(af)]
        q = "5" if kind == "bgm" else "4"
        cmd += ["-c:a", "libvorbis", "-q:a", q, str(op)]
        subprocess.run(cmd, check=True)
        shutil.move(str(op), str(out_ogg))

    info = ffprobe_json(ffprobe, out_ogg)
    dur_ms = int(round(float(info["format"].get("duration", 0)) * 1000))
    if trim_ms >= dur_ms - 120:
        trim_ms = 0
    return entry(dur_ms, trim_ms)
