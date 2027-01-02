cmake_minimum_required(VERSION 3.22)
if(CMAKE_HOST_SYSTEM_NAME STREQUAL "Darwin" AND NOT DEFINED CMAKE_OSX_DEPLOYMENT_TARGET)
    set(CMAKE_OSX_DEPLOYMENT_TARGET "14.0" CACHE STRING "Minimum supported macOS version")
endif()
project(SimMasterEngine LANGUAGES C CXX)
include(../common/toolchain.cmake)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
find_package(Threads REQUIRED)
find_program(NODE_EXECUTABLE NAMES node nodejs REQUIRED)

# Sources and licenses are staged and verified once by scripts/engine-deps.mjs.
set(qjs_dir "${ENGINE_DEPS}/quickjs")
# Embed only the VM. Drivers have no native modules, filesystem or process APIs.
add_library(quickjs STATIC "${qjs_dir}/quickjs.c" "${qjs_dir}/dtoa.c"
                           "${qjs_dir}/libunicode.c" "${qjs_dir}/libregexp.c")
target_compile_features(quickjs PRIVATE c_std_11)
target_include_directories(quickjs PUBLIC "${qjs_dir}")
target_compile_definitions(quickjs PRIVATE _GNU_SOURCE)
if(MSVC)
    target_compile_options(quickjs PRIVATE /experimental:c11atomics /utf-8 /wd4244 /wd4267 /wd4996)
    target_compile_definitions(quickjs PRIVATE WIN32_LEAN_AND_MEAN _WIN32_WINNT=0x0A00)
else()
    target_link_libraries(quickjs PUBLIC m Threads::Threads ${CMAKE_DL_LIBS})
endif()
add_library(http STATIC "${ENGINE_DEPS}/civetweb/src/civetweb.c")
target_include_directories(http PUBLIC "${ENGINE_DEPS}/civetweb/include")
target_compile_definitions(http PRIVATE NO_SSL NO_CGI NO_FILES NO_CACHING USE_WEBSOCKET SOCKET_TIMEOUT_QUANTUM=100)
# Build the ZIP library with the same compiler flags as the other static libraries.
# Upstream forces a common MSVC debug database even in cached Release builds.
set(miniz_dir "${ENGINE_DEPS}/miniz")
add_library(miniz STATIC "${miniz_dir}/miniz.c" "${miniz_dir}/miniz_tinfl.c"
                         "${miniz_dir}/miniz_tdef.c" "${miniz_dir}/miniz_zip.c")
include(GenerateExportHeader)
generate_export_header(miniz)
target_include_directories(miniz PUBLIC "${miniz_dir}" "${CMAKE_CURRENT_BINARY_DIR}")
target_compile_definitions(miniz PUBLIC MINIZ_STATIC_DEFINE)
add_library(xml STATIC "${ENGINE_DEPS}/pugixml/src/pugixml.cpp")
target_include_directories(xml PUBLIC "${ENGINE_DEPS}/pugixml/src")
find_library(TURBOJPEG NAMES turbojpeg-static turbojpeg PATHS "${JPEG_BUILD}" NO_DEFAULT_PATH REQUIRED)
find_library(MUJOCO NAMES mujoco PATHS "${MUJOCO_SDK}" NO_DEFAULT_PATH REQUIRED)

add_library(platform STATIC core/system.cpp core/process.cpp core/socket.cpp)
target_include_directories(platform PUBLIC . ../common "${ENGINE_DEPS}" "${ENGINE_DEPS}/asio/asio/include")
target_compile_definitions(platform PUBLIC ASIO_STANDALONE ASIO_NO_DEPRECATED)
target_link_libraries(platform PUBLIC Threads::Threads)
if(WIN32)
    target_compile_definitions(platform PUBLIC WIN32_LEAN_AND_MEAN NOMINMAX _WIN32_WINNT=0x0A00 UNICODE _UNICODE)
    target_link_libraries(platform PUBLIC ws2_32 mswsock iphlpapi bcrypt)
    target_compile_options(platform PUBLIC /utf-8 /bigobj /permissive- /Zc:__cplusplus)
