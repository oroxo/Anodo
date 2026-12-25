#!/usr/bin/env python3
"""
Autenticador PAM seguro para Ánodo.
Lee JSON {"username": "...", "password": "...", "service": "login"} desde stdin
para evitar exponer contraseñas en la línea de comandos (ps aux).
"""

import ctypes
import ctypes.util
import json
import sys


class PamMessage(ctypes.Structure):
    _fields_ = [
        ("msg_style", ctypes.c_int),
        ("msg", ctypes.c_char_p),
    ]


class PamResponse(ctypes.Structure):
    _fields_ = [
        ("resp", ctypes.c_char_p),
        ("resp_retcode", ctypes.c_int),
    ]


CONV_FUNC = ctypes.CFUNCTYPE(
    ctypes.c_int,
    ctypes.c_int,
    ctypes.POINTER(ctypes.POINTER(PamMessage)),
    ctypes.POINTER(ctypes.POINTER(PamResponse)),
    ctypes.c_void_p,
)


class PamConv(ctypes.Structure):
    _fields_ = [
        ("conv", CONV_FUNC),
        ("appdata_ptr", ctypes.c_void_p),
    ]


class PamHandle(ctypes.Structure):
    _fields_ = [("handle", ctypes.c_void_p)]


PAM_PROMPT_ECHO_OFF = 1
PAM_PROMPT_ECHO_ON = 2
PAM_SUCCESS = 0


def authenticate(username: str, password: str, service: str = "login") -> tuple[bool, str]:
    libpam_name = ctypes.util.find_library("pam") or "libpam.so.0"
    libc_name = ctypes.util.find_library("c") or "libc.so.6"

    try:
        libpam = ctypes.CDLL(libpam_name)
        libc = ctypes.CDLL(libc_name)
    except OSError as exc:
        return False, f"No se pudo cargar libpam: {exc}"

    libc.strdup.argtypes = [ctypes.c_char_p]
    libc.strdup.restype = ctypes.c_void_p

    libpam.pam_start.argtypes = [
        ctypes.c_char_p,
        ctypes.c_char_p,
        ctypes.POINTER(PamConv),
        ctypes.POINTER(PamHandle),
    ]
    libpam.pam_start.restype = ctypes.c_int

    libpam.pam_authenticate.argtypes = [PamHandle, ctypes.c_int]
    libpam.pam_authenticate.restype = ctypes.c_int

    libpam.pam_acct_mgmt.argtypes = [PamHandle, ctypes.c_int]
    libpam.pam_acct_mgmt.restype = ctypes.c_int

    libpam.pam_end.argtypes = [PamHandle, ctypes.c_int]
    libpam.pam_end.restype = ctypes.c_int

    password_bytes = password.encode("utf-8")

    @CONV_FUNC
    def my_conv(n_messages, messages, p_response, app_data):
        addr = libc.calloc(n_messages, ctypes.sizeof(PamResponse))
        if not addr:
            return 1
        p_response[0] = ctypes.cast(addr, ctypes.POINTER(PamResponse))
        for i in range(n_messages):
            msg = messages[i].contents
            if msg.msg_style in (PAM_PROMPT_ECHO_OFF, PAM_PROMPT_ECHO_ON):
                c_copy = libc.strdup(password_bytes)
                p_response[0][i].resp = ctypes.cast(c_copy, ctypes.c_char_p)
                p_response[0][i].resp_retcode = 0
        return PAM_SUCCESS

    libc.calloc.argtypes = [ctypes.c_size_t, ctypes.c_size_t]
    libc.calloc.restype = ctypes.c_void_p

    handle = PamHandle()
    conv = PamConv(my_conv, None)

    rc = libpam.pam_start(
        service.encode("utf-8"),
        username.encode("utf-8"),
        ctypes.byref(conv),
        ctypes.byref(handle),
    )
    if rc != PAM_SUCCESS:
        return False, f"pam_start falló (código {rc})"

    try:
        rc = libpam.pam_authenticate(handle, 0)
        if rc != PAM_SUCCESS:
            return False, f"autenticación denegada (código {rc})"
        acct_rc = libpam.pam_acct_mgmt(handle, 0)
        if acct_rc != PAM_SUCCESS:
            return False, f"cuenta restringida o expirada (código {acct_rc})"
        return True, "ok"
    finally:
        libpam.pam_end(handle, rc)


def main() -> int:
    try:
        raw = sys.stdin.read(4096)
        payload = json.loads(raw)
        username = str(payload.get("username", "")).strip()
        password = str(payload.get("password", ""))
        service = str(payload.get("service", "login")).strip() or "login"
    except Exception:
        print(json.dumps({"ok": False, "error": "Entrada inválida"}))
        return 2

    if not username or not password:
        print(json.dumps({"ok": False, "error": "Credenciales incompletas"}))
        return 2

    ok, detail = authenticate(username, password, service)
    print(json.dumps({"ok": ok, "detail": detail}))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
