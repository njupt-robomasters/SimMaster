import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');
const cli = path.join(root, 'backend/engine/cli');

// These headers contain the real decisions and command generators. The fixture
// links no shell, registry, Launch Services or engine implementation.
const fixture = String.raw`
#include "launch.hpp"
#include "registration_windows.hpp"
#include "registration_xdg.hpp"
#include <cassert>
#include <iostream>
#include <iterator>
#include <map>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

using namespace sm::cli;
namespace fs = std::filesystem;
using Args = std::vector<std::string>;

template<class F> void rejected(F action) {
    try { action(); } catch (const std::exception &) { return; }
    throw std::runtime_error("Expected the operation to fail");
}

struct Keys {
    using Slot = std::pair<std::wstring, std::wstring>;
    std::map<Slot, std::wstring> values;
    int notifications = 0;
    bool fail = false;
    bool exists() const { return !values.empty(); }
    auto read(const std::wstring &key, const std::wstring &name) const -> std::optional<std::wstring> {
        auto it = values.find({key, name});
        if (it == values.end()) return {};
        return it->second;
    }
    void write(const std::wstring &key, const std::wstring &name, const std::wstring &value) {
        if (key == registry::commandKey && fail) throw std::runtime_error("access denied");
        values[{key, name}] = value;
    }
    void erase() { values.clear(); }
    void notify() { ++notifications; }
};

void windows() {
    const std::wstring binary = LR"(C:\解压 目录\100% & Engine\SimMaster.Engine.exe)";
    const std::wstring moved = LR"(D:\版本 2\SimMaster.Engine.exe)";
    Keys keys;
    assert(!registry::active(keys, binary));
    registry::install(keys, binary);
    assert(registry::active(keys, binary));
    assert(keys.read(L"shell\\open\\command", L"") ==
           LR"("C:\解压 目录\100% & Engine\SimMaster.Engine.exe" --protocol "%1")");
    assert(keys.read(L"", L"URL Protocol") == L"");
    assert(keys.read(L"shell", L"") == L"open");
    assert(keys.read(L"DefaultIcon", L"") == L"\"" + binary + L"\",0");
    assert(keys.notifications == 1);
    keys.write(L"shell", L"", L"other");
    assert(!registry::active(keys, binary));
    keys.write(L"shell", L"", L"open");
    keys.fail = true;
    rejected([&] { registry::install(keys, moved); });
    assert(registry::active(keys, binary));
    keys.fail = false;
    registry::install(keys, moved);
    rejected([&] { registry::uninstall(keys, binary); });
    assert(registry::active(keys, moved));
    registry::uninstall(keys, moved);
    registry::uninstall(keys, moved);
    assert(!keys.exists() && keys.notifications == 3);
    keys.fail = true;
    rejected([&] { registry::install(keys, binary); });
    assert(!keys.exists());
    keys.fail = false;
    keys.write(L"", L"", L"different application");
    rejected([&] { registry::install(keys, binary); });
    rejected([&] { registry::uninstall(keys, binary); });
    assert(keys.values.size() == 1);
    rejected([] { registry::command(L"C:\\engine.exe\" --port 0"); });
}

void write(const fs::path &file, std::string_view text) {
    fs::create_directories(file.parent_path());
    std::ofstream output(file, std::ios::binary);
    output.exceptions(std::ios::failbit | std::ios::badbit);
    output << text;
}

std::string read(const fs::path &file) {
    std::ifstream input(file, std::ios::binary);
    assert(input);
    return {std::istreambuf_iterator<char>(input), {}};
}

void linuxDesktop(const std::string &binary) {
    const auto data = fs::current_path() / "user share";
    const auto config = fs::current_path() / "user config";
    const auto file = data / "applications" / xdg::desktopId;
    std::vector<Args> calls;
    bool fail = false, other = false;
    auto command = [&](const Args &args) -> std::string {
        calls.push_back(args);
        if (fail) {
            // A desktop tool may fail after editing the user's associations.
            write(config / "mimeapps.list", "[Default Applications]\nx-scheme-handler/simmaster-engine=org.simmaster.engine.desktop;other.desktop;\n");
            throw std::runtime_error("xdg-mime failed");
        }
        if (args.front() == "query") return other ? "other.desktop\n" : "org.simmaster.engine.desktop\r\n";
        return {};
    };
    auto writer = [](const fs::path &p, std::string_view t) { write(p, t); };
    xdg::Registration entry(data, config, binary, command, writer);
    xdg::Registration moved(data, config, "/moved/SimMaster.Engine", command, writer);
    assert(!entry.active() && calls.empty());
    fail = true;
    rejected([&] { entry.install(); });
    assert(!fs::exists(file));
    assert(read(config / "mimeapps.list") == "[Default Applications]\nx-scheme-handler/simmaster-engine=other.desktop;\n");
    fail = false;
    entry.install();
    assert(calls.back() == Args({"default", "org.simmaster.engine.desktop", "x-scheme-handler/simmaster-engine"}));
    assert(entry.active());
    assert(calls.back() == Args({"query", "default", "x-scheme-handler/simmaster-engine"}));
    std::cout << read(file);
    other = true;
    assert(!entry.active());
    other = false;
    fail = true;
    rejected([&] { moved.install(); });
    fail = false;
    assert(entry.active());
    moved.install();
    assert(moved.active() && !entry.active());
    rejected([&] { entry.uninstall(); });
    assert(moved.active());
    moved.uninstall();
    assert(!fs::exists(file));
    write(file, "[Desktop Entry]\nName=Other\n");
    rejected([&] { entry.install(); });
    rejected([&] { entry.uninstall(); });
    assert(read(file) == "[Desktop Entry]\nName=Other\n");
    fs::remove(file);
#ifndef _WIN32
    auto target = data / "unrelated";
    write(target, "other");
    fs::create_symlink(target, file);
    rejected([&] { entry.install(); });
    rejected([&] { entry.uninstall(); });
    assert(read(target) == "other");
    fs::remove(file);
#endif
    entry.install();
    for (const auto &list : {config / "mimeapps.list", config / "kde-mimeapps.list",
                      data / "applications/mimeapps.list", data / "applications/defaults.list"})
        write(list, "[Default Applications]\nx-scheme-handler/simmaster-engine=org.simmaster.engine.desktop;\n");
    entry.uninstall();
    entry.uninstall();
    assert(!fs::exists(file));
    assert(read(config / "mimeapps.list") == "[Default Applications]\n");
    assert(read(config / "kde-mimeapps.list") == "[Default Applications]\n");
    assert(read(data / "applications/mimeapps.list") == "[Default Applications]\n");
    assert(read(data / "applications/defaults.list") == "[Default Applications]\n");
    rejected([] { xdg::desktopEntry("/bin/engine\nExec=other"); });
    rejected([] { xdg::desktopEntry("relative/engine"); });
    rejected([] { xdg::userDirectory("relative", nullptr, ".config"); });
#ifndef _WIN32
    assert(xdg::userDirectory("/tmp/root", nullptr, "x") == "/tmp/root");
    assert(xdg::userDirectory("relative", "/user", ".config") == "/user/.config");
#endif
}

int main(int argc, char **argv) {
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    assert(argc == 2);
    static_assert(std::string_view(webPage) == "https://simmaster.app/");
    static_assert(isLaunchUri(launchUri));
    const std::string task = argv[1];
    if (task == "windows") windows();
    else if (task == "uri") {
        for (std::string value; std::getline(std::cin, value);) std::cout << isLaunchUri(value);
    } else {
        std::string input{std::istreambuf_iterator<char>(std::cin), {}};
        if (task == "linux") linuxDesktop(input);
        else if (task == "remove") std::cout << xdg::removeAssociation(input);
        else return 1;
    }
}
`;