elseif(APPLE)
    include(CheckCXXSourceCompiles)
    check_cxx_source_compiles("#include <thread>
        int main() { std::jthread worker([](std::stop_token) {}); }" HAS_JTHREAD)
    if(NOT HAS_JTHREAD)
        target_compile_options(platform PUBLIC -fexperimental-library)
        target_link_options(platform PUBLIC -fexperimental-library)
    endif()
endif()
if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    target_sources(platform PRIVATE platform/elevation_linux.cpp platform/wsl/elevation.cpp)
endif()

add_library(usbip STATIC sensors/usbip_cli.cpp sensors/usbip_protocol.cpp sensors/usbip_state.cpp
    sensors/usbip_nodes.cpp sensors/usbip_linux.cpp sensors/usbip_wsl.cpp)
if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    target_sources(usbip PRIVATE sensors/usbip_session_linux.cpp)
endif()
target_link_libraries(usbip PUBLIC platform)
target_precompile_headers(usbip PRIVATE core/base.hpp)

add_library(peripherals OBJECT cli/doctor.cpp cli/peripheral.cpp cli/peripheral_camera.cpp
    cli/peripheral_serial.cpp cli/peripheral_lidar.cpp cli/peripheral_wsl.cpp)
target_link_libraries(peripherals PUBLIC platform miniz)
target_precompile_headers(peripherals PRIVATE core/base.hpp)

add_library(robot_assets STATIC core/assets.cpp core/robot.cpp)
target_link_libraries(robot_assets PUBLIC platform xml miniz)
target_precompile_headers(robot_assets PRIVATE core/base.hpp)

add_library(mcu_devices STATIC mcu/driver.cpp mcu/motor.cpp mcu/power.cpp mcu/referee.cpp mcu/downlink.cpp)
target_include_directories(mcu_devices PUBLIC "${MUJOCO_SDK}/include")
target_link_libraries(mcu_devices PUBLIC robot_assets PRIVATE quickjs)
target_precompile_headers(mcu_devices PRIVATE core/base.hpp core/socket.hpp)

add_executable(SimMaster.Engine main.cpp core/log.cpp core/metrics.cpp
    cli/entry.cpp cli/config.cpp cli/registration.cpp cli/launch.cpp
    mcu/wire.cpp mcu/qemu.cpp physics/model.cpp physics/world.cpp physics/scene.cpp
    mcu/drive.cpp mcu/hil.cpp mcu/debug.cpp
    sensors/camera.cpp sensors/device.cpp sensors/usb.cpp sensors/uvc.cpp
    sensors/u3v.cpp sensors/genicam.cpp sensors/mount.cpp
    sensors/sensor_config.cpp sensors/usb_manager.cpp sensors/lidar_manager.cpp sensors/bridge.cpp
    sensors/livox.cpp sensors/scanner.cpp sensors/scan_input.cpp sensors/lidar.cpp sensors/lidar_route.cpp
    server/http.cpp server/session.cpp server/render.cpp server/lan.cpp)
set(version_header "${CMAKE_CURRENT_BINARY_DIR}/engine_version.hpp")
add_custom_target(EngineVersion
    COMMAND "${NODE_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/../common/build_version.mjs" "${version_header}"
    BYPRODUCTS "${version_header}" VERBATIM)
add_dependencies(SimMaster.Engine EngineVersion)
target_include_directories(SimMaster.Engine PRIVATE "${CMAKE_CURRENT_BINARY_DIR}")
target_include_directories(SimMaster.Engine PRIVATE "${ENGINE_DEPS}/jpeg/src")
target_link_libraries(SimMaster.Engine PRIVATE platform peripherals usbip http mcu_devices "${TURBOJPEG}" "${MUJOCO}")
target_precompile_headers(SimMaster.Engine PRIVATE core/base.hpp core/socket.hpp)
if(WIN32)
    target_sources(SimMaster.Engine PRIVATE engine.rc)
    target_link_libraries(SimMaster.Engine PRIVATE delayimp advapi32 ole32 shell32 shlwapi user32)
    target_link_options(SimMaster.Engine PRIVATE /DELAYLOAD:mujoco.dll)
elseif(APPLE)
    target_link_libraries(SimMaster.Engine PRIVATE "-framework CoreServices" "-framework CoreFoundation")
    set_target_properties(SimMaster.Engine PROPERTIES BUILD_WITH_INSTALL_RPATH YES INSTALL_RPATH "@executable_path/runtime/mujoco")
    # Launch Services needs a registered .app for URL events. Keep the native
    # command-line executable beside it for headless and embedded launches.
    enable_language(OBJCXX)
    add_executable(SimMasterEngineLauncher MACOSX_BUNDLE cli/launch_macos.mm)
    set_target_properties(SimMasterEngineLauncher PROPERTIES OUTPUT_NAME "SimMaster Engine"
        MACOSX_BUNDLE_INFO_PLIST "${CMAKE_CURRENT_SOURCE_DIR}/cli/launch_macos.plist"
        OBJCXX_STANDARD 20 OBJCXX_STANDARD_REQUIRED YES)
    target_compile_options(SimMasterEngineLauncher PRIVATE -fobjc-arc)
    target_link_libraries(SimMasterEngineLauncher PRIVATE "-framework AppKit" "-framework Foundation")
    install(TARGETS SimMasterEngineLauncher BUNDLE DESTINATION .)
else()
    set_target_properties(SimMaster.Engine PROPERTIES BUILD_WITH_INSTALL_RPATH YES INSTALL_RPATH "$ORIGIN/runtime/mujoco")
endif()
install(TARGETS SimMaster.Engine RUNTIME DESTINATION .)
add_executable(openocd openocd/main.cpp openocd/probe.cpp openocd/commands.cpp openocd/emberprobe.cpp openocd/gdb.cpp)
target_link_libraries(openocd PRIVATE platform)
target_precompile_headers(openocd PRIVATE core/base.hpp core/socket.hpp)
install(TARGETS openocd RUNTIME DESTINATION openocd_proxy/bin)
install(DIRECTORY boards DESTINATION runtime)
install(FILES sensors/genicam.xml DESTINATION runtime)
install(FILES "${MUJOCO_SDK}/VERSION" DESTINATION runtime/mujoco)
if(WIN32)
    install(FILES "${MUJOCO_SDK}/mujoco.dll" DESTINATION runtime/mujoco)
elseif(APPLE)
    install(FILES "${MUJOCO_SDK}/libmujoco.dylib" DESTINATION runtime/mujoco)
else()
    file(STRINGS "${MUJOCO_SDK}/VERSION" sdk_version LIMIT_COUNT 1)
    install(FILES "${MUJOCO_SDK}/libmujoco.so" DESTINATION runtime/mujoco RENAME "libmujoco.so.${sdk_version}")
endif()

if(BUILD_TESTING)
    enable_testing()
    add_executable(lidar_imu_test tests/scanner_test.cpp sensors/scanner.cpp
        physics/model.cpp physics/world.cpp physics/scene.cpp)
    target_include_directories(lidar_imu_test PRIVATE "${MUJOCO_SDK}/include")
    target_link_libraries(lidar_imu_test PRIVATE robot_assets "${MUJOCO}")
    target_precompile_headers(lidar_imu_test PRIVATE core/base.hpp core/socket.hpp)
    if(WIN32)
        target_link_libraries(lidar_imu_test PRIVATE delayimp)
        target_link_options(lidar_imu_test PRIVATE /DELAYLOAD:mujoco.dll)
        add_custom_command(TARGET lidar_imu_test POST_BUILD
            COMMAND "${CMAKE_COMMAND}" -E copy_if_different
                "${MUJOCO_SDK}/mujoco.dll"
                "$<TARGET_FILE_DIR:lidar_imu_test>/mujoco.dll")
    elseif(APPLE)
        add_custom_command(TARGET lidar_imu_test POST_BUILD
            COMMAND "${CMAKE_COMMAND}" -E copy_if_different
                "${MUJOCO_SDK}/libmujoco.dylib"
                "$<TARGET_FILE_DIR:lidar_imu_test>/libmujoco.dylib")
        set_target_properties(lidar_imu_test PROPERTIES BUILD_WITH_INSTALL_RPATH YES
            INSTALL_RPATH "@loader_path;@loader_path/../engine/runtime/mujoco;${CMAKE_INSTALL_PREFIX}/runtime/mujoco;${MUJOCO_SDK}")
    else()
        add_custom_command(TARGET lidar_imu_test POST_BUILD
            COMMAND "${CMAKE_COMMAND}" -E copy_if_different
                "${MUJOCO_SDK}/libmujoco.so"
                "$<TARGET_FILE_DIR:lidar_imu_test>/libmujoco.so.${sdk_version}")
        set_target_properties(lidar_imu_test PROPERTIES BUILD_WITH_INSTALL_RPATH YES
            INSTALL_RPATH "$ORIGIN;$ORIGIN/../engine/runtime/mujoco;${CMAKE_INSTALL_PREFIX}/runtime/mujoco;${MUJOCO_SDK}")
    endif()
    add_test(NAME engine_lidar_imu COMMAND lidar_imu_test
        "${CMAKE_CURRENT_SOURCE_DIR}/../../assets"
        "${CMAKE_CURRENT_BINARY_DIR}/lidar-imu-test-cache"
        "${MUJOCO_SDK}")
    add_executable(sensors_unit_test tests/sensors_unit.cpp core/log.cpp
        sensors/camera.cpp sensors/device.cpp sensors/usb.cpp sensors/genicam.cpp
        sensors/sensor_config.cpp sensors/usb_manager.cpp sensors/mount.cpp
        sensors/uvc.cpp sensors/u3v.cpp sensors/scan_input.cpp sensors/livox.cpp
        sensors/lidar_route.cpp mcu/wire.cpp)
    target_include_directories(sensors_unit_test PRIVATE "${MUJOCO_SDK}/include" "${ENGINE_DEPS}/jpeg/src")
    target_link_libraries(sensors_unit_test PRIVATE platform usbip http robot_assets xml miniz "${TURBOJPEG}")
    target_precompile_headers(sensors_unit_test PRIVATE core/base.hpp core/socket.hpp)
    add_test(NAME engine_sensors_unit COMMAND sensors_unit_test
        "${CMAKE_CURRENT_SOURCE_DIR}/sensors/genicam.xml")
    add_executable(usbip_test tests/usbip_test.cpp)
    target_link_libraries(usbip_test PRIVATE usbip)
    add_test(NAME engine_usbip COMMAND usbip_test)
    add_executable(usbip_session_test tests/usbip_session_test.cpp)
    target_link_libraries(usbip_session_test PRIVATE usbip)
    add_test(NAME engine_usbip_session COMMAND usbip_session_test)
    add_executable(doctor_test tests/doctor.cpp)
    target_link_libraries(doctor_test PRIVATE peripherals)
    add_test(NAME engine_doctor COMMAND doctor_test)
    add_executable(mcu_devices_test tests/mcu_devices.cpp)
    target_link_libraries(mcu_devices_test PRIVATE mcu_devices)
    add_test(NAME engine_mcu_devices COMMAND mcu_devices_test "${CMAKE_CURRENT_SOURCE_DIR}/../../assets/robots")
    add_executable(engine_core_test tests/engine_core.cpp core/log.cpp cli/config.cpp
        physics/model.cpp physics/world.cpp physics/scene.cpp mcu/drive.cpp
        openocd/probe.cpp openocd/commands.cpp openocd/emberprobe.cpp openocd/gdb.cpp)
    target_include_directories(engine_core_test PRIVATE "${MUJOCO_SDK}/include")
    target_link_libraries(engine_core_test PRIVATE platform mcu_devices "${MUJOCO}")
    target_precompile_headers(engine_core_test PRIVATE core/base.hpp core/socket.hpp)
    if(WIN32)
        target_link_libraries(engine_core_test PRIVATE delayimp)
        target_link_options(engine_core_test PRIVATE /DELAYLOAD:mujoco.dll)
        add_custom_command(TARGET engine_core_test POST_BUILD
            COMMAND "${CMAKE_COMMAND}" -E copy_if_different
                "${MUJOCO_SDK}/mujoco.dll"
                "$<TARGET_FILE_DIR:engine_core_test>/mujoco.dll")
    elseif(APPLE)
        add_custom_command(TARGET engine_core_test POST_BUILD
            COMMAND "${CMAKE_COMMAND}" -E copy_if_different
                "${MUJOCO_SDK}/libmujoco.dylib"
                "$<TARGET_FILE_DIR:engine_core_test>/libmujoco.dylib")
        set_target_properties(engine_core_test PROPERTIES BUILD_WITH_INSTALL_RPATH YES
            INSTALL_RPATH "@loader_path;${CMAKE_INSTALL_PREFIX}/runtime/mujoco;${MUJOCO_SDK}")
    else()
        # Copy (not symlink) libmujoco.so.<version> beside engine_core_test so both cold
        # builds and cache-hit CI runs (without tools/mujoco/) resolve SONAME cleanly.
        add_custom_command(TARGET engine_core_test POST_BUILD
            COMMAND "${CMAKE_COMMAND}" -E copy_if_different
                "${MUJOCO_SDK}/libmujoco.so"
                "$<TARGET_FILE_DIR:engine_core_test>/libmujoco.so.${sdk_version}")
        set_target_properties(engine_core_test PROPERTIES BUILD_WITH_INSTALL_RPATH YES
            INSTALL_RPATH "$ORIGIN;${CMAKE_INSTALL_PREFIX}/runtime/mujoco;${MUJOCO_SDK}")
    endif()
    add_test(NAME engine_core COMMAND engine_core_test
        "${CMAKE_CURRENT_SOURCE_DIR}/../../assets"
        "${CMAKE_CURRENT_SOURCE_DIR}/boards"
        "${MUJOCO_SDK}")
    add_custom_target(engine_tests ALL
        COMMAND "${CMAKE_CTEST_COMMAND}" --output-on-failure --no-tests=error -R "^engine_" -C "$<CONFIG>"
        DEPENDS lidar_imu_test sensors_unit_test usbip_test usbip_session_test doctor_test mcu_devices_test engine_core_test
        WORKING_DIRECTORY "${CMAKE_CURRENT_BINARY_DIR}"
        VERBATIM USES_TERMINAL)
endif()
