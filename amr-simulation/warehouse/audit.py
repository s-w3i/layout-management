"""Check each ARGoS telemetry frame and the completed warehouse job sequences."""
import argparse
import json
import math
from pathlib import Path
import numpy as np
from .traffic import permits


def corners(state,length,width):
    yaw=state['yaw'];c,s=math.cos(yaw),math.sin(yaw)
    return np.asarray([(state['x']+c*x-s*y,state['y']+s*x+c*y)
        for x,y in [(-length/2,-width/2),(length/2,-width/2),(length/2,width/2),(-length/2,width/2)]])


def overlaps(a,b,tolerance=1e-4):
    for polygon in [a,b]:
        for edge in [polygon[1]-polygon[0],polygon[2]-polygon[1]]:
            axis=np.asarray([-edge[1],edge[0]]);axis/=np.linalg.norm(axis)
            pa,pb=a@axis,b@axis
            if pa.max()<=pb.min()+tolerance or pb.max()<=pa.min()+tolerance:return False
    return True


def audit_workflow(events, errors):
    assigned, processing, finished = {}, {}, set()
    completed = pickups = 0
    for event in events:
        robot, kind = event['robot'], event['event']
        if kind == 'assigned':
            assigned[robot] = event
            processing.pop(robot, None)
            finished.discard(robot)
        elif kind == 'picked_up':
            pickups += 1
        elif kind == 'processing_started':
            processing[robot] = event
            finished.discard(robot)
        elif kind == 'processing_finished':
            start = processing.get(robot)
            job = assigned.get(robot)
            if (start is None or job is None or robot in finished
                    or start['rack'] != event['rack'] or job['rack'] != event['rack']
                    or start['station'] != event['station']):
                errors.append({'type': 'unmatched_processing_finish', 'robot': robot})
            elif event['sim_time'] - start['sim_time'] + 1e-7 < start['duration']:
                errors.append({'type': 'early_processing_completion', 'robot': robot})
            else:
                finished.add(robot)
        elif kind == 'completed':
            completed += 1
            job = assigned.pop(robot, None)
            if (job is None or robot not in finished or event['rack'] != job['rack']
                    or event['job_index'] != job['job_index']):
                errors.append({'type': 'invalid_job_completion', 'robot': robot})
            processing.pop(robot, None)
            finished.discard(robot)
    return completed, pickups


