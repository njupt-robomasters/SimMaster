#pragma once
#include <algorithm>
#include <climits>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <iomanip>
#include <map>
#include <sstream>
#include <stdexcept>
#include <string>
#include <utility>
#include <variant>
#include <vector>

namespace render::json {

struct Value;
using Array = std::vector<Value>;
using Object = std::map<std::string, Value>;

struct Value {
    using Storage = std::variant<std::nullptr_t, bool, double, std::string, Array, Object>;
    Storage data{nullptr};

    Value() = default;
    Value(std::nullptr_t) : data(nullptr) {}
    Value(bool b) : data(b) {}
    Value(int v) : data(static_cast<double>(v)) {}
    Value(unsigned v) : data(static_cast<double>(v)) {}
    Value(int64_t v) : data(static_cast<double>(v)) {}
    Value(uint64_t v) : data(static_cast<double>(v)) {}
    Value(double v) : data(v) {}
    Value(float v) : data(static_cast<double>(v)) {}
    Value(const char *s) : data(std::string(s ? s : "")) {}
    Value(std::string s) : data(std::move(s)) {}
    Value(Array a) : data(std::move(a)) {}
    Value(Object o) : data(std::move(o)) {}

    bool isNull() const { return std::holds_alternative<std::nullptr_t>(data); }
    bool isBool() const { return std::holds_alternative<bool>(data); }
    bool isNumber() const { return std::holds_alternative<double>(data); }
    bool isString() const { return std::holds_alternative<std::string>(data); }
    bool isArray() const { return std::holds_alternative<Array>(data); }
    bool isObject() const { return std::holds_alternative<Object>(data); }

    bool asBool(bool fallback = false) const {
        if (auto p = std::get_if<bool>(&data)) return *p;
        if (auto p = std::get_if<double>(&data)) return *p != 0.0;
        return fallback;
    }
    double asDouble(double fallback = 0.0) const {
        if (auto p = std::get_if<double>(&data)) return *p;
        if (auto p = std::get_if<bool>(&data)) return *p ? 1.0 : 0.0;
        return fallback;
    }
    int asInt(int fallback = 0) const {
        const double v = asDouble(fallback);
        if (!std::isfinite(v)) return fallback;
        const double clamped = std::clamp(v, static_cast<double>(INT_MIN), static_cast<double>(INT_MAX));
        return static_cast<int>(std::llround(clamped));
    }
    const std::string &asString() const {
        static const std::string empty;
        if (auto p = std::get_if<std::string>(&data)) return *p;
        return empty;
    }
    std::string asString(const std::string &fallback) const {
        if (auto p = std::get_if<std::string>(&data)) return *p;
        return fallback;
    }
    const Array &asArray() const {
        static const Array empty;
        if (auto p = std::get_if<Array>(&data)) return *p;
        return empty;
    }
    Array &asArrayMut() {
        if (!isArray()) data = Array{};
        return std::get<Array>(data);
    }
    const Object &asObject() const {
        static const Object empty;
        if (auto p = std::get_if<Object>(&data)) return *p;
        return empty;
    }
    Object &asObjectMut() {
        if (!isObject()) data = Object{};
        return std::get<Object>(data);
    }

    const Value *find(const std::string &key) const {
        if (auto obj = std::get_if<Object>(&data)) {
            auto it = obj->find(key);
            if (it != obj->end()) return &it->second;
        }
        return nullptr;
    }
    Value &operator[](const std::string &key) { return asObjectMut()[key]; }
};

namespace detail {

class Parser {
    const std::string &s_;
    size_t pos_ = 0;

