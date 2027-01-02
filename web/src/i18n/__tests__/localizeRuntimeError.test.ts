import { describe, expect, it } from 'vitest';
import { BUILTIN_FALLBACK_ZH } from '@/i18n';
import { formatKeybindActionLabelZh, localizeRuntimeError } from '../localizeRuntimeError';

describe('localizeRuntimeError', () => {
  it('localizes nlohmann::json exceptions cleanly instead of misclassifying .403/.401/.404 as HTTP status codes', () => {
    const expected = '引擎配置或协议版本不匹配，请重新构建或升级本地引擎';

    expect(localizeRuntimeError("[json.exception.out_of_range.403] key '' not found")).toBe(expected);
    expect(localizeRuntimeError(new Error("[json.exception.out_of_range.403] key '' not found"))).toBe(expected);
    expect(localizeRuntimeError('[json.exception.out_of_range.401] array index 3 is out of range')).toBe(expected);
    expect(localizeRuntimeError('[json.exception.out_of_range.404] unresolved reference token')).toBe(expected);
    expect(localizeRuntimeError('[json.exception.parse_error.101] parse error at line 1')).toBe(expected);
    expect(localizeRuntimeError('[json.exception.type_error.302] type must be object, but is null')).toBe(expected);
  });

  it('does not treat dot-delimited library error codes as HTTP 401/403/404 status codes', () => {
    expect(localizeRuntimeError('engine.protocol.403: schema mismatch', '默认错误')).toBe('默认错误');
    expect(localizeRuntimeError('engine.protocol.401: invalid frame', '默认错误')).toBe('默认错误');
    expect(localizeRuntimeError('engine.protocol.404: unknown id', '默认错误')).toBe('默认错误');
  });

  it('still matches real HTTP 401/403/404/429/5xx errors accurately', () => {
    expect(localizeRuntimeError('HTTP 403 Forbidden')).toBe('校验失败或访问权限不足');
    expect(localizeRuntimeError(new Error('Request failed with status code 403'))).toBe('校验失败或访问权限不足');
    expect(localizeRuntimeError('HTTP 401 Unauthorized')).toBe('校验失败或访问权限不足');
    expect(localizeRuntimeError('Error (401)')).toBe('校验失败或访问权限不足');
    expect(localizeRuntimeError('HTTP 404 Not Found')).toBe('未找到请求的资源或文件');
    expect(localizeRuntimeError('404')).toBe('未找到请求的资源或文件');
    expect(localizeRuntimeError('HTTP 429 Too Many Requests')).toBe('操作过于频繁，请稍后重试');
    expect(localizeRuntimeError('HTTP 502 Bad Gateway')).toBe('服务端暂时不可用，请稍后重试');
  });

  it('maps raw English runtime errors into concise Chinese while preserving Chinese messages unchanged', () => {
    expect(localizeRuntimeError('房间密码不正确')).toBe('房间密码不正确');
    expect(localizeRuntimeError(new Error('Failed to fetch'))).toContain('网络请求失败');
    expect(localizeRuntimeError(new Error('Request timed out after 5000ms'))).toContain('超时');
    expect(localizeRuntimeError(new Error('Directory is not writable (EACCES)'))).toContain('不可写');
    expect(localizeRuntimeError(new Error('SHA256 checksum mismatch'))).toContain('完整性校验失败');
    expect(localizeRuntimeError(new Error('WebSocket disconnected'))).toContain('连接已断开');
    expect(localizeRuntimeError(new Error('WebGPU requestAdapter returned null'))).toContain('WebGPU');
    expect(localizeRuntimeError(new Error('render.exe shared memory open failed'))).toContain('光追渲染器');
    expect(localizeRuntimeError(new Error('QEMU process exited unexpectedly'))).toContain('单片机仿真');
    expect(localizeRuntimeError(new Error('Invalid ELF32 firmware header'))).toContain('固件');
    expect(localizeRuntimeError(new Error('OpenOCD GDB port busy'))).toContain('调试服务');
    expect(localizeRuntimeError(new Error('pkexec must be setuid root'))).toContain('setuid root');
    expect(localizeRuntimeError(new Error('Error executing command as another user: Request dismissed'))).toBe(
      '已取消系统权限授权',
    );
    expect(localizeRuntimeError(new Error('sudo: a password is required'))).toContain('pkexec');
    expect(localizeRuntimeError(new Error('connect ECONNREFUSED 127.0.0.1:18080'))).toContain('无法连接');
    expect(localizeRuntimeError(new Error('Invalid PEM header'))).toContain('私钥格式无效');
    expect(localizeRuntimeError(new Error('404 Not Found'))).toContain('未找到');
    expect(localizeRuntimeError(new Error('Completely unknown opaque error xyz'))).toBe('操作失败，请稍后重试');
    expect(localizeRuntimeError(new Error('Opaque xyz'), '自定义兜底提示')).toBe('自定义兜底提示');
  });

  it('formats keybind actions into Chinese without leaking raw camelCase identifiers', () => {
    expect(formatKeybindActionLabelZh('moveForward')).toBe('前进');
    expect(formatKeybindActionLabelZh('spinTopCcw')).toBe('逆时针小陀螺');
    expect(formatKeybindActionLabelZh('spinTopCw')).toBe('顺时针小陀螺');
    expect(formatKeybindActionLabelZh('uprightRobot')).toBe('一键扶正');
    expect(formatKeybindActionLabelZh('openOscilloscope')).toBe('实时示波器');
    expect(formatKeybindActionLabelZh('unknownCamelCaseKey')).toBe('该按键功能');
    expect(formatKeybindActionLabelZh('unknownCamelCaseKey')).not.toContain('CamelCase');
  });

  it('excludes obsolete share-code keys from BUILTIN_FALLBACK_ZH', () => {
    expect(BUILTIN_FALLBACK_ZH['web.lease.subtitle']).not.toContain('算法外设');
    expect(BUILTIN_FALLBACK_ZH['web.lobby.importShareCode']).toBeUndefined();
    expect(BUILTIN_FALLBACK_ZH['web.lobby.shareCodePlaceholder']).toBeUndefined();
    expect(BUILTIN_FALLBACK_ZH['web.room.copyShareCode']).toBeUndefined();
  });
});
