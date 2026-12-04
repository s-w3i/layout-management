"""Short, heading-aware station transfers through the existing safety coordinator."""
import math
from functools import lru_cache
import heapq
from itertools import groupby

import numpy as np

from .config import wrap_angle
from .loop_recovery import goal_distances
from .policy_state import MOVES


def station_preferences(blocked,position,goal,yaw,occupied=(),traffic=None):
    position,goal=tuple(position),tuple(goal)
    view=[list(row) for row in blocked]
    for cell in occupied:
        if tuple(cell) not in {position,goal}:view[cell[0]][cell[1]]=True
    distances=goal_distances(view,goal,traffic)
    choices=[]
    for action,(dr,dc) in enumerate(MOVES[1:],1):
        cell=position[0]+dr,position[1]+dc
        if (traffic is None or traffic[position[0],position[1],action]) and distances.get(cell,math.inf)<distances.get(position,math.inf):
            choices.append(action)
    choices.sort(key=lambda a:(distances[(position[0]+MOVES[a][0],position[1]+MOVES[a][1])],
                               abs(wrap_angle(math.atan2(-MOVES[a][0],MOVES[a][1])-yaw)),a))
    return choices+[0],distances


def station_prefix(position,action,distances,horizon):
    position=tuple(position);path=[];dr,dc=MOVES[action]
    for _ in range(horizon):
        target=position[0]+dr,position[1]+dc
        if not action or distances.get(target,math.inf)>=distances.get(position,math.inf):break
        path.append(list(target));position=target
    return path


def stopped_motion_seconds(distance,speed,acceleration,braking):
    ramp=speed*speed*(1/acceleration+1/braking)/2
    if distance<=ramp:return math.sqrt(2*distance*(1/acceleration+1/braking))
    return speed/acceleration+speed/braking+(distance-ramp)/speed


def motion_times(profile):
    cfg=profile['robot'];fraction=cfg['acceleration_command_fraction']
    move=stopped_motion_seconds(profile['cell_pitch'],cfg['max_speed'],
        cfg['acceleration']*fraction,cfg['braking']*fraction)
    fraction=cfg.get('angular_acceleration_command_fraction',fraction)
    turn=tuple(stopped_motion_seconds(angle,cfg['max_angular_speed']*cfg['angular_speed_command_fraction'],
        cfg['angular_acceleration']*fraction,cfg['angular_braking']*fraction) for angle in (0,math.pi/2,math.pi))
    return move,turn


def queue_eta(profile,route,yaw=None):
    """Clear straight queue runs, stopping at bends and before entrance staging."""
    if len(route)<2:return 0.
    directions=[(b[0]-a[0],b[1]-a[1]) for a,b in zip(route,route[1:])]
    cfg=profile['robot'];fraction=cfg['acceleration_command_fraction'];move,turn=motion_times(profile)
    duration=move+sum(stopped_motion_seconds(sum(1 for _ in cells)*profile['cell_pitch'],cfg['max_speed'],
        cfg['acceleration']*fraction,cfg['braking']*fraction) for _,cells in groupby(directions[:-1]))
    duration+=sum(turn[1] for a,b in zip(directions,directions[1:]) if a!=b)
    if yaw is not None:
        dr,dc=directions[0];angle=abs(wrap_angle(math.atan2(-dr,dc)-yaw))
        fraction=cfg.get('angular_acceleration_command_fraction',fraction)
        duration+=stopped_motion_seconds(angle,cfg['max_angular_speed']*cfg['angular_speed_command_fraction'],
            cfg['angular_acceleration']*fraction,cfg['angular_braking']*fraction)
    return duration


@lru_cache(maxsize=512)
def _travel_times(height,width,blocked_bytes,traffic_bytes,goal,move,turn):
    blocked=np.frombuffer(blocked_bytes,dtype=bool).reshape(height,width)
    traffic=None if traffic_bytes is None else np.frombuffer(traffic_bytes,dtype=bool).reshape(height,width,5)
    times=np.full((height,width,4),math.inf);heap=[]
    if blocked[goal]:return times
    for heading in range(4):
        times[goal+(heading,)]=0.;heapq.heappush(heap,(0.,*goal,heading))
    while heap:
        elapsed,row,col,heading=heapq.heappop(heap)
        if elapsed!=times[row,col,heading]:continue
        dr,dc=MOVES[heading+1];r,c=row-dr,col-dc
        if not (0<=r<height and 0<=c<width) or blocked[r,c]:continue
        if traffic is not None and not traffic[r,c,heading+1]:continue
        for previous in range(4):
            angle=min((heading-previous)%4,(previous-heading)%4)
            candidate=elapsed+move+turn[angle]
            if candidate<times[r,c,previous]:
                times[r,c,previous]=candidate;heapq.heappush(heap,(candidate,r,c,previous))
    return times


def station_eta(profile,position,goal,yaw,blocked,occupied=(),traffic=None):
    """Stopped-cell travel with all turns; traffic delay is added by admission control."""
    position,goal=tuple(position),tuple(goal)
    if position==goal:return 0.
    view=np.asarray(blocked,dtype=bool).copy();height,width=view.shape
    for cell in occupied:
        if tuple(cell) not in {position,goal}:view[tuple(cell)]=True
    # A pickup can leave its own home. It cannot use that dead-end as a transit shortcut.
    if profile['layout'][position[0]][position[1]]=='x':view[position]=True
    move,turn=motion_times(profile)
    times=_travel_times(height,width,view.tobytes(),None if traffic is None else traffic.tobytes(),goal,move,turn)
    choices=[];cfg=profile['robot'];fraction=cfg.get('angular_acceleration_command_fraction',cfg['acceleration_command_fraction'])
    for heading,(dr,dc) in enumerate(MOVES[1:]):
        row,col=position[0]+dr,position[1]+dc
        if not (0<=row<height and 0<=col<width) or view[row,col]:continue
        if traffic is not None and not traffic[position+(heading+1,)]:continue
        angle=abs(wrap_angle(math.atan2(-dr,dc)-yaw))
        rotation=stopped_motion_seconds(angle,cfg['max_angular_speed']*cfg['angular_speed_command_fraction'],
            cfg['angular_acceleration']*fraction,cfg['angular_braking']*fraction)
        choices.append(rotation+move+times[row,col,heading])
    return min(choices,default=math.inf)
