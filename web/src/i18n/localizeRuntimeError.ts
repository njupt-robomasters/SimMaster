/**
 * Runtime error & keybind localization helpers for SimMaster.
 * Converts raw English WebGPU / WebGL / WebSocket / native engine / updater / ZIP / crypto
 * exceptions into concise, objective Chinese while preserving already-localized Chinese text.
 */

const CJK_CHAR_RE = /[\u4e00-\u9fff]/;

const ERROR_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // Identity, PEM & Cryptography
  [/PLAYER_IDENTITY_REQUIRED/i, '请先创建或导入选手身份'],
  [/encrypted.*(?:private\s+key|pkcs#?8|pem)/i, '仅支持未加密的 PKCS#8 私钥，请导入标准私钥文件'],
  [/public\s+key.*(?:pem|pkcs|private)|begin\s+public\s+key/i, '检测到公钥内容，请导入本机私钥文件或文本'],
  [/invalid\s+pem|missing.*private\s+key|begin\/end\s+private\s+key/i, '私钥格式无效，请检查 PEM 内容是否完整'],
  [/asn\.?1|pkcs#?8|\bder\b/i, '密钥编码无效，请确认私钥文件完整且未损坏'],
  [/webcrypto|subtle|signature|importkey|decrypt|crypto/i, '密钥校验失败，请检查身份密钥是否有效'],

  // Updater, Checksum, File System & ZIP Packages
  [/sha-?256|checksum|hash\s+mismatch|digest\s+mismatch|integrity/i, '文件完整性校验失败，请重新下载后重试'],
  [/not\s+writable|read-?only|eacces|eperm|access\s+is\s+denied/i, '目标目录不可写，请检查目录权限或手动安装'],
  [/enospc|no\s+space\s+left|disk\s+full/i, '磁盘空间不足，请清理空间后重试'],
  [/invalid\s+zip|corrupt.*zip|end\s+of\s+central\s+directory|unzip|extract/i, '压缩包格式无效或已损坏，请检查文件后重试'],
  [/robot\.json|asset\s+manifest|manifest.*(?:invalid|missing|corrupt)/i, '配置清单缺失或格式无效，请检查资源包'],

  // Rendering Backends (WebGPU / WebGL / Render)
  [/webgpu|gpudevice|requestadapter|adapter.*null|device\s+lost/i, 'WebGPU 渲染初始化失败，请切换至 WebGL2 或检查显卡驱动'],
  [/webgl2?|context\s+lost|shader|glsl|wgsl/i, '图形渲染上下文异常，请刷新页面或检查显卡驱动'],
  [/\brender\.exe\b|shared\s+memory|\bshm\b|d3d12|vulkan/i, '光追渲染器不可用或初始化失败，请检查桌面端状态'],

  // MCU, QEMU, OpenOCD, Firmware & Sensors
  [/openocd|\bgdb\b/i, '调试服务连接失败，请检查端口占用与桌面端状态'],
  [/qemu|\bmcu\b|\bhil\b/i, '单片机仿真引擎异常，请确认桌面端正常运行后重试'],
  [/firmware|invalid\s+elf|elf32|\belf\b/i, '固件加载失败，请确认固件文件完整且与板卡型号匹配'],
  [/pkexec\s+must\s+be\s+setuid\s+root/i, '系统提权受限（pkexec 无法以 setuid root 运行），请退出受限沙箱或重启桌面端后重试'],
  [/request\s+dismissed|authentication\s+dismissed/i, '已取消系统权限授权'],
  [/no\s+authentication\s+agent|not\s+authorized|\bpkexec\b/i, '系统权限授权失败，请确认桌面认证代理可用后重试'],
  [/sudo:.*password\s+is\s+required/i, '需要管理员权限，请在桌面图形会话中通过 pkexec 授权挂载'],
  [/duplicate\s+serial\s+symlink/i, '多个 USB 串口不能使用相同的 Linux 固定软链'],
  [/invalid\s+linux\s+symlink/i, '软链路径仅支持 /dev/ 下的字母、数字、点、横线或下划线'],
  [/invalid\s+usb\s+vid:pid/i, 'VID:PID 格式需为 4 位十六进制，如 0483:5740'],
  [/invalid\s+usb\s+identity/i, 'USB 设备名称或序列号仅支持 63 位以内可见 ASCII 字符'],
  [/mid-?360 requires a paired lan peer/i, '目标主机 IP 未配对且不属于本机地址；本机虚拟雷达请同时填写雷达 IP 与主机 IP，或留空使用回环地址'],
  [/virtual host ip conflicts with an active lan subnet/i, '虚拟主机 IP 与当前物理网卡网段冲突，请更换为未占用的网段或先完成配对'],
  [/only loopback lidar targets are allowed/i, '当前模式仅允许使用回环地址（127.x.x.x）'],
  [/cannot bind non-local source ip for paired lan peer/i, '向已配对局域网主机发送时，雷达 IP 必须为空或本机已有地址'],
  [/virtual ip pair requires local interface addresses/i, '虚拟雷达 IP 尚未绑定到本机网卡，当前已禁用自动配置'],
  [/virtual source ip is not assigned on a local interface/i, '虚拟雷达 IP 尚未绑定到本机网卡，请先配置本机地址或留空使用默认回环'],
  [/invalid lidar (?:source|target|destination) (?:ip|address|host)|make_address_v4/i, '雷达或主机 IP 格式无效，请输入有效的 IPv4 单播地址或留空使用默认值'],
  [/ip command not found|cannot query.*network/i, '无法查询或配置本机网络接口，请确认系统已安装 iproute2 工具'],
  [/wsl|usbip|usb\/ip|mid-?360|hikvision|u3v|uvc/i, '本地传感器桥接异常，请检查桌面端与环境配置'],

  // Native Engine JSON / Protocol Schema
  [/\bjson\.exception(?:\.[a-z_]+)?(?:\.\d+)?\b/i, '引擎配置或协议版本不匹配，请重新构建或升级本地引擎'],

  // Network, WebSocket, Fetch, Room & Permissions
  [/econnrefused|connection\s+refused/i, '无法连接到目标服务，请确认服务已启动'],
  [/econnreset|connection\s+reset/i, '网络连接被重置，请稍后重试'],
  [/failed\s+to\s+fetch|networkerror|network\s+request\s+failed|err_network|err_internet_disconnected/i, '网络请求失败，请检查网络连接后重试'],
  [/timeout|timed\s+out|etimedout|aborterror|aborted/i, '请求超时，请检查网络或服务状态后重试'],
  [/disconnected|websocket|socket.*closed|connection\s+closed|not\s+connected/i, '连接已断开，请重新连接后重试'],
  [/direct_control_disabled/i, '该房间已关闭游戏直控'],
  [/invalid\s+room\s+code|room\s+not\s+found/i, '房间不存在或房间号无效'],
  [/wrong\s+password|invalid\s+password|unauthorized|(?<![.\w])(?:401|403)(?![.\w])/i, '校验失败或访问权限不足'],
  [/seat.*occupied|already\s+taken/i, '目标席位已被占用'],
  [/notallowederror|permission\s+denied|clipboard/i, '当前环境未授予操作权限，请检查浏览器或系统权限'],
  [/not\s+found|enoent|(?<![.\w])404(?![.\w])/i, '未找到请求的资源或文件'],
  [/too\s+many\s+requests|rate\s+limit|(?<![.\w])429(?![.\w])/i, '操作过于频繁，请稍后重试'],
  [/internal\s+server\s+error|bad\s+gateway|service\s+unavailable|(?<![.\w])50[0234](?![.\w])/i, '服务端暂时不可用，请稍后重试'],
];

const KEYBIND_ACTION_LABELS_ZH: Readonly<Record<string, string>> = {
  moveForward: '前进',
  moveBackward: '后退',
  moveLeft: '左移',
  moveRight: '右移',
  spinTop: '逆时针小陀螺',
  spinTopCcw: '逆时针小陀螺',
  spinTopCw: '顺时针小陀螺',
  jump: '跳跃',
  crouchFold: '折叠',
  fold: '折叠',
  unfold: '展开',
  legLow: '低腿姿',
  legMiddle: '中腿姿',
  legHigh: '高腿姿',
  superCap: '超级电容加速',
  powerRuneInteract: '开启能量机关',
  quickBuyAmmo: '弹丸补给',
  quickBuyHp: '远程兑换',
  quickRespawn: '快捷买活',
  uprightRobot: '一键扶正',
  toggleCursor: '切换鼠标捕获',
  openSettings: '菜单 / 设置',
  openOscilloscope: '实时示波器',
  openVt13: 'VT13 遥控器',
  playerSettings: '选手设置面板',
  confirmAction: '确认操作',
  cancelAction: '取消操作',
};

function extractRawErrorMessage(err: unknown): string {
  if (typeof err === 'string') return err.trim();
  if (err instanceof Error) return (err.message || '').trim();
  if (err && typeof err === 'object' && 'message' in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === 'string') return msg.trim();
  }
  if (err === null || err === undefined) return '';
  return String(err).trim();
}

/**
 * Localizes raw runtime errors into concise, objective Chinese.
 * Preserves messages that already contain Chinese characters unchanged.
 */
export function localizeRuntimeError(
  err: unknown,
  fallbackZh = '操作失败，请稍后重试',
): string {
  const raw = extractRawErrorMessage(err);
  if (!raw) return fallbackZh;
  if (CJK_CHAR_RE.test(raw)) return raw;

  for (const [pattern, localized] of ERROR_PATTERNS) {
    if (pattern.test(raw)) {
      return localized;
    }
  }
  return fallbackZh;
}

/**
 * Formats a `NativeKeyBindingsConfig` action key into a human-readable Chinese label
 * so keybind conflict / swap toasts never expose raw camelCase identifiers.
 */
export function formatKeybindActionLabelZh(action: string): string {
  const trimmed = typeof action === 'string' ? action.trim() : '';
  if (!trimmed) return '该按键功能';
  const mapped = KEYBIND_ACTION_LABELS_ZH[trimmed];
  if (mapped) return mapped;
  if (CJK_CHAR_RE.test(trimmed)) return trimmed;
  return '该按键功能';
}
