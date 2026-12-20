#!/usr/bin/env python3
"""Draw the app's coins and write every icon the app uses.

The mark is three coins caught mid-fall, smallest and highest first: bronze,
then silver, then gold landing at the bottom, each stamped with a dollar sign.
Three coins cascading toward one landing point read as coins going INTO a
well, the gesture of tossing a coin into a wishing well.

The coins are not drawn with flat gradients, which read as clip art. Each is
modelled as a height map, the way a real die strikes one: a rounded rim with
a milled edge, a dished field, a ring of beads, a curved legend ("PERSONAL
FINANCE" over "TRACKER", between two stars), and a raised dollar sign set in
Georgia Bold. That surface is then lit like metal under a studio light, with
surface normals, a soft key light from the upper left, the room reflected in
the metal, ambient occlusion in the recesses, a polished mirror field and a
frosted finish on everything raised (the contrast real proof coins have),
plus a little patina on the bronze.

Written, all from this one drawing, so none can drift from the others:

    app/icons/brand-mark.png    the in-app mark, transparent, 4x the
                                sign-in size (75 x 44), downscaled by the
                                browser for the topbar's 41 x 24
    app/icons/favicon-32.png    the browser tab: a coin with the three coins
    app/icons/favicon-64.png    inside it, transparent around the circle
    app/icons/icon-512.png      the home-screen and install icons: the three
    app/icons/icon-192.png      coins on the app's dark ground, opaque,
    app/icons/icon-180.png      inside the maskable safe zone

Needs Pillow, numpy and scipy, and the macOS fonts named below (set
COIN_GLYPH_FONT / COIN_LEGEND_FONT to use others).

    python3 tools/make-icons.py
"""

import math
import os
from functools import lru_cache
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont
from scipy import ndimage

ROOT = Path(__file__).resolve().parent.parent
ICONS = ROOT / "app/icons"
GLYPH_FONT = os.environ.get("COIN_GLYPH_FONT", "/System/Library/Fonts/Supplemental/Georgia Bold.ttf")
LEGEND_FONT = os.environ.get("COIN_LEGEND_FONT", "/System/Library/Fonts/Supplemental/Copperplate.ttc")
LEGEND_FONT_INDEX = int(os.environ.get("COIN_LEGEND_FONT_INDEX", "2"))  # Copperplate Bold
GROUND = (15, 23, 42)  # --bg, dark theme: the launcher ground is always dark

N = 1024          # a coin is modelled on an N x N grid
RADIUS = 488      # its outer edge, in grid pixels, leaving room to antialias
DEPTH = 0.05      # relief height of a full unit, as a fraction of the radius

# Albedo, highlight tint, the colour the metal turns toward in shadow (gold
# goes orange-brown there, never olive), the patina that settles in the
# recesses, how uneven the surface colour is, and three finish controls:
# grime (how much patina and recess shadow it keeps), lift (extra light
# bounced off a bright metal), gloss (how strong its highlights are), mirror
# (how strongly it reflects the room) and band (how strong the light and
# dark bands a polished field throws are: an evenly bright face reads as
# pale paint, and bands across it are what read as shiny metal).
# Gold is kept bright and clean on purpose (2026-12-20, "too dark and
# dirty"): gold does not tarnish, so it carries almost no patina, and it is
# the polished, mirror-like one of the three.
METALS = {
    "gold":   dict(albedo=(1.00, 0.80, 0.30), tint=(1.00, 0.95, 0.75), shade=(1.00, 0.70, 0.34),
                   patina=(0.62, 0.40, 0.12), mottle=0.008, grime=0.25, lift=0.10, gloss=1.8,
                   mirror=1.12, band=0.24),
    "silver": dict(albedo=(0.90, 0.92, 0.95), tint=(1.00, 1.00, 1.00), shade=(0.90, 0.94, 1.00),
                   patina=(0.34, 0.36, 0.40), mottle=0.04, grime=1.0, lift=0.0, gloss=1.0,
                   mirror=1.0, band=0.09),
    "bronze": dict(albedo=(0.86, 0.50, 0.29), tint=(1.00, 0.80, 0.62), shade=(1.00, 0.72, 0.55),
                   patina=(0.30, 0.15, 0.07), mottle=0.09, grime=1.0, lift=0.0, gloss=1.0,
                   mirror=1.0, band=0.09),
}

