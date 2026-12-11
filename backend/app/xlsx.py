"""Bounded, values-only reader for the workbook parts used by the imports."""

import io
import posixpath
import re
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from xml.etree import ElementTree as ET
from xml.sax.saxutils import escape, quoteattr
from zipfile import ZIP_DEFLATED, BadZipFile, ZipFile

MAX_FILE = 10 * 1024 * 1024
MAX_MASTER_FILE = 128 * 1024 * 1024
MAX_MASTER_SHEET = 1024 * 1024 * 1024
NS = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
RID = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
CELL = re.compile(r"([A-Z]{1,3})\d+")
SHEET_NS = "{" + NS["s"] + "}"
SHEET_DATA = SHEET_NS + "sheetData"
ROW = SHEET_NS + "row"
CELL_TAG = SHEET_NS + "c"
VALUE_TAG = SHEET_NS + "v"
INLINE_TAG = SHEET_NS + "is"
FORMULA_TAG = SHEET_NS + "f"
TEXT_TAG = SHEET_NS + "t"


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
        for number, row in self.row_elements(sheet):
            if reference_column is not None:
                address = f"{reference_column}{number}"
                if not any(
                    cell.get("r") == address
                    and (cell.find(VALUE_TAG) is not None or cell.find(INLINE_TAG) is not None)
                    for cell in row.iterfind(CELL_TAG)
                ):
                    continue
            yield number, *self.cell_values(row)

    def row_elements(self, sheet: str) -> Iterator[tuple[int, ET.Element]]:
        relation = self.sheets[sheet]
        if relation.get("TargetMode") == "External":
            raise ValueError("No se permiten hojas externas")
        target = relation.get("Target", "")
        path = posixpath.normpath(target.lstrip("/") if target.startswith("/") else "xl/" + target)
        if not path.startswith("xl/worksheets/"):
            raise ValueError("Ruta de hoja inválida")
        if self.archive.getinfo(path).file_size > MAX_MASTER_SHEET:
            raise ValueError("La hoja descomprimida supera el límite de lectura")
        parent = None
        index = 0
        with self.archive.open(path) as stream:
            for event, node in ET.iterparse(WorksheetXML(stream), events=("start", "end")):
                if node.tag == SHEET_DATA:
                    parent = node if event == "start" else None
                elif event == "end" and node.tag == ROW and parent is not None:
                    index += 1
                    yield int(node.get("r", index)), node
                    parent.remove(node)

    def row_inputs(self, row, reference_column, marker_columns):
        """Read only the cached reference and nonempty literal inputs used to admit a row."""
        reference, literals = "", {}
        for cell in row:
            if not len(cell) or cell.tag != CELL_TAG:
                continue
            address = cell.get("r", "")
            column = address.rstrip("0123456789")
            if column == address or column in marker_columns:
                continue
            if column == reference_column:
                reference = (self.cell_value(cell) or "").strip()
            elif cell.find(FORMULA_TAG) is None:
                value = (self.cell_value(cell) or "").strip()
                if value:
                    literals[column] = value
        return reference, literals

    def cell_value(self, cell):
        node = cell.find(VALUE_TAG)
        value = node.text if node is not None else None
        kind = cell.get("t")
        if kind == "s" and value is not None:
            position = int(value)
            if position < 0:
                raise ValueError("Índice de texto no válido")
            return self.shared[position]
        if kind == "inlineStr":
            return "".join(node.text or "" for node in cell.iter(TEXT_TAG))
        return value

    def cell_values(self, row):
        values, formulas = {}, {}
        for cell in row.iterfind(CELL_TAG):
            match = CELL.fullmatch(cell.get("r", ""))
            if not match:
                continue
            column = match[1]
            values[column] = self.cell_value(cell)
            formula = cell.find(FORMULA_TAG)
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


def simple_workbook(sheet_name, rows):
    """Write a single small worksheet as literal text, preserving folios and leading zeros."""
    ns = NS["s"]
    office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    package = "http://schemas.openxmlformats.org/package/2006/relationships"
    sheet_rows = []
    for number, values in enumerate(rows, 1):
        cells = []
        for index, value in enumerate(values):
            address = f"{chr(65 + index)}{number}"
            if value is not None:
                cells.append(
                    f'<c r="{address}" t="inlineStr"><is><t>{escape(str(value))}</t></is></c>'
                )
        sheet_rows.append(f'<row r="{number}">{"".join(cells)}</row>')
    output = io.BytesIO()
    with ZipFile(output, "w", ZIP_DEFLATED) as book:
        book.writestr(
            "[Content_Types].xml",
            """
          <Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
            <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
            <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
            <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
          </Types>""",
        )
        book.writestr(
            "_rels/.rels",
            f'<Relationships xmlns="{package}"><Relationship Id="r1" Type="{office}/officeDocument" Target="xl/workbook.xml"/></Relationships>',
        )
        book.writestr(
            "xl/workbook.xml",
            f'<workbook xmlns="{ns}" xmlns:r="{office}"><sheets><sheet name={quoteattr(sheet_name)} sheetId="1" r:id="r1"/></sheets></workbook>',
        )
        book.writestr(
            "xl/_rels/workbook.xml.rels",
            f'<Relationships xmlns="{package}"><Relationship Id="r1" Type="{office}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
        )
        book.writestr(
            "xl/worksheets/sheet1.xml",
            f'<worksheet xmlns="{ns}"><sheetData>{"".join(sheet_rows)}</sheetData></worksheet>',
        )
    return output.getvalue()
