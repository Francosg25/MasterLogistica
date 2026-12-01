"""Map the visible Excel headers to an explicitly selected master layout."""

import re
import unicodedata
from collections import defaultdict
from dataclasses import dataclass
from datetime import date, datetime
from itertools import islice

from app.invoice_excel import invoice_date
from app.references import canonical_operation

MAX_RECORDS = 10000
HEADER_SCAN = 40
ERROR_VALUES = {"#NULL!", "#DIV/0!", "#VALUE!", "#REF!", "#NAME?", "#NUM!", "#N/A", "#SPILL!"}


def key(value):
    ascii_text = "".join(
        letter
        for letter in unicodedata.normalize("NFKD", str(value or ""))
        if not unicodedata.combining(letter)
    )
    return " ".join(re.findall("[A-Z0-9]+", ascii_text.upper()))


ALIASES = {
    "reference_raw": (
        "Referencia",
        "Referencia logística",
        "Reference #",
        "Reference Number",
        "Ref",
    ),
    "company_code": ("Empresa", "Company", "MXT/MXG", "Código de empresa"),
    "business_unit": ("Unidad de negocio", "Business Unit"),
    "operation_code": ("Tipo de operación", "Operación", "Operation Type", "Operation"),
    "process_code": ("Proceso", "Process", "Tipo de proceso"),
    "reference_year": ("Año de referencia", "Reference Year"),
    "department_code": ("Departamento", "Department"),
    "ship_date": ("Fecha de embarque", "Shipping Date", "Shipment Date"),
    "delivery_date": ("Fecha de entrega",),
    "eta": ("ETA", "ETA Zac"),
    "sender": ("Remitente", "Shipper"),
    "origin": ("Origen",),
    "consignee": ("Consignee", "Destinatario"),
    "destination": ("Destino", "Destination"),
    "status": ("Estado", "Status"),
    "comments": ("Comments", "Observaciones"),
    "carrier_broker_id": ("Carrier", "Transportista", "Carrier / Agente"),
    "shipping_line_id": ("Shipping Line",),
    "master.owner": ("Responsable",),
    "master.year": ("Año",),
    "master.month": ("Mes", "Month"),
    "master.currency": ("Moneda", "Currency"),
    "master.io": ("Importación / Exportación",),
    "master.pedimento": ("Número de pedimento",),
    "master.transport_document": ("AWB", "BL de transporte"),
    "master.ocean_bl": ("BL marítimo", "Ocean BL"),
    "master.container_number": ("Container", "Contenedor", "No. de contenedor"),
    "master.part_number": ("Part Number", "Número de parte"),
}
EXTRA_FIELDS = {
    "process_code": "Proceso",
    "department_code": "Departamento",
    "reference_year": "Año de referencia",
}
OPERATIONS = {
    key(f"{transport} {direction}"): code
    for transport, pairs in (
        ("Aéreo", ("AI", "AE")),
        ("Marítimo", ("SI", "SE")),
        ("Terrestre", ("LI", "LE")),
        ("Paquetería", ("PI", "PE")),
        ("Virtual", ("VI", "VE")),
    )
    for direction, code in zip(("Importación", "Exportación"), pairs, strict=True)
}
OPERATIONS.update(
    {
        "REGULARIZACION": "A3",
        "CAMBIO POR CTM SCRAP": "F4",
        "CAMBIO DE REGIMEN MAQUINARIA": "F5",
        "RECTIFICACION DE PEDIMENTO": "R1",
    }
)
STATUSES = {
    "BORRADOR": "DRAFT",
    "PROGRAMADO": "PLANNED",
    "EN TRANSITO": "IN_TRANSIT",
    "EN PUERTO": "AT_PORT",
    "EN ADUANA": "CUSTOMS",
    "ENTREGADO": "DELIVERED",
    "CANCELADO": "CANCELLED",
    "DRAFT": "DRAFT",
    "PLANNED": "PLANNED",
    "IN TRANSIT": "IN_TRANSIT",
    "AT PORT": "AT_PORT",
    "CUSTOMS": "CUSTOMS",
    "DELIVERED": "DELIVERED",
    "CANCELLED": "CANCELLED",
}
DIRECTION = {"IMPORTACION": "I", "ENTRADA": "I", "EXPORTACION": "O", "SALIDA": "O"}
AUTOMATIC = {"master.sec"}
ROW_MARKERS = {
    "master.owner",
    "master.week",
    "master.month",
    "master.year",
    "master.day",
    *AUTOMATIC,
}


