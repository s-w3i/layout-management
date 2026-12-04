#ifndef DRAM4_SOLVER_STRATEGIES_H
#define DRAM4_SOLVER_STRATEGIES_H

enum SolverStrategies {
    perfect = 0,
    pairwise = 1,
    patternMatching = 2,
    patternMatchingWithCd = 3,
    llPerfect = 4,
    llPairwise = 5,
    llPatternMatching = 6,
    llPatternMatchingWithCd = 7,
    naive = 8,
};

#endif //DRAM4_SOLVER_STRATEGIES_H
