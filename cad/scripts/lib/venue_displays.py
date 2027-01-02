"""Default static feeds in sRGB. The isolated camera sheet breaks the live display feedback loop."""

from math import cos, radians, sin

import numpy as np
from PIL import Image, ImageDraw, ImageOps

from .venue_art import BLUE, BRASS, ICE, INK, IVORY, RED, gradient
from .venue_layout import ART_DIR, FINALS, SEASON
from .venue_print import imprint


def dial(draw, x, y, r):
    for i in range(120):
        a = radians(i * 3)
        length = 18 if i % 5 == 0 else 6
        draw.line([(x + cos(a)*s, y + sin(a)*s) for s in (r - length, r)], IVORY, 3)
    for a in range(0, 360, 60):
        for i, color in enumerate((BRASS, ICE, RED if a < 180 else BLUE)):
            radius = r + 7 + i * 9
            draw.arc((x-radius, y-radius, x+radius, y+radius), a+2+i*4, a+47+i*4, color, 4 if i < 2 else 8)


def seal(marks):
    w = h = 1024
    v, u = np.mgrid[0:h, 0:w]
    x, y = u - w/2, v - h/2
    r = np.hypot(x, y) / h
    a = np.arctan2(y, x)
    # Offset light trails around the centre seal, with a quiet dark text field.
    fire = np.exp(-((r - .41 - .034*np.sin(a*3)) / .093)**2)
    streaks = np.maximum(0, np.cos(65*r - 3*a))**9
    mask = (fire * (.48 + .48 * streaks) + .18*np.exp(-(r/.3)**2))[..., None]
    t = (.5 + .48*np.cos(a+.4))[..., None]
    pixels = INK + mask * (t * BLUE + (1-t) * RED)
    panel = Image.fromarray(np.uint8(np.clip(pixels, 0, 255)))
    draw = ImageDraw.Draw(panel)
    cx, cy = w//2, h//2
    dial(draw, cx, cy, 435)
    imprint(panel, marks['stacked'], cx, cy-32, 628)
    imprint(panel, marks[SEASON], cx, cy+271, 195, ICE)
    return panel


def finals(marks):
    w, h = 1536, 800
    y, x = np.mgrid[:h, :w].astype('f')
    x = (x-w/2)/(w/2)
    y = (y-h/2)/(h/2)
    # Two fan-shaped beams meet behind the event mark. Stagger their fine highlights.
    pixels = np.full((h, w, 3), (31, 23, 87), dtype='f')
    for sign, color in ((-1, (235, 44, 25)), (1, (10, 126, 230))):
        angle = np.arctan2(y+.17, .98+sign*x)
        rays = np.maximum(0, np.cos(32*angle+3*x))**16
        weight = np.exp(-((x-sign*.92)/.64)**2)
        energy = weight*(.45+.48*np.exp(-2*y*y)+.31*rays)
        pixels += energy[..., None]*color
    pixels += np.exp(-3.8*x*x-5.8*(y+.38)**2)[..., None]*(71, 40, 36)
    for i in range(7):
        line = y-.58+.09*i-.72*x*x
        pixels += np.exp(-abs(line)*57)[..., None]*(36, 23, 48)
    panel = Image.fromarray(np.uint8(np.clip(pixels, 0, 255)))
    draw = ImageDraw.Draw(panel)
    for side in (-1, 1):
        for i in range(4):
            shift = 768 + (723-i*27)*side
            draw.line([(shift, 80), (shift-92*side, 440), (shift, 715)],
                      IVORY if i == 0 else ICE, width=13 if i == 0 else 3)
    draw.polygon([(36, 0), (w-36, 0), (w, 36), (w, h-75), (w-75, h), (75, h), (0, h-75), (0, 36)],
                 outline=ICE, width=9)
    imprint(panel, marks['r'], 768, 210, 305, IVORY)
    imprint(panel, marks['word'], 669, 409, 711)
    imprint(panel, marks[SEASON], 1141, 408, 162, height=54)
    draw.polygon([(296, 494), (1266, 494), (1228, 624), (258, 624)], (22, 22, 79))
    imprint(panel, marks['机甲大师'], 515, 559, 322, height=73)
    imprint(panel, marks['超级对抗赛'], 899, 559, 401, height=73)
    imprint(panel, marks['总决赛'], 768, 698, 184, IVORY, 55)
    for a, b in ((358, 627), (911, 1180)):
        draw.line((a, 696, b, 696), BRASS, width=5)
    return panel


def monitors(marks, red):
    panel = gradient(1152, 576, (15, 17, 42), (45, 50, 80))
    draw = ImageDraw.Draw(panel)
    order = (0, 2, 4, 3, 1, 5) if red else (3, 1, 5, 0, 2, 4)
    with Image.open(ART_DIR / 'cameras.webp') as sheet:
        for i, view in enumerate(order):
            x, y = 9+i%3*380, 10+i//3*236
            sx, sy = view%2*512, view//2*288
            picture = sheet.crop((sx, sy, sx+512, sy+288))
            panel.paste(ImageOps.fit(picture, (372, 213)), (x, y))
            draw.rectangle((x, y, x+372, y+213), outline=ICE, width=2)
            draw.rectangle((x, y+216, x+372, y+226), RED if view in (0, 2, 4) else BLUE)
    imprint(panel, marks['word'], 232, 523, 368)
    imprint(panel, marks[SEASON], 489, 523, 92)
    imprint(panel, marks[FINALS], 946, 523, 286, IVORY)
    return panel


def ribbon(marks, ring):
    h = 134 if ring else 128
    panel = gradient(1024, h, (45, 40, 157), (89, 61, 201) if ring else (65, 41, 129))
    draw = ImageDraw.Draw(panel)
    for side, color in ((-1, RED), (1, BLUE)):
        for i in range(4):
            edge = 512+side*(397+i*31)
            draw.line((edge-45, 0, edge+12, h), color, width=27-i*4)
    if ring:
        imprint(panel, marks['word'], 450, h/2, 517)
        imprint(panel, marks[SEASON], 791, h/2, 123, height=46)
    else:
        imprint(panel, marks['r'], 253, h/2, 103)
        imprint(panel, marks[FINALS], 613, h/2, 484, height=55)
    return panel


def render_design(design, marks):
    return {
        'finals': lambda: finals(marks),
        'red-monitor': lambda: monitors(marks, True),
        'blue-monitor': lambda: monitors(marks, False),
        'ring': lambda: ribbon(marks, True),
        'seal': lambda: seal(marks),
        'concourse': lambda: ribbon(marks, False),
    }[design]()
