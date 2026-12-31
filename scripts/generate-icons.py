#!/usr/bin/env python3
"""Generate ARJO PDF icons: glossy black tile, red document, gold fold/lines.
No white or near-white pixels anywhere; content stays inside launcher masks."""
from PIL import Image, ImageDraw
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def lerp(a, b, t):
    return tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))


def draw_icon(size, pad_ratio=0.0):
    img = Image.new("RGB", (size, size), (16, 12, 8))
    d = ImageDraw.Draw(img, "RGBA")
    # Glossy black background with a warm diagonal sheen.
    for y in range(size):
        t = y / max(size - 1, 1)
        d.line([(0, y), (size, y)], fill=lerp((42, 32, 22), (12, 9, 6), t))
    pad = int(size * pad_ratio)
    inner = size - 2 * pad
    # Gold ring frame inside the safe zone.
    ring = max(2, size // 64)
    inset = pad + int(inner * 0.045)
    d.rounded_rectangle(
        [inset, inset, size - inset, size - inset],
        radius=int(inner * 0.20), outline=(232, 185, 60), width=ring,
    )
    # Red document, centered, fully inside circle/squircle masks.
    doc_w = inner * 0.46
    doc_h = inner * 0.60
    x0 = (size - doc_w) / 2
    y0 = (size - doc_h) / 2
    x1, y1 = x0 + doc_w, y0 + doc_h
    fold = doc_w * 0.30
    # Shadow
    d.rounded_rectangle([x0 + size * 0.012, y0 + size * 0.016, x1 + size * 0.012, y1 + size * 0.016],
                        radius=int(inner * 0.045), fill=(0, 0, 0))
    # Document body: red gradient bands.
    bands = 48
    for i in range(bands):
        t = i / (bands - 1)
        color = lerp((226, 38, 44), (138, 13, 18), t)
        by0 = y0 + doc_h * i / bands
        by1 = y0 + doc_h * (i + 1) / bands + 1
        d.rectangle([x0, by0, x1, by1], fill=color)
    # Re-clip corners by painting background-colored corner cut + fold.
    d.polygon([(x1 - fold, y0), (x1, y0), (x1, y0 + fold)], fill=(24, 18, 12))
    d.polygon([(x1 - fold, y0), (x1, y0 + fold), (x1 - fold, y0 + fold)], fill=(245, 214, 122))
    d.line([(x1 - fold, y0), (x1 - fold, y0 + fold), (x1, y0 + fold)],
           fill=(120, 84, 10), width=max(2, size // 170))
    # Gold outline around document.
    d.line([(x0, y0), (x1 - fold, y0)], fill=(232, 185, 60), width=ring)
    d.line([(x1, y0 + fold), (x1, y1), (x0, y1), (x0, y0)], fill=(232, 185, 60), width=ring)
    # Gold text lines.
    line_x0 = x0 + doc_w * 0.16
    widths = [0.52, 0.68, 0.68, 0.44]
    for i, w in enumerate(widths):
        ly = y0 + doc_h * (0.30 + i * 0.155)
        lh = max(3, int(doc_h * 0.055))
        d.rounded_rectangle([line_x0, ly, line_x0 + doc_w * w, ly + lh],
                            radius=lh // 2, fill=(245, 214, 122))
    # Gloss highlight (warm, never white).
    d.ellipse([-size * 0.25, -size * 0.55, size * 0.75, size * 0.28],
              fill=(255, 190, 90, 42))
    return img


def main():
    outputs = {
        "icon-1024.png": (1024, 0.0),
        "icon-512.png": (512, 0.0),
        "icon-192.png": (192, 0.0),
        "icon-maskable-512.png": (512, 0.10),
    }
    for name, (size, pad) in outputs.items():
        draw_icon(size, pad).save(os.path.join(ROOT, name))
        print("wrote", name)


if __name__ == "__main__":
    main()
