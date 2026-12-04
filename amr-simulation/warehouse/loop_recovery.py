from collections import deque
MOVES=((0,0),(0,1),(1,0),(0,-1),(-1,0))

def goal_distances(blocked, goal, traffic=None):
    distances = {goal: 0}
    queue = deque([goal])
    while queue:
        row, col = queue.popleft()
        for dr, dc in MOVES[1:]:
            neighbor = row + dr, col + dc
            r, c = neighbor
            if (0 <= r < len(blocked) and 0 <= c < len(blocked[0])
                    and not blocked[r][c] and neighbor not in distances
                    and (traffic is None or traffic[r,c,MOVES.index((-dr,-dc))])):
                distances[neighbor] = distances[(row, col)] + 1
                queue.append(neighbor)
    return distances
