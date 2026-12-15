#!/usr/bin/env python3
"""Generate gothic pixel-art icon pack & curated gothic wallpapers for the Web Desktop.

Outputs:
  - remote/public/icons-gothic/<name>.png      (32x32 crisp pixel art)
  - remote/public/icons-gothic/<name>-16.png   (16x16 crisp pixel art)
  - remote/public/wall/gothic_*.webp           (1920x1080 compressed gothic wallpapers)

Pixel-art icons match the exact 32x32 visual language of the game's achievement sprites:
  1px obsidian ink outline (#09070C), dusty crimson-rose, antique gold, arcane cyan,
  warm parchment-lavender, and deep plum shadows.
"""

from __future__ import annotations

import os
from pathlib import Path
from PIL import Image, ImageDraw
import pymupdf

REPO = Path(__file__).resolve().parent.parent
OUT_ICONS = REPO / "remote" / "public" / "icons-gothic"
OUT_WALLS = REPO / "remote" / "public" / "wall"
ARTBOOK_DIR = Path(r"D:\SteamLibrary\steamapps\common\PUKEY_GODDESS_SHOT_TRICK\DigitalArtbook")
ACH_DIR = ARTBOOK_DIR / "Illust" / "Achievement"

# Signature gothic jewel-box pixel palette (sampled from achievement pixel art)
PAL = {
    ".": (0, 0, 0, 0),          # transparent
    "K": (10, 7, 14, 255),      # pure obsidian ink outline
    "D": (34, 22, 42, 255),     # deep plum shadow
    "P": (62, 40, 68, 255),     # plum midtone
    "V": (98, 66, 102, 255),    # lavender-plum highlight
    "M": (146, 46, 86, 255),    # wine-crimson dark
    "R": (212, 74, 118, 255),   # rose-crimson mid
    "I": (244, 148, 184, 255),  # pale rose glint
    "g": (132, 92, 34, 255),    # antique bronze dark
    "G": (212, 166, 74, 255),   # antique gold
    "Y": (246, 222, 142, 255),  # bright gold highlight
    "c": (42, 104, 142, 255),   # arcane deep teal
    "C": (88, 206, 214, 255),   # arcane cyan soul flame
    "B": (182, 246, 248, 255),  # pale spirit glow
    "s": (138, 124, 140, 255),  # aged stone/silver dark
    "S": (196, 184, 198, 255),  # parchment/silver mid
    "W": (242, 234, 238, 255),  # ivory white highlight
}


def new_canvas() -> Image.Image:
    return Image.new("RGBA", (32, 32), (0, 0, 0, 0))


def px(im: Image.Image, x: int, y: int, ch: str) -> None:
    if 0 <= x < 32 and 0 <= y < 32:
        im.putpixel((x, y), PAL[ch])


def rect(im: Image.Image, x0: int, y0: int, x1: int, y1: int, fill: str, outline: str | None = None) -> None:
    for y in range(y0, y1 + 1):
        for x in range(x0, x1 + 1):
            is_edge = x == x0 or x == x1 or y == y0 or y == y1
            if outline and is_edge:
                px(im, x, y, outline)
            elif fill:
                px(im, x, y, fill)


def line(im: Image.Image, x0: int, y0: int, x1: int, y1: int, ch: str) -> None:
    d = ImageDraw.Draw(im)
    d.line([(x0, y0), (x1, y1)], fill=PAL[ch], width=1)


def add_outline(im: Image.Image, color: tuple[int, int, int, int] = PAL["K"]) -> Image.Image:
    """Add crisp 1px 4-connected obsidian ink outline around all opaque pixels."""
    out = im.copy()
    w, h = im.size
    src = im.load()
    dst = out.load()
    for y in range(h):
        for x in range(w):
            if src[x, y][3] > 0:
                continue
            for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                nx, ny = x + dx, y + dy
                if 0 <= nx < w and 0 <= ny < h and src[nx, ny][3] > 0:
                    dst[x, y] = color
                    break
    return out


def save_icon(name: str, im32: Image.Image) -> None:
    im32 = im32.convert("RGBA")
    if im32.size != (32, 32):
        im32 = im32.resize((32, 32), Image.Resampling.NEAREST)
    im32.save(OUT_ICONS / f"{name}.png")
    # Crisp 16x16 variant (box-sampled alpha thresholded gently for legible small titlebars)
    im16 = im32.resize((16, 16), Image.Resampling.BILINEAR)
    # Sharpen near-opaque edges slightly while keeping pixel-art crispness
    im16_n = im32.resize((16, 16), Image.Resampling.NEAREST)
    # Blend: prefer crisp nearest for 32->16 icons with clean silhouettes
    im16_n.save(OUT_ICONS / f"{name}-16.png")


