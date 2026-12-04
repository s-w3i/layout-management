from dataclasses import dataclass
import math

@dataclass(frozen=True)
class Bounds:
    xmin: float
    ymin: float
    xmax: float
    ymax: float

    def overlaps(self, other):
        return not (self.xmax < other.xmin or other.xmax < self.xmin or
                    self.ymax < other.ymin or other.ymax < self.ymin)

    def union(self, other):
        return Bounds(min(self.xmin, other.xmin), min(self.ymin, other.ymin),
                      max(self.xmax, other.xmax), max(self.ymax, other.ymax))


def footprint(profile, state, loaded=False, margin=0.035):
    dimensions = profile['rack'] if loaded else profile['robot']
    # A non-square carried rack may have an attachment offset in yaw.
    length = max(dimensions['length'], dimensions['width']) if loaded else dimensions['length']
    width = length if loaded else dimensions['width']
    c, s = abs(math.cos(state['yaw'])), abs(math.sin(state['yaw']))
    hx, hy = (length*c+width*s)/2+margin, (length*s+width*c)/2+margin
    return Bounds(state['x']-hx, state['y']-hy, state['x']+hx, state['y']+hy)
