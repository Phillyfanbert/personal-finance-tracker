#!/usr/bin/env python3
"""Draw the app's mark and generate its launcher and favicon PNGs.

The mark is three coins caught mid-fall, smallest and highest first: bronze,
then silver, then gold landing at the bottom, each stamped with a dollar sign.
Three coins cascading toward one landing point read as coins going INTO a
well, the same gesture as tossing a coin into a wishing well.

ONE drawing feeds everything, so the in-app mark and the home-screen icon
cannot drift apart:

    app/icons/brand-mark.svg   written here; the app shows it as an <img>
    app/icons/icon-*.png       that same SVG on the dark ground, rendered by
                               headless Chrome and downsampled with Pillow

Chrome rather than an SVG library because none is installed here and Chrome
is the renderer that matters: it draws the PNG exactly as a browser draws
the in-app mark. Set CHROME to its path if it is not in the default place.

The metal colours are fixed artwork, not theme colours: gold is gold in both
themes. Every coin has a dark milled edge and a bright face, so it holds its
outline on the dark topbar and on the light one without the border-strong
ring the old flat circles needed.

The launcher geometry stays inside the maskable safe zone (a circle of 40%
of the canvas around its centre), checked below, so a platform that crops
the icon to a circle does not clip a coin.

    python3 tools/make-icons.py
"""

