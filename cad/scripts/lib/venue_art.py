"""Procedural print and LED artwork with team-supplied RoboMaster marks. Coordinates within each design are in pixels."""

import numpy as np
from PIL import Image, ImageDraw

from .venue_flags import build_flags
from .venue_layout import FINALS, FLOOR_LIGHT, LINTEL, SEASON, TEAMS
from .venue_print import imprint


ATLAS = 'tournament.webp'
SEATS = 'seats.webp'
WIDTH, HEIGHT = 2048, 1216
# Pixel gutters keep high contrast edges out of adjacent mip footprints.
TILES = {
    'header': (8, 8, 1016, 168),
    'lintel': (8, 188, 2039, 348),
    'floor-red': (8, 366, 238, 528),
    'floor-blue': (254, 366, 512, 528),
    'gate-red': (8, 544, 238, 712),
    'gate-blue': (254, 544, 512, 712),
    'wall': (8, 728, 512, 1196),
    'spill': (528, 366, 1016, 692),
    'window': (528, 708, 1016, 1032),
    'judges': (528, 1048, 1016, 1196),
    'warm': (1032, 366, 2040, 518),
    'cool': (1032, 534, 2040, 686),
    'fascia': (1032, 716, 2040, 900),
    'monitor': (1032, 916, 2040, 1196),
}
IVORY = (253, 231, 176)
BRASS = (222, 141, 55)
ICE = (170, 209, 255)
RED = (241, 32, 56)
BLUE = (30, 119, 253)
INK = (10, 12, 39)


def tile_uv(tile):
    left, top, right, bottom = TILES[tile]
    return ((left + 1) / WIDTH, (top + 1) / HEIGHT, (right - 1) / WIDTH, (bottom - 1) / HEIGHT)


def gradient(w, h, left, right):
    v, u = np.mgrid[0:h, 0:w]
    mix = np.clip(.84 * u / w + .16 * v / h, 0, 1)[..., None]
    return Image.fromarray(np.uint8((1 - mix) * left + mix * right))


def illumination(w, h, name):
    y, x = np.mgrid[:h, :w].astype('f')
    x = 2*x/(w-1)-1
    y /= h-1
    if name == 'wall':
        # Diffusion panel with a hot cove overhead and a soft scallop between fixtures.
        lobe = np.cos(3.5*np.pi*x)**2 * np.exp(-4*y)
        light = .4+.45*(1-y)+.16*lobe+.09*np.exp(-80*(y-.89)**2)
    elif name == 'window':
        light = .08+.53*np.exp(-y*13)+.32*np.exp(-22*(1-y))+.11*np.cos(5*x)**12
    elif name == 'spill':
        light = .72*np.exp(-3.8*y)
    else:
        # Paint the neutral surround and incident team light together. They must match where
        # the pool fades out, even when the other two colour channels are nearly dark.
        patch, team = name.split('-')
        if patch == 'floor':
            light = .53*np.exp(-6.4*y) * np.minimum(1, 9*(1-np.abs(x)))
        else:
            light = .78*np.exp(-5*y) * (1-x*x)**4 * np.minimum(1, 16*y)
        plate = FLOOR_LIGHT + light[..., None]*TEAMS[team]['wall']
        encoded = np.where(plate < .0031308, 12.92*plate, 1.055*plate**(1/2.4)-.055)
        return Image.fromarray(np.rint(encoded*255).astype('uint8'))
    return Image.fromarray(np.uint8(255*np.clip(light, 0, 1))).convert('RGB')


def finals_band(w, h, marks):
    panel = gradient(w, h, (61, 56, 111), (53, 46, 93))
    draw = ImageDraw.Draw(panel)
    imprint(panel, marks['word'], .308*w, .5*h, .526*w, height=.35*h)
    imprint(panel, marks[SEASON], .652*w, .5*h, .131*w, height=.35*h)
    draw.polygon([(.75*w, .249*h), (.97*w, .249*h), (.956*w, .75*h), (.736*w, .75*h)], (247, 101, 20))
    imprint(panel, marks[FINALS], .854*w, .50*h, .192*w, height=.292*h)
    return panel


def strip(w, h, name, marks):
    if name in ('wall', 'window', 'spill') or name.startswith(('floor-', 'gate-')):
        return illumination(w, h, name)
    if name == 'fascia':
        return finals_band(w, h, marks)
    if name in ('lintel', 'judges'):
        panel = Image.new('RGB', (w, h), (15, 17, 27))
        imprint(panel, marks[LINTEL if name == 'lintel' else '裁判席'], w/2, h/2,
                w*(.929 if name == 'lintel' else .57), height=h*.64)
        return panel
    if name in ('warm', 'cool'):
        color = (251, 115, 76) if name == 'warm' else (50, 201, 255)
        panel = gradient(w, h, INK, np.array(color)*.22)
        draw = ImageDraw.Draw(panel)
        for i in range(6):
            y = 14 + i*18
            dx = 290 + 32*i
            draw.line([(0,y), (dx,y), (dx+44,y+30), (dx+270,y+30), (dx+314,y), (w,y)], color, width=4)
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
    imprint(panel, marks['r'], 219, h/2, 92)
    imprint(panel, marks['word'], 566, h/2, 527)
    return panel


def build_atlas(output, marks):
    atlas = Image.new('RGB', (WIDTH, HEIGHT), INK)
    for name, (x0, y0, x1, y1) in TILES.items():
        w, h = x1-x0, y1-y0
        art = strip(w, h, name, marks)
        atlas.paste(art, (x0, y0))
    atlas.save(output / ATLAS, quality=93, method=6)


def build_art(output, marks):
    build_flags(output, marks)
    build_atlas(output, marks)

    # Tile one row of eight pressed seat backs across each stepped bank.
    seats = Image.new('RGB', (1024, 128), (18, 14, 24))
    draw = ImageDraw.Draw(seats)
    for i in range(8):
        x = 128*i
        red = (202, 190, 213, 195)[i % 4]
        draw.rounded_rectangle((x+6, 5, x+121, 102), 18, (red-7, 82, 94))
        draw.rounded_rectangle((x+11, 12, x+116, 98), 14, (red-29, 57, 73))
        draw.rounded_rectangle((x+4, 103, x+123, 123), 6, (red-63, 42, 53))
        draw.rectangle((x+58, 11, x+69, 17), (224, 204, 178))
    seats.save(output / SEATS, quality=91, method=6)
