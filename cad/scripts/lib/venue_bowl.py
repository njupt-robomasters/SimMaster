"""Parallel offset octagons form the four stands and their bevelled returns."""

from math import sqrt

from .venue_mesh import FLOOR, Layer, lift


def rim(distance):
    x, z = 24.5 + distance, 16.5 + distance
    cut = 6.5 + (2 - sqrt(2)) * distance
    return [(x, cut-z), (x, z-cut), (x-cut, z), (cut-x, z),
            (-x, z-cut), (-x, cut-z), (cut-x, -z), (x-cut, -z)]


class Bank(Layer):
    def __init__(self, sector):
        super().__init__()
        self.sector = sector
        self.bays = (4, 2, 6, 2)[sector % 4]

    def pt(self, depth, fraction):
        outline = rim(depth)
        a, b = outline[self.sector], outline[(self.sector+1) % 8]
        return (a[0] + (b[0]-a[0])*fraction, a[1] + (b[1]-a[1])*fraction)

    def band(self, mat, depth, low, high, left=0, right=1, uv=(0, 0, 1, 1)):
        self.wall(mat, self.pt(depth, left), self.pt(depth, right), low, high, uv)

    def step(self, mat, front, back, height, left=0, right=1):
        self.deck(mat, self.pt(front, left), self.pt(front, right), self.pt(back, right),
                  self.pt(back, left), height)

    def stairs(self, start, height, runs, tread, rise):
        for k in range(1, self.bays):
            u = k / self.bays
            width = (.19 if k*2 == self.bays else .108) / self.bays
            for i in range(2*runs):
                d = start + i*tread/2
                h = height + (i//2)*rise + (i%2)*rise/2 + .018
                self.step('tiers', d, d+tread/2, h, u-width, u+width)
                self.band('tiers', d-.005, h-rise/2, h, u-width, u+width)
                if i%2 == 1:
                    self.band('aisle', d-.009, h-.035, h-.012, u-width*.58, u+width*.58)

    def bank(self, start, height, runs, tread, rise):
        self.band('tiers', start, height-rise, height)
        for row in range(runs):
            d, h = start + row*tread, height + row*rise
            if row:
                self.band('tiers', d, h-rise, h)
            self.step('tiers', d, d+tread, h)
            for k in range(self.bays):
                left = (k + (.21 if 2*k == self.bays else .12)) / self.bays
                right = (k+1 - (.21 if 2*(k+1) == self.bays else .12)) / self.bays
                a, b = self.pt(d+.56, left), self.pt(d+.56, right)
                count = round(((a[0]-b[0])**2 + (a[1]-b[1])**2)**.5 / .51)
                # Backs are raked slightly. The same pressed-seat tile also covers the cushion.
                uv = (0, 0, count/8, 1)
                upholstery = 'front' if start < 1 and row < 6 else 'seats'
                self.quad(upholstery, lift(a, h+.19), lift(b, h+.19),
                          lift(self.pt(d+.68, right), h+.66), lift(self.pt(d+.68, left), h+.66), uv)
                self.deck(upholstery, self.pt(d+.15, left), self.pt(d+.15, right), b, a, h+.19, uv)
        self.stairs(start, height, runs, tread, rise)
        return start+runs*tread, height+(runs-1)*rise

    def build(self):
        # Recessed access tunnel, skirt and uninterrupted service apron.
        self.band('wall', 0, FLOOR, 1.08)
        if self.sector % 2 == 0:
            gap = .23 / self.bays
            for edge in (.5-gap, .5+gap):
                self.beam('steel', lift(self.pt(-.09, edge), FLOOR), lift(self.pt(-.09, edge), 2.48), .16)
            self.band('wall', -.12, FLOOR, 2.45, .5-gap, .5+gap)
            self.band('sign', -.14, 2.15, 2.51, .5-gap, .5+gap, 'header')
            for edge in (.5-gap, .5+gap):
                self.band('spot', -.16, FLOOR, 2.12, edge-.0008, edge+.0008)
            self.band('lamp', -.16, 2.096, 2.12, .5-gap, .5+gap)
        self.band('steel', -.03, .62, 1.09)
        # Split at the access tunnel. Keep equal physical units around the bevelled returns.
        ranges = [(0, 1)] if self.sector % 2 else [(0, .5-gap), (.5+gap, 1)]
        for left, right in ranges:
            a, b = self.pt(0, left), self.pt(0, right)
            count = max(1, round(sqrt((a[0]-b[0])**2+(a[1]-b[1])**2)/3.4))
            pitch = (right-left)/count
            for k in range(count):
                self.band('print', -.055, .64, 1.06, left+k*pitch, left+(k+1)*pitch, 'fascia')
            self.band('rail', -.056, .62, .633, left, right)
        mid, h = self.bank(.04, 1.09, 10, .81, .435)
        # Box level behind the lower bank. Continuous glass and LED fascia below the upper deck.
        self.step('tiers', mid, mid+2.65, h)
        self.band('wall', mid+2.63, h, h+2.67)
        self.band('glass', mid+.16, h, h+.89)
        self.band('steel', mid+.14, h+.87, h+.93)
        self.band('steel', mid+.77, h+2.05, h+2.7)
        self.step('wall', mid+.77, mid+2.66, h+2.06)
        for k in range(2*self.bays):
            u, v = k/(2*self.bays), (k+1)/(2*self.bays)
            pillar = self.pt(mid+1.80, u)
            self.beam('steel', lift(pillar, h), lift(pillar, h+2.06), .18)
            self.band('glass', mid+1.86, h+.24, h+1.98, u, v)
            self.band('balcony', mid+.755, h+2.12, h+2.59, u, v)
        back, top = self.bank(mid+.78, h+2.7, 11, .865, .54)
        self.step('tiers', back, 20, top)
        self.band('wall', 20, top, 21.02)
        for k in range(self.bays):
            left, right = k/self.bays, (k+1)/self.bays
            a, b = self.pt(19.85, left), self.pt(19.85, right)
            self.beam('steel', lift(a, top), lift(a, 21), .26)
            self.beam('steel', lift(a, 20.8), lift(self.pt(19.85, (left+right)/2), top+.3), .21)
            self.beam('steel', lift(self.pt(19.85, (left+right)/2), top+.3), lift(b, 20.8), .21)
        if self.sector in (0, 4):
            self.band('wall', 13.9, 12.15, 17.75, .331, .669)
            screen = 'end-left' if self.sector == 0 else 'end-right'
            self.band(screen, 13.86, 12.39, 17.51, .34, .66)
            for y in (12.32, 17.54):
                self.band('rail', 13.85, y, y+.04, .34, .66)
            for u in (.36, .64):
                p = self.pt(14, u)
                self.beam('steel', lift(p, 11), lift(p, 20.95), .18)
        return self
