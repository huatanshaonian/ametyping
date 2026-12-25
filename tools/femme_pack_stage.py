"""Stage asset extraction for the Femme Soule pet pack (imported by build-femme-pack.py).

Reads the bar scene artwork read-only from the local DigitalArtbook PDF and the game's
IoStore container, and writes everything under <out>/stage/ (outside Git):
  bar_bg.png            liquor cabinet behind the bar (artbook P45, central arches)
  props/<name>.png      gramophone, cut out of the same painting (needs OpenCV)
  mat.png               original gothic table mat texture
  wood.png              original bar table wood texture
  glass/<seq>_<n>.png   original 2D shot-glass sprite frames (START / LOOP / SELECT / TYPEB)
  coin/<name>.png       original coin-flip sprite frames and its two faces
"""

from __future__ import annotations

import json
import re
import struct
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

ART_ROOT = "PUKEY_GODDESS_SHOT_TRICK/Content/Bacchus/Art/"

# pixel format -> (PIL bcn index or None for raw BGRA, bytes per pixel)
PIXEL_FORMATS = {
    b"PF_DXT1": (1, 0.5),
    b"PF_DXT5": (3, 1.0),
    b"PF_BC7": (7, 1.0),
    b"PF_BC5": (5, 1.0),
    b"PF_B8G8R8A8": (None, 4.0),
}

GLASS_SEQS = {
    "start": "T_GLASS_A_TYPEA_START",
    "loop": "T_GLASS_A_TYPEA_LOOP",
    "select": "T_GLASS_A_TYPEA_SELECT",
    "shuffle": "T_GLASS_A_TYPEB",
}

# Props in artbook P45: rectangle around the object, as fractions of the page (x0, y0, x1, y1).
P45_PROPS = {
    "gramophone": (0.024, 0.305, 0.172, 0.722),
}
PROP_MARGIN = 0.012


def _decode_from_buffers(ua: bytes, ub: bytes) -> Image.Image | None:
    pf = next((p for p in PIXEL_FORMATS if p in ua), None)
    if not pf:
        return None
    bcn, bpp = PIXEL_FORMATS[pf]
    # Mip0 size triplet (w, h, depth=1). Bulk textures keep it in the small header;
    # inline textures keep it right after the pixel data, near the end of the package.
    offsets = range(0, len(ua) - 12) if ub else range(len(ua) - 12, max(0, len(ua) - 4096), -1)
    cands = []
    for off in offsets:
        w, h, d = struct.unpack_from("<iii", ua, off)
        if 16 <= w <= 4096 and 16 <= h <= 4096 and d == 1 and w % 4 == 0 and h % 4 == 0:
            cands.append((off, w, h))
    for off, w, h in sorted(cands, key=lambda c: -(c[1] * c[2])):
        size = int(w * h * bpp)
        if ub and len(ub) >= size:
            raw = ub[:size]
        elif not ub and off - size >= 0:
            raw = ua[off - size:off]
        else:
            continue
        try:
            if bcn is None:
                return Image.frombytes("RGBA", (w, h), raw, "raw", "BGRA")
            return Image.frombytes("RGBA", (w, h), raw, "bcn", bcn)
        except Exception:
            continue
    return None


def decode_texture(reader: Any, rel: str) -> Image.Image | None:
    key = ART_ROOT + rel
    if key not in reader.files:
        return None
    ua = reader.read_chunk(reader.files[key])
    bulk_key = key[:-7] + ".ubulk"
    ub = reader.read_chunk(reader.files[bulk_key]) if bulk_key in reader.files else b""
    return _decode_from_buffers(ua, ub)


def _render_p45(artbook_dir: Path) -> Image.Image | None:
    pdf_path = artbook_dir / "Drunken_Goddess_Reflux_DigitalArtbook.pdf"
    if not pdf_path.exists():
        return None
    try:
        import pymupdf
    except Exception:
        return None
    doc = pymupdf.open(str(pdf_path))
    if len(doc) < 45:
        return None
    pix = doc[44].get_pixmap(matrix=pymupdf.Matrix(1.0, 1.0))
    return Image.frombytes("RGB", [pix.width, pix.height], pix.samples)