# The mark: a 340 x 200 layout, the same wide, low cascade the topbar has
# always had. Centre x, centre y and diameter of each coin's outer edge.
MARK_W, MARK_H = 340, 200
CASCADE = [("bronze", 31, 52, 60), ("silver", 136, 106, 92), ("gold", 272, 132, 130)]

# The tab icon: a gold-rimmed coin with a dark enamel field, and the three
# coins inside it. Positions are fractions of the outer coin's radius.
MEDALLION_FIELD = 0.84
# They overlap a little, as a small pile does, which buys each one size: in a
# 32px tab every pixel of coin is what makes it read as a coin at all.
INNER = [("bronze", -0.45, -0.33, 0.22), ("silver", -0.05, -0.05, 0.29), ("gold", 0.36, 0.30, 0.34)]
ENAMEL = (0.075, 0.115, 0.215)


def smoothstep(a, b, x):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def bevel(mask, width):
    """Turn a flat shape into a raised one with a rounded shoulder."""
    d = ndimage.distance_transform_edt(mask > 127)
    p = np.clip(d / width, 0, 1)
    return 1 - (1 - p) ** 2


def glyph_mask(char, font_path, ink_height):
    """A character centred on the grid by its INK, not its advance box."""
    size = 400
    font = ImageFont.truetype(font_path, size)
    box = font.getbbox(char, anchor="mm")
    font = ImageFont.truetype(font_path, round(size * ink_height / (box[3] - box[1])))
    box = font.getbbox(char, anchor="mm")
    img = Image.new("L", (N, N), 0)
    ImageDraw.Draw(img).text(
        (N / 2 - (box[0] + box[2]) / 2, N / 2 - (box[1] + box[3]) / 2), char, font=font, fill=255, anchor="mm")
    return np.asarray(img, dtype=np.float32)


def star(cx, cy, r, rotation):
    pts = []
    for k in range(10):
        rad = r if k % 2 == 0 else r * 0.42
        a = rotation - math.pi / 2 + k * math.pi / 5
        pts.append((cx + rad * math.cos(a), cy + rad * math.sin(a)))
    return pts


def legend_mask():
    """'PERSONAL FINANCE' over the top, 'TRACKER' under the bottom, read as on
    a real coin: the top line's letters stand on the circle, the bottom
    line's hang from it, and both read left to right."""
    img = Image.new("L", (N, N), 0)
    draw = ImageDraw.Draw(img)
    font = ImageFont.truetype(LEGEND_FONT, 60, index=LEGEND_FONT_INDEX)
    radius = 0.70 * RADIUS
    c = N / 2

    def place(text, top, tracking):
        advances = [font.getlength(ch) for ch in text]
        total = sum(advances) + tracking * (len(text) - 1)
        span = total / radius
        run = 0.0
        for ch, adv in zip(text, advances):
            mid = (run + adv / 2) / radius
            run += adv + tracking
            if top:
                ang = -math.pi / 2 - span / 2 + mid
                turn = -math.degrees(ang + math.pi / 2)
            else:
                ang = math.pi / 2 + span / 2 - mid
                turn = math.degrees(math.pi / 2 - ang)
            if ch == " ":
                continue
            s = 140
            tile = Image.new("L", (s, s), 0)
            ImageDraw.Draw(tile).text((s / 2, s / 2), ch, font=font, fill=255, anchor="mm")
            tile = tile.rotate(turn, resample=Image.BICUBIC)
            x, y = c + radius * math.cos(ang), c + radius * math.sin(ang)
            img.paste(255, (round(x - s / 2), round(y - s / 2)), tile)
        return span

    place("PERSONAL FINANCE", True, 6)
    span = place("TRACKER", False, 10)
    for side in (-1, 1):
        ang = math.pi / 2 + side * (span / 2 + 0.17)
        draw.polygon(star(c + radius * math.cos(ang), c + radius * math.sin(ang), 26, ang - math.pi / 2), fill=255)
    return np.asarray(img, dtype=np.float32)


