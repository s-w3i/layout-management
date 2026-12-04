#include <pybind11/pybind11.h>
#include <pybind11/stl.h>
#include <algorithm>
#include <cmath>
#include <limits>
#include <queue>
#include <stdexcept>
#include "plan_ctrl.h"

namespace py = pybind11;

// Heading is part of routing cost; the executor performs each turn before forward motion.
std::vector<int> route(int width, const std::vector<bool>& blocked,
                       const std::vector<bool>& lanes, int start, int goal, int heading,
                       double move_time, const std::vector<double>& turn_time,
                       const std::vector<double>& congestion, const std::vector<int>& banned) {
    if (width<=0) throw std::invalid_argument("Invalid graph width");
    const int cells = blocked.size(), height = cells / width;
    if (width <= 0 || cells % width || start < 0 || goal < 0 || start >= cells || goal >= cells ||
        heading < 0 || heading > 3 || lanes.size() != cells * 5 || turn_time.size() != 3 ||
        congestion.size() != cells || banned.size() % 2 || move_time <= 0)
        throw std::invalid_argument("Invalid directed motion graph");
    if (start == goal) return {start};
    const int dr[] = {0,1,0,-1}, dc[] = {1,0,-1,0};
    const double inf = std::numeric_limits<double>::infinity();
    std::vector<double> cost(cells*4, inf);
    std::vector<int> previous(cells*4, -1);
    using Item = std::pair<double,int>;
    std::priority_queue<Item,std::vector<Item>,std::greater<Item>> open;
    int initial = start*4+heading, last = -1;
    cost[initial] = 0; open.emplace(0, initial);
    while (!open.empty()) {
        auto [elapsed,state] = open.top(); open.pop();
        if (elapsed != cost[state]) continue;
        int cell = state/4, facing = state%4;
        if (cell == goal) {last = state; break;}
        for (int direction=0; direction<4; ++direction) {
            int row=cell/width+dr[direction], col=cell%width+dc[direction];
            if (row<0 || row>=height || col<0 || col>=width || !lanes[cell*5+direction+1]) continue;
            int next=row*width+col;
            if (blocked[next]) continue;
            bool excluded=false;
            for (size_t k=0; k<banned.size(); k+=2)
                if (banned[k]==cell && banned[k+1]==next) {excluded=true;break;}
            if (excluded) continue;
            int angle=std::min((direction-facing+4)%4,(facing-direction+4)%4);
            double candidate=elapsed+move_time+turn_time[angle]+congestion[next];
            int target=next*4+direction;
            if (candidate<cost[target]) {
                cost[target]=candidate;previous[target]=state;open.emplace(candidate,target);
            }
        }
    }
    if (last<0) return {};
    std::vector<int> path;
    for (int node=last;node>=0;node=previous[node]) path.push_back(node/4);
    std::reverse(path.begin(),path.end());
    return path;
}

py::dict allocate(const std::vector<std::vector<int>>& routes,
                  const std::vector<int>& order, int horizon, const std::string& strategy) {
    if (routes.empty() || order.size()!=routes.size() || horizon<1)
        throw std::invalid_argument("Invalid fleet allocation request");
    auto sorted=order;std::sort(sorted.begin(),sorted.end());
    for (int i=0;i<sorted.size();++i) if (sorted[i]!=i) throw std::invalid_argument("Invalid allocation order");
    PlanController<int> controller(routes);
    if (!controller.isValidPlan()) throw std::invalid_argument("Duplicate physical/committed starts");
    if (strategy=="pattern") controller.useSolver(SolverStrategies::llPatternMatching);
    else if (strategy=="cycle") controller.useSolver(SolverStrategies::llPatternMatchingWithCd);
    else if (strategy=="naive") controller.useSolver(SolverStrategies::naive);
    else throw std::invalid_argument("Unknown DRAM solver");
    std::vector<std::vector<int>> paths(routes.size());
    for (int i=0;i<routes.size();++i) paths[i].push_back(routes[i][0]);
    int accepted=0,rejected=0;
    for (int step=0;step<horizon;++step) {
        // Several passes let a following AGV reserve a cell after its leader advances.
        std::vector<bool> advanced(routes.size(),false);
        bool changed=true;
        while (changed) {
            changed=false;
            for (int agent:order) {
                if (advanced[agent]) continue;
                if (controller.allocateIfSolvable(agent)) {
                    advanced[agent]=true;changed=true;++accepted;
                }
            }
        }
        auto remaining=controller.getPlan();
        for (int i=0;i<routes.size();++i) {
            paths[i].push_back(remaining[i][0]);
            rejected+=!advanced[i] && remaining[i].size()>1;
        }
    }
    py::dict result;
    result["paths"]=paths;result["accepted"]=accepted;result["blocked"]=rejected;
    result["allocation_history"]=controller.getHistory();
    return result;
}

