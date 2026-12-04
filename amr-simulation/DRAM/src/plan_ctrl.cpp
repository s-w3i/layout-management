#include <stdexcept>
#include <unordered_set>
#include "plan_ctrl.h"

template<class T>
PlanController<T>::PlanController(vector<vector<T>> plan, shared_ptr<unordered_set<T>> extendedReservations) {
    this->init(plan, extendedReservations);
}

template<class T>
void PlanController<T>::init(vector<vector<T>> plan, shared_ptr<unordered_set<T>> extendedReservations) {
    this->setPlan(plan);
    // Initialize the solver to be a NaiveSolver.
    this->_solver = std::unique_ptr<SolverBase<T>>(new NaiveSolver<T>(*this));
    this->_extendedReservations = extendedReservations;
    if (this->_extendedReservations == nullptr) {
        this->_extendedReservations = std::make_shared<unordered_set<T>>();
    }
}
template<class T>
void PlanController<T>::setPlan(vector<vector<T>> plan) {
    this->_plan = plan;
    this->_start_indices = vector<int>(plan.size(), 0);
    this->_history = vector<int>();
    this->_reservations = unordered_set<T>();
    // Make sure no path is empty.
    for (int i = 0; i < plan.size(); i++) {
        if (plan[i].empty()) {
            throw std::invalid_argument("Empty path");
        }
    }
    for (int i = 0; i < plan.size(); i++) {
        this->_reservations.insert(plan[i][0]);
    }
}

template<class T>
void PlanController<T>::updatePath(int idx, vector<T> path) {
    /* Update the path at index idx with the new path. Raises an exception if the index is out of bounds. This method will call resetHistory.*/
    if (idx < 0 || idx >= this->_plan.size()) {
        throw std::out_of_range("Index out of bounds");
    }
    /* Make sure no path is empty */
    if (path.empty()) {
        throw std::invalid_argument("Empty path");
    }
    auto prevStart = this->_plan[idx][this->_start_indices[idx]];
    this->_reservations.erase(prevStart);
    this->_reservations.insert(path[0]);
    this->_plan[idx] = path;
    this->_start_indices[idx] = 0;
    this->resetHistory();
}

template<class T>
bool PlanController<T>::isValidPlan() const {
    /* Check if the plan is valid. A plan is valid if all paths are non-empty & the start nodes are unique. */
    return this->_reservations.size() == this->_plan.size();
}

template<class T>
const vector<vector<T>> &PlanController<T>::getInternalPlan() const {
    return this->_plan;
}

template<class T>
vector<vector<T>> PlanController<T>::getPlan() const {
    /* Return the plan. */
    vector<vector<T>> plan;
    plan.reserve(this->_plan.size());
    for (int i = 0; i < this->_plan.size(); i++) {
        plan.push_back(vector<T>(this->_plan[i].begin() + this->_start_indices[i], this->_plan[i].end()));
    }
    return plan;
}

template<class T>
const vector<int> &PlanController<T>::getStartIndices() const {
    return this->_start_indices;
}

template<class T>
void PlanController<T>::useSolver(SolverStrategies strategy) {
    switch (strategy) {
        case SolverStrategies::naive:
            this->_solver = std::unique_ptr<SolverBase<T>>(new NaiveSolver<T>(*this));
            break;
        case SolverStrategies::llPatternMatching:
            this->_solver = std::unique_ptr<SolverBase<T>>(new llPatternMatchingSolver<T>(*this));
            break;
        case SolverStrategies::llPatternMatchingWithCd:
            this->_solver = std::unique_ptr<SolverBase<T>>(new llPatternMatchingWithCdSolver<T>(*this));
            break;
        default:
            throw std::invalid_argument("Invalid strategy");
    }
}

template<class T>
void PlanController<T>::useSolver(unique_ptr<SolverBase<int>> &solver) {
    this->_solver = std::move(solver);
}


template<class T>
bool PlanController<T>::isSolvable() const {
    if (this->_solver == nullptr) {
        throw std::runtime_error("Solver not initialized");
    }
    return this->_solver->isSolvable();
}

template<class T>
bool PlanController<T>::isPartialSolvable(int idx) const {
    return this->_solver->isPartialSolvable(idx);
}

template<class T>
void PlanController<T>::allocate(int idx) {
    if (idx < 0 || idx >= this->_plan.size()) {
        throw std::out_of_range("Index out of bounds");
    }
    if (this->_start_indices[idx] >= this->_plan[idx].size() - 1) {
        throw std::invalid_argument("No more allocation for this path");
    }
    // Make sure the resource to be allocated is not in the extended reservations.
    auto nextResource = this->_plan[idx][this->_start_indices[idx] + 1];
    if (this->_extendedReservations->find(nextResource) != this->_extendedReservations->end()) {
        throw std::invalid_argument("Resource to be allocated is in the extended reservations");
    }

    auto n = this->_plan[idx][this->_start_indices[idx] + 1];
    if (this->_reservations.find(n) != this->_reservations.end()) {
        throw std::invalid_argument("Resource to be allocated is already reserved");
    } else {
        this->_start_indices[idx] += 1;
        this->_history.push_back(idx);
        this->_reservations.erase(this->_plan[idx][this->_start_indices[idx] - 1]);
        this->_reservations.insert(this->_plan[idx][this->_start_indices[idx]]);
    }
}

template<class T>
void PlanController<T>::undo() {
    if (this->_history.empty()) {
        throw std::out_of_range("No tiny to undo");
    }
    int idx = this->_history.back();
    this->_history.pop_back();
    this->_start_indices[idx] -= 1;
    this->_reservations.erase(this->_plan[idx][this->_start_indices[idx] + 1]);
    this->_reservations.insert(this->_plan[idx][this->_start_indices[idx]]);
}

template<class T>
vector<int> PlanController<T>::getHistory() const {
    return this->_history;
}

template<class T>
void PlanController<T>::resetHistory() {
    this->_history = vector<int>();
}

template<class T>
bool PlanController<T>::allocateIfSolvable(int idx) {
    // Allocate the plan at index idx if the plan is solvable after the allocation.
    try {
        this->allocate(idx);
    } catch (std::out_of_range &e) {
        return false;
    } catch (std::invalid_argument &e) {
        return false;
    }

    // Check if the plan is solvable after the allocation.
    if (this->isPartialSolvable(idx)) {
        return true;
    } else {
        this->undo();
        return false;
    }
}

template<class T>
bool PlanController<T>::isFinished() const {
    for (int i = 0; i < this->_plan.size(); i++) {
        if (this->_start_indices[i] < this->_plan[i].size() - 1) {
            return false;
        }
    }
    return true;
}


template
class PlanController<int>;