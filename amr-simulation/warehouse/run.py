"""Run the original warehouse workflow with centralized DRAM and real-time ARGoS physics."""
import argparse
import hashlib
import json
import math
import os
import platform
import resource
from pathlib import Path
import signal
import socket
import subprocess
import time
import xml.etree.ElementTree as ET
import numpy as np
from ArgosConfig.ToArgos import create_Argos
from .config import load_profile,rack_homes,wrap_angle,DEFAULT_PROFILE
from .multi_station import controlled_tasks
from .planner import Planner
from .rpc import Client
from .tasks import job_manifest
from .utilization import UtilizationRecorder
ROOT=Path(__file__).resolve().parents[1]

def configuration(profile, output, port, seconds, realtime, seed,step_port=0):
    layout = [row.replace('x','.').replace('g','w').replace('#','@') for row in profile['layout']]
    starts = [(str(s['col']),str(s['row'])) for s in profile['starts']]
    dt=1/profile['robot']['control_hz']
    create_Argos(layout,str(output/'simulation.argos'),len(layout[0]),len(layout),starts,len(starts),
        port,1,visualizer='none',sim_duration=round(seconds/dt),ticks_per_second=round(1/dt),velocity=150,seed=seed)
    tree=ET.parse(output/'simulation.argos');root=tree.getroot()
    cfg=profile['robot']; params=root.find('controllers/footbot_diffusion_controller/params')
    params.set('warehouse_mode','true');params.set('control_dt',str(dt));params.set('velocity',str(cfg['max_speed']*100))
    for name in ['max_angular_speed','angular_acceleration','angular_braking','position_tolerance','yaw_tolerance',
                 'speed_tolerance','angular_speed_tolerance','acceleration_command_fraction','angular_speed_command_fraction',
                 'angular_acceleration_command_fraction']:params.set(name,str(cfg[name]))
    params.set('linear_acceleration',str(cfg['acceleration']));params.set('linear_braking',str(cfg['braking']))
    sensors=root.find('controllers/footbot_diffusion_controller/sensors')
    sensors.remove(sensors.find('footbot_proximity'))
    for entity,start in zip(root.findall('arena/foot-bot'),profile['starts']):
        entity.find('body').set('orientation',f"{math.degrees(start['yaw']-math.pi/2)},0,0")
    arena=root.find('arena');leg=profile['rack']['leg_width'];offset=(profile['rack']['length']-leg)/2
    # Walls belong outside the usable cells, including the loaded rack's rotation envelope.
    for wall in arena.findall('box'):
        name=wall.get('id');body=wall.find('body')
        px,py,pz=map(float,body.get('position').split(','))
        if name=='wall_north':px+=.025
        elif name=='wall_south':px-=.025
        elif name=='wall_west':py-=.025
        elif name=='wall_east':py+=.025
        body.set('position',f'{px},{py},{pz}')
    for rack,(row,col) in rack_homes(profile).items():
        for i in range(4):
            box=ET.SubElement(arena,'box',id=f'{rack}_leg_{i}',size=f'{leg},{leg},0.34',movable='false')
            ET.SubElement(box,'body',position=f'{-row+(offset if i//2 else -offset)},{-col+(offset if i%2 else -offset)},0',orientation='0,0,0')
    loop=root.find('loop_functions')
    for key,value in {'warehouse_mode':'true','control_dt':dt,'robot_length':cfg['length'],'robot_width':cfg['width'],
        'rack_size':profile['rack']['length'],'rack_leg_width':leg,'realtime':str(realtime).lower(),'step_port':step_port,
        'real_time_factor':profile.get('simulation',{}).get('real_time_factor',1) if profile.get('method1a') else 1,
        'telemetry_path':str(output/'telemetry.jsonl')}.items():loop.set(key,str(value))
    tree.write(output/'simulation.argos')
    (output/'map.json').write_text(json.dumps({'layout':layout,'n_col':len(layout[0]),'n_row':len(layout)}))


def stop(process):
    if process is None or process.poll() is not None:return
    if hasattr(process,'terminate_simulation'):process.terminate_simulation();return
    os.killpg(process.pid,signal.SIGTERM)
    try:process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        os.killpg(process.pid,signal.SIGKILL);process.wait(timeout=5)


