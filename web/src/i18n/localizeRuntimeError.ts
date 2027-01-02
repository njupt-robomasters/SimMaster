/**
 * Bilingual runtime error & keybind localization helpers for SimMaster.
 * Converts raw WebGPU / WebGL / WebSocket / native engine / updater / ZIP / crypto
 * exceptions into concise, objective zh-CN or en-US messages.
 */

import {
  getActiveRuntimeLanguage,
  resolveLanguagePreference,
  type LanguagePreference,
  type SupportedLanguage,
} from './I18nProvider';

const CJK_CHAR_RE = /[\u4e00-\u9fff]/;

export type BilingualFallback = string | { readonly zh: string; readonly en: string };

interface ErrorPatternEntry {
  readonly pattern: RegExp;
  readonly zh: string;
  readonly en: string;
}

const ERROR_PATTERNS: readonly ErrorPatternEntry[] = [
  // Identity, PEM & Cryptography
  {
    pattern: /PLAYER_IDENTITY_REQUIRED/i,
    zh: '请先创建或导入选手身份',
    en: 'Create or import a player identity first',
  },
  {
    pattern: /encrypted.*(?:private\s+key|pkcs#?8|pem)|仅支持未加密的\s*PKCS#8/i,
    zh: '仅支持未加密的 PKCS#8 私钥，请导入标准私钥文件',
    en: 'Only unencrypted PKCS#8 private keys are supported. Import a standard PRIVATE KEY PEM file.',
  },
  {
    pattern: /public\s+key.*(?:pem|pkcs|private)|begin\s+public\s+key|检测到公钥/i,
    zh: '检测到公钥内容，请导入本机私钥文件或文本',
    en: 'Public key detected. Import your private key (PRIVATE KEY) instead.',
  },
  {
    pattern: /invalid\s+pem|missing.*private\s+key|begin\/end\s+private\s+key|无效的\s*PKCS#8\s*PEM|缺少\s*SimMaster\s*身份备份标识|须包含一份完整的\s*PKCS#8/i,
    zh: '私钥格式无效，请检查 PEM 内容是否完整',
    en: 'Invalid private key format. Verify the PKCS#8 PEM block is complete.',
  },
  {
    pattern: /昵称须为|备份中的昵称缺失/i,
    zh: '昵称须为 1–32 个字符，不能包含换行或控制字符',
    en: 'Display name must be 1–32 characters without line breaks or control characters.',
  },
  {
    pattern: /备份中的\s*UID|身份\s*UID\s*格式无效/i,
    zh: '备份中的 UID 须为 12 位数字，格式为 XXXX-XXXX-XXXX',
    en: 'Identity UID must be 12 digits in XXXX-XXXX-XXXX format.',
  },
  {
    pattern: /asn\.?1|pkcs#?8|\bder\b|密钥.*(?:不完整|无效|超出范围)/i,
    zh: '密钥编码无效，请确认私钥文件完整且未损坏',
    en: 'Invalid key encoding. Verify the private key file is intact.',
  },
  {
    pattern: /webcrypto|subtle|signature|importkey|decrypt|crypto|密钥校验失败/i,
    zh: '密钥校验失败，请检查身份密钥是否有效',
    en: 'Key verification failed. Check that the identity key is valid.',
  },

  // Updater, Checksum, File System & ZIP Packages
  {
    pattern: /sha-?256|checksum|hash\s+mismatch|digest\s+mismatch|integrity/i,
    zh: '文件完整性校验失败，请重新下载后重试',
    en: 'File integrity check failed. Download again and retry.',
  },
  {
    pattern: /not\s+writable|read-?only|eacces|eperm|access\s+is\s+denied/i,
    zh: '目标目录不可写，请检查目录权限或手动安装',
    en: 'Target folder is not writable. Check permissions or install manually.',
  },
  {
    pattern: /enospc|no\s+space\s+left|disk\s+full/i,
    zh: '磁盘空间不足，请清理空间后重试',
    en: 'Insufficient disk space. Free up space and retry.',
  },
  {
    pattern: /invalid\s+zip|corrupt.*zip|end\s+of\s+central\s+directory|unzip|extract/i,
    zh: '压缩包格式无效或已损坏，请检查文件后重试',
    en: 'Invalid or corrupted archive. Check the file and retry.',
  },
  {
    pattern: /robot\.json|asset\s+manifest|manifest.*(?:invalid|missing|corrupt)/i,
    zh: '配置清单缺失或格式无效，请检查资源包',
    en: 'Missing or invalid asset manifest. Check the package.',
  },

  // Rendering Backends (WebGPU / WebGL / Render)
  {
    pattern: /webgpu|gpudevice|requestadapter|adapter.*null|device\s+lost/i,
    zh: 'WebGPU 渲染初始化失败，请切换至 WebGL2 或检查显卡驱动',
    en: 'WebGPU initialization failed. Switch to WebGL2 or check GPU drivers.',
  },
  {
    pattern: /webgl2?|context\s+lost|shader|glsl|wgsl/i,
    zh: '图形渲染上下文异常，请刷新页面或检查显卡驱动',
    en: 'Graphics context error. Reload the page or check GPU drivers.',
  },
  {
    pattern: /\brender\.exe\b|shared\s+memory|\bshm\b|d3d12|vulkan/i,
    zh: '光追渲染器不可用或初始化失败，请检查桌面端状态',
    en: 'Ray tracing renderer unavailable or failed to initialize. Check the desktop app.',
  },

  // MCU, QEMU, OpenOCD, Firmware & Sensors
  {
    pattern: /openocd|\bgdb\b/i,
    zh: '调试服务连接失败，请检查端口占用与桌面端状态',
    en: 'Debug server connection failed. Check port usage and desktop app status.',
  },
  {
    pattern: /qemu|\bmcu\b|\bhil\b/i,
    zh: '单片机仿真引擎异常，请确认桌面端正常运行后重试',
    en: 'MCU simulation engine error. Ensure the desktop app is running and retry.',
  },
  {
    pattern: /firmware|invalid\s+elf|elf32|\belf\b/i,
    zh: '固件加载失败，请确认固件文件完整且与板卡型号匹配',
    en: 'Firmware load failed. Verify the ELF image matches the target board.',
  },
  {
    pattern: /pkexec\s+must\s+be\s+setuid\s+root/i,
    zh: '系统提权受限（pkexec 无法以 setuid root 运行），请退出受限沙箱或重启桌面端后重试',
    en: 'Privilege elevation unavailable (pkexec cannot run setuid root). Exit restricted sandbox or restart desktop.',
  },
  {
    pattern: /request\s+dismissed|authentication\s+dismissed/i,
    zh: '已取消系统权限授权',
    en: 'System permission prompt cancelled.',
  },
  {
    pattern: /no\s+authentication\s+agent|not\s+authorized|\bpkexec\b/i,
    zh: '系统权限授权失败，请确认桌面认证代理可用后重试',
    en: 'System authorization failed. Ensure a desktop authentication agent is active.',
  },
  {
    pattern: /sudo:.*password\s+is\s+required/i,
    zh: '需要管理员权限，请在桌面图形会话中通过 pkexec 授权挂载',
    en: 'Administrator permission required. Authorize via pkexec in a graphical desktop session.',
  },
  {
    pattern: /duplicate\s+serial\s+symlink/i,
    zh: '多个 USB 串口不能使用相同的 Linux 固定软链',
    en: 'USB serial devices cannot share the same Linux symlink.',
  },
  {
    pattern: /invalid\s+linux\s+symlink/i,
    zh: '软链路径仅支持 /dev/ 下的字母、数字、点、横线或下划线',
    en: 'Symlink must be under /dev/ using only letters, digits, dots, hyphens, or underscores.',
  },
  {
    pattern: /invalid\s+usb\s+vid:pid/i,
    zh: 'VID:PID 格式需为 4 位十六进制，如 0483:5740',
    en: 'VID:PID must be 4-digit hex pairs, e.g. 0483:5740.',
  },
  {
    pattern: /invalid\s+usb\s+identity/i,
    zh: 'USB 设备名称或序列号仅支持 63 位以内可见 ASCII 字符',
    en: 'USB device name and serial must be up to 63 printable ASCII characters.',
  },
  {
    pattern: /mid-?360 requires a paired lan peer/i,
    zh: '目标主机 IP 未配对且不属于本机地址；本机虚拟雷达请同时填写雷达 IP 与主机 IP，或留空使用回环地址',
    en: 'Target host IP is unpaired and not local. Set both LiDAR and Host IP for local virtual LiDAR, or leave blank for loopback.',
  },
  {
    pattern: /virtual host ip conflicts with an active lan subnet/i,
    zh: '虚拟主机 IP 与当前物理网卡网段冲突，请更换为未占用的网段或先完成配对',
    en: 'Virtual host IP conflicts with an active LAN subnet. Choose an unused subnet or pair first.',
  },
  {
    pattern: /only loopback lidar targets are allowed/i,
    zh: '当前模式仅允许使用回环地址（127.x.x.x）',
    en: 'Only loopback addresses (127.x.x.x) are allowed in this mode.',
  },
  {
    pattern: /cannot bind non-local source ip for paired lan peer/i,
    zh: '向已配对局域网主机发送时，雷达 IP 必须为空或本机已有地址',
    en: 'LiDAR source IP must be empty or a local interface address when targeting a paired LAN peer.',
  },
  {
    pattern: /virtual ip pair requires local interface addresses/i,
    zh: '虚拟雷达 IP 尚未绑定到本机网卡，当前已禁用自动配置',
    en: 'Virtual LiDAR IP is not assigned on a local interface and auto-configuration is disabled.',
  },
  {
    pattern: /virtual source ip is not assigned on a local interface/i,
    zh: '虚拟雷达 IP 尚未绑定到本机网卡，请先配置本机地址或留空使用默认回环',
    en: 'Virtual LiDAR IP is not assigned on a local interface. Configure a local IP or leave blank for loopback.',
  },
  {
    pattern: /invalid lidar (?:source|target|destination) (?:ip|address|host)|make_address_v4/i,
    zh: '雷达或主机 IP 格式无效，请输入有效的 IPv4 单播地址或留空使用默认值',
    en: 'Invalid LiDAR or host IP. Enter a valid unicast IPv4 address or leave blank for default.',
  },
  {
    pattern: /ip command not found|cannot query.*network/i,
    zh: '无法查询或配置本机网络接口，请确认系统已安装 iproute2 工具',
    en: 'Unable to query or configure local network interfaces. Ensure iproute2 is installed.',
  },
  {
    pattern: /wsl|usbip|usb\/ip|mid-?360|hikvision|u3v|uvc/i,
    zh: '本地传感器桥接异常，请检查桌面端与环境配置',
    en: 'Local sensor bridge error. Check desktop app and environment setup.',
  },

  // Native Engine JSON / Protocol Schema
  {
    pattern: /\bjson\.exception(?:\.[a-z_]+)?(?:\.\d+)?\b/i,
    zh: '引擎配置或协议版本不匹配，请重新构建或升级本地引擎',
    en: 'Engine config or protocol mismatch. Rebuild or upgrade the local engine.',
  },

  // Network, WebSocket, Fetch, Room & Permissions
  {
    pattern: /econnrefused|connection\s+refused/i,
    zh: '无法连接到目标服务，请确认服务已启动',
    en: 'Cannot connect to target service. Ensure the service is running.',
  },
  {
    pattern: /econnreset|connection\s+reset/i,
    zh: '网络连接被重置，请稍后重试',
    en: 'Network connection reset. Please retry.',
  },
  {
    pattern: /failed\s+to\s+fetch|networkerror|network\s+request\s+failed|err_network|err_internet_disconnected/i,
    zh: '网络请求失败，请检查网络连接后重试',
    en: 'Network request failed. Check your connection and retry.',
  },
  {
    pattern: /timeout|timed\s+out|etimedout|aborterror|aborted|首帧超时|画面恢复超时|初始化超时/i,
    zh: '请求超时，请检查网络或服务状态后重试',
    en: 'Request timed out. Check network or service status and retry.',
  },
  {
    pattern: /disconnected|websocket|socket.*closed|connection\s+closed|not\s+connected/i,
    zh: '连接已断开，请重新连接后重试',
    en: 'Connection closed. Reconnect and retry.',
  },
  {
    pattern: /direct_control_disabled|关闭游戏直控/i,
    zh: '该房间已关闭游戏直控',
    en: 'Direct control is disabled in this room.',
  },
  {
    pattern: /invalid\s+room\s+code|room\s+not\s+found|房间不存在/i,
    zh: '房间不存在或房间号无效',
    en: 'Room not found or invalid room code.',
  },
  {
    pattern: /wrong\s+password|invalid\s+password|unauthorized|房间密码错误|(?<![.\w])(?:401|403)(?![.\w])/i,
    zh: '校验失败或访问权限不足',
    en: 'Verification failed or access denied.',
  },
  {
    pattern: /seat.*occupied|already\s+taken|席位已被/i,
    zh: '目标席位已被占用',
    en: 'Target seat is already occupied.',
  },
  {
    pattern: /notallowederror|permission\s+denied|clipboard/i,
    zh: '当前环境未授予操作权限，请检查浏览器或系统权限',
    en: 'Permission denied by browser or OS.',
  },
  {
    pattern: /not\s+found|enoent|(?<![.\w])404(?![.\w])/i,
    zh: '未找到请求的资源或文件',
    en: 'Requested resource or file not found.',
  },
  {
    pattern: /too\s+many\s+requests|rate\s+limit|(?<![.\w])429(?![.\w])/i,
    zh: '操作过于频繁，请稍后重试',
    en: 'Too many requests. Please try again later.',
  },
  {
    pattern: /internal\s+server\s+error|bad\s+gateway|service\s+unavailable|(?<![.\w])50[0234](?![.\w])/i,
    zh: '服务端暂时不可用，请稍后重试',
    en: 'Service temporarily unavailable. Please try again later.',
  },
];

const ZH_FALLBACK_TO_EN: Readonly<Record<string, string>> = {
  '操作失败，请稍后重试': 'Operation failed. Please try again.',
  '请稍后重试': 'Please try again later.',
  '网络连接异常，请稍后重试': 'Network error. Please try again.',
  '请检查网络连接后重试。': 'Check your network connection and retry.',
  '请检查调试端口': 'Check the debug port.',
  '请确认固件格式与板卡匹配': 'Check that the firmware matches the board.',
  '请确认固件文件有效': 'Check that the firmware file is valid.',
  '请检查固件与桌面端状态': 'Check firmware and desktop app status.',
  '请确认桌面端运行正常': 'Ensure the desktop app is running.',
  '请检查桌面端与 WSL2 状态': 'Check desktop app and WSL2 status.',
  '请检查 WSL2 状态': 'Check WSL2 status.',
  '请检查网络与 WSL2 路由': 'Check network and WSL2 routing.',
  '请检查显卡驱动': 'Check the graphics driver.',
  '战车加载失败': 'Failed to load robot.',
  '赛场首帧加载失败': 'Arena failed to render its first frame.',
};

const KEYBIND_ACTION_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  moveForward: ['前进', 'Move Forward'],
  moveBackward: ['后退', 'Move Backward'],
  moveLeft: ['左移', 'Move Left'],
  moveRight: ['右移', 'Move Right'],
  spinTop: ['逆时针小陀螺', 'Spin CCW'],
  spinTopCcw: ['逆时针小陀螺', 'Spin CCW'],
  spinTopCw: ['顺时针小陀螺', 'Spin CW'],
  jump: ['跳跃', 'Jump'],
  crouchFold: ['折叠', 'Fold'],
  fold: ['折叠', 'Fold'],
  unfold: ['展开', 'Unfold'],
  legLow: ['低腿姿', 'Low Stance'],
  legMiddle: ['中腿姿', 'Mid Stance'],
  legHigh: ['高腿姿', 'High Stance'],
  powerRuneInteract: ['开启能量机关', 'Power Rune'],
  quickBuyAmmo: ['弹丸补给', 'Buy Ammo'],
  quickBuyHp: ['远程兑换', 'Remote Exchange'],
  quickRespawn: ['快捷买活', 'Quick Respawn'],
  uprightRobot: ['一键扶正', 'Upright Robot'],
  toggleCursor: ['切换鼠标捕获', 'Toggle Mouse Capture'],
  openSettings: ['菜单 / 设置', 'Menu / Settings'],
  openOscilloscope: ['实时示波器', 'Live Oscilloscope'],
  openVt13: ['VT13 遥控器', 'VT13 Remote'],
  playerSettings: ['选手设置面板', 'Player Settings'],
  confirmAction: ['确认操作', 'Confirm'],
  cancelAction: ['取消操作', 'Cancel'],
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

function resolveFallback(fallback: BilingualFallback, lang: SupportedLanguage): string {
  if (typeof fallback !== 'string') {
    return lang === 'en-US' ? fallback.en : fallback.zh;
  }
  if (lang === 'en-US') {
    if (!CJK_CHAR_RE.test(fallback)) return fallback;
    return ZH_FALLBACK_TO_EN[fallback] ?? 'Operation failed. Please try again.';
  }
  return fallback;
}

/**
 * Localizes raw runtime errors into concise, objective zh-CN or en-US.
 * Preserves already-localized Chinese messages in zh-CN mode, and translates
 * known Chinese/English errors cleanly in en-US mode without leaking CJK.
 */
export function localizeRuntimeError(
  err: unknown,
  fallback: BilingualFallback = { zh: '操作失败，请稍后重试', en: 'Operation failed. Please try again.' },
  language?: LanguagePreference,
): string {
  const lang: SupportedLanguage =
    language !== undefined ? resolveLanguagePreference(language) : getActiveRuntimeLanguage('zh-CN');
  const resolvedFallback = resolveFallback(fallback, lang);
  const raw = extractRawErrorMessage(err);
  if (!raw) return resolvedFallback;

  if (lang === 'zh-CN' && CJK_CHAR_RE.test(raw)) return raw;

  for (const entry of ERROR_PATTERNS) {
    if (entry.pattern.test(raw)) {
      return lang === 'en-US' ? entry.en : entry.zh;
    }
  }
  if (lang === 'en-US' && !CJK_CHAR_RE.test(raw) && raw.length <= 160 && !/[{}<>\\]/.test(raw)) {
    return resolvedFallback;
  }
  return resolvedFallback;
}

/**
 * Formats a `NativeKeyBindingsConfig` action key into a human-readable bilingual label
 * so keybind conflict / swap toasts never expose raw camelCase identifiers.
 */
export function formatKeybindActionLabel(
  action: string,
  language?: LanguagePreference,
): string {
  const lang: SupportedLanguage =
    language !== undefined ? resolveLanguagePreference(language) : getActiveRuntimeLanguage('zh-CN');
  const trimmed = typeof action === 'string' ? action.trim() : '';
  const defaultLabel = lang === 'en-US' ? 'this keybind' : '该按键功能';
  if (!trimmed) return defaultLabel;
  const mapped = KEYBIND_ACTION_LABELS[trimmed];
  if (mapped) return lang === 'en-US' ? mapped[1] : mapped[0];
  if (lang === 'zh-CN' && CJK_CHAR_RE.test(trimmed)) return trimmed;
  return defaultLabel;
}

export function formatKeybindActionLabelZh(action: string): string {
  return formatKeybindActionLabel(action, 'zh-CN');
}
