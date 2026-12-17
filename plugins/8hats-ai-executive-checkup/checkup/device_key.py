"""The machine key of this computer, shared by the free Checkup and Base.

Stdlib only, no network I/O. Ported from Base (its machine identity, mechanic and Ed25519 verify modules):
the same native inputs, a v2 fingerprint salted per account by 8Hats, and an Ed25519 key from a random seed.
The OS machine id and the user name never leave the computer: only the one-way fingerprint and the public key are sent."""
import base64
import hashlib
import json
import os
import time
import urllib.parse
from pathlib import Path
import platform
import re
import subprocess
import unicodedata

FINGERPRINT_TAG = '8hats-machine-v2'
_FINGERPRINT = re.compile(r'[0-9a-f]{64}')
_B64_32 = re.compile(r'[A-Za-z0-9_-]{43}')

# ---- Ed25519 (RFC 8032), from Base's Ed25519 verify and mechanic modules ----
P = 2**255 - 19
Q = 2**252 + 27742317777372353535851937790883648493
D = -121665 * pow(121666, P - 2, P) % P
IDENTITY = (0, 1, 1, 0)


def _point_add(a, b):
    x = (a[1] - a[0]) * (b[1] - b[0]) % P
    y = (a[1] + a[0]) * (b[1] + b[0]) % P
    c = 2 * a[3] * b[3] * D % P
    dd = 2 * a[2] * b[2] % P
    e, f, g, h = y - x, dd - c, dd + c, y + x
    return (e * f % P, g * h % P, f * g % P, e * h % P)