def run(args):
    cpu_started=time.process_time();children_started=resource.getrusage(resource.RUSAGE_CHILDREN)
    period=1
    if not (math.isfinite(args.seconds) and args.seconds>0 and args.agents>=1 and args.horizon>=1
            and math.isfinite(args.timeout) and args.timeout>0):
        raise ValueError('Positive duration, fleet size, horizon and timeout are required')
    if args.port == 0:
        with socket.socket() as probe:
            probe.bind(('127.0.0.1',0))
            args.port=probe.getsockname()[1]
    output=Path(args.output).resolve();output.mkdir(parents=True,exist_ok=False)
    profile=load_profile(args.profile);profile['starts']=profile['starts'][:args.agents]
    if len(profile['starts'])!=args.agents:raise ValueError('Not enough configured starts')
    ids=[s['id'] for s in profile['starts']]
    if profile.get('method1a'):
        from .method1a import Method1A
        manifest=json.loads(Path(args.method1a).read_text())
        manifest['reserveMode']='unlimited'
        tasks=Method1A(profile,manifest,output)
    else:
        manifest=job_manifest(profile,ids,args.seed,args.jobs_per_robot)
        tasks=controlled_tasks(profile,manifest,'throughput',station_supply=args.station_supply,task_assignment=args.task_assignment)
    utilization=UtilizationRecorder(profile,manifest,output)
    rate=tasks.speed if profile.get("method1a") else 1
    model=Planner(profile,args.seed,args.solver)
    (output/'profile.json').write_text(json.dumps(profile,indent=2))
    (output/'manifest.json').write_text(json.dumps(manifest,indent=2))
    configuration(profile,output,args.port,args.seconds,True,args.seed)
    sources=[*ROOT.glob('DRAM/src/*.cpp'),*ROOT.glob('DRAM/include/*'),*ROOT.glob('warehouse/*.py'),
             *ROOT.glob('client/loop_functions/trajectory_loop_functions/*.*'),
             *ROOT.glob('client/controllers/footbot_diffusion/*.*'),
             ROOT/'warehouse/dram_native.cpp',*ROOT.glob('warehouse/_dram*.so'),
             *ROOT.glob('server/src/*.cpp'),*ROOT.glob('server/inc/*.h'),ROOT/'server/build/ExecutionManager',
             ROOT/'client/build/controllers/footbot_diffusion/libfootbot_diffusion.so',
             ROOT/'client/build/loop_functions/trajectory_loop_functions/libtrajectory_loop_functions.so']
    (output/'provenance.json').write_text(json.dumps({'arguments':vars(args),
        'source_sha256':{str(p.relative_to(ROOT)):hashlib.sha256(p.read_bytes()).hexdigest() for p in sources}},indent=2))
    env=dict(os.environ);env.pop('PYTHONPATH',None)
    env['LD_LIBRARY_PATH']=f'{ROOT}/.deps/argos/usr/lib/argos3:{ROOT}/.deps/argos/usr/lib/x86_64-linux-gnu:{ROOT}/client/build/utils'
    env['ARGOS_PLUGIN_PATH']=f'{ROOT}/.deps/argos/usr/lib/argos3'
    hz=round(profile['robot']['control_hz'])
    command=[str(ROOT/'server/build/ExecutionManager'),'--num_robots',str(args.agents),'--port_number',str(args.port),
        '--map',str(output/'map.json'),'--task_assigner_type','external','--sim_window_tick',str(hz*period),
        '--look_ahead_dist',str(args.horizon),'--look_ahead_tick',str(hz*period),'--plan_window_timestep',str(args.horizon),
        '--total_sim_step_tick',str(round(args.seconds*hz)),'--ticks_per_second',str(hz),'--screen','0',
        '--save_stats','1','--output_file',str(output/'lsmart_stats.json'),'--stop_at_congestion','0']
    server=client=rpc=None;pending={};controls={};plans=[];sequence=0;last_time=0;next_report=0
    queue_moves=queue_intakes=0;started=time.perf_counter()
    result={'success':False,'agents':args.agents,'seconds_requested':args.seconds,'planner':'DRAM',
            'solver':args.solver,'realtime':rate==1,'planner_sync_pauses':False,
            'simulation_mode':'realtime' if rate==1 else 'accelerated','requested_speed':rate,
            'worker_timing':manifest.get('timing'),
            'physics_dt':1/hz,'native_clock_tick_seconds':1/hz,
            'motion_model_status':'ARGoS dynamics2d reference',
            'host':{'platform':platform.platform(),'cpu_count':os.cpu_count(),'python':platform.python_version()}}
    def interrupted(signum,frame):raise KeyboardInterrupt(f'Signal {signum}')
    old_handlers={sig:signal.signal(sig,interrupted) for sig in [signal.SIGTERM,signal.SIGINT]}
    def record(metrics,now,log):
        nonlocal queue_moves,queue_intakes
        if metrics is None:return
        for report in metrics.pop('queue_moves',[]):
            robot=ids[report['robot']];queue_moves+=1;queue_intakes+=report['queue_intake']
            tasks.station_for(robot).event(robot,'queue_intake_dispatched' if report['queue_intake'] else 'queue_move_dispatched',
                source=report['source'],target=report['target'])
        metrics.update(sim_time=now,index=len(plans));plans.append(metrics)
        log.write(json.dumps(metrics)+'\n');log.flush()
    try:
        with (output/'server.log').open('w') as slog,(output/'argos.log').open('w') as clog,(output/'planner.jsonl').open('w') as plog:
            server=subprocess.Popen(command,cwd=ROOT,env=env,stdout=slog,stderr=subprocess.STDOUT,start_new_session=True)
            deadline=time.monotonic()+20
            while True:
                if server.poll() is not None:raise RuntimeError('Native server failed to start; see server.log')
                try:rpc=Client(args.port);break
                except OSError:
                    if time.monotonic()>deadline:raise
                    time.sleep(.05)
            routes=[]
            for flow in tasks.station_flows():
                if not flow.guided_queue:continue
                routes.append(list(reversed(flow.holding)))
                routes.extend([[a,b] for a,b in zip([flow.holding[0],flow.entry,flow.station],
                                                   [flow.entry,flow.station,flow.approach])])
                routes.extend(list(edge) for edge in flow.queue_inlets())
            rpc.call('warehouse_queue_config',json.dumps({'routes':routes,'robot':profile['robot'],
                'rack_size':profile['rack']['length']}))
            client=subprocess.Popen([str(ROOT/'.deps/argos/usr/bin/argos3'),'-c',str(output/'simulation.argos')],
                    cwd=ROOT,env=env,stdout=clog,stderr=subprocess.STDOUT,start_new_session=True)
            deadline=time.monotonic()+args.timeout
            while client.poll() is None:
                if time.monotonic()>deadline:raise TimeoutError('Wall-clock run limit reached')
                snapshot=json.loads(rpc.call('warehouse_state'))
                if not snapshot.get('robots'):time.sleep(.01);continue
                now=snapshot['sim_time'];last_time=now
                states={f'agv_{k}':v for k,v in snapshot['robots'].items()}
                tasks.pending_robots={r for r,s in states.items() if s['adg_pending'] or not s['idle']}|set(pending)
                tasks.station_available=set(ids)
                tasks.station_releasable=set(ids)-tasks.pending_robots
                tasks.staging_releasable=set(tasks.station_releasable)
                tasks.observe(now,states)
                for robot,(request_id,kind) in list(pending.items()):
                    if states[robot]['service_done_id']==request_id:
                        if kind!='ALIGN':tasks.primitive_completed(robot,kind,True,bool(states[robot]['attached_rack']))
                        del pending[robot];controls.pop(robot.removeprefix('agv_'),None)
                for robot,job in tasks.jobs.items():
                    if robot in pending or robot in tasks.pending_robots:continue
                    flow=tasks.station_for(robot)
                    kind=job.phase if job.phase in {'JACK_UP','JACK_DOWN'} else None
                    if job.phase=='STAGE' and flow.at(robot,flow.entry) and abs(wrap_angle(states[robot]['yaw']))>profile['robot']['yaw_tolerance']:
                        kind='ALIGN'
                    if kind:
                        sequence+=1;pending[robot]=(sequence,kind)
                        controls[robot.removeprefix('agv_')]={'id':sequence,'kind':kind,'rack':job.rack,'yaw':0,
                            'duration':profile['robot']['jack_up_seconds' if kind=='JACK_UP' else 'jack_down_seconds']}
                rpc.call('warehouse_controls',json.dumps(controls))
                moves=[]
                for robot in ids:
                    if robot in tasks.pending_robots:continue
                    goal=tasks.queue_goal(robot);flow=tasks.station_for(robot)
                    if goal is None or flow.at(robot,goal):continue
                    state=states[robot];pitch=profile['cell_pitch']
                    source=(round(-state['y']/pitch),round(state['x']/pitch))
                    if source[0]!=goal[0] and source[1]!=goal[1]:continue
                    moves.append({'robot':int(robot.removeprefix('agv_')),'source':source,'target':goal})
                if moves:
                    accepted=json.loads(rpc.call('warehouse_queue_moves',json.dumps(moves)));queue_moves+=len(accepted)
                    for request in moves:
                        if request['robot'] not in accepted:continue
                        robot=f"agv_{request['robot']}";job=tasks.jobs[robot]
                        intake=job.phase=='WAIT_FOR_STATION' and job.station_arrived_at is None
                        queue_intakes+=intake
                        tasks.station_for(robot).event(robot,'queue_intake_dispatched' if intake else 'queue_move_dispatched',
                            source=list(request['source']),target=list(request['target']))
                utilization.update(now,tasks.events)
                if now>=next_report:
                    progress={'sim_time':now,'completed_jobs':sum(j.completed for j in tasks.jobs.values()),
                        'planner_calls':len(plans),'local_queue_intakes':queue_intakes,
                        'phases':{p:sum(j.phase==p for j in tasks.jobs.values()) for p in {j.phase for j in tasks.jobs.values()}}}
                    (output/'progress.tmp').write_text(json.dumps(progress))
                    (output/'progress.tmp').replace(output/'progress.json')
                    next_report=now+1
                if rpc.call('is_initialized') and rpc.call('invoke_planner'):
                    instance=json.loads(rpc.call('warehouse_planning_boundary'));cpu=time.process_time()
                    plan,metrics=model.plan(instance['starts'],tasks,states,args.horizon)
                    metrics['planning_cpu_ms']=(time.process_time()-cpu)*1000
                    request=dict(boundary_id=instance['boundary_id'],plan=plan,permitted=[True]*len(ids))
                    rpc.call('warehouse_commit_plan',json.dumps(request))
                    record(metrics,now,plog)
                else:time.sleep(1/(hz*rate))
            client.wait(timeout=5);server.wait(timeout=10)
            stats=json.loads((output/'lsmart_stats.json').read_text())
            if client.returncode or server.returncode or stats.get('success') is not True or stats.get('sim_ticks')!=round(args.seconds*hz):
                raise RuntimeError('Incomplete native simulation; see process logs')
            last_time=stats['sim_ticks']/hz;result['success']=True
    except ConnectionError as error:
        # The native executor can close RPC after writing its final statistics.
        stats_path=output/'lsmart_stats.json'
        if stats_path.is_file():
            client.wait(timeout=10);server.wait(timeout=10)
            stats=json.loads(stats_path.read_text())
            result['success']=(client.returncode==server.returncode==0 and stats.get('success') is True
                and stats.get('sim_ticks')==round(args.seconds*hz))
            if result['success']:last_time=stats['sim_ticks']/hz
        if not result['success']:
            result['error']=f'{type(error).__name__}: {error}';raise
    except BaseException as error:
        result['error']=f'{type(error).__name__}: {error}';raise
    finally:
        stop(client);stop(server)
        if rpc:rpc.close()
        for sig,handler in old_handlers.items():signal.signal(sig,handler)
        (output/'workflow_events.json').write_text(json.dumps(tasks.events,indent=2))
        (output/'workflow_final.json').write_text(json.dumps(tasks.snapshot(),indent=2))
        utilization.update(last_time,tasks.events,final=True)
        children_ended=resource.getrusage(resource.RUSAGE_CHILDREN)
        result['cpu_main_seconds']=time.process_time()-cpu_started
        result['peak_main_rss_kib']=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        result['largest_child_peak_rss_kib']=children_ended.ru_maxrss
        result['cpu_process_tree_seconds']=result['cpu_main_seconds']+children_ended.ru_utime+children_ended.ru_stime-children_started.ru_utime-children_started.ru_stime
        result['central_planner_calls_executed']=len(plans)
        result.update(sim_time_observed=last_time,wall_seconds=time.perf_counter()-started,planner_calls=len(plans),
            completed_jobs=sum(j.completed for j in tasks.jobs.values()),
            robots_with_completed_job=sum(j.completed>0 for j in tasks.jobs.values()),
            robots_with_repeated_jobs=sum(j.completed>1 for j in tasks.jobs.values()),
            dram_allocations=sum(p.get('dram_allocations',0) for p in plans),
            search_calls=sum(p.get('search_calls',0) for p in plans),
            search_failures=sum(p.get('search_failures',0) for p in plans),
            search_timeouts=sum(p.get('search_timeout',False) for p in plans),
            planning_budget_overruns=sum(p.get('budget_overrun',False) for p in plans),
            replacement_planner_calls=sum(p.get('replacement_planner_calls',0) for p in plans),
            baseline_planned_moves=sum(p.get('planned_moves',0) for p in plans),
            dependency_cycle_retries=sum(p.get('dependency_cycle_retries',0) for p in plans),
            local_queue_moves=queue_moves,local_queue_intakes=queue_intakes,
            physical_backend='ARGoS dynamics2d differential drive; 50 Hz',
            station_supply=args.station_supply,task_assignment=args.task_assignment,
            implicit_planner_fallback=False,
            owned_processes_closed=all(p is None or p.poll() is not None for p in [client,server]))
        for metric in ['planning_ms','planning_cpu_ms','planning_compute_cpu_ms','planning_compute_wall_ms_sum','coordination_latency_sim_ms']:
            values=[p[metric] for p in plans if metric in p]
            if values:result[metric]={key:float(np.percentile(values,value)) for key,value in [('median',50),('p95',95),('p99',99),('max',100)]}
        result['simulation_speedup']=last_time/result['wall_seconds']
        result['throughput_jobs_per_simulated_hour']=result['completed_jobs']*3600/last_time if last_time else None
        assigned={};latencies=[]
        for event in tasks.events:
            if event['event']=='assigned':assigned[event['robot']]=event['sim_time']
            elif event['event']=='completed':latencies.append(event['sim_time']-assigned.pop(event['robot']))
        result['completed_task_latency_sim_seconds']=({key:float(np.percentile(latencies,value))
            for key,value in [('median',50),('p95',95),('p99',99),('max',100)]} if latencies else None)
        result['unfinished_assigned_tasks']=len(assigned)
        result['oldest_unfinished_task_sim_seconds']=max((last_time-t for t in assigned.values()),default=None)
        result['cpu_seconds_per_simulated_hour']=result['cpu_process_tree_seconds']*3600/last_time if last_time else None
        (output/'result.json').write_text(json.dumps(result,indent=2));print(json.dumps(result,indent=2),flush=True)
    if not result['success']:raise RuntimeError(result.get('error','Simulation did not complete'))


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--method1a')
    parser.add_argument('--profile',default=str(DEFAULT_PROFILE))
    parser.add_argument('--agents',type=int,default=53)
    parser.add_argument('--seconds',type=float,default=300)
    parser.add_argument('--jobs-per-robot',type=int,default=20)
    parser.add_argument('--seed',type=int,default=8302201)
    parser.add_argument('--solver',choices=['naive','pattern','cycle'],default='cycle')
    parser.add_argument('--horizon',type=int,default=4,help='Committed prefix')
    parser.add_argument('--station-supply',choices=['calendar','buffer'],default='calendar')
    parser.add_argument('--task-assignment',choices=['fixed','pooled'],default='fixed')
    parser.add_argument('--port',type=int,default=0)
    parser.add_argument('--timeout',type=float,default=1800)
    parser.add_argument('--output',default='results/dram_station_bays')
    run(parser.parse_args())

if __name__=='__main__':main()
