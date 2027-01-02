"""Procedural print and LED artwork with team-supplied RoboMaster marks. Coordinates within each design are in pixels."""

from math import cos, radians, sin
from pathlib import Path
import shutil

import numpy as np
from PIL import Image, ImageDraw


ATLAS = 'tournament.webp'
SEATS = 'seats.webp'
SIZE = 2048
# Pixel gutters keep high contrast edges out of adjacent mip footprints.
TILES = {
    'display': (8, 8, 1016, 616),
    'medallion': (1032, 8, 2040, 1016),
    'ribbon': (8, 640, 1016, 832),
    'header': (8, 856, 1016, 1016),
    'red': (8, 1032, 328, 2040),
    'gold': (348, 1032, 668, 2040),
    'blue': (688, 1032, 1008, 2040),
    'warm': (1032, 1032, 2040, 1280),
    'cool': (1032, 1296, 2040, 1544),
    'fascia': (1032, 1560, 2040, 1744),
    'monitor': (1032, 1760, 2040, 2040),
}
IVORY = (253, 231, 176)
BRASS = (222, 141, 55)
ICE = (170, 209, 255)
RED = (241, 32, 56)
BLUE = (30, 119, 253)
INK = (10, 12, 39)


def tile_uv(tile):
    left, top, right, bottom = TILES[tile]
    return ((left + 1) / SIZE, (top + 1) / SIZE, (right - 1) / SIZE, (bottom - 1) / SIZE)


# Six-unit capitals, slanted in the direction of travel.
STROKES = {
    'S': ['605000033363665606'], 'I': ['3036'],
    'A': ['060110506166', '0363'],
    'F': ['060060', '0353'], 'N': ['06006660'],
    'L': ['000666'], 'V': ['0004366460'], '2': ['0050616253030666'],
    '0': ['105061655616050110'], '7': ['006026'],
}


def lettering(draw, word, x, y, scale, color):
    x -= (len(word) * 9 - 3) * scale / 2
    width = max(1, round(1.27 * scale))
    for letter in word:
        for stroke in STROKES[letter]:
            points = [(x + (int(a) - .18 * int(b)) * scale, y + int(b) * scale)
                      for a, b in zip(stroke[::2], stroke[1::2])]
            draw.line(points, color, width=width, joint='curve')
        x += 9 * scale


def mark(panel, mask, x, y, width, color=IVORY):
    height = round(width*mask.height/mask.width)
    mask = mask.resize((width, height), Image.Resampling.LANCZOS)
    position = (round(x-width/2), round(y-height/2))
    panel.paste(Image.new('RGB', mask.size, color), position, mask)


def gradient(w, h, left, right):
    v, u = np.mgrid[0:h, 0:w]
    mix = np.clip(.84 * u / w + .16 * v / h, 0, 1)[..., None]
    return Image.fromarray(np.uint8((1 - mix) * left + mix * right))


def dial(draw, x, y, r):
    for i in range(120):
        a = radians(i * 3)
        length = 18 if i % 5 == 0 else 6
        draw.line([(x + cos(a)*s, y + sin(a)*s) for s in (r - length, r)], IVORY, 3)
    for a in range(0, 360, 60):
        for i, color in enumerate((BRASS, ICE, RED if a < 180 else BLUE)):
            radius = r + 7 + i * 9
            draw.arc((x-radius, y-radius, x+radius, y+radius), a+2+i*4, a+47+i*4, color, 4 if i < 2 else 8)


def display(w, h, underside, marks):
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
    if underside:
        dial(draw, cx, cy, 435)
        mark(panel, marks['stacked'], cx, cy-32, 628)
        lettering(draw, '2027', cx, cy+265, 6, ICE)
    else:
        for flip, color in ((1, RED), (-1, BLUE)):
            for i in range(5):
                x0 = 30 + i*26
                draw.line([(cx+flip*(x0-cx), 54), (cx+flip*(x0+110-cx), cy),
                           (cx+flip*(x0-cx), h-54)], color, width=16 if i == 0 else 4)
        draw.rounded_rectangle((12, 12, w-12, h-12), 46, outline=ICE, width=5)
        dial(draw, cx, cy-43, 202)
        mark(panel, marks['r'], cx, cy-45, 288)
        mark(panel, marks['word'], cx, h-69, 632)
        lettering(draw, 'VS', 108, cy-17, 5, IVORY)
        lettering(draw, 'VS', w-108, cy-17, 5, IVORY)
    return panel


