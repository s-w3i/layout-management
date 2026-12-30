"""Directed aisle travel shared by planning, validation and the map editor."""
from collections import deque

MOVES=((0,0),(0,1),(1,0),(0,-1),(-1,0))
ARROWS={'>':(0,1),'v':(1,0),'<':(0,-1),'^':(-1,0)}


def navigation_map(profile,loaded_rack=None):
    """Loaded paths reserve every other rack home, including vacated homes."""
    import numpy as np
    from .config import rack_homes
    blocked=np.asarray([[cell=='#' for cell in row] for row in profile['layout']])
    if loaded_rack:
        for rack,cell in rack_homes(profile).items():
            if rack!=loaded_rack:blocked[cell]=True
    return blocked


def permits(profile, source, target):
    if source==target:return True
    row,col=source;r,c=target;layout=profile['layout']
    if not (0<=r<len(layout) and 0<=c<len(layout[0])) or layout[r][c]=='#':return False
    step=(r-row,c-col)
    if step not in MOVES[1:]:return False
    # Pickup/return access is a side branch, rather than travel against an aisle.
    if layout[row][col]=='x' or layout[r][c]=='x':return True
    lanes=profile.get('lanes')
    if not lanes:return True
    outgoing=ARROWS.get(lanes[row][col]);incoming=ARROWS.get(lanes[r][c])
    return (outgoing is None or step==outgoing) and (incoming is None or step!=(-incoming[0],-incoming[1]))


def lane_mask(profile):
    if not any(set(row)-{'.'} for row in profile.get('lanes',[])):return None
    import numpy as np
    layout=profile['layout']
    return np.asarray([[[permits(profile,(r,c),(r+dr,c+dc)) for dr,dc in MOVES]
                        for c in range(len(layout[0]))] for r in range(len(layout))],dtype=bool)


def reachable(profile, start, cells, reverse=False):
    seen={start};queue=deque([start])
    while queue:
        cell=queue.popleft()
        for dr,dc in MOVES[1:]:
            neighbor=(cell[0]+dr,cell[1]+dc)
            if neighbor not in cells or neighbor in seen:continue
            a,b=(neighbor,cell) if reverse else (cell,neighbor)
            if permits(profile,a,b):seen.add(neighbor);queue.append(neighbor)
    return seen


def station_queue(profile, station):
    """Follow arrows upstream from the entrance; return slots nearest service first."""
    row,col=station;layout=profile['layout'];lanes=profile.get('lanes');current=(row,col-1)
    slots=[];seen={station,current,(row,col+1)}
    while lanes:
        predecessors=[]
        for dr,dc in MOVES[1:]:
            r,c=current[0]+dr,current[1]+dc
            if (0<=r<len(layout) and 0<=c<len(layout[0]) and layout[r][c]=='.'
                    and ARROWS.get(lanes[r][c])==(-dr,-dc)):
                predecessors.append((r,c))
        if not predecessors:break
        if len(predecessors)>1:raise ValueError('Queue lane branches: paint one continuous path into each station entrance.')
        current=predecessors[0]
        if current in seen:raise ValueError('Queue lane loops back into its station entrance or exit.')
        seen.add(current);slots.append(current)
    return (slots,True) if slots else ([(row-1,col-1)],False)


def corridor_rows(profile):
    """Nearest two fully open aisle rows upstream of the workstation queues."""
    queues=[station_queue(profile,(r,c))[0] for r,row in enumerate(profile['layout']) for c,v in enumerate(row) if v=='g']
    if not queues:return []
    top=min(r for queue in queues for r,c in queue)
    return [r for r in range(top) if set(profile['layout'][r])=={'.'}][-2:]


