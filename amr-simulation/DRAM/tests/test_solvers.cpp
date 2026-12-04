#include <gtest/gtest.h>
#include "plan_ctrl.h"

TEST(SolverTests, NaiveSolver) {
    vector<vector<int>> plan = {{1, 2, 3},
                                {4, 5, 6},
                                {7, 8, 9}};
    PlanController<int> plan_management(plan);
    plan_management.useSolver(SolverStrategies::naive);
    EXPECT_TRUE(plan_management.isSolvable());

    plan = {{1, 2, 3},
            {4, 5, 6},
            {4, 8, 9}};
    plan_management.setPlan(plan);
    EXPECT_FALSE(plan_management.isSolvable());
}

TEST(SolverTests, llPatternMatchingSolver) {
    vector<vector<int>> plan = {{1, 2, 3},
                                {4, 5, 6},
                                {7, 8, 9}};
    PlanController<int> plan_management(plan);
    plan_management.useSolver(SolverStrategies::llPatternMatching);
    EXPECT_TRUE(plan_management.isSolvable());

    plan = {{6, 5, 9},
            {5, 6, 7}};
    plan_management.setPlan(plan);
    EXPECT_FALSE(plan_management.isSolvable());

    plan = {{5, 6, 7},
            {6, 5, 9}};
    plan_management.setPlan(plan);
    EXPECT_FALSE(plan_management.isSolvable());

    plan = {{5, 6, 7, 8},
            {7, 6, 5, 1}};
    plan_management.setPlan(plan);
    EXPECT_FALSE(plan_management.isSolvable());

    // Special case: length of a plan is one
    plan = {{5, 6, 7, 8},
            {8}};
    plan_management.setPlan(plan);
    EXPECT_TRUE(plan_management.isSolvable());

    // Special case: length of a plan is one
    plan = {{8},
            {5, 6, 7, 8}};
    plan_management.setPlan(plan);
    EXPECT_TRUE(plan_management.isSolvable());

    plan = {{1, 2},
            {2, 3, 4}};
    plan_management.setPlan(plan);
    EXPECT_TRUE(plan_management.isSolvable());

    plan = {{6, 5, 9},
            {1, 2, 5, 6, 7}};
    plan_management.setPlan(plan);
    plan_management.allocate(1);
    plan_management.allocate(1);
    EXPECT_FALSE(plan_management.isSolvable());

    plan = {{1, 2, 5, 6},
            {8, 6, 5, 9}};
    plan_management.setPlan(plan);
    plan_management.allocate(0);
    plan_management.allocate(0);
    plan_management.allocate(1);
    EXPECT_FALSE(plan_management.isSolvable());
}