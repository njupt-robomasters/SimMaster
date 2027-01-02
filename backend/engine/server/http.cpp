#include "engine_version.hpp"
#include "http.hpp"
#include "origin.hpp"

namespace sm {
namespace {
string header(const mg_connection *conn, const char *name) {
    const auto *value = mg_get_header(conn, name);
    return value ? value : "";
}
string cors(const string &origin) {
    if (origin.empty()) return {};
    return "Vary: Origin\r\nAccess-Control-Allow-Origin: " + origin +
           "\r\nAccess-Control-Allow-Methods: GET, POST, PUT, OPTIONS\r\n"
           "Access-Control-Allow-Headers: Authorization, Content-Type, X-SimMaster-Client\r\n"
           "Access-Control-Allow-Private-Network: true\r\nAccess-Control-Max-Age: 600\r\n";
}
int respond(mg_connection *conn, int code, const string &headers = {}, string_view body = {},
            const char *type = "application/json") {
    mg_printf(conn, "HTTP/1.1 %d %s\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n"
                    "%sContent-Type: %s\r\nContent-Length: %zu\r\n\r\n",
              code, mg_get_response_code_text(conn, code), headers.c_str(), type, body.size());
    if (!body.empty()) mg_write(conn, body.data(), body.size());
    return code;
}
struct RequestError { int code; };
string readBody(mg_connection *conn, size_t limit) {
    auto size = mg_get_request_info(conn)->content_length;
    if (size < 0) throw RequestError{411};
    if (uint64_t(size) > limit) throw RequestError{413};
    string data(size_t(size), '\0');
    for (size_t n = 0; n < data.size();) {
        int received = mg_read(conn, &data[n], data.size() - n);
        if (received <= 0) throw RequestError{400};
        n += received;
    }
    return data;
}
Json jsonBody(mg_connection *conn) {
    if (lower(trim(split(header(conn, "Content-Type"), ';').front())) != "application/json") throw RequestError{415};
    auto parsed = Json::parse(readBody(conn, 1 << 20));
    require(parsed.is_object(), "Expected object");
    return parsed;
}
struct Channel {
    std::unique_ptr<Peer> peer;
    const Clock::time_point handshake = Clock::now() + 5s;
    std::shared_ptr<RenderTunnel> render;
    string fragments;
    int opcode = 0;
    struct Output {
        static constexpr size_t maxQueuedBytes = 16 << 20;
        std::mutex writeMutex;
        mg_connection *conn = nullptr;
        std::mutex queueMutex;
        std::condition_variable queueCv;
        std::deque<std::pair<int, string>> queue;
        size_t queuedBytes = 0;
        bool closing = false;
        std::thread flusher;

