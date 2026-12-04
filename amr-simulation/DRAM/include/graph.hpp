#ifndef DRAM4_GRAPH_HPP
#define DRAM4_GRAPH_HPP

#include <utility>
#include <vector>
#include <unordered_map>
#include <stdexcept>
#include <limits>
#include <queue>
#include <utility>
#include <unordered_set>
#include <random>
#include <set>
#include <functional>

template<typename T, typename W = double>
struct PathWithCost {
    PathWithCost() : cost(std::numeric_limits<W>::infinity()) {}
    PathWithCost(std::vector<T> path, W d) : path(std::move(path)), cost(d) {}

    std::vector<T> path;
    W cost;
};


template<class T, class W = double>
class Graph {
private:
    std::unordered_map<T, std::unordered_map<T, W>> _graph;
    std::unordered_map<T, int> _inDegree;
    std::unordered_map<T, int> _outDegree;
    std::unordered_map<T, W> _nodeWeight;
    std::unordered_set<T> _nodes;
    std::unordered_map<T, std::vector<T>> _edges;
    PathWithCost<T, W> _reconstructPath(const std::unordered_map<T, T> &cameFrom, T current, W cost) const;

    std::function<double(T, T)> _heuristic_dist = [](T a, T b) { return 0; };

public:
    Graph() = default;

    // Adds a node to the graph
    void addNode(T node, W weight = 0);

    // Adds an edge to the graph
    void addEdge(T from, T to, W weight, bool directed = true);

    // Returns true if the node is in the graph
    bool hasNode(T node) const;

    // Returns true if there is an edge between the two nodes
    bool hasEdge(T from, T to) const;

    // Returns the weight of the edge between the two nodes
    W getEdgeWeight(T from, T to) const;

    // Sets the weight of the edge between the two nodes
    void setEdgeWeight(T from, T to, W weight);

    // Removes a node from the graph
    void removeNode(T node);

    // Removes an edge from the graph
    void removeEdge(T from, T to);

    // Returns a list of all nodes in the graph
    const std::unordered_set<T> &getNodes() const;

    // Returns a list of all edges in the graph
    const std::unordered_map<T, std::vector<T>> &getEdges() const;

    // Returns a list of all predecessors of a node
    std::vector<T> getPredecessors(T node) const;

    // Returns a list of all successors of a node
    std::vector<T> getSuccessors(T node) const;

    // Returns the in-degree of a node
    int getInDegree(T node) const;

    // Returns the out-degree of a node
    int getOutDegree(T node) const;

    // Sets the weight of a node
    void setNodeWeight(T node, W weight);

    // Set the heuristic function for A*
    void setHeuristicDistFn(std::function<double(T, T)> heuristic_dist);

    // Returns the weight of a node
    W getNodeWeight(T node) const;

    // Returns the shortest path from start to goal
    PathWithCost<T, W> shortestPath(T start, T goal,
                                    const std::unordered_set<T> &blocking_set,
                                    W max_cost_limit = std::numeric_limits<double>::max()) const;
};

template<class T, class W>
PathWithCost<T, W> Graph<T, W>::_reconstructPath(const std::unordered_map<T, T> &cameFrom, T current, W cost) const {
    std::vector<T> path;
    while (cameFrom.count(current) > 0) {
        path.push_back(current);
        current = cameFrom.at(current);
    }
    path.push_back(current);
    std::reverse(path.begin(), path.end());
    return {path, cost};
}

template<class T, class W>
void Graph<T, W>::setHeuristicDistFn(std::function<double(T, T)> heuristic_dist) {
    _heuristic_dist = heuristic_dist;
}

template<class T, class W>
W Graph<T, W>::getNodeWeight(T node) const {
    if (!hasNode(node)) {
        throw std::invalid_argument("Node does not exist in the graph");
    }
    return _nodeWeight.at(node);
}

template<class T, class W>
void Graph<T, W>::setNodeWeight(T node, W weight) {
    if (!hasNode(node)) {
        throw std::invalid_argument("Node does not exist in the graph");
    }
    _nodeWeight[node] = weight;

}

template<class T, class W>
void Graph<T, W>::addNode(T node, W weight) {
    if (hasNode(node)) {
        throw std::invalid_argument("Node already exists in the graph");
    }
    _nodes.insert(node);
    _nodeWeight[node] = weight;
}

template<class T, class W>
bool Graph<T, W>::hasNode(T node) const {
    return _nodes.find(node) != _nodes.end();
}

template<class T, class W>
void Graph<T, W>::addEdge(T from, T to, W weight, bool directed) {
    if (!hasNode(from) || !hasNode(to)) {
        throw std::invalid_argument("Both nodes must exist in the graph");
    }
    _graph[from][to] = weight; // Modified this line
    ++_outDegree[from];
    ++_inDegree[to];
    _edges[from].push_back(to);
    if (!directed) {
        _graph[to][from] = weight; // Modified this line
        ++_outDegree[to];
        ++_inDegree[from];
        _edges[to].push_back(from);
    }
}


template<class T, class W>
bool Graph<T, W>::hasEdge(T from, T to) const {
    if (!hasNode(from) || !hasNode(to)) {
        return false;
    }
    return _graph.at(from).count(to) > 0; // Modified this line
}

template<class T, class W>
W Graph<T, W>::getEdgeWeight(T from, T to) const {
    if (!hasNode(from) || !hasNode(to)) {
        throw std::invalid_argument("Both nodes must exist in the graph");
    }
    return _graph.at(from).at(to); // Modified this line
}

