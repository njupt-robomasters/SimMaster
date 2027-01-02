"""Rasterise the event lettering once. Only the small coverage sheet is needed for later builds."""

import json
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont, PngImagePlugin

from .venue_layout import ART_DIR, FINALS, FLAGS, LINTEL, SEASON

SHEET = ART_DIR / 'lettering.png'
MARKS = {'r': 'gray_1.png', 'stacked': 'gray_2.png', 'word': 'gray_4.png'}


def coverage(path):
    with Image.open(path) as source:
        alpha = source.getchannel('A')
        return alpha.crop(alpha.getbbox())


def load_marks(brand_dir=None):
    with Image.open(SHEET) as image:
        tiles = json.loads(image.info['tiles'])
        masks = {key: image.crop(rect) for key, rect in tiles.items()}
    if brand_dir:
        for key, name in MARKS.items():
            masks[key] = coverage(brand_dir / name)
        crest = brand_dir.parent / '赛徽/高校系列赛 白.png'
        if crest.exists():
            masks['series'] = coverage(crest)
    return masks


def imprint(panel, mask, x, y, width, color=(255, 255, 255), height=None):
    width = round(width)
    h = round(height or width * mask.height / mask.width)
    alpha = mask.resize((width, h), Image.Resampling.LANCZOS)
    panel.paste(color, (round(x-width/2), round(y-h/2), round(x-width/2)+width, round(y-h/2)+h), alpha)


def typeset(font, label):
    # A missing character in a supplied font would otherwise silently print a box.
    missing = bytes(font.getmask(chr(0x10ffff)))
    for ch in label:
        if not ch.isspace() and bytes(font.getmask(ch)) == missing:
            raise ValueError(f'Missing glyph {ch!r} in {font.getname()}')
    x, y, right, bottom = font.getbbox(label)
    ink = Image.new('L', (right-x+4, bottom-y+4))
    ImageDraw.Draw(ink).text((2-x, 2-y), label, fill=255, font=font)
    return ink.crop(ink.getbbox())


def bake_lettering(brand_dir: Path, typeface: Path):
    """Optional source regeneration. Fonts are local inputs, never part of a venue bundle."""
    brush = ImageFont.truetype(str(brand_dir.parent / '字体/演示新手书.otf'), 216)
    body = ImageFont.truetype(str(typeface), 110)
    masks = {key: coverage(brand_dir / name) for key, name in MARKS.items()}
    masks['series'] = coverage(brand_dir.parent / '赛徽/高校系列赛 白.png')
    labels = [LINTEL, FINALS, SEASON, '冠军', '裁判席', '机甲大师', '超级对抗赛', '总决赛', '技术暂停']
    for title, line, last in FLAGS:
        if isinstance(last, tuple):
            labels.extend((title, line, '  '.join(map(str, last))))
        else:
            for char in title:
                masks['brush/' + char] = typeset(brush, char)
            labels.extend((line, last))
    for label in labels:
        masks[label] = typeset(body, label)
    # Pack whole runs to retain the font's spacing and kerning for mixed Chinese and Latin text.
    width = 2048
    tiles = {}
    x = y = row = 0
    for key, mask in sorted(masks.items(), key=lambda item: -item[1].height):
        if mask.width > width:
            raise ValueError(f'Text wider than lettering sheet: {key}')
        if x + mask.width > width:
            x, y, row = 0, y + row, 0
        tiles[key] = (x, y, x+mask.width, y+mask.height)
        x += mask.width
        row = max(row, mask.height)
    sheet = Image.new('L', (width, y + row))
    for key, box in tiles.items():
        sheet.paste(masks[key], box)
    metadata = PngImagePlugin.PngInfo()
    metadata.add_text('tiles', json.dumps(tiles, separators=(',', ':')))
    ART_DIR.mkdir(parents=True, exist_ok=True)
    sheet.save(SHEET, pnginfo=metadata, optimize=True)
