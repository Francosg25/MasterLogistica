"""Bounded, values-only reader for the workbook parts used by the imports."""

import io
import posixpath
import re
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from xml.etree import ElementTree as ET
from zipfile import BadZipFile, ZipFile

MAX_FILE = 10 * 1024 * 1024
MAX_MASTER_FILE = 128 * 1024 * 1024
MAX_MASTER_SHEET = 1024 * 1024 * 1024
NS = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
RID = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
CELL = re.compile(r"([A-Z]{1,3})\d+")


def read_xml(archive: ZipFile, path: str):
    if archive.getinfo(path).file_size > 100 * 1024 * 1024:
        raise ValueError("Un componente del libro supera el límite de lectura")
    raw = archive.read(path)
    declarations = raw.replace(b"\x00", b"").upper()
    if b"<!DOCTYPE" in declarations or b"<!ENTITY" in declarations:
        raise ValueError("XML no permitido en el archivo")
    return ET.fromstring(raw)


class WorksheetXML:
    """Reject declarations even when the XML parser reads them across two chunks."""

    def __init__(self, stream):
        self.stream = stream
        self.tail = b""

    def read(self, size):
        block = self.stream.read(size)
        text = self.tail + block.replace(b"\x00", b"").upper()
        if b"<!DOCTYPE" in text or b"<!ENTITY" in text:
            raise ValueError("XML no permitido en el archivo")
        self.tail = text[-9:]
        return block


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

    def rows(
        self, sheet: str, *, reference_column: str | None = None
    ) -> Iterator[tuple[int, dict, dict]]:
        relation = self.sheets[sheet]
        if relation.get("TargetMode") == "External":
            raise ValueError("No se permiten hojas externas")
        target = relation.get("Target", "")
        path = posixpath.normpath(target.lstrip("/") if target.startswith("/") else "xl/" + target)
        if not path.startswith("xl/worksheets/"):
            raise ValueError("Ruta de hoja inválida")
        if self.archive.getinfo(path).file_size > MAX_MASTER_SHEET:
            raise ValueError("La hoja descomprimida supera el límite de lectura")
        namespace = "{" + NS["s"] + "}"
        sheet_data, row_tag = namespace + "sheetData", namespace + "row"
        cell_tag, value_tag, text_tag = namespace + "c", namespace + "v", namespace + "is"
        parent = None
        index = 0
        with self.archive.open(path) as stream:
            for event, node in ET.iterparse(WorksheetXML(stream), events=("start", "end")):
                if node.tag == sheet_data:
                    parent = node if event == "start" else None
                elif event == "end" and node.tag == row_tag and parent is not None:
                    index += 1
                    number = int(node.get("r", index))
                    reference_cell = f"{reference_column}{number}"
                    if reference_column is None or any(
                        cell.get("r") == reference_cell
                        and (cell.find(value_tag) is not None or cell.find(text_tag) is not None)
                        for cell in node.iterfind(cell_tag)
                    ):
                        yield number, *self.cell_values(node)
                    parent.remove(node)

    def cell_values(self, row):
        values, formulas = {}, {}
        for cell in row.findall("s:c", NS):
            match = CELL.fullmatch(cell.get("r", ""))
            if not match:
                continue
            column = match[1]
            node = cell.find("s:v", NS)
            value = node.text if node is not None else None
            if cell.get("t") == "s" and value is not None:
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
        return values, formulas


@contextmanager
def open_workbook(content: bytes | Path):
    local_master = isinstance(content, Path)
    if local_master:
        if content.stat().st_size > MAX_MASTER_FILE:
            raise ValueError("El master supera 128 MB")
    elif len(content) > MAX_FILE:
        raise ValueError("El archivo supera 10 MB")
    try:
        archive = ZipFile(content if local_master else io.BytesIO(content))
    except BadZipFile:
        raise ValueError("Selecciona un archivo .xlsx válido") from None
    with archive:
        members = archive.infolist()
        if len(members) > 2000 or (
            not local_master and sum(x.file_size for x in members) > 100 * 1024 * 1024
        ):
            raise ValueError("El contenido descomprimido supera el límite de lectura")
        if len({x.filename for x in members}) != len(members):
            raise ValueError("El archivo contiene entradas duplicadas")
        try:
            yield Workbook(archive)
        except (KeyError, IndexError, TypeError, ET.ParseError, BadZipFile, RuntimeError):
            raise ValueError("No se pudo leer la estructura del XLSX") from None
