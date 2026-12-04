from .tasks import TaskManager

class ControlledTasks(TaskManager):
    def __init__(self,profile,manifest,station_mode='arrival',station_cell=None):
        super().__init__(profile,manifest,station_mode,station_cell)
        self.assignment_enabled={robot:True for robot in self.jobs}
        self.active={robot:True for robot in self.jobs}
        self.paused={}
        self.station_available=set()
        self.assignment_deadline=None
        self.assignments_stopped_at=None

    def observe(self,sim_time,states):
        provider=getattr(self,'service_information',None)
        processing={r:(j.processing_started,j.processing_finished) for r,j in self.jobs.items()
                    if j.phase=='PROCESS'} if provider is not None else {}
        if self.assignment_deadline is not None and sim_time>=self.assignment_deadline:
            if self.assignments_stopped_at is None:self.assignments_stopped_at=sim_time
            for robot in self.assignment_enabled:self.assignment_enabled[robot]=False
        super().observe(sim_time,states)
        for robot,(started,previous) in processing.items():
            finished=self.jobs[robot].processing_finished
            if finished is not None and finished!=previous:
                provider.completed(self.station,started,finished)

    def assign(self,robot):
        if self.assignment_enabled[robot]:super().assign(robot)

    def raw_navigation_goal(self,robot):
        return super().navigation_goal(robot)

    def navigation_goal(self,robot):
        if not self.active[robot] or robot in self.paused:return None
        if self.request_coordination and robot not in self.route_requests:return None
        return self.raw_navigation_goal(robot)

    def queue_goal(self,robot):
        if not self.active[robot] or robot in self.paused:return None
        goal=super().queue_goal(robot)
        return None if goal in self.closed_cells else goal

    def next_navigation_goal(self,robot):
        if not self.active[robot] or robot in self.paused:return None
        return super().next_navigation_goal(robot)

    def snapshot(self):
        return {**super().snapshot(),'active':dict(self.active),'assignment_enabled':dict(self.assignment_enabled),
                'paused':dict(self.paused),'assignment_deadline':self.assignment_deadline,
                'assignments_stopped_at':self.assignments_stopped_at}
