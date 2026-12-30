"""Produce values-only Excel sheets. All untrusted labels are explicit inline strings."""

import re
from io import BytesIO
from xml.sax.saxutils import escape
from zipfile import ZIP_DEFLATED, ZipFile

from app.xlsx import NS

OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PACKAGE = "http://schemas.openxmlformats.org/package/2006/relationships"
STATES = {
    "booked": "Registrada",
    "ready": "Propuesta",
    "covered": "Cubierta",
    "review": "Revisar",
    "excluded": "Excluida",
}


def sheet(table, numbers):
    cols = "".join(
        f'<col min="{i}" max="{i}" width="{max(16, min(48, max(len(str(row[i - 1])) for row in table) + 3))}" customWidth="1"/>'
        for i in range(1, len(table[0]) + 1)
    )
    cells = []
    for i, row in enumerate(table, 1):
        fields = []
        for j, value in enumerate(row):
            addr = f"{chr(65 + j)}{i}"
            if i > 1 and j in numbers and value is not None:
                fields.append(f'<c r="{addr}" s="2"><v>{value}</v></c>')
            else:
                text = escape(
                    re.sub(
                        r"[\x00-\x08\x0b\x0c\x0e-\x1f]",
                        "",
                        str(value if value is not None else "")[:32000],
                    )
                )
                fields.append(
                    f'<c r="{addr}" s="{int(i == 1)}" t="inlineStr"><is><t>{text}</t></is></c>'
                )
        cells.append(f'<row r="{i}">{"".join(fields)}</row>')
    return f'<worksheet xmlns="{NS["s"]}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" state="frozen"/></sheetView></sheetViews><cols>{cols}</cols><sheetData>{"".join(cells)}</sheetData><autoFilter ref="A1:{chr(64 + len(table[0]))}{len(table)}"/></worksheet>'


def workbook(result):
    headers = [
        "Referencia",
        "Empresa",
        "Responsable",
        "Fecha",
        "Proveedor",
        "Concepto",
        "Cuenta",
        "Flujo",
        "BU original",
        "BU final",
        "Moneda",
        "Origen",
        "Base USD",
        "Aplicado USD",
        "Saldo USD",
        "Estado",
        "Facturas",
        "Observaciones",
        "Motivo",
        "BU del master",
        "Fila HT MASTER",
    ]
    opened = [headers]
    review = [headers]
    goals = [
        [
            "Empresa",
            "Cuenta",
            "Flujo",
            "BU",
            "Porcentaje",
            "Meta USD",
            "Asignado USD",
            "Diferencia USD",
            "Origen",
        ]
    ]
    summary = [
        ["Periodo", "Concepto", "USD"],
        [result["month"][:7], "Saldo registrado en USD", result["carried"]],
        ["", "Altas propuestas pendientes", result["added"]],
        ["", "Saldo previsto", result["total"]],
        ["", "Filas por revisar", result["review"]],
        ["", "Saldos sin convertir", result["missing"]],
    ]
    for r in result["rows"]:
        line = [
            r[k]
            for k in (
                "reference",
                "company",
                "owner",
                "date",
                "supplier",
                "concept",
                "account",
                "flow",
                "original",
                "unit",
                "currency",
                "amount",
                "usd",
                "billed",
                "balance",
            )
        ]
        line.extend(
            [
                STATES[r["state"]],
                ", ".join(r["invoices"]),
                r["reason"],
                r["note"],
                r.get("master_unit", ""),
                r.get("work_row"),
            ]
        )
        if r["state"] in ("ready", "booked"):
            opened.append(line)
        if r["state"] not in ("ready", "booked") or r["reason"]:
            review.append(line)
    for g in result["groups"]:
        for u in g["units"]:
            goals.append(
                [
                    g["company"],
                    g["account"],
                    g["flow"],
                    u["unit"],
                    u["percent"],
                    u["target"],
                    u["actual"],
                    u["difference"],
                    "Al registrar" if g.get("batch") else "Propuesta",
                ]
            )
    tabs = [
        ("Resumen", summary, {2}),
        ("Abiertas", opened, {11, 12, 13, 14}),
        ("Distribución", goals, {4, 5, 6, 7}),
        ("Control", review, {11, 12, 13, 14}),
    ]
    buf = BytesIO()
    with ZipFile(buf, "w", ZIP_DEFLATED) as z:
        content = "application/vnd.openxmlformats-officedocument.spreadsheetml."
        types = [
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
            f'<Override PartName="/xl/workbook.xml" ContentType="{content}sheet.main+xml"/>',
            f'<Override PartName="/xl/styles.xml" ContentType="{content}styles+xml"/>',
        ]
        rels = [f'<Relationship Id="style" Type="{OFFICE}/styles" Target="styles.xml"/>']
        sheets = []
        for i, (name, table, numbers) in enumerate(tabs, 1):
            path = f"worksheets/sheet{i}.xml"
            z.writestr("xl/" + path, sheet(table, numbers))
            types.append(f'<Override PartName="/xl/{path}" ContentType="{content}worksheet+xml"/>')
            rels.append(f'<Relationship Id="r{i}" Type="{OFFICE}/worksheet" Target="{path}"/>')
            sheets.append(f'<sheet name="{name}" sheetId="{i}" r:id="r{i}"/>')
        z.writestr(
            "[Content_Types].xml",
            f'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">{"".join(types)}</Types>',
        )
        z.writestr(
            "_rels/.rels",
            f'<Relationships xmlns="{PACKAGE}"><Relationship Id="r1" Type="{OFFICE}/officeDocument" Target="xl/workbook.xml"/></Relationships>',
        )
        z.writestr(
            "xl/_rels/workbook.xml.rels",
            f'<Relationships xmlns="{PACKAGE}">{"".join(rels)}</Relationships>',
        )
        z.writestr(
            "xl/workbook.xml",
            f'<workbook xmlns="{NS["s"]}" xmlns:r="{OFFICE}"><sheets>{"".join(sheets)}</sheets></workbook>',
        )
        z.writestr(
            "xl/styles.xml",
            f"""<styleSheet xmlns="{NS["s"]}"><numFmts count="1"><numFmt numFmtId="164" formatCode="#,##0.00##"/></numFmts>
<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Calibri"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF123E5B"/></patternFill></fill></fills>
<borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="3"><xf xfId="0"/><xf xfId="0" fontId="1" fillId="2" applyFill="1" applyFont="1"/><xf xfId="0" numFmtId="164" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>""",
        )
    return buf.getvalue()
