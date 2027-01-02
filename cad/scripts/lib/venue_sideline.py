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

    strip('booth', FLOOR, .57, .01)
    strip('print', .02, .52, .021, pattern)
    strip(team, FLOOR+.08, FLOOR+.16, .028)
    strip('rail', FLOOR+.17, FLOOR+.198, .025)
    strip('glass', .57, 2.66, 0)
    strip('steel', .55, .61, .04)
    strip('steel', 2.6, 2.77, .035)
    strip('booth', 2.72, 3.02, .27)
    strip(team, 2.77, 2.95, .283)
    strip('rail', 2.95, 2.986, .287)
    for i in range(0, 33, 2):
        layer.box('steel', lift(point(i), 1.6), (.086, 2.14, .086))
    # Close the D-shaped foundation, floor and projecting canopy with horizontal chords.
    for i in range(32):
        for y, edge, mat in ((.01, .01, 'floor'), (2.72, .27, 'booth'), (3.02, .27, 'steel')):
            a, b = point(i, edge), point(i+1, edge)
            layer.deck(mat, a, b, (side*22.43, b[1]), (side*22.43, a[1]), y)
    layer.box('wall', (side*22.48, 1.18, 0), (.1, 3, 10.96))
    layer.box('booth', (side*22.48, 2.87, 0), (.1, .3, 11.34))
    for i in range(2, 32, 4):
        x, z = point(i)
        layer.beam('booth', (x, 3.025, z), (side*22.41, 3.025, z), .034, .017)
    layer.wall('print', (side*22.42, -side*3), (side*22.42, side*3), 1.24, 2.32, 'header')
    for z in (-4.6, 4.6):
        layer.box('steel', (side*22.39, 1.19, z), (.16, 2.4, 1.05))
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
        layer.box('rail', (x, 2.705, z), (.14, .038, .97))


def entrance(layer, side, team):
    x, z = side*12.3, 12.32
    for dx in (-2.9, 2.9):
        layer.box('wall', (x+dx, 1.26, z), (.31, 3.16, 2.2))
        layer.box(team, (x+dx, 1.53, z-1.12), (.033, 2.42, .032))
    layer.box('booth', (x, 2.98, z), (6.23, .32, 2.2))
    layer.wall('print', (x+2.9, z-1.12), (x-2.9, z-1.12), 2.79, 3.18, 'header')
    layer.box('rail', (x, 2.802, z-.72), (5.28, .04, .054))
    layer.box('booth', (x, .035, z+1.4), (5.73, .71, .62))


def gallery(layer, z, count):
    facing = 1 if z < 0 else -1
    for i in range(count):
        x = (i - (count-1)/2)*1.44
        layer.box('booth', (x, .12, z), (1.42, .88, .84))
        layer.box('steel', (x, .58, z), (1.435, .07, .93))
        layer.box('booth', (x, .865, z), (1.06, .52, .088))
        layer.wall('monitor', (x-.49, z-facing*.05), (x+.49, z-facing*.05), .65, 1.08, 'monitor')
        layer.box('booth', (x, .1, z-facing*.99), (.53, .84, .48))
    for i in (-1, 1):
        layer.box('wall', (i*9.8, .13, z), (3.6, .9, .34))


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
