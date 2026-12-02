"""Temporary storage and acknowledged offsets for large master workbooks."""

from __future__ import annotations

import asyncio
from contextlib import suppress
from dataclasses import dataclass, field
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
from time import monotonic
from typing import TYPE_CHECKING
from uuid import UUID

from fastapi import HTTPException

if TYPE_CHECKING:
    from app.master_sync import UploadOptions

PART_SIZE = 512 * 1024
UPLOAD_TTL = 30 * 60
MAX_UPLOADS = 8


@dataclass
class WorkbookUpload:
    actor_id: UUID
    code: str
    options: UploadOptions
    size: int
    path: Path
    received: int = 0
    expires: float = field(default_factory=lambda: monotonic() + UPLOAD_TTL)
    task: asyncio.Task | None = None
    preview: dict | None = None
    error: dict | None = None

    def progress(self):
        return {"received": self.received, "part_size": PART_SIZE}

    def part_length(self, offset):
        if offset % PART_SIZE or offset >= self.size or offset > self.received:
            raise HTTPException(409, "El bloque de Excel llegó fuera de orden.")
        return min(PART_SIZE, self.size - offset)

    def append(self, offset, content):
        if len(content) != self.part_length(offset):
            raise HTTPException(422, "No se recibió el bloque completo del Excel.")
        if self.task is not None:
            return
        with self.path.open("r+b") as workbook:
            workbook.seek(offset)
            if offset < self.received:
                if workbook.read(len(content)) != content:
                    raise HTTPException(409, "El bloque cambió. Selecciona el Excel otra vez.")
                return
            workbook.write(content)
        self.received += len(content)


class WorkbookUploads:
    """Used by the API event loop. The review thread only reads the assembled file."""

    def __init__(self):
        self.entries: dict[UUID, WorkbookUpload] = {}
        self.directory: TemporaryDirectory | None = None

    def remove(self, upload_id):
        upload = self.entries.pop(upload_id)
        with suppress(OSError):
            upload.path.unlink(missing_ok=True)

    def expire(self):
        now = monotonic()
        for upload_id, upload in list(self.entries.items()):
            if upload.expires <= now and (upload.task is None or upload.task.done()):
                self.remove(upload_id)

    async def expire_periodically(self):
        while True:
            await asyncio.sleep(60)
            self.expire()

    def begin(self, upload_id, actor_id, code, options, size):
        self.expire()
        existing = self.entries.get(upload_id)
        if existing is not None:
            if existing.actor_id != actor_id:
                raise HTTPException(404, "La carga del Excel no está disponible.")
            if (existing.code, existing.options, existing.size) != (code, options, size):
                raise HTTPException(
                    409, "La selección del Excel cambió. Selecciona el archivo de nuevo."
                )
            existing.expires = monotonic() + UPLOAD_TTL
            return existing
        if len(self.entries) >= MAX_UPLOADS:
            complete = next(
                (key for key, value in self.entries.items() if value.task and value.task.done()),
                None,
            )
            if complete is None:
                raise HTTPException(
                    503, "Hay varias cargas de Excel en curso. Reintenta en un momento."
                )
            self.remove(complete)
        if self.directory is None:
            self.directory = TemporaryDirectory(prefix="master-upload-", ignore_cleanup_errors=True)
        with NamedTemporaryFile(dir=self.directory.name, suffix=".xlsx", delete=False) as file:
            path = Path(file.name)
        upload = WorkbookUpload(actor_id, code, options, size, path)
        self.entries[upload_id] = upload
        return upload

    def get(self, upload_id, actor_id):
        self.expire()
        upload = self.entries.get(upload_id)
        if upload is None or upload.actor_id != actor_id:
            raise HTTPException(404, "La carga del Excel no está disponible.")
        upload.expires = monotonic() + UPLOAD_TTL
        return upload

    async def close(self):
        tasks = [upload.task for upload in self.entries.values() if upload.task is not None]
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        if self.directory:
            self.directory.cleanup()
            self.directory = None
        self.entries.clear()
