"""Generate the HrazCode brand: app icon (.ico, multi-size), PNGs and SVGs.

Logo = "Tag": a blocky capital H on an amber equipment tag with chamfered corners,
plus a small terminal prompt in the top-right corner.

Usage:  python tools/make_brand.py
Writes  src/assets/hrazcode.ico, assets/brand/*.png|svg and assets/brand/_preview.png (review only, not committed).
"""
import pathlib
import sys

from PIL import Image, ImageDraw

ROOT = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else pathlib.Path(__file__).resolve().parent.parent
BRAND = ROOT / "assets" / "brand"
BRAND.mkdir(parents=True, exist_ok=True)

# Brand colours (also used by the UI: --brand / --ink / --paper)
AMBER = "#f2b318"
GRAPHITE = "#1f2125"
PAPER = "#efede6"


def _rgb(h):
    return tuple(int(h[i:i + 2], 16) for i in (1, 3, 5))


def plate_pts(inset, chamfer):
    a, b, c = inset, 100 - inset, chamfer
    return [(a + c, a), (b - c, a), (b, a + c), (b, b - c), (b - c, b), (a + c, b), (a, b - c), (a, a + c)]


def plate_path(inset, chamfer):
    p = plate_pts(inset, chamfer)
    return "M" + " L".join(f"{x:g} {y:g}" for x, y in p) + " Z"


# Geometry in a 100x100 box. Small sizes drop the rim + hang hole and use a tighter plate.
DETAIL = dict(inset=3, chamfer=9)
SMALL = dict(inset=1, chamfer=7)
LEFT = (22, 17, 37, 83)                        # x0, y0, x1, y1
RIGHT = (63, 17, 78, 83)
BAR = (37, 42, 63, 58)                         # crossbar joins the two stems


def render(px: int) -> Image.Image:
    detail = px > 32
    ss = 8 if px <= 64 else 4
    S = px * ss
    k = S / 100.0
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    geo = DETAIL if detail else SMALL
    d.polygon([(x * k, y * k) for x, y in plate_pts(**geo)], fill=_rgb(AMBER))
    ink = _rgb(GRAPHITE)
    if detail:
        rim = Image.new("L", (S, S), 0)
        ImageDraw.Draw(rim).polygon([(x * k, y * k) for x, y in plate_pts(7, 7)], outline=255, width=max(1, round(1.4 * k)))
        img.paste(ink + (46,), (0, 0), rim.point(lambda v: v * 46 // 255))
        # terminal prompt in the corner, where the tag used to have a hang hole
        prompt = Image.new("L", (S, S), 0)
        pd = ImageDraw.Draw(prompt)
        pts = [(80 * k, 12 * k), (87 * k, 16 * k), (80 * k, 20 * k)]
        pd.line(pts, fill=255, width=max(1, round(2 * k)), joint="curve")
        r = max(1, round(1 * k))
        for x, y in (pts[0], pts[-1]):
            pd.ellipse((x - r, y - r, x + r, y + r), fill=255)
        img.paste(ink, (0, 0), prompt.point(lambda v: v * 115 // 255))
    for x0, y0, x1, y1 in (LEFT, RIGHT, BAR):
        d.rectangle((x0 * k, y0 * k, x1 * k, y1 * k), fill=ink)
    return img.resize((px, px), Image.LANCZOS)


GLYPH_SVG = (f'<rect x="22" y="17" width="15" height="66" fill="{GRAPHITE}"/>'
             f'<rect x="63" y="17" width="15" height="66" fill="{GRAPHITE}"/>'
             f'<rect x="37" y="42" width="26" height="16" fill="{GRAPHITE}"/>')


def icon_svg(detail=True):
    geo = DETAIL if detail else SMALL
    extra = (f'<path d="{plate_path(7, 7)}" fill="none" stroke="{GRAPHITE}" stroke-opacity=".18" stroke-width="1.4"/>'
             f'<path d="M80 12 L87 16 L80 20" fill="none" stroke="{GRAPHITE}" stroke-opacity=".45" '
             f'stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'
             if detail else "")
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">'
            f'<path d="{plate_path(**geo)}" fill="{AMBER}"/>{extra}{GLYPH_SVG}</svg>\n')


def main():
    sizes = [16, 24, 32, 48, 64, 128, 256]
    frames = {s: render(s) for s in sizes}
    (ROOT / "src" / "assets").mkdir(parents=True, exist_ok=True)
    frames[256].save(ROOT / "src" / "assets" / "hrazcode.ico", format="ICO", sizes=[(s, s) for s in sizes],
                     append_images=[frames[s] for s in sizes if s != 256])
    for s in (1024, 512, 256):
        render(s).save(BRAND / f"openhop-icon-{s}.png")
    (BRAND / "openhop-icon.svg").write_text(icon_svg(True), encoding="utf-8")
    (BRAND / "openhop-icon-small.svg").write_text(icon_svg(False), encoding="utf-8")
    (BRAND / "openhop-mark.svg").write_text(
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="18 13 58 74">{GLYPH_SVG}</svg>\n', encoding="utf-8")
    for name, word in (("openhop-wordmark.svg", GRAPHITE), ("openhop-wordmark-dark.svg", PAPER)):
        (BRAND / name).write_text(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 100">'
            + icon_svg(True).replace('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">', '<svg x="0" y="0" width="100" height="100" viewBox="0 0 100 100">')
            + f'<text x="118" y="70" font-family="Bahnschrift, \'DIN Alternate\', sans-serif" font-size="60" fill="{word}">'
              '<tspan font-weight="300">Hraz</tspan><tspan font-weight="700">Code</tspan></text></svg>\n',
            encoding="utf-8")
    # review sheet
    W = 40 + sum(s + 28 for s in sizes)
    sheet = Image.new("RGBA", (W, 600), (17, 18, 20, 255))
    sheet.paste(Image.new("RGBA", (W, 300), _rgb(PAPER) + (255,)), (0, 300))
    x = 20
    for s in sizes:
        for row in (0, 300):
            sheet.alpha_composite(frames[s], (x, row + 150 - s // 2))
        x += s + 28
    sheet.save(BRAND / "_preview.png")
    print("ok", sorted(p.name for p in BRAND.iterdir() if p.is_file()))


if __name__ == "__main__":
    main()
