"""Rasterize MirrorGram's SVG masters into web, Windows, and Android assets.

Requires CairoSVG + Pillow: python3 -m pip install cairosvg pillow
Run from the branding/ directory: python3 export_assets.py
"""
from io import BytesIO
from pathlib import Path

import cairosvg
from PIL import Image

ROOT = Path(__file__).resolve().parent
OUT = ROOT / "exports"
ICON = ROOT / "mirrorgram-icon.svg"
ANDROID_BG = ROOT / "mirrorgram-app-background.svg"
ANDROID_FG = ROOT / "mirrorgram-app-foreground.svg"


def render(svg_path: Path, size: int) -> Image.Image:
    data = cairosvg.svg2png(
        url=str(svg_path),
        output_width=size,
        output_height=size,
    )
    return Image.open(BytesIO(data)).convert("RGBA")


def save_png(image: Image.Image, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    image.save(path, "PNG", optimize=True)


def save_ico(svg_path: Path, path: Path, sizes: list[int]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    largest = max(sizes)
    image = render(svg_path, largest)
    image.save(path, format="ICO", sizes=[(s, s) for s in sizes])


# Windows: individual PNGs, a multi-resolution ICO, and Electron's 512px input.
for size in (16, 24, 32, 48, 64, 128, 256, 512):
    save_png(render(ICON, size), OUT / "windows" / f"icon-{size}.png")
save_ico(ICON, OUT / "windows" / "mirrorgram.ico", [16, 24, 32, 48, 64, 96, 128, 256])

# Android: legacy launcher icons, Play Store icon, and adaptive layers.
android_sizes = {
    "mdpi": 48,
    "hdpi": 72,
    "xhdpi": 96,
    "xxhdpi": 144,
    "xxxhdpi": 192,
}
adaptive_sizes = {
    "mdpi": 108,
    "hdpi": 162,
    "xhdpi": 216,
    "xxhdpi": 324,
    "xxxhdpi": 432,
}
for density, size in android_sizes.items():
    icon = render(ICON, size)
    save_png(icon, OUT / "android" / f"mipmap-{density}" / "ic_launcher.png")
    save_png(icon, OUT / "android" / f"mipmap-{density}" / "ic_launcher_round.png")
for density, size in adaptive_sizes.items():
    folder = OUT / "android" / f"mipmap-{density}"
    save_png(render(ANDROID_BG, size), folder / "ic_launcher_background.png")
    save_png(render(ANDROID_FG, size), folder / "ic_launcher_foreground.png")
save_png(render(ICON, 512), OUT / "android" / "play-store-icon-512.png")

# Web: favicons, PWA icons, and a full-bleed maskable icon.
for size in (16, 32, 48, 192, 512):
    save_png(render(ICON, size), OUT / "web" / f"icon-{size}.png")
save_png(render(ICON, 16), OUT / "web" / "favicon-16x16.png")
save_png(render(ICON, 32), OUT / "web" / "favicon-32x32.png")
save_ico(ICON, OUT / "web" / "favicon.ico", [16, 32, 48])

# Apple touch icons should be square and fully opaque.
apple = Image.new("RGBA", (180, 180), (20, 126, 184, 255))
apple.alpha_composite(render(ICON, 180))
save_png(apple.convert("RGB"), OUT / "web" / "apple-touch-icon.png")

maskable = render(ANDROID_BG, 512)
maskable.alpha_composite(render(ANDROID_FG, 512))
save_png(maskable.convert("RGB"), OUT / "web" / "icon-maskable-512.png")

print(f"Exported MirrorGram assets to {OUT}")
