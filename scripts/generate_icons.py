#!/usr/bin/env python3
"""Generate crisp PNG icons (16x16, 48x48, 128x128) for the RTSubs Chrome extension.
Uses only the Python standard library (zlib + struct) so it works everywhere with zero dependencies.
"""

import math
import os
import struct
import zlib


def write_png(path: str, width: int, height: int, rgba: bytes) -> None:
    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)

    raw = bytearray()
    stride = width * 4
    for y in range(height):
        raw.append(0)  # filter type None
        raw.extend(rgba[y * stride : (y + 1) * stride])

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(bytes(raw), 9))
        + chunk(b"IEND", b"")
    )
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(png)


def sdf_round_rect(px: float, py: float, cx: float, cy: float, hw: float, hh: float, r: float) -> float:
    qx = abs(px - cx) - (hw - r)
    qy = abs(py - cy) - (hh - r)
    return math.hypot(max(qx, 0.0), max(qy, 0.0)) + min(max(qx, qy), 0.0) - r


def blend(dst: tuple[float, float, float, float], src: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
    sa = src[3]
    da = dst[3]
    out_a = sa + da * (1.0 - sa)
    if out_a <= 1e-6:
        return (0.0, 0.0, 0.0, 0.0)
    r = (src[0] * sa + dst[0] * da * (1.0 - sa)) / out_a
    g = (src[1] * sa + dst[1] * da * (1.0 - sa)) / out_a
    b = (src[2] * sa + dst[2] * da * (1.0 - sa)) / out_a
    return (r, g, b, out_a)


def render_icon(size: int) -> bytes:
    buf = bytearray(size * size * 4)
    scale = size / 128.0
    aa = 1.0 / max(size, 16) * 1.25  # smooth anti-aliasing in normalized [0, 1] coords

    for y in range(size):
        ny = (y + 0.5) / size
        for x in range(size):
            nx = (x + 0.5) / size

            # Rounded squircle-ish badge background (deep indigo -> vibrant teal gradient)
            d_bg = sdf_round_rect(nx, ny, 0.5, 0.5, 0.45, 0.45, 0.22)
            cov_bg = max(0.0, min(1.0, 0.5 - d_bg / aa))

            t = (nx * 0.65 + ny * 0.35)
            bg_r = 26 + t * (16 - 26)
            bg_g = 34 + t * (145 - 34)
            bg_b = 78 + t * (168 - 78)
            color = (bg_r / 255.0, bg_g / 255.0, bg_b / 255.0, cov_bg)

            # Subtle inner highlight ring
            if cov_bg > 0.0:
                d_ring = abs(d_bg + 0.025) - 0.012
                cov_ring = max(0.0, min(1.0, 0.5 - d_ring / aa)) * 0.22 * cov_bg
                color = blend(color, (1.0, 1.0, 1.0, cov_ring))

            # Soundwave bars on upper half (3 symmetric bars)
            bars = [
                (0.36, 0.36, 0.032, 0.085),
                (0.50, 0.36, 0.032, 0.145),
                (0.64, 0.36, 0.032, 0.085),
            ]
            for bx, by, bw, bh in bars:
                d_bar = sdf_round_rect(nx, ny, bx, by, bw, bh, bw)
                cov = max(0.0, min(1.0, 0.5 - d_bar / aa))
                if cov > 0.0:
                    color = blend(color, (0.45, 0.96, 0.92, cov))

            # Two crisp subtitle caption bars on lower half
            lines = [
                (0.50, 0.64, 0.27, 0.044),
                (0.45, 0.76, 0.22, 0.044),
            ]
            for lx, ly, lw, lh in lines:
                d_line = sdf_round_rect(nx, ny, lx, ly, lw, lh, lh)
                cov = max(0.0, min(1.0, 0.5 - d_line / aa))
                if cov > 0.0:
                    color = blend(color, (1.0, 1.0, 1.0, cov * 0.96))

            idx = (y * size + x) * 4
            buf[idx] = int(max(0, min(255, round(color[0] * 255))))
            buf[idx + 1] = int(max(0, min(255, round(color[1] * 255))))
            buf[idx + 2] = int(max(0, min(255, round(color[2] * 255))))
            buf[idx + 3] = int(max(0, min(255, round(color[3] * 255))))

    return bytes(buf)


def main() -> None:
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    out_dir = os.path.join(root, "extension", "icons")
    for size in (16, 48, 128):
        out_path = os.path.join(out_dir, f"icon-{size}.png")
        write_png(out_path, size, size, render_icon(size))
        print(f"Generated {out_path} ({size}x{size})")


if __name__ == "__main__":
    main()
