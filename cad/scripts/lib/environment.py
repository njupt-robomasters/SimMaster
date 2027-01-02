"""Shared court maps, studio lighting probe and standalone competition venues."""

import io
import shutil
import urllib.request
import zipfile

import numpy as np
from PIL import Image

from .occt_gltf import DEFAULT_ASSETS_DIR, REPO_ROOT, Geometry, sha256_file

SETS = {"concrete": "Concrete034", "metal": "Metal002", "rubber": "Rubber001"}


def retrieve(path, url, sha256):
    if not path.exists():
        temp = path.with_suffix(path.suffix + ".download")
        request = urllib.request.Request(url, headers={"User-Agent": "SimMaster/1.0 CAD asset builder"})
        with urllib.request.urlopen(request, timeout=120) as src, temp.open("wb") as dst:
            shutil.copyfileobj(src, dst)
        if sha256_file(temp) != sha256:
            raise RuntimeError(f"Unexpected archive hash: {temp}")
        temp.replace(path)
    elif sha256_file(path) != sha256:
        raise RuntimeError(f"Unexpected archive hash: {path}")


def prepare_textures(assets, archives):
    for kind, prefix in SETS.items():
        archive = archives / (kind + ".zip")
        with zipfile.ZipFile(archive) as z:

            def load(channel, mode="RGB"):
                with z.open(f"{prefix}_1K-JPG_{channel}.jpg") as source:
                    return Image.open(io.BytesIO(source.read())).convert(mode)

            color = load("Color")
            luma = np.asarray(color.convert("L"), dtype=np.float32)
            contrast = {"concrete": 0.38, "metal": 0.34, "rubber": 0.16}[kind]
            color = Image.fromarray(
                np.uint8(np.clip(204 + (luma - luma.mean()) * contrast, 0, 255))
            ).convert("RGB")
            if kind == "rubber":
                random = np.random.default_rng(20271207)
                # A periodic fine grain avoids the large stains in Rubber001.
                grain = random.normal(0, 1, (color.height, color.width))
                pixels = np.uint8(np.clip(224 + grain * 2, 0, 255))
                color = Image.fromarray(pixels).convert("RGB")
            color.save(assets / f"{kind}-color.png", optimize=True)
            if kind == "rubber":
                # Repeatable derivatives wrap at texture boundaries.
                dx = np.roll(grain, -1, axis=1) - np.roll(grain, 1, axis=1)
                dy = np.roll(grain, -1, axis=0) - np.roll(grain, 1, axis=0)
                normal = np.stack((-dx * .08, -dy * .08, np.ones_like(grain)), axis=-1)
                normal /= np.linalg.norm(normal, axis=-1, keepdims=True)
                Image.fromarray(np.uint8(np.clip((normal * .5 + .5) * 255, 0, 255))).save(
                    assets / "rubber-normal.png", optimize=True
                )
            else:
                load("NormalGL").save(assets / f"{kind}-normal.png", optimize=True)
            rough = load("Roughness", "L")
            # Bare Metal002 is polished. Preserve its variation under a satin protective coating.
            if kind == "metal":
                rough = rough.point(lambda v: 96 + v * 0.58)
            elif kind == "rubber":
                # Keep the thin PVC mat satin-matte at the grazing field angles.
                rough = Image.fromarray(np.uint8(np.clip(238 + grain * 1.5, 0, 255)))
            metal = (
                load("Metalness", "L")
                if kind == "metal"
                else Image.new("L", rough.size)
            )
            Image.merge("RGB", (Image.new("L", rough.size, 255), rough, metal)).save(
                assets / f"{kind}-mr.png", optimize=True
            )
            if kind == "rubber":
                Image.merge("RGB", (Image.new("L", rough.size, 255), rough,
                                    Image.new("L", rough.size, 255))).save(
                    assets / "matte-mr.png", optimize=True
                )
    rng = np.random.default_rng(20261212)
    height = width = 1024
    coarse = rng.normal(0, 1, (height, width)).astype(np.float32)
    for _ in range(4):
        coarse = (
            coarse
            + np.roll(coarse, 1, 0)
            + np.roll(coarse, -1, 0)
            + np.roll(coarse, 1, 1)
            + np.roll(coarse, -1, 1)
        ) / 5
    # Use the CC0 aggregate pattern at two scales for printed concrete. PVC
    # has only fine repeatable grain, independent of the weathered surfaces.
    with zipfile.ZipFile(archives / "concrete.zip") as archive:
        with archive.open("Concrete034_1K-JPG_Color.jpg") as source:
            tile = Image.open(source).convert("L")
            stone = np.tile(np.asarray(tile, dtype=np.float32),
                            ((height + tile.height - 1) // tile.height,
                             (width + tile.width - 1) // tile.width))[:height, :width]
    stone = (stone - stone.mean()) / max(stone.std(), 1.)
    fine = rng.normal(0, 1, (height, width)).astype(np.float32)
    for name, mean, large, grit in (
        ("court", 94, 1.8, 4.5),
        ("deck", 163, 9, 4),
        ("concrete", 129, 15, 5),
    ):
        pattern = coarse if name == "court" else stone
        pixels = np.clip(mean + pattern * large + fine * grit, 0, 255).astype(np.uint8)
        Image.fromarray(pixels).convert("RGB").save(assets / f"{name}-color.png", optimize=True)
        if name != "concrete":
            continue
        dx = np.roll(fine, -1, 1) - np.roll(fine, 1, 1)
        dy = np.roll(fine, -1, 0) - np.roll(fine, 1, 0)
        normal = np.stack((-dx * 0.035, -dy * 0.035, np.ones_like(fine)), axis=-1)
        normal /= np.linalg.norm(normal, axis=-1, keepdims=True)
        Image.fromarray(np.uint8(np.clip((normal * .5 + .5) * 255, 0, 255))).save(
            assets / f"{name}-normal.png", optimize=True
        )
        roughness = np.clip(241 + coarse * 3 + fine * 2, 224, 255).astype(np.uint8)
        Image.merge("RGB", (Image.new("L", (width, height), 255), Image.fromarray(roughness),
                            Image.new("L", (width, height), 0))).save(
            assets / f"{name}-mr.png", optimize=True
        )
    Image.new("RGB", (4, 4), (255, 255, 255)).save(assets / "led-emission.png")
    Image.new("RGB", (1, 1), (128, 128, 255)).save(assets / "flat-normal.png")


def has_textures(assets_dir):
    required = {f"{kind}-{channel}" for kind in SETS for channel in ("color", "normal", "mr")}
    required.update({"court-color", "deck-color", "matte-mr", "led-emission", "flat-normal"})
    available = {p.stem for p in (assets_dir / "arenas/shared").glob("*") if p.suffix in (".png", ".webp") and p.is_file()}
    return required <= available


def build_textures(assets_dir=DEFAULT_ASSETS_DIR, archives=REPO_ROOT / "cad/patched/ambientcg"):
    assets = assets_dir / "arenas/shared"
    assets.mkdir(parents=True, exist_ok=True)
    archives.mkdir(parents=True, exist_ok=True)
    digests = [
        "5839d284d94ffb8d2a56df742ec522b13dd311c52dbd42b8fd33f0409ceedb81",
        "3ee9e92d610dac3d3b3d8934a4d5e6b74e7a55067a8529e7bbd1833b32e2e531",
        "9723fabed24f7befcdad24e953f44347a7b91e1d0c37a4fb5e31835e61c0902b",
    ]
    for (kind, prefix), sha in zip(SETS.items(), digests):
        retrieve(
            archives / (kind + ".zip"),
            f"https://ambientcg.com/get?file={prefix}_1K-JPG.zip",
            sha,
        )
    prepare_textures(assets, archives)


def make_stadium_environment(path):
    """Write a dark, enclosed RGBE environment with 6000 K overhead panels and studio reflection strips."""
    width, height = 1024, 512
    longitude = (np.arange(width, dtype=np.float32) + 0.5) / width * (2 * np.pi) - np.pi
    latitude = np.pi / 2 - (np.arange(height, dtype=np.float32) + 0.5) / height * np.pi
    lon, lat = np.meshgrid(longitude, latitude)
    horizon = np.exp(-((lat / 0.36) ** 2))
    roof = np.exp(-(((lat - 0.48) / 0.58) ** 2))
    intensity = 0.045 + 0.09 * horizon + 0.19 * roof
    rgb = np.empty((height, width, 3), dtype=np.float32)
    rgb[:, :, 0] = intensity * 0.92
    rgb[:, :, 1] = intensity * 0.97
    rgb[:, :, 2] = intensity
    # Intersect directions from court centre with the 15 actual ceiling panels.
    # Two soft edges per panel model the diffuser and survive prefiltering.
    radius = 8.83 / np.maximum(np.tan(np.maximum(lat, .01)), 1e-6)
    x, z = radius * np.cos(lon), radius * np.sin(lon)
    for cx in (-12, -6, 0, 6, 12):
        for cz in (-6, 0, 6):
            dx = np.maximum(abs(x - cx) - .59, 0)
            dz = np.maximum(abs(z - cz) - .205, 0)
            spot = np.exp(-(dx * dx + dz * dz) / .018) * (lat > 0)
            rgb += spot[..., None] * np.array([40., 40., 41.], dtype=np.float32)
    # Side softboxes appear in bevel reflections at grazing angles.
    for bearing in (-2.45, -.74, .72, 2.4):
        angle = np.arctan2(np.sin(lon-bearing), np.cos(lon-bearing))
        box = np.exp(-((angle/.74)**6 + ((lat-.30)/.22)**6))
        rgb += box[..., None] * np.array([4.4, 4.8, 5.4])
    # Keep the hall nearly black and reserve most environment energy for the
    # fifteen 6500 K overhead panels and narrow broadcast softboxes.
    rgb += (0.008 + 0.026 * horizon + 0.035 * roof)[..., None] * np.array([.76, .88, 1.0])
    maximum = rgb.max(axis=2)
    exponent = np.zeros_like(maximum, dtype=np.int32)
    nonzero = maximum > 1e-32
    exponent[nonzero] = np.floor(np.log2(maximum[nonzero])).astype(np.int32) + 1
    scale = np.zeros_like(maximum)
    scale[nonzero] = np.ldexp(
        np.full(np.count_nonzero(nonzero), 256.0), -exponent[nonzero]
    )
    rgbe = np.zeros((height, width, 4), dtype=np.uint8)
    rgbe[:, :, :3] = np.clip(rgb * scale[:, :, None], 0, 255).astype(np.uint8)
    rgbe[:, :, 3][nonzero] = np.clip(exponent[nonzero] + 128, 1, 255).astype(np.uint8)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("wb") as output:
        output.write(b"#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 512 +X 1024\n")
        for row in rgbe:
            output.write(bytes((2, 2, width >> 8, width & 255)))
            for channel in row.T:
                for start in range(0, width, 128):
                    literal = channel[start:start + 128].tobytes()
                    output.write(bytes((len(literal),)) + literal)


def add_basic_studio(a):
    stage = a.material("Venue stage surround", "metal", (.018, .021, .032), .83, .18)
    ribbon = a.material("Venue balcony edge", "rubber", (.055, .17, .42), .8, 0, .48)
    wall = a.material("Venue interior black", "metal", (0.008, 0.010, 0.016), 0.94, 0.08)
    beams = a.material("Venue roof structure", "metal", (0.018, 0.022, 0.032), 0.88, 0.42)
    tier = a.material("Grandstand tiers", "concrete", (0.095, 0.105, 0.115))
    chair = a.material("Stadium seats", "rubber", (0.045, 0.059, 0.078))
    aisle = a.material("Stadium aisle trim", "rubber", (.20, .126, .073), .82, 0, .32)
    a.box((0, -0.4, 0), (55, 0.1, 46), wall)
    for side in (-1, 1):
        a.box((0, 14, side * 23), (52, 30, 0.3), wall)
        a.box((side * 26, 14, 0), (0.3, 30, 46), wall)
        for bay in range(-2, 3):
            x = bay * 7.8
            a.box((x, 5.28, side * 19.1), (7.75, .46, .28), beams)
            a.box((x, 5.46, side * 18.95), (7.65, .045, .024), ribbon)
        pans, backs, nosings = [], [], []
        for row in range(9):
            top = 0.26 + row * 0.48
            z = side * (10.6 + row * 0.90)
            a.box((0, (top - .35) / 2, z), (39, top + .35, .90), tier)
            for bay in range(-2, 3):
                for seat in range(12):
                    x = bay * 7.8 + (seat - 5.5) * .55
                    pans.append([x, top + .35, z])
                    backs.append([x, top + .59, z + side * .19])
                if bay != 2:
                    nosings.append([(bay + .5) * 7.8, top + .012, z - side * .42])
        # Thin stamped seats: keep top and front lip of the pan, both back faces and top rim.
        # The glTF material is double-sided. The stepped stands obscure the undersides.
        a.repeated_boxes(pans, (.46, .08, .41), chair, lambda n: (n[:,1] > 0) | (n[:,2]*side < 0))
        a.repeated_boxes(backs, (.44, .43, .07), chair, lambda n: (n[:,1] > 0) | (n[:,2] != 0))
        a.repeated_boxes(nosings, (1.10, .022, .055), aisle)
    a.box((19.4, .22, 0), (4.2, 1.12, 14), stage)
    a.box((0, 29, 0), (53, 0.2, 47), wall)
    for x in (-12, -6, 0, 6, 12):
        for h in (26.2, 26.75):
            a.box((x, h, 0), (0.11, 0.12, 35), beams)
        for z in range(-16, 17, 2):
            a.box((x, 26.48, z), (0.09, 0.55, 0.09), beams)


def build_basic_studio(assets_dir):
    output = assets_dir / "environments/basic_studio"
    output.mkdir(parents=True, exist_ok=True)
    # The venue ships independently. It owns all textures referenced by stadium.glb.
    textures = (assets_dir if has_textures(assets_dir) else DEFAULT_ASSETS_DIR) / "arenas/shared"
    for image in textures.iterdir():
        if image.stem == "led-emission" or image.stem.partition("-")[0] in SETS:
            shutil.copyfile(image, output / image.name)
    hall = Geometry(tex_prefix="")
    add_basic_studio(hall)
    hall.save(output / "stadium.glb", node_name="Studio")
    make_stadium_environment(output / "env.hdr")


def build_venues(assets_dir=DEFAULT_ASSETS_DIR, brand_dir=None):
    from .spring_cocoon import build_spring_cocoon

    build_basic_studio(assets_dir)
    output = assets_dir / "environments/shenzhen_bay_sports_center_gymnasium"
    output.mkdir(parents=True, exist_ok=True)
    build_spring_cocoon(output, brand_dir)
    make_stadium_environment(output / "env.hdr")
