"""Motion-aware routes allocated by the unchanged DRAM C++ reservation core."""
import math
import time
import numpy as np

from . import _dram
from .station_routing import motion_times
from .traffic import lane_mask, navigation_map, permits


class Planner:
    def __init__(self, profile, seed=8302201, solver='cycle'):
        self.profile=profile
        self.ids=[s['id'] for s in profile['starts']]
        self.width=len(profile['layout'][0])
        mask=lane_mask(profile)
        if mask is None:
            mask=np.asarray([[[permits(profile,(r,c),(r+dr,c+dc)) for dr,dc in
                [(0,0),(0,1),(1,0),(0,-1),(-1,0)]] for c in range(self.width)]
                for r in range(len(profile['layout']))],dtype=bool)
        self.lanes=mask.reshape(-1).tolist()
        self.move_time,self.turn_times=motion_times(profile)
        self.solver=solver
        self.waits=[0]*len(self.ids)
        self.last_targets=[None]*len(self.ids)
        self.invocations=0

    def plan(self, starts, tasks, physical, horizon):
        began=time.perf_counter()
        positions=[int(s['row'])*self.width+int(s['col']) for s in starts]
        if len(set(positions))!=len(positions):raise ValueError('Committed endpoints overlap')
        goals=[tasks.navigation_goal(r) for r in self.ids]
        fixed={positions[i] for i,g in enumerate(goals) if g is None}
        congestion=np.zeros(len(self.profile['layout'])*self.width)
        for p in positions:congestion[p]=self.move_time*.3
        routes=[];unreachable=0;queue_deferred=0
        for i,robot in enumerate(self.ids):
            goal=goals[i];start=positions[i]
            if goal is None:
                routes.append([start]);continue
            blocked=navigation_map(self.profile,physical[robot].get('attached_rack'))
            for cell in tasks.station_cells():
                if not tasks.may_enter(robot,cell):blocked[cell]=True
            for cell in fixed:
                if cell!=start:blocked.flat[cell]=True
            blocked.flat[start]=False
            target=goal[0]*self.width+goal[1]
            if blocked.flat[target]:
                routes.append([start]);unreachable+=1;continue
            heading=round(-physical[robot]['yaw']/(math.pi/2))%4
            if physical[robot].get('adg_pending'):
                heading=(int(starts[i]['smart_orientation'])-1)%4
            extra=blocked.copy()
            if self.waits[i]>=3 and self.last_targets[i] is not None:
                # As in DRAM's original timeout replanning, avoid the obstructed next resource.
                extra.flat[self.last_targets[i]]=True
                extra.flat[start]=False
            path=_dram.route(self.width,extra.reshape(-1).tolist(),self.lanes,start,target,heading,
                self.move_time,list(self.turn_times),congestion.tolist(),[])
            if not path and not np.array_equal(extra,blocked):
                path=_dram.route(self.width,blocked.reshape(-1).tolist(),self.lanes,start,target,heading,
                    self.move_time,list(self.turn_times),congestion.tolist(),[])
            if not path:path=[start];unreachable+=1
            flow=tasks.station_for(robot);job=tasks.jobs[robot]
            if job.phase=='WAIT_FOR_STATION' and job.station_arrived_at is None and flow.guided_queue and len(path)>1:
                # The existing physical FIFO dispatcher owns the final edge into Q1.
                path=path[:-1];queue_deferred+=1
            routes.append(path)
            for cell in path[1:]:congestion[cell]+=self.move_time*.15
        order=sorted(range(len(self.ids)),key=lambda i:(
            tasks.jobs[self.ids[i]].phase!='RETURN_HOME',-self.waits[i],(i-self.invocations)%len(self.ids)))
        allocation=_dram.allocate(routes,order,horizon,self.solver)
        paths=allocation['paths']
        for i,path in enumerate(paths):
            moved=any(a!=b for a,b in zip(path,path[1:]))
            self.waits[i]=0 if moved or len(routes[i])==1 else self.waits[i]+1
            self.last_targets[i]=routes[i][1] if len(routes[i])>1 else None
        self.invocations+=1
        result=[[[cell//self.width,cell%self.width,t,-1] for t,cell in enumerate(path)] for path in paths]
        # Fail before dispatch if the integration ever violates the shared traffic contract.
        for i,path in enumerate(result):
            for a,b in zip(path,path[1:]):
                if not permits(self.profile,tuple(a[:2]),tuple(b[:2])):raise ValueError('DRAM selected an illegal lane edge')
        return {'success':True,'congested':False,'plan':result},{
            'planning_ms':(time.perf_counter()-began)*1000,
            'dram_allocations':allocation['accepted'],'dram_blocked':allocation['blocked'],
            'allocation_history':allocation['allocation_history'],'unreachable_routes':unreachable,
            'queue_entry_deferred':queue_deferred,'solver':self.solver}
