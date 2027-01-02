"""Suspended production steel, domed long-span grid, centre cube and banners."""

from math import cos, pi, sin, tau

from .venue_screens import FACES
from .venue_bowl import rim
from .venue_flags import hang_flags
from .venue_mesh import Layer, lift


def dome(layer):
    # Subdivide the perimeter in proportion to bay lengths. Cross-brace each ring to the next.
    boundary = rim(20)
    stations = []
    for side, a in enumerate(boundary):
        b = boundary[(side+1) % 8]
        n = (8, 5, 12, 5)[side % 4]
        stations.extend(tuple(u + (v-u)*j/n for u, v in zip(a, b)) for j in range(n))
    inner = None
    for k in range(1, 7):
        radius = k/6
        y = 27 - 6*radius**2
        loop = [(x*radius, y, z*radius) for x, z in stations]
        for i, p in enumerate(loop):
            q = loop[i-1]
            layer.beam('steel', p, q, .16, .28)
            if inner:
                layer.beam('steel', p, inner[i], .12, .21)
                layer.beam('steel', q, inner[i], .095)
                layer.quad('wall', *[(x,h+.26,z) for x,h,z in (p,q,inner[i-1],inner[i])])
                # Raised seams sit on the outside skin. A camera above the dome
                # should see the panel joints even when the rig is fully occluded.
                a, b, c = ((x, h+.29, z) for x, h, z in (p, q, inner[i]))
                layer.beam('seam', a, b, .075, .055)
                layer.beam('seam', a, c, .065, .055)
        inner = loop
    # Close both the crown and the small offset between roof and wall tops.
    for i, p in enumerate(stations):
        q = stations[i-1]
        layer.wall('wall', p, q, 20.98, 21.27)
    layer.deck('wall', (-8, -7), (8, -7), (8, 7), (-8, 7), 27.0933)
    for i in range(-8, 9):
        layer.box('seam', (i, 27.119, 0), (.048, .05, 14))
    for j in range(-3, 4):
        layer.box('steel', (0, 27.109, 2*j), (16, .03, .064))
    for x in (-3, 0, 3):
        layer.beam('steel', (x, 26.8, -6), (x, 26.8, 6), .17)
    for z in (-3, 0, 3):
        layer.beam('steel', (-7.4, 26.8, z), (7.4, 26.8, z), .17)
    for i in range(72):
        a, b = tau*i/72, tau*(i+1)/72
        p, q = (29*cos(a), 23*sin(a)), (29*cos(b), 23*sin(b))
        layer.beam('steel', lift(p, 19.3), lift(q, 19.3), .32, .45)
        if i%3 == 0:
            layer.beam('steel', lift(p, 19.4), lift(p, 23.6), .084)
        if i%3 == 1:
            for j in (-1, 0, 1):
                x, z = 29*cos(a+j*.017), 23*sin(a+j*.017)
                layer.box('lamp', (x, 19.035, z), (.36, .094, .32))


def truss(layer, a, b, y, steps, width=.58):
    """Box truss with paired top/bottom chords and a folded diagonal web."""
    dx, dz = (b[0]-a[0])/steps, (b[1]-a[1])/steps
    across = (0, width/2) if dx else (width/2, 0)
    def at(i, side, h):
        return (a[0]+dx*i+side*across[0], h, a[1]+dz*i+side*across[1])
    for side in (-1, 1):
        for h in (y, y+width):
            layer.beam('steel', at(0, side, h), at(steps, side, h), .08)
        for i in range(steps):
            layer.beam('steel', at(i, side, y+(i%2)*width), at(i+1, side, y+((i+1)%2)*width), .057)
    for i in range(0, steps+1, 2):
        layer.beam('steel', at(i, -1, y), at(i, 1, y), .056)


