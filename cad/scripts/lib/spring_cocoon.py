"""Build the Spring Cocoon hall around the 28 × 15 m competition perimeter."""

from .venue_art import build_art
from .venue_bowl import Bank
from .venue_mesh import save_layers
from .venue_overhead import overhead
from .venue_sideline import sidelines
from .venue_print import load_marks
from .venue_screens import bind_screens


def build_spring_cocoon(output, brand_dir):
    layers = {f'Venue_Bowl_{sector}': Bank(sector).build() for sector in range(8)}
    layers.update(sidelines())
    layers.update(overhead())
    build_art(output, load_marks(brand_dir))
    save_layers(output, layers)
    bind_screens(output, output / 'stadium.glb', brand_dir=brand_dir)