def _cut_props(page: Image.Image, out_dir: Path) -> dict[str, Any]:
    """GrabCut each prop out of the painting; keep its largest connected piece."""
    try:
        import cv2
    except Exception:
        print("[stage] OpenCV not found; bar props skipped (pip install opencv-python-headless)")
        return {}
    out_dir.mkdir(parents=True, exist_ok=True)
    W, H = page.size
    src = cv2.cvtColor(np.array(page), cv2.COLOR_RGB2BGR)
    props: dict[str, Any] = {}
    m = PROP_MARGIN
    for name, (x0, y0, x1, y1) in P45_PROPS.items():
        X0, Y0 = round(max(0, x0 - m) * W), round(max(0, y0 - m) * H)
        X1, Y1 = round(min(1, x1 + m) * W), round(min(1, y1 + m) * H)
        crop = src[Y0:Y1, X0:X1].copy()
        rect = (round(x0 * W) - X0, round(y0 * H) - Y0, round((x1 - x0) * W), round((y1 - y0) * H))
        mask = np.zeros(crop.shape[:2], np.uint8)
        cv2.grabCut(crop, mask, rect, np.zeros((1, 65)), np.zeros((1, 65)), 6, cv2.GC_INIT_WITH_RECT)
        alpha = np.where((mask == 1) | (mask == 3), 255, 0).astype(np.uint8)
        alpha = cv2.morphologyEx(alpha, cv2.MORPH_OPEN, np.ones((5, 5), np.uint8))
        n, labels, stats, _ = cv2.connectedComponentsWithStats(alpha)
        if n > 1:
            biggest = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
            alpha = np.where(labels == biggest, 255, 0).astype(np.uint8)
        alpha = cv2.GaussianBlur(alpha, (5, 5), 0)
        # Tone down bright magenta/pink reflection on the right edge of P45 gramophone without punching holes.
        if name == "gramophone":
            rgb = cv2.cvtColor(crop, cv2.COLOR_BGR2RGB).astype(np.float32)
            r_c, g_c, b_c = rgb[:, :, 0], rgb[:, :, 1], rgb[:, :, 2]
            h_c, w_c = alpha.shape
            xs = np.linspace(0.0, 1.0, w_c)[None, :]
            # Softly tame hot magenta glare into dark antique plum-bronze matching the horn
            magenta_amt = np.clip(((r_c - g_c) - 22.0) / 80.0, 0.0, 1.0) * np.clip((xs - 0.55) / 0.25, 0.0, 1.0)
            lum = 0.30 * r_c + 0.50 * g_c + 0.20 * b_c
            # Target dark warm bronze-plum tone
            tr = lum * 0.52 + 12.0
            tg = lum * 0.38 + 8.0
            tb = lum * 0.44 + 10.0
            blend = magenta_amt * 0.85
            rgb[:, :, 0] = r_c * (1.0 - blend) + tr * blend
            rgb[:, :, 1] = g_c * (1.0 - blend) + tg * blend
            rgb[:, :, 2] = b_c * (1.0 - blend) + tb * blend
            im = Image.fromarray(np.dstack([np.clip(rgb, 0, 255).astype(np.uint8), alpha]), "RGBA")
        else:
            im = Image.fromarray(np.dstack([cv2.cvtColor(crop, cv2.COLOR_BGR2RGB), alpha]), "RGBA")
        box = im.getbbox()
        if not box:
            continue
        im = im.crop(box)
        if im.height > 420:
            im = im.resize((round(im.width * 420 / im.height), 420), Image.Resampling.LANCZOS)
        im.save(out_dir / f"{name}.png")
        props[name] = {"file": f"stage/props/{name}.png", "width": im.width, "height": im.height}

    # Clean geometric bell-jar extraction for the gothic rose dome (P45 bottom-right)
    from PIL import ImageDraw, ImageFilter
    rx0, ry0, rx1, ry1 = round(W * 0.798), round(H * 0.542), round(W * 0.948), round(H * 0.935)
    rcrop = page.crop((rx0, ry0, rx1, ry1)).convert("RGBA")
    rw, rh = rcrop.size
    rmask = Image.new("L", (rw, rh), 0)
    rd = ImageDraw.Draw(rmask)
    rcx, rrad, rtop, rbase = rw * 0.49, rw * 0.415, rh * 0.03, rh * 0.87
    rd.ellipse([rcx - rrad, rtop, rcx + rrad, rtop + rrad * 2], fill=255)
    rd.rectangle([rcx - rrad, rtop + rrad, rcx + rrad, rbase], fill=255)
    rd.ellipse([rcx - rrad * 1.12, rbase - rh * 0.09, rcx + rrad * 1.12, rh * 0.98], fill=255)
    rmask = rmask.filter(ImageFilter.GaussianBlur(4))
    rcrop.putalpha(rmask)
    rose_im = rcrop.resize((round(rw * 320 / rh), 320), Image.Resampling.LANCZOS)
    rose_im.save(out_dir / "rose_dome.png")
    props["rose_dome"] = {"file": "stage/props/rose_dome.png", "width": rose_im.width, "height": rose_im.height}

    # Clean wax-pillar candle extraction (flame animated live on canvas)
    cx0, cy0, cx1, cy1 = round(W * 0.195), round(H * 0.840), round(W * 0.229), round(H * 0.922)
    ccrop = page.crop((cx0, cy0, cx1, cy1)).convert("RGBA")
    cw, ch = ccrop.size
    cmask = Image.new("L", (cw, ch), 0)
    cd = ImageDraw.Draw(cmask)
    cd.ellipse([cw * 0.08, ch * 0.03, cw * 0.92, ch * 0.34], fill=255)
    cd.rectangle([cw * 0.08, ch * 0.18, cw * 0.92, ch * 0.86], fill=255)
    cd.ellipse([cw * 0.08, ch * 0.72, cw * 0.92, ch * 0.98], fill=255)
    cmask = cmask.filter(ImageFilter.GaussianBlur(2))
    ccrop.putalpha(cmask)
    candle_im = ccrop.resize((round(cw * 110 / ch), 110), Image.Resampling.LANCZOS)
    candle_im.save(out_dir / "candle.png")
    props["candle"] = {"file": "stage/props/candle.png", "width": candle_im.width, "height": candle_im.height}

    return props


def _extract_bg(page: Image.Image, out_stage: Path) -> str:
    # Balanced seated bar framing: keeps the gothic carved arch top, warm sconces and a hint of roof trim
    # while preserving tall, spacious depth behind Femme.
    W, H = page.size
    im = page.crop((round(W * 0.205), round(H * 0.075), round(W * 0.795), round(H * 0.725)))
    im.resize((1200, round(1200 * im.height / im.width)), Image.Resampling.LANCZOS).save(out_stage / "bar_bg.png")
    return "stage/bar_bg.png"


def _frames(reader: Any, folder: str) -> list[tuple[str, Image.Image]]:
    paths = sorted(p for p in reader.files if f"/{folder}/" in p and p.endswith(".uasset") and not p.endswith("_Sprite.uasset"))
    out = []
    for p in paths:
        im = decode_texture(reader, p[len(ART_ROOT):])
        m = re.search(r"_(\d{4})\.uasset$", p)
        if im is not None and m:
            out.append((m.group(1), im))
    return out


def _union_box(images: list[Image.Image], pad: int) -> tuple[int, int, int, int]:
    boxes = [im.getbbox() for im in images if im.getbbox()]
    return (min(b[0] for b in boxes) - pad, min(b[1] for b in boxes) - pad,
            max(b[2] for b in boxes) + pad, max(b[3] for b in boxes) + pad)


