"""Bind static video sources to the authored UVs, including on a packed Meshopt venue."""

import io
import json
import re
import struct
from pathlib import Path

from PIL import Image, ImageOps

from .gltf_mesh import write_glb
from .venue_displays import render_design
from .venue_layout import ART_DIR, VENUE_ID
from .venue_print import load_marks


DEFAULT_CONFIG = ART_DIR / 'screens.json'
# Viewed from the production desk looking along local +Z. +X is the red end, on the left.
FACES = ('main-back', 'main-left', 'main-front', 'main-right')
SCREENS = (*FACES, 'end-left', 'end-right', 'upper-ring', 'underside', 'balcony')


def render_source(source, folder, marks):
    size = tuple(source['size'])
    if len(size) != 2 or any(type(n) is not int or not 0 < n <= 4096 for n in size):
        raise ValueError(f'Invalid screen pixel size: {size}')
    if source.get('image'):
        with Image.open(folder / source['image']) as raw:
            frame = ImageOps.exif_transpose(raw).convert('RGBA')
            panel = Image.new('RGB', frame.size, (5, 6, 12))
            panel.paste(frame, mask=frame.getchannel('A'))
    else:
        panel = render_design(source['design'], marks)
    if source['fit'] == 'contain':
        panel = ImageOps.pad(panel, size, Image.Resampling.LANCZOS, color=(5, 6, 12))
    elif source['fit'] == 'cover':
        panel = ImageOps.fit(panel, size, Image.Resampling.LANCZOS)
    else:
        raise ValueError('Use contain or cover for each screen source')
    stream = io.BytesIO()
    panel.save(stream, 'WEBP', quality=94, method=6)
    return stream.getvalue()


def bind_screens(output, model, config=DEFAULT_CONFIG, brand_dir=None):
    """Replace only the screen material bindings. The complete BIN payload stays byte-identical."""
    raw = model.read_bytes()
    magic, version, length, size, kind = struct.unpack_from('<5I', raw)
    if (magic, version, length, kind) != (0x46546c67, 2, len(raw), 0x4e4f534a):
        raise ValueError(f'Invalid glTF 2 scene: {model}')
    gltf = json.loads(raw[20:20+size])
    spec = json.loads(config.read_text(encoding='utf-8-sig'))
    materials = {m['extras']['screen']: m for m in gltf['materials'] if 'screen' in m.get('extras', {})}
    if set(spec['screens']) != set(SCREENS) or set(materials) != set(SCREENS):
        raise ValueError(f'Expected these displays on the model and in the layout: {SCREENS}')

    # All displays follow the shared hall maps in both the raw and compressed texture tables.
    images, textures = gltf['images'], gltf['textures']
    first = next((i for i, img in enumerate(images) if img['uri'].startswith('screen-')), len(images))
    if len(images) != len(textures) or any(not img['uri'].startswith('screen-') for img in images[first:]):
        raise ValueError('Expected a Spring Cocoon scene with its original hall texture table')
    del images[first:]
    del textures[first:]
    marks = load_marks(brand_dir)
    indices, files = {}, {}
    for key in SCREENS:
        screen = spec['screens'][key]
        source = screen['source']
        strength = screen['brightness']
        if not re.fullmatch('[a-z0-9][a-z0-9-]{0,47}', source) or source not in spec['sources']:
            raise ValueError(f'Unknown source for {key}: {source}')
        if not 0 <= strength <= 32:
            raise ValueError(f'Invalid linear brightness: {key}')
        if source not in indices:
            uri = f'screen-{source}.webp'
            files[uri] = render_source(spec['sources'][source], config.parent, marks)
            indices[source] = len(textures)
            image = {'source': len(images)}
            images.append({'mimeType': 'image/webp', 'uri': uri})
            texture = {'extensions': {'EXT_texture_webp': image}}
            if gltf.get('samplers'):
                texture['sampler'] = 0
            textures.append(texture)
        material = materials[key]
        material['extras']['source'] = source
        material['emissiveTexture'] = {'index': indices[source]}
        material['pbrMetallicRoughness']['baseColorTexture'] = {'index': indices[source]}
        material['extensions'] = {'KHR_materials_emissive_strength': {'emissiveStrength': strength}}

    output.mkdir(parents=True, exist_ok=True)
    for uri, data in files.items():
        target = output / uri
        if not target.exists() or target.read_bytes() != data:
            target.write_bytes(data)
    # Preserve the packer's exact JSON spelling when only the image pixels change.
    target = output / 'stadium.glb'
    if gltf != json.loads(raw[20:20+size]):
        write_glb(target, gltf, raw[28+size:])
    elif target != model:
        target.write_bytes(raw)


def update_screens(assets: Path, config: Path, brand_dir):
    output = assets / 'environments' / VENUE_ID
    model = output / 'stadium.glb'
    if not model.exists():
        model = ART_DIR.parents[1] / 'assets' / 'environments' / VENUE_ID / 'stadium.glb'
    bind_screens(output, model, config, brand_dir)
