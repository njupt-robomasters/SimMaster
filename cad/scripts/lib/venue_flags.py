"""Ten individually lit satin pennants. Artwork uses the same stations as the hem geometry."""

from math import cos, pi, sin

import numpy as np
from PIL import Image, ImageDraw

from .venue_layout import FLAGS, FLAG_MAP, FLAG_PITCH, FLAG_TILE, FLAG_TIP, FLAG_TOP, FLAG_WIDTH
from .venue_print import imprint


CLOTH = ((202, 11, 45), (23, 87, 209))
GOLD = (212, 141, 60)
WHITE = (249, 244, 225)
W, H = FLAG_TILE


def star(draw, cx, cy, radius, color):
    points = []
    for i in range(10):
        a = (i-2.5)*pi/5
        r = radius if i % 2 == 0 else radius*.43
        points.append((cx+r*cos(a), cy+r*sin(a)))
    draw.polygon(points, color)


def laurels(draw, cx):
    for side in (-1, 1):
        for i in range(18):
            a = i*.084 + .08
            x, y = cx + side*156*sin(a), 191+156*cos(a)
            for sign in (-1, 1):
                def local(dx, dy):
                    return (x+side*(dx*cos(a)+dy*sin(a)), y-dx*sin(a)+dy*cos(a))
                draw.polygon([local(0, 0), local(17, sign*12), local(30, sign*13), local(15, sign*5)], WHITE)


def champion(panel, marks, title, team, wins):
    draw = ImageDraw.Draw(panel)
    cx = W//2
    laurels(draw, cx)
    draw.ellipse((cx-115, 66, cx+115, 296), WHITE)
    draw.ellipse((cx-106, 75, cx+106, 287), outline=GOLD, width=5)
    imprint(panel, marks['r'], cx, 180, 139, (168, 93, 31))
    imprint(panel, marks[title], cx, 409, len(title)*54, WHITE, 52)
    imprint(panel, marks[team], cx, 483, min(len(team)*46, 308), WHITE, 41)
    for i in range(len(wins)):
        x = cx + (i-(len(wins)-1)/2)*75
        star(draw, x, 584, 37, WHITE)
        star(draw, x, 584, 23, (245, 191, 98))
    imprint(panel, marks['  '.join(map(str, wins))], cx, 652, 75*len(wins), WHITE, 29)
    imprint(panel, marks['冠军'], cx, 761, 242, WHITE, 111)


def motto(panel, marks, title, first, second):
    imprint(panel, marks['r'], W/2, 117, 106, WHITE)
    # Stagger the brush lettering above two horizontal lines of body type.
    for char, x, y, width in zip(title, (122, 256, 158, 273), (310, 352, 453, 502), (151, 134, 146, 136)):
        imprint(panel, marks['brush/'+char], x, y, width, WHITE, 151)
    for row, label in enumerate((first, second)):
        imprint(panel, marks[label], W/2, 677+row*94, 283, WHITE, 68)


def fabric(panel, index):
    # Top-mounted wash with five overlapping lobes. The skirt falls into shadow.
    y, x = np.mgrid[:H, :W].astype('f')
    y /= H
    x /= W
    pleat = np.sin(35*x+.9*y+index) + .45*np.cos(63*x-3*y)
    wash = .52 + .39*(1-y) + .13*np.exp(-y*3)*np.cos(10*pi*x+pi)
    wash += .10*np.exp(-((x-.5)/.4)**2) + (.03+.043*y)*pleat
    weave = np.random.default_rng(index).normal(0, 1.8, (H, W))
    pixels = np.asarray(panel) * wash[..., None] + weave[..., None]
    return Image.fromarray(np.uint8(np.clip(pixels, 0, 255)))


def build_flags(output, marks):
    output.mkdir(parents=True, exist_ok=True)
    atlas = Image.new('RGB', (5*W, 2*H))
    for i, (title, first, last) in enumerate(FLAGS):
        gold = isinstance(last, tuple)
        panel = Image.new('RGB', (W, H), GOLD if gold else CLOTH[i//5])
        draw = ImageDraw.Draw(panel)
        for edge in (16, 24):
            draw.line([(edge, 6), (edge, H-158-edge), (W//2, H-edge),
                       (W-edge, H-158-edge), (W-edge, 6)], WHITE, width=3 if edge == 16 else 1)
        for y in range(536, 778, 24):
            draw.line([(20, y-14), (41, y+6)], WHITE, 7)
            draw.line([(W-20, y-14), (W-41, y+6)], WHITE, 7)
        if gold:
            champion(panel, marks, title, first, last)
        else:
            motto(panel, marks, title, first, last)
        imprint(panel, marks['series'], W/2, 1005, 280, WHITE)
        for x in (174, 200, 226):
            star(draw, x, 1165, 9, WHITE)
        atlas.paste(fabric(panel, i), ((i % 5)*W, (i//5)*H))
    atlas.save(output / FLAG_MAP, quality=95, method=6)


def cloth(layer, i, x, z):
    # Close the reverse with a second print facing the seats, without backwards text.
    span = FLAG_TOP - FLAG_TIP
    def point(k, row, reverse):
        t = k/20
        down = row/5
        drop = span - 2.12*abs(t-.5)
        ripple = .036*sin(35*t+.9*down+i) + .012*cos(63*t-3*down)
        depth = z + down*(.104+ripple) + (.012 if reverse else 0)
        return x + (.5-t)*FLAG_WIDTH, FLAG_TOP-down*drop, depth
    for k in range(20):
        for row in range(5):
            corners = [(k, row+1), (k+1, row+1), (k+1, row), (k, row)]
            for reverse in (False, True):
                face = [point(j, r, reverse) for j, r in corners]
                uv = []
                for px, y, _ in face:
                    u = .5+(px-x)/FLAG_WIDTH * (1 if reverse else -1)
                    v = (FLAG_TOP-y)/span
                    uv.append(((i%5*W+6+u*(W-12))/(W*5), (i//5*H+6+v*(H-12))/(2*H)))
                layer.faces['banner'].append((face, uv))
        layer.beam('thread', point(k, 5, False), point(k+1, 5, False), .016)
    for edge in (0, 20):
        for j in range(5):
            layer.beam('thread', point(edge, j, False), point(edge, j+1, False), .016)


def hang_flags(layer):
    for i in range(len(FLAGS)):
        side = 1 if i < 5 else -1
        x, z = side*(5.6 + (i%5)*FLAG_PITCH), 12.4
        cloth(layer, i, x, z)
        layer.box('steel', (x, FLAG_TOP+.05, z), (2.66, .10, .11))
        layer.box('steel', (x, FLAG_TOP+.25, z-.14), (2.51, .07, .28))
        for dx in (-1, 1):
            layer.box('steel', (x+dx, FLAG_TOP+.15, z), (.042, .17, .042))
            layer.beam('steel', (x+dx, FLAG_TOP+.05, z), (x+dx, 17.32, 10), .045)
        for j in range(5):
            lamp = 'spot' if isinstance(FLAGS[i][2], tuple) else ('red' if side > 0 else 'blue')
            layer.box('booth', (x+(j-2)*.54, FLAG_TOP+.21, z-.36), (.214, .18, .20))
            layer.box(lamp if j%2 == 0 else 'lamp', (x+(j-2)*.54, FLAG_TOP+.11, z-.36), (.15, .03, .15))
