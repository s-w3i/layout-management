#pragma once

#include <vector>
#include <memory>
#include "solver.h"
#include "solver_strategies.h"
#include <unordered_set>

using namespace std;

template<class T>
class SolverBase;


template<class T>
class PlanController {
private:
    vector<vector<T>> _plan;
    vector<int> _start_indices;
    vector<int> _history;
    unique_ptr<SolverBase<T>> _solver;
    shared_ptr<unordered_set<T>> _extendedReservations;
    unordered_set<T> _reservations;

public:

    PlanController() = default;

    explicit PlanController(vector<vector<T>> plan, shared_ptr<unordered_set<T>> extendedReservations = nullptr);

    void init(vector<vector<T>> plan, shared_ptr<unordered_set<T>> extendedReservations = nullptr);

    void setPlan(vector<vector<T>> plan);

    void updatePath(int idx, vector<T> path);

    [[nodiscard]] bool isValidPlan() const;

    [[nodiscard]] bool isSolvable() const;

    [[nodiscard]] bool isPartialSolvable(int idx) const;

    [[nodiscard]] vector<vector<T>> getPlan() const;

    [[nodiscard]] const vector<vector<T>> &getInternalPlan() const;

    [[nodiscard]] const vector<int> &getStartIndices() const;

    void useSolver(SolverStrategies strategy);

    void useSolver(unique_ptr<SolverBase<int>> &solver);

    [[nodiscard]] vector<int> getHistory() const;

    void resetHistory();

    void undo();

    void allocate(int idx);

    bool allocateIfSolvable(int idx);

    [[nodiscard]] bool isFinished() const;
};


