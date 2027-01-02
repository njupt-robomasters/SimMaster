"""Field access, technical work areas and the two glazed team booths."""

from math import cos, pi, sin

from .venue_art import tile_uv
from .venue_mesh import FLOOR, Layer, lift
from .venue_radar import RadarBase


def booth(layer, side, team, pattern):
    # Half ellipse, flat face toward the end stand. Horizontal distances in metres.
    def point(i, offset=0):
        angle = pi*(i/32-.5)
        return side*(22.35-(3.86+offset)*cos(angle)), -side*(5.4+offset)*sin(angle)

    def strip(mat, low, high, offset, uv=None):
        for i in range(32):
            if uv:
                u, v, end, bottom = tile_uv(uv)
                du = (end-u)/8
                start = u+du*(7-i%8)
                tex = (start, v, start+du, bottom)
            else:
                tex = (0, 0, 1, 1)
            layer.wall(mat, point(i+1, offset), point(i, offset), low, high, tex)

    edge, wall = team+'_edge', team+'_wall'
    strip('booth', FLOOR, .57, .01)
    strip('print', .02, .52, .021, pattern)
    strip(edge, FLOOR+.082, FLOOR+.185, .028)
    strip(team, FLOOR+.187, FLOOR+.210, .025)
    strip(team+'_window', .57, 2.66, 0, 'window')
    strip('steel', .55, .61, .04)
    strip('steel', 2.6, 2.77, .035)
    strip('booth', 2.72, 3.02, .27)
    strip(edge, 2.77, 2.95, .283)
    strip(team, 2.952, 2.986, .287)
    strip(edge, .592, .618, .046)
    # The lower strip projects onto the service floor, the upper cove onto the soffit.
    left, top, right, bottom = tile_uv('floor-'+team)
    du = (right-left)/32
    for i in range(32):
        layer.deck('bounce', point(i, 1.97), point(i+1, 1.97), point(i+1, .02), point(i, .02),
                   FLOOR+.005, (left+du*i, top, left+du*(i+1), bottom))
        layer.deck(wall, point(i, -.72), point(i+1, -.72), point(i+1, .268), point(i, .268), 2.709, 'spill')
    for i in range(0, 33, 2):
        layer.box('steel', lift(point(i), 1.6), (.055, 2.14, .055))
        layer.beam(team, lift(point(i, -.043), .622), lift(point(i, -.043), 2.61), .014)
    # Close the D-shaped foundation, floor and projecting canopy with horizontal chords.
    for i in range(32):
        for y, offset, mat in ((.01, .01, 'floor'), (2.72, .27, 'booth'), (3.02, .27, 'steel')):
            a, b = point(i, offset), point(i+1, offset)
            layer.deck(mat, a, b, (side*22.43, b[1]), (side*22.43, a[1]), y)
    layer.box('wall', (side*22.48, 1.18, 0), (.1, 3, 10.96))
    layer.box('booth', (side*22.48, 2.87, 0), (.1, .3, 11.34))
    for i in range(2, 32, 4):
        x, z = point(i)
        layer.beam('booth', (x, 3.025, z), (side*22.41, 3.025, z), .034, .017)
    layer.wall(wall, (side*22.42, -side*5.34), (side*22.42, side*5.34), .31, 2.706, 'wall')
    layer.wall('sign', (side*22.393, -side*2.35), (side*22.393, side*2.35), 1.34, 2.05, 'header')
    for z in (-3.93, -2.86, 2.86, 3.93):
        layer.box(edge, (side*22.39, 1.51, z), (.024, 2.03, .029))
    for z in (-4.6, 4.6):
        layer.box('steel', (side*22.39, 1.19, z), (.16, 2.4, 1.05))
        layer.box(team, (side*22.295, 1.19, z), (.03, 2.35, .89))
        layer.box(edge, (side*22.267, 1.19, z), (.025, 2.33, .054))
    for y in (.57, 2.62):
        layer.box(team, (side*22.36, y, 0), (.08, .055, 8.35))
    # Empty operator desks and monitors follow the arc of the glass.
    for j in range(-3, 4):
        z = 1.21*j
        x = side*(19.32+.101*j*j)
        layer.box('booth', (x, .79, z), (.75, .074, 1.2))
        layer.box('steel', (x, .38, z), (.17, .74, .68))
        layer.box('booth', (x+side*.72, .52, z), (.53, .09, .55))
        layer.box('steel', (x+side*.92, .93, z), (.09, .82, .51))
        layer.box('steel', (x+side*.72, .24, z), (.17, .48, .17))
        layer.box('booth', (x, 1.12, z), (.08, .47, .89))
        layer.box('steel', (x, .86, z), (.07, .11, .08))
        layer.wall('monitor', (x-side*.05, z-side*.41), (x-side*.05, z+side*.41), .93, 1.29, 'monitor')
        layer.box('lamp', (x, 2.678, z), (.18, .038, .97))
        layer.box('rail', (x-side*.38, .815, z), (.021, .019, 1.17))
        # Desk task light, keyboard, mouse and illuminated status keys.
        layer.box('steel', (x+side*.24, .835, z), (.155, .02, .48))
        layer.box('booth', (x+side*.24, .846, z+.39), (.1, .038, .074))
        for offset in (-.047, 0, .047):
            layer.box('rail', (x+side*.24+offset, .846, z), (.009, .004, .412))
        layer.box('booth', (x+side*.05, 1.11, z), (.012, .4, .81))
        layer.wall('monitor', (x+side*.058, z+side*.4), (x+side*.058, z-side*.4), .93, 1.29, 'monitor')
        layer.wall(wall, (x+side*.955, z-.25), (x+side*.955, z+.25), .73, 1.32, 'spill')
        layer.box(edge, (x-side*.052, 1.325, z), (.013, .014, .71))


