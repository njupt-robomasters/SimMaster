#pragma once
#include "base.hpp"

namespace sm {
#ifdef _WIN32
std::wstring quoteWindowsArg(const std::wstring &word);
#endif
class Child {
public:
    using Env = std::map<string, string>;
    using Output = std::function<void(const string &)>;
    Child(const fs::path &executable, const Strings &args, const Env &extra = {}, Output output = {});
    Child(const Child &) = delete;
    ~Child();
    bool running();
    bool wait(std::chrono::milliseconds timeout);
    void closeInput();
    void terminate();
    string tail();
    int pid() const { return id; }
    int exitCode() const { return code; }
private:
    struct Native;
    std::unique_ptr<Native> native;
    int id = 0, code = -1;
    std::mutex mutex;
    string text;
    std::thread reader;
};
string run(const fs::path &executable, const Strings &args, std::chrono::milliseconds timeout, const Child::Env &env = {});
} // namespace sm