    void skipWs() {
        while (pos_ < s_.size() && (s_[pos_] == ' ' || s_[pos_] == '\t' || s_[pos_] == '\r' || s_[pos_] == '\n'))
            ++pos_;
    }
    char peek() const { return pos_ < s_.size() ? s_[pos_] : '\0'; }
    char get() {
        if (pos_ >= s_.size()) throw std::runtime_error("Unexpected end of JSON");
        return s_[pos_++];
    }
    void expect(const char *lit) {
        while (*lit) {
            if (get() != *lit++) throw std::runtime_error("Invalid JSON literal");
        }
    }
    static void appendUtf8(std::string &out, uint32_t cp) {
        if (cp <= 0x7F) {
            out.push_back(static_cast<char>(cp));
        } else if (cp <= 0x7FF) {
            out.push_back(static_cast<char>(0xC0 | ((cp >> 6) & 0x1F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else if (cp <= 0xFFFF) {
            out.push_back(static_cast<char>(0xE0 | ((cp >> 12) & 0x0F)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else {
            out.push_back(static_cast<char>(0xF0 | ((cp >> 18) & 0x07)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        }
    }
    uint32_t parseHex4() {
        uint32_t v = 0;
        for (int i = 0; i < 4; ++i) {
            char c = get();
            v <<= 4;
            if (c >= '0' && c <= '9') v |= static_cast<uint32_t>(c - '0');
            else if (c >= 'a' && c <= 'f') v |= static_cast<uint32_t>(c - 'a' + 10);
            else if (c >= 'A' && c <= 'F') v |= static_cast<uint32_t>(c - 'A' + 10);
            else throw std::runtime_error("Invalid unicode escape in JSON");
        }
        return v;
    }
    std::string parseString() {
        if (get() != '"') throw std::runtime_error("Expected '\"'");
        std::string out;
        while (true) {
            char c = get();
            if (c == '"') return out;
            if (static_cast<unsigned char>(c) < 0x20) throw std::runtime_error("Unescaped control character in JSON string");
            if (c != '\\') {
                out.push_back(c);
                continue;
            }
            char esc = get();
            switch (esc) {
            case '"': out.push_back('"'); break;
            case '\\': out.push_back('\\'); break;
            case '/': out.push_back('/'); break;
            case 'b': out.push_back('\b'); break;
            case 'f': out.push_back('\f'); break;
            case 'n': out.push_back('\n'); break;
            case 'r': out.push_back('\r'); break;
            case 't': out.push_back('\t'); break;
            case 'u': {
                uint32_t cp = parseHex4();
                if (cp >= 0xD800 && cp <= 0xDBFF) {
                    if (get() != '\\' || get() != 'u') throw std::runtime_error("Invalid UTF-16 surrogate pair");
                    uint32_t low = parseHex4();
                    if (low < 0xDC00 || low > 0xDFFF) throw std::runtime_error("Invalid UTF-16 low surrogate");
                    cp = 0x10000 + (((cp - 0xD800) << 10) | (low - 0xDC00));
                }
                appendUtf8(out, cp);
                break;
            }
            default: throw std::runtime_error("Invalid escape sequence in JSON");
            }
        }
    }
    double parseNumber() {
        size_t start = pos_;
        if (peek() == '-') ++pos_;
        if (peek() == '0') {
            ++pos_;
        } else if (peek() >= '1' && peek() <= '9') {
            while (peek() >= '0' && peek() <= '9') ++pos_;
        } else {
            throw std::runtime_error("Invalid JSON number");
        }
        if (peek() == '.') {
            ++pos_;
            if (!(peek() >= '0' && peek() <= '9')) throw std::runtime_error("Invalid JSON fraction");
            while (peek() >= '0' && peek() <= '9') ++pos_;
        }
        if (peek() == 'e' || peek() == 'E') {
            ++pos_;
            if (peek() == '+' || peek() == '-') ++pos_;
            if (!(peek() >= '0' && peek() <= '9')) throw std::runtime_error("Invalid JSON exponent");
            while (peek() >= '0' && peek() <= '9') ++pos_;
        }
        const std::string token = s_.substr(start, pos_ - start);
        char *endPtr = nullptr;
        const double val = std::strtod(token.c_str(), &endPtr);
        if (!endPtr || static_cast<size_t>(endPtr - token.c_str()) != token.size() || !std::isfinite(val))
            throw std::runtime_error("Out-of-range JSON number");
        return val;
    }
    Value parseValue(int depth) {
        if (depth > 64) throw std::runtime_error("JSON nesting too deep");
        skipWs();
        char c = peek();
        if (c == 'n') { expect("null"); return Value(nullptr); }
        if (c == 't') { expect("true"); return Value(true); }
        if (c == 'f') { expect("false"); return Value(false); }
        if (c == '"') return Value(parseString());
        if (c == '-' || (c >= '0' && c <= '9')) return Value(parseNumber());
        if (c == '[') {
            ++pos_;
            Array arr;
            skipWs();
            if (peek() == ']') { ++pos_; return Value(std::move(arr)); }
            while (true) {
                arr.push_back(parseValue(depth + 1));
                skipWs();
                char sep = get();
                if (sep == ']') return Value(std::move(arr));
                if (sep != ',') throw std::runtime_error("Expected ',' or ']' in JSON array");
            }
        }
        if (c == '{') {
            ++pos_;
            Object obj;
            skipWs();
            if (peek() == '}') { ++pos_; return Value(std::move(obj)); }
            while (true) {
                skipWs();
                std::string key = parseString();
                skipWs();
                if (get() != ':') throw std::runtime_error("Expected ':' in JSON object");
                obj[std::move(key)] = parseValue(depth + 1);
                skipWs();
                char sep = get();
                if (sep == '}') return Value(std::move(obj));
                if (sep != ',') throw std::runtime_error("Expected ',' or '}' in JSON object");
            }
        }
        throw std::runtime_error("Unexpected character in JSON");
    }

  public:
    explicit Parser(const std::string &s) : s_(s) {
        // Strip optional UTF-8 BOM.
        if (s_.size() >= 3 && static_cast<unsigned char>(s_[0]) == 0xEF &&
            static_cast<unsigned char>(s_[1]) == 0xBB && static_cast<unsigned char>(s_[2]) == 0xBF)
            pos_ = 3;
    }
    Value parse() {
        Value v = parseValue(0);
        skipWs();
        if (pos_ != s_.size()) throw std::runtime_error("Trailing content after JSON value");
        return v;
    }
};

inline void writeString(std::string &out, const std::string &s) {
    out.push_back('"');
    for (size_t i = 0; i < s.size(); ++i) {
        const auto c = static_cast<unsigned char>(s[i]);
        if (c >= 0x80) {
            const size_t count = c < 0xc2 ? 0 : c <= 0xdf ? 2 : c <= 0xef ? 3 : c <= 0xf4 ? 4 : 0;
            bool valid = count && i + count <= s.size();
            for (size_t j = 1; valid && j < count; ++j)
                valid = (s[i + j] & 0xc0) == 0x80;
            if (valid) {
                const auto next = static_cast<unsigned char>(s[i + 1]);
                // Reject overlong encodings, surrogate code points and values beyond U+10FFFF.
                valid = !(c == 0xe0 && next < 0xa0) && !(c == 0xed && next >= 0xa0) &&
                        !(c == 0xf0 && next < 0x90) && !(c == 0xf4 && next >= 0x90);
            }
            if (valid) {
                out.append(s, i, count);
                i += count - 1;
            } else {
                out += "\\ufffd";
            }
            continue;
        }
        switch (c) {
        case '"': out += "\\\""; break;
        case '\\': out += "\\\\"; break;
        case '\b': out += "\\b"; break;
        case '\f': out += "\\f"; break;
        case '\n': out += "\\n"; break;
        case '\r': out += "\\r"; break;
        case '\t': out += "\\t"; break;
        default:
            if (c < 0x20) {
                char buf[8];
                std::snprintf(buf, sizeof(buf), "\\u%04x", static_cast<unsigned>(c));
                out += buf;
            } else {
                out.push_back(static_cast<char>(c));
            }
        }
    }
    out.push_back('"');
}

inline void writeIndent(std::string &out, int spaces, int depth) {
    if (spaces <= 0) return;
    out.push_back('\n');
    out.append(static_cast<size_t>(spaces) * depth, ' ');
}

inline void writeValue(std::string &out, const Value &v, int spaces = 0, int depth = 0) {
    if (v.isNull()) { out += "null"; return; }
    if (v.isBool()) { out += v.asBool() ? "true" : "false"; return; }
    if (v.isNumber()) {
        double d = v.asDouble();
        if (!std::isfinite(d)) { out += "0"; return; }
        double i = std::trunc(d);
        if (d == i && std::abs(d) < 9007199254740992.0) {
            out += std::to_string(static_cast<long long>(i));
        } else {
            char buf[64];
            std::snprintf(buf, sizeof(buf), "%.6g", d);
            out += buf;
        }
        return;
    }
    if (v.isString()) { writeString(out, v.asString()); return; }
    if (v.isArray()) {
        out.push_back('[');
        const auto &arr = v.asArray();
        for (size_t i = 0; i < arr.size(); ++i) {
            if (i) out.push_back(',');
            writeIndent(out, spaces, depth + 1);
            writeValue(out, arr[i], spaces, depth + 1);
        }
        if (!arr.empty()) writeIndent(out, spaces, depth);
        out.push_back(']');
        return;
    }
    out.push_back('{');
    const auto &obj = v.asObject();
    bool first = true;
    for (const auto &[k, val] : obj) {
        if (!first) out.push_back(',');
        first = false;
        writeIndent(out, spaces, depth + 1);
        writeString(out, k);
        out.push_back(':');
        if (spaces > 0) out.push_back(' ');
        writeValue(out, val, spaces, depth + 1);
    }
    if (!obj.empty()) writeIndent(out, spaces, depth);
    out.push_back('}');
}

} // namespace detail

inline Value parse(const std::string &text) { return detail::Parser(text).parse(); }
inline std::string stringify(const Value &v) {
    std::string out;
    out.reserve(256);
    detail::writeValue(out, v);
    return out;
}

inline std::string stringifyPretty(const Value &v, int indentSpaces = 2) {
    std::string out;
    detail::writeValue(out, v, indentSpaces);
    return out;
}

} // namespace render::json