def _extract_glass(reader: Any, out_stage: Path) -> dict[str, Any] | None:
    seq_frames = {k: f for k, seq in GLASS_SEQS.items() if (f := _frames(reader, seq))}
    if "loop" not in seq_frames:
        return None
    # One shared crop box for every frame keeps the glass anchored while it animates.
    x0, y0, x1, y1 = _union_box([im for f in seq_frames.values() for _, im in f], 4)
    scale = 0.30
    out_w, out_h = round((x1 - x0) * scale), round((y1 - y0) * scale)
    glass_dir = out_stage / "glass"
    glass_dir.mkdir(parents=True, exist_ok=True)
    loop_box = seq_frames["loop"][0][1].getbbox()
    manifest: dict[str, Any] = {
        "fps": 24,
        "width": out_w,
        "height": out_h,
        # where the glass base sits inside each frame (0..1 from the top), for placing it on the mat
        "baseY": round((loop_box[3] - y0) / (y1 - y0), 4),
        "bodyHeight": round((loop_box[3] - loop_box[1]) / (y1 - y0), 4),
    }
    for key, frames in seq_frames.items():
        rels = []
        for num, im in frames:
            name = f"{key}_{num}.png"
            im.crop((x0, y0, x1, y1)).resize((out_w, out_h), Image.Resampling.LANCZOS).save(glass_dir / name)
            rels.append(f"stage/glass/{name}")
        manifest[key] = rels
        manifest[f"{key}Frames"] = [int(num) for num, _ in frames]
    return manifest


def _extract_coin(reader: Any, out_stage: Path) -> dict[str, Any] | None:
    spin = _frames(reader, "T_COINFLIP_A_1212")
    face_a = decode_texture(reader, "Prop/CoinFlip/Texture/T_COINFLIP_I_1212/T_COINFLIP_I_TYPEA.uasset")
    face_b = decode_texture(reader, "Prop/CoinFlip/Texture/T_COINFLIP_I_1212/T_COINFLIP_I_TYPEB.uasset")
    if not spin or face_a is None or face_b is None:
        return None
    x0, y0, x1, y1 = _union_box([im for _, im in spin] + [face_a, face_b], 2)
    size = 160
    coin_dir = out_stage / "coin"
    coin_dir.mkdir(parents=True, exist_ok=True)

    def save(im: Image.Image, name: str) -> str:
        im.crop((x0, y0, x1, y1)).resize((size, round(size * (y1 - y0) / (x1 - x0))), Image.Resampling.LANCZOS).save(coin_dir / name)
        return f"stage/coin/{name}"

    return {
        "fps": 24,
        "spin": [save(im, f"spin_{num}.png") for num, im in spin],
        "spinFrames": [int(num) for num, _ in spin],
        "faceYes": save(face_a, "face_yes.png"),
        "faceNo": save(face_b, "face_no.png"),
    }


def _build_seamless_wood(table_im: Image.Image, wall_im: Image.Image | None) -> Image.Image:
    """Extract clean wood grain from the UV atlas (removing UV padding), orient horizontally,
    blend into rich dark walnut/plum bar wood, and mirror-tile seamlessly."""
    tw, th = table_im.size
    # Clean central wood plank region inside T_Table01_C UV island (excludes all UV edge stretch)
    plank = table_im.crop((round(tw * 0.23), round(th * 0.12), round(tw * 0.47), round(th * 0.88))).convert("RGB")
    # Rotate 90 degrees so wood grain flows horizontally along the bar counter
    plank = plank.transpose(Image.Transpose.ROTATE_90)
    if wall_im is not None:
        ww, wh = wall_im.size
        dark_plank = wall_im.crop((round(ww * 0.59), round(wh * 0.08), round(ww * 0.87), round(wh * 0.92))).convert("RGB")
        dark_plank = dark_plank.transpose(Image.Transpose.ROTATE_90).resize(plank.size, Image.Resampling.LANCZOS)
        plank = Image.blend(plank, dark_plank, 0.55)

    # Mirror horizontally and vertically into a seamless 2x2 tile, then resize to 512x256
    pw, ph = plank.size
    tile = Image.new("RGB", (pw * 2, ph * 2))
    fh = plank.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
    fv = plank.transpose(Image.Transpose.FLIP_TOP_BOTTOM)
    fhv = fh.transpose(Image.Transpose.FLIP_TOP_BOTTOM)
    tile.paste(plank, (0, 0))
    tile.paste(fh, (pw, 0))
    tile.paste(fv, (0, ph))
    tile.paste(fhv, (pw, ph))
    tile = tile.resize((512, 256), Image.Resampling.LANCZOS)

    # Tint toward Pandemonium dark plum-mahogany so it matches artbook P45 bar top
    arr = np.array(tile, dtype=np.float32) / 255.0
    arr[:, :, 0] *= 0.86
    arr[:, :, 1] *= 0.52
    arr[:, :, 2] *= 0.64
    arr = np.power(np.clip(arr, 0.0, 1.0), 1.08) * 255.0
    return Image.fromarray(arr.astype(np.uint8), "RGB")


