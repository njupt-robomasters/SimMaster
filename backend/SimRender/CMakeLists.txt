cmake_minimum_required(VERSION 3.24)
project(SimRender LANGUAGES C CXX)
include(FetchContent)

if(MSVC AND CMAKE_GENERATOR STREQUAL "Ninja" AND CMAKE_CL_SHOWINCLUDES_PREFIX MATCHES "[^ -~]")
    # CMake's AUTO decoding can convert UTF-8 /showIncludes through the system
    # codepage. Ninja compares raw bytes. A mismatch silently loses all header deps.
    set(probe_dir "${CMAKE_CURRENT_BINARY_DIR}/CMakeFiles/SimRenderIncludes")
    file(MAKE_DIRECTORY "${probe_dir}")
    file(WRITE "${probe_dir}/probe.h" "\n")
    file(WRITE "${probe_dir}/probe.c" "#include \"probe.h\"\nint probe;\n")
    execute_process(COMMAND "${CMAKE_C_COMPILER}" /nologo /showIncludes /c probe.c
        WORKING_DIRECTORY "${probe_dir}" OUTPUT_VARIABLE includes ENCODING NONE COMMAND_ERROR_IS_FATAL ANY)
    if(includes MATCHES "\n([^\n]+: +)[A-Za-z]:")
        set(CMAKE_CL_SHOWINCLUDES_PREFIX "${CMAKE_MATCH_1}")
    endif()
elseif(CMAKE_SYSTEM_NAME STREQUAL "Linux" AND NOT DEFINED CMAKE_CXX_COMPILER_LAUNCHER)
    find_program(compiler_cache ccache NO_CACHE)
    if(compiler_cache)
        set(CMAKE_CXX_COMPILER_LAUNCHER "${compiler_cache}")
        message(STATUS "C++ compiler cache: ${compiler_cache}")
    endif()
endif()

foreach(component IN ITEMS OPENGL DIRECT3D11 WEBGPU ARCHIVER)
    set(DILIGENT_NO_${component} ON CACHE BOOL "Unused by SimRender")
endforeach()

if(WIN32)
    set(DILIGENT_NO_VULKAN ON CACHE BOOL "Use D3D12 on Windows")