        bool writeDirect(int op, string_view bytes) {
            std::lock_guard lock(writeMutex);
            if (!conn) return false;
            const int n = mg_websocket_write(conn, op, bytes.data(), bytes.size());
            return n > 0 && (bytes.empty() || size_t(n) == bytes.size());
        }
        bool enqueue(int op, string_view bytes) {
            std::lock_guard lock(queueMutex);
            if (closing) return false;
            if (queuedBytes + bytes.size() > maxQueuedBytes) {
                // Shed a stalled observer rather than accumulating unbounded memory or blocking Session::gate.
                closing = true;
                queue.clear();
                queuedBytes = 0;
                queueCv.notify_all();
                return false;
            }
            queuedBytes += bytes.size();
            queue.emplace_back(op, string(bytes));
            queueCv.notify_one();
            return true;
        }
        void startFlusher() {
            flusher = std::thread([this] {
                for (;;) {
                    std::pair<int, string> item;
                    {
                        std::unique_lock lock(queueMutex);
                        queueCv.wait(lock, [&] { return closing || !queue.empty(); });
                        if (queue.empty()) break;
                        item = std::move(queue.front());
                        queue.pop_front();
                        queuedBytes -= item.second.size();
                    }
                    const bool ok = writeDirect(item.first, item.second);
                    if (!ok || item.first == 8) {
                        std::lock_guard lock(queueMutex);
                        closing = true;
                        queue.clear();
                        queuedBytes = 0;
                        break;
                    }
                }
            });
        }
        void stop() {
            {
                std::lock_guard lock(queueMutex);
                closing = true;
            }
            queueCv.notify_all();
            if (flusher.joinable()) flusher.join();
            std::lock_guard wlock(writeMutex);
            conn = nullptr;
        }
    };
    std::shared_ptr<Output> output = std::make_shared<Output>();
    Peer::Writer queuedWriter() {
        return [out = output](int op, string_view bytes) { return out->enqueue(op, bytes); };
    }
    Peer::Writer directWriter() {
        return [out = output](int op, string_view bytes) { return out->writeDirect(op, bytes); };
    }
    void sendClose(string_view payload = {}) {
        output->writeDirect(8, payload.substr(0, std::min<size_t>(payload.size(), 125)));
    }
    void close() {
        output->stop();
        if (render) render->stop();
    }
};
Channel *channel(const mg_connection *conn) {
    return static_cast<Channel *>(mg_get_user_connection_data(conn));
}
} // namespace

Http::Http(const Options &opts, Log &log, Session &session, Lan &lan, Strings addresses, string secret)
    : opts(opts), log(log), session(session), lan(lan), addresses(std::move(addresses)),
      secret(secret.empty() ? opts.token : secret), local(this->addresses.empty()) {
    if (local) this->addresses.push_back("127.0.0.1");
}
Http::~Http() { if (context) mg_stop(context); }
void Http::start(int first, int last) {
    mg_callbacks hooks{};
    hooks.begin_request = begin;
    hooks.connection_closed = [](const mg_connection *conn) { delete channel(conn); };
    for (int candidate = first; candidate <= last; ++candidate) {
        string bindings;
        for (auto &address : addresses) {
            if (!bindings.empty()) bindings += ',';
            bindings += address + ":" + to_string(candidate);
        }
        const char *options[] = {"listening_ports", bindings.c_str(), "num_threads", "24", "tcp_nodelay", "1",
            "enable_keep_alive", "yes", "request_timeout_ms", "15000", "websocket_timeout_ms", "10000",
            "enable_websocket_ping_pong", "yes", nullptr};
        context = mg_start(&hooks, this, options);
        if (!context) continue;
        mg_server_port info{};
        if (mg_get_server_ports(context, 1, &info) < 1 || info.port <= 0) {
            mg_stop(std::exchange(context, nullptr));
            continue;
        }
        port = info.port;
        static const char *control[] = {"simmaster"}, *display[] = {"simmaster-render-v2"};
        static mg_websocket_subprotocols ws{1, control}, render{1, display};
        mg_set_websocket_handler_with_subprotocols(context, "/ws", &ws, upgrade, opened, frame, closed, this);
        mg_set_websocket_handler_with_subprotocols(context, "/render", &render, upgrade, opened, frame, closed, this);
        return;
    }
    throw std::runtime_error("Cannot bind engine endpoint");
}
int Http::begin(mg_connection *conn) {
    const auto *info = mg_get_request_info(conn);
    auto &server = *static_cast<Http *>(info->user_data);
    string headers;
    try {
        std::set<string> unique;
        for (int i = 0; i < info->num_headers; ++i) {
            const auto key = lower(info->http_headers[i].name);
            if ((key == "origin" || key == "host" || key == "authorization" || key == "x-simmaster-client" ||
                 key == "sec-websocket-protocol") && !unique.insert(key).second) throw Forbidden();
        }
        const auto host = split(lower(header(conn, "Host")), ':');
        if (host.size() > 2 ||
            (host.size() == 2 && (!validPort(host.back()) || host.back() != to_string(server.port))) ||
            (!(server.local && host.front() == "localhost") &&
             std::find(server.addresses.begin(), server.addresses.end(), host.front()) == server.addresses.end())) throw Forbidden();
        const auto origin = header(conn, "Origin");
        if (unique.contains("origin") && !trustedOrigin(origin, server.opts)) throw Forbidden();
        headers = cors(origin);
        if (!info->local_uri || info->query_string) return respond(conn, 400, headers);
        return server.handle(conn, headers);
    } catch (const Forbidden &) { return respond(conn, 403, headers); }
      catch (const RequestError &error) { return respond(conn, error.code, headers); }
      catch (const std::exception &error) {
        server.log.write("HTTP", error.what(), true);
        return respond(conn, 400, headers, R"({"code":"INVALID_REQUEST"})");
    }
}
int Http::handle(mg_connection *conn, const string &headers) {
    const auto *info = mg_get_request_info(conn);
    const string path = info->local_uri;
    const string method = info->request_method;
    const bool get = method == "GET", post = method == "POST";
    const auto grant = header(conn, "X-SimMaster-Client");
    auto authenticated = [&] {
        if (!equalSecret(header(conn, "Authorization"), "Bearer " + secret)) throw Forbidden();
    };
    auto reply = [&](const Json &data) { return respond(conn, 200, headers, data.dump()); };
    if (method == "OPTIONS") return respond(conn, 204, headers);
    if (get && (path == "/ws" || path == "/render")) {
        if (lower(header(conn, "Upgrade")) != "websocket") throw RequestError{400};
        return 0;
    }
    if (get && path == "/health") return reply({{"ok", true}, {"pid", processId()}, {"protocolVersion", 1},
                                               {"engineVersion", ENGINE_VERSION}, {"port", port}});
    if (local && !opts.embedded) {
        if (get && path == "/") {
            auto page = string(R"(<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>SimMaster Engine</title><style>body{font:16px system-ui;color:#dce8f5;background:#0b121f;max-width:34rem;margin:12vh auto;padding:20px}
button{font:inherit;color:#7ce6fc;background:#15283c;border:1px solid #3e627e;border-radius:4px;padding:6px 18px}</style>
<h1>SimMaster Engine</h1><p>)" ENGINE_VERSION " · ") + to_string(port) + (lan.info({}).at("enabled") == true ? " · 局域网" : " · 仅本机") +
                "</p><p id=state>运行中 · " + to_string(session.count()) + R"( 个客户端</p><button id=quit>退出引擎</button>
<script>quit.onclick=async()=>{const {token}=await (await fetch('/v1/session',{method:'POST',headers:{'X-SimMaster-Client':'1'}})).json();
if((await fetch('/v1/exit',{method:'POST',headers:{Authorization:'Bearer '+token}})).ok){quit.disabled=true;state.textContent='正在退出'}};</script></html>)";
            return respond(conn, 200, headers + "Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; connect-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'\r\n", page, "text/html; charset=utf-8");
        }
        if (post && path == "/v1/session") {
            if (grant != "1") throw Forbidden();
            return reply({{"token", secret}, {"engineApiVersion", 2}, {"protocolRegistered", opts.protocolRegistered}});
        }
        if (post && path == "/v1/exit") {
            authenticated();
            const int result = respond(conn, 204, headers);
            exit = true;
            return result;
        }
        if ((post || get) && path == "/v1/lan") {
            authenticated();
            if (post) {
                if (!opts.canEnableLan()) throw Forbidden();
                bool enable = jsonBody(conn).at("enabled");
                lan.configure(enable, port, enable ? session.controller(grant, true) : Assets::Authorize{});
            }
            return reply(lan.info(grant));
        }
    }
    if (post && path == "/api/cache/clear") {
        authenticated();
        if (!local) throw Forbidden();
        return reply(session.clearCache(grant));
    }
    if (path.starts_with("/v1/assets/")) {
        authenticated();
        auto check = session.controller(grant, local);
        if (post && path == "/v1/assets/plan") return reply(session.assets.plan(jsonBody(conn), check));
        if (post && path == "/v1/assets/commit") {
            session.assets.commit(jsonBody(conn), check);
            session.assetsCommitted();
        }
        else if (method == "PUT" && path.starts_with("/v1/assets/blobs/"))
            session.assets.upload(path.substr(17), readBody(conn, Assets::maxArchive), check);
        else throw RequestError{404};
        return respond(conn, 204, headers);
    }
    return respond(conn, 404, headers);
}
int Http::upgrade(const mg_connection *conn, void *data) {
    auto &server = *static_cast<Http *>(data);
    const auto info = mg_get_request_info(conn);
    try {
        auto ch = std::make_unique<Channel>();
        const auto entries = split(header(conn, "Sec-WebSocket-Protocol"), ',');
        const string protocol = info->acceptedWebSocketSubprotocol ? info->acceptedWebSocketSubprotocol : "";
        if (string_view(info->local_uri) == "/render") {
            if (protocol != "simmaster-render-v2" || entries.size() != 2 || trim(entries[0]) != protocol) throw Forbidden();
            auto ticket = trim(entries[1]);
            if (!ticket.starts_with("ticket.")) throw Forbidden();
            ch->render = server.session.claim(ticket.substr(7), server.local, info->remote_addr);
            if (!ch->render) throw Forbidden();
        } else {
            bool bearer = equalSecret(header(conn, "Authorization"), "Bearer " + server.secret);
            if (!bearer && (protocol != "simmaster" || !std::any_of(entries.begin(), entries.end(), [&](auto &part) {
                return equalSecret(trim(part), "auth." + server.secret);
            }))) throw Forbidden();
            ch->peer = std::make_unique<Peer>(info->remote_addr, server.local, bearer, ch->queuedWriter());
        }
        mg_set_user_connection_data(conn, ch.release());
        return 0;
    } catch (const std::exception &) {
        respond(const_cast<mg_connection *>(conn), 403);
        return 1;
    }
}
void Http::opened(mg_connection *conn, void *) {
    auto ch = channel(conn);
    {
        std::lock_guard lock(ch->output->writeMutex);
        ch->output->conn = conn;
    }
    if (ch->render) ch->render->start(ch->directWriter());
    else ch->output->startFlusher();
}
int Http::frame(mg_connection *conn, int bits, char *data, size_t length, void *server) {
    auto &http = *static_cast<Http *>(server);
    auto &ch = *channel(conn);
    const int opcode = bits & 15;
    if (opcode == 8) { ch.sendClose(string_view(data, length)); return 0; }
    if (opcode == 9) { ch.output->writeDirect(10, string_view(data, std::min<size_t>(length, 125))); return 1; }
    if (opcode == 10) return 1;
    if (opcode > 2 || (opcode == 0) != (ch.opcode != 0)) return 0;
    const bool unregistered = ch.peer && ch.peer->id.empty();
    if (unregistered && Clock::now() >= ch.handshake) return 0;
    const size_t limit = unregistered ? 128 * 1024 : (ch.render ? 1 : 32) * 1024 * 1024;
    if (ch.fragments.size() + length > limit) {
        const char tooLarge[] = {3, char(0xf1)};
        ch.sendClose(string_view(tooLarge, sizeof(tooLarge)));
        return 0;
    }
    try {
        if (opcode) ch.opcode = opcode;
        string_view payload(data, length);
        if (!(bits & 128) || !ch.fragments.empty()) {
            ch.fragments.append(payload);
            if (!(bits & 128)) return 1;
            payload = ch.fragments;
        }
        if (ch.render) ch.render->push(ch.opcode, payload);
        else http.session.receive(*ch.peer, ch.opcode, payload, http.secret);
        ch.opcode = 0;
        ch.fragments.clear();
        return 1;
    } catch (const std::exception &error) { http.log.write("WS", error.what(), true); return 0; }
}
void Http::closed(const mg_connection *conn, void *data) {
    auto ch = channel(conn);
    ch->close();
    if (ch->peer) static_cast<Http *>(data)->session.disconnect(*ch->peer);
    ch->render.reset();
}
} // namespace sm
