"""Official localization & voice-text corpus extractor for the Femme Soule pet pack.

Reads DA_LocalizeTextData_*.uasset from the UE5 IoStore container (read-only),
maps 698+ voice files 1:1 to official Japanese/Simplified-Chinese/English text,
extracts official drink & key names, and writes voice_corpus.jsonl for future TTS training.
"""

from __future__ import annotations

import json
import re
import struct
from pathlib import Path
from typing import Any

from femme_pack_iostore import read_fstring_buf

# Drink ID -> official key in DA_LocalizeTextData_Drink
DRINK_LOC_KEYS = {
    "bottle_water": "SYS_02BOT_30_00",
    "bottle_hellmouth": "SYS_02BOT_10_00",
    "bottle_hellquila": "SYS_02BOT_20_00",
    "bottle_belphemead": "SYS_02BOT_60_00",
    "bottle_asmoretto": "SYS_02BOT_70_00",
    "bottle_mamontreau": "SYS_02BOT_90_00",
    "bottle_leviavit": "SYS_02BOT_100_00",
    "bottle_beelzebourbon": "SYS_02BOT_110_00",
    "bottle_lucifabsinthe": "SYS_02BOT_50_00",
    "bottle_satavodka": "SYS_02BOT_80_00",
    "bottle_astarquila": "SYS_02BOT_120_00",
    "bottle_hellspiritus": "SYS_02BOT_40_00",
}

KEY_LOC_KEYS = {
    "key_silver": ("SYS_00KEY_01_00", "SYS_00KEY_01_01"),
    "key_gold": ("SYS_00KEY_02_00", "SYS_00KEY_02_01"),
    "key_goddess": ("SYS_00KEY_03_00", "SYS_00KEY_03_01"),
}


def parse_loc_asset(buf: bytes) -> dict[str, dict[str, str]]:
    """Parse a UE5 DA_LocalizeTextData_*.uasset binary table into {key: {lang: text}}."""
    ja_pat = struct.pack("<i", 3) + b"ja\x00"
    pos = buf.find(ja_pat)
    if pos < 4:
        return {}
    lang_cnt = struct.unpack_from("<I", buf, pos - 4)[0]
    if lang_cnt < 1 or lang_cnt > 32:
        return {}
    p = pos
    langs: list[str] = []
    for _ in range(lang_cnt):
        s, p = read_fstring_buf(buf, p)
        langs.append(s)
    cnt = struct.unpack_from("<I", buf, p)[0]
    p += 4
    rows: dict[str, dict[str, str]] = {}
    for _ in range(cnt):
        if p + 6 > len(buf):
            break
        p += 2  # UE5 UnversionedStruct 2-byte header (00 05)
        key, p = read_fstring_buf(buf, p)
        arr_cnt = struct.unpack_from("<I", buf, p)[0]
        p += 4
        vals: list[str] = []
        for _ in range(arr_cnt):
            v, p = read_fstring_buf(buf, p)
            vals.append(v)
        rows[key] = {langs[i]: vals[i] for i in range(min(len(langs), len(vals)))}
    return rows


def load_all_localization(reader: Any) -> dict[str, dict[str, str]]:
    """Load and merge all 17 DA_LocalizeTextData_*.uasset tables."""
    merged: dict[str, dict[str, str]] = {}
    if reader is None:
        return merged
    for path in sorted(reader.files):
        if "/Bacchus/Text/DA_LocalizeTextData_" in path and path.endswith(".uasset"):
            try:
                rows = parse_loc_asset(reader.read_chunk(reader.files[path]))
                merged.update(rows)
            except Exception as exc:
                print(f"[localize] WARN failed {path}: {exc}")
    return merged


def _clean_text(s: str) -> str:
    return re.sub(r"\s+", " ", (s or "").replace("\r", "")).strip()


def _extract_phase(stem: str) -> int | None:
    m = re.search(r"PHASE(\d+)", stem.upper())
    return int(m.group(1)) if m else None


def _is_clean_for_tts(ja: str, dur_ms: int, cat: str) -> bool:
    if not ja or dur_ms < 1200 or dur_ms > 10500:
        return False
    if cat in ("puke",):
        return False
    # Exclude pure ellipses / non-verbal groans
    stripped = re.sub(r"[…・、。！？!?♥♡♪\s\-~〜っッ]+", "", ja)
    return len(stripped) >= 3


def enrich_audio_and_export_corpus(
    audio_manifest: dict[str, Any],
    loc_table: dict[str, dict[str, str]],
    out_dir: Path,
) -> tuple[dict[str, Any], dict[str, int]]:
    """Attach official ja/zh/en text & phase to voice entries and export voice_corpus.jsonl."""
    matched = 0
    total_voice = 0
    tts_ready = 0
    corpus_lines: list[str] = []

    for aid, entry in sorted(audio_manifest.items()):
        if entry.get("kind") != "voice":
            continue
        total_voice += 1
        src = str(entry.get("source", ""))
        stem = src.split("/")[-1] if "/" in src else src
        phase = _extract_phase(stem)
        if phase is not None:
            entry["phase"] = phase

        # Exact match, or strip trailing underscore (e.g. BATTLE_TRICK_PUKEYKISS_000_)
        loc = loc_table.get(stem) or loc_table.get(stem.rstrip("_"))
        ja = _clean_text(loc.get("ja", "")) if loc else ""
        zh = _clean_text(loc.get("zh-hans", "")) if loc else ""
        en = _clean_text(loc.get("en", "")) if loc else ""
        if loc and (ja or zh):
            matched += 1
            entry["ja"] = ja
            entry["zh"] = zh
            if en:
                entry["en"] = en
            entry["textSource"] = "official"
        else:
            entry["textSource"] = "unmatched"

        clean_tts = _is_clean_for_tts(ja, int(entry.get("durationMs") or 0), str(entry.get("category", "")))
        if clean_tts:
            tts_ready += 1

        corpus_lines.append(
            json.dumps(
                {
                    "id": aid,
                    "sourceKey": stem,
                    "file": entry["file"],
                    "category": entry.get("category", ""),
                    "phase": phase,
                    "durationMs": entry.get("durationMs", 0),
                    "ja": ja,
                    "zh": zh,
                    "en": en,
                    "textSource": entry["textSource"],
                    "cleanForTts": clean_tts,
                },
                ensure_ascii=False,
            )
        )

    corpus_path = out_dir / "voice_corpus.jsonl"
    corpus_path.write_text("\n".join(corpus_lines) + ("\n" if corpus_lines else ""), encoding="utf-8")

    # Build official drink & key texts
    drinks_meta: dict[str, dict[str, str]] = {}
    for bid, lkey in DRINK_LOC_KEYS.items():
        row = loc_table.get(lkey, {})
        drinks_meta[bid] = {
            "zh": _clean_text(row.get("zh-hans", "")),
            "ja": _clean_text(row.get("ja", "")),
            "en": _clean_text(row.get("en", "")),
        }

    keys_meta: dict[str, dict[str, str]] = {}
    for kid, (name_k, desc_k) in KEY_LOC_KEYS.items():
        nr = loc_table.get(name_k, {})
        dr = loc_table.get(desc_k, {})
        keys_meta[kid] = {
            "zh": _clean_text(nr.get("zh-hans", "")),
            "descZh": _clean_text(dr.get("zh-hans", "")),
            "en": _clean_text(nr.get("en", "")),
        }

    texts = {"drinks": drinks_meta, "keys": keys_meta}
    stats = {"totalVoice": total_voice, "matchedVoice": matched, "ttsReady": tts_ready}
    return texts, stats
