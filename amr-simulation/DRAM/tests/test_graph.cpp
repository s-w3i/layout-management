#include <gtest/gtest.h>
#include <chrono>
#include <light-graph.hpp>

TEST(GraphTest, AddNodeTest) {
    Graph<int> graph;
    graph.addNode(1);
    graph.addNode(2);

    EXPECT_TRUE(graph.hasNode(1));
    EXPECT_TRUE(graph.hasNode(2));
    EXPECT_FALSE(graph.hasNode(3));
}

TEST(GraphTest, AddEdgeTest) {
    Graph<int> graph;
    graph.addNode(1);
    graph.addNode(2);
    graph.addEdge(1, 2, 1.0, true);

    EXPECT_EQ(graph.getEdgeWeight(1, 2), 1.0);
    graph.addEdge(2, 1, 2.0, false);

    EXPECT_TRUE(graph.hasEdge(1, 2));
    EXPECT_TRUE(graph.hasEdge(2, 1));
    EXPECT_FALSE(graph.hasEdge(1, 1));

    EXPECT_EQ(graph.getEdgeWeight(1, 2), 2.0);
    EXPECT_EQ(graph.getEdgeWeight(2, 1), 2.0);
}

TEST(GraphTest, RemoveNodeTest) {
    Graph<int> graph;
    graph.addNode(1);
    graph.addNode(2);
    graph.addEdge(1, 2, 1.0, true);
    graph.removeNode(1);
//
    EXPECT_TRUE(graph.hasNode(2));
    EXPECT_FALSE(graph.hasNode(1));
    EXPECT_FALSE(graph.hasEdge(1, 2));
}

TEST(GraphTest, RemoveEdgeTest) {
    Graph<int> graph;
    graph.addNode(1);
    graph.addNode(2);
    graph.addEdge(1, 2, 1.0, true);
    graph.removeEdge(1, 2);

    EXPECT_TRUE(graph.hasNode(1));
    EXPECT_TRUE(graph.hasNode(2));
    EXPECT_FALSE(graph.hasEdge(1, 2));
}

//TEST(GraphTest, InDegreeTest) {
//    Graph<int> graph;
//    graph.addNode(1);
//    graph.addNode(2);
//    graph.addNode(3);
//    graph.addEdge(1, 2, 1.0, true);
//    graph.addEdge(2, 3, 2.0, true);
//
//    EXPECT_EQ(graph.getInDegree(1), 0);
//    EXPECT_EQ(graph.getInDegree(2), 1);
//    EXPECT_EQ(graph.getInDegree(3), 1);
//}
//
//TEST(GraphTest, OutDegreeTest) {
//    Graph<int> graph;
//    graph.addNode(1);
//    graph.addNode(2);
//    graph.addNode(3);
//    graph.addEdge(1, 2, 1.0, true);
//    graph.addEdge(2, 3, 2.0, true);
//
//    EXPECT_EQ(graph.getOutDegree(1), 1);
//    EXPECT_EQ(graph.getOutDegree(2), 1);
//    EXPECT_EQ(graph.getOutDegree(3), 0);
//}

TEST(GraphTest, PredecessorsTest) {
    Graph<int> graph;
    graph.addNode(1);
    graph.addNode(2);
    graph.addNode(3);
    graph.addEdge(1, 2, 1.0, true);
    graph.addEdge(2, 3, 2.0, true);
    auto predecessors = graph.getPredecessors(3);
    EXPECT_EQ(predecessors.size(), 1);
    EXPECT_EQ(predecessors[0], 2);
}

TEST(GraphTest, SuccessorsTest) {
    Graph<int> graph;
    graph.addNode(1);
    graph.addNode(2);
    graph.addNode(3);
    graph.addEdge(1, 2, 1.0, true);
    graph.addEdge(2, 3, 2.0, true);
    auto successors = graph.getSuccessors(1);
    EXPECT_EQ(successors.size(), 1);
    EXPECT_EQ(successors[0], 2);
}

TEST(GraphTest, EdgeWeightTest) {
    Graph<int> graph;
    graph.addNode(1);
    graph.addNode(2);
    graph.addEdge(1, 2, 1.0, true);

    EXPECT_EQ(graph.getEdgeWeight(1, 2), 1.0);
    graph.setEdgeWeight(1, 2, 2.0);
    EXPECT_EQ(graph.getEdgeWeight(1, 2), 2.0);
}

