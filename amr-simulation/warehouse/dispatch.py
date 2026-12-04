"""Optional workload assignment, independent of routing and native execution."""
from collections import deque

from .traffic import MOVES, permits


class SharedJobPool:
    def __init__(self,tasks):
        self.tasks=tasks
        self.pending={f'{robot}:{index}':description for robot,jobs in tasks.manifest['jobs'].items()
                      for index,description in enumerate(jobs)}

    def __call__(self,robot):
        tasks=self.tasks;flow=tasks.station_for(robot)
        state=flow.states.get(robot)
        if state is None or robot in tasks.paused or not tasks.active[robot] or robot in tasks.pending_robots:
            return None
        pitch=tasks.profile['cell_pitch'];start=(round(-state['y']/pitch),round(state['x']/pitch))
        blocked=set(tasks.station_cells())|tasks.closed_cells
        layout=tasks.profile['layout'];height,width=len(layout),len(layout[0])
        distance={start:0};frontier=deque([start])
        while frontier:
            cell=frontier.popleft()
            for dr,dc in MOVES[1:]:
                neighbor=(cell[0]+dr,cell[1]+dc)
                if (neighbor in distance or neighbor in blocked or
                        not 0<=neighbor[0]<height or not 0<=neighbor[1]<width or
                        not permits(tasks.profile,cell,neighbor)):continue
                distance[neighbor]=distance[cell]+1;frontier.append(neighbor)
        if not self.pending:return None
        wave=min(int(token.rsplit(':',1)[1]) for token in self.pending)
        # Keep original job waves ordered so nearer repeated racks cannot starve the earlier required work.
        choices=[(distance[tasks.homes[job['rack']]],token)
                 for token,job in self.pending.items() if job['rack'] not in tasks.rack_owners
                 and int(token.rsplit(':',1)[1])==wave
                 and tasks.homes[job['rack']] not in tasks.closed_cells and tasks.homes[job['rack']] in distance]
        if not choices:return None
        _,token=min(choices)
        return {**self.pending.pop(token),'source_task_id':token}
