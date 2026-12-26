"""Aplicación FastAPI mínima para validar retos HTTP-01 de Let's Encrypt con Uvicorn."""

from __future__ import annotations

import os
import re
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import PlainTextResponse

_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
ACME_WEBROOT = Path(os.environ.get("ACME_WEBROOT", str(Path.cwd() / "acme-webroot"))).resolve()

app = FastAPI(title="Ánodo ACME Responder", docs_url=None, redoc_url=None, openapi_url=None)


@app.get("/healthz")
def healthz() -> PlainTextResponse:
    return PlainTextResponse("ok")


@app.get("/.well-known/acme-challenge/{token}")
def acme_challenge(token: str) -> PlainTextResponse:
    if not _TOKEN_RE.fullmatch(token):
        raise HTTPException(status_code=400, detail="Token ACME inválido.")
    challenge_dir = (ACME_WEBROOT / ".well-known" / "acme-challenge").resolve()
    challenge_file = (challenge_dir / token).resolve()
    if (
        not str(challenge_file).startswith(str(challenge_dir) + os.sep)
        or not challenge_file.is_file()
    ):
        raise HTTPException(status_code=404, detail="Challenge no encontrado.")
    return PlainTextResponse(challenge_file.read_text(encoding="utf-8"))
