#include "usbip.hpp"
#include "core/system.hpp"

namespace sm::usbip {
namespace {
class Transaction {
    Guest &guest;
    const Options &options;
    Json &records;
    const Save &save;
    Strings unlinked;
    std::vector<int> detached;

    bool owned(const Json &record) const {
        const auto saved = field(record,"distro");
        return saved.empty() || saved == options.distro;
    }
    static bool sameDevice(const Json &record, const Port &port) {
        auto local = field(record,"localBusId"), device = field(record,"deviceId");
        return (local.empty() || port.local == "0-0" || port.local == local) &&
               (device.empty() || port.state != 6 || port.device == device);
    }
    void removeLink(const string &path, const string &target = {}) {
        validateLink(path);
        if ((!target.empty() && !validTarget(target)) || !guest.unlink(path,target)) return;
        unlinked.push_back(path);
    }
    void waitIdle(int port, const string &local) {
        const auto deadline = guest.now()+3s;
        for (;;) {
            const auto current = guest.ports();
            const auto it = current.find(port);
            if ((current.empty() || (it != current.end() && it->second.idle())) &&
                (local.empty() || !guest.present(local))) {
                // vhci can publish VDEV_ST_NULL before the old device teardown completes.
                guest.pause(120ms);
                return;
            }
            require(guest.now() < deadline,"USB/IP 卸载超时，端口仍在使用");
            guest.pause(25ms);
        }
    }
    void detach(int port, const string &mountId = {}) {
        const string key = to_string(port);
        const Json record = records.value(key,Json::object());
        // A delayed shutdown may follow a manual detach and a fresh import
        // with the same local port, bus ID and device number.
        if (!mountId.empty() && mountId != field(record,"mountId")) return;
        require(owned(record),"USB/IP 端口属于其他发行版");
        string local = field(record,"localBusId");
        if (!validLocalId(local)) local.clear();
        const auto current = guest.ports();
        auto live = current.find(port);
        if (live != current.end() && !live->second.idle()) {
            auto &actual = live->second.local;
            if (!sameDevice(record,live->second)) {
                // A stale entry cannot detach a newly enumerated physical device.
                records.erase(key);
                save(records);
                return;
            }
            if (actual != "0-0") local = actual;
            // The engine closes the export socket before removing an import.
            // vhci can finish that disconnect between the snapshot and write.
            if (live->second.state != 4) {
                try { guest.detach(port); }
                catch (const std::exception &) {
                    const auto after = guest.ports();
                    const auto it = after.find(port);
                    if (!after.empty() && (it == after.end() || it->second.state != 4)) throw;
                }
            }
            waitIdle(port,local);
        } else if (live == current.end() && record.empty()) {
            guest.detach(port);
            waitIdle(port,local);
        } else if (!local.empty()) {
            waitIdle(port,local);
        }
        const auto targets = record.value("targets",Json::object());
        for (auto &link : field(record,"symlinks",Strings{})) removeLink(link,targets.value(link,string{}));
        detached.push_back(port);
        records.erase(key);
        save(records);
    }
    std::set<int> detachBus(const string &bus) {
        std::set<int> matching;
        for (auto &[key,record] : records.items()) {
            const int port = decimal(key);
            const auto id = field(record,"bus");
            if (owned(record) && (id == bus || (bus == "serial" && serialBus(id)))) matching.insert(port);
        }
        for (int port : matching) detach(port);
        return matching;
    }

