#include "driver.hpp"
#include "core/assets.hpp"
#include <quickjs.h>

namespace sm {
namespace {
struct Value {
    JSContext *ctx;
    JSValue value;
    Value(JSContext *ctx, JSValue result) : ctx(ctx), value(result) {
        if (!JS_IsException(result)) return;
        auto error = JS_GetException(ctx);
        auto message = JS_ToCString(ctx, error);
        string reason = message ? message : "Driver exception";
        JS_FreeCString(ctx, message);
        JS_FreeValue(ctx, error);
        throw std::runtime_error(reason);
    }
    Value(const Value &) = delete;
    Value(Value &&other) noexcept : ctx(other.ctx), value(std::exchange(other.value, JS_UNDEFINED)) {}
    ~Value() { JS_FreeValue(ctx, value); }
    Value get(const char *name) const { return {ctx, JS_GetPropertyStr(ctx, value, name)}; }
    Value at(unsigned index) const { return {ctx, JS_GetPropertyUint32(ctx, value, index)}; }
    double number() const {
        double out = 0;
        if (!JS_IsNumber(value) || JS_ToFloat64(ctx, &out, value) || !std::isfinite(out))
            throw std::invalid_argument("Driver must return finite numbers");
        return out;
    }
    uint32_t integer(uint32_t max) const {
        double raw = number();
        if (raw < 0 || raw > max || std::floor(raw) != raw) throw std::invalid_argument("Driver integer out of range");
        return uint32_t(raw);
    }
    bool boolean() const {
        if (!JS_IsBool(value)) throw std::invalid_argument("Driver must return a boolean");
        return JS_ToBool(ctx, value) != 0;
    }
    unsigned length(size_t max) const {
        int64_t n = 0;
        if ((!JS_IsArray(value) && JS_GetTypedArrayType(value) < 0) || JS_GetLength(ctx, value, &n) || n < 0 || size_t(n) > max)
            throw std::invalid_argument("Invalid driver result length");
        return unsigned(n);
    }
    Frame frame(const string &bus, uint64_t timeUs) const {
        auto data = get("data");
        auto ext = get("extended");
        bool extended = !JS_IsUndefined(ext.value) && ext.boolean();
        Frame frame{bus, timeUs, get("id").integer(extended ? 0x1fffffff : 0x7ff), extended, uint8_t(data.length(8))};
        for (unsigned i = 0; i < frame.size; ++i) frame.data[i] = uint8_t(data.at(i).integer(255));
        return frame;
    }
    Json json() const {
        Value encoded(ctx, JS_JSONStringify(ctx, value, JS_UNDEFINED, JS_UNDEFINED));
        auto chars = JS_ToCString(ctx, encoded.value);
        if (!chars) throw std::invalid_argument("Invalid driver metadata");
        string text(chars);
        JS_FreeCString(ctx, chars);
        return Json::parse(text);
    }
};
JSModuleDef *load(JSContext *ctx, const char *name, void *opaque) {
    const auto &root = *static_cast<const fs::path *>(opaque);
    try {
        auto file = driverFile(root, name);
        require(fs::file_size(file) <= 256 * 1024, "Driver module too large");
        auto code = readFile(file);
        auto unit = JS_Eval(ctx, code.data(), code.size(), name, JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY);
        if (JS_IsException(unit)) return nullptr;
        auto module = static_cast<JSModuleDef *>(JS_VALUE_GET_PTR(unit));
        JS_FreeValue(ctx, unit);
        return module;
    } catch (const std::exception &e) {
        JS_ThrowReferenceError(ctx, "%s", e.what());
        return nullptr;
    }
}
}
struct Driver::Vm {
    fs::path root;
    std::unique_ptr<JSRuntime, decltype(&JS_FreeRuntime)> runtime{JS_NewRuntime(), JS_FreeRuntime};
    std::unique_ptr<JSContext, decltype(&JS_FreeContext)> context{nullptr, JS_FreeContext};
    JSValue instance = JS_UNDEFINED;
    int budget = 128;
    static int interrupt(JSContext *, void *opaque) {
        return --static_cast<Vm *>(opaque)->budget <= 0;
    }
    Vm(const fs::path &directory, const Json &binding) : root(directory) {
        auto rt = runtime.get();
        if (!rt) throw std::bad_alloc();
        JS_SetMaxStackSize(rt, 256 * 1024);
        JS_SetMemoryLimit(rt, 4 * 1024 * 1024);
        JS_SetCanBlock(rt, false);
        JS_SetInterruptHandler(rt, interrupt, this);
        JS_SetModuleLoaderFunc(rt, nullptr, load, &root);
        context.reset(JS_NewContext(rt));
        auto ctx = context.get();
        if (!ctx) throw std::bad_alloc();
        auto name = field(binding, "driver");
        auto path = driverFile(root, name);
        require(fs::file_size(path) <= 256 * 1024, "Driver module too large");
        auto code = readFile(path);
        Value unit(ctx, JS_Eval(ctx, code.data(), code.size(), name.c_str(), JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY));
        auto module = static_cast<JSModuleDef *>(JS_VALUE_GET_PTR(unit.value));
        Value result(ctx, JS_EvalFunction(ctx, JS_DupValue(ctx, unit.value)));
        if (JS_PromiseState(ctx, result.value) == JS_PROMISE_REJECTED)
            throwError(JS_PromiseResult(ctx, result.value));
        require(JS_PromiseState(ctx, result.value) == JS_PROMISE_FULFILLED, "Driver module must be synchronous");
        Value exports(ctx, JS_GetModuleNamespace(ctx, module));
        auto defaults = exports.get("parameters");
        Json params = JS_IsUndefined(defaults.value) ? Json::object() : defaults.json();
        require(params.is_object(), "Expected driver parameters object");
        if (binding.contains("params")) {
            const auto &overrides = binding.at("params");
            require(overrides.is_object(), "Invalid driver params");
            for (const auto &[key, value] : overrides.items()) {
                require(params.contains(key), "Unknown driver parameter " + key);
                params[key] = value;
            }
        }
        const string text = params.dump();
        Value args(ctx, JS_ParseJSON(ctx, text.c_str(), text.size(), name.c_str()));
        JSValue argv[]{args.value, JS_NewFloat64(ctx, field(binding, "mirror", 1.))};
        auto create = exports.get("create");
        Value created(ctx, JS_Call(ctx, create.value, JS_UNDEFINED, 2, argv));
        require(JS_IsObject(created.value) && !JS_IsPromise(created.value), "Driver factory must return an object");
        instance = JS_DupValue(ctx, created.value);
    }
    ~Vm() { JS_FreeValue(context.get(), instance); }
    void throwError(JSValue error) {
        Value thrown(context.get(), JS_Throw(context.get(), error));
    }
    Value call(const char *method, std::span<JSValue> args = {}) {
        // Initialization and ticking run on different threads, serialized by the HIL gate.
        JS_UpdateStackTop(runtime.get());
        budget = 16;
        auto ctx = context.get();
        Value fn(ctx, JS_GetPropertyStr(ctx, instance, method));
        if (!JS_IsFunction(ctx, fn.value)) throw std::invalid_argument(string("Missing driver method ") + method);
        return {ctx, JS_Call(ctx, fn.value, instance, int(args.size()), args.data())};
    }
    Value numbers(const char *method, std::span<const double> values) {
        std::array<JSValue, 64> args;
        if (values.size() > args.size()) throw std::invalid_argument("Too many driver arguments");
        for (size_t i = 0; i < values.size(); ++i) args[i] = JS_NewFloat64(context.get(), values[i]);
        return call(method, std::span(args).first(values.size()));
    }
    Value receive(const Frame &frame, double speed = 0) {
        auto ctx = context.get();
        Value item(ctx, JS_NewObjectProto(ctx, JS_NULL));
        auto set = [&](const char *key, JSValue value) {
            if (JS_SetPropertyStr(ctx, item.value, key, value) < 0) throw std::runtime_error("Failed to build CAN frame");
        };
        set("id", JS_NewUint32(ctx, frame.id));
        set("extended", JS_NewBool(ctx, frame.extended));
        set("timeUs", JS_NewInt64(ctx, frame.timeUs));
        set("data", JS_NewUint8ArrayCopy(ctx, frame.data.data(), frame.size));
        JSValue args[]{item.value, JS_NewFloat64(ctx, speed)};
        return call("onCanRx", args);
    }
};
Driver::Driver(const fs::path &root, const Json &binding) try : vm(std::make_unique<Vm>(root, binding)) {}
catch (const std::exception &e) { throw std::invalid_argument(field(binding, "driver") + ": " + e.what()); }
Driver::~Driver() = default;
Driver::Driver(Driver &&) noexcept = default;
Json Driver::spec() const { return Value(vm->context.get(), JS_GetPropertyStr(vm->context.get(), vm->instance, "spec")).json(); }
bool Driver::command(const Frame &frame, double speed) { return vm->receive(frame, speed).boolean(); }
std::optional<std::pair<bool, double>> Driver::converter(const Frame &frame) {
    auto result = vm->receive(frame);
    if (JS_IsNull(result.value)) return {};
    return std::pair{result.get("enabled").boolean(), result.get("watts").number()};
}
void Driver::reset() { vm->call("reset"); }
double Driver::effort(double position, double speed, double reduction) {
    double args[]{position, speed, reduction};
    return vm->numbers("effort", args).number();
}
Frame Driver::feedback(const string &bus, uint64_t timeUs, std::initializer_list<double> arguments) {
    return vm->numbers("feedback", arguments).frame(bus, timeUs);
}
void Driver::sample(std::span<const double> angles, std::span<double> rows) {
    auto result = vm->numbers("sample", angles);
    if (result.length(rows.size()) != rows.size()) throw std::invalid_argument("Invalid transmission Jacobian");
    for (unsigned i = 0; i < rows.size(); ++i) rows[i] = result.at(i).number();
}
void Driver::onRefereeTx(View bytes, const string &bus, uint64_t timeUs, Frames &out) {
    auto ctx = vm->context.get();
    Value data(ctx, JS_NewUint8ArrayCopy(ctx, bytes.data(), bytes.size()));
    auto frames = vm->call("onRefereeTx", {&data.value, 1});
    auto count = frames.length(128);
    for (unsigned i = 0; i < count; ++i) out.push_back(frames.at(i).frame(bus, timeUs));
}
Bytes Driver::onCanRx(const Frame &frame) {
    auto result = vm->receive(frame);
    Bytes bytes(result.length(128));
    for (unsigned i = 0; i < bytes.size(); ++i) bytes[i] = uint8_t(result.at(i).integer(255));
    return bytes;
}
} // namespace sm
