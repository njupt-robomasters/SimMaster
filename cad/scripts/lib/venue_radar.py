"""RMUC 2027 §4.2.5, figures 4-4, 4-18 and 4-19. All dimensions here are metres."""

from math import cos, sin, tau

from .venue_mesh import FLOOR, Layer, lift


# Local u points away from the field. Local v runs from the sensor to the stairs.
INNER = 14 + .415
OUTER = INNER + 1.16
SENSOR_HALF = 3.4 / 2
END = SENSOR_HALF + 1.71
STAIR_END = SENSOR_HALF + 1.16
TOP = 2.4
RAIL = TOP + 1.1


class RadarBase(Layer):
    def __init__(self, side):
        super().__init__()
        self.side = side

    def at(self, u, v):
        return self.side*u, -self.side*v

    def solid(self, material, u0, u1, v0, v1, bottom, top):
        centre = self.at((u0+u1)/2, (v0+v1)/2)
        self.box(material, lift(centre, (top+bottom)/2), (u1-u0, top-bottom, v1-v0))

    def guard(self, a, b, segments):
        start, end = self.at(*a), self.at(*b)
        self.beam('steel', lift(start, RAIL-.018), lift(end, RAIL-.018), .036)
        for i in range(segments+1):
            p = tuple(x+(y-x)*i/segments for x, y in zip(start, end))
            self.beam('steel', lift(p, TOP), lift(p, RAIL), .025)

    def stairs(self):
        # Nine solid treads lead to the tenth rise at the landing, perpendicular to the net.
        tread = .25
        rise = (TOP-FLOOR)/10
        for i in range(9):
            u = OUTER + i*tread
            self.solid('booth', u, u+tread, SENSOR_HALF, STAIR_END, FLOOR, TOP-rise*(i+1))
            self.solid('steel', u+tread-.025, u+tread, SENSOR_HALF, STAIR_END,
                       TOP-rise*(i+1), TOP-rise*(i+1)+.006)
        for v in (SENSOR_HALF+.018, STAIR_END-.018):
            for i in range(1, 10):
                p = self.at(OUTER+i*tread-.014, v)
                self.beam('steel', lift(p, TOP-rise*i), lift(p, RAIL-rise*i), .026)
            self.beam('steel', lift(self.at(OUTER-.018, v), RAIL-.022),
                      lift(self.at(OUTER+tread*9, v), RAIL-rise*9-.022), .036)

    def equipment(self):
        # Recessed compute shelves on the support facing the entrance. 900 mm clear width.
        u = INNER+.13
        for a,b in ((.4,1.16), (1.32,2.22)):
            self.wall('wall', self.at(u,1.27), self.at(u+.9,1.27), FLOOR+a, FLOOR+b)
            self.solid('steel', u, u+.9, 1.19, 1.27, FLOOR+a-.04, FLOOR+a)
        self.wall('monitor', self.at(u+.14,1.255), self.at(u+.76,1.255), 1.25, 1.62, 'monitor')
        # One information-wave unit at the far end of the sensor deck.
        self.solid('booth', INNER+.23, INNER+.759, -1.70, -1.274, TOP, TOP+.19)
        self.solid('steel', INNER+.22, INNER+.23, -1.68, -1.294, TOP+.02, TOP+.17)
        # Cable gland and marked observer area are behind the front guard.
        u, v = INNER+.235, 1.79
        def circle(i, r):
            return self.at(u + r*cos(tau*i/16), v + r*sin(tau*i/16))
        for i in range(16):
            self.deck('steel', circle(i,.075), circle(i+1,.075), circle(i+1,.095), circle(i,.095), TOP+.009)
        self.solid('wall', INNER+.07, OUTER-.07, END-1.07, END-.07, TOP, TOP+.006)
        for i in range(9):
            v = END-1.01+i*.106
            self.beam('steel', lift(self.at(INNER+.09,v), TOP+.01), lift(self.at(OUTER-.09,v+.065), TOP+.01), .012)

    def build(self):
        # The 3.4 m sensor area, centred on v=0, and the 1.71 m wing share one continuous deck.
        self.solid('booth', INNER, OUTER, -SENSOR_HALF, END, TOP-.25, TOP)
        self.solid('booth', INNER, OUTER, -SENSOR_HALF, -1.3, FLOOR, TOP-.25)
        self.solid('booth', INNER, OUTER, 1.275, END, FLOOR, TOP-.25)
        front, back = INNER+.018, OUTER-.018
        self.guard((front,-1.68), (front,END-.02), 26)
        self.guard((front,-1.68), (back,-1.68), 6)
        self.guard((front,END-.02), (back,END-.02), 6)
        self.guard((back,-1.68), (back,SENSOR_HALF+.018), 17)
        self.guard((back,STAIR_END-.018), (back,END-.02), 3)
        self.stairs()
        self.equipment()
        # The lower entry has its own three shallow steps, separate from the upper stairway.
        for i in range(3):
            u = INNER + i*(OUTER-INNER)/3
            self.solid('steel', u, u+(OUTER-INNER)/3, -1.28, 1.18, FLOOR, FLOOR + (.42-FLOOR)*(3-i)/3)
        # The printed lintel sits on the front edge, above the entrance and below the guard.
        self.wall('sign', self.at(INNER-.006, 1.51), self.at(INNER-.006, -1.51), TOP-.246, TOP-.006, 'lintel')
        edge = 'red_edge' if self.side > 0 else 'blue_edge'
        for v in (-1.29, 1.266):
            self.solid(edge, INNER-.007, INNER+.012, v-.009, v+.009, FLOOR+.03, TOP-.255)
        self.solid(edge, INNER+.032, INNER+.052, -1.3, 1.275, TOP-.265, TOP-.25)
        return self