def _extract_bell(out_anims: Path, out_props: Path) -> dict[str, Any] | None:
    """Extract an upright gothic silver handbell from player_bell.webm (fingers cleanly removed)."""
    bell_webm = out_anims / "player_bell.webm"
    if not bell_webm.exists():
        return None
    import shutil
    import subprocess
    import tempfile
    from PIL import ImageDraw

    ffmpeg = shutil.which("ffmpeg") or r"C:\Users\TOP\AppData\Local\Microsoft\WinGet\Links\ffmpeg.exe"
    if not Path(ffmpeg).exists():
        return None
    with tempfile.TemporaryDirectory(prefix="femme_bell_") as td:
        f15 = Path(td) / "f15.png"
        r = subprocess.run([ffmpeg, "-y", "-v", "error", "-c:v", "libvpx-vp9", "-i", str(bell_webm), "-vf", "select=eq(n\\,15)", "-vframes", "1", str(f15)], capture_output=True)
        if r.returncode != 0 or not f15.exists():
            return None
        im = Image.open(f15).convert("RGBA")
        w, h = im.size
        crop = im.crop((round(w * 0.25), round(h * 0.08), round(w * 0.72), h))
        rot = crop.rotate(33, resample=Image.Resampling.BICUBIC, expand=True)
        arr = np.array(rot)
        rh, rw = arr.shape[:2]
        r_c = arr[:, :, 0].astype(np.int16)
        g_c = arr[:, :, 1].astype(np.int16)
        a_c = arr[:, :, 3]
        ys, _ = np.where((a_c > 80) & ((r_c - g_c) < 10))
        if not len(ys):
            return None
        y_bot = int(ys.max())
        y_neck = max(10, y_bot - 108)
        neck_band = arr[max(0, y_neck - 10) : min(rh, y_neck + 4), :, :]
        metal = (neck_band[:, :, 3] > 80) & ((neck_band[:, :, 0].astype(np.int16) - neck_band[:, :, 1].astype(np.int16)) < 10)
        _, mxs = np.where(metal)
        hcx = int(np.median(mxs)) if len(mxs) else rw // 2

        y_top = max(8, y_neck - 74)
        yy, xx = np.ogrid[:rh, :rw]
        # Strictly isolate the vertical silver shaft above the bell shoulder, removing all finger lines
        wipe = ((yy < y_neck) & ((xx < hcx - 12) | (xx > hcx + 11))) | (yy < y_top)
        arr[wipe, 3] = 0
        try:
            import cv2
            mask = (arr[:, :, 3] > 30).astype(np.uint8)
            n, labels, stats, _ = cv2.connectedComponentsWithStats(mask)
            if n > 1:
                biggest = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
                arr[labels != biggest, 3] = 0
        except Exception:
            pass
        out_im = Image.fromarray(arr, "RGBA")

        dr = ImageDraw.Draw(out_im)
        rad = 13
        dr.ellipse([hcx - rad, y_top - rad + 4, hcx + rad, y_top + rad + 4], fill=(154, 160, 174, 255), outline=(14, 12, 18, 255), width=3)
        dr.ellipse([hcx - rad + 4, y_top - rad + 7, hcx, y_top - 1], fill=(224, 228, 238, 255))

        box = out_im.getbbox()
        if not box:
            return None
        out_im = out_im.crop(box)
        th = 180
        tw = max(16, round(out_im.width * th / out_im.height))
        out_im = out_im.resize((tw, th), Image.Resampling.LANCZOS)
        out_props.mkdir(parents=True, exist_ok=True)
        out_im.save(out_props / "bell.png")
        return {"file": "stage/props/bell.png", "width": tw, "height": th}


def _parse_ue5_static_mesh(buf: bytes) -> tuple[np.ndarray | None, np.ndarray | None]:
    """Minimal UE5 StaticMesh LOD0 parser (FPositionVertexBuffer + FRawStaticIndexBuffer)."""
    pts = None
    pos_end = 0
    for off in range(0, len(buf) - 32):
        a, b, c = struct.unpack_from("<III", buf, off)
        if a == 12 and 100 <= b <= 40000 and c == 12:
            d = struct.unpack_from("<I", buf, off + 12)[0]
            if d == b and off + 16 + b * 12 <= len(buf):
                pts = np.frombuffer(buf[off + 16 : off + 16 + b * 12], dtype=np.float32).reshape(b, 3).copy()
                pos_end = off + 16 + b * 12
                break
    if pts is None:
        return None, None
    nv = len(pts)
    for off in range(pos_end, len(buf) - 20):
        es, cnt = struct.unpack_from("<II", buf, off)
        if es == 1 and cnt >= nv * 2 and cnt % 6 == 0 and off + 8 + cnt <= len(buf):
            arr = np.frombuffer(buf[off + 8 : off + 8 + cnt], dtype=np.uint16)
            if arr.max() < nv and arr.min() == 0:
                return pts, arr.reshape(-1, 3)
        if es == 1 and cnt >= nv * 4 and cnt % 12 == 0 and off + 8 + cnt <= len(buf):
            arr = np.frombuffer(buf[off + 8 : off + 8 + cnt], dtype=np.uint32)
            if arr.max() < nv and arr.min() == 0:
                return pts, arr.reshape(-1, 3)
    return pts, None