test('Launch Services receives an agent bundle for a single Engine scheme', () => {
  const file = path.join(cli, 'launch_macos.plist');
  const plist = fs.readFileSync(file, 'utf8');
  assert.match(plist, /<key>CFBundleExecutable<\/key>\s*<string>SimMaster Engine<\/string>/);
  assert.match(plist, /<key>CFBundleIdentifier<\/key>\s*<string>org\.simmaster\.engine\.launcher<\/string>/);
  assert.match(plist, /<key>LSUIElement<\/key>\s*<true\/>/);
  assert.match(plist, /<key>CFBundleURLSchemes<\/key>\s*<array>\s*<string>simmaster-engine<\/string>\s*<\/array>/);
  if (process.platform === 'darwin') execFileSync('/usr/bin/plutil', ['-lint', file]);
});

test('Engine desktop handlers run against an isolated profile and command stubs', async t => {
  const base = process.env.SIMMASTER_TEST_TMP || path.join(root, 'tmp/native');
  fs.mkdirSync(base, { recursive: true });
  const cwd = fs.mkdtempSync(path.join(base, 'engine registration 中文 '));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const source = path.join(cwd, 'registration.cpp');
  const executable = path.join(cwd, process.platform === 'win32' ? 'test.exe' : 'test');
  fs.writeFileSync(source, fixture);
  const compiler = process.env.CXX || (process.platform === 'win32' ? 'cl.exe' : 'c++');
  const msvc = /^(cl|clang-cl)(\.exe)?$/i.test(path.basename(compiler));
  const args = msvc
    ? ['/nologo', '/EHsc', '/std:c++20', '/utf-8', '/I' + cli, source, '/Fe:' + executable]
    : ['-std=c++20', '-Wall', '-Wextra', '-Werror', '-I', cli, source, '-o', executable];
  const built = spawnSync(compiler, args, { cwd, encoding: 'utf8', timeout: 45000 });
  if (built.error?.code === 'ENOENT' && !process.env.CXX) {
    t.skip('The offline C++ fixture needs a C++20 compiler');
    return;
  }
  assert.ifError(built.error);
  assert.equal(built.status, 0, built.stderr + built.stdout);
  const run = (task, input = '') => execFileSync(executable, [task], {
    cwd, input, encoding: 'utf8', timeout: 5000,
    env: { ...process.env, HOME: cwd, USERPROFILE: cwd, XDG_CONFIG_HOME: cwd, XDG_DATA_HOME: cwd },
  });
  await t.test('only canonical launch URLs are accepted', () => {
    const valid = ['simmaster-engine://launch', 'simmaster-engine://launch/',
      'simmaster-engine://LAUNCH', 'SIMMASTER-ENGINE://Launch/'];
    const rejected = ['', 'https://simmaster.app/', 'simmaster://launch', 'simmaster-engine:///launch',
      'simmaster-engine://user@launch', 'simmaster-engine://launch:1',
      'simmaster-engine://launch//', 'simmaster-engine://launch?port=0', 'simmaster-engine://launch/#a',
      'simmaster-engine://launch/../', 'simmaster-engine://launch%00', 'simmaster-engine://launch\0x',
      'simmaster-engine://launch --allow-lan', 'simmaster-engine://launch" --protocol "url',
    ];
    assert.equal(run('uri', [...valid, ...rejected].join('\n')), '1'.repeat(valid.length) + '0'.repeat(rejected.length));
  });

  await t.test('Windows quotes paths and rejects stale or foreign registrations', () => run('windows'));

  await t.test('XDG exec arguments round-trip, relocation and failed updates preserve ownership', () => {
    const binary = '/解压 目录/100% "price$" `abc` \\ %u & ; (x)/SimMaster.Engine';
    const file = run('linux', binary);
    assert.match(file, /^MimeType=x-scheme-handler\/simmaster-engine;$/m);
    assert.match(file, /^Terminal=false$/m);
    const line = file.split('\n').find(s => s.startsWith('Exec=')).replaceAll('\\\\', '\\');
    const match = /^Exec="((?:\\.|[^"\\])*)" --protocol %u$/.exec(line);
    assert.ok(match, line);
    assert.equal(match[1].replace(/\\([\\$"`])|%%/g, (_, escaped) => escaped ?? '%'), binary);
  });

  await t.test('unregistration edits only SimMaster associations', () => {
    const source = '[Default Applications]\r\n# keep\r\n' +
      'x-scheme-handler/simmaster-engine=one.desktop;org.simmaster.engine.desktop;two.desktop;\r\n' +
      'text/plain=org.simmaster.engine.desktop;\r\n[Added Associations]\n' +
      'x-scheme-handler/simmaster-engine = org.simmaster.engine.desktop\n' +
      '[Other]\nx-scheme-handler/simmaster-engine=org.simmaster.engine.desktop;';
    const expected = source.replace('one.desktop;org.simmaster.engine.desktop;', 'one.desktop;')
      .replace('x-scheme-handler/simmaster-engine = org.simmaster.engine.desktop\n', '');
    assert.equal(run('remove', source), expected);
    assert.equal(run('remove', expected), expected);
  });
});
