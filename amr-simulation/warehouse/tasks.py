"""Lifelong rack jobs with physical completion and exclusive station ownership."""
from collections import deque
from dataclasses import asdict, dataclass
import math
import random

from .config import cell_xy, profile_hash, rack_homes,wrap_angle
from .coordination import Bounds, footprint
from .traffic import lane_mask,station_queue,permits,MOVES


def job_manifest(profile, robot_ids, seed, jobs_per_robot=20):
    rng = random.Random(seed)
    racks = list(rack_homes(profile))
    rng.shuffle(racks)
    if not robot_ids or len(robot_ids)>len(racks) or jobs_per_robot<1:
        raise ValueError('Invalid manifest dimensions')
    jobs = {}
    for index,robot in enumerate(robot_ids):
        choices = racks[index::len(robot_ids)]
        jobs[robot] = [{'rack':choices[j%len(choices)], 'processing_seconds':rng.uniform(
            profile['station']['processing_min_seconds'], profile['station']['processing_max_seconds'])}
            for j in range(jobs_per_robot)]
    return {'profile_sha256':profile_hash(profile),'seed':seed,'jobs':jobs}


@dataclass
class RobotJob:
    index: int = 0
    phase: str = 'IDLE'
    rack: str = ''
    processing_seconds: float = 0
    processing_started: float | None = None
    processing_finished: float | None = None
    completed: int = 0
    holding_exit: tuple | None = None
    station_arrived_at: float | None = None
    waiting_since: float | None = None
    station_selected: bool = False


