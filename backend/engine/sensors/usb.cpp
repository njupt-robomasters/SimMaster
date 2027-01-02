#include "usb.hpp"
#include "precision_timer.hpp"
#include <list>

namespace sm {
namespace {
using Header = std::array<uint8_t,48>;
int get(const Header &h, int at) { return int(ntohl(load<uint32_t>(&h[at]))); }
void put(Header &h, int at, int value) { store(&h[at],htonl(uint32_t(value))); }

// The reader keeps draining UNLINK, OUT and setup requests while IN waits for
// data. Only the writer touches the device and borrowed pixel buffers.
class Import {
    Socket &socket;
    Device &device;
    Timing &timing;
    std::mutex gate;
    std::condition_variable changed;
    std::list<Request> pending, pool;
    std::deque<std::pair<int,int>> unlinks;
    size_t queued = 0, bytes = 0;
    uint64_t lastImageEpoch = 0;
    bool notified = false;
    bool stopping = false;
    Log &log;
    std::thread writer;

    void notify() {
        {
            std::lock_guard lock(gate);
            notified = true;
        }
        changed.notify_one();
    }
    void recycle(std::list<Request>::iterator it) {
        queued -= it->length;
        if (it->data.capacity() > 65536) Bytes{}.swap(it->data);
        pool.splice(pool.end(),pending,it);
    }
    void reply(int command, int seq, int status, int length, View payload = {}) {
        Header h{};
        put(h,0,command); put(h,4,seq); put(h,20,status); put(h,24,length);
        std::array<asio::const_buffer,2> parts{asio::buffer(h),asio::buffer(payload.data(),payload.size())};
        asio::write(socket,parts);
    }
    void process() {
        try {
            std::unique_lock lock(gate);
            while (!stopping) {
                if (!unlinks.empty()) {
                    auto [seq,target] = unlinks.front();
                    unlinks.pop_front();
                    auto it = std::find_if(pending.begin(),pending.end(),[&](auto &r){ return r.sequence == target; });
                    bool found = it != pending.end();
                    if (found) {
                        if (device.isImageEndpoint(it->ep)) bytes = 0;
                        recycle(it);
                    }
                    lock.unlock();
                    reply(4,seq,found ? -104 : 0,0);
                    lock.lock();
                    continue;
                }
                const uint64_t epoch = device.imageEpoch();
                if (epoch != lastImageEpoch) {
                    bytes = 0;
                    lastImageEpoch = epoch;
                }
                notified = false;
                std::array<bool,256> blocked{};
                bool done = false;
                for (auto it = pending.begin(); it != pending.end(); ++it) {
                    int ep = it->ep;
                    if (blocked[ep]) continue;
                    // Only this thread removes requests. Appending never invalidates a list iterator.
                    lock.unlock();
                    auto result = device.submit(*it);
                    lock.lock();
                    if (result.state == Transfer::Wait) { blocked[ep] = true; continue; }
                    int seq = it->sequence;
                    bool input = ep & 128;
                    int n = result.state == Transfer::Stall ? 0 : input ? std::min(it->length,int(result.bytes.size())) : it->length;
                    recycle(it);
                    lock.unlock();
                    reply(3,seq,result.state == Transfer::Stall ? -32 : 0,n,input ? result.bytes.first(n) : View{});
                    if (device.isImageEndpoint(ep)) {
                        if (result.state == Transfer::Stall) bytes = 0;
                        else bytes += n;
                    }
                    if (result.complete) {
                        if (device.bus == 1) timing.sentImage(result.sampleNs,bytes);
                        else timing.sentSerial(device.serialChannelKey(ep),result.sampleNs,n);
                        bytes = 0;
                    }
                    done = true;
                    lock.lock();
                    break;
                }
                if (done || stopping) continue;
                device.idle(blocked[0x81]);
                if (!unlinks.empty() || notified) continue;
                bool waiting = device.bus == 1 ? blocked[0x81] || blocked[0x83] : false;
                if (device.bus >= 2) for (int i=2; i<16; i+=2) waiting |= blocked[i] || blocked[128+i];
                if (waiting && device.pollFast()) {
                    // Active cross-process SHM camera stream has no OS event; short wait preserves frame pacing.
                    lock.unlock();
                    waitUntil(Clock::now()+450us);
                    lock.lock();
                } else {
                    changed.wait_for(lock,waiting ? 20ms : 100ms,[&]{ return stopping || notified || !unlinks.empty(); });
                }
            }
        } catch (const std::exception &e) {
            log.write("USB",e.what(),true);
            interrupt(socket);
        }
    }
public:
    Import(Socket &socket, Device &device, Timing &timing, Log &log)
        : socket(socket), device(device), timing(timing), lastImageEpoch(device.imageEpoch()), log(log) {
        device.setWakeup([this]{ notify(); });
        writer = std::thread([this]{ process(); });
    }
    ~Import() {
        device.setWakeup({});
        { std::lock_guard lock(gate); stopping = true; }
        changed.notify_one();
        interrupt(socket);
        if (writer.joinable()) writer.join();
    }
    void run() {
        std::list<Request> incoming;
        for (;;) {
            Header h;
            receive(socket,h.data(),h.size());
            int command = get(h,0), seq = get(h,4);
            std::unique_lock lock(gate);
            if (command == 2) {
                require(unlinks.size() < 1024,"USB/IP unlink limit");
                unlinks.emplace_back(seq,get(h,20));
            } else {
                int direction = get(h,12), ep = get(h,16), length = get(h,24);
                require(command == 1 && unsigned(direction) <= 1 && unsigned(ep) <= 15 && unsigned(length) <= 16*1024*1024 &&
                    get(h,32) <= 0,"Invalid USB/IP request");
                require(pending.size() < 1024 && queued+length <= (128u<<20) &&
                    std::none_of(pending.begin(),pending.end(),[&](auto &r){return r.sequence == seq;}),"USB/IP queue limit");
                if (pool.empty()) incoming.emplace_back();
                else incoming.splice(incoming.end(),pool,pool.begin());
                auto &r = incoming.front();
                r.sequence = seq; r.ep = ep | (direction<<7); r.length = length; r.offset = 0;
                r.serialGeneration = 0;
                std::copy_n(h.data()+40,8,r.setup.data());
                r.data.resize(direction ? 0 : length);
                if (!r.data.empty()) {
                    lock.unlock();
                    receive(socket,r.data.data(),length);
                    lock.lock();
                }
                queued += length;
                pending.splice(pending.end(),incoming);
            }
            notified = true;
            changed.notify_one();
        }
    }
};
}
struct UsbServer::Connection {
    Socket socket;
    DevicePtr device;
    std::atomic<bool> done{false};
    std::thread thread;
    explicit Connection(Socket incoming) : socket(std::move(incoming)) {}
    ~Connection() { interrupt(socket); if (thread.joinable()) thread.join(); }
};
void UsbServer::handshake(Connection &connection) {
    auto &socket = connection.socket;
    socket.set_option(Tcp::no_delay(true));
    socket.set_option(Socket::send_buffer_size(4<<20));
    socket.set_option(Socket::receive_buffer_size(1<<20));
    timeouts(socket,10000);
    Header h{};
    receive(socket,h.data(),8);
    if (get(h,0) == 0x01118005) {
        std::vector<Bytes> items;
        {
            std::lock_guard lock(mutex);
            for (auto &d : devices) if (d && !d->attached) items.push_back(d->describe(true));
        }
        put(h,0,0x01110005); put(h,4,0); put(h,8,int(items.size()));
        send(socket,h.data(),12);
        for (auto &item : items) send(socket,item);
        return;
    }
    if (get(h,0) != 0x01118003) return;
    char bus[33]{};
    receive(socket,bus,32);
    {
        std::lock_guard lock(mutex);
        for (auto &d : devices) if (d && "1-"+to_string(d->bus) == bus && !d->attached.exchange(true)) connection.device = d;
    }
    auto &d = connection.device;
    put(h,0,0x01110003); put(h,4,d ? 0 : 1);
    send(socket,h.data(),8);
    if (!d) return;
    send(socket,d->describe(false));
    timeouts(socket,0);
    Import(socket,*d,timing,log).run();
}
void UsbServer::serve(Socket socket) {
    std::lock_guard lock(mutex);
    std::erase_if(connections,[](auto &c){ return c->done.load(); });
    if (connections.size() >= 16) return;
    auto &c = *connections.emplace_back(std::make_unique<Connection>(std::move(socket)));
    c.thread = std::thread([this,&c] {
        try { handshake(c); }
        catch (const std::system_error &e) {
            if (e.code() != asio::error::eof && e.code() != asio::error::connection_reset) log.write("USB",e.what(),true);
        } catch (const std::exception &e) { log.write("USB",e.what(),true); }
        if (c.device) c.device->detach();
        interrupt(c.socket);
        c.done = true;
    });
}
UsbServer::UsbServer(Log &logger, Timing &meter, int requested) : log(logger), timing(meter) {
    require(unsigned(requested) <= 65535,"Invalid USB/IP port");
    for (int p = requested;; ++p) {
        try { listen(listener,uint16_t(p)); break; }
        catch (const std::system_error &e) {
            if (requested != 3241 || (e.code() != asio::error::address_in_use && e.code() != asio::error::access_denied)) throw;
            listener.close();
            if (p == 3259) { listen(listener); break; }
        }
    }
    worker = std::jthread([this](std::stop_token stop) {
        while (!stop.stop_requested()) {
            asio::error_code ec;
            auto socket = listener.accept(ec);
            if (!ec) serve(std::move(socket));
            else std::this_thread::sleep_for(15ms);
        }
    });
}
void UsbServer::replace(int bus, DevicePtr next) {
    require(bus >= 1 && bus < int(devices.size()),"Invalid USB bus");
    std::vector<std::unique_ptr<Connection>> closed;
    std::lock_guard lock(mutex);
    auto &old = devices[bus];
    if (old == next) return;
    if (old) {
        for (auto &c : connections) if (c->device == old) closed.push_back(std::move(c));
        std::erase(connections,nullptr);
    }
    old = std::move(next);
}
UsbServer::~UsbServer() {
    worker.request_stop();
    worker.join();
    for (auto &c : connections) interrupt(c->socket);
    connections.clear();
}
} // namespace sm
