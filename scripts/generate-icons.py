#!/usr/bin/env python3
"""Generate Sonfack Desk PWA PNG icons without third-party image libraries."""

from __future__ import annotations

import struct
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "public" / "icons"


def chunk(tag: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)


def write_png(path: Path, size: int, pixels: list[tuple[int, int, int, int]]) -> None:
    raw = bytearray()
    for y in range(size):
        raw.append(0)
        for x in range(size):
            raw.extend(pixels[y * size + x])
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(raw), 9)) + chunk(b"IEND", b"")
    path.write_bytes(png)


def lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def mix(c1: tuple[int, int, int], c2: tuple[int, int, int], t: float) -> tuple[int, int, int]:
    return (
        int(lerp(c1[0], c2[0], t)),
        int(lerp(c1[1], c2[1], t)),
        int(lerp(c1[2], c2[2], t)),
    )


def in_round_rect(x: float, y: float, size: int, radius: float) -> bool:
    if radius <= x <= size - 1 - radius and 0 <= y <= size - 1:
        return True
    if radius <= y <= size - 1 - radius and 0 <= x <= size - 1:
        return True
    corners = (
        (radius, radius),
        (size - 1 - radius, radius),
        (radius, size - 1 - radius),
        (size - 1 - radius, size - 1 - radius),
    )
    return any((x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2 for cx, cy in corners)


def render(size: int) -> list[tuple[int, int, int, int]]:
    bg = (15, 17, 26)
    navy = (19, 20, 30)
    cyan = (0, 229, 255)
    pink = (255, 59, 107)
    pixels: list[tuple[int, int, int, int]] = []
    cx = cy = (size - 1) / 2
    outer = size * 0.42
    inner = size * 0.30
    radius = size * 0.18
    for y in range(size):
        for x in range(size):
            if not in_round_rect(x, y, size, radius):
                pixels.append((0, 0, 0, 0))
                continue
            dx = x - cx
            dy = y - cy
            dist = (dx * dx + dy * dy) ** 0.5
            color = mix(bg, navy, min(1.0, dist / (size * 0.7)))
            ring = abs(dist - outer)
            if ring < size * 0.035:
                glow = max(0.0, 1.0 - ring / (size * 0.035))
                color = mix(color, cyan, 0.35 + 0.65 * glow)
            if dist < inner:
                color = mix(color, (8, 12, 22), 0.55)
            # stylized S mark
            nx = (x - cx) / (size * 0.18)
            ny = (y - cy) / (size * 0.22)
            top = abs(ny + 0.55) < 0.16 and -0.85 < nx < 0.7
            mid = abs(ny) < 0.16 and -0.7 < nx < 0.7
            bot = abs(ny - 0.55) < 0.16 and -0.7 < nx < 0.85
            left = abs(nx + 0.62) < 0.16 and -0.55 < ny < 0.05
            right = abs(nx - 0.62) < 0.16 and -0.05 < ny < 0.55
            if top or mid or bot or left or right:
                color = cyan if ny < 0.15 else mix(cyan, pink, 0.15)
            # accent pip
            if (x - size * 0.74) ** 2 + (y - size * 0.26) ** 2 < (size * 0.045) ** 2:
                color = pink
            pixels.append((*color, 255))
    return pixels


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    for size in (192, 512):
        write_png(OUT / f"icon-{size}.png", size, render(size))
    write_png(OUT / "apple-touch-icon.png", 180, render(180))
    print(f"wrote icons to {OUT}")


if __name__ == "__main__":
    main()