TEST(GraphTest, SetAndGetNodeWeight) {
    Graph<int, double> g;

    // Add a node with weight 0
    g.addNode(0);

    // Test getNodeWeight with initial weight
    EXPECT_DOUBLE_EQ(g.getNodeWeight(0), 0);

    // Test setNodeWeight and getNodeWeight with new weight
    g.setNodeWeight(0, 5.5);
    EXPECT_DOUBLE_EQ(g.getNodeWeight(0), 5.5);
}

//TEST(GraphTest, SetAndGetNodeWeightThrowsErrorWhenNodeDoesNotExist) {
//    Graph<int, double> g;
//
//    // Try to setNodeWeight on a node that doesn't exist
//    EXPECT_THROW(g.setNodeWeight(0, 1.2), std::invalid_argument);
//
//    // Try to getNodeWeight on a node that doesn't exist
//    EXPECT_THROW(g.getNodeWeight(0), std::invalid_argument);
//}

TEST(GraphTest, ShortestPathTest) {
    Graph<int, double> graph;

    graph.addNode(1);
    graph.addNode(2);
    graph.addNode(3);
    graph.addNode(4);
    graph.addNode(5);
    graph.addNode(6);

    graph.addEdge(1, 2, 2.0);
    graph.addEdge(2, 3, 3.0);
    graph.addEdge(3, 4, 4.0);
    graph.addEdge(1, 4, 5.0);
    graph.addEdge(1, 5, 1.0);
    graph.addEdge(5, 4, 1.0);

    auto result = graph.shortestPath(1, 4, {});
    std::vector<int> expectedPath = {1, 5, 4};
    double expectedCost = 2.0;

    EXPECT_EQ(result.path, expectedPath);
    EXPECT_EQ(result.cost, expectedCost);

    graph.setNodeWeight(5, 100);
    result = graph.shortestPath(1, 4, {});
    expectedPath = {1, 4};
    expectedCost = 5.0;

    EXPECT_EQ(result.path, expectedPath);
    EXPECT_EQ(result.cost, expectedCost);

    graph.setNodeWeight(5, 1);
    result = graph.shortestPath(1, 4, {});
    expectedPath = {1, 5, 4};
    expectedCost = 3.0;

    EXPECT_EQ(result.path, expectedPath);
    EXPECT_EQ(result.cost, expectedCost);

    result = graph.shortestPath(1, 6, {});
    expectedPath = {};
    expectedCost = std::numeric_limits<double>::infinity();

    EXPECT_EQ(result.path, expectedPath);
    EXPECT_EQ(result.cost, expectedCost);
}

class GraphPerformanceTest : public ::testing::Test {
protected:
    Graph<int, double> graph;

    virtual void SetUp() {
        // Initialize the graph with nodes and edges.
        // Replace the example below with your specific graph.
        for (int i = 0; i < 1000; ++i) {
            graph.addNode(i);
        }

        for (int i = 0; i < 999; ++i) {
            graph.addEdge(i, i + 1, 1.0);
        }
    }
};

//TEST_F(GraphPerformanceTest, OriginalImplementation) {
//    long total_duration = 0;
//    for (int i = 0; i < 1000; ++i) {
//        // Replace "shortestPathOriginal" with the name of your original implementation function.
//        auto start = std::chrono::high_resolution_clock::now();
//        auto path = graph.shortestPathOriginal(0, 999, {});
//        auto end = std::chrono::high_resolution_clock::now();
//        long duration = std::chrono::duration_cast<std::chrono::microseconds>(end - start).count();
//        total_duration += duration;
//    }
//    std::cout << "Original implementation took: " << total_duration << " microseconds" << std::endl;
//}

TEST_F(GraphPerformanceTest, UpdatedImplementation) {
    long total_duration = 0;
    for (int i = 0; i < 1000; ++i) {
        // Replace "shortestPathUpdated" with the name of your updated implementation function.
        auto start = std::chrono::high_resolution_clock::now();
        auto path = graph.shortestPath(0, 999, {});
        auto end = std::chrono::high_resolution_clock::now();
        auto duration = std::chrono::duration_cast<std::chrono::microseconds>(end - start).count();
        total_duration += duration;
    }
    std::cout << "Updated implementation took: " << total_duration << " microseconds" << std::endl;
}