@dataclass
class Headers:
    row: int
    mapping: dict
    ignored: list
    ambiguous: list
    labels: dict[str, str]


def inspect_sheet(rows, layout):
    fields = {f["key"]: f for f in layout["fields"]}
    for name, label in EXTRA_FIELDS.items():
        fields.setdefault(name, {"key": name, "label": label, "kind": "text"})
    index = defaultdict(list)
    for field in fields.values():
        for title in {key(field["label"]), *(key(a) for a in ALIASES.get(field["key"], ()))}:
            index[title].append(field)
    for number, values, _ in islice(rows, HEADER_SCAN):
        cells = [
            (column, str(value).strip()) for column, value in values.items() if value and key(value)
        ]
        matches = []
        for column, value in cells:
            title = key(value)
            if re.fullmatch(r"PEDIMENTO(?: \d+)+", title):
                title = "PEDIMENTO"
            matches.append((column, value, index.get(title, [])))
        if not any(
            any(field["key"] == "reference_raw" for field in fields) for _, _, fields in matches
        ):
            continue
        mapping, ignored, ambiguous = {}, [], []
        for column, value, possible in matches:
            if len(possible) > 1:
                possible = [field for field in possible if field.get("source_column") == column]
                if not possible:
                    ambiguous.append(f"{column} · {value}")
                    continue
            if not possible:
                ignored.append(f"{column} · {value}")
                continue
            field = possible[0]
            if field["key"] in mapping:
                ambiguous.append(f"{column} · {value}")
                continue
            mapping[field["key"]] = {**field, "column": column, "header": value}
        if len(mapping.keys() - AUTOMATIC) >= 2:
            labels = {column: value for column, value in values.items() if value is not None}
            return Headers(number, mapping, ignored, ambiguous, labels)
    return None


def original_row(cells, formulas, headers):
    return {
        "original_cells": {column: value for column, value in cells.items() if value is not None},
        "original_headers": headers.labels,
        "formula_columns": list(formulas),
    }


def qualified_operation(value):
    return OPERATIONS.get(key(value), canonical_operation(value))


def value_from_cell(value, field, date1904):
    text = (value or "").strip()
    if text in ERROR_VALUES:
        raise ValueError("contiene un error de Excel")
    if not text:
        return None
    if field["kind"] == "date":
        try:
            if re.match(r"^\d{4}-\d{2}-\d{2}[T ]", text):
                text = datetime.fromisoformat(text).date().isoformat()
            return invoice_date(text, date1904)
        except (ValueError, OverflowError):
            raise ValueError("usa una fecha válida de Excel o dd/mm/aaaa") from None
    if "\x00" in text:
        raise ValueError("contiene caracteres no válidos")
    if field.get("max") and len(text) > field["max"]:
        raise ValueError(f"máximo {field['max']} caracteres")
    if field["key"] == "master.io":
        text = DIRECTION.get(key(text), text)
    return text


def reference_year(value, ship_date):
    if value:
        match = re.fullmatch(r"(\d{2}|\d{4})(?:\.0+)?", value)
        if not match:
            raise ValueError("indica un año válido de 2000 a 2099")
        year = int(match[1])
        return year + 2000 if len(match[1]) == 2 else year
    return date.fromisoformat(ship_date).year if ship_date else None
