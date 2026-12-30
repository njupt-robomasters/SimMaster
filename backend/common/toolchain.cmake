if(MSVC AND CMAKE_GENERATOR STREQUAL "Ninja" AND CMAKE_CL_SHOWINCLUDES_PREFIX MATCHES "[^ -~]")
    # CMake's AUTO decoding can convert UTF-8 /showIncludes through the system
    # codepage. Ninja compares raw bytes. A mismatch silently loses all header deps.
    set(probe_dir "${CMAKE_CURRENT_BINARY_DIR}/CMakeFiles/SimMasterIncludes")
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
