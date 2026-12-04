"""One profile drives the simulator model and the execution limits."""
import hashlib
import json
import math
from pathlib import Path

DEFAULT_PROFILE = Path(__file__).resolve().parent / 'config/custom/warehouse53-station-bays.json'


def load_profile(path=DEFAULT_PROFILE):
    profile = json.loads(Path(path).read_text())
    return validate_profile(profile)


def validate_profile(profile, check_routes=True):
    from .traffic import traffic_issues
    if not isinstance(profile,dict):raise ValueError('Profile must be a JSON object')
    if type(profile.get('park_idle_racks',False)) is not bool:
        raise ValueError('park_idle_racks must be boolean')
    if type(profile.get('aggregate_drive',False)) is not bool:
        raise ValueError('aggregate_drive must be boolean')
    if type(profile.get('static_idle_racks',False)) is not bool or (profile.get('static_idle_racks',False) and not profile.get('park_idle_racks',False)):
        raise ValueError('static_idle_racks requires boolean true park_idle_racks')
    rows = profile['layout']
    if not isinstance(rows,list) or not rows or any(not isinstance(row,str) for row in rows) or not rows[0] or len({len(row) for row in rows}) != 1:
        raise ValueError('The warehouse layout must be a nonempty rectangle')
    if len(rows)>64 or len(rows[0])>96 or any(not isinstance(row,str) for row in rows):
        raise ValueError('Maps support at most 96 columns and 64 rows')
    if any(set(row) - set('.xg#') for row in rows):
        raise ValueError('Unknown warehouse cell type')
    if not any('g' in row for row in rows):
        raise ValueError('At least one workstation is required')
    lanes=profile.get('lanes')
    if lanes is not None:
        if not isinstance(lanes,list) or len(lanes)!=len(rows) or any(not isinstance(row,str) or len(row)!=len(rows[0]) for row in lanes):
            raise ValueError('Lane rows must match the map dimensions')
        if any(set(row)-set('.^v<>') for row in lanes):raise ValueError('Unknown lane direction; use ., ^, v, < or >')
        if any(lanes[r][c]!='.' and rows[r][c]!='.' for r in range(len(rows)) for c in range(len(rows[0]))):
            raise ValueError('Lane arrows belong on aisle cells only')
    positive = list(profile['robot'].values()) + list(profile['rack'].values())
    if not all(isinstance(v, (int, float)) and math.isfinite(v) and v > 0 for v in positive):
        raise ValueError('Robot and rack parameters must be finite and positive')
    if not math.isfinite(profile['cell_pitch']) or profile['cell_pitch'] <= 0:
        raise ValueError('Cell pitch must be finite and positive')
    if profile['cell_pitch']!=1:raise ValueError('The execution engine currently requires a 1 metre cell pitch')
    robot, rack = profile['robot'], profile['rack']
    if robot['acceleration_command_fraction'] > 1:
        raise ValueError('Command acceleration margin cannot exceed the physical limit')
    if robot['angular_speed_command_fraction'] > 1:
        raise ValueError('Angular speed command margin cannot exceed the physical limit')
    if robot.get('angular_acceleration_command_fraction',robot['acceleration_command_fraction'])>1:
        raise ValueError('Angular acceleration command margin cannot exceed the physical limit')
    if rack['clearance'] <= robot['height'] + 0.03:
        raise ValueError('Rack underside must clear the unloaded chassis')
    if min(rack['length'], rack['width']) - 2 * rack['leg_width'] <= robot['length']:
        raise ValueError('Rack legs must clear the chassis along a cardinal heading')
    if math.hypot(rack['length'], rack['width']) >= profile['cell_pitch']:
        raise ValueError('Increase cell pitch for the loaded rotation envelope')
    station = profile['station']
    approach=(station['approach_row'],station['approach_col'])
    if not (0<=approach[0]<len(rows) and 0<=approach[1]<len(rows[0]) and rows[approach[0]][approach[1]]=='.'):
        raise ValueError('Station approach must be a free cell inside the map')
    if not 5 <= station['processing_min_seconds'] <= station['processing_max_seconds'] <= 10:
        raise ValueError('Workstation processing must stay between 5 and 10 seconds')
    ids, cells = set(), set()
    if not isinstance(profile['starts'],list):raise ValueError('Robot starts must be a list')
    for start in profile['starts']:
        name, row, col = start['id'], start['row'], start['col']
        if not isinstance(name,str) or type(row) is not int or type(col) is not int:
            raise ValueError('Each start needs a string id and integer row and col')
        if not name.startswith('agv_') or not name[4:].isdigit() or name in ids:
            raise ValueError('Unique agv_<number> identifiers are required')
        if not 0 <= row < len(rows) or not 0 <= col < len(rows[0]) or rows[row][col] != '.':
            raise ValueError('A robot must start in a free aisle')
        if (row, col) in cells or not math.isfinite(start['yaw']):
            raise ValueError('Distinct starts and finite headings are required')
        ids.add(name)
        cells.add((row, col))
    if [s['id'] for s in profile['starts']]!=[f'agv_{i}' for i in range(len(profile['starts']))]:
        raise ValueError('Robot starts must be ordered agv_0, agv_1, ...')
    if not 1<=len(profile['starts'])<=256:raise ValueError('Configure between 1 and 256 robot starts')
    if sum(row.count('x') for row in rows)<len(profile['starts']):raise ValueError('Provide at least one rack per robot')
    physics_settings(profile)
    if check_routes:
        issues=traffic_issues(profile)
        if issues:raise ValueError('; '.join(f"{i['message']} (row {i['row']}, col {i['col']})" for i in issues[:5]))
    return profile


