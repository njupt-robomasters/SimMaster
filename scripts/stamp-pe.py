import ctypes, hashlib, re, struct, sys
from ctypes import wintypes
exe_path, ico_path, app_ver = sys.argv[1], sys.argv[2], sys.argv[3]
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
kernel32.LoadLibraryExW.argtypes = [wintypes.LPCWSTR, wintypes.HANDLE, wintypes.DWORD]
kernel32.LoadLibraryExW.restype = wintypes.HMODULE
kernel32.FreeLibrary.argtypes = [wintypes.HMODULE]
kernel32.FreeLibrary.restype = wintypes.BOOL
kernel32.FindResourceW.argtypes = [wintypes.HMODULE, ctypes.c_void_p, ctypes.c_void_p]
kernel32.FindResourceW.restype = wintypes.HRSRC
kernel32.SizeofResource.argtypes = [wintypes.HMODULE, wintypes.HRSRC]
kernel32.SizeofResource.restype = wintypes.DWORD
kernel32.LoadResource.argtypes = [wintypes.HMODULE, wintypes.HRSRC]
kernel32.LoadResource.restype = wintypes.HGLOBAL
kernel32.LockResource.argtypes = [wintypes.HGLOBAL]
kernel32.LockResource.restype = ctypes.c_void_p
ENUMRESNAMEPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HMODULE, ctypes.c_void_p, ctypes.c_void_p, wintypes.LPARAM)
ENUMRESLANGPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HMODULE, ctypes.c_void_p, ctypes.c_void_p, wintypes.WORD, wintypes.LPARAM)
kernel32.EnumResourceNamesW.argtypes = [wintypes.HMODULE, ctypes.c_void_p, ENUMRESNAMEPROC, wintypes.LPARAM]
kernel32.EnumResourceNamesW.restype = wintypes.BOOL
kernel32.EnumResourceLanguagesW.argtypes = [wintypes.HMODULE, ctypes.c_void_p, ctypes.c_void_p, ENUMRESLANGPROC, wintypes.LPARAM]
kernel32.EnumResourceLanguagesW.restype = wintypes.BOOL
kernel32.BeginUpdateResourceW.argtypes = [wintypes.LPCWSTR, wintypes.BOOL]
kernel32.BeginUpdateResourceW.restype = wintypes.HANDLE
kernel32.UpdateResourceW.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.c_void_p, wintypes.WORD, ctypes.c_void_p, wintypes.DWORD]
kernel32.UpdateResourceW.restype = wintypes.BOOL
kernel32.EndUpdateResourceW.argtypes = [wintypes.HANDLE, wintypes.BOOL]
kernel32.EndUpdateResourceW.restype = wintypes.BOOL

to_delete = []
hmod = kernel32.LoadLibraryExW(exe_path, None, 0x00000002)
if not hmod:
    raise OSError(f"LoadLibraryExW failed: {ctypes.get_last_error()}")
try:
    for rtype in (3, 14, 16):
        def cb_name(hm, rt, rn, lp, _rtype=rtype):
            name_val = rn if (rn and rn < 0x10000) else ctypes.wstring_at(rn)
            def cb_lang(hm2, rt2, rn2, lang, lp2):
                to_delete.append((_rtype, name_val, lang))
                return True
            kernel32.EnumResourceLanguagesW(hm, rt, rn, ENUMRESLANGPROC(cb_lang), 0)
            return True
        kernel32.EnumResourceNamesW(hmod, ctypes.c_void_p(rtype), ENUMRESNAMEPROC(cb_name), 0)
finally:
    kernel32.FreeLibrary(hmod)

with open(ico_path, "rb") as f:
    ico_data = f.read()
reserved, ico_type, count = struct.unpack_from("<HHH", ico_data, 0)
if reserved != 0 or ico_type != 1 or count == 0:
    raise ValueError(f"Invalid ICO file: {ico_path}")
grp_entries = []
icon_blobs = []
for i in range(count):
    w, h, cols, res, planes, bpp, size, off = struct.unpack_from("<BBBBHHII", ico_data, 6 + i * 16)
    planes = planes or 1
    bpp = bpp or 32
    blob = ico_data[off : off + size]
    icon_id = i + 1
    icon_blobs.append((icon_id, blob))
    grp_entries.append(struct.pack("<BBBBHHIH", w, h, cols, 0, planes, bpp, len(blob), icon_id))
grp_blob = struct.pack("<HHH", 0, 1, count) + b"".join(grp_entries)

def pad4(b):
    rem = len(b) % 4
    return b if rem == 0 else b + b"\x00" * (4 - rem)

