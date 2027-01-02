cmake_minimum_required(VERSION 3.24)
if(CMAKE_HOST_SYSTEM_NAME STREQUAL "Darwin" AND NOT DEFINED CMAKE_OSX_DEPLOYMENT_TARGET)
    set(CMAKE_OSX_DEPLOYMENT_TARGET "14.0" CACHE STRING "Minimum supported macOS version")
endif()
project(render LANGUAGES C CXX)
include(FetchContent)

include(../common/toolchain.cmake)

option(RENDER_ENABLE_STANDALONE_UI "Compile standalone Dear ImGui debug window into render" OFF)

foreach(component IN ITEMS OPENGL DIRECT3D11 WEBGPU ARCHIVER)
    set(DILIGENT_NO_${component} ON CACHE BOOL "Unused by Render")
endforeach()

if(WIN32)
    set(DILIGENT_NO_VULKAN ON CACHE BOOL "Use D3D12 on Windows")
elseif(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    set(DILIGENT_NO_METAL ON CACHE BOOL "Use Vulkan on Linux")
elseif(APPLE)
    enable_language(OBJCXX)
else()
    message(FATAL_ERROR "Unsupported platform: ${CMAKE_SYSTEM_NAME}")
endif()

if(CMAKE_VERSION VERSION_GREATER_EQUAL 3.31)
    set(CMAKE_POLICY_VERSION_MINIMUM 3.10)
    set(CMAKE_POLICY_DEFAULT_CMP0177 NEW)
endif()

# Both entry points share these sources with standalone CMake builds.
get_filename_component(SIMMASTER_REPO_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/../.." ABSOLUTE)
set(_default_cache_root "${SIMMASTER_REPO_ROOT}/tools/cache")
set(RENDER_CACHE_ROOT "${_default_cache_root}" CACHE PATH "Portable source cache")

if(NOT DEFINED FETCHCONTENT_SOURCE_DIR_DILIGENTCORE)
    if(EXISTS "${RENDER_CACHE_ROOT}/DiligentCore/CMakeLists.txt")
        set(FETCHCONTENT_SOURCE_DIR_DILIGENTCORE "${RENDER_CACHE_ROOT}/DiligentCore" CACHE PATH "Cached DiligentCore")
    endif()
endif()
if(NOT DEFINED FETCHCONTENT_SOURCE_DIR_IMGUI)
    if(EXISTS "${RENDER_CACHE_ROOT}/imgui-1.91.9b/imgui.cpp")
        set(FETCHCONTENT_SOURCE_DIR_IMGUI "${RENDER_CACHE_ROOT}/imgui-1.91.9b" CACHE PATH "Cached Dear ImGui")
    endif()
endif()
if(NOT DEFINED FETCHCONTENT_SOURCE_DIR_MESHOPTIMIZER)
    if(EXISTS "${RENDER_CACHE_ROOT}/meshoptimizer-0.22/src/vertexcodec.cpp")
        set(FETCHCONTENT_SOURCE_DIR_MESHOPTIMIZER "${RENDER_CACHE_ROOT}/meshoptimizer-0.22" CACHE PATH "Cached meshoptimizer")
    elseif(EXISTS "${RENDER_CACHE_ROOT}/meshoptimizer/src/vertexcodec.cpp")
        set(FETCHCONTENT_SOURCE_DIR_MESHOPTIMIZER "${RENDER_CACHE_ROOT}/meshoptimizer" CACHE PATH "Cached meshoptimizer")
    endif()
endif()
if(NOT DEFINED FETCHCONTENT_SOURCE_DIR_LIBWEBP)
    if(EXISTS "${RENDER_CACHE_ROOT}/libwebp-1.5.0/CMakeLists.txt")
        set(FETCHCONTENT_SOURCE_DIR_LIBWEBP "${RENDER_CACHE_ROOT}/libwebp-1.5.0" CACHE PATH "Cached libwebp")
    elseif(EXISTS "${RENDER_CACHE_ROOT}/libwebp/CMakeLists.txt")
        set(FETCHCONTENT_SOURCE_DIR_LIBWEBP "${RENDER_CACHE_ROOT}/libwebp" CACHE PATH "Cached libwebp")
    endif()
endif()

# Diligent's Metal implementation requires the private DiligentCorePro module.
# The open-source macOS target uses Metal directly, sharing assets and protocol.
if(NOT APPLE)
FetchContent_Declare(DiligentCore
    BINARY_DIR "${CMAKE_BINARY_DIR}/dc"
    GIT_REPOSITORY https://github.com/DiligentGraphics/DiligentCore.git
    GIT_TAG b036337d68be2353c9950a85929acf796b9a6d50)
if(CMAKE_SYSTEM_NAME STREQUAL "Linux" AND NOT DEFINED CMAKE_PROJECT_SPIRV-Cross_INCLUDE)
    set(CMAKE_PROJECT_SPIRV-Cross_INCLUDE "${CMAKE_CURRENT_SOURCE_DIR}/cmake/spirv-cross.cmake")
endif()
FetchContent_MakeAvailable(DiligentCore)
if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    # GCC 13+ / Clang 18+ libstdc++ no longer transitively includes <cstdint> in bundled glslang SPIRV headers.
    foreach(_glslang_tgt IN ITEMS SPIRV MachineIndependent GenericCodeGen glslang SPVRemapper)
        if(TARGET ${_glslang_tgt})
            target_compile_options(${_glslang_tgt} PRIVATE -include cstdint)
        endif()
    endforeach()
endif()

if(RENDER_ENABLE_STANDALONE_UI AND NOT APPLE)
FetchContent_Declare(imgui
    URL https://codeload.github.com/ocornut/imgui/tar.gz/v1.91.9b
    URL_HASH SHA256=8e1bbc76c71d74fef2fb85db7e7ca8eba13d6a86623c54992b60162db554ffdb)
FetchContent_MakeAvailable(imgui)
endif()
endif()

# Minimal EXT_meshopt_compression decoder (compiled without warning-as-error).
FetchContent_Declare(meshoptimizer
    URL https://codeload.github.com/zeux/meshoptimizer/tar.gz/v0.22
    URL_HASH SHA256=e296cf0685b6421f84bd8a44d0a3cca82a219500f11c793dfbb6087ec86bb1a3
    SOURCE_SUBDIR src)
FetchContent_MakeAvailable(meshoptimizer)
add_library(render_meshopt STATIC
    "${meshoptimizer_SOURCE_DIR}/src/vertexcodec.cpp"
    "${meshoptimizer_SOURCE_DIR}/src/vertexfilter.cpp"
    "${meshoptimizer_SOURCE_DIR}/src/indexcodec.cpp")
target_include_directories(render_meshopt PUBLIC "${meshoptimizer_SOURCE_DIR}/src")
target_compile_features(render_meshopt PRIVATE cxx_std_17)

# Minimal EXT_texture_webp decoder (static webpdecoder only, no CLI/encoder tools).
set(WEBP_BUILD_ANIM_UTILS OFF CACHE BOOL "Disable libwebp anim utils" FORCE)
set(WEBP_BUILD_CWEBP OFF CACHE BOOL "Disable cwebp" FORCE)
set(WEBP_BUILD_DWEBP OFF CACHE BOOL "Disable dwebp" FORCE)
set(WEBP_BUILD_GIF2WEBP OFF CACHE BOOL "Disable gif2webp" FORCE)
set(WEBP_BUILD_IMG2WEBP OFF CACHE BOOL "Disable img2webp" FORCE)
set(WEBP_BUILD_VWEBP OFF CACHE BOOL "Disable vwebp" FORCE)
set(WEBP_BUILD_WEBPINFO OFF CACHE BOOL "Disable webpinfo" FORCE)
set(WEBP_BUILD_LIBWEBPMUX OFF CACHE BOOL "Disable libwebpmux" FORCE)
set(WEBP_BUILD_WEBPMUX OFF CACHE BOOL "Disable webpmux" FORCE)
set(WEBP_BUILD_EXTRAS OFF CACHE BOOL "Disable libwebp extras" FORCE)
set(WEBP_BUILD_WEBP_JS OFF CACHE BOOL "Disable libwebp js" FORCE)
set(WEBP_BUILD_LIBWEBPDEMUX OFF CACHE BOOL "Disable libwebpdemux" FORCE)
set(WEBP_BUILD_FUZZTEST OFF CACHE BOOL "Disable libwebp fuzztest" FORCE)
set(WEBP_ENABLE_INSTALL OFF CACHE BOOL "Disable libwebp install" FORCE)
set(BUILD_SHARED_LIBS OFF CACHE BOOL "Build static third-party libs" FORCE)
FetchContent_Declare(libwebp
    URL https://codeload.github.com/webmproject/libwebp/tar.gz/v1.5.0
    URL_HASH SHA256=668c9aba45565e24c27e17f7aaf7060a399f7f31dba6c97a044e1feacb930f37)
FetchContent_MakeAvailable(libwebp)

# Header-only loaders (cgltf.h & stb_image.h). Reuse tools/cache/headers when present.
if(EXISTS "${RENDER_CACHE_ROOT}/headers/cgltf.h" AND EXISTS "${RENDER_CACHE_ROOT}/headers/stb_image.h")
    set(RENDER_HEADERS "${RENDER_CACHE_ROOT}/headers" CACHE PATH "cgltf and stb_image headers")
else()
    set(RENDER_HEADERS "${CMAKE_BINARY_DIR}/render-headers" CACHE PATH "cgltf and stb_image headers")
    file(MAKE_DIRECTORY "${RENDER_HEADERS}")
    function(fetch_header file url sha)
        set(path "${RENDER_HEADERS}/${file}")
        if(EXISTS "${path}")
            file(SHA256 "${path}" existing_sha)
            if(NOT existing_sha STREQUAL sha)
                file(REMOVE "${path}")
            endif()
        endif()
        if(NOT EXISTS "${path}")
            set(_urls "${url}" ${ARGN})
            set(_ok FALSE)
            foreach(_attempt RANGE 1 3)
                foreach(_u IN LISTS _urls)
                    file(DOWNLOAD "${_u}" "${path}" TLS_VERIFY ON TIMEOUT 30 STATUS _dl_status)
                    list(GET _dl_status 0 _dl_code)
                    if(_dl_code EQUAL 0 AND EXISTS "${path}")
                        file(SHA256 "${path}" _got_sha)
                        if(_got_sha STREQUAL sha)
                            set(_ok TRUE)
                            break()
                        endif()
                        message(STATUS "fetch_header(${file}) attempt ${_attempt} hash mismatch for ${_u}: got ${_got_sha}")
                    else()
                        message(STATUS "fetch_header(${file}) attempt ${_attempt} failed for ${_u}: ${_dl_status}")
                    endif()
                    file(REMOVE "${path}")
                endforeach()
                if(_ok)
                    break()
                endif()
            endforeach()
            if(NOT _ok)
                message(FATAL_ERROR "Failed to download ${file} after retries")
            endif()
        endif()
        file(SHA256 "${path}" actual)
        if(NOT actual STREQUAL sha)
            file(REMOVE "${path}")
            message(FATAL_ERROR "Unexpected SHA256 digest for ${file}")
        endif()
    endfunction()
    fetch_header(cgltf.h
        https://raw.githubusercontent.com/jkuhlmann/cgltf/v1.15/cgltf.h
        e378a21c084bf1f288bb799de827bb26906efb024255f1ecf1705ea13f11c6ec
        https://cdn.jsdelivr.net/gh/jkuhlmann/cgltf@v1.15/cgltf.h)
    fetch_header(stb_image.h
        https://raw.githubusercontent.com/nothings/stb/f0569113c93ad095470c54bf34a17b36646bbbb5/stb_image.h
        594c2fe35d49488b4382dbfaec8f98366defca819d916ac95becf3e75f4200b3
        https://cdn.jsdelivr.net/gh/nothings/stb@f0569113c93ad095470c54bf34a17b36646bbbb5/stb_image.h)
endif()

# Native implementations share the framebuffer and lifetime logic in platform/common.cpp.
if(WIN32)
    set(RENDER_PLATFORM_SRC platform/win.cpp platform/win_d3d12.cpp platform/win_monitor.cpp video/foundation.cpp)
    if(RENDER_ENABLE_STANDALONE_UI)
        list(APPEND RENDER_PLATFORM_SRC platform/win_window.cpp)
    endif()
elseif(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    set(RENDER_PLATFORM_SRC platform/linux.cpp platform/linux_vulkan.cpp platform/posix.cpp
        video/linux.cpp video/nvenc.cpp video/vaapi.cpp)
    if(RENDER_ENABLE_STANDALONE_UI)
        list(APPEND RENDER_PLATFORM_SRC platform/linux_window.cpp)
    endif()
elseif(APPLE)
    set(RENDER_PLATFORM_SRC platform/macos.cpp platform/posix.cpp video/toolbox.mm)
endif()

find_program(NODE_EXECUTABLE NAMES node nodejs REQUIRED)
file(GLOB shader_files CONFIGURE_DEPENDS shaders/*.hlsl shaders/*.hlsli)
add_custom_command(OUTPUT "${CMAKE_CURRENT_BINARY_DIR}/shader.hpp"
    COMMAND "${NODE_EXECUTABLE}" "${CMAKE_CURRENT_SOURCE_DIR}/shaders/embed.mjs" "${CMAKE_CURRENT_BINARY_DIR}/shader.hpp"
    DEPENDS shaders/embed.mjs ${shader_files}
    VERBATIM)

set(schema_header "")
if(RENDER_ENABLE_STANDALONE_UI AND NOT APPLE)
    set(render_schema "${CMAKE_CURRENT_SOURCE_DIR}/cmake/render_settings.json")
    set(schema_embedder "${CMAKE_CURRENT_SOURCE_DIR}/cmake/embed_render_settings.mjs")
    set(schema_header "${CMAKE_CURRENT_BINARY_DIR}/render_settings.hpp")
    add_custom_command(OUTPUT "${schema_header}"
        COMMAND "${NODE_EXECUTABLE}" "${schema_embedder}" "${render_schema}" "${schema_header}"
        DEPENDS "${render_schema}" "${schema_embedder}"
        VERBATIM)
    set_property(SOURCE core/options.cpp APPEND PROPERTY OBJECT_DEPENDS "${schema_header}")
endif()

set(host_sources
    core/cli.cpp
    core/logger.cpp
    core/options.cpp
    core/props.cpp
    core/prop_rpc.cpp
    core/props_mjcf.cpp
    ipc/payload.cpp
    ipc/session_settings.cpp
    ipc/host.cpp
    ipc/rpc.cpp
    ipc/transport.cpp
    video/stream.cpp
    ipc/telemetry.cpp
    platform/common.cpp)

if(APPLE)
    set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS metal/scene.metal shaders/appearance.hlsli)
    file(READ "${CMAKE_CURRENT_SOURCE_DIR}/metal/scene.metal" METAL_SOURCE)
    file(READ "${CMAKE_CURRENT_SOURCE_DIR}/shaders/appearance.hlsli" MATERIAL_SOURCE)
    string(REPLACE "#include \"appearance.hlsli\"" "${MATERIAL_SOURCE}" METAL_SOURCE "${METAL_SOURCE}")
    configure_file(metal/shader.hpp.in metal_shader.hpp @ONLY)
    set(render_sources
        platform/macos_metal.mm
        metal/scene.mm
        metal/assets.mm
        metal/renderer.mm)
else()
    set(render_sources
        main.cpp
        assets/asset.cpp
        assets/asset_io.cpp
        assets/floor_print.cpp
        assets/gltf_scene.cpp
        assets/resident.cpp
        assets/stickers.cpp
        ipc/hosted_session.cpp
        ipc/session_common.cpp
        pipeline/acceleration.cpp
        pipeline/bindings.cpp
        pipeline/frame.cpp
        pipeline/post_processing.cpp
        pipeline/reflection.cpp
        pipeline/scene.cpp
        pipeline/camera_view.cpp
        pipeline/scene_passes.cpp
        pipeline/scene_robots.cpp
        pipeline/surface_noise.cpp
        platform/cache.cpp
        pipeline/shader_cache.cpp
        pipeline/targets.cpp
        pipeline/transforms.cpp)
    if(RENDER_ENABLE_STANDALONE_UI)
        list(APPEND render_sources
            pipeline/overlay.cpp
            pipeline/panel.cpp
            pipeline/panel_options.cpp
            pipeline/prop_panel.cpp
            ${imgui_SOURCE_DIR}/imgui.cpp
            ${imgui_SOURCE_DIR}/imgui_draw.cpp
            ${imgui_SOURCE_DIR}/imgui_widgets.cpp
            ${imgui_SOURCE_DIR}/imgui_tables.cpp)
    endif()
endif()
add_executable(render
    ${schema_header}
    ${render_sources}
    "${CMAKE_CURRENT_BINARY_DIR}/shader.hpp"
    ${RENDER_PLATFORM_SRC}
    ${host_sources})
set_target_properties(render PROPERTIES OUTPUT_NAME "render")

set(version_generator "${CMAKE_CURRENT_SOURCE_DIR}/../common/build_version.mjs")
add_custom_target(RenderVersion
    COMMAND "${NODE_EXECUTABLE}" "${version_generator}" "${CMAKE_CURRENT_BINARY_DIR}/app_version.hpp"
    BYPRODUCTS "${CMAKE_CURRENT_BINARY_DIR}/app_version.hpp"
    VERBATIM)
add_dependencies(render RenderVersion)
set_property(SOURCE core/logger.cpp APPEND PROPERTY OBJECT_DEPENDS "${CMAKE_CURRENT_BINARY_DIR}/app_version.hpp")
target_compile_features(render PRIVATE cxx_std_17)
target_compile_definitions(render PRIVATE
    RENDER_OS="${CMAKE_SYSTEM_NAME}"
    RENDER_STANDALONE_UI=$<BOOL:${RENDER_ENABLE_STANDALONE_UI}>)
target_link_libraries(render PRIVATE render_meshopt webpdecoder)
target_include_directories(render PRIVATE
    core ipc assets pipeline ../common
    "${CMAKE_CURRENT_SOURCE_DIR}"
    "${CMAKE_CURRENT_BINARY_DIR}"
    "$<$<AND:$<NOT:$<BOOL:${APPLE}>>,$<BOOL:${RENDER_ENABLE_STANDALONE_UI}>>:${imgui_SOURCE_DIR}>"
    "${libwebp_SOURCE_DIR}/src"
    "${RENDER_HEADERS}"
    "$<$<NOT:$<BOOL:${APPLE}>>:${diligentcore_SOURCE_DIR}>")

# Ninja tracks the per-translation-unit includes. Generated headers also need
# explicit edges for the first build, before any dependency records exist.
set_property(SOURCE pipeline/scene.cpp pipeline/scene_passes.cpp APPEND PROPERTY
    OBJECT_DEPENDS "${CMAKE_CURRENT_BINARY_DIR}/shader.hpp")

if(APPLE)
    set_target_properties(render PROPERTIES OBJCXX_STANDARD 17 OBJCXX_STANDARD_REQUIRED YES)
    target_compile_options(render PRIVATE "$<$<COMPILE_LANGUAGE:OBJCXX>:-fobjc-arc>")
    target_link_libraries(render PRIVATE "-framework Metal" "-framework Foundation" "-framework QuartzCore")
    target_link_libraries(render PRIVATE "-framework VideoToolbox" "-framework CoreMedia" "-framework CoreVideo")
elseif(WIN32)
    if(NOT TARGET Diligent-GraphicsEngineD3D12-static)
        message(FATAL_ERROR "Install MSVC x64, C++ ATL and Windows SDK with DX12 headers")
    endif()
    include(cmake/dxgi.cmake)
    target_precompile_headers(Diligent-GraphicsEngineD3D12-static PRIVATE "${dx_dir}/include/pch.h")
    target_precompile_headers(render PRIVATE <algorithm> <array> <chrono> <filesystem> <fstream>
        <functional> <map> <memory> <sstream> <string> <vector>
        <Graphics/GraphicsEngine/interface/DeviceContext.h> <Graphics/GraphicsEngine/interface/RenderDevice.h>)
    target_sources(render PRIVATE platform/utf8.manifest)
    target_link_libraries(render PRIVATE
        Diligent-GraphicsEngineD3D12-static
        ws2_32 user32 shell32 imm32 gdi32 pdh dxgi d3d12 dxguid winmm mfplat mfuuid ole32 oleaut32 delayimp)
    target_link_options(render PRIVATE "/DELAYLOAD:mfplat.dll")
    get_filename_component(sdk_bin "${CMAKE_RC_COMPILER}" DIRECTORY)
    find_file(DXC_RUNTIME dxcompiler.dll HINTS "${sdk_bin}" ENV PATH REQUIRED)
    get_filename_component(dxc_dir "${DXC_RUNTIME}" DIRECTORY)
    foreach(lib IN ITEMS dxcompiler dxil)
        set(staged_dll "${CMAKE_CURRENT_BINARY_DIR}/$<CONFIG>/${lib}.dll")
        if(NOT CMAKE_CONFIGURATION_TYPES)
            set(staged_dll "${CMAKE_CURRENT_BINARY_DIR}/${lib}.dll")
        endif()
        add_custom_command(OUTPUT "${staged_dll}"
            COMMAND ${CMAKE_COMMAND} -E copy_if_different "${dxc_dir}/${lib}.dll" "${staged_dll}"
            DEPENDS "${dxc_dir}/${lib}.dll" VERBATIM)
        list(APPEND staged_dlls "${staged_dll}")
    endforeach()
    add_custom_target(RenderDxc DEPENDS ${staged_dlls})
    add_dependencies(render RenderDxc)
    target_compile_options(render PRIVATE /utf-8)
    target_compile_definitions(render PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN UNICODE _UNICODE)
elseif(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    find_package(Vulkan REQUIRED)
    find_path(NVENC_HEADERS ffnvcodec/nvEncodeAPI.h REQUIRED)
    target_include_directories(render SYSTEM PRIVATE "${NVENC_HEADERS}")
    target_link_libraries(render PRIVATE ${CMAKE_DL_LIBS})
    target_compile_options(Diligent-GraphicsEngineVk-static PRIVATE -UVK_USE_PLATFORM_XLIB_KHR)
    # Resolve the system Vulkan loader at runtime through Volk. Even without
    # libvulkan.so.1 we can emit a precise diagnostic to the launcher's stderr.
    target_link_libraries(render PRIVATE Diligent-GraphicsEngineVk-static Vulkan::Headers rt pthread)
    if(RENDER_ENABLE_STANDALONE_UI)
        find_package(PkgConfig REQUIRED)
        pkg_check_modules(XCB REQUIRED IMPORTED_TARGET xcb)
        target_link_libraries(render PRIVATE PkgConfig::XCB)
    endif()
    set_target_properties(render PROPERTIES BUILD_WITH_INSTALL_RPATH ON INSTALL_RPATH "$ORIGIN")
    find_program(llvm_linker ld.lld NO_CACHE)
    if(llvm_linker AND CMAKE_CXX_COMPILER_ID STREQUAL "Clang")
        target_link_options(render PRIVATE "-fuse-ld=${llvm_linker}")
    endif()
endif()

set_property(TARGET render PROPERTY COMPILE_WARNING_AS_ERROR ON)

if(BUILD_TESTING)
    enable_testing()
    add_executable(render_prop_tests tests/prop_snapshot.cpp core/props.cpp core/prop_rpc.cpp core/props_mjcf.cpp)
    target_include_directories(render_prop_tests PRIVATE core ../common)
    target_compile_features(render_prop_tests PRIVATE cxx_std_17)
    set_property(TARGET render_prop_tests PROPERTY COMPILE_WARNING_AS_ERROR ON)
    add_test(NAME render_prop_snapshot COMMAND render_prop_tests
        "${SIMMASTER_REPO_ROOT}/assets/arenas/rmuc2027_7v7/physics/props.xml")
    add_executable(render_frame_tests tests/frame_decoder.cpp ipc/payload.cpp ipc/session_settings.cpp core/props.cpp core/prop_rpc.cpp)
    target_include_directories(render_frame_tests PRIVATE . core ipc ../common)
    target_compile_features(render_frame_tests PRIVATE cxx_std_17)
    set_property(TARGET render_frame_tests PROPERTY COMPILE_WARNING_AS_ERROR ON)
    add_test(NAME render_frame_decoder COMMAND render_frame_tests "${SIMMASTER_REPO_ROOT}/assets")
    add_executable(render_pending_tests tests/pending_frame.cpp)
    target_include_directories(render_pending_tests PRIVATE . core ipc)
    target_compile_features(render_pending_tests PRIVATE cxx_std_17)
    set_property(TARGET render_pending_tests PROPERTY COMPILE_WARNING_AS_ERROR ON)
    add_test(NAME render_pending_frame COMMAND render_pending_tests)
    add_executable(render_camera_tests tests/camera_pacer.cpp)
    target_include_directories(render_camera_tests PRIVATE ipc)
    target_compile_features(render_camera_tests PRIVATE cxx_std_17)
    set_property(TARGET render_camera_tests PROPERTY COMPILE_WARNING_AS_ERROR ON)
    add_test(NAME render_camera_pacer COMMAND render_camera_tests)

    add_executable(render_core_tests tests/core_units.cpp core/props.cpp core/prop_rpc.cpp)
    target_include_directories(render_core_tests PRIVATE . core ipc ../common)
    target_compile_features(render_core_tests PRIVATE cxx_std_17)
    set_property(TARGET render_core_tests PROPERTY COMPILE_WARNING_AS_ERROR ON)
    add_test(NAME render_core_units COMMAND render_core_tests)

    add_executable(render_pixel_tests tests/pixel_simd.cpp)
    target_include_directories(render_pixel_tests PRIVATE . core ipc)
    target_compile_features(render_pixel_tests PRIVATE cxx_std_17)
    set_property(TARGET render_pixel_tests PROPERTY COMPILE_WARNING_AS_ERROR ON)
    add_test(NAME render_pixel_simd COMMAND render_pixel_tests)

    if(WIN32)
        set(ipc_test_platform platform/win.cpp)
    elseif(CMAKE_SYSTEM_NAME STREQUAL "Linux")
        set(ipc_test_platform platform/posix.cpp platform/linux.cpp)
    elseif(APPLE)
        set(ipc_test_platform platform/posix.cpp platform/macos.cpp)
    endif()
    add_executable(render_ipc_tests tests/ipc_concurrency.cpp
        ipc/rpc.cpp video/stream.cpp core/logger.cpp platform/common.cpp ${ipc_test_platform})
    add_dependencies(render_ipc_tests RenderVersion)
    target_include_directories(render_ipc_tests PRIVATE . core ipc ../common "${CMAKE_CURRENT_BINARY_DIR}")
    target_compile_features(render_ipc_tests PRIVATE cxx_std_17)
    target_compile_definitions(render_ipc_tests PRIVATE RENDER_OS="${CMAKE_SYSTEM_NAME}")
    if(WIN32)
        target_compile_options(render_ipc_tests PRIVATE /utf-8)
        target_compile_definitions(render_ipc_tests PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN UNICODE _UNICODE)
        target_link_libraries(render_ipc_tests PRIVATE ws2_32 winmm shell32)
    elseif(CMAKE_SYSTEM_NAME STREQUAL "Linux")
        target_link_libraries(render_ipc_tests PRIVATE rt pthread)
    endif()
    set_property(TARGET render_ipc_tests PROPERTY COMPILE_WARNING_AS_ERROR ON)
    add_test(NAME render_ipc_concurrency COMMAND render_ipc_tests)

    add_custom_target(render_tests
        COMMAND "${CMAKE_CTEST_COMMAND}" --output-on-failure --no-tests=error -R "^render_" -C "$<CONFIG>"
        DEPENDS render_prop_tests render_frame_tests render_pending_tests render_camera_tests
                render_core_tests render_pixel_tests render_ipc_tests
        WORKING_DIRECTORY "${CMAKE_CURRENT_BINARY_DIR}"
        VERBATIM USES_TERMINAL)
endif()
