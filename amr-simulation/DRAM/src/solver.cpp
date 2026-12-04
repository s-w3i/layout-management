#include <stack>
#include "solver.h"

template<class T>
SolverBase<T>::SolverBase(const PlanController<T> &_planManagement): _planManagement(_planManagement) {}

template<class T>
bool NaiveSolver<T>::isSolvable() {
    // Return true if the plan is valid, false otherwise
    return this->_planManagement.isValidPlan();
}

template<class T>
bool NaiveSolver<T>::isPartialSolvable(int agentIdx) {
    auto first = this->_planManagement.getInternalPlan()[agentIdx][this->_planManagement.getStartIndices()[agentIdx]];
    for (int i = 0; i < this->_planManagement.getInternalPlan().size(); i++) {
        if (i == agentIdx) continue;
        auto second = this->_planManagement.getInternalPlan()[i][this->_planManagement.getStartIndices()[i]];
        if (first == second) {
            return false;
        }
    }
    return true;
}


template<class T>
bool llPatternMatchingSolver<T>::hasExtendedHeadToHead(int idx1, int idx2) {
    // The order of idx1 and idx2 does not matter
    // Return true if the paths at idx1 and idx2 are pairwise solvable, false otherwise
    auto path1 = this->_planManagement.getInternalPlan()[idx1];
    auto path2 = this->_planManagement.getInternalPlan()[idx2];
    auto start1 = this->_planManagement.getStartIndices()[idx1];
    auto start2 = this->_planManagement.getStartIndices()[idx2];
    auto max_len = std::min(path1.size() - start1, path2.size() - start2);

    for (auto len = 1; len < max_len; len++) {
        auto start_i = start1;
        auto start_j = start2 + len;
        auto flag = true;
        for (auto offset = 0; offset <= len; offset++) {
            if (path1[start_i + offset] != path2[start_j - offset]) {
                flag = false;
                break;
            }
        }
        if (flag) {
            return true;
        }
    }

    return false;
}

template<class T>
bool llPatternMatchingSolver<T>::isPartialSolvable(int agentIdx) {
    // Return true if the plan is valid, false otherwise
    for (int i = 0; i < this->_planManagement.getInternalPlan().size(); i++) {
        if (i == agentIdx) continue;
        if (this->hasExtendedHeadToHead(agentIdx, i)) {
            return false;
        }
    }
    return true;
}

template<class T>
bool llPatternMatchingSolver<T>::isSolvable() {
    // Return true if the plan is valid, false otherwise
    for (int i = 0; i < this->_planManagement.getInternalPlan().size(); i++) {
        for (int j = i + 1; j < this->_planManagement.getInternalPlan().size(); j++) {
            if (this->hasExtendedHeadToHead(i, j)) {
                return false;
            }
        }
    }
    return true;
};

template<class T>
bool llPatternMatchingWithCdSolver<T>::isPartialSolvable(int agentIdx) {
    // Return true if the plan is valid, false otherwise
    for (int i = 0; i < this->_planManagement.getInternalPlan().size(); i++) {
        if (i == agentIdx) continue;
        if (this->hasExtendedHeadToHead(agentIdx, i)) {
            return false;
        }
    }
    return !isPartialTrivialCyclicExists(this->_planManagement, agentIdx);
}

template<class T>
bool llPatternMatchingWithCdSolver<T>::isSolvable() {
    // Return true if the plan is valid, false otherwise
    for (int i = 0; i < this->_planManagement.getInternalPlan().size(); i++) {
        for (int j = i + 1; j < this->_planManagement.getInternalPlan().size(); j++) {
            if (this->hasExtendedHeadToHead(i, j)) {
                return false;
            }
        }
    }
    for (int i = 0; i < this->_planManagement.getInternalPlan().size(); i++) {
        if (isPartialTrivialCyclicExists(this->_planManagement, i)) {  // Todo: Can be optimized
            return false;
        }
    }
    return true;
}

template<class T>
bool isPartialTrivialCyclicExists(const PlanController<T> &planManagement, int agentIdx) {
    std::unordered_map<T, T> edges; // The out-degree of each node is at most 1
    for (int i = 0; i < planManagement.getInternalPlan().size(); i++) {
        auto startIndex = planManagement.getStartIndices()[i];
        if (planManagement.getInternalPlan()[i].size() - startIndex < 2) continue;
        auto node1 = planManagement.getInternalPlan()[i][startIndex];
        auto node2 = planManagement.getInternalPlan()[i][startIndex + 1];
        edges[node1] = node2;
    }

    // Check if there is a cycle: starting node is the start node of agentIdx
    std::unordered_set<T> visited;

    auto startNode = planManagement.getInternalPlan()[agentIdx][planManagement.getStartIndices()[agentIdx]];
    while (true) {
        if (visited.find(startNode) != visited.end()) return true;
        else if (edges.find(startNode) == edges.end()) return false;
        else visited.insert(startNode);
        startNode = edges[startNode];
    }
}

template
class SolverBase<int>;

template
class NaiveSolver<int>;

template
class llPatternMatchingSolver<int>;

template
class llPatternMatchingWithCdSolver<int>;

template
bool isPartialTrivialCyclicExists(const PlanController<int> &planManagement, int agentIdx);
