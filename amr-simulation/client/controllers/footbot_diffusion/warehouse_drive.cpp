#include "footbot_diffusion.h"
#include <cmath>

namespace {
double wrap(double angle) { return std::remainder(angle, 2*M_PI); }
double slew(double current, double target, double acceleration, double braking, double dt) {
    if (current*target < 0) target = 0;
    double limit = std::abs(target) > std::abs(current) ? acceleration : braking;
    return current + std::clamp(target-current, -limit*dt, limit*dt);
}
double stoppingSpeed(double distance, double braking, double dt) {
    return std::max(0.0, std::sqrt(std::pow(braking*dt,2) + 2*braking*std::max(0.0,distance)) - braking*dt);
}
}

json CFootBotDiffusion::warehouseStatus() const {
    return {{"attached_rack", warehouse_rack.empty() ? json(nullptr) : json(warehouse_rack)},
            {"idle", q.empty() && warehouse_service.is_null() &&
                     std::abs(warehouse_v)<warehouse_speed_tolerance &&
                     std::abs(warehouse_w)<warehouse_w_tolerance},
            {"service_done_id", warehouse_done_id},
            {"v_command", warehouse_v}, {"w_command", warehouse_w}};
}

void CFootBotDiffusion::setWarehouseService(const json &command) {
    if (command.at("id").get<int>() <= warehouse_done_id || !warehouse_service.is_null()) return;
    if (!q.empty() || std::abs(warehouse_v)>=warehouse_speed_tolerance ||
        std::abs(warehouse_w)>=warehouse_w_tolerance) return;
    warehouse_service = command;
    warehouse_service_elapsed = 0;
}

void CFootBotDiffusion::warehouseControlStep() {
    CVector3 position = m_pcPosSens->GetReading().Position;
    CRadians z,y,x;
    m_pcPosSens->GetReading().Orientation.ToEulerAngles(z,y,x);
    double yaw = z.GetValue();
    if (count++ % 5 == 0 && warehouse_service.is_null()) {
        auto actions = client->call("obtain_actions", robot_id).as<SIM_PLAN>();
        insertActions(actions);
    }
    updateQueue();
    while (!q.empty()) {
        const auto &action = q.front();
        double distance = (position-CVector3(action.x,action.y,0)).Length();
        bool stopped = std::abs(warehouse_v)<warehouse_speed_tolerance &&
                       std::abs(warehouse_w)<warehouse_w_tolerance;
        bool finished = (action.type == Action::MOVE && distance < warehouse_position_tolerance && stopped) ||
                        (action.type == Action::TURN && std::abs(wrap(action.angle*M_PI/180-yaw))<warehouse_yaw_tolerance && stopped);
        if (finished) {
            auto ids = action.nodeIDS;
            q.pop_front();
            for (int id : ids) client->call("receive_update",robot_id,id);
        } else if (action.type == Action::MOVE && action.nodeIDS.size()>1 &&
                   distance < (action.nodeIDS.size()-1)*1.0 + warehouse_position_tolerance) {
            client->call("receive_update",robot_id,action.nodeIDS.front());
            q.front().nodeIDS.pop_front();
        } else break;
    }
    double desired_v=0, desired_w=0;
    double a=warehouse_a*warehouse_a_fraction, b=warehouse_b*warehouse_a_fraction;
    double aw=warehouse_aw*warehouse_aw_fraction, bw=warehouse_bw*warehouse_aw_fraction;
    auto rotationSpeed = [&](double error) {
        double speed = std::min(warehouse_max_w*warehouse_w_fraction,
                                stoppingSpeed(std::max(0.0,std::abs(error)-0.002),bw,dt));
        return std::copysign(speed,error);
    };
    if (!warehouse_service.is_null()) {
        string kind = warehouse_service.at("kind");
        bool finished = false;
        if (kind == "ALIGN") {
            double error = wrap(warehouse_service.at("yaw").get<double>()-M_PI/2-yaw);
            desired_w = rotationSpeed(error);
            finished = std::abs(error)<warehouse_yaw_tolerance && std::abs(warehouse_w)<warehouse_w_tolerance;
        } else {
            warehouse_service_elapsed += dt;
            finished = warehouse_service_elapsed + 1e-9 >= warehouse_service.at("duration").get<double>();
        }
        if (finished) {
            if (kind=="JACK_UP") warehouse_rack=warehouse_service.at("rack");
            if (kind=="JACK_DOWN") warehouse_rack.clear();
            warehouse_done_id=warehouse_service.at("id");
            warehouse_service=nullptr;
            desired_w=0;
        }
    } else if (!q.empty()) {
        const auto &action = q.front();
        if (action.type == Action::MOVE) {
            double dx=action.x-position.GetX(), dy=action.y-position.GetY();
            double distance=std::hypot(dx,dy);
            double error=wrap(std::atan2(dy,dx)-yaw);
            if (distance>=warehouse_position_tolerance && std::abs(error)<warehouse_yaw_tolerance) {
                desired_v=std::min(m_fWheelVelocity/100,stoppingSpeed(std::max(0.0,distance-0.002),b,dt));
                desired_w=std::clamp(2*error,-warehouse_max_w*warehouse_w_fraction,warehouse_max_w*warehouse_w_fraction);
            } else if (distance>=warehouse_position_tolerance) desired_w=rotationSpeed(error);
        } else if (action.type == Action::TURN) desired_w=rotationSpeed(wrap(action.angle*M_PI/180-yaw));
        else throw std::runtime_error("Warehouse tasks must use acknowledged services, not default station actions");
    }
    warehouse_v=slew(warehouse_v,desired_v,a,b,dt);
    warehouse_w=slew(warehouse_w,desired_w,aw,bw,dt);
    // The ARGoS foot-bot actuator uses its native 0.14 m track; body twist follows the warehouse limits.
    m_pcWheels->SetLinearVelocity(100*(warehouse_v-0.07*warehouse_w),100*(warehouse_v+0.07*warehouse_w));
}
