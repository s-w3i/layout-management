#include "trajectory_loop_functions.h"
#include <cmath>

// A separate connection lets physics wait without blocking the native motion RPC server.
void CTrajectoryLoopFunctions::warehouseAdvance() {
    if(!warehouse_step_client)return;
    json commands=json::parse(warehouse_step_client->call("advance",time_step_tick).as<string>());
    for(auto &[robot,waypoints]:m_tWaypoints) {
        if(commands.contains(robot->GetId()))
            dynamic_cast<CFootBotDiffusion&>(robot->GetControllableEntity().GetController()).setWarehouseService(commands[robot->GetId()]);
    }
}

void CTrajectoryLoopFunctions::warehouseShape(CFootBotEntity &robot, bool loaded) {
    auto &model=dynamic_cast<CDynamics2DFootBotModel&>(robot.GetEmbodiedEntity().GetPhysicsModel("dyn2d"));
    auto &engine=dynamic_cast<CDynamics2DEngine&>(GetSimulator().GetPhysicsEngine("dyn2d"));
    cpSpace *space=engine.GetPhysicsSpace();
    cpGroup group=reinterpret_cast<cpGroup>(&robot);
    auto set_group=[](cpBody*,cpShape *shape,void *data) {
        cpShapeSetGroup(shape,*static_cast<cpGroup*>(data));
    };
    cpBodyEachShape(model.GetActualBaseBody(),set_group,&group);
    cpBodyEachShape(model.GetActualGripperBody(),set_group,&group);
    auto found=warehouse_shapes.find(robot.GetId());
    if (found!=warehouse_shapes.end()) {
        cpSpaceRemoveShape(space,found->second);
        cpShapeFree(found->second);
    }
    cpShape *shape=cpBoxShapeNew(model.GetActualBaseBody(),
        loaded ? warehouse_rack_size : warehouse_length,
        loaded ? warehouse_rack_size : warehouse_width);
    cpShapeSetFriction(shape,0.7);
    cpShapeSetElasticity(shape,0);
    cpShapeSetGroup(shape,group);
    cpShapeSetUserData(shape,&model);
    cpSpaceAddShape(space,shape);
    warehouse_shapes[robot.GetId()]=shape;
}

void CTrajectoryLoopFunctions::warehouseRack(const string &rack, double x, double y, bool present) {
    double offset=(warehouse_rack_size-warehouse_leg_width)/2;
    for (int i=0;i<4;++i) {
        string id=rack+"_leg_"+std::to_string(i);
        if (present) {
            auto *box=new CBoxEntity(id,CVector3(x+(i/2 ? offset:-offset),y+(i%2 ? offset:-offset),0),
                CQuaternion(),false,CVector3(warehouse_leg_width,warehouse_leg_width,0.34));
            AddEntity(*box);
        } else RemoveEntity(id);
    }
}

void CTrajectoryLoopFunctions::warehouseTick(bool initial) {
    json robots=json::object();
    for (auto &[robot,waypoints] : m_tWaypoints) {
        string id=robot->GetId();
        auto &controller=dynamic_cast<CFootBotDiffusion&>(robot->GetControllableEntity().GetController());
        json state=controller.warehouseStatus();
        const auto &anchor=robot->GetEmbodiedEntity().GetOriginAnchor();
        CRadians z,y,x;
        anchor.Orientation.ToEulerAngles(z,y,x);
        double yaw=std::remainder(z.GetValue()+M_PI/2,2*M_PI);
        double px=-anchor.Position.GetY(),py=anchor.Position.GetX();
        double vx=0,vy=0,w=0;
        if (!initial && warehouse_previous.contains(id)) {
            const auto &prev=warehouse_previous[id];
            vx=(px-prev["x"].get<double>())/warehouse_dt;
            vy=(py-prev["y"].get<double>())/warehouse_dt;
            w=std::remainder(yaw-prev["yaw"].get<double>(),2*M_PI)/warehouse_dt;
        }
        state.update({{"x",px},{"y",py},{"yaw",yaw},{"vx",vx},{"vy",vy},{"w",w}});
        string old_rack=warehouse_loaded.value(id,string(""));
        string rack=state["attached_rack"].is_null() ? "" : state["attached_rack"].get<string>();
        if (old_rack!=rack) {
            if (!rack.empty()) warehouseRack(rack,anchor.Position.GetX(),anchor.Position.GetY(),false);
            warehouseShape(*robot,!rack.empty());
            if (!old_rack.empty()) warehouseRack(old_rack,std::round(anchor.Position.GetX()),std::round(anchor.Position.GetY()),true);
            warehouse_loaded[id]=rack;
        }
        state["physics_contact"]=robot->GetEmbodiedEntity().IsCollidingWithSomething();
        robots[id]=state;
    }
    warehouse_previous=robots;
    json snapshot={{"sim_time",time_step_tick*warehouse_dt},{"robots",robots}};
    warehouse_log << snapshot.dump() << '\n';
    if (time_step_tick%50==0) warehouse_log.flush();
    json commands=json::parse(client->call("warehouse_tick",snapshot.dump()).as<string>());
    for (auto &[robot,waypoints] : m_tWaypoints) {
        if (commands.contains(robot->GetId()))
            dynamic_cast<CFootBotDiffusion&>(robot->GetControllableEntity().GetController()).setWarehouseService(commands[robot->GetId()]);
    }
}