def physics_settings(profile):
    provided=profile.get('simulation',{})
    if not isinstance(provided,dict) or set(provided)-{'max_step_size','real_time_factor','collision_detector','motion_backend'}:
        raise ValueError('Unknown simulation physics setting')
    settings={'max_step_size':0.002,'real_time_factor':1.0,**provided}
    if settings.get('motion_backend','wheel_dynamics') not in {'wheel_dynamics','kinematic'}:
        raise ValueError('Unsupported motion backend')
    if settings.get('motion_backend')=='kinematic' and 'collision_detector' in settings:
        raise ValueError('Kinematic motion uses swept geometry checks, not a DART collision detector')
    if 'collision_detector' in settings and settings['collision_detector'] not in {'ode','bullet','fcl','dart'}:
        raise ValueError('Unsupported DART collision detector')
    if any(type(settings[key]) not in (int,float) or not math.isfinite(settings[key]) or settings[key]<=0
           for key in ['max_step_size','real_time_factor']):
        raise ValueError('Simulation physics settings must be finite and positive')
    if settings['max_step_size']>1/profile['robot']['control_hz']:
        raise ValueError('Physics steps cannot exceed the robot control period')
    return settings


def profile_hash(profile):
    return hashlib.sha256(json.dumps(profile, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def cell_xy(profile, row, col):
    return col * profile['cell_pitch'], -row * profile['cell_pitch']


def rack_homes(profile):
    return {f'rack_{i}': (row, col) for i, (row, col) in enumerate(
        (r, c) for r, line in enumerate(profile['layout']) for c, value in enumerate(line) if value == 'x')}


def empty_turn_clearance(profile):
    """Gap between the chassis sweep and the four generated corner legs."""
    robot, rack = profile['robot'], profile['rack']
    nearest_leg = math.hypot((rack['length']-rack['leg_width'])/2,
                            (rack['width']-rack['leg_width'])/2)-rack['leg_width']/math.sqrt(2)
    return nearest_leg-math.hypot(robot['length'],robot['width'])/2


def wrap_angle(angle):
    return (angle + math.pi) % (2 * math.pi) - math.pi


def turn_within_limit(primitive,current,target):
    if not math.isfinite(current) or not math.isfinite(target):return False
    delta=wrap_angle(target-current)
    if primitive=='TURN_LEFT':return -.04<=delta<=math.pi/2+.04
    if primitive=='TURN_RIGHT':return -math.pi/2-.04<=delta<=.04
    return primitive=='TURN_180'


def stopping_speed(distance,braking,delay):
    """Speed satisfying delay*v + v*v/(2*braking) <= remaining distance."""
    return max(0.,math.sqrt((braking*delay)**2+2*braking*max(0.,distance))-braking*delay)


def slew(current, target, acceleration, braking, dt):
    """Bound increases and decreases; a sign reversal first brakes through zero."""
    if current * target < 0:
        target = 0.0
    limit = acceleration if abs(target) > abs(current) else braking
    return current + max(-limit * dt, min(limit * dt, target - current))