    Json finish(const Options &req, int port) {
        const auto key = to_string(port);
        auto &record = records[key];
        record = {{"mountId",randomToken(16)},{"bus",req.bus},{"host",req.host},{"port",req.reverse ? 0 : req.port},
                  {"distro",req.distro},{"protocol",req.protocol},{"localBusId",""},
                  {"symlinks",Json::array()},{"targets",Json::object()}};
        save(records);
        const auto mapping = req.symlinks.find(req.bus);
        const size_t expected = mapping == req.symlinks.end() ? 1 : std::max<size_t>(1,mapping->second.size());
        Discovery found;
        const auto deadline = guest.now()+2500ms;
        for (;;) {
            auto current = guest.ports();
            auto it = current.find(port);
            if (it != current.end() && it->second.state == 6 && validLocalId(it->second.local)) {
                const auto &local = it->second.local;
                if (field(record,"localBusId").empty()) {
                    record["localBusId"] = local;
                    record["deviceId"] = it->second.device;
                    save(records);
                }
                require(sameDevice(record,it->second),"USB/IP 设备在枚举时发生变更");
                found = guest.discover(local,req.protocol);
                if (found.nodes.size() >= expected) break;
            }
            require(guest.now() < deadline,"USB/IP 设备节点未就绪，请检查内核模块及 udev");
            guest.pause(50ms);
        }
        auto hint = guest.access(found.nodes,req.user);
        const size_t count = req.protocol == "uvc" ? 1 : req.protocol == "serial" ? found.nodes.size() : 0;
        const auto links = mapping == req.symlinks.end() ? linkPaths(req.link,count) : mapping->second;
        require(links.size() <= count,"USB/IP 软链数量超过可用接口数");
        Json created = Json::array();
        for (size_t i = 0; i < links.size(); ++i) {
            const auto &link = links[i], &target = found.nodes[i];
            if (link.empty() || link == target) continue;
            require(validTarget(target),"USB/IP 节点路径无效");
            guest.link(link,target);
            record["symlinks"].push_back(link);
            record["targets"][link] = target;
            save(records);
            created.push_back({{"link",link},{"target",target}});
        }
        record["nodes"] = found.nodes;
        record["vidPid"] = found.vidPid;
        save(records);
        return {{"mountId",record["mountId"]},{"bus",req.bus},{"rhport",port},{"localBusId",record["localBusId"]},
                {"vidPid",found.vidPid},{"protocol",req.protocol},{"nodes",found.nodes},
                {"symlinks",created},{"dialoutWarning",!hint.empty()},{"dialoutHint",hint}};
    }

public:
    Transaction(Guest &guest, const Options &options, Json &records, const Save &save)
        : guest(guest), options(options), records(records), save(save) {}

    Json run(const Devices &devices, const Ready &ready) {
        require(records.is_object(),"USB/IP 状态格式无效");
        for (auto &[key,record] : records.items()) {
            // Canonical decimal keys prevent an alias like "01" from
            // accidentally resolving to a different port's ownership record.
            const int port = decimal(key);
            const auto bus = field(record,"bus");
            require(port >= 0 && key == to_string(port) && record.is_object() &&
                    (bus == camera || serialBus(bus)),"USB/IP 端口记录无效");
            for (auto &link : field(record,"symlinks",Strings{})) validateLink(link);
            require(!record.contains("targets") || record.at("targets").is_object(),"USB/IP 软链记录无效");
        }
        if (options.action == Action::Status) {
            Json active = Json::object();
            const auto current = guest.ports();
            for (auto &[key,record] : records.items()) {
                if (!owned(record)) continue;
                auto it = current.find(decimal(key));
                active[key] = record;
                active[key]["connected"] = it != current.end() && it->second.state == 6 &&
                                            validLocalId(it->second.local) && sameDevice(record,it->second);
            }
            return {{"ok",true},{"ports",active}};
        }
        if (options.action == Action::Detach || options.action == Action::DetachBus) {
            if (options.action == Action::DetachBus) detachBus(options.bus);
            else {
                string errors;
                for (const auto &[port,id] : options.detachPorts) {
                    try { detach(port,id); }
                    catch (const std::exception &error) { errors += " " + string(error.what()); }
                }
                require(errors.empty(),errors);
            }
            for (auto &path : options.unlink) removeLink(path);
            return {{"ok",true},{"bus",options.bus},{"detached",detached},{"unlinked",unlinked}};
        }
        require(!devices.empty(),"SimMaster 尚未开启 USB 外设");
        require(options.link.empty() || devices.size() == 1,"指定软链时请用 --bus 选择一种外设");
        for (const auto &item : options.symlinks)
            require(devices.contains(item.first),"未选择软链所属总线 " + item.first);
        guest.loadModules(modulesFor(devices));
        Json attached = Json::array();
        std::vector<int> acquired;
        try {
            for (auto &[bus,protocol] : devices) {
                auto req = options;
                req.bus = bus;
                req.protocol = protocol;
                const auto avoid = req.replace ? detachBus(bus) : std::set<int>{};
                const int port = guest.attach(req,avoid,ready);
                acquired.push_back(port);
                attached.push_back(finish(req,port));
            }
        } catch (const std::exception &error) {
            string message = error.what();
            for (auto it = acquired.rbegin(); it != acquired.rend(); ++it) {
                try { detach(*it); }
                catch (const std::exception &cleanup) { message += " / " + string(cleanup.what()); }
            }
            throw std::runtime_error(message);
        }
        return {{"ok",true},{"host",options.host},{"port",options.port},{"attached",attached}};
    }
};
}

Json transact(Guest &guest, const Options &options, const Devices &devices, Json &ports,
              const Save &save, const Ready &ready) {
    return Transaction(guest,options,ports,save).run(devices,ready);
}
} // namespace sm::usbip