def noise(shape, sigma, seed):
    rng = np.random.default_rng(seed)
    n = ndimage.gaussian_filter(rng.standard_normal(shape).astype(np.float32), sigma)
    return n / (np.abs(n).max() + 1e-6)


@lru_cache(maxsize=None)
def coin(metal, face="metal"):
    """One coin as a premultiplied RGBA float array, N x N.

    face="metal" is a struck coin; face="enamel" is the tab icon's outer coin,
    a gold rim and bead ring around a smooth dark enamel field."""
    yy, xx = np.mgrid[0:N, 0:N].astype(np.float32)
    dx, dy = (xx - N / 2) / RADIUS, (yy - N / 2) / RADIUS
    r = np.hypot(dx, dy)
    th = np.arctan2(dy, dx)

    # The shape of the blank: a dished field rising through a rim wall to a
    # flat rim that rolls off at the edge, milled with fine ridges.
    field = 0.10 * (np.minimum(r, 0.84) / 0.84) ** 2
    roll = np.where(r > 0.95, np.sqrt(np.clip(1 - ((r - 0.95) / 0.05) ** 2, 0, 1)), 1.0)
    h = field + (roll - field) * smoothstep(0.835, 0.875, r)
    h += 0.07 * np.cos(th * 180) * np.clip((r - 0.955) / 0.02, 0, 1) * (r <= 1)

    # A ring of beads just inside the rim.
    step = 2 * math.pi / 64
    near = np.round(th / step) * step
    d = np.hypot(dx - 0.795 * np.cos(near), dy - 0.795 * np.sin(near))
    bead_r = 0.016
    beads = np.where(d < bead_r, 0.42 * np.sqrt(np.clip(1 - (d / bead_r) ** 2, 0, 1)), 0)
    h = np.maximum(h, field + beads)
    raised = beads > 0.02

    if face == "metal":
        legend = legend_mask()
        h = np.maximum(h, field + 0.26 * bevel(legend, 3.5))
        sign = glyph_mask("$", GLYPH_FONT, 1.02 * RADIUS)
        sign_h = bevel(sign, 16) * (0.55 + 0.10 * np.clip(ndimage.distance_transform_edt(sign > 127) / 40, 0, 1))
        h = np.maximum(h, field + sign_h)
        raised |= (legend > 127) | (sign > 127)
    enamel = (face == "enamel") & (r < 0.835) & ~raised

    # Surface normals from the height map; frosted relief gets fine grain.
    hp = ndimage.gaussian_filter(h, 0.8) * DEPTH * RADIUS
    gy, gx = np.gradient(hp)
    frost = raised.astype(np.float32)
    gx += 0.10 * frost * noise(h.shape, 0.9, 1)
    gy += 0.10 * frost * noise(h.shape, 0.9, 2)
    norm = np.sqrt(gx * gx + gy * gy + 1)
    nx, ny, nz = -gx / norm, -gy / norm, 1 / norm

    # A soft key light from the upper left; the viewer straight on.
    lx, ly, lz = (v / math.sqrt(0.45**2 + 0.6**2 + 0.66**2) for v in (-0.45, -0.6, 0.66))
    hx, hy, hz = lx, ly, lz + 1
    hn = math.sqrt(hx * hx + hy * hy + hz * hz)
    diffuse = np.clip(nx * lx + ny * ly + nz * lz, 0, 1)
    ndoth = np.clip((nx * hx + ny * hy + nz * hz) / hn, 0, 1)
    shine = np.where(raised, 16.0, 90.0)
    spec = ndoth ** shine * np.where(raised, 0.35, 0.9)

    # The room reflected in the metal: bright toward the light, dark away from
    # it, with the cross-shaped sheen a polished field throws.
    rx, ry = 2 * nz * nx, 2 * nz * ny
    env = np.clip(0.52 + 0.62 * (-0.55 * rx - 0.75 * ry), 0, 1) ** 1.35
    m = METALS["gold" if face == "enamel" else metal]
    env += np.where(raised, 0, m["band"] * np.cos(2 * (th + 0.7)) * (r < 0.84))
    env = np.clip(env, 0, 1)

    # Recesses collect shadow, and patina.
    ao = np.clip(1 - 3.0 * np.clip(ndimage.gaussian_filter(h, 10) - h, 0, None), 0.5, 1)

    ao = 1 - (1 - ao) * min(1.0, 0.35 + 0.65 * m["grime"])
    albedo = np.array(m["albedo"], np.float32)
    mottle = 1 + m["mottle"] * noise(h.shape, 18, 3)[..., None]
    grime = np.clip(((1 - ao) * 1.6 + 0.04) * m["grime"], 0, 1)[..., None]
    base = albedo * mottle * (1 - grime) + np.array(m["patina"], np.float32) * grime
    level = (0.07 + m["lift"] + 0.40 * diffuse + 0.82 * m["mirror"] * env) * ao
    shade = np.array(m["shade"], np.float32)
    warmth = shade + (1 - shade) * np.clip(level, 0, 1)[..., None]
    tint = np.array(m["tint"], np.float32)
    # A broad soft sheen under the sharp highlight is what makes a polished
    # metal look wet rather than painted; it scales with the metal's gloss.
    sheen = (ndoth ** 6) * 0.18 * (m["gloss"] - 1)
    rgb = base * level[..., None] * warmth + tint * ((spec * m["gloss"] + sheen) * ao)[..., None]

    if face == "enamel":
        glaze = (0.55 + 0.55 * diffuse)[..., None] * np.array(ENAMEL, np.float32)
        gloss = (ndoth ** 140)[..., None] * 0.6 + (0.10 * env**3)[..., None]
        rgb = np.where(enamel[..., None], glaze + gloss, rgb)

    alpha = np.clip((1 - r) * RADIUS + 0.5, 0, 1)
    rgb = np.clip(rgb, 0, 1)
    return np.dstack([rgb * alpha[..., None], alpha]).astype(np.float32)


