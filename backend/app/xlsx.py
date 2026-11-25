"""Bounded, values-only reader for the workbook parts used by the imports."""

import io
import posixpath
import re
from collections.abc import Iterator
from contextlib import contextmanager
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZipFile

MAX_FILE = 10 * 1024 * 1024
NS = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
RID = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
CELL = re.compile(r"([A-Z]{1,3})\d+")


def read_xml(archive: ZipFile, path: str):
    raw = archive.read(path)
    declarations = raw.replace(b"\x00", b"").upper()
    if b"<!DOCTYPE" in declarations or b"<!ENTITY" in declarations:
        raise ValueError("XML no permitido en el archivo")
    return ET.fromstring(raw)


class Workbook:
    def __init__(self, archive: ZipFile):
        self.archive = archive
        book = read_xml(archive, "xl/workbook.xml")
        props = book.find("s:workbookPr", NS)
        self.date1904 = props is not None and props.get("date1904") in {"1", "true"}
        rels = {r.get("Id"): r for r in read_xml(archive, "xl/_rels/workbook.xml.rels")}
        self.sheets = {
            s.get("name"): rels.get(s.get(RID))
            for s in book.findall("s:sheets/s:sheet", NS)
            if s.get("name")
            and s.get("state", "visible") == "visible"
            and (r := rels.get(s.get(RID))) is not None
            and (not r.get("Type") or r.get("Type").endswith("/worksheet"))
        }
        self.shared = []
        if "xl/sharedStrings.xml" in archive.namelist():
            self.shared = [
                "".join(t.text or "" for t in s.findall(".//s:t", NS))
                for s in read_xml(archive, "xl/sharedStrings.xml")
            ]

    def rows(self, sheet: str) -> Iterator[tuple[int, dict, dict]]:
        relation = self.sheets[sheet]
        if relation.get("TargetMode") == "External":
            raise ValueError("No se permiten hojas externas")
        target = relation.get("Target", "")
        path = posixpath.normpath(target.lstrip("/") if target.startswith("/") else "xl/" + target)
        if not path.startswith("xl/worksheets/"):
            raise ValueError("Ruta de hoja inválida")
        data = read_xml(self.archive, path)
        for index, row in enumerate(data.findall("s:sheetData/s:row", NS), 1):
            number = int(row.get("r", index))
            values, formulas = {}, {}
            for cell in row.findall("s:c", NS):
                match = CELL.fullmatch(cell.get("r", ""))
                if not match:
                    continue
                column = match[1]
                node = cell.find("s:v", NS)
                value = node.text if node is not None else None
                if cell.get("t") == "s":
                    position = int(value)
                    if position < 0:
                        raise ValueError("Índice de texto no válido")
                    value = self.shared[position]
                elif cell.get("t") == "inlineStr":
                    value = "".join(t.text or "" for t in cell.findall(".//s:t", NS))
                values[column] = value
                formula = cell.find("s:f", NS)
                if formula is not None:
                    formulas[column] = formula.text or ""
            yield number, values, formulas


@contextmanager
def open_workbook(content: bytes):
    if len(content) > MAX_FILE:
        raise ValueError("El archivo supera 10 MB")
    try:
        archive = ZipFile(io.BytesIO(content))
    except BadZipFile:
        raise ValueError("Selecciona un archivo .xlsx válido") from None
    with archive:
        members = archive.infolist()
        if len(members) > 2000 or sum(x.file_size for x in members) > 100 * 1024 * 1024:
            raise ValueError("El contenido descomprimido supera el límite de lectura")
        if len({x.filename for x in members}) != len(members):
            raise ValueError("El archivo contiene entradas duplicadas")
        try:
            yield Workbook(archive)
        except (KeyError, IndexError, TypeError, ET.ParseError, BadZipFile, RuntimeError):
            raise ValueError("No se pudo leer la estructura del XLSX") from None
