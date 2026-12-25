# Only the optional command-line tool and C API consume the SPIRV-Cross Git
# revision. Avoid a full submodule dirty scan on mounted filesystems. Scope
# this to its project so Diligent and FetchContent can still use Git.
if(NOT SPIRV_CROSS_CLI AND NOT SPIRV_CROSS_SHARED AND NOT SPIRV_CROSS_ENABLE_C_API)
    set(CMAKE_DISABLE_FIND_PACKAGE_Git TRUE)
    set(GIT_FOUND FALSE)
endif()