def entrance(layer, side, team):
    x, z = side*12.3, 12.32
    edge, wash = team+'_edge', team+'_wash'
    for dx in (-2.9, 2.9):
        layer.box('wall', (x+dx, 1.26, z), (.31, 3.16, 2.2))
        step = -.14 if dx > 0 else .14
        bend = .83 if dx > 0 else 1.42
        path = [(dx, FLOOR+.02), (dx, bend), (dx+step, bend+.21), (dx+step, 2.83), (dx+step*3, 3.08)]
        for a, b in zip(path, path[1:]):
            for material, offset, width in ((team, 1.128, .082), (edge, 1.174, .032)):
                layer.beam(material, (x+a[0], a[1], z-offset), (x+b[0], b[1], z-offset), width)
        cx = x+dx
        layer.deck('bounce', (cx-1.57, z-3.6), (cx+1.57, z-3.6), (cx+1.57, z-.94),
                   (cx-1.57, z-.94), FLOOR+.006, 'gate-'+team)
        inside = cx+.168*(1 if dx < 0 else -1)
        layer.wall(wash, (inside, z-1.08), (inside, z+1.06), FLOOR, 2.81, 'spill')
        layer.box(edge, (inside, 1.36, z+.85), (.031, 2.87, .05))
    layer.box('booth', (x, 2.98, z), (6.23, .32, 2.2))
    layer.wall('sign', (x+1.19, z-1.12), (x-1.19, z-1.12), 2.81, 3.14, 'header')
    for left, right in ((x-2.7, x-1.2), (x+1.2, x+2.7)):
        layer.beam(edge, (left, 2.97, z-1.126), (right, 2.97, z-1.126), .033)
    layer.deck(wash, (x+2.7, z+1), (x-2.7, z+1), (x-2.7, z-1.09), (x+2.7, z-1.09), 2.811, 'wall')
    layer.box(edge, (x, 2.783, z-.72), (5.28, .04, .054))
    layer.box('lamp', (x, 2.783, z+.48), (3.31, .04, .081))
    layer.box('booth', (x, .035, z+1.4), (5.73, .71, .62))