def make_node(key, value, is_text, children):
    w_type = 1 if is_text else 0
    w_val_len = (len(value) // 2) if is_text else len(value)
    key_bytes = (key + "\0").encode("utf-16-le")
    body = struct.pack("<HHH", 0, w_val_len, w_type) + key_bytes
    if value:
        body = pad4(body) + value
    for ch in children:
        body = pad4(body) + ch
    return struct.pack("<H", len(body)) + body[2:]

parts = [int(x) for x in re.findall(r"\d+", app_ver)[:4]]
while len(parts) < 4:
    parts.append(0)
v_ms = ((parts[0] & 0xFFFF) << 16) | (parts[1] & 0xFFFF)
v_ls = ((parts[2] & 0xFFFF) << 16) | (parts[3] & 0xFFFF)
ver_str = ".".join(str(x) for x in parts)
fixed_info = struct.pack("<13I", 0xFEEF04BD, 0x00010000, v_ms, v_ls, v_ms, v_ls, 0x3F, 0, 0x00040004, 0x00000001, 0, 0, 0)
strings = [
    ("CompanyName", "SimMaster Contributors"),
    ("FileDescription", "SimMaster"),
    ("FileVersion", ver_str),
    ("InternalName", "SimMaster"),
    ("LegalCopyright", "Copyright (c) SimMaster Contributors"),
    ("OriginalFilename", "SimMaster.exe"),
    ("ProductName", "SimMaster"),
    ("ProductVersion", app_ver),
]
str_nodes = [make_node(k, (v + "\0").encode("utf-16-le"), True, []) for k, v in strings]
lang_table = make_node("040904B0", b"", True, str_nodes)
sfi = make_node("StringFileInfo", b"", True, [lang_table])
var_trans = make_node("Translation", struct.pack("<HH", 0x0409, 0x04B0), False, [])
vfi = make_node("VarFileInfo", b"", True, [var_trans])
version_blob = make_node("VS_VERSION_INFO", fixed_info, False, [sfi, vfi])

LANG_EN_US = 0x0409
hupd = kernel32.BeginUpdateResourceW(exe_path, False)
if not hupd:
    raise OSError(f"BeginUpdateResourceW failed: {ctypes.get_last_error()}")
ok_all = False
try:
    for rtype, rname, lang in to_delete:
        name_arg = ctypes.c_void_p(rname) if isinstance(rname, int) else ctypes.c_wchar_p(rname)
        if not kernel32.UpdateResourceW(hupd, ctypes.c_void_p(rtype), name_arg, lang, None, 0):
            raise OSError(f"Failed deleting PE resource ({rtype}, {rname}, {lang}): {ctypes.get_last_error()}")
    for icon_id, blob in icon_blobs:
        buf = ctypes.create_string_buffer(blob, len(blob))
        if not kernel32.UpdateResourceW(hupd, ctypes.c_void_p(3), ctypes.c_void_p(icon_id), LANG_EN_US, buf, len(blob)):
            raise OSError(f"Failed writing RT_ICON #{icon_id}: {ctypes.get_last_error()}")
    grp_buf = ctypes.create_string_buffer(grp_blob, len(grp_blob))
    if not kernel32.UpdateResourceW(hupd, ctypes.c_void_p(14), ctypes.c_void_p(1), LANG_EN_US, grp_buf, len(grp_blob)):
        raise OSError(f"Failed writing RT_GROUP_ICON #1: {ctypes.get_last_error()}")
    ver_buf = ctypes.create_string_buffer(version_blob, len(version_blob))
    if not kernel32.UpdateResourceW(hupd, ctypes.c_void_p(16), ctypes.c_void_p(1), LANG_EN_US, ver_buf, len(version_blob)):
        raise OSError(f"Failed writing RT_VERSION #1: {ctypes.get_last_error()}")
    ok_all = True
finally:
    if not kernel32.EndUpdateResourceW(hupd, not ok_all):
        raise OSError(f"EndUpdateResourceW failed: {ctypes.get_last_error()}")

# Post-verify every stamped RT_ICON frame matches desktop/resources/icon.ico byte-for-byte
hver = kernel32.LoadLibraryExW(exe_path, None, 0x00000002)
if not hver:
    raise OSError(f"Verification LoadLibraryExW failed: {ctypes.get_last_error()}")
try:
    for icon_id, expected in icon_blobs:
        hr = kernel32.FindResourceW(hver, ctypes.c_void_p(icon_id), ctypes.c_void_p(3))
        if not hr:
            raise RuntimeError(f"Post-check missing RT_ICON #{icon_id}")
        rsize = kernel32.SizeofResource(hver, hr)
        hg = kernel32.LoadResource(hver, hr)
        ptr = kernel32.LockResource(hg)
        actual = ctypes.string_at(ptr, rsize)
        if actual != expected:
            raise RuntimeError(f"Post-check RT_ICON #{icon_id} byte mismatch")
finally:
    kernel32.FreeLibrary(hver)
print(f"win32-UpdateResourceW ({count} icon frames verified, sha256={hashlib.sha256(ico_data).hexdigest()[:12]})")
