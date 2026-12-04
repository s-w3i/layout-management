#include "ExecutionManager.h"
#include "visualization_events.h"
#include <chrono>

/**
 * @namespace RPC API functions for external communication with the
 * MAPF planner and the executor (the robots).
 */
namespace rpc_api {

/// @cond DOXYGEN_EXCLUDE
shared_ptr<ExecutionManager> em = nullptr;
std::mutex globalMutex;
json warehouse_state = json::object();
json warehouse_controls = json::object();
json warehouse_queue_config;
json warehouse_execution_permissions = json::object();
uint64_t warehouse_boundary_sequence = 0;
bool warehouse_boundary_open = false;
json warehouse_boundary;

void warehousePeerMode() {
    lock_guard<mutex> guard(globalMutex);
    em->adg->enablePeerMode();
}

string warehousePeerView(int robot) {
    lock_guard<mutex> guard(globalMutex);
    if(!em->adg->peer_mode || robot<0 || robot>=em->adg->numRobots())throw std::invalid_argument("Invalid peer view");
    if(!em->isADGInitialized() || !warehouse_state.contains("robots"))return "null";
    auto state=warehouse_state.at("robots").at(to_string(robot));
    auto anchor=em->adg->getLastLoc(robot);
    state["anchor"]={int(anchor.second),int(anchor.first)};
    state["smart_orientation"]=em->adg->getRobotCurrOrient(robot);
    state["finished"]=em->adg->finished_node_idx.at(robot);
    state["total"]=em->adg->getGraphSize(robot);
    state["allowed"]=em->adg->peer_allowed.at(robot);
    state["sim_time"]=warehouse_state.at("sim_time");
    return state.dump();
}

string warehousePeerAppend(string payload) {
    lock_guard<mutex> guard(globalMutex);
    auto q=json::parse(payload);
    return em->appendPeerCells(q.at("robot"),q.at("expected_total"),q.at("cells")).dump();
}

void warehousePeerAllow(int robot,int through) {
    lock_guard<mutex> guard(globalMutex);
    if(!em->adg->peer_mode || robot<0 || robot>=em->adg->numRobots() ||
       through < em->adg->peer_allowed.at(robot) || through>=em->adg->getGraphSize(robot))
        throw std::invalid_argument("Invalid peer execution permission");
    em->adg->peer_allowed.at(robot)=through;
}

json warehouseGraphProgress() {
    json result = json::array();
    for (int robot = 0; robot < em->adg->numRobots(); ++robot)
        result.push_back({{"finished", em->adg->finished_node_idx[robot] + 1},
                          {"total", em->adg->getGraphSize(robot)}});
    return result;
}

string warehousePlanningBoundary() {
    lock_guard<mutex> guard(globalMutex);
    if (em->adg->peer_mode)throw std::invalid_argument("Central planning boundary disabled in peer mode");
    if (warehouse_boundary_open) throw std::invalid_argument("A planning boundary is already open");
    if (!em->isADGInitialized()) throw std::invalid_argument("Planning requires initialized robots");
    warehouse_boundary = json::parse(em->getRobotsLocation());
    warehouse_boundary["boundary_id"] = ++warehouse_boundary_sequence;
    warehouse_boundary["graph"] = warehouseGraphProgress();
    auto dependencies = em->adg->retainedDependencySnapshot();
    dependencies["boundary_id"] = warehouse_boundary_sequence;
    dependencies["source_available"] = warehouse_state.contains("sim_time");
    dependencies["sim_time"] = warehouse_state.contains("sim_time") ? warehouse_state["sim_time"] : json(nullptr);
    dependencies["captured_steady_ns"] = std::chrono::duration_cast<std::chrono::nanoseconds>(
        std::chrono::steady_clock::now().time_since_epoch()).count();
    warehouse_boundary["dependencies"] = std::move(dependencies);
    warehouse_boundary_open = true;
    return warehouse_boundary.dump();
}

string warehouseCommitPlan(string payload) {
    lock_guard<mutex> guard(globalMutex);
    auto request = json::parse(payload);
    if (em->adg->peer_mode)throw std::invalid_argument("Central plan commit disabled in peer mode");
    if (!warehouse_boundary_open || request.at("boundary_id") != warehouse_boundary.at("boundary_id"))
        throw std::invalid_argument("Stale or consumed planning boundary");
    auto plan = request.at("plan");
    const auto& permissions = request.at("permitted");
    const auto& paths = plan.at("plan");
    if (!permissions.is_array() || !paths.is_array() || paths.size() != em->adg->numRobots() || permissions.size() != paths.size())
        throw std::invalid_argument("Expected one path and route permission per robot");
    for (int robot = 0; robot < paths.size(); ++robot) {
        if (!permissions[robot].is_boolean() || !paths[robot].is_array() || paths[robot].empty())
            throw std::invalid_argument("Invalid route permission or empty path");
        const auto& start = warehouse_boundary.at("starts").at(robot);
        for (int step = 0; step < paths[robot].size(); ++step) {
            const auto& point = paths[robot][step];
            if (!point.is_array() || point.size() != 4)
                throw std::invalid_argument("Invalid planned waypoint");
            if ((step == 0 || !permissions[robot].get<bool>()) &&
                (point[0] != start.at("row") || point[1] != start.at("col") || point[3] != -1))
                throw std::invalid_argument("Unpermitted extension beyond the committed boundary");
        }
    }
    string encoded = plan.dump();
    em->addNewPlan(encoded);
    warehouse_boundary_open = false;
    return json{{"boundary_id", warehouse_boundary.at("boundary_id")},
                {"graph", warehouseGraphProgress()}}.dump();
}

void warehouseExecutionPermissions(string payload) {
    lock_guard<mutex> guard(globalMutex);
    auto permissions = json::parse(payload);
    if (!permissions.is_object()) throw std::invalid_argument("Expected robot permission map");
    for (const auto& item : permissions.items())
        if (!item.value().is_boolean()) throw std::invalid_argument("Expected boolean movement permission");
    warehouse_execution_permissions = std::move(permissions);
}

void warehouseQueueConfig(string payload) {
    lock_guard<mutex> guard(globalMutex);
    warehouse_queue_config = json::parse(payload);
}

string warehouseQueueMoves(string payload) {
    lock_guard<mutex> guard(globalMutex);
    if(em->adg->peer_mode)throw std::invalid_argument("Central queue movement disabled in peer mode");
    json accepted=json::array();
    if (!em->isADGInitialized() || warehouse_queue_config.is_null() || !warehouse_state.contains("robots")) return accepted.dump();
    const auto& cfg=warehouse_queue_config.at("robot");
    for (const auto& request:json::parse(payload)) {
        int agent=request.at("robot");
        if (agent<0 || agent>=em->adg->numRobots() || em->adg->getNumUnfinishedActions(agent)) continue;
        const auto& source=request.at("source");const auto& target=request.at("target");
        json cells=json::array();
        for (const auto& route:warehouse_queue_config.at("routes")) {
            for (int i=0;i+1<route.size();++i) {
                if (route[i]!=source) continue;
                int dr=route[i+1][0].get<int>()-source[0].get<int>();
                int dc=route[i+1][1].get<int>()-source[1].get<int>();
                if (abs(dr)+abs(dc)!=1) continue;
                json segment=json::array();
                for (int j=i+1;j<route.size();++j) {
                    if (route[j][0].get<int>()-route[j-1][0].get<int>()!=dr ||
                        route[j][1].get<int>()-route[j-1][1].get<int>()!=dc) break;
                    segment.push_back(route[j]);
                    if (route[j]==target) {cells=segment;break;}
                }
            }
        }
        if (cells.empty()) continue;
        auto position=em->adg->getRobotPosition(agent);
        if (position!=make_pair(source[1].get<double>(),source[0].get<double>())) continue;
        const auto& state=warehouse_state["robots"].at(to_string(agent));
        if (!state.at("idle").get<bool>() || state.at("attached_rack").is_null()) continue;
        if (hypot(state.at("x").get<double>()-position.first,state.at("y").get<double>()+position.second)>
            cfg.at("position_tolerance").get<double>()+.003) continue;
        bool clear=true;
        for (const auto& cell:cells) {
            int row=cell[0],col=cell[1];
            if (em->adg->cellReserved(agent,make_pair(double(col),double(row)))) {clear=false;break;}
            for (const auto& item:warehouse_state["robots"].items()) {
                if (stoi(item.key())==agent) continue;
                const auto& other=item.value();bool loaded=!other.at("attached_rack").is_null();
                double length=loaded?warehouse_queue_config.at("rack_size").get<double>():cfg.at("length").get<double>();
                double width=loaded?length:cfg.at("width").get<double>();
                double yaw=other.at("yaw"),cs=abs(cos(yaw)),sn=abs(sin(yaw));
                double hx=(length*cs+width*sn)/2,hy=(length*sn+width*cs)/2;
                if (abs(other.at("x").get<double>()-col)<.5+hx && abs(other.at("y").get<double>()+row)<.5+hy) clear=false;
            }
            if (!clear) break;
        }
        if (!clear) continue;
        em->appendQueueMove(agent,target[0],target[1]);
        warehouse_boundary_open = false;
        accepted.push_back(agent);
    }
    return accepted.dump();
}

string warehouseTick(string payload) {
    lock_guard<mutex> guard(globalMutex);
    warehouse_state = json::parse(payload);
    return warehouse_controls.dump();
}

string warehouseState() {
    lock_guard<mutex> guard(globalMutex);
    json result = warehouse_state;
    if (result.contains("robots")) {
        for (auto &[robot, state] : result["robots"].items()) {
            state["adg_pending"] = em->adg->getNumUnfinishedActions(stoi(robot));
            state["adg_finished"] = em->adg->finished_node_idx[stoi(robot)] + 1;
            state["adg_total"] = em->adg->getGraphSize(stoi(robot));
        }
    }
    return result.dump();
}

void warehouseControls(string payload) {
    lock_guard<mutex> guard(globalMutex);
    warehouse_controls = json::parse(payload);
}

void initOriented(string robot, tuple<int,int> location, int orientation) {
    lock_guard<mutex> guard(globalMutex);
    em->init(robot, location);
    em->adg->setInitialOrientation(stoi(robot), orientation);
}

void freezeSimulationIfNecessary() {
    lock_guard<mutex> guard(globalMutex);
    em->freezeSimulationIfNecessary();
}

// Return the simulation freeze status
bool isSimulationFrozen() {
    lock_guard<mutex> guard(globalMutex);
    return em->isSimulationFrozen();
}

string actionFinished(string &robot_id_str, int node_ID) {
    lock_guard<mutex> guard(globalMutex);
    int agent_id = em->adg->startIndexToRobotID[robot_id_str];
    bool reached_goal =
        node_ID > em->adg->finished_node_idx[agent_id] &&
        em->adg->isTaskCompletionNode(agent_id, node_ID);
    auto goal = reached_goal ? em->adg->getActionGoal(agent_id, node_ID)
                             : make_pair(0.0, 0.0);
    auto result = em->actionFinished(robot_id_str, node_ID);

    if (reached_goal) {
        emit_event({
            {"type", "goal_reached"},
            {"agent", agent_id},
            {"clock", em->getCurrSimStep()},
            {"col", goal.first},
            {"row", goal.second}
        });
    }

    // Emit exec_progress after action is finished
    emit_event({
        {"type", "exec_progress"},
        {"agent", agent_id},
        {"finished", em->adg->finished_node_idx[agent_id] + 1},
        {"total", em->adg->getGraphSize(agent_id)}
    });

    return result;
}

void init(string RobotID, tuple<int, int> init_loc) {
    lock_guard<mutex> guard(globalMutex);
    em->init(RobotID, init_loc);

    // Emit state_change: initialized for this agent
    int agent_id = em->adg->startIndexToRobotID[RobotID];
    emit_event({
        {"type", "state_change"},
        {"agent", agent_id},
        {"value", "initialized"}
    });
}

void closeServer(rpc::server &srv) {
    spdlog::info("Closing server at port {}", em->getRPCPort());

    // Emit state_change: finished for all agents
    int num_robots = em->adg->numRobots();
    for (int i = 0; i < num_robots; ++i) {
        emit_event({
            {"type", "state_change"},
            {"agent", i},
            {"value", "finished"}
        });
    }

    // Emit stats from the final statistics payload
    json stats = em->saveStats();
    stats["type"] = "stats";
    emit_event(stats);

    srv.close_sessions();
    srv.stop();
    spdlog::info("Server closed successfully.");
}
SIM_PLAN obtainActionsFromADG(string RobotID) {
    lock_guard<mutex> guard(globalMutex);
    // Gate new action delivery only. The robot finishes actions it already owns.
    if (!warehouse_execution_permissions.value(RobotID, true)) return {};
    return em->obtainActionsFromADG(RobotID);
}

bool simStatus() {
    lock_guard<mutex> guard(globalMutex);
    return em->stopSimulation();
}

void updateSimStep() {
    lock_guard<mutex> guard(globalMutex);
    em->updateSimStep();
}

void warehouseEventAdvance(int ticks) {
    lock_guard<mutex> guard(globalMutex);
    if(ticks<0 || ticks>1000000 || !em->isADGInitialized())throw std::invalid_argument("Invalid event time increment");
    for(int i=0;i<ticks;++i)em->updateSimStep();
}

vector<SIM_PLAN> warehouseEventActions(vector<string> robots) {
    lock_guard<mutex> guard(globalMutex);
    if(robots.size()>em->adg->numRobots())throw std::invalid_argument("Invalid event robot batch");
    set<string> seen;
    for(const auto& robot:robots) {
        int id=stoi(robot);
        if(id<0 || id>=em->adg->numRobots() || robot!=to_string(id) || !seen.insert(robot).second)throw std::invalid_argument("Invalid event robot");
    }
    vector<SIM_PLAN> result;
    for(const auto& robot:robots) {
        result.push_back(warehouse_execution_permissions.value(robot,true) ? em->obtainActionsFromADG(robot) : SIM_PLAN{});
    }
    return result;
}
void recordStatsPerTick() {
    lock_guard<mutex> guard(globalMutex);
    em->recordStatsPerTick();
}
/// @endcond

/**
 * @brief Get the latest MAPF instance, newly finished task IDs, and
 * initialization status.
 *
 * @return A JSON string with the following schema.
 * @code{.text}
 * {
 *   "initialized": true,
 *   "mapf_instance": {
 *     "starts": [ State, ... ],
 *     "goals":  [ [ Task, ... ], ... ]
 *   },
 *   "new_finished_tasks": [ 0, 1, 2, 3 ]
 * }
 * @endcode
 * - `initialized` indicates whether the system has completed initialization.
 * - `mapf_instance` contains the current MAPF problem state:
 *   - `starts` is a list of `State` objects describing the current start states
 * of all agents:
 *     - Each `State` has the structure:
 *       @code{.json}
 *       {
 *         "location": 42,
 *         "timestep": 10,
 *         "orientation": 1
 *       }
 *       @endcode
 *     - `location` is the flattened cell ID.
 *     - `timestep` is the start timestep, usually `0`.
 *     - `orientation` is encoded as:
 *       - `0`: East
 *       - `1`: North
 *       - `2`: West
 *       - `3`: South
 *   - `goals` is a list of task lists, where each task list corresponds to a
 *     robot:
 *     - Each `Task` object has the structure:
 *       @code{.json}
 *       {
 *         "id": 0,
 *         "location": 84,
 *         "task_wait_time": 0,
 *         "orientation": -1
 *       }
 *       @endcode
 *     - `id` is the unique task identifier.
 *     - `location` is the flattened cell ID of the task location.
 *     - `task_wait_time` is the number of timesteps the agent should wait at
 *        the task location, usually `0`.
 *     - `orientation` is the required orientation at the task location, with
 *       `-1` indicating no constraint.
 * - `new_finished_tasks` is a list of task IDs completed since the last query.
 *
 */
string getRobotsLocation() {
    lock_guard<mutex> guard(globalMutex);
    warehouse_boundary_open = false;
    return em->getRobotsLocation();
}

/**
 * @brief Add a new MAPF plan to the ADG.
 *
 * @details
 * This function takes a JSON string representing a new MAPF plan and adds it
 * to the ADG (Action Dependency Graph). If necessary, it utilizes the backup
 * planner to ensure the plan is integrated correctly.
 *
 * @param new_plan_json_str A JSON string with a new MAPF plan with the
 * following schema:
 * @code{.text}
 * {
 *   "success": true,
 *   "plan": [ [(row, col, timestep, task_id), ... ], ... ],
 *   "congested": false,
 *   "stats": { ... }
 * }
 * @endcode
 * - `plan`: a list of lists of tuples, where each outer list
 *   corresponds to a single robot's path. Each inner list contains tuples of
 *   the form `(row, col, timestep, task_id)`:
 *   - `row`: The row index of the robot's position on the grid.
 *   - `col`: The column index of the robot's position on the grid.
 *   - `timestep`: The timestep at which the robot should be at the specified
 * position.
 *   - `task_id`: The task identifier, or `-1` if no task is associated.
 * - `success`: indicates whether the planner successfully produced
 *   collision-free paths for all robots. If `false`, the backup planner is
 * invoked.
 * - `congested` **[Optional]**: indicates whether congestion was detected,
 *   typically defined as more than half of the robots making no progress.
 * - `stats` **[Optional]**: contains additional planner statistics recorded
 *   by LSMART.
 */
void addNewPlan(string &new_plan_json_str) {
    lock_guard<mutex> guard(globalMutex);
    warehouse_boundary_open = false;
    em->addNewPlan(new_plan_json_str);
}

/**
 * @brief Check if the system has been initialized.
 * @returns a boolean indicating whether the system has been initialized.
 */
bool isInitialized() {
    lock_guard<mutex> guard(globalMutex);
    return em->isADGInitialized();
}

/**
 * @brief Determine whether to invoke the planner.
 * @returns a boolean indicating whether the planner should be invoked. In
 * practice, the MAPF planner can have a while loop checking for this
 * condition to decide whether to request a new MAPF instance from the system.
 */
bool invokePlanner() {
    lock_guard<mutex> guard(globalMutex);
    return em->invokePlanner();
}

}  // namespace rpc_api

