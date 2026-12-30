#ifndef TRAJECTORY_LOOP_FUNCTIONS_H
#define TRAJECTORY_LOOP_FUNCTIONS_H

#include <argos3/core/simulator/loop_functions.h>
#include <argos3/plugins/robots/foot-bot/simulator/footbot_entity.h>
#include <argos3/plugins/simulator/visualizations/qt-opengl/qtopengl_render.h>
#include <argos3/plugins/robots/foot-bot/simulator/dynamics2d_footbot_model.h>
#include <argos3/plugins/simulator/physics_engines/dynamics2d/dynamics2d_engine.h>
#include <argos3/plugins/simulator/entities/box_entity.h>

#include "controllers/footbot_diffusion/footbot_diffusion.h"
#include "utils/common.h"

using namespace argos;

class CTrajectoryLoopFunctions : public CLoopFunctions {
public:
    typedef map<CFootBotEntity*, vector<CVector3> > TWaypointMap;
    TWaypointMap m_tWaypoints;

public:
    virtual ~CTrajectoryLoopFunctions() {
    }

    virtual void Init(TConfigurationNode& t_tree);

    virtual void Reset();

    virtual void PostStep();

    virtual void PreStep();

    void PostExperiment() override;

    bool IsExperimentFinished() override;

    void Destroy() override;

    inline const TWaypointMap& GetWaypoints() const {
        return m_tWaypoints;
    }

private:
    void addMobileVisualization();

public:
    vector<CVector3> task_stations;

private:
    bool is_initialized = false;
    int port_number = -1;
    shared_ptr<rpc::client> client;
    shared_ptr<rpc::client> warehouse_step_client;
    int time_step_tick = 0;
    bool end_sim = false;
    bool warehouse_mode = false;
    bool warehouse_realtime = true;
    double warehouse_dt = 0.02;
    double warehouse_rate = 1.0;
    double warehouse_length = 0.6, warehouse_width = 0.45, warehouse_rack_size = 0.7;
    double warehouse_leg_width = 0.025;
    std::chrono::steady_clock::time_point warehouse_start;
    std::ofstream warehouse_log;
    json warehouse_previous = json::object();
    json warehouse_loaded = json::object();
    map<string,cpShape*> warehouse_shapes;
    void warehouseTick(bool initial=false);
    void warehouseAdvance();
    void warehouseShape(CFootBotEntity &robot, bool loaded);
    void warehouseRack(const string &rack, double x, double y, bool present);
};

#endif