def audit(output):
    output=Path(output);profile=json.loads((output/'profile.json').read_text());cfg=profile['robot']
    run_result=json.loads((output/'result.json').read_text())
    previous=None;errors=[];frames=0;peak_v=peak_w=peak_a=peak_aw=0.;collision_frames=0;rack_contacts=0
    lane_violations=obstacle_contacts=0;cells={};walls=set()
    peak_lateral=0.;lateral_violations=0
    homes={};rack_index=0
    leg=profile['rack']['leg_width'];offset=(profile['rack']['length']-leg)/2
    for r,row in enumerate(profile['layout']):
        for c,value in enumerate(row):
            if value=='x':
                homes[r,c]=(f'rack_{rack_index}',[(c+dx,-r+dy) for dx in [-offset,offset] for dy in [-offset,offset]])
                rack_index+=1
            if value=='#':walls.add((r,c))
    for line in (output/'telemetry.jsonl').open():
        frame=json.loads(line);frames+=1;states=frame['robots'];now=frame['sim_time']
        expected_time=(frames-1)/cfg['control_hz']
        if abs(now-expected_time)>1e-7:raise ValueError('Missing, duplicated or out-of-order physics frame')
        if len(states)!=len(profile['starts']):raise ValueError('Telemetry fleet size mismatch')
        polygons=[]
        for robot,state in states.items():
            if not all(math.isfinite(state[k]) for k in ['x','y','yaw','vx','vy','w']):raise ValueError('Nonfinite physical state')
            cell=(round(-state['y']),round(state['x']))
            if robot in cells and cells[robot]!=cell and not permits(profile,cells[robot],cell):
                lane_violations+=1
                if len(errors)<20:errors.append({'time':now,'robot':robot,'type':'illegal_cell_transition','from':cells[robot],'to':cell})
            cells[robot]=cell
            v=math.hypot(state['vx'],state['vy']);w=abs(state['w']);peak_v=max(peak_v,v);peak_w=max(peak_w,w)
            lateral=abs(-math.sin(state['yaw'])*state['vx']+math.cos(state['yaw'])*state['vy'])
            peak_lateral=max(peak_lateral,lateral)
            if lateral>.025:
                lateral_violations+=1
                if len(errors)<20:errors.append({'time':now,'robot':robot,'type':'sideways_motion','lateral_m_s':lateral})
            if v>cfg['max_speed']+.025 or w>cfg['max_angular_speed']+.025:
                if len(errors)<20:errors.append({'time':now,'robot':robot,'type':'speed','v':v,'w':w})
            if previous:
                dt=now-previous['sim_time'];old=previous['robots'][robot]
                a=math.hypot(state['vx']-old['vx'],state['vy']-old['vy'])/dt
                aw=abs(state['w']-old['w'])/dt
                peak_a=max(peak_a,a);peak_aw=max(peak_aw,aw)
                if a>cfg['acceleration']+.035 or aw>cfg['angular_acceleration']+.05:
                    if len(errors)<20:errors.append({'time':now,'robot':robot,'type':'acceleration','a':a,'aw':aw})
            dims=profile['rack'] if state['attached_rack'] else cfg
            polygons.append(corners(state,dims['length'],dims['width']))
        # Broad-phase boxes keep the 50-robot per-frame check inexpensive.
        bounds=np.asarray([(p[:,0].min(),p[:,1].min(),p[:,0].max(),p[:,1].max()) for p in polygons])
        candidates=np.argwhere((bounds[:,None,0]<bounds[None,:,2]) & (bounds[:,None,2]>bounds[None,:,0]) &
                               (bounds[:,None,1]<bounds[None,:,3]) & (bounds[:,None,3]>bounds[None,:,1]))
        collision=False
        for i,j in candidates:
            if i<j and overlaps(polygons[i],polygons[j]):
                collision=True
                if len(errors)<20:errors.append({'time':now,'type':'robot_overlap','robots':[int(i),int(j)]})
        collision_frames+=collision
        carried={s['attached_rack'] for s in states.values() if s['attached_rack']}
        for state,polygon,bound in zip(states.values(),polygons,bounds):
            row,col=round(-state['y']),round(state['x'])
            for r in range(row-1,row+2):
                for c in range(col-1,col+2):
                    if (r,c) in walls and overlaps(polygon,corners({'x':c,'y':-r,'yaw':0},.8,.8)):
                        obstacle_contacts+=1
                        if len(errors)<20:errors.append({'time':now,'type':'obstacle_overlap','cell':[r,c]})
                    home=homes.get((r,c))
                    if home is None or home[0] in carried:continue
                    for x,y in home[1]:
                        if bound[0]<x+leg/2 and bound[2]>x-leg/2 and bound[1]<y+leg/2 and bound[3]>y-leg/2:
                            box=corners({'x':x,'y':y,'yaw':0},leg,leg)
                            if overlaps(polygon,box):
                                rack_contacts+=1
                                if len(errors)<20:errors.append({'time':now,'type':'rack_leg_overlap','rack':home[0]})
            if bound[0]<-.5001 or bound[2]>len(profile['layout'][0])-.4999 or bound[1]<-len(profile['layout'])+.4999 or bound[3]>.5001:
                if len(errors)<20:errors.append({'time':now,'type':'wall_overlap'})
        previous=frame
    events=json.loads((output/'workflow_events.json').read_text())
    completed,pickup=audit_workflow(events,errors)
    expected_frames=round(run_result['seconds_requested']*cfg['control_hz'])+1
    if not run_result['success'] or frames!=expected_frames:
        errors.append({'type':'incomplete_run','expected_frames':expected_frames,'observed_frames':frames})
    if completed!=run_result['completed_jobs']:errors.append({'type':'completion_counter_mismatch'})
    dte=run_result.get('simulation_mode','').startswith('dte-')
    result={'passed':not errors,'frames':frames,'sim_seconds':previous['sim_time'] if previous else 0,
        'trajectory_source':'analytical DTE export' if dte else 'ARGoS telemetry',
        'peak_speed_m_s':peak_v,'peak_angular_speed_rad_s':peak_w,'peak_acceleration_m_s2':peak_a,
        'peak_angular_acceleration_rad_s2':peak_aw,'robot_overlap_frames':collision_frames,'rack_leg_overlaps':rack_contacts,
        'lane_violations':lane_violations,'obstacle_overlaps':obstacle_contacts,
        'peak_lateral_speed_m_s':peak_lateral,'nonholonomic_violations':lateral_violations,
        'pickups':pickup,'completed_jobs':completed,'errors':errors,
        'limitations':['Geometry checked at each 50 Hz sample; not a formal continuous collision proof.',
                      ('DTE uses analytical motion and timed services; rigid-body contacts, tracking error and vertical jack dynamics are not modeled.' if dte else
                       'ARGoS models planar motion and timed pickup/lowering acknowledgments; vertical jack dynamics are not modeled.')]}
    (output/'audit.json').write_text(json.dumps(result,indent=2));print(json.dumps(result,indent=2))
    return result


if __name__=='__main__':
    parser=argparse.ArgumentParser();parser.add_argument('output')
    result=audit(parser.parse_args().output)
    raise SystemExit(0 if result['passed'] else 1)