def import_achievement_icon(name: str, ach_num: int, pad_bg: bool = False) -> None:
    p = ACH_DIR / f"Achievement_{ach_num:02d}.png"
    im = Image.open(p).convert("RGBA")
    # Original achievement art is 32x32 nearest-scaled 8x to 256x256
    im32 = im.resize((32, 32), Image.Resampling.NEAREST)
    if not pad_bg:
        # Remove the flat dark-purple square backdrop (#251a30 / #271c34) around standalone sprites
        bg = im32.getpixel((0, 0))
        if bg[3] == 255:
            # Flood-fill from border pixels matching the solid backdrop color
            pix = im32.load()
            vis = set()
            stack = [(x, 0) for x in range(32)] + [(x, 31) for x in range(32)] + [(0, y) for y in range(32)] + [(31, y) for y in range(32)]
            while stack:
                x, y = stack.pop()
                if (x, y) in vis:
                    continue
                c = pix[x, y]
                if abs(c[0] - bg[0]) + abs(c[1] - bg[1]) + abs(c[2] - bg[2]) <= 24:
                    vis.add((x, y))
                    pix[x, y] = (0, 0, 0, 0)
                    for dx, dy in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                        nx, ny = x + dx, y + dy
                        if 0 <= nx < 32 and 0 <= ny < 32 and (nx, ny) not in vis:
                            stack.append((nx, ny))
    save_icon(name, im32)


# ---------------- Custom 32x32 Gothic Pixel-Art Icons ----------------

def draw_grimoire() -> Image.Image:
    """文献 (catalog): crimson gothic grimoire with gold clasp & bookmark ribbon."""
    im = new_canvas()
    # Spine & cover
    rect(im, 6, 4, 24, 26, "M")
    rect(im, 9, 4, 24, 24, "R")
    rect(im, 6, 4, 9, 26, "D")
    # Pages edge at bottom & right
    rect(im, 9, 24, 24, 26, "S")
    rect(im, 10, 25, 23, 25, "W")
    rect(im, 24, 6, 25, 25, "S")
    # Gold corner mounts & spine ribs
    for x, y in ((10, 5), (11, 5), (10, 6), (22, 5), (23, 5), (23, 6), (10, 22), (10, 23), (11, 23), (23, 22), (22, 23), (23, 23)):
        px(im, x, y, "G")
    for y in (8, 14, 20):
        rect(im, 6, y, 8, y, "G")
    # Center arcane diamond emblem
    for dx, dy, ch in ((0, -3, "Y"), (-1, -2, "G"), (0, -2, "Y"), (1, -2, "G"),
                       (-2, -1, "G"), (-1, -1, "C"), (0, -1, "B"), (1, -1, "C"), (2, -1, "G"),
                       (-1, 0, "G"), (0, 0, "C"), (1, 0, "G"), (0, 1, "g")):
        px(im, 16 + dx, 14 + dy, ch)
    # Crimson ribbon bookmark hanging out bottom
    rect(im, 15, 26, 17, 29, "R")
    px(im, 16, 29, ".")
    px(im, 15, 28, "I")
    return add_outline(im)


def draw_mail() -> Image.Image:
    """邮件 (outlook_express): parchment letter with crimson wax seal."""
    im = new_canvas()
    rect(im, 3, 7, 28, 24, "S")
    rect(im, 4, 8, 27, 23, "W")
    rect(im, 4, 22, 27, 23, "s")
    # Flap diagonals
    line(im, 4, 8, 15, 17, "s")
    line(im, 27, 8, 16, 17, "s")
    line(im, 4, 23, 12, 16, "s")
    line(im, 27, 23, 19, 16, "s")
    # Gold inner frame accents
    rect(im, 4, 8, 27, 8, "G")
    # Crimson wax seal at center
    rect(im, 13, 14, 18, 19, "M")
    rect(im, 14, 15, 17, 18, "R")
    px(im, 14, 15, "I")
    px(im, 15, 16, "Y")
    px(im, 16, 17, "G")
    return add_outline(im)