def grid(layer):
    for side in (-1, 1):
        for z in (-6, 0, 6):
            truss(layer, (side*5.56, z), (side*16, z), 9.31, 14)
        # Leave all four video faces clear. Two brackets on the lower rim carry the centre pair.
        for dx in (-.46, .46):
            layer.beam('steel', (dx, 8.88, side*4.09), (dx, 8.88, side*6), .056)
        for x in (6, 12):
            for z in (-1, 1):
                truss(layer, (side*x, z*4.59), (side*x, z*7.28), 9.94, 4)
            truss(layer, (side*x, -10), (side*x, 10), 16.7, 20)
            # Suspend the central chord at the returns, outside the side screen sightlines.
            for z in (-6, 6):
                layer.beam('steel', (side*x, 9.88, z), (side*x, 16.73, z), .031)
        truss(layer, (-24, side*10), (24, side*10), 16.72, 40, .88)
        for x in (-22, -14, -6, 6, 14, 22):
            layer.beam('steel', (x, 17.58, side*10), (x, 24.6, side*10), .085)
        for x in (-12, -6, 6, 12):
            # Outside the video faces, diverge towards the gaps between fabric panels.
            anchor = (12.94 if abs(x) == 12 else 7.07) * (1 if x > 0 else -1)
            for offset in (-.12, .12):
                layer.beam('steel', (x+offset, 10.2, side*6), (anchor+offset, 17.1, side*10), .025)
    # Optical centres and panel size match the HDR probe at the field origin.
    for x in (-12, -6, 0, 6, 12):
        for z in (-6, 0, 6):
            if x == z == 0:
                # The bottom screen covers the centre of the rig.
                continue
            height = .09 if x == 0 else .45
            layer.box('booth', (x, 8.846+height/2, z), (1.36, height, .58))
            layer.deck('lamp', (x-.59,z-.205), (x+.59,z-.205), (x+.59,z+.205), (x-.59,z+.205), 8.83)
            if x == 0:
                continue
            for sign in (-1, 1):
                for offset in (1.24, 1.92):
                    cx = x + sign*offset
                    if abs(cx) < 5.56:
                        continue
                    layer.box('steel', (cx, 9.09, z), (.37, .46, .35))
                    layer.box('rail' if offset > 1.5 else 'spot', (cx, 8.84, z), (.245, .05, .245))


def ribbon(layer, radius, bottom, top, mat):
    for i in range(64):
        a, b = tau*i/64, tau*(i+1)/64
        # Four repeats of a complete 0–1 feed, read left to right from outside.
        start = (7-i) % 16
        uv = (start/16, 0, (start+1)/16, 1)
        layer.wall(mat, (radius*cos(b), radius*sin(b)), (radius*cos(a), radius*sin(a)), bottom, top, uv)


def scoreboard():
    layer = Layer()
    # The four screens taper towards the playing floor, leaving dark corner reveals.
    for i in range(4):
        a = i*pi/2
        def local(x, y, z):
            return (x*cos(a)+z*sin(a), y, z*cos(a)-x*sin(a))
        layer.quad(FACES[i], local(-4.06, 9.05, 4.14), local(4.06, 9.05, 4.14),
                   local(4.32, 13.38, 4.4), local(-4.32, 13.38, 4.4))
        for y, half in ((9.012, 4.135), (13.425, 4.407)):
            layer.beam('rail', local(-half+.08, y, half+.046), local(half-.08, y, half+.046), .037)
        for end in (-1, 1):
            layer.beam('rail', local(4.088*end, 9.06, 4.16), local(4.346*end, 13.36, 4.43), .043)
        layer.beam('steel', local(4.11, 8.91, 4.11), local(4.39, 13.55, 4.39), .18)
        for y, half in ((8.94, 4.14), (13.49, 4.4)):
            layer.beam('booth', local(-half, y, half), local(half, y, half), .18)
        for j in range(-4, 5):
            p = local(j*.88, 8.785, 4)
            layer.box('booth', p, (.3,.24,.3))
            layer.box('spot' if j%2 else 'lamp', local(j*.88, 8.646, 4), (.175,.04,.175))
        for offset in (-3.7, 3.7):
            layer.beam('steel', local(offset, 13.44, 4), local(offset, 26.82, 4), .038)
        layer.beam('steel', local(0, 14.2, 0), local(0, 14.2, 6.35), .22)
        layer.beam('steel', local(0, 13.55, 4.28), local(0, 14.19, 6.35), .14)
    layer.box('wall', (0, 11.18, 0), (8.21, 4.55, 8.21))
    layer.deck('underside', (4,4), (-4,4), (-4,-4), (4,-4), 8.875)
    ribbon(layer, 6.30, 14.06, 15.36, 'wall')
    ribbon(layer, 6.36, 14.06, 15.36, 'upper-ring')
    ribbon(layer, 6.37, 14.01, 14.065, 'rail')
    ribbon(layer, 6.37, 15.36, 15.45, 'steel')
    for i in range(16):
        angle = tau*i/16
        p = (6.32*cos(angle), 6.32*sin(angle))
        layer.beam('steel', lift(p, 14.04), lift(p, 26.62), .038)
    return layer


def overhead():
    flags = Layer()
    hang_flags(flags)
    ceiling = Layer()
    dome(ceiling)
    grid(ceiling)
    return {'Venue_Overhead_Ceiling': ceiling, 'Venue_Overhead_Scoreboard': scoreboard(),
            'Venue_Overhead_Flags': flags}
