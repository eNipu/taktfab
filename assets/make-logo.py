# Generates the Taktfab logo: python3 assets/make-logo.py assets
#
# The mark is a T built from evenly spaced stations: a production line on takt.
# The signal-orange square is the unit coming off the line. Letters are drawn
# as geometric strokes, so the SVGs need no fonts and render the same everywhere.
import sys
# Palette from the Gemba mockup.
THEMES = {
  "light": dict(tile="#141414", cell="#F3F1EC", sig="#C93A10", text="#141414"),
  "dark":  dict(tile="#ECE8DF", cell="#151411", sig="#FF6A3D", text="#ECE8DF"),
}
SW = 7  # stroke width of the wordmark

def mark(t, x=0, y=0, size=64):
    s, p = 8, 11
    x0 = 32 - 2*p - s/2
    cells = [(x0 + i*p, 12) for i in range(5)] + [(32 - s/2, 12 + p*k) for k in (1, 2, 3)]
    rects = "".join(f'<rect x="{cx:g}" y="{cy:g}" width="{s}" height="{s}" rx="1.2" fill="{t["sig"] if i == 7 else t["cell"]}"/>' for i, (cx, cy) in enumerate(cells))
    k = size/64
    return f'<g transform="translate({x:g} {y:g}) scale({k:g})"><rect width="64" height="64" rx="14" fill="{t["tile"]}"/>{rects}</g>'

# Geometric monoline lowercase. Baseline 60, x-height 28, ascender 14.
def glyph(ch, x):
    h = SW/2
    if ch == "t":
        return [f"M{x+7} 16V60", f"M{x} {28+h}H{x+16}"], 16
    if ch == "a":
        return [f"CIRCLE {x+16} 44.5 12.5", f"M{x+29} 28V60"], 32
    if ch == "k":
        return [f"M{x+3} 14V60", f"M{x+26} 28L{x+8} 45L{x+27} 60"], 27
    if ch == "f":
        return [f"M{x+7} 60V25A10 10 0 0 1 {x+17} 15H{x+21}", f"M{x} {28+h}H{x+18}"], 21
    if ch == "b":
        return [f"M{x+3} 14V60", f"CIRCLE {x+16} 44.5 12.5"], 32
    raise KeyError(ch)

def wordmark(color, x0=0, y0=0, gap=7):
    parts, x = [], x0
    for ch in "taktfab":
        ps, w = glyph(ch, x)
        parts += ps
        x += w + gap
    paths = "".join(
        f'<circle cx="{p.split()[1]}" cy="{p.split()[2]}" r="{p.split()[3]}"/>' if p.startswith("CIRCLE") else f'<path d="{p}"/>'
        for p in parts)
    return f'<g transform="translate({x0 and 0} {y0})" fill="none" stroke="{color}" stroke-width="{SW}" stroke-linecap="butt" stroke-linejoin="round">{paths}</g>', x - gap - x0

def lockup(theme):
    t = THEMES[theme]
    wm, w = wordmark(t["text"], x0=84, y0=-1)
    W = 84 + w + 2
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W:g} 64" width="{W*2:g}" height="128" role="img" aria-label="Taktfab"><title>Taktfab</title>{mark(t)}{wm}</svg>'

def mark_svg(theme):
    t = THEMES[theme]
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64" role="img" aria-label="Taktfab"><title>Taktfab</title>{mark(t)}</svg>'

def social(theme="light"):
    t = THEMES[theme]
    wm, w = wordmark(t["text"], x0=84, y0=-1)
    lw = 84 + w + 2
    k = 2.6
    x = (1280 - lw*k)/2
    bg = "#F3F1EC" if theme == "light" else "#151411"
    sub = "#5F5A52" if theme == "light" else "#8A857B"
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="640" viewBox="0 0 1280 640">'
            f'<rect width="1280" height="640" fill="{bg}"/>'
            f'<g transform="translate({x:g} 200) scale({k})">{mark(t)}{wm}</g>'
            f'<text x="640" y="455" text-anchor="middle" font-family="IBM Plex Sans, Helvetica Neue, Helvetica, Arial, sans-serif" font-size="40" fill="{sub}">Your AI team, on takt.</text>'
            f'</svg>')

out = sys.argv[1]
open(f"{out}/social-preview.svg", "w").write(social())
for th in THEMES:
    open(f"{out}/logo-{th}.svg", "w").write(lockup(th))
    open(f"{out}/mark-{th}.svg", "w").write(mark_svg(th))
