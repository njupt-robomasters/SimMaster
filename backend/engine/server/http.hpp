#pragma once
#include "session.hpp"
#include <civetweb.h>

namespace sm {
class Lan;
class Http {
    const Options &opts;
    Log &log;
    Session &session;
    Lan &lan;
    Strings addresses;
    const string secret;
    const bool local;
    mg_context *context = nullptr;
    static int begin(mg_connection *conn);
    static int upgrade(const mg_connection *conn, void *data);
    static void opened(mg_connection *conn, void *data);
    static int frame(mg_connection *conn, int bits, char *data, size_t length, void *);
    static void closed(const mg_connection *conn, void *data);
    int handle(mg_connection *conn, const string &headers);
public:
    int port = 0;
    std::atomic<bool> exit{false};
    Http(const Options &opts, Log &log, Session &session, Lan &lan, Strings addresses = {}, string secret = {});
    ~Http();
    void start(int requested);
};

class Lan {
    const Options &opts;
    Log &log;
    Session &session;
    std::mutex gate;
    std::unique_ptr<Http> external;
    class Bridge;
    std::unique_ptr<Bridge> bridge;
    Strings addresses;
    string pairing;
public:
    Lan(const Options &opts, Log &log, Session &session);
    ~Lan();
    Json info(string_view grant);
    void configure(bool enabled, int port, const Assets::Authorize &check = {});
};
bool trustedOrigin(string origin, const Options &opts, bool validateOnly = false);
} // namespace sm