def traffic_issues(profile):
    if profile.get("method1a"):return fixed_station_issues(profile)
    layout=profile['layout'];h,w=len(layout),len(layout[0]);issues=[]
    stations=[(r,c) for r,row in enumerate(layout) for c,v in enumerate(row) if v=='g']
    racks=[(r,c) for r,row in enumerate(layout) for c,v in enumerate(row) if v=='x']
    starts=[(s['row'],s['col']) for s in profile['starts']]
    def issue(message,cell):issues.append({'message':message,'row':cell[0],'col':cell[1]})
    resources=set();queues=set();guided_cells=set();flows=[]
    aisles={(r,c) for r,row in enumerate(layout) for c,v in enumerate(row) if v=='.'}
    for station in stations:
        r,c=station;entry=(r,c-1);exit=(r,c+1)
        try:queue,guided=station_queue(profile,station)
        except ValueError as error:issue(str(error),station);continue
        needed=[entry,exit,(r-1,c),*queue]
        if any(cell not in aisles for cell in needed):
            issue('Station needs free cells above, above-left (queue), left and right.',station);continue
        cells={entry,station,exit}
        if (cells|set(queue))&(resources|queues):issue('Station entry, exit or queue overlaps another station.',station)
        resources.update(cells);queues.update(queue)
        if guided:resources.update(queue);guided_cells.update(queue)
        path=list(reversed(queue))+[entry,station,exit]
        if any(not permits(profile,a,b) for a,b in zip(path,path[1:])):
            issue('Station traffic must allow queue → left entrance → service → right exit.',station);continue
        flows.append((station,entry,exit,queue))
    for cell in starts:
        if cell in guided_cells:issue('Move this robot start outside the workstation queue lane.',cell)
    if issues:return issues
    # Other station entrances/exits remain reserved, as in the live planner.
    routes=[]
    for station,entry,exit,queue in flows:
        inbound=(aisles-resources)|set(queue)
        outbound=(aisles-resources)|{exit}
        routes.append((reachable(profile,queue[-1],inbound,True),reachable(profile,exit,outbound)))
    for home in racks:
        neighbors=[(home[0]+dr,home[1]+dc) for dr,dc in MOVES[1:]]
        if not any(any(n in inbound and permits(profile,home,n) for n in neighbors) and
                   any(n in outbound and permits(profile,n,home) for n in neighbors)
                   for inbound,outbound in routes):
            issue('Rack has no loaded route to a station entrance and back from its exit.',home)
    if starts:
        empty_cells=(aisles-resources)|set(racks)
        forward=reachable(profile,starts[0],empty_cells)
        backward=reachable(profile,starts[0],empty_cells,True)
        for cell in set(starts+racks):
            if cell not in forward or cell not in backward:
                issue('Robot starts and racks need connected routes in both directions for lifelong jobs.',cell)
    return issues


def alternating_lanes(profile):
    layout=profile['layout'];h,w=len(layout),len(layout[0])
    lanes=[['.']*w for _ in layout]
    crossings=[r for r in range(3,h-2) if all(v=='.' for v in layout[r][1:])]
    if len(crossings)<2:return [''.join(row) for row in lanes]
    columns=[c for c in range(w) if all(layout[r][c]=='.' for r in range(crossings[0],crossings[-1]+1))]
    for i,c in enumerate(columns):
        for r in range(crossings[0]+1,crossings[-1]):
            if r not in crossings:lanes[r][c]='^' if i%2==0 else 'v'
    for i,r in enumerate(crossings):
        for c in range(w):
            if layout[r][c]=='.' and c not in columns:lanes[r][c]='>' if i%2==0 else '<'
    return [''.join(row) for row in lanes]


def fixed_station_issues(profile):
    """Check each direction independently on the imported workstation loops."""
    layout = profile['layout']
    free = {(r,c) for r,row in enumerate(layout) for c,v in enumerate(row) if v=='.'}
    homes = {(r,c) for r,row in enumerate(layout) for c,v in enumerate(row) if v=='x'}
    stations = [(s['row'],s['col']) for s in profile['stations']]
    if len(homes)!=326 or len(set(stations))!=6 or any(layout[r][c]!='g' for r,c in stations):
        raise ValueError('Invalid Method 1A rack or station map')
    for station in stations:
        for reverse in (False,True):
            seen = reachable(profile,station,free|{station},reverse)
            for home in homes:
                if not any((n:=(home[0]+dr,home[1]+dc)) in seen and
                           permits(profile,home,n) and permits(profile,n,home) for dr,dc in MOVES[1:]):
                    raise ValueError(f'No loaded round trip between {station} and {home}')
    return []
