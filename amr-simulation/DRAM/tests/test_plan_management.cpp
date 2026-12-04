#include <gtest/gtest.h>
#include "plan_ctrl.h"

TEST(PlanManagementTests, PlanValidity) {
    vector<vector<int>> plan = {{1, 2, 3},
                                {4, 5, 6},
                                {7, 8, 9}};
    PlanController<int> plan_management(plan);
    EXPECT_TRUE(plan_management.isValidPlan());

    plan = {{1, 2, 3},
            {4, 5, 6},
            {4, 8, 9}};
    plan_management.setPlan(plan);
    EXPECT_FALSE(plan_management.isValidPlan());
}

TEST(PlanManagementTests, Solvability) {
    vector<vector<int>> plan = {{1, 2, 3},
                                {4, 5, 6},
                                {7, 8, 9}};
    PlanController<int> plan_management(plan);
    plan_management.useSolver(SolverStrategies::naive);
    EXPECT_TRUE(plan_management.isSolvable());
}

TEST(PlanManagementTests, GetPlan) {
    vector<vector<int>> plan = {{1, 2, 3},
                                {4, 5, 6},
                                {7, 8, 9}};
    PlanController<int> plan_management(plan);
    auto retrieved_plan = plan_management.getPlan();
    EXPECT_EQ(retrieved_plan, plan);
}

TEST(PlanManagementTests, GetStartIndices) {
    vector<vector<int>> plan = {{1, 2, 3},
                                {4, 5, 6},
                                {7, 8, 9}};
    PlanController<int> plan_management(plan);
    const auto &retrieved_indices = plan_management.getStartIndices();
    vector<int> expected_indices = {0, 0, 0};
    EXPECT_EQ(retrieved_indices, expected_indices);
}

TEST(PlanManagementTests, Undo) {
    vector<vector<int>> plan = {{1, 2, 3},
                                {4, 5, 6},
                                {7, 8, 9}};
    shared_ptr<unordered_set<int>> extended_set = make_shared<unordered_set<int>>();
    PlanController<int> plan_management(plan, extended_set);
    plan_management.allocate(0);
    plan_management.undo();
    auto history = plan_management.getHistory();
    vector<int> expected_history = {};
    EXPECT_EQ(history, expected_history);

    plan = {{1, 2, 3},
            {4, 5, 6},
            {7, 8, 9}};
    plan_management.setPlan(plan);
    extended_set->insert(2);
    // Exception (invalid_argument) should be thrown
    EXPECT_THROW(plan_management.allocate(0), invalid_argument);
}

TEST(PlanManagementTests, Allocate) {
    vector<vector<int>> plan = {{1, 2, 3},
                                {4, 5, 6},
                                {7, 8, 9}};
    PlanController<int> plan_management(plan);
    plan_management.allocate(0);
    plan_management.allocate(1);
    plan_management.allocate(1);
    auto history = plan_management.getHistory();
    vector<int> expected_history = {0, 1, 1};
    EXPECT_EQ(history, expected_history);

    PlanController<int> plan_management2(plan);
    plan = {{1, 2, 3},
            {2, 3}};
    plan_management2.setPlan(plan);
    EXPECT_THROW(plan_management2.allocate(0), invalid_argument);
}

TEST(PlanManagementTest, AllocateIfSolvableTest) {
    vector<vector<int>> plan = {{1, 2, 3},
                                {2, 3, 4},
                                {3, 4, 5}};
    PlanController<int> plan_management(plan);
    plan_management.useSolver(SolverStrategies::naive);
    EXPECT_FALSE(plan_management.allocateIfSolvable(0));

    plan = {{0, 1, 2, 3},
            {2, 3, 4},
            {3, 4, 5}};
    plan_management.setPlan(plan);
    EXPECT_TRUE(plan_management.allocateIfSolvable(0));
    EXPECT_TRUE(plan_management.allocateIfSolvable(2));
    EXPECT_FALSE(plan_management.allocateIfSolvable(0));
}

TEST(PlanManagementTests, isFinished) {
    vector<vector<int>> plan = {{1},
                                {4},
                                {7}};
    PlanController<int> plan_management(plan);
    EXPECT_TRUE(plan_management.isFinished());

    plan = {{1, 2},
            {4},
            {7}};
    plan_management.setPlan(plan);
    EXPECT_FALSE(plan_management.isFinished());
    plan_management.allocate(0);
    EXPECT_TRUE(plan_management.isFinished());
}