"""Spring Cocoon production graphics. Y up, metres, linear light scales before camera exposure."""

from pathlib import Path

ART_DIR = Path(__file__).resolve().parents[2] / 'venue'
VENUE_ID = 'shenzhen_bay_sports_center_gymnasium'
SEASON = '2027'
LINTEL = '成为工程师，从踏入赛场的那一刻开始'
FINALS = 'THE FINALS'
# Each bank starts next to the four-sided display and runs towards its end stand.
# Star count follows the championship years, as seen on the 2026 build-day flags.
# The second character in 志存高远 is obscured in the close-up. See the source notes.
FLAGS = (
    ('格物致知', '穷究原理', '洞悉本质'),
    ('华南理工大学', '华南虎', (2017, 2018)),
    ('反思自省', '行有不得', '反求诸己'),
    ('电子科技大学', 'One Point Five', (2015, 2016)),
    ('激极尽志', '追求极致', '止于至善'),
    ('主动上进', '超越胜负', '体会成长'),
    ('东北大学', 'T-DT', (2019, 2020)),
    ('积极正向', '志存高远', '持续实干'),
    ('上海交通大学', '交龙', (2021, 2023, 2024, 2025)),
    ('开源交流', '开源共创', '分享进步'),
)
FLAG_WIDTH = 2.59
FLAG_TOP = 16.32
FLAG_TIP = 8.42
FLAG_PITCH = 2.93
FLAG_TILE = (400, 1220)  # includes a 6 px gutter on all sides
FLAG_MAP = 'banners.webp'

# Opal edges, saturated housings and light reflected off adjacent panels use separate levels.
# Glazing attenuates the back wall a second time in the camera pass.
TEAMS = {
    'red': dict(edge=(1., .61, .22), housing=(1., .064, .009), wall=(1., .112, .031)),
    'blue': dict(edge=(.27, .87, 1.), housing=(.015, .47, 1.), wall=(.028, .46, 1.)),
}
EDGE_STRENGTH = 7.2
TRIM_STRENGTH = 2.6
WALL_STRENGTH = 2.1
FLAG_WASH = .92
FLOOR_LIGHT = (.025, .026, .032)