template<class T, class W>
void Graph<T, W>::setEdgeWeight(T from, T to, W weight) {
    if (!hasNode(from) || !hasNode(to)) {
        throw std::invalid_argument("Both nodes must exist in the graph");
    }
    _graph[from][to] = weight; // Modified this line
}

template<class T, class W>
void Graph<T, W>::removeNode(T node) {
    if (!hasNode(node)) {
        throw std::invalid_argument("Node must exist in the graph");
    }
    for (auto &entry : _graph) {
        auto &neighbors = entry.second;
        for (auto it = neighbors.begin(); it != neighbors.end();) {
            if (it->first == node) {
                --_inDegree[node];
                --_outDegree[entry.first];
                it = neighbors.erase(it);
            } else {
                ++it;
            }
        }
    }
    _graph.erase(node);
    _edges.erase(node);
    _inDegree.erase(node);
    _outDegree.erase(node);
    _nodes.erase(node);
}

template<class T, class W>
void Graph<T, W>::removeEdge(T from, T to) {
    if (!hasNode(from) || !hasNode(to)) {
        throw std::invalid_argument("Both nodes must exist in the graph");
    }

    auto &fromNeighbors = _graph[from];
    auto &fromEdges = _edges[from];

    // Remove the edge from the _graph
    auto edgeInGraph = fromNeighbors.find(to);
    if (edgeInGraph != fromNeighbors.end()) {
        --_outDegree[from];
        --_inDegree[to];
        _graph[from].erase(edgeInGraph);
    }

    // Remove the edge from the _edges
    auto edgeInEdges = std::find(fromEdges.begin(), fromEdges.end(), to);
    if (edgeInEdges != fromEdges.end()) {
        _edges[from].erase(edgeInEdges);
    }
}

template<class T, class W>
const std::unordered_set<T> &Graph<T, W>::getNodes() const {
    return _nodes;
}

template<class T, class W>
const std::unordered_map<T, std::vector<T>> &Graph<T, W>::getEdges() const {
    return _edges;
}

template<class T, class W>
std::vector<T> Graph<T, W>::getPredecessors(T node) const {
    if (!hasNode(node)) {
        throw std::invalid_argument("Node does not exist in the graph");
    }
    std::vector<T> predecessors;
    for (const auto &[from, neighbors]: _graph) {
        for (const auto &weight: neighbors) {
            if (neighbors.find(node) != neighbors.end()) {
                predecessors.push_back(from);
            }
        }
    }
    return predecessors;
}

template<class T, class W>
std::vector<T> Graph<T, W>::getSuccessors(T node) const {
    if (!hasNode(node)) {
        throw std::invalid_argument("Node does not exist in the graph");
    }
    std::vector<T> successors;
    try {
        for (const auto &[to, weight]: _graph.at(node)) {
            successors.push_back(to);
        }
    }
    catch (std::out_of_range &e) {
        // do nothing
    }

    return successors;
}

template<class T, class W>
int Graph<T, W>::getInDegree(T node) const {
    if (!hasNode(node)) {
        throw std::invalid_argument("Node does not exist in the graph");
    }
    return _inDegree.find(node) != _inDegree.end() ? _inDegree.at(node) : 0;
}

template<class T, class W>
int Graph<T, W>::getOutDegree(T node) const {
    if (!hasNode(node)) {
        throw std::invalid_argument("Node does not exist in the graph");
    }
    return _outDegree.find(node) != _outDegree.end() ? _outDegree.at(node) : 0;
}


template<class T, class W>
PathWithCost<T, W> Graph<T, W>::shortestPath(T start, T goal,
                                             const std::unordered_set<T> &blocking_set,
                                             const W max_cost_limit) const {
    std::priority_queue<std::pair<W, T>, std::vector<std::pair<W, T>>, std::greater<>> openSet;
    std::unordered_set<T> closedSet;
    std::unordered_map<T, T> cameFrom;
    std::unordered_map<T, double> gScore;
    std::unordered_map<T, double> fScore;
    gScore[start] = 0;
    fScore[start] = _heuristic_dist(start, goal);
    openSet.push(std::make_pair(fScore[start], start));
    std::random_device rd;
    std::mt19937 g(rd());

    // Check if goal is blocked
    if (blocking_set.count(goal) > 0) return PathWithCost<T, W>();

    while (!openSet.empty()) {
        T current = openSet.top().second;
        openSet.pop();
        if (current == goal) return _reconstructPath(cameFrom, goal, gScore[goal]);
        if (blocking_set.count(current) > 0 || closedSet.count(current) > 0) continue;
        closedSet.insert(current);
        auto s = getSuccessors(current);
        // Shuffling the successors to avoid bias in the search
        std::shuffle(s.begin(), s.end(), g);
        for (const auto &neighbor: s) {
            double tentativeGScore = gScore[current] + getEdgeWeight(current, neighbor) + getNodeWeight(neighbor);
            if (tentativeGScore > max_cost_limit) continue;
            if (gScore.count(neighbor) == 0 || tentativeGScore < gScore[neighbor]) {
                cameFrom[neighbor] = current;
                gScore[neighbor] = tentativeGScore;
                fScore[neighbor] = gScore[neighbor] + _heuristic_dist(neighbor, goal);
                openSet.push(std::make_pair(fScore[neighbor], neighbor));
            }
        }
    }
    // No path found, return empty path with max cost.
    return {};
}


#endif //DRAM4_GRAPH_HPP