def gallery(layer, z, count):
    facing = 1 if z < 0 else -1
    for i in range(count):
        x = (i - (count-1)/2)*1.44
        layer.box('booth', (x, .12, z), (1.42, .88, .84))
        layer.box('steel', (x, .58, z), (1.435, .07, .93))
        layer.box('booth', (x, .865, z), (1.06, .52, .088))
        layer.wall('monitor', (x+facing*.49, z-facing*.05), (x-facing*.49, z-facing*.05), .65, 1.08, 'monitor')
        layer.box('rail', (x, .541, z+facing*.422), (1.38, .023, .029))
        tile = 'judges' if z > 0 and i == count//2 else 'fascia'
        layer.wall('print', (x-facing*.68, z+facing*.425), (x+facing*.68, z+facing*.425), .02, .29, tile)
        layer.box('booth', (x, 1.15, z), (.6, .047, .095))
        layer.box('lamp', (x, 1.126, z-facing*.043), (.58, .018, .042))
        layer.box('booth', (x, .1, z-facing*.99), (.53, .84, .48))
    for i in (-1, 1):
        layer.box('wall', (i*9.8, .13, z), (3.6, .9, .34))
        layer.box('rail', (i*9.8, .55, z+facing*.18), (3.51, .021, .024))
    if z < 0:
        # A three-bank preview wall behind the director's working monitors.
        for i in (-1, 0, 1):
            x = i*2.07
            layer.box('booth', (x, 1.99, z-1.82), (2.06, 1.18, .081))
            layer.wall('monitor', (x-1, z-1.77), (x+1, z-1.77), 1.44, 2.53, 'monitor')
            for dx in (-.83, .83):
                layer.box('steel', (x+dx, .6, z-1.82), (.037, 1.82, .037))


def camera_bridge(layer):
    # The camera bridge is separate from the 2.4 m safety net.
    for x in (-6.8, 6.8):
        layer.box('booth', (x, .88, -9.81), (.25, 2.4, .25))
    for y in (2.08, 2.48):
        for z in (-9.65, -9.97):
            layer.box('steel', (0, y, z), (13.95, .06, .06))
    for i in range(34):
        x = (i-17)*.4
        if i%2 == 0:
            layer.beam('steel', (x, 2.08, -9.97), (x, 2.08, -9.65), .046)
            layer.beam('steel', (x, 2.48, -9.97), (x, 2.48, -9.65), .046)
        layer.beam('steel', (x, 2.08 if i%2 else 2.48, -9.65),
                   (x+.4, 2.48 if i%2 else 2.08, -9.65), .042)
    for x in (-5.1, 0, 5.1):
        layer.box('booth', (x, 2.65, -9.81), (.46, .37, .66))
        layer.box('steel', (x, 2.65, -9.41), (.24, .24, .31))
        layer.box('red', (x, 2.81, -9.5), (.06, .034, .025))


def sidelines():
    ground, gates, cameras = Layer(), Layer(), Layer()
    ground.deck('floor', (-25, 17), (25, 17), (25, -17), (-25, -17), FLOOR)
    layers = {'Venue_Sideline': ground, 'Venue_Sideline_2': gates, 'Venue_Sideline_6': cameras}
    for side, team, pattern in ((1, 'red', 'warm'), (-1, 'blue', 'cool')):
        layer = Layer()
        layers['Venue_Sideline_0' if side == 1 else 'Venue_Sideline_4'] = layer
        booth(layer, side, team, pattern)
        layers['Venue_Radar_0' if side == 1 else 'Venue_Radar_4'] = RadarBase(side).build()
        entrance(gates, side, team)
    gallery(cameras, -11.82, 9)
    gallery(gates, 10.82, 5)
    camera_bridge(cameras)
    return layers
