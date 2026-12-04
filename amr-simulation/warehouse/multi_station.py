"""Independent station flows sharing fleet occupancy, rack ownership and controls."""
import math

from .runtime_control import ControlledTasks
from .station_routing import station_eta,motion_times,queue_eta
from .traffic import navigation_map


class MultiStationTasks:
    def __init__(self,profile,manifest,station_mode='throughput',station_assignment='adaptive',station_supply='calendar',service_information=None):
        if station_mode!='throughput':raise ValueError('Multiple workstations currently use throughput mode')
        if station_assignment not in {'fixed','adaptive'}:raise ValueError('Unknown station assignment')
        self.station_assignment=station_assignment
        if station_supply not in {'calendar','buffer'}:raise ValueError('Unknown station supply policy')
        self.station_supply=station_supply
        self.service_information=service_information
        stations=[(r,c) for r,line in enumerate(profile['layout']) for c,v in enumerate(line) if v=='g']
        groups={s:{} for s in stations}
        for i,(robot,jobs) in enumerate(manifest['jobs'].items()):groups[stations[i%len(stations)]][robot]=jobs
        self.flows=[ControlledTasks(profile,{**manifest,'jobs':jobs},station_mode,station)
                    for station,jobs in groups.items()]
        self.profile,self.manifest=profile,manifest
        self.jobs={r:j for flow in self.flows for r,j in flow.jobs.items()}
        self.by_robot={r:flow for flow in self.flows for r in flow.jobs}
        self.homes=self.flows[0].homes
        self.active={r:True for r in self.jobs};self.assignment_enabled=dict(self.active)
        self.paused={};self.rack_owners={};self.parking={};self.events=[]
        self.closed_cells=set();self.station_available=set();self.station_releasable=set();self.staging_releasable=set()
        self.assignment_deadline=None;self.assignments_stopped_at=None;self.now=0.
        self.pending_robots=set()
        self.request_coordination=False
        self.stopped_since={};self.next_admission=0.
        self.last_station_change={};self.next_rebalance=0.
        resources=[cell for flow in self.flows for cell in flow.station_cells()]
        if len(set(resources))!=len(resources):raise ValueError('Workstation entry/exit resources overlap')
        for flow in self.flows:
            for name in ('active','assignment_enabled','paused','rack_owners','parking','events'):setattr(flow,name,getattr(self,name))
            flow.all_station_cells=set(resources)

    def observe(self,sim_time,states):
        processing={r:(j.processing_started,j.processing_finished) for r,j in self.jobs.items() if j.phase=='PROCESS'}
        for flow in self.flows:
            for name in ('closed_cells','station_available','station_releasable','staging_releasable','assignment_deadline'):
                setattr(flow,name,getattr(self,name))
            flow.observe(sim_time,states)
        self.now=sim_time
        if self.service_information is not None:
            for robot,(started,previous) in processing.items():
                finished=self.jobs[robot].processing_finished
                if finished is not None and finished!=previous:
                    self.service_information.completed(self.by_robot[robot].station,started,finished)
        cfg=self.profile['robot']
        transit=self._transit()
        for robot,state in states.items():
            if (robot in transit and state.get('attached_rack') and math.hypot(state['vx'],state['vy'])<cfg['speed_tolerance'] and
                    abs(state['w'])<cfg['angular_speed_tolerance']):self.stopped_since.setdefault(robot,sim_time)
            else:self.stopped_since.pop(robot,None)
        if self.station_assignment=='adaptive' and sim_time>=self.next_rebalance:
            self.next_rebalance=sim_time+1.;self._rebalance()
        for robot,job in self.jobs.items():
            flow=self.by_robot[robot]
            if job.phase=='JACK_UP' and robot not in self.pending_robots and (
                    self.parking.get(robot) in self.closed_cells or
                    flow.guided_queue and any(cell in self.closed_cells for cell in flow.holding)):
                self.parking.pop(robot,None);job.station_selected=False
            if job.phase=='JACK_UP' and robot not in self.parking and not job.station_selected and robot not in self.pending_robots:
                job.phase='WAIT_FOR_PICKUP';job.waiting_since=sim_time
                self.events.append({'sim_time':sim_time,'robot':robot,'event':'pickup_waiting_for_queue','rack':job.rack})
        waiting={r for r,j in self.jobs.items() if j.phase=='WAIT_FOR_PICKUP' and self.active[r] and
                 r not in self.paused and r not in self.pending_robots}
        if waiting and sim_time<self.next_admission:waiting.clear()
        elif waiting:self.next_admission=sim_time+.5
        while waiting and not self.request_coordination:
            selected=self.pickup_candidate(waiting)
            if selected is None:break
            robot,choice=selected
            self._assign_choice(robot,choice,reserve_queue=True)
            self.jobs[robot].phase='JACK_UP';waiting.remove(robot)
            self.events.append({'sim_time':sim_time,'robot':robot,'event':'pickup_admitted',
                                'berth':list(self.parking.get(robot,choice[-1]))})
        if self.assignment_deadline is not None and sim_time>=self.assignment_deadline:
            self.assignments_stopped_at=self.flows[0].assignments_stopped_at

    def pickup_candidate(self,waiting):
        """Original calendar policy: rank eligible trips, then recheck after each grant."""
        choices=[]
        for robot in waiting:
            choice=self._station_choice(robot,reserve_queue=True)
            if choice is not None:
                age=self.now-self.jobs[robot].waiting_since
                choices.append((choice[0]-.25*age,choice[1],robot,choice))
        if not choices:return None
        _,_,robot,choice=min(choices,key=lambda item:item[:3])
        return robot,choice

    def station_for(self,robot):return self.by_robot[robot]
    def station_flows(self):return self.flows
    def station_cells(self):return tuple(cell for flow in self.flows for cell in flow.station_cells())
    def navigation_goal(self,robot):return self.by_robot[robot].navigation_goal(robot)
    def queue_goal(self,robot):return self.by_robot[robot].queue_goal(robot)
    def raw_navigation_goal(self,robot):return self.by_robot[robot].raw_navigation_goal(robot)
    def next_navigation_goal(self,robot):return self.by_robot[robot].next_navigation_goal(robot)
    def station_guided(self,robot):return self.by_robot[robot].station_guided(robot)
    def station_alignment(self,robot):return self.by_robot[robot].station_alignment(robot)
    def station_priority(self,robot):return self.by_robot[robot].station_priority(robot)
    def station_route(self,robot,position):return self.by_robot[robot].station_route(robot,position)
    def primitive_completed(self,robot,primitive,success,loaded):
        if primitive=='JACK_UP' and success and loaded and self.station_assignment=='adaptive' and robot not in self.parking and not self.jobs[robot].station_selected:
            self.assign_station(robot)
        return self.by_robot[robot].primitive_completed(robot,primitive,success,loaded)

    def assign_station(self,robot,reserve_queue=False):
        choice=self._station_choice(robot,reserve_queue)
        if choice is None:return False
        self._assign_choice(robot,choice,reserve_queue)
        return True

    def _travel(self,robot,goal,permitted):
        flow=self.by_robot[robot];state=flow.states[robot];pitch=self.profile['cell_pitch']
        position=(round(-state['y']/pitch),round(state['x']/pitch))
        view=navigation_map(self.profile,self.jobs[robot].rack)
        for cell in set(self.station_cells())-set(permitted):view[cell]=True
        view[position]=False
        for cell in self.closed_cells:view[cell]=True
        return station_eta(self.profile,position,goal,state['yaw'],view,traffic=flow.traffic)

    def _transit(self):
        return {r for r,j in self.jobs.items() if j.phase in {'CLEAR_STATION','RETURN_HOME','JACK_DOWN'} or
                 j.phase=='WAIT_FOR_STATION' and j.station_arrived_at is None or
                 j.phase=='JACK_UP' and j.station_selected}

    def _transit_room(self):
        transit=self._transit()
        stalled=sum(self.now-self.stopped_since.get(r,self.now)>=3 for r in transit)
        budget=max(len(self.flows),max(2*len(self.flows),math.ceil(.75*len(self.jobs)))-stalled)
        return len(transit)<budget

    def _inlet_delay(self,flow):
        pitch=self.profile['cell_pitch'];delay=0.
        for robot in self._transit():
            state=flow.states.get(robot)
            if (state and state.get('attached_rack') and -state['y']/pitch>=flow.station[0]-2 and
                    abs(state['x']/pitch-flow.holding[-1][1])<=2.5):
                delay=max(delay,min(30.,max(0.,self.now-self.stopped_since.get(robot,self.now)-3)))
        return delay

    def _rebalance(self):
        move,turn=motion_times(self.profile)
        for robot in sorted(self.jobs,key=lambda r:(self.stopped_since.get(r,self.now),r)):
            job=self.jobs[robot];old=self.by_robot[robot]
            if (not old.guided_queue or job.phase!='WAIT_FOR_STATION' or job.station_arrived_at is not None or
                    not self.active[robot] or robot in self.paused or robot in self.pending_robots or robot in self.parking or
                    self.now-self.stopped_since.get(robot,self.now)<3 or
                    self.now-self.last_station_change.get(robot,0.)<10):continue
            state=old.states[robot];pitch=self.profile['cell_pitch']
            cell=(round(-state['y']/pitch),round(state['x']/pitch))
            if state.get('attached_rack')!=job.rack or cell in self.station_cells() or not old.at(robot,cell):continue
            choices=[c for c in self._station_choices(robot) if c[-2].guided_queue]
            if not choices:continue
            best=min(choices,key=lambda c:c[:3]);previous=next((c for c in choices if c[-2] is old),None)
            gain=previous[0]-best[0] if previous is not None else None
            if best[-2] is old or gain is not None and gain<=2*move+turn[1]:continue
            self._assign_choice(robot,best,False)
            self.events.append({'sim_time':self.now,'robot':robot,'event':'station_reassigned',
                                'previous_station':list(old.station),'station':list(best[-2].station),
                                'estimated_gain_seconds':gain})
            break

    def _duration(self,job):
        return job.processing_seconds if self.service_information is None else self.service_information.mean

    def _remaining(self,job):
        elapsed=max(0.,self.now-job.processing_started)
        return (max(0.,job.processing_seconds-elapsed) if self.service_information is None
                else self.service_information.remaining(elapsed))

    def _supply(self,flow,exclude=None,candidate_eta=None,include_incoming=True):
        move,turn=motion_times(self.profile);exchange=2*move
        route=list(reversed(flow.holding))+[flow.entry]
        queue_transit=queue_eta(self.profile,route)
        ready=[];incoming=[];available=0.
        inlet_free=0. if flow.holding_candidate(exclude) is not None else move+turn[1]
        for robot,job in flow.jobs.items():
            if robot==exclude:continue
            if job.phase=='PROCESS':available=self._remaining(job)+exchange
            elif job.phase=='CLEAR_STATION':available=max(available,exchange)
            elif job.phase=='GO_TO_STATION':
                available=max(available,self._travel(robot,flow.station,[flow.entry,flow.station])+self._duration(job)+move)
            elif job.phase in {'STAGE','READY_STAGE'}:
                ready.append((self._travel(robot,flow.entry,[*flow.holding,flow.entry]),self._duration(job)))
            elif job.phase in {'JACK_UP','WAIT_FOR_STATION'} and job.station_selected:
                if job.station_arrived_at is not None:
                    state=flow.states[robot];pitch=self.profile['cell_pitch']
                    cell=(round(-state['y']/pitch),round(state['x']/pitch))
                    eta=queue_eta(self.profile,route[route.index(cell):],state['yaw'])
                    ready.append((eta,self._duration(job)))
                else:
                    if not include_incoming:continue
                    eta=self._travel(robot,flow.holding[-1],[flow.holding[-1]])+self._inlet_delay(flow)
                    if job.phase=='JACK_UP':eta+=self.profile['robot']['jack_up_seconds']
                    incoming.append((eta,robot,self._duration(job)))
        if candidate_eta is not None:incoming.append((candidate_eta,exclude,None))
        arrival=None
        for when,robot,duration in sorted(incoming):
            join=max(when,inlet_free)
            if robot==exclude:arrival=join+queue_transit
            else:ready.append((join+queue_transit,duration))
            # One shared Q1 can accept only one physical departure at a time.
            inlet_free=join+move+turn[1]
        return available,queue_transit,exchange,sorted(ready),arrival

    def replenishment_priorities(self):
        priorities={}
        for flow in self.flows:
            if not flow.guided_queue or any(cell in self.closed_cells for cell in flow.station_cells()):continue
            available,traversal,exchange,ready,_=self._supply(flow,include_incoming=False)
            for when,duration in ready:available=max(available,when)+duration+exchange
            candidates=[]
            for robot,job in flow.jobs.items():
                if (job.phase!='WAIT_FOR_STATION' or job.station_arrived_at is not None or
                        not self.active[robot] or robot in self.paused or robot in self.parking or
                        flow.states.get(robot,{}).get('attached_rack')!=job.rack):continue
                eta=self._travel(robot,flow.holding[-1],[flow.holding[-1]])+self._inlet_delay(flow)
                if math.isfinite(eta):candidates.append((eta,robot))
            if not candidates:continue
            eta,robot=min(candidates)
            arrival=eta+traversal
            # One early delivery per station builds supply without promoting every approach.
            if arrival+self._duration(self.jobs[robot])+exchange>=available:
                priorities[robot]=1e4+min(1000.,max(0.,arrival-available))
        return priorities

    def _station_choice(self,robot,reserve_queue=False):
        return min(self._station_choices(robot,reserve_queue),key=lambda choice:choice[:3],default=None)

    def _station_choices(self,robot,reserve_queue=False):
        old=self.by_robot[robot];job=self.jobs[robot]
        if job.phase not in {'JACK_UP','WAIT_FOR_PICKUP'} and not (
                job.phase=='WAIT_FOR_STATION' and job.station_arrived_at is None):
            raise ValueError('Station choice requires pickup readiness or an unqueued approach')
        if robot in self.parking or any(robot in {f.station_owner,f.staging_owner} for f in self.flows):
            raise ValueError('Cannot transfer a robot with existing station resources')
        incoming={'JACK_UP','WAIT_FOR_STATION','STAGE','READY_STAGE','GO_TO_STATION'}
        berths={}
        if reserve_queue:
            for flow in self.flows:
                if flow.guided_queue:
                    # Physical Q1 occupancy controls movement, not a future delivery's release.
                    if not any(cell in self.closed_cells for cell in flow.holding):berths[flow]=flow.holding[-1]
                elif sum(other.phase in incoming for other in flow.jobs.values())<len(flow.holding)+1:
                    berths[flow]=flow.holding_candidate(robot)
        if reserve_queue and not any(cell is not None for cell in berths.values()):return []
        state=old.states[robot];pitch=self.profile['cell_pitch'];cfg=self.profile['robot']
        position=(round(-state['y']/pitch),round(state['x']/pitch))
        blocked=navigation_map(self.profile,job.rack)
        for row,col in self.closed_cells|set(self.station_cells()):blocked[row,col]=True
        home=self.homes[job.rack]
        transfer=2*pitch/cfg['max_speed']+2*cfg['max_speed']/(cfg['acceleration']*cfg['acceleration_command_fraction'])
        choices=[]
        transit_room=self._transit_room() if reserve_queue else True
        for flow in self.flows:
            if self.station_assignment=='fixed' and flow is not old:continue
            if flow.entry in self.closed_cells or flow.station in self.closed_cells or flow.approach in self.closed_cells:continue
            if flow.guided_queue and any(cell in self.closed_cells for cell in flow.holding):continue
            berth=berths.get(flow)
            if reserve_queue and berth is None:continue
            if flow.guided_queue and reserve_queue and not transit_room:continue
            view=blocked.copy()
            for r,c in ([flow.holding[-1]] if flow.guided_queue else [flow.entry,*flow.holding]):
                if (r,c) not in self.closed_cells:view[r,c]=False
            eta=station_eta(self.profile,position,flow.holding[-1] if flow.guided_queue else flow.entry,state['yaw'],view,traffic=old.traffic)
            return_view=blocked.copy();return_view[flow.approach]=False
            return_eta=station_eta(self.profile,flow.approach,home,0.,return_view,traffic=old.traffic)
            if flow.guided_queue:
                eta+=self._inlet_delay(flow)
                pickup=0. if state.get('attached_rack') else self.profile['robot']['jack_up_seconds']
                available,queue_transit,exchange,ready,arrival=self._supply(flow,robot,eta+pickup)
                # An earlier delivery can fill a gap before a distant assigned robot arrives.
                for when,duration in ready:
                    if when>arrival:break
                    available=max(available,when)+duration+exchange
                start=max(arrival,available)
                if reserve_queue and start-arrival>2*(self._duration(job)+exchange):continue
                score=start+self._duration(job)+return_eta
                if self.station_supply=='buffer':
                    physical_available,_,_,physical_ready,_=self._supply(flow,robot,include_incoming=False)
                    for when,duration in physical_ready:
                        physical_available=max(physical_available,when)+duration+exchange
                    # Favor a rack that can replenish actual service coverage, while limiting loads released toward it.
                    score+=2*max(0.,arrival-physical_available)
                    supplied=[when for when,duration in ready]
                    target=min(3,len(flow.holding)+1)
                    fills_gap=bool(supplied) and arrival+self._duration(job)+exchange<min(supplied)
                    if reserve_queue and len(supplied)>=target and not fills_gap:continue
                if math.isfinite(score):choices.append((score,eta,flow.station,flow,berth))
                continue
            backlog=0.
            for other in flow.jobs.values():
                if other is job:continue
                if other.phase=='PROCESS':backlog+=self._remaining(other)+transfer/2
                elif other.phase=='CLEAR_STATION':backlog+=transfer/2
                elif other.phase in {'JACK_UP','WAIT_FOR_STATION','STAGE','READY_STAGE','GO_TO_STATION'}:
                    backlog+=self._duration(other)+transfer
            score=max(eta,backlog)+self._duration(job)+return_eta
            if math.isfinite(score):choices.append((score,eta,flow.station,flow,berth))
        return choices

    def _assign_choice(self,robot,choice,reserve_queue):
        old=self.by_robot[robot]
        score,eta,station,new,berth=choice
        if new is not old:
            new.jobs[robot]=old.jobs.pop(robot)
            new.manifest['jobs'][robot]=old.manifest['jobs'].pop(robot)
            self.by_robot[robot]=new
        if reserve_queue:
            self.jobs[robot].station_selected=True
            if not new.guided_queue:self.parking[robot]=berth
        self.last_station_change[robot]=self.now
        self.events.append({'sim_time':self.now,'robot':robot,'event':'station_assigned','station':list(station),
                            'previous_station':list(old.station),'estimated_completion_seconds':score,
                            'inbound_eta_seconds':eta,'assignment':self.station_assignment})

    def may_enter(self,robot,cell):
        for flow in self.flows:
            if tuple(cell) in flow.station_cells():
                return robot in flow.jobs and flow.may_enter(robot,cell)
        return True

    def snapshot(self):
        owners={str(f.station):f.station_owner for f in self.flows if f.station_owner is not None}
        stagers={str(f.station):f.staging_owner for f in self.flows if f.staging_owner is not None}
        return {'robots':{r:f.snapshot()['robots'][r] for r,f in self.by_robot.items()},
                'rack_owners':dict(self.rack_owners),'parking':dict(self.parking),
                'station_owner':owners or None,'staging_owner':stagers or None,
                'station_queue':[r for f in self.flows for r in f.station_queue],
                'station_available':sorted(self.station_available),'station_mode':'throughput',
                'stations':{str(f.station):{'robots':list(f.jobs),'holding':f.holding,'guided_queue':f.guided_queue} for f in self.flows},
                'active':dict(self.active),'assignment_enabled':dict(self.assignment_enabled),'paused':dict(self.paused),
                'station_assignment':self.station_assignment,
                'assignment_deadline':self.assignment_deadline,'assignments_stopped_at':self.assignments_stopped_at}


def controlled_tasks(profile,manifest,station_mode,station_assignment='adaptive',station_supply='calendar',task_assignment='fixed',service_information=None):
    if 'service_condition' in manifest and (service_information is None or task_assignment!='fixed'):
        raise ValueError('Versioned job/station services require the common causal provider and fixed job assignment')
    if task_assignment not in {'fixed','pooled'}:raise ValueError('Unknown task assignment')
    if station_supply not in {'calendar','buffer'}:raise ValueError('Unknown station supply policy')
    single=sum(row.count('g') for row in profile['layout'])==1
    tasks=(ControlledTasks(profile,manifest,station_mode) if single else
           MultiStationTasks(profile,manifest,station_mode,station_assignment,station_supply,service_information))
    tasks.service_information=service_information
    if task_assignment=='pooled':
        from .dispatch import SharedJobPool
        tasks.pending_robots=set()
        tasks.job_pool=SharedJobPool(tasks)
        for flow in tasks.station_flows():flow.job_source=tasks.job_pool
    return tasks