def resized(premul, size):
    """Resample a premultiplied RGBA array, channel by channel."""
    return np.dstack([
        np.asarray(Image.fromarray(premul[..., k]).resize((size, size), Image.LANCZOS)) for k in range(4)
    ]).clip(0, 1)


def place(canvas, sprite, cx, cy, diameter, shadow=0.45):
    """Composite one coin, with a soft shadow below and to the right, onto a
    premultiplied canvas. diameter is the coin's outer edge, in canvas px."""
    size = max(4, round(diameter * N / (2 * RADIUS)))
    tile = resized(sprite, size)
    x0, y0 = round(cx - size / 2), round(cy - size / 2)
    h, w = canvas.shape[:2]

    def over(layer, ox, oy):
        ys, xs = max(0, oy), max(0, ox)
        ye, xe = min(h, oy + layer.shape[0]), min(w, ox + layer.shape[1])
        if ys >= ye or xs >= xe:
            return
        part = layer[ys - oy:ye - oy, xs - ox:xe - ox]
        canvas[ys:ye, xs:xe] = part + canvas[ys:ye, xs:xe] * (1 - part[..., 3:4])

    if shadow:
        pad = round(diameter * 0.2)
        a = np.pad(tile[..., 3], pad)
        a = ndimage.gaussian_filter(a, diameter * 0.045) * shadow
        layer = np.zeros(a.shape + (4,), np.float32)
        layer[..., 3] = a
        over(layer, x0 - pad + round(diameter * 0.03), y0 - pad + round(diameter * 0.06))
    over(tile, x0, y0)