/// @cond DOXYGEN_EXCLUDE
int main(int argc, char **argv) {
    namespace po = boost::program_options;
    // Declare the supported options.
    po::options_description desc("Allowed options");
    // clang-format off
    desc.add_options()
            ("help", "produce help message")
            // params for the input instance and experiment settings
            ("num_robots,k", po::value<int>()->required(), "number of robots in server")
            ("port_number,n", po::value<int>()->default_value(8080), "rpc port number")
            ("output_file,o", po::value<string>()->default_value("stats.json"), "output statistic filename")
            ("save_stats,s", po::value<bool>()->default_value(false), "write to files some detailed statistics")
            ("visualizer", po::value<string>()->default_value("none"), "visualizer: none, web, or argos")
            ("screen,s", po::value<int>()->default_value(1), "screen option (0: none; 1: results; 2:all)")
            ("planner_invoke_policy", po::value<string>()->default_value("default"), "planner invoke policy: default or no_action")
            ("sim_window_tick,w", po::value<int>()->default_value(50), "invoke planner every sim_window_tick (default: 50)")
            ("sim_window_timestep", po::value<int>()->default_value(5), "invoke planner every sim_window_timestep (default: 5)")
            ("plan_window_timestep", po::value<int>()->default_value(5), "plan for this many timesteps (default: 5)")
            ("total_sim_step_tick,t", po::value<int>()->default_value(1200), "total simulation step tick (default: 1)")
            ("stop_at_congestion", po::value<bool>()->default_value(true), "stop the simulation when congestion is detected")
            ("ticks_per_second,f", po::value<int>()->default_value(10), "ticks per second for the simulation (default: 10)")
            ("look_ahead_dist,l", po::value<int>()->default_value(5), "look ahead # of actions for the robot to query its location")
            ("look_ahead_tick,m", po::value<int>()->default_value(5), "look ahead tick for the robot to query its location")
            ("seed", po::value<int>()->default_value(0), "random seed for the simulation (default: 0)")
            ("backup_planner", po::value<string>()->default_value("PIBT"), "backup planner: PIBT or none")
            ("backup_single_agent_solver", po::value<string>()->default_value("ASTAR"), "backup single-agent solver: ASTAR, SIPP")
            ("map", po::value<string>()->default_value("maps/empty_32_32.json"), "map filename")
            ("grid_type", po::value<string>()->default_value("four_connected"), "grid type: four_connected, four_connected_with_diagonal, eight_connected")
            ("rotation", po::value<bool>()->default_value(false), "consider rotation when planning and executing")
            ("rotation_time", po::value<int>()->default_value(1), "rotation time for the robots (default: 1)")
            ("heuristic_type", po::value<string>()->default_value("basic"), "heuristic type: basic, landmark")
            ("num_landmarks", po::value<int>()->default_value(20), "number of landmarks for landmark heuristic (default: 20)")
            ("landmark_selection", po::value<string>()->default_value("workstation+endpt_corners"), "landmark selection strategy: random, workstation+endpt_corners")
            ("save_heuristics_table", po::value<bool>()->default_value(false), "save heuristics table or not")
            ("task_assigner_type", po::value<string>()->default_value("windowed"), "windowed, one_goal, distinct_one_goal")
            ("task_file", po::value<string>()->default_value(""), "task file for the robots (default: empty, meaning random tasks)")
            ;
    // clang-format on
    po::variables_map vm;
    po::store(po::parse_command_line(argc, argv, desc), vm);

    if (vm.count("help")) {
        cout << desc << endl;
        return 1;
    }
    po::notify(vm);
    string visualizer = vm["visualizer"].as<string>();
    if (visualizer != "none" && visualizer != "web" &&
        visualizer != "argos") {
        cerr << "visualizer must be one of: none, web, argos" << endl;
        return 1;
    }
    set_visualization_events_enabled(visualizer == "web");
    string filename = "none";
    int port_number = vm["port_number"].as<int>();

    int seed = vm["seed"].as<int>();
    srand(seed);

    rpc_api::em = make_shared<ExecutionManager>(vm);

    // Set up logger
    auto console_logger = spdlog::default_logger()->clone("ExecutionManager");
    spdlog::set_default_logger(console_logger);

    // Setup the server to listen on the specified port number
    rpc::server srv("127.0.0.1", port_number);
    // Invalid boundary tokens must fail the RPC without terminating robot execution.
    srv.suppress_exceptions(true);

    // Bind the function to the server
    srv.bind("receive_update", &rpc_api::actionFinished);
    srv.bind("warehouse_peer_mode", &rpc_api::warehousePeerMode);
    srv.bind("warehouse_peer_view", &rpc_api::warehousePeerView);
    srv.bind("warehouse_peer_append", &rpc_api::warehousePeerAppend);
    srv.bind("warehouse_peer_allow", &rpc_api::warehousePeerAllow);
    srv.bind("warehouse_tick", &rpc_api::warehouseTick);
    srv.bind("warehouse_state", &rpc_api::warehouseState);
    srv.bind("warehouse_controls", &rpc_api::warehouseControls);
    srv.bind("warehouse_queue_config", &rpc_api::warehouseQueueConfig);
    srv.bind("warehouse_queue_moves", &rpc_api::warehouseQueueMoves);
    srv.bind("warehouse_execution_permissions", &rpc_api::warehouseExecutionPermissions);
    srv.bind("warehouse_planning_boundary", &rpc_api::warehousePlanningBoundary);
    srv.bind("warehouse_commit_plan", &rpc_api::warehouseCommitPlan);
    srv.bind("init_oriented", &rpc_api::initOriented);
    srv.bind("init", &rpc_api::init);
    srv.bind("is_initialized", &rpc_api::isInitialized);
    srv.bind("get_location", &rpc_api::getRobotsLocation);
    srv.bind("add_plan", &rpc_api::addNewPlan);
    srv.bind("obtain_actions", &rpc_api::obtainActionsFromADG);
    srv.bind("update_sim_step", &rpc_api::updateSimStep);
    srv.bind("warehouse_event_advance", &rpc_api::warehouseEventAdvance);
    srv.bind("warehouse_event_actions", &rpc_api::warehouseEventActions);
    srv.bind("invoke_planner", &rpc_api::invokePlanner);
    srv.bind("close_server", [&srv]() { rpc_api::closeServer(srv); });
    srv.bind("freeze_simulation_if_necessary",
             &rpc_api::freezeSimulationIfNecessary);
    srv.bind("is_simulation_frozen", &rpc_api::isSimulationFrozen);
    srv.bind("sim_status", &rpc_api::simStatus);
    srv.bind("record_stats_per_tick", &rpc_api::recordStatsPerTick);
    srv.run();  // Start the server, blocking call

    return 0;
}

/// @endcond