def _extract_game_candle(reader: Any, out_props: Path) -> dict[str, Any] | None:
    """Cel-render the original game BP_LPCandle mesh (SM_Candle01) with hand-drawn ink outline."""
    from PIL import ImageDraw, ImageFilter
    key = ART_ROOT + "Enviroment/Prop/Mesh/SM_Candle01.uasset"
    if key not in reader.files:
        return None
    pts, tris = _parse_ue5_static_mesh(reader.read_chunk(reader.files[key]))
    if pts is None or tris is None:
        return None

    # 2x supersampled downward bar-perspective pitch (-15 deg) showing top wax crater & flared base
    ang = np.radians(-15.0)
    ca, sa = np.cos(ang), np.sin(ang)
    p = pts.copy()
    p[:, 0] -= (p[:, 0].min() + p[:, 0].max()) / 2
    p[:, 1] -= (p[:, 1].min() + p[:, 1].max()) / 2
    p[:, 2] -= p[:, 2].min()
    y2 = p[:, 1] * ca - p[:, 2] * sa
    z2 = p[:, 1] * sa + p[:, 2] * ca
    p2 = np.stack([p[:, 0], y2, z2], axis=1)

    W, H = 260, 380
    sc = min((W - 44) / max(p2[:, 0].max() - p2[:, 0].min(), 1e-3), (H - 52) / max(p2[:, 2].max() - p2[:, 2].min(), 1e-3))
    proj_x = W / 2 + p2[:, 0] * sc
    proj_y = (H - 22) - (p2[:, 2] - p2[:, 2].min()) * sc
    depth = p2[:, 1]

    zbuf = np.full((H, W), -1e9, dtype=np.float32)
    nbuf = np.zeros((H, W, 3), dtype=np.float32)
    hbuf = np.zeros((H, W), dtype=np.float32)
    z_min, z_max = pts[:, 2].min(), pts[:, 2].max()
    Ldir = np.array([-0.40, 0.72, 0.56], dtype=np.float32)
    Ldir /= np.linalg.norm(Ldir)

    for tri in tris:
        v0, v1, v2 = p2[tri[0]], p2[tri[1]], p2[tri[2]]
        n = np.cross(v1 - v0, v2 - v0)
        nl = np.linalg.norm(n)
        if nl < 1e-8:
            continue
        n /= nl
        if n[1] < 0:
            n = -n
        x0, y0, z0 = proj_x[tri[0]], proj_y[tri[0]], depth[tri[0]]
        x1, y1, z1 = proj_x[tri[1]], proj_y[tri[1]], depth[tri[1]]
        x2, y2_, z2_ = proj_x[tri[2]], proj_y[tri[2]], depth[tri[2]]
        minx, maxx = max(0, int(np.floor(min(x0, x1, x2)))), min(W - 1, int(np.ceil(max(x0, x1, x2))))
        miny, maxy = max(0, int(np.floor(min(y0, y1, y2_)))), min(H - 1, int(np.ceil(max(y0, y1, y2_))))
        if minx > maxx or miny > maxy:
            continue
        denom = (y1 - y2_) * (x0 - x2) + (x2 - x1) * (y0 - y2_)
        if abs(denom) < 1e-6:
            continue
        xs = np.arange(minx, maxx + 1, dtype=np.float32)[None, :] + 0.5
        ys = np.arange(miny, maxy + 1, dtype=np.float32)[:, None] + 0.5
        w0 = ((y1 - y2_) * (xs - x2) + (x2 - x1) * (ys - y2_)) / denom
        w1 = ((y2_ - y0) * (xs - x2) + (x0 - x2) * (ys - y2_)) / denom
        w2 = 1.0 - w0 - w1
        inside = (w0 >= -1e-4) & (w1 >= -1e-4) & (w2 >= -1e-4)
        if not np.any(inside):
            continue
        zz = w0 * z0 + w1 * z1 + w2 * z2_
        sub_z = zbuf[miny : maxy + 1, minx : maxx + 1]
        upd = inside & (zz > sub_z)
        if not np.any(upd):
            continue
        sub_z[upd] = zz[upd]
        nbuf[miny : maxy + 1, minx : maxx + 1][upd] = n
        hh = (w0 * pts[tri[0], 2] + w1 * pts[tri[1], 2] + w2 * pts[tri[2], 2] - z_min) / max(z_max - z_min, 1e-3)
        hbuf[miny : maxy + 1, minx : maxx + 1][upd] = hh[upd]

    fg = zbuf > -1e8
    rgba = np.zeros((H, W, 4), dtype=np.uint8)
    ndotl = np.clip(np.sum(nbuf * Ldir[None, None, :], axis=2), 0.0, 1.0)
    lit_col = np.array([234, 226, 224], dtype=np.float32)
    mid_col = np.array([178, 162, 174], dtype=np.float32)
    shd_col = np.array([104, 88, 108], dtype=np.float32)
    col = np.where(ndotl[:, :, None] > 0.62, lit_col, np.where(ndotl[:, :, None] > 0.28, mid_col, shd_col))
    # Subtle warm-rose tint inside upper crater rim + darken slightly near melted base
    col = col * (0.85 + 0.15 * hbuf[:, :, None])
    rgba[fg, :3] = np.clip(col[fg], 0, 255).astype(np.uint8)
    rgba[fg, 3] = 255

    # Internal hand-drawn ink creases for melted wax drips
    dz_x = np.abs(np.diff(zbuf, axis=1, prepend=zbuf[:, :1]))
    dz_y = np.abs(np.diff(zbuf, axis=0, prepend=zbuf[:1, :]))
    z_step = (p2[:, 1].max() - p2[:, 1].min()) * 0.075
    crease = fg & ((dz_x > z_step) | (dz_y > z_step))
    rgba[crease, :3] = [36, 24, 40]

    # Crisp 2x supersampled black ink contour
    fg_img = Image.fromarray((fg.astype(np.uint8) * 255), "L")
    dil = np.array(fg_img.filter(ImageFilter.MaxFilter(9))) > 128
    rgba[dil & (~fg)] = [18, 12, 20, 255]

    im = Image.fromarray(rgba, "RGBA")
    # Small black wick rising cleanly out of the top crater center
    ys_fg, _ = np.where(fg)
    if len(ys_fg):
        top_y = int(ys_fg.min()) + 14
        dr = ImageDraw.Draw(im)
        dr.line([(W // 2, top_y + 10), (W // 2 + 2, top_y - 12)], fill=(22, 16, 24, 255), width=6)

    box = im.getbbox()
    if box:
        im = im.crop(box)
    th = 160
    tw = max(16, round(im.width * th / im.height))
    im = im.resize((tw, th), Image.Resampling.LANCZOS)
    out_props.mkdir(parents=True, exist_ok=True)
    im.save(out_props / "candle.png")
    return {"file": "stage/props/candle.png", "width": tw, "height": th}


def _extract_plan_book(reader: Any, out_props: Path) -> dict[str, Any] | None:
    """Render the original dark embossed gothic ledger book (Book_wldobay mesh + Book_wldodgk 2K cover)
    angled inward for the left-front bar counter, light-matched to Pandemonium ambient darkness."""
    from PIL import ImageDraw, ImageFilter

    mesh_key = ART_ROOT + "Enviroment/Fab_Asset/Mesh/Book_wldobay_Mid.uasset"
    tex_rel = "Enviroment/Fab_Asset/Texture/Book_wldodgk_Mid_2K_BaseColor.uasset"
    if mesh_key not in reader.files:
        return None
    pts, tris = _parse_ue5_static_mesh(reader.read_chunk(reader.files[mesh_key]))
    tex_im = decode_texture(reader, tex_rel)
    if pts is None or tris is None or tex_im is None:
        return None

    tex_rgb = tex_im.convert("RGB")
    tw0, th0 = tex_rgb.size
    cover_tex = np.array(
        tex_rgb.crop((round(tw0 * 0.04), round(th0 * 0.04), round(tw0 * 0.42), round(th0 * 0.67)))
        .resize((256, 256), Image.Resampling.LANCZOS),
        dtype=np.float32,
    )

    ext = pts.max(axis=0) - pts.min(axis=0)
    order = np.argsort(ext)
    p = pts[:, [order[1], order[2], order[0]]].copy().astype(np.float32)
    p -= (p.min(axis=0) + p.max(axis=0)) / 2.0

    # Angled inward toward center mat for left-front counter placement (yaw +50 deg, pitch -32 deg)
    cy, sy = np.cos(np.radians(50.0)), np.sin(np.radians(50.0))
    cp, sp = np.cos(np.radians(-32.0)), np.sin(np.radians(-32.0))
    Rz = np.array([[cy, -sy, 0], [sy, cy, 0], [0, 0, 1]], dtype=np.float32)
    Rx = np.array([[1, 0, 0], [0, cp, -sp], [0, sp, cp]], dtype=np.float32)
    p2 = p @ (Rx @ Rz).T

    W, H = 400, 310
    span_x = max(float(p2[:, 0].max() - p2[:, 0].min()), 1e-3)
    span_z = max(float(p2[:, 2].max() - p2[:, 2].min()), 1e-3)
    sc = min((W - 64) / span_x, (H - 64) / span_z)
    proj_x = W / 2.0 + (p2[:, 0] - (p2[:, 0].min() + p2[:, 0].max()) / 2.0) * sc
    proj_y = H / 2.0 - (p2[:, 2] - (p2[:, 2].min() + p2[:, 2].max()) / 2.0) * sc
    depth = p2[:, 1]

    zbuf = np.full((H, W), -1e9, dtype=np.float32)
    nbuf = np.zeros((H, W, 3), dtype=np.float32)
    loc_buf = np.zeros((H, W, 3), dtype=np.float32)
    pmin = p.min(axis=0)
    pnorm = (p - pmin) / np.maximum(p.max(axis=0) - pmin, 1e-3)

    for tri in tris:
        v0, v1, v2 = p2[tri[0]], p2[tri[1]], p2[tri[2]]
        n = np.cross(v1 - v0, v2 - v0)
        nl = np.linalg.norm(n)
        if nl < 1e-8:
            continue
        n /= nl
        if n[1] < 0:
            n = -n
        x0, y0, z0 = proj_x[tri[0]], proj_y[tri[0]], depth[tri[0]]
        x1, y1, z1 = proj_x[tri[1]], proj_y[tri[1]], depth[tri[1]]
        x2, y2_, z2_ = proj_x[tri[2]], proj_y[tri[2]], depth[tri[2]]
        minx, maxx = max(0, int(np.floor(min(x0, x1, x2)))), min(W - 1, int(np.ceil(max(x0, x1, x2))))
        miny, maxy = max(0, int(np.floor(min(y0, y1, y2_)))), min(H - 1, int(np.ceil(max(y0, y1, y2_))))
        if minx > maxx or miny > maxy:
            continue
        denom = (y1 - y2_) * (x0 - x2) + (x2 - x1) * (y0 - y2_)
        if abs(denom) < 1e-6:
            continue
        xs = np.arange(minx, maxx + 1, dtype=np.float32)[None, :] + 0.5
        ys = np.arange(miny, maxy + 1, dtype=np.float32)[:, None] + 0.5
        w0 = ((y1 - y2_) * (xs - x2) + (x2 - x1) * (ys - y2_)) / denom
        w1 = ((y2_ - y0) * (xs - x2) + (x0 - x2) * (ys - y2_)) / denom
        w2 = 1.0 - w0 - w1
        inside = (w0 >= -1e-4) & (w1 >= -1e-4) & (w2 >= -1e-4)
        if not np.any(inside):
            continue
        zz = w0 * z0 + w1 * z1 + w2 * z2_
        sub_z = zbuf[miny : maxy + 1, minx : maxx + 1]
        upd = inside & (zz > sub_z)
        if not np.any(upd):
            continue
        sub_z[upd] = zz[upd]
        nbuf[miny : maxy + 1, minx : maxx + 1][upd] = n
        loc = w0[:, :, None] * pnorm[tri[0]] + w1[:, :, None] * pnorm[tri[1]] + w2[:, :, None] * pnorm[tri[2]]
        loc_buf[miny : maxy + 1, minx : maxx + 1][upd] = loc[upd]

    fg = zbuf > -1e8
    rgba = np.zeros((H, W, 4), dtype=np.uint8)
    u = np.clip((loc_buf[:, :, 0] * 255).astype(np.int32), 0, 255)
    v = np.clip((loc_buf[:, :, 1] * 255).astype(np.int32), 0, 255)
    base = np.power(np.clip(cover_tex[v, u] / 255.0, 0.0, 1.0), 1.05) * 255.0
    base *= np.array([1.32, 1.16, 1.38], dtype=np.float32)[None, None, :]

    is_pages = fg & (np.abs(nbuf[:, :, 2]) < 0.42) & (loc_buf[:, :, 2] > 0.14) & (loc_buf[:, :, 2] < 0.86) & (loc_buf[:, :, 0] > 0.18)
    page_lines = 0.86 + 0.14 * np.sin(loc_buf[:, :, 2] * 78.0)
    pcol = np.array([124, 106, 92], dtype=np.float32)[None, None, :] * page_lines[:, :, None]
    albedo = np.where(is_pages[:, :, None], pcol, base)

    L_back = np.array([0.52, -0.58, 0.62], dtype=np.float32)
    L_back /= np.linalg.norm(L_back)
    ndotl_back = np.clip(np.sum(nbuf * L_back[None, None, :], axis=2), 0.0, 1.0)
    top_fac = np.clip(nbuf[:, :, 2] * 0.5 + 0.5, 0.0, 1.0)
    yy_norm = np.linspace(0.0, 1.0, H, dtype=np.float32)[:, None]
    xx_norm = np.linspace(0.0, 1.0, W, dtype=np.float32)[None, :]
    fg_shadow = 1.0 - 0.34 * np.clip((yy_norm - 0.32) / 0.68, 0.0, 1.0)

    ambient = np.array([0.44, 0.39, 0.50], dtype=np.float32)[None, None, :] * (0.48 + 0.52 * top_fac[:, :, None])
    key_light = np.array([0.46, 0.42, 0.60], dtype=np.float32)[None, None, :] * ndotl_back[:, :, None]
    lit = albedo * (ambient + key_light) * fg_shadow[:, :, None]

    candle_prox = np.clip(1.0 - np.hypot((xx_norm - 0.78) * 1.4, (yy_norm - 0.25) * 1.6), 0.0, 1.0) ** 2.0
    rim = np.clip(1.0 - np.abs(nbuf[:, :, 1]), 0.0, 1.0) * 0.45 + np.clip(nbuf[:, :, 2], 0.0, 1.0) * 0.35
    lit = lit + np.array([38.0, 74.0, 118.0], dtype=np.float32)[None, None, :] * (candle_prox * rim)[:, :, None] * 0.50
    lit *= (0.68 + 0.32 * np.clip(loc_buf[:, :, 2] / 0.45, 0.0, 1.0))[:, :, None]

    rgba[fg, :3] = np.clip(lit[fg], 0, 255).astype(np.uint8)
    rgba[fg, 3] = 255

    dz_x = np.abs(np.diff(zbuf, axis=1, prepend=zbuf[:, :1]))
    dz_y = np.abs(np.diff(zbuf, axis=0, prepend=zbuf[:1, :]))
    z_step = max(float(p2[:, 1].max() - p2[:, 1].min()), 1e-3) * 0.06
    dn_x = np.linalg.norm(np.diff(nbuf, axis=1, prepend=nbuf[:, :1, :]), axis=2)
    dn_y = np.linalg.norm(np.diff(nbuf, axis=0, prepend=nbuf[:1, :, :]), axis=2)
    crease = fg & ((dz_x > z_step) | (dz_y > z_step) | (dn_x > 0.72) | (dn_y > 0.72))
    rgba[crease, :3] = (rgba[crease, :3].astype(np.float32) * 0.42).astype(np.uint8)

    fg_img = Image.fromarray((fg.astype(np.uint8) * 255), "L")
    dil = np.array(fg_img.filter(ImageFilter.MaxFilter(5))) > 128
    rgba[dil & (~fg)] = [14, 8, 15, 235]

    im = Image.fromarray(rgba, "RGBA")
    box = im.getbbox()
    if box:
        im = im.crop(box)
    th_out = 156
    tw_out = max(16, round(im.width * th_out / im.height))
    im = im.resize((tw_out, th_out), Image.Resampling.LANCZOS)

    bw, bh = im.size
    canvas = Image.new("RGBA", (bw + 20, bh + 14), (0, 0, 0, 0))
    canvas.paste(im, (12, 0))
    od = ImageDraw.Draw(canvas)
    od.polygon(
        [
            (12 + int(bw * 0.24), int(bh * 0.68)),
            (12 + int(bw * 0.17), int(bh * 0.63)),
            (12 + int(bw * 0.05), int(bh * 0.87)),
            (12 + int(bw * 0.11), int(bh * 0.85)),
            (12 + int(bw * 0.14), int(bh * 0.94)),
        ],
        fill=(142, 108, 66, 240),
        outline=(16, 10, 16, 230),
    )
    out_im = canvas.crop(canvas.getbbox())
    out_props.mkdir(parents=True, exist_ok=True)
    out_im.save(out_props / "plan_book.png")
    return {"file": "stage/props/plan_book.png", "width": out_im.width, "height": out_im.height}


def _extract_fire(reader: Any, out_stage: Path) -> dict[str, Any] | None:
    """Extract the original game's 2D candle fire flipbooks (crimson loop, blue soul loop, extinguish smoke)."""
    seqs = {
        "red": "T_FIRE_A_TYPEA_LOOP",
        "blue": "T_FIRE_A_TYPEB_LOOP",
        "out": "T_FIRE_A_TYPEB_OUT",
    }
    raw_frames = {k: _frames(reader, folder) for k, folder in seqs.items()}
    if not raw_frames["blue"]:
        return None
    all_ims = [im for f in raw_frames.values() for _, im in f]
    x0, y0, x1, y1 = _union_box(all_ims, 6)
    # Use a shared crop box anchored to the flame base so loop -> extinguish smoke transitions seamlessly
    blue_box = raw_frames["blue"][0][1].getbbox() or (x0, y0, x1, y1)
    scale = 0.24
    out_w, out_h = max(16, round((x1 - x0) * scale)), max(16, round((y1 - y0) * scale))
    fdir = out_stage / "fire"
    fdir.mkdir(parents=True, exist_ok=True)
    manifest: dict[str, Any] = {
        "fps": 18,
        "width": out_w,
        "height": out_h,
        "baseY": round((blue_box[3] - y0) / (y1 - y0), 4),
        "flameHeight": round((blue_box[3] - blue_box[1]) / (y1 - y0), 4),
    }
    for k, frames in raw_frames.items():
        rels = []
        for num, im in frames:
            name = f"{k}_{num}.png"
            im.crop((x0, y0, x1, y1)).resize((out_w, out_h), Image.Resampling.LANCZOS).save(fdir / name)
            rels.append(f"stage/fire/{name}")
        manifest[k] = rels
    return manifest


def _extract_confuse(reader: Any, out_stage: Path) -> dict[str, Any] | None:
    """Extract the 35-frame T_TRICKEFFECT_CONFUSE spiral hypnosis sequence for the bell transition."""
    paths = sorted(
        p for p in reader.files
        if "/T_TRICKEFFECT_CONFUSE/" in p and p.endswith(".uasset") and not p.endswith("_Sprite.uasset")
    )
    if not paths:
        return None
    cdir = out_stage / "confuse"
    cdir.mkdir(parents=True, exist_ok=True)
    rels: list[str] = []
    size = 320
    for idx, p in enumerate(paths):
        im = decode_texture(reader, p[len(ART_ROOT):])
        if im is None:
            continue
        name = f"f_{idx:02d}.png"
        im.resize((size, size), Image.Resampling.LANCZOS).save(cdir / name)
        rels.append(f"stage/confuse/{name}")
    if not rels:
        return None
    return {"fps": 24, "size": size, "frames": rels}


def _extract_ui(reader: Any, out_stage: Path) -> dict[str, Any]:
    """Extract original 2D UI textures: mat circle, hand-drawn digits, wait icon, card back."""
    ui: dict[str, Any] = {}
    ui_dir = out_stage / "ui"
    ui_dir.mkdir(parents=True, exist_ok=True)

    mat_circle = decode_texture(reader, "Effect/Glass/T_MAT_CIRCLE.uasset")
    if mat_circle is not None:
        mat_circle.resize((256, 256), Image.Resampling.LANCZOS).save(out_stage / "mat_circle.png")
        ui["matCircle"] = "stage/mat_circle.png"

    digits: dict[str, str] = {}
    for d in range(10):
        im = decode_texture(reader, f"UI/Common/Number/N2_{d}_Number_blackborder.uasset")
        if im is not None:
            box = im.getbbox()
            if box:
                im = im.crop(box)
            th = 64
            tw = max(8, round(im.width * th / im.height))
            im.resize((tw, th), Image.Resampling.LANCZOS).save(ui_dir / f"num_{d}.png")
            digits[str(d)] = f"stage/ui/num_{d}.png"
    if len(digits) == 10:
        ui["digits"] = digits

    wait_im = decode_texture(reader, "UI/Common/Texture/fam_serif_Wait_icon.uasset")
    if wait_im is not None:
        box = wait_im.getbbox()
        if box:
            wait_im = wait_im.crop(box)
        wait_im.save(ui_dir / "serif_wait.png")
        ui["serifWait"] = "stage/ui/serif_wait.png"

    cb_im = decode_texture(reader, "Prop/Skill/Texture/Card/Skillcard_Cardback.uasset")
    if cb_im is not None:
        cb_im.resize((160, round(160 * cb_im.height / cb_im.width)), Image.Resampling.LANCZOS).save(ui_dir / "card_back.png")
        ui["cardBack"] = "stage/ui/card_back.png"

    return ui


def extract_stage(artbook_dir: Path, out_stage: Path, reader: Any | None, force: bool) -> dict[str, Any] | None:
    out_stage.mkdir(parents=True, exist_ok=True)
    stage_json = out_stage / "stage.json"
    if stage_json.exists() and not force:
        return json.loads(stage_json.read_text(encoding="utf-8"))

    stage: dict[str, Any] = {}
    page = _render_p45(artbook_dir)
    if page is not None:
        stage["bg"] = _extract_bg(page, out_stage)
        props = _cut_props(page, out_stage / "props")
        if props:
            stage["props"] = props

    bell_prop = _extract_bell(out_stage.parent / "anims", out_stage / "props")
    if bell_prop:
        stage.setdefault("props", {})["bell"] = bell_prop

    # Optional deep-sleep sofa still from artbook Illust/Other/Still_PropScene.png
    sofa_src = artbook_dir / "Illust" / "Other" / "Still_PropScene.png"
    if sofa_src.exists():
        with Image.open(sofa_src) as sim:
            sw, sh = sim.size
            crop = sim.crop((round(sw * 0.25), round(sh * 0.25), round(sw * 0.78), round(sh * 0.84))).convert("RGB")
            crop.resize((420, round(420 * crop.height / crop.width)), Image.Resampling.LANCZOS).save(out_stage / "sleep_sofa.png")
            stage["sleepSofa"] = "stage/sleep_sofa.png"

    if reader is not None:
        mat = decode_texture(reader, "Enviroment/Prop/Texture/T_MAT_BASE.uasset")
        if mat is not None:
            mat.convert("RGB").resize((1080, 396), Image.Resampling.LANCZOS).save(out_stage / "mat.png")
            stage["mat"] = "stage/mat.png"
        wood = decode_texture(reader, "Enviroment/Prop/Texture/T_Table01_C.uasset")
        wall = decode_texture(reader, "Enviroment/Prop/Texture/T_WoodWall01_C.uasset")
        if wood is not None:
            _build_seamless_wood(wood, wall).save(out_stage / "wood.png")
            stage["wood"] = "stage/wood.png"
        glass = _extract_glass(reader, out_stage)
        if glass:
            stage["glass"] = glass
        coin = _extract_coin(reader, out_stage)
        if coin:
            stage["coin"] = coin
        ui = _extract_ui(reader, out_stage)
        if ui:
            stage["ui"] = ui
        confuse = _extract_confuse(reader, out_stage)
        if confuse:
            stage["confuse"] = confuse
        fire = _extract_fire(reader, out_stage)
        if fire:
            stage["fire"] = fire
        game_candle = _extract_game_candle(reader, out_stage / "props")
        if game_candle:
            stage.setdefault("props", {})["candle"] = game_candle
        plan_book = _extract_plan_book(reader, out_stage / "props")
        if plan_book:
            stage.setdefault("props", {})["plan_book"] = plan_book

    if not stage:
        return None
    stage_json.write_text(json.dumps(stage, ensure_ascii=False, indent=2), encoding="utf-8")
    return stage