def flatten(canvas, size, ground=None):
    """Downsample a premultiplied canvas to size and return a PIL image."""
    small = resized(canvas, size[0]) if size[0] == size[1] else np.dstack([
        np.asarray(Image.fromarray(canvas[..., k]).resize(size, Image.LANCZOS)) for k in range(4)
    ]).clip(0, 1)
    if ground is not None:
        g = np.array(ground, np.float32) / 255
        rgb = small[..., :3] + g * (1 - small[..., 3:4])
        return Image.fromarray((rgb * 255 + 0.5).astype(np.uint8), "RGB")
    a = small[..., 3:4]
    rgb = np.where(a > 1e-4, small[..., :3] / np.maximum(a, 1e-4), 0)
    return Image.fromarray((np.dstack([rgb, a]).clip(0, 1) * 255 + 0.5).astype(np.uint8), "RGBA")


def cascade(width, height, scale):
    canvas = np.zeros((height, width, 4), np.float32)
    for metal, cx, cy, diameter in CASCADE:
        place(canvas, coin(metal), cx * scale, cy * scale, diameter * scale)
    return canvas


def launcher(canvas_px=2048, width_frac=375 / 512):
    """The three coins centred on the dark ground, inside the maskable safe
    zone (a circle of 40% of the canvas around its centre)."""
    scale = canvas_px * width_frac / MARK_W
    left = (canvas_px - MARK_W * scale) / 2
    top = (canvas_px - MARK_H * scale) / 2
    for metal, cx, cy, diameter in CASCADE:
        reach = math.hypot(left + cx * scale - canvas_px / 2, top + cy * scale - canvas_px / 2) + diameter * scale / 2
        assert reach <= canvas_px * 0.4, f"{metal} coin leaves the safe zone"
    canvas = np.zeros((canvas_px, canvas_px, 4), np.float32)
    for metal, cx, cy, diameter in CASCADE:
        place(canvas, coin(metal), left + cx * scale, top + cy * scale, diameter * scale)
    return canvas


def medallion(canvas_px=1024):
    """The tab icon: one coin filling the square, the three coins inside it."""
    canvas = np.zeros((canvas_px, canvas_px, 4), np.float32)
    c, outer = canvas_px / 2, canvas_px / 2 - 1
    place(canvas, coin("gold", "enamel"), c, c, outer * 2, shadow=0)
    for metal, fx, fy, fr in INNER:
        assert math.hypot(fx, fy) + fr <= MEDALLION_FIELD, f"{metal} coin crosses the rim"
        place(canvas, coin(metal), c + fx * outer, c + fy * outer, fr * outer * 2, shadow=0.55)
    return canvas


if __name__ == "__main__":
    mark = cascade(1200, round(1200 * MARK_H / MARK_W), 1200 / MARK_W)
    out = flatten(mark, (300, 176))
    out.save(ICONS / "brand-mark.png", optimize=True)
    print("wrote app/icons/brand-mark.png (300x176)")

    tab = medallion()
    for size in (32, 64):
        flatten(tab, (size, size)).save(ICONS / f"favicon-{size}.png", optimize=True)
        print(f"wrote app/icons/favicon-{size}.png ({size}x{size})")

    home = launcher()
    for size in (512, 192, 180):
        flatten(home, (size, size), GROUND).save(ICONS / f"icon-{size}.png", optimize=True)
        print(f"wrote app/icons/icon-{size}.png ({size}x{size})")
    print("\nRemember to bump CACHE in app/sw.js so returning users refetch them.")