import math
import os
import subprocess
import tempfile
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
MARK = ROOT / "app/icons/brand-mark.svg"
SIZES = {
    512: ROOT / "app/icons/icon-512.png",   # manifest, "any" and "maskable"
    192: ROOT / "app/icons/icon-192.png",   # manifest
    180: ROOT / "app/icons/icon-180.png",   # apple-touch-icon wants exactly 180
    32:  ROOT / "app/icons/icon-32.png",    # the browser tab
}
GROUND = "#0f172a"   # --bg, dark theme: the launcher ground is always dark
CHROME = os.environ.get("CHROME", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")

# Each metal from brightest to darkest: highlight, light, mid, dark, deep, edge.
METALS = {
    "gold":   ("#FFF6C8", "#F9D96B", "#E2B43A", "#B98822", "#7C5512", "#4E3407"),
    "silver": ("#FFFFFF", "#EEF1F5", "#C6CDD6", "#929BA7", "#5D6571", "#3B414A"),
    "bronze": ("#FFD3AA", "#E8A266", "#C98042", "#9A5A2C", "#66391A", "#42230F"),
}

# The coin is drawn once on a 64-unit square, centred at 32,32 with an outer
# edge of radius 31 (the drop shadow reaches just past it, inside the square).
COIN_UNITS = 64
COIN_RADIUS = 31

# The mark: viewBox 340 x 200, the same wide, low cascade the topbar has
# always had. Centre x, centre y and diameter of each coin's outer edge.
MARK_W, MARK_H = 340, 200
PLACEMENT = [
    ("bronze", 31, 52, 60),
    ("silver", 136, 106, 92),
    ("gold", 272, 132, 130),
]

# A stroked dollar sign: one S curve and the bar through it, in ONE path so
# its bounding box is never zero-width (a lone vertical line would be).
DOLLAR = (
    "M39.6 25.2C38.2 22.4 35.4 21.2 32 21.2C27.4 21.2 24.6 23.6 24.6 27"
    "C24.6 30.6 27.8 31.6 32 32.4C36.6 33.3 39.6 34.8 39.6 38.6"
    "C39.6 42.1 36.4 44.2 32 44.2C28 44.2 25.2 42.6 24 40M32 16.8V48.6"
)
GLINT = "M17 11Q17.6 14.4 21 15Q17.6 15.6 17 19Q16.4 15.6 13 15Q16.4 14.4 17 11Z"

# Milled edge: whole ridges around the circle, so there is no seam.
REED_R, REED_COUNT = 29.7, 90
REED_DASH = round(math.pi * REED_R / REED_COUNT, 4)
# A ring of raised beads just inside the rim.
BEAD_R, BEAD_COUNT = 20.6, 40
BEAD_GAP = round(2 * math.pi * BEAD_R / BEAD_COUNT, 4)


def stops(*pairs):
    return "".join(f'<stop offset="{o}" stop-color="{c}"/>' for o, c in pairs)


def coin_defs(name):
    hi, light, mid, dark, deep, edge = METALS[name]
    g = name
    linear = lambda gid, x1, y1, x2, y2, body: (
        f'<linearGradient id="{g}-{gid}" gradientUnits="userSpaceOnUse" '
        f'x1="{x1}" y1="{y1}" x2="{x2}" y2="{y2}">{body}</linearGradient>'
    )
    defs = [
        linear("edge", 12, 4, 52, 60, stops((0, dark), (0.55, deep), (1, edge))),
        linear("rim", 12, 6, 52, 58, stops((0, hi), (0.28, light), (0.62, mid), (1, dark))),
        linear("bevel", 14, 10, 50, 54, stops((0, deep), (0.5, mid), (1, hi))),
        linear("glyph", 22, 16, 42, 50, stops((0, hi), (0.45, light), (1, mid))),
        f'<radialGradient id="{g}-field" gradientUnits="userSpaceOnUse" cx="26" cy="24" r="30">'
        f'{stops((0, light), (0.55, mid), (1, dark))}</radialGradient>',
    ]
    dollar = 'fill="none" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"'
    symbol = f"""<symbol id="coin-{g}" viewBox="0 0 {COIN_UNITS} {COIN_UNITS}">
  <circle cx="33.4" cy="34" r="30" fill="#000" opacity=".28"/>
  <circle cx="32" cy="32" r="{COIN_RADIUS}" fill="url(#{g}-edge)"/>
  <circle cx="32" cy="32" r="{REED_R}" fill="none" stroke="{deep}" stroke-width="2.4" stroke-dasharray="{REED_DASH} {REED_DASH}" opacity=".9"/>
  <circle cx="32" cy="32" r="28.3" fill="url(#{g}-rim)"/>
  <circle cx="32" cy="32" r="28.3" fill="none" stroke="{hi}" stroke-width=".7" opacity=".55"/>
  <circle cx="32" cy="32" r="24.4" fill="none" stroke="url(#{g}-bevel)" stroke-width="1.6"/>
  <circle cx="32" cy="32" r="23.6" fill="url(#{g}-field)"/>
  <g clip-path="url(#coin-face)">
    <path d="M4 40L40 4H52L4 52Z" fill="#fff" opacity=".13"/>
    <path d="M14 58L58 14V20L20 58Z" fill="#fff" opacity=".07"/>
  </g>
  <circle cx="32.35" cy="32.45" r="{BEAD_R}" fill="none" stroke="{deep}" stroke-width="1.7" stroke-linecap="round" stroke-dasharray="0 {BEAD_GAP}" opacity=".75"/>
  <circle cx="32" cy="32" r="{BEAD_R}" fill="none" stroke="{light}" stroke-width="1.5" stroke-linecap="round" stroke-dasharray="0 {BEAD_GAP}"/>
  <path d="{DOLLAR}" transform="translate(.9 1.1)" stroke="{deep}" opacity=".85" {dollar}/>
  <path d="{DOLLAR}" transform="translate(-.55 -.6)" stroke="{hi}" opacity=".9" {dollar}/>
  <path d="{DOLLAR}" stroke="url(#{g}-glyph)" {dollar}/>
  <path d="M6.6 25.2A26.3 26.3 0 0 1 29.7 5.8" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round" opacity=".6"/>
  <path d="{GLINT}" fill="#fff" opacity=".85"/>
</symbol>"""
    return "".join(defs), symbol


def mark_svg():
    gradients, symbols = zip(*(coin_defs(m) for m in METALS))
    uses = []
    for metal, cx, cy, diameter in PLACEMENT:
        size = diameter * COIN_UNITS / (2 * COIN_RADIUS)
        x, y = cx - size / 2, cy - size / 2
        assert x >= -0.5 and y >= -0.5 and x + size <= MARK_W + 0.5 and y + size <= MARK_H + 0.5, metal
        uses.append(
            f'<use href="#coin-{metal}" xlink:href="#coin-{metal}" '
            f'x="{x:.2f}" y="{y:.2f}" width="{size:.2f}" height="{size:.2f}"/>'
        )
    return (
        "<!-- Generated by tools/make-icons.py: edit that, not this file. -->\n"
        f'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" '
        f'viewBox="0 0 {MARK_W} {MARK_H}" width="{MARK_W}" height="{MARK_H}">\n'
        f'<defs>{"".join(gradients)}'
        f'<clipPath id="coin-face"><circle cx="32" cy="32" r="23.6"/></clipPath>\n'
        + "\n".join(symbols)
        + "\n</defs>\n"
        + "\n".join(uses)
        + "\n</svg>\n"
    )


def launcher_layout(canvas=512, width=375):
    """Centre the mark on the canvas and prove every coin is in the safe zone."""
    scale = width / MARK_W
    left = (canvas - width) / 2
    top = (canvas - MARK_H * scale) / 2
    safe = canvas * 0.4
    for metal, cx, cy, diameter in PLACEMENT:
        x, y = left + cx * scale, top + cy * scale
        reach = math.hypot(x - canvas / 2, y - canvas / 2) + diameter / 2 * scale
        assert reach <= safe, f"{metal} coin reaches {reach:.1f}px, past the {safe:.1f}px safe zone"
    return left, top, width, MARK_H * scale


def render_launcher(work):
    canvas, supersample = 512, 4
    left, top, width, height = launcher_layout(canvas)
    page = work / "icon.html"
    page.write_text(
        f'<!doctype html><html><body style="margin:0;width:{canvas}px;height:{canvas}px;'
        f'overflow:hidden;background:{GROUND}">'
        f'<img src="{MARK.as_uri()}" style="position:absolute;left:{left}px;top:{top}px;'
        f'width:{width}px;height:{height}px"></body></html>'
    )
    shot = work / "icon.png"
    subprocess.run(
        [
            CHROME, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run",
            f"--user-data-dir={work / 'profile'}", f"--force-device-scale-factor={supersample}",
            f"--window-size={canvas},{canvas}", f"--screenshot={shot}", page.as_uri(),
        ],
        check=True, capture_output=True, timeout=120,
    )
    master = Image.open(shot).convert("RGB")
    want = canvas * supersample
    assert master.size == (want, want), f"Chrome rendered {master.size}, expected {want}x{want}"
    return master


if __name__ == "__main__":
    MARK.write_text(mark_svg())
    print(f"wrote {MARK.relative_to(ROOT)}")
    with tempfile.TemporaryDirectory() as tmp:
        master = render_launcher(Path(tmp))
        for size, path in SIZES.items():
            master.resize((size, size), Image.LANCZOS).save(path, optimize=True)
            print(f"wrote {path.relative_to(ROOT)} ({size}x{size})")
    print("\nRemember to bump CACHE in app/sw.js so returning users refetch them.")