class TaskManager:
    def __init__(self, profile, manifest, station_mode='arrival', station_cell=None):
        if manifest['profile_sha256'] != profile_hash(profile):
            raise ValueError('Workload/robot profile mismatch')
        self.profile, self.manifest = profile, manifest
        self.traffic=lane_mask(profile)
        self.homes = rack_homes(profile)
        stations=[(r,c) for r,line in enumerate(profile['layout']) for c,v in enumerate(line) if v=='g']
        if "service_condition" in manifest:raise ValueError("This runtime uses the original seeded 5–10 second service jobs")
        self.station = tuple(station_cell) if station_cell is not None else stations[0]
        if self.station not in stations:raise ValueError('Unknown workstation cell')
        self.approach=(self.station[0]-1,self.station[1]) if station_cell is not None else (profile['station']['approach_row'],profile['station']['approach_col'])
        if (abs(self.approach[0]-self.station[0])+abs(self.approach[1]-self.station[1])!=1 or
                profile['layout'][self.approach[0]][self.approach[1]]!='.'):
            raise ValueError('Station approach must be an adjacent free cell')
        self.jobs = {robot:RobotJob() for robot in manifest['jobs']}
        self.rack_owners = {}
        self.station_owner = None
        self.station_queue = deque()
        self.station_available = set(self.jobs)
        self.station_releasable = set()
        self.closed_cells = set()
        self.parking={}
        self.events = []
        self.states = {}
        self.job_source = None
        self.now = 0.0
        # None preserves the original timer backend; execution-policy runs use job-bound events.
        self.processing_completions = None
        # Expanded execution owns admissions; observation still reconciles physical acknowledgments.
        self.request_coordination = False
        self.route_requests = set()
        # Holding cells are in the station row, away from its approach aisle.
        self.holding = [(self.station[0],c) for c,v in enumerate(profile['layout'][self.station[0]]) if v=='.']
        if station_mode not in {'arrival','throughput'}:raise ValueError('Unknown station mode')
        if station_mode=='arrival' and len(self.holding)<len(self.jobs):
            raise ValueError('Insufficient station holding cells for this pilot fleet')
        self.station_mode=station_mode
        self.staging_owner=None
        self.staging_releasable=set()
        self.guided_queue=False
        if station_mode=='throughput':
            row,col=self.station
            self.entry=(row,col-1);self.approach=(row,col+1)
            if any(not (0<=r<len(profile['layout']) and 0<=c<len(profile['layout'][0])) or
                   profile['layout'][r][c]!='.' for r,c in (self.entry,self.approach)):
                raise ValueError('Throughput mode needs free entry/exit cells on both sides of the station')
            # Keep the exit side clear; excess jobs wait at their current position.
            self.holding=sorted((p for p in self.holding if p[1]<self.entry[1]),
                                key=lambda p:(abs(p[1]-self.entry[1]),p))
            queue=(row-1,col-1)
            if queue[0]>=0 and queue[1]>=0 and profile['layout'][queue[0]][queue[1]]=='.':
                self.holding=[queue]
            slots,self.guided_queue=station_queue(profile,self.station)
            if self.guided_queue:self.holding=slots
        self.all_station_cells=set(self.station_cells())

    def event(self, robot, kind, **details):
        self.events.append({'sim_time':self.now,'robot':robot,'event':kind,**details})

    def assign(self, robot):
        job = self.jobs[robot]
        if job.phase != 'IDLE' or job.index>=len(self.manifest['jobs'][robot]):
            return
        description = self.job_source(robot) if self.job_source is not None else self.manifest['jobs'][robot][job.index]
        if description is None:return
        rack = description['rack']
        if rack not in self.homes or not 5<=description['processing_seconds']<=10:
            raise ValueError('Invalid rack or workstation duration')
        if rack in self.rack_owners:
            return
        self.rack_owners[rack] = robot
        job.phase, job.rack, job.processing_seconds = 'GO_TO_RACK', rack, description['processing_seconds']
        job.processing_started = job.processing_finished = None
        job.station_arrived_at = None
        job.holding_exit = None
        job.waiting_since = None
        job.station_selected = False
        self.event(robot,'assigned',rack=rack,job_index=job.index,processing_seconds=job.processing_seconds,
                   **({'source_task_id':description['source_task_id']} if 'source_task_id' in description else {}))

    def at(self, robot, cell):
        physical = self.states.get(robot)
        if physical is None:
            return False
        x,y = cell_xy(self.profile,*cell)
        return (math.hypot(physical['x']-x,physical['y']-y)<=self.profile['robot']['position_tolerance']+0.003 and
                math.hypot(physical['vx'],physical['vy'])<self.profile['robot']['speed_tolerance'] and
                abs(physical['w'])<self.profile['robot']['angular_speed_tolerance'])

    def reserve_holding(self, robot):
        if robot in self.parking and self.parking[robot] in self.closed_cells:
            del self.parking[robot]
        if robot in self.parking:return
        if self.guided_queue and not self.at(robot,self.holding[-1]):return
        cell=self.holding_candidate(robot)
        if cell is not None:self.parking[robot]=cell

    def holding_candidate(self, robot, cells=None):
        half=self.profile['cell_pitch']/2
        if cells is None:
            # Q1 is shared by inbound goals; only physical arrivals own queue boxes.
            cells=[self.holding[-1]] if self.guided_queue else self.holding
        if not self.guided_queue and self.station_mode=='throughput' and robot in self.states:
            s=self.states[robot]
            cells=sorted(cells,key=lambda p:math.hypot(cell_xy(self.profile,*p)[0]-s['x'],cell_xy(self.profile,*p)[1]-s['y']))
        for cell in cells:
            if cell in self.parking.values() or cell in self.closed_cells:continue
            x,y=cell_xy(self.profile,*cell)
            berth=Bounds(x-half,y-half,x+half,y+half)
            if any(berth.overlaps(footprint(self.profile,s,bool(s.get('attached_rack'))))
                   for other,s in self.states.items() if other!=robot):continue
            return cell
        return None

    def enqueue(self, robot):
        job=self.jobs[robot]
        if job.station_arrived_at is None:
            job.station_arrived_at=self.now
            self.event(robot,'station_queued',rack=job.rack,berth=self.parking[robot])
        if robot not in self.station_queue:
            self.station_queue.append(robot)
            self.station_queue=deque(sorted(self.station_queue,key=lambda r:(self.jobs[r].station_arrived_at,r)))

    def observe(self, sim_time, states):
        if not math.isfinite(sim_time) or sim_time<self.now:
            raise ValueError('Task clock must be finite and monotonic')
        self.now = sim_time
        self.states.update({r:dict(s) for r,s in states.items()})
        owner=self.station_owner
        if (owner is not None and owner not in self.station_available and owner in self.station_releasable and
                self.jobs[owner].phase in {'CLEAR_HOLDING','GO_TO_APPROACH','GO_TO_STATION'}):
            self.station_owner=None
            self.jobs[owner].phase='WAIT_FOR_STATION'
            self.reserve_holding(owner)
            self.enqueue(owner)
            self.event(owner,'station_admission_revoked',reason='robot_or_station_route_unavailable')
        if self.station_owner is not None:
            robot = self.station_owner
            job = self.jobs[robot]
            if job.phase in {'CLEAR_STATION','RETURN_HOME'} and robot in states:
                x,y = cell_xy(self.profile,*self.station)
                physical = states[robot]
                if math.hypot(physical['x']-x,physical['y']-y)>=self.profile['cell_pitch']*0.95:
                    self.event(robot,'station_cleared')
                    self.station_owner = None
        for robot,job in self.jobs.items():
            self.assign(robot)
            if job.phase=='GO_TO_RACK' and self.at(robot,self.homes[job.rack]):
                job.phase='WAIT_FOR_PICKUP' if self.request_coordination else 'JACK_UP'
                if self.request_coordination:
                    job.waiting_since=self.now
                    self.event(robot,'pickup_waiting_for_queue',rack=job.rack)
            elif job.phase=='WAIT_FOR_STATION':
                self.reserve_holding(robot)
                if robot in states and robot in self.parking and self.at(robot,self.parking[robot]):
                    if states[robot].get('attached_rack')!=job.rack:
                        raise ValueError('Queue arrival without the assigned rack')
                    self.enqueue(robot)
            elif job.phase=='CLEAR_HOLDING' and self.at(robot,job.holding_exit):
                # Keep the berth assigned until its departing robot is physically clear.
                self.parking.pop(robot)
                job.phase='GO_TO_APPROACH'
            elif job.phase=='STAGE' and robot in states and self.at(robot,self.entry):
                if states[robot].get('attached_rack')!=job.rack:raise ValueError('Staging without the assigned rack')
                self.parking[robot]=self.entry
                self.enqueue(robot)
                if abs(wrap_angle(states[robot]['yaw']))<=self.profile['robot']['yaw_tolerance']:
                    job.phase='READY_STAGE'
                    self.event(robot,'station_staged',rack=job.rack)
            elif job.phase=='GO_TO_APPROACH' and self.at(robot,self.approach):
                job.phase='GO_TO_STATION'
            elif job.phase=='GO_TO_STATION' and self.station_owner==robot and self.at(robot,self.station):
                if states.get(robot,{}).get('attached_rack')!=job.rack:
                    raise ValueError('Station arrival without the assigned rack')
                job.phase='PROCESS'
                job.processing_started=self.now
                self.event(robot,'processing_started',rack=job.rack,duration=job.processing_seconds,station=list(self.station))
            elif job.phase=='PROCESS' and self.processing_complete(robot):
                job.phase='CLEAR_STATION'
                job.processing_finished=self.now
                self.event(robot,'processing_finished',rack=job.rack,station=list(self.station))
            elif job.phase=='CLEAR_STATION' and self.at(robot,self.approach):
                job.phase='RETURN_HOME'
            elif job.phase=='RETURN_HOME' and self.at(robot,self.homes[job.rack]):
                job.phase='JACK_DOWN'
        if self.station_mode=='throughput':
            self.schedule_throughput(states)
            return
        if self.station_owner is None:
            for robot in self.station_queue:
                if (robot not in states or robot not in self.station_available or robot not in self.parking or
                        not self.at(robot,self.parking[robot])):continue
                self.station_owner=robot
                self.station_queue.remove(robot)
                job=self.jobs[robot]
                job.holding_exit=(self.approach[0],self.parking[robot][1])
                job.phase='CLEAR_HOLDING'
                self.event(robot,'station_admitted',arrived_at=job.station_arrived_at)
                break

    def processing_complete(self, robot):
        job = self.jobs[robot]
        if self.processing_completions is None:
            return self.now-job.processing_started >= job.processing_seconds
        return (robot, job.index, job.rack) in self.processing_completions

    def primitive_completed(self, robot, primitive, success, loaded):
        job=self.jobs[robot]
        if not success:
            self.event(robot,'execution_interrupted',phase=job.phase,primitive=primitive)
            return
        if primitive=='JACK_UP':
            if job.phase!='JACK_UP' or not loaded or not self.at(robot,self.homes[job.rack]):
                raise ValueError('Pickup acknowledgment violates job state')
            job.phase='WAIT_FOR_STATION'
            job.waiting_since=self.now
            self.reserve_holding(robot)
            self.event(robot,'picked_up',rack=job.rack)
        elif primitive=='JACK_DOWN':
            if job.phase!='JACK_DOWN' or loaded or not self.at(robot,self.homes[job.rack]) or job.processing_finished is None:
                raise ValueError('Job cannot complete before processing and original-home lowering')
            del self.rack_owners[job.rack]
            self.event(robot,'completed',rack=job.rack,job_index=job.index)
            job.completed+=1
            job.index+=1
            job.phase='IDLE'

    def navigation_goal(self, robot):
        job=self.jobs[robot]
        if self.guided_queue:
            if job.phase=='WAIT_FOR_STATION':
                return self.holding[-1] if job.station_arrived_at is None else None
            if job.phase in {'STAGE','GO_TO_STATION','CLEAR_STATION'}:return None
        if job.phase=='GO_TO_RACK' or job.phase=='RETURN_HOME':
            return self.homes[job.rack]
        if job.phase=='GO_TO_STATION':
            return self.station
        if job.phase=='STAGE':return self.entry
        if job.phase=='CLEAR_HOLDING':return job.holding_exit
        if job.phase in {'GO_TO_APPROACH','CLEAR_STATION'}:return self.approach
        if job.phase=='WAIT_FOR_STATION':
            return self.parking.get(robot)
        return None

    def queue_inlets(self):
        """Legal final edges from ordinary aisles into this queue's Q1."""
        if not self.guided_queue:return []
        q1=self.holding[-1];h,w=len(self.profile['layout']),len(self.profile['layout'][0])
        return [(source,q1) for dr,dc in MOVES[1:] for source in [(q1[0]+dr,q1[1]+dc)]
                if 0<=source[0]<h and 0<=source[1]<w and self.profile['layout'][source[0]][source[1]]=='.'
                and source not in self.all_station_cells and permits(self.profile,source,q1)]

    def queue_goal(self,robot):
        """Local controller targets; the route planner stops at Q1."""
        if not self.guided_queue:return None
        job=self.jobs[robot]
        if job.phase=='WAIT_FOR_STATION':
            if job.station_arrived_at is not None:
                target=self.parking.get(robot);state=self.states.get(robot)
                if state and target in self.holding:
                    pitch=self.profile['cell_pitch'];cell=(round(-state['y']/pitch),round(state['x']/pitch))
                    if cell in self.holding:
                        # A box may close after the segment was chosen but before dispatch.
                        remaining=self.holding[self.holding.index(target):self.holding.index(cell)]
                        if any(box in self.closed_cells for box in remaining):return None
                return target
            state=self.states.get(robot);pitch=self.profile['cell_pitch']
            if state and state.get('attached_rack')==job.rack:
                source=(round(-state['y']/pitch),round(state['x']/pitch))
                if ((source,self.holding[-1]) in self.queue_inlets() and self.at(robot,source) and
                        self.holding_candidate(robot) is not None):return self.holding[-1]
        return {'STAGE':self.entry,'GO_TO_STATION':self.station,'CLEAR_STATION':self.approach}.get(job.phase)

    def may_enter(self,robot,cell):
        if self.station_mode=='throughput':
            if self.guided_queue and tuple(cell) in self.holding:
                # The planner can reach Q1, but cannot choose a path inside the queue.
                return self.jobs[robot].phase=='WAIT_FOR_STATION' and tuple(cell)==self.holding[-1]
            if tuple(cell)==self.entry:return robot in {self.staging_owner,self.station_owner}
            if tuple(cell)==self.approach:
                return self.jobs[robot].phase=='CLEAR_STATION'
        if tuple(cell)!=self.station:return True
        return self.station_owner==robot and self.jobs[robot].phase in {'GO_TO_STATION','PROCESS'}

    def next_navigation_goal(self,robot):
        phase=self.jobs[robot].phase
        if phase=='CLEAR_HOLDING':return self.approach
        if phase=='GO_TO_APPROACH':return self.station
        if phase=='CLEAR_STATION':return self.homes[self.jobs[robot].rack]
        # Lifting, processing and admission require an acknowledgment before a new goal exists.
        return None

    def snapshot(self):
        return {'robots':{r:asdict(j) for r,j in self.jobs.items()},'rack_owners':dict(self.rack_owners),
                'station_owner':self.station_owner,'station_queue':list(self.station_queue),'parking':dict(self.parking),
                'station_available':sorted(self.station_available),'station_mode':self.station_mode,
                'staging_owner':self.staging_owner,'guided_queue':self.guided_queue,'queue_cells':self.holding}

    def station_cells(self):
        cells=(self.station,self.entry,self.approach) if self.station_mode=='throughput' else (self.station,)
        return cells+tuple(self.holding) if self.guided_queue else cells

    def station_for(self,robot):return self

    def station_flows(self):return (self,)

    def station_route(self,robot,position):
        if self.station_mode=='throughput':return [position,self.entry,self.station,self.approach]
        berth=self.parking.get(robot);phase=self.jobs[robot].phase;route=[position]
        if phase=='WAIT_FOR_STATION' and berth is not None:route.append((self.approach[0],berth[1]))
        elif phase=='CLEAR_HOLDING':route.append(self.jobs[robot].holding_exit)
        return route+[self.approach,self.station]

    def station_guided(self,robot):
        if self.station_mode!='throughput':return False
        s=self.states.get(robot)
        if s is None:return False
        return -s['y']/self.profile['cell_pitch']>=self.station[0]-1.05 or self.jobs[robot].phase in {'WAIT_FOR_STATION','STAGE','GO_TO_STATION','CLEAR_STATION'}

    def station_alignment(self,robot):
        if self.station_mode!='throughput' or self.jobs[robot].phase!='STAGE' or not self.at(robot,self.entry):return None
        delta=wrap_angle(-self.states[robot]['yaw'])
        if abs(delta)<=self.profile['robot']['yaw_tolerance']:return None
        return 'TURN_180' if abs(abs(delta)-math.pi)<.04 else 'TURN_LEFT' if delta>0 else 'TURN_RIGHT'

    def station_priority(self,robot):
        if self.station_mode!='throughput':return 3
        if self.jobs[robot].phase=='RETURN_HOME' and self.station_guided(robot):return 0
        return {'CLEAR_STATION':0,'GO_TO_STATION':1,'STAGE':2}.get(self.jobs[robot].phase,3)

    def schedule_throughput(self,states):
        # A berth remains owned until fresh physical clearance, including while transferring to the front buffer.
        for robot in (self.station_owner,self.staging_owner):
            if robot is None or robot not in states or robot not in self.parking:continue
            x,y=cell_xy(self.profile,*self.parking[robot])
            if math.hypot(states[robot]['x']-x,states[robot]['y']-y)>=self.profile['cell_pitch']*.95:
                del self.parking[robot]
        if self.guided_queue:
            waiting=sorted((self.holding.index(cell),robot) for robot,cell in self.parking.items()
                if robot in self.jobs and self.jobs[robot].phase=='WAIT_FOR_STATION' and cell in self.holding)
            for index,robot in waiting:
                if index and self.at(robot,self.parking[robot]):
                    source=self.holding[index];target=source
                    direction=tuple(b-a for a,b in zip(source,self.holding[index-1]))
                    for cell in reversed(self.holding[:index]):
                        if (tuple(b-a for a,b in zip(target,cell))!=direction or
                                self.holding_candidate(robot,[cell]) is None):break
                        target=cell
                    if target!=source:
                        self.parking[robot]=target
                        self.event(robot,'queue_advanced',berth=list(target),station=list(self.station))
        if self.request_coordination:
            return
        robot=self.staging_owner
        if (not self.guided_queue and robot is not None and robot not in self.station_available and robot in self.staging_releasable
                and self.parking.get(robot)!=self.entry):
            self.jobs[robot].phase='WAIT_FOR_STATION'
            self.staging_owner=None
            self.reserve_holding(robot)
            self.event(robot,'staging_revoked',reason='robot_or_station_route_unavailable')
        robot=self.staging_owner
        if (self.station_owner is None and robot is not None and robot in states and robot in self.station_available
                and self.jobs[robot].phase=='READY_STAGE' and self.at(robot,self.entry)):
            self.station_owner=robot;self.staging_owner=None
            self.jobs[robot].phase='GO_TO_STATION'
            if robot in self.station_queue:self.station_queue.remove(robot)
            self.event(robot,'station_admitted',arrived_at=self.jobs[robot].station_arrived_at)
        # An arrived stager must align and enter before another robot can claim its occupied entrance.
        if self.staging_owner is not None and (self.parking.get(self.staging_owner)==self.entry or
                self.staging_owner not in self.staging_releasable or
                self.jobs[self.staging_owner].phase=='READY_STAGE'):return
        carried={s.get('attached_rack') for s in self.states.values() if s.get('attached_rack')}
        blocked=[[v=='#' for v in row] for row in self.profile['layout']]
        for row,col in self.closed_cells|{p for rack,p in self.homes.items() if rack not in carried}:
            blocked[row][col]=True
        for row,col in self.all_station_cells-set(self.holding)-{self.entry}:blocked[row][col]=True
        blocked[self.station[0]][self.station[1]]=True
        blocked[self.approach[0]][self.approach[1]]=True
        # Only the physical station queue needs NumPy. Offline rack replay uses its own routing.
        from .station_routing import station_eta
        choices=[]
        for robot,job in self.jobs.items():
            if (job.phase!='WAIT_FOR_STATION' and robot!=self.staging_owner) or robot not in states or robot not in self.station_available:continue
            if self.guided_queue and robot!=self.staging_owner and (
                    self.parking.get(robot)!=self.holding[0] or not self.at(robot,self.holding[0])):continue
            s=states[robot];pitch=self.profile['cell_pitch'];position=(round(-s['y']/pitch),round(s['x']/pitch))
            occupied=[(round(-other['y']/pitch),round(other['x']/pitch)) for name,other in self.states.items() if name!=robot]
            eta=station_eta(self.profile,position,self.entry,s['yaw'],blocked,occupied,self.traffic)
            age=self.now-job.waiting_since if job.waiting_since is not None else 0.
            queued=any(self.at(robot,cell) for cell in self.holding)
            # Serve the physical buffer before committing the station to a distant request.
            protected=queued and job.station_arrived_at is not None
            if math.isfinite(eta):choices.append(((0 if protected else 1,eta-.25*age,eta,-age,robot),robot))
        if choices:
            score,robot=min(choices)
            old=self.staging_owner
            if old==robot:return
            if old is not None:
                old_score=next((s for s,r in choices if r==old),(2,math.inf,math.inf,0.,old))
                if old_score[0]==score[0] and old_score[1]-score[1]<2.:return
                self.jobs[old].phase='WAIT_FOR_STATION'
                self.reserve_holding(old)
                self.event(old,'staging_revoked',reason='earlier_safe_arrival_available')
            self.staging_owner=robot;self.jobs[robot].phase='STAGE'
            self.event(robot,'staging_selected',rack=self.jobs[robot].rack)
