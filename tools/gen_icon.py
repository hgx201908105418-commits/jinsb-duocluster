#!/usr/bin/env python3
"""Generate crisp 256x256 RGBA PNG icons for DuoCluster using pure stdlib."""
import math
import os
import struct
import zlib


def clamp(v, lo=0.0, hi=1.0):
    return lo if v < lo else (hi if v > hi else v)


def smoothstep(edge0, edge1, x):
    if edge0 == edge1:
        return 0.0
    t = clamp((x - edge0) / (edge1 - edge0))
    return t * t * (3.0 - 2.0 * t)


def blend(dst, color, alpha):
    a = clamp(alpha) * color[3]
    if a <= 0.0:
        return dst
    out_a = a + dst[3] * (1.0 - a)
    if out_a <= 1e-6:
        return (0.0, 0.0, 0.0, 0.0)
    r = (color[0] * a + dst[0] * dst[3] * (1.0 - a)) / out_a
    g = (color[1] * a + dst[1] * dst[3] * (1.0 - a)) / out_a
    b = (color[2] * a + dst[2] * dst[3] * (1.0 - a)) / out_a
    return (r, g, b, out_a)


def sd_rounded_box(px, py, cx, cy, hx, hy, r):
    dx = abs(px - cx) - hx + r
    dy = abs(py - cy) - hy + r
    outside = math.hypot(max(dx, 0.0), max(dy, 0.0))
    inside = min(max(dx, dy), 0.0)
    return outside + inside - r


def sd_arc(px, py, cx, cy, radius, half_width, start_deg, end_deg):
    """Signed distance to a circular arc stroke with round caps (0=east, CW)."""
    vx = px - cx
    vy = py - cy
    ang = math.degrees(math.atan2(vy, vx))
    while ang < start_deg - 180.0:
        ang += 360.0
    while ang > end_deg + 180.0:
        ang -= 360.0
    # Adjust into [start_deg, start_deg + 360)
    rel = (ang - start_deg) % 360.0
    span = end_deg - start_deg
    if rel <= span:
        dist_center = abs(math.hypot(vx, vy) - radius)
    else:
        s0 = math.radians(start_deg)
        s1 = math.radians(end_deg)
        d0 = math.hypot(px - (cx + radius * math.cos(s0)), py - (cy + radius * math.sin(s0)))
        d1 = math.hypot(px - (cx + radius * math.cos(s1)), py - (cy + radius * math.sin(s1)))
        dist_center = min(d0, d1)
    return dist_center - half_width


def sd_segment(px, py, x1, y1, x2, y2):
    pax, pay = px - x1, py - y1
    bax, bay = x2 - x1, y2 - y1
    denom = bax * bax + bay * bay
    h = clamp((pax * bax + pay * bay) / denom) if denom > 0 else 0.0
    return math.hypot(pax - bax * h, pay - bay * h)


def sd_circle(px, py, cx, cy, r):
    return math.hypot(px - cx, py - cy) - r


def point_in_poly(px, py, pts):
    inside = False
    n = len(pts)
    j = n - 1
    for i in range(n):
        xi, yi = pts[i]
        xj, yj = pts[j]
        if ((yi > py) != (yj > py)) and (px < (xj - xi) * (py - yi) / (yj - yi + 1e-12) + xi):
            inside = not inside
        j = i
    return inside


def sd_polygon(px, py, pts):
    min_d = 1e9
    n = len(pts)
    for i in range(n):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % n]
        d = sd_segment(px, py, x1, y1, x2, y2)
        if d < min_d:
            min_d = d
    return -min_d if point_in_poly(px, py, pts) else min_d