elseif(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    set(DILIGENT_NO_METAL ON CACHE BOOL "Use Vulkan on Linux")
elseif(APPLE)
    set(DILIGENT_NO_VULKAN ON CACHE BOOL "Metal interface reserved on macOS")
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
if(NOT EXISTS "${_default_cache_root}/DiligentCore/CMakeLists.txt")
    get_filename_component(_sibling_cache_root "${SIMMASTER_REPO_ROOT}/../SimMaster/tools/cache" ABSOLUTE)
    if(EXISTS "${_sibling_cache_root}/DiligentCore/CMakeLists.txt")
        set(_default_cache_root "${_sibling_cache_root}")
    endif()
endif()
set(SIMRENDER_CACHE_ROOT "${_default_cache_root}" CACHE PATH "Portable source cache")

# Drop stale paths after moving dependencies out of the old simrender/ directory.
foreach(entry IN ITEMS FETCHCONTENT_SOURCE_DIR_DILIGENTCORE FETCHCONTENT_SOURCE_DIR_IMGUI SIMRENDER_HEADERS)
    if("${${entry}}" MATCHES "/tools/cache/simrender/" AND NOT EXISTS "${${entry}}")
        unset(${entry} CACHE)
    endif()
endforeach()
if(NOT EXISTS "${SIMRENDER_CACHE_ROOT}/DiligentCore" AND EXISTS "${SIMRENDER_CACHE_ROOT}/simrender/DiligentCore")
    message(STATUS "Move DiligentCore, headers and imgui-1.91.9b from tools/cache/simrender to tools/cache")
    set(SIMRENDER_CACHE_ROOT "${SIMRENDER_CACHE_ROOT}/simrender")
endif()

if(NOT DEFINED FETCHCONTENT_SOURCE_DIR_DILIGENTCORE)
    if(EXISTS "${SIMRENDER_CACHE_ROOT}/DiligentCore/CMakeLists.txt")
        set(FETCHCONTENT_SOURCE_DIR_DILIGENTCORE "${SIMRENDER_CACHE_ROOT}/DiligentCore" CACHE PATH "Cached DiligentCore")
    endif()
endif()
if(NOT DEFINED FETCHCONTENT_SOURCE_DIR_IMGUI)
    if(EXISTS "${SIMRENDER_CACHE_ROOT}/imgui-1.91.9b/imgui.cpp")
        set(FETCHCONTENT_SOURCE_DIR_IMGUI "${SIMRENDER_CACHE_ROOT}/imgui-1.91.9b" CACHE PATH "Cached Dear ImGui")
    endif()
endif()
if(NOT DEFINED FETCHCONTENT_SOURCE_DIR_MESHOPTIMIZER)
    if(EXISTS "${SIMRENDER_CACHE_ROOT}/meshoptimizer-0.22/src/vertexcodec.cpp")
        set(FETCHCONTENT_SOURCE_DIR_MESHOPTIMIZER "${SIMRENDER_CACHE_ROOT}/meshoptimizer-0.22" CACHE PATH "Cached meshoptimizer")
    elseif(EXISTS "${SIMRENDER_CACHE_ROOT}/meshoptimizer/src/vertexcodec.cpp")
        set(FETCHCONTENT_SOURCE_DIR_MESHOPTIMIZER "${SIMRENDER_CACHE_ROOT}/meshoptimizer" CACHE PATH "Cached meshoptimizer")
    endif()
endif()
if(NOT DEFINED FETCHCONTENT_SOURCE_DIR_LIBWEBP)
    if(EXISTS "${SIMRENDER_CACHE_ROOT}/libwebp-1.5.0/CMakeLists.txt")
        set(FETCHCONTENT_SOURCE_DIR_LIBWEBP "${SIMRENDER_CACHE_ROOT}/libwebp-1.5.0" CACHE PATH "Cached libwebp")
    elseif(EXISTS "${SIMRENDER_CACHE_ROOT}/libwebp/CMakeLists.txt")
        set(FETCHCONTENT_SOURCE_DIR_LIBWEBP "${SIMRENDER_CACHE_ROOT}/libwebp" CACHE PATH "Cached libwebp")
    endif()
endif()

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

FetchContent_Declare(imgui
    URL https://codeload.github.com/ocornut/imgui/tar.gz/v1.91.9b
    URL_HASH SHA256=8e1bbc76c71d74fef2fb85db7e7ca8eba13d6a86623c54992b60162db554ffdb)
FetchContent_MakeAvailable(imgui)

# Minimal EXT_meshopt_compression decoder (compiled without warning-as-error).
FetchContent_Declare(meshoptimizer
    URL https://codeload.github.com/zeux/meshoptimizer/tar.gz/v0.22
    URL_HASH SHA256=e296cf0685b6421f84bd8a44d0a3cca82a219500f11c793dfbb6087ec86bb1a3
    SOURCE_SUBDIR src)
FetchContent_MakeAvailable(meshoptimizer)
add_library(simrender_meshopt STATIC
    "${meshoptimizer_SOURCE_DIR}/src/vertexcodec.cpp"
    "${meshoptimizer_SOURCE_DIR}/src/vertexfilter.cpp"
    "${meshoptimizer_SOURCE_DIR}/src/indexcodec.cpp")
target_include_directories(simrender_meshopt PUBLIC "${meshoptimizer_SOURCE_DIR}/src")
target_compile_features(simrender_meshopt PRIVATE cxx_std_17)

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
if(EXISTS "${SIMRENDER_CACHE_ROOT}/headers/cgltf.h" AND EXISTS "${SIMRENDER_CACHE_ROOT}/headers/stb_image.h")
    set(SIMRENDER_HEADERS "${SIMRENDER_CACHE_ROOT}/headers" CACHE PATH "cgltf and stb_image headers")
else()
    set(SIMRENDER_HEADERS "${CMAKE_BINARY_DIR}/simrender-headers" CACHE PATH "cgltf and stb_image headers")
    file(MAKE_DIRECTORY "${SIMRENDER_HEADERS}")
    function(fetch_header file url sha)
        set(path "${SIMRENDER_HEADERS}/${file}")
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
    set(SIMRENDER_PLATFORM_SRC platform/win.cpp)
elseif(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    set(SIMRENDER_PLATFORM_SRC platform/linux.cpp platform/posix.cpp)
elseif(APPLE)
    set(SIMRENDER_PLATFORM_SRC platform/macos.cpp platform/posix.cpp)
endif()

find_package(Python3 REQUIRED COMPONENTS Interpreter)
file(GLOB shader_files CONFIGURE_DEPENDS shaders/*.hlsl shaders/*.hlsli)
add_custom_command(OUTPUT "${CMAKE_CURRENT_BINARY_DIR}/shader.hpp"
    COMMAND Python3::Interpreter "${CMAKE_CURRENT_SOURCE_DIR}/shaders/embed.py" "${CMAKE_CURRENT_BINARY_DIR}/shader.hpp"
    DEPENDS shaders/embed.py ${shader_files}
    VERBATIM)

set(render_schema "${CMAKE_CURRENT_SOURCE_DIR}/cmake/render_settings.json")
set(schema_embedder "${CMAKE_CURRENT_SOURCE_DIR}/cmake/embed_render_settings.py")
set(schema_header "${CMAKE_CURRENT_BINARY_DIR}/render_settings.hpp")
add_custom_command(OUTPUT "${schema_header}"
    COMMAND Python3::Interpreter "${schema_embedder}" "${render_schema}" "${schema_header}"
    DEPENDS "${render_schema}" "${schema_embedder}"
    VERBATIM)
set_property(SOURCE core/options.cpp APPEND PROPERTY OBJECT_DEPENDS "${schema_header}")

set(render_sources
    main.cpp
    assets/asset.cpp
    assets/asset_io.cpp
    assets/floor_print.cpp
    assets/resident.cpp
    assets/stickers.cpp
    core/logger.cpp
    core/options.cpp
    core/props.cpp
    core/props_mjcf.cpp
    ipc/hosted_session.cpp
    ipc/industrial.cpp
    ipc/payload.cpp
    ipc/rpc.cpp
    ipc/session_common.cpp
    ipc/telemetry.cpp
    pipeline/acceleration.cpp
    pipeline/bindings.cpp
    pipeline/frame.cpp
    pipeline/overlay.cpp
    pipeline/panel.cpp
    pipeline/prop_panel.cpp
    pipeline/reflection.cpp
    pipeline/scene.cpp
    pipeline/scene_passes.cpp
    pipeline/scene_robots.cpp
    pipeline/surface_noise.cpp
    platform/cache.cpp
    platform/common.cpp
    pipeline/shader_cache.cpp
    pipeline/targets.cpp
    pipeline/transforms.cpp)
add_executable(SimRender
    "${schema_header}"
    ${render_sources}
    "${CMAKE_CURRENT_BINARY_DIR}/shader.hpp"
    ${SIMRENDER_PLATFORM_SRC}
    ${imgui_SOURCE_DIR}/imgui.cpp
    ${imgui_SOURCE_DIR}/imgui_draw.cpp
    ${imgui_SOURCE_DIR}/imgui_widgets.cpp
    ${imgui_SOURCE_DIR}/imgui_tables.cpp)

set(version_generator "${CMAKE_CURRENT_SOURCE_DIR}/cmake/build_version.py")
add_custom_target(SimRenderVersion
    COMMAND Python3::Interpreter "${version_generator}" "${CMAKE_CURRENT_BINARY_DIR}/app_version.hpp"
    BYPRODUCTS "${CMAKE_CURRENT_BINARY_DIR}/app_version.hpp"
    VERBATIM)
add_dependencies(SimRender SimRenderVersion)
set_property(SOURCE core/logger.cpp APPEND PROPERTY OBJECT_DEPENDS "${CMAKE_CURRENT_BINARY_DIR}/app_version.hpp")
target_compile_features(SimRender PRIVATE cxx_std_17)
target_compile_definitions(SimRender PRIVATE SIMRENDER_OS="${CMAKE_SYSTEM_NAME}")
target_link_libraries(SimRender PRIVATE simrender_meshopt webpdecoder)
target_include_directories(SimRender PRIVATE
    core ipc assets pipeline
    "${CMAKE_CURRENT_SOURCE_DIR}"
    "${CMAKE_CURRENT_BINARY_DIR}"
    "${imgui_SOURCE_DIR}"
    "${libwebp_SOURCE_DIR}/src"
    "${SIMRENDER_HEADERS}"
    "${diligentcore_SOURCE_DIR}")

# Ninja tracks the per-translation-unit includes. Generated headers also need
# explicit edges for the first build, before any dependency records exist.
set_property(SOURCE pipeline/scene.cpp pipeline/scene_passes.cpp APPEND PROPERTY
    OBJECT_DEPENDS "${CMAKE_CURRENT_BINARY_DIR}/shader.hpp")

if(WIN32)
    if(NOT TARGET Diligent-GraphicsEngineD3D12-static)
        message(FATAL_ERROR "Install MSVC x64, C++ ATL and Windows SDK with DX12 headers")
    endif()
    include(cmake/dxgi.cmake)
    target_precompile_headers(Diligent-GraphicsEngineD3D12-static PRIVATE "${dx_dir}/include/pch.h")
    target_precompile_headers(SimRender PRIVATE <algorithm> <array> <chrono> <filesystem> <fstream>
        <functional> <map> <memory> <sstream> <string> <vector>
        <Graphics/GraphicsEngine/interface/DeviceContext.h> <Graphics/GraphicsEngine/interface/RenderDevice.h>)
    target_sources(SimRender PRIVATE platform/utf8.manifest)
    target_link_libraries(SimRender PRIVATE
        Diligent-GraphicsEngineD3D12-static
        ws2_32 user32 shell32 imm32 gdi32 pdh dxgi d3d12 dxguid)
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
    add_custom_target(SimRenderDxc DEPENDS ${staged_dlls})
    add_dependencies(SimRender SimRenderDxc)
    target_compile_options(SimRender PRIVATE /utf-8)
    target_compile_definitions(SimRender PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN UNICODE _UNICODE)
elseif(CMAKE_SYSTEM_NAME STREQUAL "Linux")
    find_package(Vulkan REQUIRED)
    find_package(PkgConfig REQUIRED)
    pkg_check_modules(XCB REQUIRED IMPORTED_TARGET xcb)
    target_compile_options(Diligent-GraphicsEngineVk-static PRIVATE -UVK_USE_PLATFORM_XLIB_KHR)
    target_link_libraries(SimRender PRIVATE Diligent-GraphicsEngineVk-static Vulkan::Vulkan PkgConfig::XCB rt pthread)
    find_program(llvm_linker ld.lld NO_CACHE)
    if(llvm_linker AND CMAKE_CXX_COMPILER_ID STREQUAL "Clang")
        target_link_options(SimRender PRIVATE "-fuse-ld=${llvm_linker}")
    endif()
endif()

# Deterministic motion checks independent of GPU and display availability.
if(EXISTS "${SIMMASTER_REPO_ROOT}/tests/SimRender.Tests/props_motion.cpp")
    add_executable(PropMotionTests EXCLUDE_FROM_ALL
        "${SIMMASTER_REPO_ROOT}/tests/SimRender.Tests/props_motion.cpp" core/props.cpp core/props_mjcf.cpp)
    target_include_directories(PropMotionTests PRIVATE core)
    target_compile_features(PropMotionTests PRIVATE cxx_std_17)
endif()

# Native top-level SimMaster launcher stub (~20 KB, zero %TEMP% extraction).
if(EXISTS "${SIMMASTER_REPO_ROOT}/src/SimMaster.Launcher/main_win.cpp")
    if(WIN32)
        add_executable(SimMasterLauncher WIN32
            "${SIMMASTER_REPO_ROOT}/src/SimMaster.Launcher/main_win.cpp"
            "${SIMMASTER_REPO_ROOT}/src/SimMaster.Launcher/SimMaster.rc")
        target_compile_options(SimMasterLauncher PRIVATE /utf-8)
        target_link_options(SimMasterLauncher PRIVATE /MANIFEST:NO)
        target_compile_definitions(SimMasterLauncher PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN UNICODE _UNICODE)
        target_link_libraries(SimMasterLauncher PRIVATE user32 shell32)
        set_target_properties(SimMasterLauncher PROPERTIES OUTPUT_NAME "SimMaster")
    else()
        add_executable(SimMasterLauncher
            "${SIMMASTER_REPO_ROOT}/src/SimMaster.Launcher/main_unix.cpp")
        target_link_libraries(SimMasterLauncher PRIVATE ${CMAKE_DL_LIBS})
        set_target_properties(SimMasterLauncher PROPERTIES OUTPUT_NAME "SimMaster")
    endif()
    target_compile_features(SimMasterLauncher PRIVATE cxx_std_17)
    # The debugger has its own CLI and shares hostfxr with the application.
    if(WIN32)
        add_executable(SimMasterOpenOcd "${SIMMASTER_REPO_ROOT}/src/SimMaster.Launcher/main_win.cpp")
        target_compile_options(SimMasterOpenOcd PRIVATE /utf-8)
        target_compile_definitions(SimMasterOpenOcd PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN UNICODE _UNICODE)
        target_link_libraries(SimMasterOpenOcd PRIVATE user32 shell32)
    else()
        add_executable(SimMasterOpenOcd "${SIMMASTER_REPO_ROOT}/src/SimMaster.Launcher/main_unix.cpp")
        target_link_libraries(SimMasterOpenOcd PRIVATE ${CMAKE_DL_LIBS})
    endif()
    target_compile_definitions(SimMasterOpenOcd PRIVATE SIMMASTER_OPENOCD)
    target_compile_features(SimMasterOpenOcd PRIVATE cxx_std_17)
    set_target_properties(SimMasterOpenOcd PROPERTIES OUTPUT_NAME "simmaster-openocd")
endif()

if(CMAKE_SYSTEM_NAME STREQUAL "Linux" AND EXISTS "${SIMMASTER_REPO_ROOT}/src/SimMaster.Core/Platform/child_linux.cpp")
    add_executable(sim-child "${SIMMASTER_REPO_ROOT}/src/SimMaster.Core/Platform/child_linux.cpp")
    target_compile_features(sim-child PRIVATE cxx_std_17)
    if(TARGET SimMasterLauncher)
        add_dependencies(SimMasterLauncher sim-child)
    endif()
    if(TARGET SimMasterOpenOcd)
        add_dependencies(SimMasterOpenOcd sim-child)
    endif()
endif()
foreach(target IN ITEMS SimRender PropMotionTests SimMasterLauncher SimMasterOpenOcd sim-child)
    if(TARGET ${target})
        set_property(TARGET ${target} PROPERTY COMPILE_WARNING_AS_ERROR ON)
    endif()
endforeach()
