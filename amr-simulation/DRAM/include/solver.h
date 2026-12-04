#ifndef DRAM4_SOLVER_H
#define DRAM4_SOLVER_H

#include "plan_ctrl.h"
#include <unordered_map>

template<class T>
class PlanController;

template<class T>
bool isPartialTrivialCyclicExists(const PlanController<T> &planManagement);

template<class T>
class SolverBase {
protected:
    const PlanController<T> &_planManagement;
public:
    virtual bool isSolvable() = 0;

    virtual bool isPartialSolvable(int agentIdx) = 0;

    explicit SolverBase(const PlanController<T> &_planManagement);
    virtual ~SolverBase() = default;
};

template<class T>
class NaiveSolver : public SolverBase<T> {
public:
    using SolverBase<T>::SolverBase;

    bool isPartialSolvable(int agentIdx) override;

    bool isSolvable() override;
};


template<class T>
class llPatternMatchingSolver : public SolverBase<T> {
protected:
    bool hasExtendedHeadToHead(int idx1, int idx2);

public:

    using SolverBase<T>::SolverBase;

    bool isPartialSolvable(int agentIdx) override;

    bool isSolvable() override;
};

template<class T>
class llPatternMatchingWithCdSolver : public llPatternMatchingSolver<T> {

public:
    using llPatternMatchingSolver<T>::llPatternMatchingSolver;

    bool isPartialSolvable(int agentIdx) override;

    bool isSolvable() override;
};


#endif //DRAM4_SOLVER_H
