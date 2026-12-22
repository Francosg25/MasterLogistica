"""An optional, read-only Spanish explanation of aggregate reconciliation signals."""

import json
from http.client import HTTPException as HTTPClientError
from http.client import HTTPSConnection
from typing import Annotated, Literal
from urllib.parse import urlsplit

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

ReviewCode = Literal[
    "reference", "period", "provision", "approval", "fx", "balance", "retry", "repeated"
]


class ReviewCounts(BaseModel):
    model_config = ConfigDict(extra="forbid")
    counts: dict[ReviewCode, Annotated[int, Field(strict=True, ge=1, le=1000000)]] = Field(
        min_length=1, max_length=8
    )


def configured(settings):
    return bool(
        settings.foundry_endpoint
        and settings.foundry_deployment
        and settings.foundry_api_key
        and settings.foundry_api_key.get_secret_value().strip()
    )


INSTRUCTIONS = (
    "Eres un asistente de revisión de conciliaciones de logística. "
    "Resume en español de México, en hasta tres pasos breves de texto simple, "
    "qué verificar primero y por qué. Recibes únicamente conteos de líneas por señal. "
    "Las categorías pueden coincidir en la misma línea. No sumes los conteos. "
    "reference: falta vínculo, period: mes incompatible o cerrado, "
    "provision: sin provisión compatible, approval: aprobación pendiente, "
    "fx: falta tipo de cambio, balance: saldo insuficiente, retry: saldo compatible, "
    "repeated: misma referencia, concepto e importe en la misma factura, posible repetición. "
    "Menciona solo las señales recibidas. No inventes datos ni recomiendes aplicar, borrar o "
    "cancelar movimientos. No asumas que una coincidencia sea un error."
)


def explain_counts(settings, review: ReviewCounts) -> str:
    if not configured(settings):
        raise HTTPException(503, "Microsoft Foundry no está configurado en este servidor.")
    # A fixed Azure host, no redirects and no raw invoices, names or free-form user prompts.
    host = urlsplit(settings.foundry_endpoint).hostname
    connection = HTTPSConnection(host, timeout=12)
    payload = {
        "model": settings.foundry_deployment,
        "messages": [
            {"role": "system", "content": INSTRUCTIONS},
            {"role": "user", "content": review.model_dump_json()},
        ],
        "max_completion_tokens": 800,
    }
    try:
        connection.request(
            "POST",
            "/openai/v1/chat/completions",
            body=json.dumps(payload).encode(),
            headers={
                "Content-Type": "application/json",
                "api-key": settings.foundry_api_key.get_secret_value().strip(),
            },
        )
        response = connection.getresponse()
        if response.status != 200:
            raise ValueError
        choice = json.loads(response.read(65536))["choices"][0]
        content = choice["message"]["content"]
        if (
            choice.get("finish_reason") != "stop"
            or not isinstance(content, str)
            or not content.strip()
            or len(content) > 3200
        ):
            raise ValueError
        return content.strip()
    except (OSError, HTTPClientError, ValueError, KeyError, IndexError, TypeError):
        raise HTTPException(502, "No se pudo obtener el resumen de Microsoft Foundry.") from None
    finally:
        connection.close()