// A token holder changes only its own cursor, using the original DRAM check.
bool try_allocate(const std::vector<std::vector<int>>& routes,
                  const std::vector<int>& cursors,int agent,const std::string& strategy) {
    if(routes.empty() || cursors.size()!=routes.size() || agent<0 || agent>=int(routes.size()))
        throw std::invalid_argument("Invalid peer allocation snapshot");
    std::vector<std::vector<int>> remaining;
    for(size_t i=0;i<routes.size();i++) {
        if(cursors[i]<0 || cursors[i]>=int(routes[i].size()))throw std::invalid_argument("Invalid route cursor");
        remaining.emplace_back(routes[i].begin()+cursors[i],routes[i].end());
    }
    PlanController<int> controller(remaining);
    if(!controller.isValidPlan())throw std::invalid_argument("Duplicate peer reservations");
    if(strategy=="cycle")controller.useSolver(SolverStrategies::llPatternMatchingWithCd);
    else if(strategy=="pattern")controller.useSolver(SolverStrategies::llPatternMatching);
    else if(strategy!="naive")throw std::invalid_argument("Unknown DRAM strategy");
    return controller.allocateIfSolvable(agent);
}

// Keep the original solver and immutable routes; replay only newly accepted transitions.
class AllocationReplay {
    PlanController<int> controller;
    std::vector<std::pair<int,int>> applied;
public:
    AllocationReplay(const std::vector<std::vector<int>>& routes,const std::string& strategy):controller(routes) {
        if(routes.empty() || !controller.isValidPlan())throw std::invalid_argument("Invalid peer routes");
        if(strategy=="cycle")controller.useSolver(SolverStrategies::llPatternMatchingWithCd);
        else if(strategy=="pattern")controller.useSolver(SolverStrategies::llPatternMatching);
        else if(strategy!="naive")throw std::invalid_argument("Unknown DRAM strategy");
    }
    bool check(const std::vector<std::pair<int,int>>& history,size_t prefix,int agent) {
        if(prefix>history.size() || prefix<applied.size() ||
           !std::equal(applied.begin(),applied.end(),history.begin()))
            throw std::invalid_argument("Changed allocation replay history");
        for(size_t i=applied.size();i<prefix;++i) {
            if(history[i].first<0)throw std::invalid_argument("Invalid allocation step");
            controller.allocate(history[i].second);applied.push_back(history[i]);
        }
        if(agent<0 || agent>=int(controller.getInternalPlan().size()))throw std::invalid_argument("Invalid peer robot");
        bool accepted=controller.allocateIfSolvable(agent);
        if(accepted)controller.undo();
        return accepted;
    }
};

PYBIND11_MODULE(_dram, m) {
    m.def("pair_conflict", [](const std::vector<int>& first, const std::vector<int>& second) {
        if(first.empty() || second.empty())throw std::invalid_argument("Empty conflict route");
        PlanController<int> controller({first,second});
        controller.useSolver(SolverStrategies::llPatternMatching);
        return !controller.isPartialSolvable(0);
    });
    py::class_<AllocationReplay>(m,"AllocationReplay")
        .def(py::init<const std::vector<std::vector<int>>&,const std::string&>())
        .def("check",&AllocationReplay::check);
    m.def("try_allocate", &try_allocate);
    m.def("route", &route);
    m.def("allocate", &allocate);
}