def pennant(w, h, team, marks):
    color = {'red': RED, 'blue': BLUE, 'gold': BRASS}[team]
    panel = gradient(w, h, color, np.array(color)*.48)
    draw = ImageDraw.Draw(panel)
    cx = w//2
    for i in (8, 18):
        draw.line([(i, 4), (i, h-136-i), (cx, h-i-2), (w-i, h-136-i), (w-i, 4)], IVORY, 3)
    for i in range(5):
        y = 366+i*27
        draw.line([(18,y), (56,y+28)], IVORY, 6)
        draw.line([(w-18,y), (w-56,y+28)], IVORY, 6)
    draw.ellipse((54, 58, w-54, 270), outline=IVORY, width=4)
    mark(panel, marks['r'], cx, 164, 147, (246, 245, 228))
    lettering(draw, '2027', cx, 333, 6, IVORY)
    mark(panel, marks['stacked'], cx, 503, 179)
    for i in range(3):
        y = 604+i*36
        draw.line([(54, y), (cx, y+54), (w-54, y)], IVORY, 13)
    lettering(draw, 'FINALS', cx, h-215, 4.6, IVORY)
    return panel


def strip(w, h, name, marks):
    if name in ('warm', 'cool'):
        color = (251, 115, 76) if name == 'warm' else (50, 201, 255)
        panel = gradient(w, h, INK, np.array(color)*.22)
        draw = ImageDraw.Draw(panel)
        for i in range(6):
            y = 32 + i*28
            dx = 290 + 32*i
            draw.line([(0,y), (dx,y), (dx+44,y+44), (dx+270,y+44), (dx+314,y), (w,y)], color, width=6)
            draw.ellipse((dx-7,y-7,dx+7,y+7),fill=IVORY)
        return panel
    panel = gradient(w, h, (35, 31, 87), (28, 37, 94))
    draw = ImageDraw.Draw(panel)
    if name == 'monitor':
        for i in range(8):
            x = 15+124*i
            draw.rectangle((x, 18, x+110, 260), outline=ICE, width=3)
            for j in range(6):
                draw.rectangle((x+10, 40+32*j, x+42+(i*j*13)%52, 52+32*j), ICE if i%2 else BRASS)
        return panel
    if name == 'header':
        panel.paste(INK, (0, 0, w, h))
    for i in range(4):
        x = 36 + i*23
        draw.line([(x+60, 0), (x, h)], RED, width=13)
        draw.line([(w-x, 0), (w-x-60, h)], BLUE, width=13)
    if name == 'fascia':
        mark(panel, marks['word'], 390, h/2, 405)
        lettering(draw, 'FINALS', 723, h/2-13, 4, IVORY)
    else:
        mark(panel, marks['r'], 219, h/2, 92)
        mark(panel, marks['word'], 566, h/2, 527)
    return panel


def build_atlas(output, brand_dir):
    # Only the coverage masks enter the atlas. The source library stays offline.
    marks = {}
    for name, number in [('r', 1), ('stacked', 2), ('word', 4)]:
        with Image.open(brand_dir / f'gray_{number}.png') as source:
            marks[name] = source.getchannel('A')
    atlas = Image.new('RGB', (SIZE, SIZE), INK)
    for name, (x0, y0, x1, y1) in TILES.items():
        w, h = x1-x0, y1-y0
        if name in ('display', 'medallion'):
            art = display(w, h, name == 'medallion', marks)
        elif name in ('red', 'blue', 'gold'):
            art = pennant(w, h, name, marks)
        else:
            art = strip(w, h, name, marks)
        atlas.paste(art, (x0, y0))
    atlas.save(output / ATLAS, quality=93, method=6)


def build_art(output, brand_dir):
    if brand_dir is not None:
        build_atlas(output, brand_dir)
    else:
        source = Path(__file__).resolve().parents[3] / 'assets/environments/default_studio' / ATLAS
        if not source.is_file():
            raise FileNotFoundError(f'Missing {source}. Use --brand-dir to regenerate the tournament atlas.')
        if (output / ATLAS).resolve() != source:
            shutil.copyfile(source, output / ATLAS)

    # Tile one row of eight pressed seat backs across each stepped bank.
    seats = Image.new('RGB', (1024, 128), (18, 14, 24))
    draw = ImageDraw.Draw(seats)
    for i in range(8):
        x = 128*i
        red = (202, 190, 213, 195)[i % 4]
        draw.rounded_rectangle((x+6, 5, x+121, 102), 18, (red-7, 82, 94))
        draw.rounded_rectangle((x+11, 12, x+116, 98), 14, (red-30, 50, 66))
        draw.rounded_rectangle((x+4, 103, x+123, 123), 6, (red-63, 42, 53))
        draw.rectangle((x+58, 11, x+69, 17), (224, 204, 178))
    seats.save(output / SEATS, quality=91, method=6)