def draw_calendar() -> Image.Image:
    """日历 (calendar): gothic wall calendar with crimson top bar & gold moon emblem."""
    im = new_canvas()
    rect(im, 5, 6, 26, 26, "W")
    rect(im, 5, 6, 26, 11, "M")
    rect(im, 6, 7, 25, 10, "R")
    # Brass hanging rings
    rect(im, 9, 4, 11, 7, "G")
    px(im, 10, 4, "Y")
    rect(im, 20, 4, 22, 7, "G")
    px(im, 21, 4, "Y")
    # Gold divider
    rect(im, 5, 11, 26, 11, "G")
    # Grid dots & highlighted date
    for gy in (14, 18, 22):
        for gx in (8, 13, 18, 23):
            rect(im, gx, gy, gx + 1, gy + 1, "s")
    # Highlighted crimson/gold day box
    rect(im, 17, 17, 20, 20, "R")
    px(im, 18, 18, "Y")
    px(im, 19, 18, "G")
    # Bottom shadow
    rect(im, 5, 25, 26, 26, "s")
    return add_outline(im)


def draw_hourglass() -> Image.Image:
    """工作日报 (history): antique brass hourglass with golden sand."""
    im = new_canvas()
    # Top & bottom brass plates
    rect(im, 7, 4, 24, 6, "G")
    rect(im, 8, 4, 23, 5, "Y")
    rect(im, 7, 25, 24, 27, "G")
    rect(im, 8, 26, 23, 27, "g")
    # Side pillars
    rect(im, 8, 7, 9, 24, "g")
    rect(im, 22, 7, 23, 24, "g")
    px(im, 8, 8, "G")
    px(im, 22, 8, "G")
    # Glass bulbs
    for i in range(7):
        rect(im, 11 + i // 2, 7 + i, 20 - i // 2, 7 + i, "P" if i < 2 else "C")
        rect(im, 11 + i // 2, 24 - i, 20 - i // 2, 24 - i, "P" if i > 3 else "G")
    # Sand in upper bulb & trickle
    rect(im, 12, 10, 19, 12, "G")
    rect(im, 13, 10, 17, 11, "Y")
    rect(im, 14, 13, 17, 14, "G")
    rect(im, 15, 15, 16, 20, "Y")
    # Sand mound in bottom bulb
    rect(im, 14, 21, 17, 22, "Y")
    rect(im, 12, 22, 19, 24, "G")
    rect(im, 11, 24, 20, 24, "g")
    # Glass highlight
    px(im, 11, 8, "B")
    px(im, 12, 9, "B")
    return add_outline(im)


def draw_memory_phial() -> Image.Image:
    """记忆与存档 (memory): glowing arcane memory jar with cork & cyan soul motes."""
    im = new_canvas()
    # Cork & brass collar
    rect(im, 13, 4, 18, 6, "g")
    rect(im, 14, 4, 17, 5, "G")
    rect(im, 11, 7, 20, 9, "G")
    rect(im, 12, 7, 19, 8, "Y")
    # Rounded glass body
    rect(im, 8, 10, 23, 25, "D")
    rect(im, 7, 12, 24, 23, "D")
    rect(im, 9, 25, 22, 26, "P")
    # Luminous arcane liquid & motes inside
    rect(im, 9, 15, 22, 24, "c")
    rect(im, 10, 16, 21, 22, "C")
    rect(im, 12, 18, 19, 21, "B")
    # Floating golden memory sparkles
    for x, y, ch in ((12, 12, "Y"), (18, 13, "B"), (15, 11, "C"), (11, 17, "Y"), (19, 19, "W"), (15, 22, "Y")):
        px(im, x, y, ch)
    # Glass rim gleam
    rect(im, 9, 12, 9, 17, "W")
    px(im, 10, 11, "B")
    return add_outline(im)


def draw_projects() -> Image.Image:
    """项目管理 (projects): obsidian blueprint parchment with golden connected topology nodes."""
    im = new_canvas()
    # Scroll / ledger sheet
    rect(im, 4, 5, 27, 26, "D")
    rect(im, 5, 6, 26, 25, "P")
    # Gold border corners
    rect(im, 5, 6, 26, 6, "g")
    rect(im, 5, 25, 26, 25, "g")
    for x, y in ((5, 6), (26, 6), (5, 25), (26, 25)):
        px(im, x, y, "Y")
    # Topology links
    line(im, 15, 11, 9, 20, "G")
    line(im, 16, 11, 22, 20, "G")
    line(im, 10, 20, 21, 20, "C")
    # Master node (top, rose-gold)
    rect(im, 13, 8, 18, 13, "R")
    rect(im, 14, 9, 17, 12, "Y")
    px(im, 15, 10, "W")
    # Left worker node (cyan)
    rect(im, 7, 18, 11, 22, "c")
    rect(im, 8, 19, 10, 21, "C")
    px(im, 8, 19, "B")
    # Right worker node (cyan)
    rect(im, 20, 18, 24, 22, "c")
    rect(im, 21, 19, 23, 21, "C")
    px(im, 21, 19, "B")
    return add_outline(im)


def draw_infra_servers() -> Image.Image:
    """设备与算力 (network_three_pcs): 3 gothic obsidian compute spires linked by cyan bus."""
    im = new_canvas()
    # Center tall spire
    rect(im, 12, 4, 19, 23, "D")
    rect(im, 13, 5, 18, 22, "P")
    rect(im, 13, 4, 18, 5, "G")
    # Left spire
    rect(im, 4, 10, 10, 23, "D")
    rect(im, 5, 11, 9, 22, "P")
    rect(im, 5, 10, 9, 11, "g")
    # Right spire
    rect(im, 21, 10, 27, 23, "D")
    rect(im, 22, 11, 26, 22, "P")
    rect(im, 22, 10, 26, 11, "g")
    # Glowing status LEDs
    for y in (8, 12, 16):
        rect(im, 14, y, 17, y, "C")
        px(im, 14, y, "B")
    for y in (14, 18):
        rect(im, 6, y, 8, y, "R")
        rect(im, 23, y, 25, y, "R")
    # Network bus line at base
    rect(im, 6, 25, 25, 26, "G")
    rect(im, 14, 24, 17, 27, "Y")
    px(im, 7, 24, "C")
    px(im, 24, 24, "C")
    return add_outline(im)


def draw_computer(mini: bool = False) -> Image.Image:
    """我的电脑 (computer_explorer / computer_2): gothic obsidian CRT with rose-gold terminal."""
    im = new_canvas()
    # CRT chassis
    rect(im, 4, 5, 27, 21, "P")
    rect(im, 5, 6, 26, 20, "D")
    # Brass corner trim
    for x, y in ((4, 5), (5, 5), (26, 5), (27, 5), (4, 21), (27, 21)):
        px(im, x, y, "G")
    # Glowing gothic screen
    rect(im, 7, 8, 24, 18, "M")
    rect(im, 8, 9, 23, 17, "D")
    # Rose-gold + cyan prompt lines on screen
    rect(im, 10, 10, 13, 11, "R")
    rect(im, 15, 10, 21, 11, "Y")
    rect(im, 10, 13, 19, 13, "C")
    rect(im, 10, 15, 16, 15, "S")
    px(im, 22, 19, "C")  # power jewel
    # Stand & keyboard base
    rect(im, 12, 22, 19, 24, "P")
    rect(im, 7, 24, 24, 27, "P")
    rect(im, 8, 25, 23, 26, "G" if not mini else "V")
    rect(im, 9, 25, 22, 25, "S")
    return add_outline(im)


def draw_two_pcs() -> Image.Image:
    """网上邻居 (network_normal_two_pcs): twin gothic monitors bridged by cyan link."""
    im = new_canvas()
    # Left monitor
    rect(im, 3, 6, 15, 16, "P")
    rect(im, 5, 8, 13, 14, "D")
    rect(im, 6, 9, 11, 10, "C")
    rect(im, 6, 12, 12, 12, "R")
    rect(im, 6, 17, 12, 18, "G")
    # Right monitor
    rect(im, 16, 13, 28, 23, "P")
    rect(im, 18, 15, 26, 21, "D")
    rect(im, 19, 16, 24, 17, "Y")
    rect(im, 19, 19, 25, 19, "C")
    rect(im, 19, 24, 25, 25, "G")
    # Arcane bridge cable
    line(im, 9, 19, 9, 24, "C")
    line(im, 9, 24, 18, 24, "C")
    px(im, 13, 24, "B")
    return add_outline(im)


def draw_todo_scroll() -> Image.Image:
    """重要计划 (sched_task): parchment checklist with gold checkmarks & crimson wax."""
    im = new_canvas()
    rect(im, 6, 4, 25, 27, "S")
    rect(im, 7, 5, 24, 26, "W")
    rect(im, 6, 4, 25, 6, "G")
    rect(im, 7, 4, 24, 5, "Y")
    # 3 checklist rows
    for y in (10, 16, 22):
        # Gold checkmark
        px(im, 9, y, "R")
        px(im, 10, y + 1, "R")
        px(im, 11, y, "R")
        px(im, 12, y - 1, "R")
        # Text line
        rect(im, 14, y, 22, y, "P")
    rect(im, 6, 26, 25, 27, "s")
    return add_outline(im)


def draw_office_folio() -> Image.Image:
    """Office 文档 (directory_open_cool): dark plum gothic leather folder with gold clasp."""
    im = new_canvas()
    # Back tab & folder
    rect(im, 4, 7, 14, 10, "G")
    rect(im, 5, 8, 13, 9, "Y")
    rect(im, 4, 10, 27, 25, "D")
    # Peeking parchment pages
    rect(im, 7, 9, 24, 13, "W")
    rect(im, 9, 11, 21, 11, "R")
    # Front leather flap
    rect(im, 4, 13, 27, 25, "P")
    rect(im, 5, 14, 26, 24, "M")
    rect(im, 5, 14, 26, 14, "R")
    # Gold clasp center
    rect(im, 13, 17, 18, 21, "G")
    rect(im, 14, 18, 17, 20, "Y")
    px(im, 15, 19, "D")
    return add_outline(im)


def draw_notepad_quill() -> Image.Image:
    """记事本 (notepad): feathered crimson-ivory quill pen over gothic parchment."""
    im = new_canvas()
    # Parchment sheet
    rect(im, 5, 7, 22, 26, "S")
    rect(im, 6, 8, 21, 25, "W")
    for y in (11, 15, 19, 22):
        rect(im, 8, y, 18, y, "s")
    # Quill feather diagonally from top-right to bottom-center
    for i in range(14):
        x = 26 - i
        y = 5 + i
        px(im, x, y, "Y" if i > 10 else "R")
        if i < 10:
            px(im, x - 1, y, "I" if i < 4 else "R")
            px(im, x, y + 1, "M")
            if i < 7:
                px(im, x + 1, y, "I")
    # Ink tip & small inkwell
    px(im, 12, 19, "D")
    rect(im, 21, 21, 26, 26, "D")
    rect(im, 22, 22, 25, 25, "P")
    rect(im, 22, 20, 25, 21, "G")
    px(im, 23, 22, "C")
    return add_outline(im)


def draw_paint_palette() -> Image.Image:
    """画板 (paint): dark gothic wood palette with crimson/gold/cyan pigment dabs & brush."""
    im = new_canvas()
    # Oval palette body
    rect(im, 5, 9, 25, 24, "g")
    rect(im, 7, 7, 23, 25, "g")
    rect(im, 6, 10, 24, 23, "P")
    rect(im, 8, 8, 22, 24, "P")
    # Thumb hole
    rect(im, 9, 19, 12, 21, ".")
    # Pigment dabs
    rect(im, 10, 10, 12, 12, "R")
    px(im, 10, 10, "I")
    rect(im, 15, 9, 17, 11, "Y")
    rect(im, 20, 11, 22, 13, "C")
    px(im, 20, 11, "B")
    rect(im, 19, 16, 21, 18, "W")
    # Diagonal brush
    line(im, 15, 25, 27, 13, "G")
    line(im, 16, 25, 27, 14, "g")
    rect(im, 25, 11, 28, 14, "R")
    px(im, 27, 11, "I")
    return add_outline(im)


def draw_gramophone_icon(muted: bool = False) -> Image.Image:
    """声音 (loudspeaker_rays / loudspeaker_muted): vintage brass gramophone horn."""
    im = new_canvas()
    # Wooden plinth
    rect(im, 6, 21, 22, 26, "M")
    rect(im, 7, 22, 21, 25, "D")
    rect(im, 6, 21, 22, 21, "G")
    # Turntable disc & arm
    rect(im, 8, 19, 20, 20, "P")
    rect(im, 17, 14, 19, 20, "G")
    # Brass horn bell
    rect(im, 12, 7, 21, 14, "G")
    rect(im, 9, 5, 15, 14, "Y")
    rect(im, 10, 6, 13, 13, "g")
    rect(im, 11, 7, 13, 12, "D")
    if muted:
        line(im, 5, 5, 26, 26, "R")
        line(im, 6, 5, 26, 25, "I")
        line(im, 26, 5, 5, 26, "R")
    else:
        # Golden sound notes / waves
        for x, y, ch in ((24, 8, "Y"), (25, 7, "Y"), (26, 9, "G"), (25, 13, "C"), (27, 12, "B"), (26, 16, "Y")):
            px(im, x, y, ch)
    return add_outline(im)


def draw_doc_badge(color_mid: str, color_hi: str, letter: str) -> Image.Image:
    """word / excel / ppt gothic parchment document with colored seal."""
    im = new_canvas()
    rect(im, 6, 4, 24, 27, "S")
    rect(im, 7, 5, 23, 26, "W")
    # Folded corner
    rect(im, 20, 4, 24, 8, "G")
    rect(im, 21, 5, 23, 7, "Y")
    # Colored banner
    rect(im, 8, 11, 22, 20, color_mid)
    rect(im, 9, 12, 21, 19, color_hi)
    # Minimal pixel stripe detail inside banner
    rect(im, 11, 14, 19, 14, "W")
    rect(im, 11, 16, 17, 16, "W")
    rect(im, 11, 18, 19, 18, "S")
    # Bottom lines
    rect(im, 9, 23, 21, 23, "s")
    return add_outline(im)


def draw_bell_alert() -> Image.Image:
    """msg_information: silver gothic handbell (echoing Femme's bar bell)."""
    im = new_canvas()
    # Handle & finial
    rect(im, 15, 4, 16, 11, "S")
    px(im, 15, 4, "W")
    rect(im, 13, 10, 18, 11, "G")
    # Bell dome
    rect(im, 11, 12, 20, 15, "S")
    rect(im, 9, 16, 22, 21, "S")
    rect(im, 7, 22, 24, 24, "S")
    rect(im, 11, 13, 14, 22, "W")
    rect(im, 19, 13, 21, 23, "s")
    # Clapper & shimmer
    rect(im, 14, 25, 17, 26, "G")
    px(im, 15, 25, "Y")
    px(im, 6, 13, "R")
    px(im, 25, 13, "R")
    return add_outline(im)


def build_all_icons() -> None:
    OUT_ICONS.mkdir(parents=True, exist_ok=True)

    # 1. Direct iconic matches from the game's 32x32 achievement pixel art
    import_achievement_icon("dashboard", 32)                 # Black gothic bunny mascot!
    import_achievement_icon("start", 1)                      # Clinking crimson shot glasses!
    import_achievement_icon("chip_ramdrive", 7)              # Arcane cyan soul flame!
    import_achievement_icon("directory_control_panel", 30)   # Ornate gold key!
    import_achievement_icon("key_win", 29)                   # Ornate silver key!

    # 2. Custom-crafted 32x32 gothic pixel art matching exact same outline & palette
    custom = {
        "projects": draw_projects(),
        "network_three_pcs": draw_infra_servers(),
        "catalog": draw_grimoire(),
        "memory": draw_memory_phial(),
        "history": draw_hourglass(),
        "calendar": draw_calendar(),
        "outlook_express": draw_mail(),
        "computer_explorer": draw_computer(mini=False),
        "computer_2": draw_computer(mini=True),
        "network_normal_two_pcs": draw_two_pcs(),
        "sched_task": draw_todo_scroll(),
        "directory_open_cool": draw_office_folio(),
        "notepad": draw_notepad_quill(),
        "paint": draw_paint_palette(),
        "loudspeaker_rays": draw_gramophone_icon(muted=False),
        "loudspeaker_muted": draw_gramophone_icon(muted=True),
        "msg_information": draw_bell_alert(),
        "word": draw_doc_badge("c", "C", "W"),
        "excel": draw_doc_badge("g", "G", "X"),
        "ppt": draw_doc_badge("M", "R", "P"),
    }
    for name, im in custom.items():
        save_icon(name, im)
    print(f"[icons] Generated {5 + len(custom)} gothic pixel icons (32px + 16px) in {OUT_ICONS}")


def render_pdf_crop(pdf_path: Path, page_1based: int, crop_box: tuple[float, float, float, float], dst: Path) -> None:
    doc = pymupdf.open(pdf_path)
    page = doc[page_1based - 1]
    pix = page.get_pixmap(matrix=pymupdf.Matrix(2.4, 2.4), alpha=False)
    im = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
    w, h = im.size
    x0, y0, x1, y1 = crop_box
    cropped = im.crop((int(w * x0), int(h * y0), int(w * x1), int(h * y1)))
    cropped.thumbnail((1920, 1080), Image.Resampling.LANCZOS)
    cropped.save(dst, "WEBP", quality=86, method=5)
    print(f"[wall] {dst.name}: {cropped.size} ({dst.stat().st_size / 1024:.0f} KB)")


def auto_trim_black_letterbox(im: Image.Image, thresh: int = 8) -> Image.Image:
    """Trim pure-black letterbox margins from artbook cutscene stills."""
    import numpy as np
    arr = np.asarray(im)
    # A row/col is non-black if enough pixels exceed thresh (avoids stray 1px drip lines like Still_Soul bottom)
    row_mean = arr.max(axis=2).mean(axis=1)
    col_mean = arr.max(axis=2).mean(axis=0)
    ys = np.where(row_mean > thresh)[0]
    xs = np.where(col_mean > thresh)[0]
    if len(ys) < 64 or len(xs) < 64:
        return im
    # Trim 2px inward to remove anti-aliased black edge seam
    y0, y1 = min(int(ys[0]) + 2, im.height - 1), max(int(ys[-1]) - 2, 1)
    x0, x1 = min(int(xs[0]) + 2, im.width - 1), max(int(xs[-1]) - 2, 1)
    return im.crop((x0, y0, x1, y1))


def export_still_wall(src_name: str, dst: Path) -> None:
    src = ARTBOOK_DIR / "Illust" / "Other" / src_name
    im = Image.open(src).convert("RGB")
    im = auto_trim_black_letterbox(im)
    im.thumbnail((1920, 1080), Image.Resampling.LANCZOS)
    im.save(dst, "WEBP", quality=86, method=5)
    print(f"[wall] {dst.name}: {im.size} ({dst.stat().st_size / 1024:.0f} KB)")


def build_wallpapers() -> None:
    OUT_WALLS.mkdir(parents=True, exist_ok=True)
    pdf = ARTBOOK_DIR / "Drunken_Goddess_Reflux_DigitalArtbook.pdf"
    # P45: Full color gothic bar interior (cropped cleanly inside the book frame)
    render_pdf_crop(pdf, 45, (0.045, 0.065, 0.955, 0.925), OUT_WALLS / "gothic_bar.webp")
    # P44: Monochrome gothic cathedral bar architectural sketch
    render_pdf_crop(pdf, 44, (0.045, 0.065, 0.955, 0.925), OUT_WALLS / "gothic_sketch.webp")
    # High-res stills from Illust/Other (auto-cropped edge-to-edge, zero letterbox bars)
    export_still_wall("Still_CounterFam.png", OUT_WALLS / "gothic_glass.webp")
    export_still_wall("Still_Soul.png", OUT_WALLS / "gothic_soul.webp")
    export_still_wall("Still_FamProfile.png", OUT_WALLS / "gothic_profile.webp")


def write_contact_sheet() -> None:
    files = sorted(p for p in OUT_ICONS.glob("*.png") if not p.stem.endswith("-16"))
    cols = 5
    rows = (len(files) + cols - 1) // cols
    cw, ch = 120, 112
    sheet = Image.new("RGBA", (cols * cw, rows * ch), (20, 18, 21, 255))
    draw = ImageDraw.Draw(sheet)
    for i, p in enumerate(files):
        r, c = divmod(i, cols)
        im = Image.open(p).convert("RGBA").resize((64, 64), Image.Resampling.NEAREST)
        x0, y0 = c * cw + 28, r * ch + 12
        sheet.alpha_composite(im, (x0, y0))
        draw.rectangle([x0 - 2, y0 - 2, x0 + 65, y0 + 65], outline=(90, 72, 82, 255))
        draw.text((c * cw + 8, y0 + 72), p.stem[:18], fill=(230, 223, 213, 255))
    out = Path(r"C:\Users\TOP\.gemini\antigravity-cli\brain\54a21f61-86c3-476b-b52c-4e70751055cc\scratch\gothic_icons_sheet.png")
    sheet.save(out)
    print(f"[sheet] Saved contact sheet ({len(files)} icons) -> {out}")


if __name__ == "__main__":
    build_all_icons()
    build_wallpapers()
    write_contact_sheet()
