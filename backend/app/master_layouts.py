"""Column contracts for the five masters, independent of transport operation."""

import json
import re
from datetime import date, datetime
from decimal import Decimal
from pathlib import Path

from app.analysts import ANALYST_LAYOUTS

LAYOUTS = json.loads(Path(__file__).with_suffix(".json").read_text(encoding="utf-8"))["layouts"]


def stored_master_data(row):
    """Keep earlier typed operational values visible until explicitly overridden."""
    values = dict(row.master_data or {})
    legacy = {
        key: key
        for key in (
            "scs_security_status",
            "arrival_port",
            "vessel",
            "etd_origin_port",
            "actual_departure_port",
            "eta_arrival_port",
            "actual_arrival_port",
            "customs_appointment",
            "haulage_type",
        )
    }
    legacy.update(
        weight="weight_kg",
        packages="package_count",
        pieces="piece_count",
        export_invoice="export_invoice_reference",
    )
    for key, attribute in legacy.items():
        value = getattr(row, attribute, None)
        if key in values or value is None:
            continue
        if isinstance(value, datetime):
            value = value.isoformat(sep=" ", timespec="minutes")
        elif isinstance(value, date):
            value = value.isoformat()
        elif isinstance(value, Decimal):
            value = format(value, "f")
        values[key] = str(value)
    return values


def layout_code(owner):
    name = str(getattr(owner, "display_name", "")).strip().upper()
    return name if name in LAYOUTS else ANALYST_LAYOUTS.get(getattr(owner, "analyst_code", None))


def automatic_keys(code):
    if code in {"ANDREA", "DENI"}:
        return {"fx_i", "fx_z", "fx_aa", "fx_ae"}
    if code in {"MAG", "NAT"}:
        return {"fx_i", "fx_z", "fx_aa"}
    return {"fx_i"} if code == "ALEXA" else set()


def formula_keys(code):
    if not automatic_keys(code):
        return set()
    return {
        "fx_" + field["source_column"].lower()
        for field in LAYOUTS[code]["fields"]
        if field["kind"] in {"text", "date"} and field["key"] != "reference_raw"
    }


def transferable_formula(key, mode, origin, destination):
    """Keep the result as a literal if the formula has no equivalent in the target master."""
    if not key.startswith("fx_"):
        return True
    if not mode or key not in formula_keys(destination):
        return False
    if mode in {"manual", "auto"}:
        return key in automatic_keys(destination)
    columns = [
        {f.get("source_column"): f["key"] for f in LAYOUTS[code]["fields"]}
        for code in (origin, destination)
    ]
    expression = re.sub(r'"(?:[^"]|"")*"', "", mode)
    if re.search(r"[A-Z]+\$?\d+", expression, re.I):
        return False
    letters = [key[3:].upper(), *re.findall(r"([A-Z]+)@", expression.upper())]
    return all(c in columns[0] and columns[0][c] == columns[1].get(c) for c in letters)


def merge_master_data(owner, current, changes):
    layout = LAYOUTS.get(layout_code(owner))
    fields = {
        f["key"].removeprefix("master."): f
        for f in (layout or {}).get("fields", [])
        if f["key"].startswith("master.")
    }
    result = dict(current or {})
    for key, value in changes.items():
        if key.startswith("fx_"):
            if key not in formula_keys(layout_code(owner)):
                raise ValueError("Esa columna no admite fórmulas en este master.")
            if value is None:
                result.pop(key, None)
            elif (value in {"manual", "auto"} and key in automatic_keys(layout_code(owner))) or (
                value.startswith("=") and len(value) <= 256 and not any(ord(c) < 32 for c in value)
            ):
                result[key] = value
            else:
                raise ValueError("Fórmula inválida o demasiado larga.")
            continue
        field = fields.get(key)
        if field is None:
            raise ValueError(f"El campo {key} no pertenece al master de este responsable")
        value = value.strip() if isinstance(value, str) else value
        if field["kind"] == "sequence":
            if not value:
                result[key] = None
                continue
            if value != result.get(key):
                raise ValueError("No se permite cambiar manualmente el SEC.")
            continue
        if value is not None and len(value) > field["max"]:
            raise ValueError(f"{field['label']}: máximo {field['max']} caracteres")
        if value and field["kind"] == "date":
            try:
                if date.fromisoformat(value).isoformat() != value:
                    raise ValueError()
            except ValueError:
                raise ValueError(f"{field['label']}: captura una fecha válida") from None
        if value and field.get("options") and value != result.get(key):
            value = value.upper()
            if value not in {option["value"] for option in field["options"]}:
                raise ValueError(f"{field['label']}: selecciona una opción de la lista")
        result[key] = value or None
    if len(json.dumps(result, ensure_ascii=False)) > 64000:
        raise ValueError("Los datos de este registro superan 64 KB")
    return result


def merge_cell_fills(owner, current, changes):
    layout = LAYOUTS.get(layout_code(owner), {})
    fields = {field["key"] for field in layout.get("fields", [])}
    if changes.keys() - fields:
        raise ValueError("Selecciona columnas del master de este responsable.")
    fills = dict(current)
    for key, color in changes.items():
        if color is None:
            fills.pop(key, None)
        else:
            fills[key] = color.lower()
    return fills


def master_changes(before, after, code=None):
    """Expose the changed columns individually without rewriting stored audit evidence."""
    layouts = [LAYOUTS[code]] if code in LAYOUTS else LAYOUTS.values()
    labels = {f["key"]: f["label"] for layout in layouts for f in layout["fields"]}
    old, new = before or {}, after or {}
    return [
        dict(
            field="master." + key,
            label=labels.get("master." + key, key),
            before=old.get(key),
            after=new.get(key),
        )
        for key in sorted(old.keys() | new.keys())
        if old.get(key) != new.get(key)
    ]
