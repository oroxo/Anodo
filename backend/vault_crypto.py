"""Criptografía de envolvente (doble ranura: contraseña + key file) con stdlib de Python.

Usa scrypt para derivación de clave + HKDF-SHA256 + flujo CTR basado en SHA-256
+ Encrypt-then-MAC (HMAC-SHA256) verificado en tiempo constante.
No almacena contraseñas ni archivos de llave en texto plano en el servidor.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
from typing import Any

ENVELOPE_VERSION = 1
MIN_VAULT_PASSWORD_LEN = 10
KEYFILE_MAGIC = "ANODO-VAULT-KEY-V1"
KEYFILE_MAX_BYTES = 16 * 1024

# Parámetros scrypt (seguros y compatibles con 32 bits / poca RAM: r=8, p=1)
_PW_SCRYPT_N = 1 << 15  # 32 MB
_KF_SCRYPT_N = 1 << 14  # 16 MB
_SCRYPT_R = 8
_SCRYPT_P = 1


def _b64e(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


def _b64d(text: str) -> bytes:
    return base64.b64decode(text.encode("ascii"), validate=True)


def generate_master_key() -> str:
    """Genera una clave maestra aleatoria de 256 bits apta para stdin de gocryptfs/encfs."""
    return base64.urlsafe_b64encode(secrets.token_bytes(32)).decode("ascii").rstrip("=")


def generate_keyfile_bytes() -> bytes:
    """Genera un archivo de recuperación aleatorio de 384 bits (48 bytes)."""
    return secrets.token_bytes(48)


def keyfile_fingerprint(raw_bytes: bytes) -> str:
    """Huella SHA-256 corta para identificar un key file sin guardar su contenido."""
    return hashlib.sha256(raw_bytes).hexdigest()[:16].upper()


def _derive_keys(secret_bytes: bytes, salt: bytes, n_cost: int, label: str) -> tuple[bytes, bytes]:
    dk = hashlib.scrypt(
        secret_bytes,
        salt=salt,
        n=n_cost,
        r=_SCRYPT_R,
        p=_SCRYPT_P,
        maxmem=64 * 1024 * 1024,
        dklen=64,
    )
    # Separación de dominios para cifrado y MAC mediante HMAC-SHA256
    enc_key = hmac.new(dk[:32], f"{label}:enc".encode("utf-8"), hashlib.sha256).digest()
    mac_key = hmac.new(dk[32:], f"{label}:mac".encode("utf-8"), hashlib.sha256).digest()
    return enc_key, mac_key


def _ctr_xor(enc_key: bytes, nonce: bytes, data: bytes) -> bytes:
    out = bytearray(len(data))
    counter = 0
    offset = 0
    while offset < len(data):
        block = hmac.new(enc_key, nonce + counter.to_bytes(8, "big"), hashlib.sha256).digest()
        chunk_len = min(len(block), len(data) - offset)
        for i in range(chunk_len):
            out[offset + i] = data[offset + i] ^ block[i]
        offset += chunk_len
        counter += 1
    return bytes(out)


def _mac_input(slot_name: str, salt: bytes, nonce: bytes, ct: bytes) -> bytes:
    header = f"v{ENVELOPE_VERSION}|{slot_name}|".encode("utf-8")
    return header + salt + nonce + ct


def _seal_slot(secret_bytes: bytes, master_key: str, slot_name: str, n_cost: int) -> dict[str, Any]:
    salt = secrets.token_bytes(32)
    nonce = secrets.token_bytes(16)
    enc_key, mac_key = _derive_keys(secret_bytes, salt, n_cost, slot_name)
    ct = _ctr_xor(enc_key, nonce, master_key.encode("utf-8"))
    tag = hmac.new(mac_key, _mac_input(slot_name, salt, nonce, ct), hashlib.sha256).digest()
    return {
        "kdf": "scrypt",
        "n": n_cost,
        "r": _SCRYPT_R,
        "p": _SCRYPT_P,
        "salt": _b64e(salt),
        "nonce": _b64e(nonce),
        "ct": _b64e(ct),
        "tag": _b64e(tag),
    }


def _open_slot(slot: dict[str, Any], secret_bytes: bytes, slot_name: str) -> str:
    if not isinstance(slot, dict) or slot.get("kdf") != "scrypt":
        raise ValueError("Ranura de cifrado inválida.")
    n_cost = int(slot.get("n") or _PW_SCRYPT_N)
    if n_cost < (1 << 12) or n_cost > (1 << 18):
        raise ValueError("Parámetros de derivación inválidos.")
    try:
        salt = _b64d(str(slot["salt"]))
        nonce = _b64d(str(slot["nonce"]))
        ct = _b64d(str(slot["ct"]))
        tag = _b64d(str(slot["tag"]))
    except (KeyError, ValueError) as exc:
        raise ValueError("Ranura de cifrado corrupta.") from exc

    enc_key, mac_key = _derive_keys(secret_bytes, salt, n_cost, slot_name)
    expected_tag = hmac.new(mac_key, _mac_input(slot_name, salt, nonce, ct), hashlib.sha256).digest()
    if not hmac.compare_digest(tag, expected_tag):
        raise ValueError("Credencial incorrecta.")
    plaintext = _ctr_xor(enc_key, nonce, ct)
    try:
        return plaintext.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ValueError("Credencial incorrecta.") from exc


def _derive_master_subkeys(master_key: str, label: str) -> tuple[bytes, bytes]:
    mk_bytes = master_key.encode("utf-8")
    enc_key = hmac.new(mk_bytes, f"v{ENVELOPE_VERSION}:{label}:enc".encode("utf-8"), hashlib.sha256).digest()
    mac_key = hmac.new(mk_bytes, f"v{ENVELOPE_VERSION}:{label}:mac".encode("utf-8"), hashlib.sha256).digest()
    return enc_key, mac_key


def seal_keyfile_with_master_key(master_key: str, keyfile_bytes: bytes) -> dict[str, Any]:
    """Cifra el key file de respaldo bajo la clave maestra del baúl (inútil sin contraseña o key file)."""
    if len(keyfile_bytes) < 32:
        raise ValueError("El key file debe contener al menos 32 bytes de entropía.")
    nonce = secrets.token_bytes(16)
    enc_key, mac_key = _derive_master_subkeys(master_key, "keyfile-backup")
    ct = _ctr_xor(enc_key, nonce, keyfile_bytes)
    header = f"v{ENVELOPE_VERSION}|keyfile-backup|".encode("utf-8")
    tag = hmac.new(mac_key, header + nonce + ct, hashlib.sha256).digest()
    return {
        "cipher": "hmac-ctr-v1",
        "nonce": _b64e(nonce),
        "ct": _b64e(ct),
        "tag": _b64e(tag),
    }


def unseal_keyfile_with_master_key(slot: dict[str, Any], master_key: str) -> bytes:
    if not isinstance(slot, dict) or slot.get("cipher") != "hmac-ctr-v1":
        raise ValueError("Respaldo interno de key file no válido.")
    try:
        nonce = _b64d(str(slot["nonce"]))
        ct = _b64d(str(slot["ct"]))
        tag = _b64d(str(slot["tag"]))
    except (KeyError, ValueError) as exc:
        raise ValueError("Respaldo interno de key file dañado.") from exc
    enc_key, mac_key = _derive_master_subkeys(master_key, "keyfile-backup")
    header = f"v{ENVELOPE_VERSION}|keyfile-backup|".encode("utf-8")
    expected_tag = hmac.new(mac_key, header + nonce + ct, hashlib.sha256).digest()
    if not hmac.compare_digest(tag, expected_tag):
        raise ValueError("No se pudo verificar la integridad del key file de respaldo.")
    raw = _ctr_xor(enc_key, nonce, ct)
    if len(raw) < 32:
        raise ValueError("El key file restaurado es inválido.")
    return raw


def create_envelope(
    master_key: str,
    password: str,
    keyfile_bytes: bytes | None = None,
) -> tuple[dict[str, Any], bytes]:
    if len(password or "") < MIN_VAULT_PASSWORD_LEN:
        raise ValueError(
            f"La contraseña del baúl debe tener al menos {MIN_VAULT_PASSWORD_LEN} caracteres."
        )
    kf = keyfile_bytes if keyfile_bytes is not None else generate_keyfile_bytes()
    if len(kf) < 32:
        raise ValueError("El key file debe contener al menos 32 bytes de entropía.")

    fp = keyfile_fingerprint(kf)
    envelope = {
        "version": ENVELOPE_VERSION,
        "cipher": "scrypt-hmac-ctr-v1",
        "keyfileFingerprint": fp,
        "slots": {
            "password": _seal_slot(password.encode("utf-8"), master_key, "password", _PW_SCRYPT_N),
            "keyfile": _seal_slot(kf, master_key, "keyfile", _KF_SCRYPT_N),
        },
        "keyfileBackup": seal_keyfile_with_master_key(master_key, kf),
    }
    return envelope, kf


def unwrap_with_password(envelope: dict[str, Any], password: str) -> str:
    slots = envelope.get("slots") if isinstance(envelope, dict) else None
    if not isinstance(slots, dict) or "password" not in slots:
        raise ValueError("El baúl no tiene ranura de contraseña configurada.")
    if not password:
        raise ValueError("Debes introducir la contraseña del baúl.")
    return _open_slot(slots["password"], password.encode("utf-8"), "password")


def unwrap_with_keyfile(envelope: dict[str, Any], keyfile_bytes: bytes) -> str:
    slots = envelope.get("slots") if isinstance(envelope, dict) else None
    if not isinstance(slots, dict) or "keyfile" not in slots:
        raise ValueError("El baúl no tiene key file de respaldo configurado.")
    if not keyfile_bytes:
        raise ValueError("Debes proporcionar un key file válido.")
    return _open_slot(slots["keyfile"], keyfile_bytes, "keyfile")


def rewrap_password_slot(envelope: dict[str, Any], master_key: str, new_password: str) -> dict[str, Any]:
    if len(new_password or "") < MIN_VAULT_PASSWORD_LEN:
        raise ValueError(
            f"La nueva contraseña debe tener al menos {MIN_VAULT_PASSWORD_LEN} caracteres."
        )
    updated = {
        **envelope,
        "slots": {
            **(envelope.get("slots") or {}),
            "password": _seal_slot(
                new_password.encode("utf-8"), master_key, "password", _PW_SCRYPT_N
            ),
        },
    }
    return updated


def rewrap_keyfile_slot(
    envelope: dict[str, Any],
    master_key: str,
    new_keyfile_bytes: bytes | None = None,
) -> tuple[dict[str, Any], bytes]:
    """Reemplaza la ranura de key file por una nueva llave aleatoria (invalida el archivo anterior)."""
    kf = new_keyfile_bytes if new_keyfile_bytes is not None else generate_keyfile_bytes()
    if len(kf) < 32:
        raise ValueError("El key file debe contener al menos 32 bytes de entropía.")
    fp = keyfile_fingerprint(kf)
    updated = {
        **envelope,
        "keyfileFingerprint": fp,
        "slots": {
            **(envelope.get("slots") or {}),
            "keyfile": _seal_slot(kf, master_key, "keyfile", _KF_SCRYPT_N),
        },
        "keyfileBackup": seal_keyfile_with_master_key(master_key, kf),
    }
    return updated, kf


def attach_keyfile_backup(
    envelope: dict[str, Any],
    master_key: str,
    keyfile_bytes: bytes,
) -> dict[str, Any]:
    """Añade el respaldo cifrado del key file a un envelope anterior sin alterar ranuras existentes."""
    return {
        **envelope,
        "keyfileBackup": seal_keyfile_with_master_key(master_key, keyfile_bytes),
    }


def encode_keyfile_download(
    vault_name: str,
    vault_slug: str,
    fingerprint: str,
    raw_bytes: bytes,
    created_at: str,
) -> str:
    payload = {
        "format": KEYFILE_MAGIC,
        "vaultName": vault_name,
        "vaultSlug": vault_slug,
        "fingerprint": fingerprint,
        "createdAt": created_at,
        "key": _b64e(raw_bytes),
    }
    return json.dumps(payload, indent=2, ensure_ascii=False) + "\n"


def decode_keyfile_upload(content: str | bytes) -> bytes:
    """Decodifica un archivo .anodokey (JSON), base64 o bytes crudos (máximo 16 KB)."""
    if isinstance(content, str):
        raw_str = content.strip()
        if not raw_str:
            raise ValueError("El key file está vacío.")
        if len(raw_str.encode("utf-8")) > KEYFILE_MAX_BYTES:
            raise ValueError("El key file excede el tamaño máximo permitido (16 KB).")
        if raw_str.startswith("{"):
            try:
                parsed = json.loads(raw_str)
            except ValueError as exc:
                raise ValueError("El archivo .anodokey no tiene un formato JSON válido.") from exc
            if parsed.get("format") != KEYFILE_MAGIC or not isinstance(parsed.get("key"), str):
                raise ValueError("El archivo seleccionado no es un key file válido de Ánodo.")
            try:
                data = _b64d(parsed["key"].strip())
            except ValueError as exc:
                raise ValueError("La llave codificada dentro del archivo .anodokey está dañada.") from exc
        else:
            try:
                data = _b64d(raw_str)
            except ValueError:
                data = raw_str.encode("utf-8")
    else:
        if not content:
            raise ValueError("El key file está vacío.")
        if len(content) > KEYFILE_MAX_BYTES:
            raise ValueError("El key file excede el tamaño máximo permitido (16 KB).")
        try:
            text = content.decode("utf-8").strip()
            if text.startswith("{"):
                return decode_keyfile_upload(text)
        except UnicodeDecodeError:
            pass
        data = content

    if len(data) < 32:
        raise ValueError("El key file es demasiado corto para ser válido.")
    return data
