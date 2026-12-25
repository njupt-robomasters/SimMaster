# Adapt the pinned backend in the build tree. Fail configuration on upstream drift.
set(dx_target Diligent-GraphicsEngineD3D12-static)
set(dx_dir "${diligentcore_SOURCE_DIR}/Graphics/GraphicsEngineD3D12")
set(generated_dx "${CMAKE_CURRENT_BINARY_DIR}/dxgi/base")
function(substitute old new)
    string(FIND "${source}" "${old}" position)
    if(position LESS 0)
        message(FATAL_ERROR "Diligent DXGI integration needs review: ${old}")
    endif()
    string(REPLACE "${old}" "${new}" updated "${source}")
    set(source "${updated}" PARENT_SCOPE)
endfunction()
file(READ "${dx_dir}/../GraphicsEngineD3DBase/include/SwapChainD3DBase.hpp" source)
# Leave Diligent's RTV accessor and Present implementation intact. The latter
# transitions to PRESENT, flushes, waits once, then calls Present(interval, 0).
substitute("namespace Diligent\n{" [=[namespace SimRenderDXGI {
    extern thread_local DXGI_SWAP_EFFECT effect;
    DWORD WaitForSlot(HANDLE handle);
}
namespace Diligent
{]=])
substitute("m_MaxFrameLatency  {SCDesc.BufferCount}" "m_MaxFrameLatency  {2}")
substitute("swapChainDesc.SwapEffect = DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL;"
           "swapChainDesc.SwapEffect = SimRenderDXGI::effect;")
substitute("swapChainDesc.Scaling     = DXGI_SCALING_NONE;"
           "swapChainDesc.Scaling     = DXGI_SCALING_STRETCH;")
substitute("swapChainDesc.AlphaMode = DXGI_ALPHA_MODE_UNSPECIFIED; //  Transparency behavior is not specified"
           "swapChainDesc.AlphaMode = DXGI_ALPHA_MODE_IGNORE;")
substitute("swapChainDesc.Flags = DXGI_SWAP_CHAIN_FLAG_ALLOW_MODE_SWITCH;"
           "swapChainDesc.Flags = m_FSDesc.Fullscreen ? DXGI_SWAP_CHAIN_FLAG_ALLOW_MODE_SWITCH : 0;")
substitute("pSwapChain2->SetMaximumFrameLatency(m_MaxFrameLatency);"
           [=[CHECK_D3D_RESULT_THROW(pSwapChain2->SetMaximumFrameLatency(m_MaxFrameLatency), "Cannot set frame latency");]=])
# ResizeBuffers keeps the same chain and handle. Full recreation owns a fresh one.
substitute("~SwapChainD3DBase()\n    {" [=[void CloseFrameHandle()
    {
        if (m_FrameLatencyWaitableObject)
            CloseHandle(m_FrameLatencyWaitableObject);
        m_FrameLatencyWaitableObject = NULL;
    }

    ~SwapChainD3DBase()
    {
        CloseFrameHandle();]=])
substitute("if ((swapChainDesc.Flags & DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT)"
           "CloseFrameHandle();\n        if ((swapChainDesc.Flags & DXGI_SWAP_CHAIN_FLAG_FRAME_LATENCY_WAITABLE_OBJECT)")
substitute([=[auto Res = WaitForSingleObjectEx(m_FrameLatencyWaitableObject,
                                             500, // 0.5 second timeout (shouldn't ever occur)
                                             true);]=] "auto Res = SimRenderDXGI::WaitForSlot(m_FrameLatencyWaitableObject);")
substitute("LOG_ERROR_MESSAGE(ErrorMsg," "LOG_ERROR_AND_THROW(ErrorMsg,")
file(CONFIGURE OUTPUT "${generated_dx}/SwapChainD3DBase.hpp" CONTENT "${source}" @ONLY)
target_include_directories(${dx_target} BEFORE PRIVATE "${generated_dx}")
