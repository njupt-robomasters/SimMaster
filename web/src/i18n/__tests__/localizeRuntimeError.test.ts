import { describe, expect, it } from 'vitest';
import { localizeRuntimeError } from '../localizeRuntimeError';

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
});