def _recover_x(y, sign):
    x2 = (y * y - 1) * pow(D * y * y + 1, P - 2, P)
    x = pow(x2, (P + 3) // 8, P)
    if (x * x - x2) % P != 0:
        x = x * pow(2, (P - 1) // 4, P) % P
    if (x & 1) != sign:
        x = P - x
    return x


_GY = 4 * pow(5, P - 2, P) % P
_GX = _recover_x(_GY, 0)
G = (_GX, _GY, 1, _GX * _GY % P)


def _point_mul(scalar, pt):
    """Fixed-iteration 256-bit Montgomery ladder (no branching on secret bits)."""
    r0, r1 = IDENTITY, pt
    for bit_idx in range(255, -1, -1):
        bit = (scalar >> bit_idx) & 1
        sum_pt, dbl0, dbl1 = _point_add(r0, r1), _point_add(r0, r0), _point_add(r1, r1)
        mask = -bit
        inv_mask = ~mask
        r0 = tuple((dbl0[i] & inv_mask) | (sum_pt[i] & mask) for i in range(4))
        r1 = tuple((sum_pt[i] & inv_mask) | (dbl1[i] & mask) for i in range(4))
    return r0


def _compress(pt):
    zinv = pow(pt[2], P - 2, P)
    x, y = pt[0] * zinv % P, pt[1] * zinv % P
    return (y | ((x & 1) << 255)).to_bytes(32, 'little')


def _expand(seed):
    if len(seed) != 32:
        raise ValueError('Ed25519 seed must be 32 bytes')
    h = hashlib.sha512(seed).digest()
    a = int.from_bytes(h[:32], 'little')
    a &= (1 << 254) - 8
    a |= (1 << 254)
    return a, h[32:]


def public_key(seed):
    return _compress(_point_mul(_expand(seed)[0], G))


def sign(seed, message):
    a, prefix = _expand(seed)
    pub = _compress(_point_mul(a, G))
    r = int.from_bytes(hashlib.sha512(prefix + message).digest(), 'little') % Q
    r_bytes = _compress(_point_mul(r, G))
    k = int.from_bytes(hashlib.sha512(r_bytes + pub + message).digest(), 'little') % Q
    return r_bytes + ((r + k * a) % Q).to_bytes(32, 'little')


# ---- encodings ----
def encode(data):
    return base64.urlsafe_b64encode(data).decode('ascii').rstrip('=')


def decode32(value):
    """32 bytes from unpadded base64url (43 chars), else None."""
    if not isinstance(value, str) or not _B64_32.fullmatch(value):
        return None
    raw = base64.urlsafe_b64decode(value + '=')
    return raw if len(raw) == 32 and encode(raw) == value else None


def valid_fingerprint(value):
    return isinstance(value, str) and _FINGERPRINT.fullmatch(value) is not None


# ---- this computer (same inputs as Base 0.2.7 native_inputs) ----
def native_inputs():
    """(os, arch, OS machine id, OS user name). Raises OSError when any is unavailable. Never sent anywhere."""
    try:
        if os.name == 'nt':
            import ctypes
            import winreg
            kernel = ctypes.windll.kernel32
            if hasattr(kernel, 'IsWow64Process2'):      # GetNativeSystemInfo may describe an emulated processor on ARM64
                native, process = ctypes.c_ushort(), ctypes.c_ushort()
                if not kernel.IsWow64Process2(ctypes.c_void_p(-1), ctypes.byref(process), ctypes.byref(native)):
                    raise OSError('no native architecture')
                arch = {0x8664: 'x64', 0xaa64: 'arm64'}[native.value]
            else:
                info = ctypes.create_string_buffer(64)
                kernel.GetNativeSystemInfo(info)
                arch = {9: 'x64', 12: 'arm64'}[int.from_bytes(info.raw[:2], 'little')]
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r'SOFTWARE\Microsoft\Cryptography',
                                0, winreg.KEY_READ | winreg.KEY_WOW64_64KEY) as key:
                identity = winreg.QueryValueEx(key, 'MachineGuid')[0]
            name = ctypes.create_unicode_buffer(257)
            if not ctypes.windll.advapi32.GetUserNameW(name, ctypes.byref(ctypes.c_ulong(len(name)))):
                raise OSError('no user name')
            return 'windows', arch, identity, name.value
        import pwd
        account = pwd.getpwuid(os.geteuid()).pw_name
        system = {'Linux': 'linux', 'Darwin': 'macos'}[platform.system()]
        arch = os.uname().machine.lower()
        if system == 'macos':
            def output(*cmd):
                return subprocess.check_output(cmd, timeout=5, stderr=subprocess.DEVNULL, text=True)
            if output('/usr/sbin/sysctl', '-in', 'hw.optional.arm64').strip() == '1':
                arch = 'arm64'
            identity, = re.findall(r'"IOPlatformUUID"\s*=\s*"([^"]+)"', output('/usr/sbin/ioreg', '-rd1', '-c', 'IOPlatformExpertDevice'))
        else:
            identity = Path('/etc/machine-id').read_text(encoding='ascii')
        return system, {'x86_64': 'x64', 'amd64': 'x64', 'aarch64': 'arm64', 'arm64': 'arm64'}[arch], identity, account
    except (KeyError, ValueError, subprocess.SubprocessError, AttributeError, ImportError) as exc:
        raise OSError('machine inputs unavailable') from exc


def fingerprint(salt, system, arch, identity, account):
    """sha256 of compact JSON ["8hats-machine-v2", account salt, os, arch, lower(machine id), sha256(NFC(user))]: the same
    computer and account give the same code; another account (another salt) gives an unrelated one. The salt goes in as the
    unpadded base64url string Cabinet returns from device/token (Cabinet #499 tests, one-device-key*.database.test.ts),
    so Base and the Checkup name the same machine the same way."""
    if (not isinstance(salt, bytes) or len(salt) != 32 or system not in ('linux', 'macos', 'windows')
            or arch not in ('x64', 'arm64') or not isinstance(identity, str)
            or identity.strip().lower() in ('', 'uninitialized') or not isinstance(account, str) or not account.strip()):
        raise OSError('machine inputs unusable')
    user = hashlib.sha256(unicodedata.normalize('NFC', account).encode()).hexdigest()
    fields = [FINGERPRINT_TAG, encode(salt), system, arch, identity.strip().lower(), user]
    return hashlib.sha256(json.dumps(fields, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest()


def machine_fingerprint(account_salt):
    """The fingerprint for this computer from the stored base64url account salt, or None when it cannot be made."""
    salt = decode32(account_salt)
    if salt is None:
        return None
    try:
        return fingerprint(salt, *native_inputs())
    except OSError:
        return None


# ---- the machine proof (Cabinet #499 machine-proof.ts, 8hats-proof-v1) ----
PROOF_TAG = '8hats-proof-v1'


def proof_target(url):
    """The signed request target: path plus query exactly as sent (Cabinet signs url.pathname + url.search)."""
    parts = urllib.parse.urlsplit(url)
    return (parts.path or '/') + ('?' + parts.query if parts.query else '')


def proof_headers(seed, method, url, body, device_id, machine_fingerprint, idempotency_key='', *,
                  timestamp=None, nonce=None, install_id=None, send_public_key=True):
    """The X-8Hats-* headers that prove this request comes from the bound machine key. The signed text is
    '8hats-proof-v1', METHOD, target, sha256(body), device id, machine fingerprint, sha256(public key), timestamp, nonce,
    Idempotency-Key ('' when none) [, install id], joined by newlines; Ed25519 over it, base64url."""
    pub = public_key(seed)
    key_fp = hashlib.sha256(pub).hexdigest()
    ts = str(int(time.time()) if timestamp is None else timestamp)
    nonce = encode(os.urandom(32)) if nonce is None else nonce
    lines = [PROOF_TAG, method.upper(), proof_target(url), hashlib.sha256(body or b'').hexdigest(), device_id,
             machine_fingerprint, key_fp, ts, nonce, idempotency_key or '']
    if install_id:
        lines.append(install_id)
    headers = {'X-8Hats-Device-Id': device_id, 'X-8Hats-Machine-Fingerprint-Sha256': machine_fingerprint,
               'X-8Hats-Installation-Key-Fingerprint': key_fp, 'X-8Hats-Timestamp': ts, 'X-8Hats-Nonce': nonce,
               'X-8Hats-Signature': encode(sign(seed, '\n'.join(lines).encode('utf-8')))}
    if send_public_key:
        headers['X-8Hats-Public-Key'] = encode(pub)
    return headers