def render_icon(size=256):
    # Work in 436x436 design space mapped smoothly inside a rounded icon square
    rows = []
    aa = 1.4  # pixel antialias width in canvas units

    # Palette
    bg_top = (0.09, 0.11, 0.15, 1.0)
    bg_bot = (0.05, 0.06, 0.09, 1.0)
    border_col = (1.0, 1.0, 1.0, 0.10)
    glow_col = (0.20, 0.78, 0.35, 0.18)
    track_col = (1.0, 1.0, 1.0, 0.24)
    green_col = (52 / 255.0, 199 / 255.0, 89 / 255.0, 1.0)
    white_col = (1.0, 1.0, 1.0, 0.98)
    dim_col = (1.0, 1.0, 1.0, 0.32)

    # Lightning bolt polygon around top opening (design space)
    bolt_pts = [
        (246, 20),
        (208, 66),
        (233, 66),
        (225, 104),
        (265, 55),
        (239, 55),
    ]

    # Cellular dots (exact DuoBar coords)
    dots = [(143, 342), (202, 372), (272, 372), (331, 342)]
    scale = (size * 0.80) / 436.0
    offset_x = size * 0.5 - 237.0 * scale
    offset_y = size * 0.51 - 211.0 * scale

    for y in range(size):
        row = bytearray(size * 4)
        fy = y + 0.5
        t_bg = y / float(size - 1)
        for x in range(size):
            fx = x + 0.5
            # Rounded square mask (squircle-ish corner radius)
            d_box = sd_rounded_box(fx, fy, size * 0.5, size * 0.5, size * 0.495, size * 0.495, size * 0.22)
            box_a = 1.0 - smoothstep(-aa * 0.5, aa * 0.5, d_box)
            if box_a <= 0.0:
                continue

            col = (
                bg_top[0] * (1.0 - t_bg) + bg_bot[0] * t_bg,
                bg_top[1] * (1.0 - t_bg) + bg_bot[1] * t_bg,
                bg_top[2] * (1.0 - t_bg) + bg_bot[2] * t_bg,
                1.0,
            )

            # Subtle green ambient glow at center-top
            dx_g = (fx - size * 0.5) / (size * 0.48)
            dy_g = (fy - size * 0.38) / (size * 0.44)
            g_str = max(0.0, 1.0 - math.hypot(dx_g, dy_g)) ** 2.2
            col = blend(col, glow_col, g_str)

            # Map into 436x436 design space
            px = (fx - offset_x) / scale
            py = (fy - offset_y) / scale
            aa_d = aa / scale

            # 1) Battery track arcs with top opening for bolt
            d_tl = sd_arc(px, py, 237.0, 211.0, 163.0, 13.5, 151.5, 233.0)
            d_tr = sd_arc(px, py, 237.0, 211.0, 163.0, 13.5, 307.0, 388.5)
            d_track = min(d_tl, d_tr)
            col = blend(col, track_col, 1.0 - smoothstep(-aa_d * 0.5, aa_d * 0.5, d_track))

            # 2) Green charging progress (approx 78%)
            d_pl = sd_arc(px, py, 237.0, 211.0, 163.0, 13.5, 151.5, 233.0)
            d_pr = sd_arc(px, py, 237.0, 211.0, 163.0, 13.5, 307.0, 344.0)
            d_prog = min(d_pl, d_pr)
            col = blend(col, green_col, 1.0 - smoothstep(-aa_d * 0.5, aa_d * 0.5, d_prog))

            # 3) Vector lightning bolt in top gap
            d_bolt = sd_polygon(px, py, bolt_pts)
            col = blend(col, green_col, 1.0 - smoothstep(-aa_d * 0.5, aa_d * 0.5, d_bolt))

            # 4) Center Wi-Fi arcs (centered slightly lower for balance)
            d_w1 = sd_arc(px, py, 237.0, 258.0, 108.0, 11.0, 224.0, 316.0)
            d_w2 = sd_arc(px, py, 237.0, 258.0, 68.0, 11.0, 223.0, 317.0)
            d_drop = sd_circle(px, py, 237.0, 248.0, 20.0)
            d_wifi = min(d_w1, d_w2, d_drop)
            col = blend(col, white_col, 1.0 - smoothstep(-aa_d * 0.5, aa_d * 0.5, d_wifi))

            # 5) Four cellular dots (3 active, 1 dimmed)
            for idx, (dx, dy) in enumerate(dots):
                d_dot = sd_circle(px, py, dx, dy, 18.0)
                dot_c = white_col if idx < 3 else dim_col
                col = blend(col, dot_c, 1.0 - smoothstep(-aa_d * 0.5, aa_d * 0.5, d_dot))

            # Crisp subtle inner rim
            d_rim = abs(d_box + size * 0.008) - size * 0.006
            col = blend(col, border_col, 1.0 - smoothstep(-aa * 0.5, aa * 0.5, d_rim))

            # Final rounded mask alpha
            r_u8 = int(clamp(col[0]) * 255 + 0.5)
            g_u8 = int(clamp(col[1]) * 255 + 0.5)
            b_u8 = int(clamp(col[2]) * 255 + 0.5)
            a_u8 = int(clamp(box_a) * 255 + 0.5)
            o = x * 4
            row[o] = r_u8
            row[o + 1] = g_u8
            row[o + 2] = b_u8
            row[o + 3] = a_u8
        rows.append(bytes([0]) + bytes(row))

    raw = b"".join(rows)

    def chunk(tag, data):
        body = tag + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")


def main():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    png = render_icon(256)
    targets = [
        os.path.join(root, "icon.png"),
        os.path.join(root, "tweaks", "DuoCluster", "icon.png"),
    ]
    for t in targets:
        os.makedirs(os.path.dirname(t), exist_ok=True)
        with open(t, "wb") as f:
            f.write(png)
        print(f"wrote {t} ({len(png)} bytes)")


if __name__ == "__main__":
    main()
