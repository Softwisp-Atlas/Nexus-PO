"""
Nexus Engitech - Export Invoice PDF Generator
=============================================
Production-ready single-page A4 vector invoice.
Matches official commercial export invoice layout.

Usage
-----
# Python
from invoice_generator import generate_invoice

pdf_bytes = generate_invoice(data)                 # -> bytes
generate_invoice(data, "invoice.pdf")              # -> file

# CLI
python invoice_generator.py data.json output.pdf

Requirements
------------
pip install reportlab svglib

Logo
----
Place your SVG next to this file as:  NEXUS_ENGITECH.svg
"""

from __future__ import annotations

import io
import json
import os
import sys
from typing import Any, Dict, List, Optional

from reportlab.graphics import renderPDF
from reportlab.lib.pagesizes import A4
from reportlab.lib.utils import simpleSplit
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas
from svglib.svglib import svg2rlg

# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------
HERE = os.path.dirname(os.path.abspath(__file__))
LOGO_SVG = os.path.join(HERE, "NEXUS_ENGITECH.svg")

# ---------------------------------------------------------------------------
# Company (FIXED)
# ---------------------------------------------------------------------------
COMPANY = {
    "name": "Nexus Engitech",
    "address": [
        "Shed No. 3, Plot No. 5, Balaji Industrial Zone B,",
        "Ganga Forging Gate Road, Shapar-Veraval,",
        "Gujarat - 360026 (India)",
    ],
    "phone": "+91 9909997045",
    "emails": ["info-de@nexusengitech.com", "vaibhav@nexusengitech.com"],
    "website": "www.nexusengitech.com",
    "germany_office": "Unterschlei\u00dfheim, Bayern, Deutschland",
}

NAVY = (0x28 / 255, 0x27 / 255, 0x65 / 255)

# ---------------------------------------------------------------------------
# Fonts - Liberation Sans (or Arial / Helvetica fallback)
# ---------------------------------------------------------------------------
FONT_DIRS = [
    os.path.join(HERE, "fonts"),
    "/usr/share/fonts/truetype/liberation/",
    "/usr/share/fonts/liberation/",
    "C:/Windows/Fonts/",
    "/Library/Fonts/",
]


def _register_fonts():
    sets = [
        ("LiberationSans-Regular.ttf", "LiberationSans-Bold.ttf", "LiberationSans-Italic.ttf"),
        ("arial.ttf", "arialbd.ttf", "ariali.ttf"),
    ]
    for d in FONT_DIRS:
        for r, b, i in sets:
            paths = [os.path.join(d, f) for f in (r, b, i)]
            if all(os.path.exists(p) for p in paths):
                pdfmetrics.registerFont(TTFont("NX-R", paths[0]))
                pdfmetrics.registerFont(TTFont("NX-B", paths[1]))
                pdfmetrics.registerFont(TTFont("NX-I", paths[2]))
                return "NX-R", "NX-B", "NX-I"
    return "Helvetica", "Helvetica-Bold", "Helvetica-Oblique"


# ---------------------------------------------------------------------------
# Amount in words & currency helpers
# ---------------------------------------------------------------------------
_ONES = (
    "Zero One Two Three Four Five Six Seven Eight Nine Ten Eleven Twelve "
    "Thirteen Fourteen Fifteen Sixteen Seventeen Eighteen Nineteen"
).split()
_TENS = "_ _ Twenty Thirty Forty Fifty Sixty Seventy Eighty Ninety".split()


def _below_1000(n: int) -> str:
    out: List[str] = []
    if n >= 100:
        out.append(_ONES[n // 100] + " Hundred")
        n %= 100
    if n >= 20:
        out.append(_TENS[n // 10] + (" " + _ONES[n % 10] if n % 10 else ""))
    elif n > 0:
        out.append(_ONES[n])
    return " ".join(out)


def number_to_words(n: int, indian: bool = False) -> str:
    if n == 0:
        return "Zero"
    if indian:
        parts: List[str] = []
        for div, name in ((10_000_000, "Crore"), (100_000, "Lakh"), (1_000, "Thousand")):
            if n >= div:
                parts.append(_below_1000(n // div) + " " + name)
                n %= div
        if n:
            parts.append(_below_1000(n))
        return " ".join(parts)
    parts = []
    for div, name in ((1_000_000_000, "Billion"), (1_000_000, "Million"), (1_000, "Thousand")):
        if n >= div:
            parts.append(_below_1000(n // div) + " " + name)
            n %= div
    if n:
        parts.append(_below_1000(n))
    return " ".join(parts)


_CURRENCY_WORDS = {
    "INR": ("Rupee", "Rupees", "Paisa", "Paise", True),
    "\u20b9": ("Rupee", "Rupees", "Paisa", "Paise", True),
    "RS": ("Rupee", "Rupees", "Paisa", "Paise", True),
    "EUR": ("Euro", "Euros", "Cent", "Cents", False),
    "\u20ac": ("Euro", "Euros", "Cent", "Cents", False),
    "USD": ("Dollar", "Dollars", "Cent", "Cents", False),
    "$": ("Dollar", "Dollars", "Cent", "Cents", False),
    "GBP": ("Pound", "Pounds", "Penny", "Pence", False),
    "\u00a3": ("Pound", "Pounds", "Penny", "Pence", False),
}


def amount_in_words(amount: float, currency_or_major: str = "INR", minor: Optional[str] = None) -> str:
    key = (currency_or_major or "INR").strip()
    upper = key.upper()
    if minor is None and (upper in _CURRENCY_WORDS or key in _CURRENCY_WORDS):
        singular, plural, sub_s, sub_p, indian = _CURRENCY_WORDS.get(upper) or _CURRENCY_WORDS[key]
    else:
        singular = plural = key
        sub_s = sub_p = minor or "Cents"
        indian = False
    total_minor = int(round(amount * 100))
    whole, sub = divmod(total_minor, 100)
    major_word = singular if whole == 1 else plural
    s = f"{number_to_words(whole, indian=indian)} {major_word}"
    if sub:
        sub_word = sub_s if sub == 1 else sub_p
        s += f" and {number_to_words(sub, indian=indian)} {sub_word}"
    return s + " Only"


def _fmt(v: float, dec: int = 2, indian: bool = False) -> str:
    if not indian:
        return f"{v:,.{dec}f}"
    sign = "-" if v < 0 else ""
    av = abs(v)
    formatted = f"{av:.{dec}f}"
    whole, _, frac = formatted.partition(".")
    if len(whole) > 3:
        head, tail = whole[:-3], whole[-3:]
        groups: List[str] = []
        while len(head) > 2:
            groups.append(head[-2:])
            head = head[:-2]
        if head:
            groups.append(head)
        whole = ",".join(reversed(groups)) + "," + tail
    return f"{sign}{whole}{'.' + frac if frac else ''}"


# ---------------------------------------------------------------------------
# Main generator
# ---------------------------------------------------------------------------
def generate_invoice(data: Dict[str, Any], out_path: Optional[str] = None) -> Optional[bytes]:
    """
    Generate Export Invoice PDF.

    Parameters
    ----------
    data : dict
        All dynamic fields (see sample_invoice.json / blank_invoice.json).
    out_path : str, optional
        If given -> write PDF to disk and return None.
        If None  -> return PDF as bytes.

    Returns
    -------
    bytes | None
    """
    R, B, I = _register_fonts()
    W, H = A4

    # Margins & layout constants
    X0, X1 = 26, W - 26
    TOP, BOT = 26, H - 26
    SPLIT = 320
    STRIP = X0 + 15
    LW = 0.75
    cur = data.get("currency_symbol") or "\u20b9"
    currency_code = (data.get("currency") or ("INR" if cur in ("\u20b9", "INR", "Rs") else cur)).strip()
    use_indian_fmt = currency_code.upper() in ("INR", "RS", "\u20b9") or cur in ("\u20b9", "INR", "Rs")

    buf = io.BytesIO() if out_path is None else None
    c = canvas.Canvas(buf if buf else out_path, pagesize=A4)
    c.setTitle(f"Export Invoice {data.get('invoice_no', '')} - {COMPANY['name']}")
    c.setAuthor(COMPANY["name"])
    c.setLineWidth(LW)

    # ---- helpers ---------------------------------------------------------
    def Y(t: float) -> float:
        return H - t

    def hline(t: float, xa: float = X0, xb: float = X1) -> None:
        c.line(xa, Y(t), xb, Y(t))

    def vline(x: float, ta: float, tb: float) -> None:
        c.line(x, Y(ta), x, Y(tb))

    def text(x, t, s, font=R, size=8, align="l", color=(0, 0, 0)):
        c.setFillColorRGB(*color)
        c.setFont(font, size)
        {"l": c.drawString, "c": c.drawCentredString, "r": c.drawRightString}[align](x, Y(t), str(s))
        c.setFillColorRGB(0, 0, 0)

    def vertical_label(t0, t1, label):
        c.saveState()
        c.translate(X0 + 10, Y((t0 + t1) / 2))
        c.rotate(90)
        c.setFont(B, 8)
        c.drawCentredString(0, -2, label)
        c.restoreState()

    def cell_label(xa, xb, ta, tb, label, value=None):
        w = (xb - xa) - 8
        text((xa + xb) / 2, ta + 10, label, size=7.2, align="c")
        if value:
            vlines = wrap(value, B, 8.0, w)[:2]
            for idx, vln in enumerate(vlines):
                text((xa + xb) / 2, ta + 22 + idx * 9.5, vln, B, 8.0, "c")

    def fit_text(x, t, s, max_w, font=R, size=7.8, align="r"):
        chosen = size
        while chosen > 5.2 and c.stringWidth(str(s), font, chosen) > max_w:
            chosen -= 0.4
        text(x, t, s, font=font, size=chosen, align=align)

    def wrap(s, font, size, width):
        return simpleSplit(str(s), font, size, width)

    # ------------------------------------------------------------------
    # OUTER FRAME + TITLE
    # ------------------------------------------------------------------
    c.rect(X0, Y(BOT), X1 - X0, BOT - TOP)
    text((X0 + X1) / 2, TOP + 16, "EXPORT INVOICE", B, 13, "c")
    t = TOP + 24
    hline(t)

    # ------------------------------------------------------------------
    # EXPORTER BLOCK
    # ------------------------------------------------------------------
    EXP_B = t + 108
    vline(STRIP, t, EXP_B)
    vertical_label(t, EXP_B, "Exporter")

    # Logo (safe)
    logo_w = 0
    if os.path.exists(LOGO_SVG):
        try:
            d = svg2rlg(LOGO_SVG)
            target = 90
            sc = target / d.width
            d.scale(sc, sc)
            d.width *= sc
            d.height *= sc
            renderPDF.draw(d, c, STRIP + 5, Y(t + (EXP_B - t + d.height) / 2 - 3))
            logo_w = target + 8
        except Exception as e:
            print(f"[invoice] Logo warning: {e}", file=sys.stderr)

    tx = STRIP + 5 + logo_w
    text(tx, t + 14, COMPANY["name"], B, 11, color=NAVY)
    yy = t + 27
    for ln in COMPANY["address"]:
        text(tx, yy, ln, size=7.8)
        yy += 10
    text(tx, t + 60, f"Tel : {COMPANY['phone']}", size=7.8)
    text(tx, t + 70, COMPANY["emails"][0], size=7.8)
    text(tx, t + 80, COMPANY["emails"][1], size=7.8)
    text(tx, t + 90, COMPANY["website"], size=7.8)
    text(tx, t + 101, f"GSTIN : {data.get('gstin') or '______________________'}", B, 7.8)

    # Right side - invoice meta
    vline(SPLIT, t, EXP_B)
    vline(X1 - 115, t, t + 38)
    hline(t + 38, SPLIT, X1)

    text(SPLIT + 5, t + 12, "Invoice No.", size=8)
    text(SPLIT + 55, t + 12, ":", B, 8)
    text(SPLIT + 62, t + 12, data.get("invoice_no", ""), B, 8.5)

    text(SPLIT + 5, t + 26, "Date", size=8)
    text(SPLIT + 55, t + 26, ":", B, 8)
    text(SPLIT + 62, t + 26, data.get("date", ""), B, 8.5)

    text(X1 - 110, t + 12, "Exporter's Ref. No. :", size=7.8)
    for idx, rln in enumerate(wrap(data.get("exporter_ref", ""), B, 8, 105)[:2]):
        text(X1 - 110, t + 24 + idx * 10, rln, B, 8)

    text(SPLIT + 5, t + 50, "Other Reference(s) :", size=8)
    refs = [
        ("IEC No.", "iec_no", True),
        ("CEC No.", "cec_no", True),
        ("Udyog Reg. No.", "udyog_reg_no", False),
        ("LUT / ARN No.", "lut_arn_no", False),
    ]
    for i, (lab, key, bold) in enumerate(refs):
        yv = t + 64 + i * 11
        text(SPLIT + 5, yv, lab, B if bold else R, 8)
        text(SPLIT + 78, yv, ":", B, 8)
        text(SPLIT + 86, yv, data.get(key, ""), size=8)

    t = EXP_B
    hline(t)

    # ------------------------------------------------------------------
    # CONSIGNEE / BUYER
    # ------------------------------------------------------------------
    CON_B = t + 88
    vline(STRIP, t, CON_B)
    vertical_label(t, CON_B, "Consignee")
    vline(SPLIT, t, CON_B)

    yy = t + 12
    for i, ln in enumerate((data.get("consignee") or [])[:7]):
        text(STRIP + 6, yy, ln, B if i == 0 else R, 8.2)
        yy += 11

    text(SPLIT + 5, t + 12, "Buyer (if other than consignee) :", size=8)
    yy = t + 24
    for ln in (data.get("buyer") or [])[:6]:
        text(SPLIT + 5, yy, ln, size=8)
        yy += 11

    t = CON_B
    hline(t)

    # ------------------------------------------------------------------
    # SHIPPING GRID
    # ------------------------------------------------------------------
    R1, R2, R3 = t + 32, t + 64, t + 96
    Q1 = X0 + (SPLIT - X0) / 2
    RM = SPLIT + (X1 - SPLIT) / 2

    vline(Q1, t, R3)
    vline(SPLIT, t, R3)
    vline(RM, t, R1)

    cell_label(X0, Q1, t, R1, "Pre-Carriage By", data.get("pre_carriage_by") or None)
    cell_label(Q1, SPLIT, t, R1, "Place of Receipt by Pre-Carrier", data.get("place_of_receipt") or None)
    cell_label(SPLIT, RM, t, R1, "Country of Origin of Goods", data.get("country_of_origin") or "INDIA")
    cell_label(RM, X1, t, R1, "Country of Final Destination", data.get("country_of_final_destination") or None)
    hline(R1)

    cell_label(X0, Q1, R1, R2, "Vessel / Flight No.", data.get("vessel_flight_no") or None)
    cell_label(Q1, SPLIT, R1, R2, "Port of Loading", data.get("port_of_loading") or None)
    text(SPLIT + 5, R1 + 12, "Terms of Delivery & Payment :", size=8)
    text(SPLIT + 5, R1 + 24, data.get("terms_of_delivery", ""), B, 8.5)
    hline(R2, X0, SPLIT)

    cell_label(X0, Q1, R2, R3, "Port of Discharge", data.get("port_of_discharge") or None)
    cell_label(Q1, SPLIT, R2, R3, "Final Destination", data.get("final_destination") or None)
    text((SPLIT + X1) / 2, R2 + 10, data.get("payment_terms", "DAYS FROM THE DATE OF INVOICE"), B, 8, "c")

    t = R3
    hline(t)

    # ------------------------------------------------------------------
    # GOODS TABLE
    # ------------------------------------------------------------------
    CX = [X0, 104, 320, 370, 430, 494, X1]
    HDR_B = t + 36
    GOODS_B = BOT - 174

    hline(HDR_B)
    for x in CX[1:-1]:
        vline(x, t, GOODS_B)

    mid = lambda a, b: (CX[a] + CX[b]) / 2
    text(mid(0, 1), t + 12, "Marks & Nos. /", size=7.5, align="c")
    text(mid(0, 1), t + 22, "Contract No.", size=7.5, align="c")
    text(mid(1, 2), t + 17, "Description of Goods", size=8.5, align="c")
    text(mid(2, 3), t + 12, "Quantity", size=7.5, align="c")
    text(mid(2, 3), t + 22, "(in Nos.)", size=7.5, align="c")
    text(mid(3, 4), t + 12, "Weight", size=7.5, align="c")
    text(mid(3, 4), t + 22, "(Kgs.)", size=7.5, align="c")
    text(mid(4, 5), t + 10, "Rate", size=7.5, align="c")
    text(mid(4, 5), t + 20, f"{cur} {currency_code}", B, 6.8, "c")
    text(mid(4, 5), t + 29, "(Ex-Works)", B, 6.2, "c")
    text(mid(5, 6), t + 10, "Amount", size=7.5, align="c")
    text(mid(5, 6), t + 20, f"{cur} {currency_code}", B, 6.8, "c")
    text(mid(5, 6), t + 29, "(Ex-Works)", B, 6.2, "c")

    dx = CX[1] + 5
    text(dx, HDR_B + 13, data.get("goods_heading") or "CAST, FORGED & PRECISION MACHINED COMPONENTS", B, 8.2)
    text(dx, HDR_B + 24, f"(H.S. CODE NO. {data.get('hs_code') or '______________'} )", B, 8)

    # Line items
    y = HDR_B + 40
    limit = GOODS_B - 68
    tot_qty = tot_wt = tot_amt = 0.0

    for it in data.get("items") or []:
        qty = float(it.get("qty") or 0)
        wt = float(it.get("weight") or 0)
        rate = float(it.get("rate") or 0)
        amt = round(qty * rate, 2)
        tot_qty += qty
        tot_wt += wt
        tot_amt += amt

        lines = wrap(it.get("description", ""), R, 8, CX[2] - dx - 4)
        mlines = wrap(it.get("marks", ""), R, 7.5, CX[1] - CX[0] - 8) if it.get("marks") else []
        need = max(len(lines), len(mlines), 1) * 10 + 4
        if y + need > limit:
            raise ValueError("Too many / too long line items for a single-page invoice")

        for k, ln in enumerate(mlines):
            text(CX[0] + 4, y + k * 10, ln, size=7.5)
        for k, ln in enumerate(lines):
            text(dx, y + k * 10, ln, size=8)

        fit_text(CX[3] - 4, y, _fmt(qty, 0 if qty == int(qty) else 2, indian=use_indian_fmt), CX[3] - CX[2] - 8, size=7.8)
        fit_text(CX[4] - 4, y, _fmt(wt, 3) if wt else "", CX[4] - CX[3] - 8, size=7.8)
        fit_text(CX[5] - 4, y, _fmt(rate, 2, indian=use_indian_fmt), CX[5] - CX[4] - 8, size=7.8)
        fit_text(CX[6] - 4, y, _fmt(amt, 2, indian=use_indian_fmt), CX[6] - CX[5] - 8, size=7.8)
        y += need

    # Tax note + origin declaration
    nb = GOODS_B - 60
    text(dx, nb, data.get("tax_note") or "IGST PAID  /  EXPORT UNDER LUT (strike out whichever is not applicable)", size=7)
    exp_name = data.get("declaration_exporter_name") or COMPANY["name"]
    exp_iec = data.get("iec_no") or "______________"
    text(dx, nb + 12, f"The Exporter {exp_name} (IEC No. {exp_iec}),", size=7)
    for i, ln in enumerate([
        "of the products covered by this document declared that, except where",
        "otherwise clearly indicated, these products are of INDIAN preferential origin,",
        "according to rules of origin of the Generalized System of Preferences",
        "of the European Union and that the origin criterion met is \u201cP\u201d.",
    ]):
        text(dx, nb + 22 + i * 9.5, ln, size=7)

    hline(GOODS_B)

    # ------------------------------------------------------------------
    # TOTALS
    # ------------------------------------------------------------------
    TOT_B = GOODS_B + 24
    for x in CX[2:6]:
        vline(x, GOODS_B, TOT_B)
    vline(CX[1], GOODS_B, TOT_B)

    net_lines = wrap(f"Net Wt. :  {data.get('net_wt', '')}", R, 7.2, CX[1] - X0 - 8)[:2]
    for idx, nln in enumerate(net_lines):
        text(X0 + 4, GOODS_B + 10 + idx * 9, nln, size=7.2)
    text(CX[1] + 5, GOODS_B + 15, f"Gross Wt. :  {data.get('gross_wt', '')}", size=7.6)
    text(CX[2] - 4, GOODS_B + 15, "TOTAL", B, 7.8, "r")

    if data.get("items"):
        fit_text(CX[3] - 4, GOODS_B + 15, _fmt(tot_qty, 0 if tot_qty == int(tot_qty) else 2, indian=use_indian_fmt), CX[3] - CX[2] - 8, font=B, size=7.8)
        fit_text(CX[4] - 4, GOODS_B + 15, _fmt(tot_wt, 3) if tot_wt else "", CX[4] - CX[3] - 8, font=B, size=7.8)
        fit_text(CX[6] - 4, GOODS_B + 15, _fmt(tot_amt, 2, indian=use_indian_fmt), CX[6] - CX[5] - 8, font=B, size=8.2)

    hline(TOT_B)

    # ------------------------------------------------------------------
    # CASES + AMOUNT IN WORDS
    # ------------------------------------------------------------------
    CS_B = TOT_B + 38
    text(X0 + 5, TOT_B + 13, f"No. of Cases / Box :  {data.get('cases', '')}", size=8)
    text(X0 + 5, TOT_B + 25, f"Size :  {data.get('size', '')}", size=8)
    hline(CS_B)

    AW_B = CS_B + 22
    words = amount_in_words(tot_amt, currency_code) if data.get("items") else ""
    text(X0 + 5, CS_B + 14, f"Amount (in word) :  {words}", size=8.2)
    hline(AW_B)

    # ------------------------------------------------------------------
    # DECLARATION + SIGNATURE
    # ------------------------------------------------------------------
    text(X0 + 5, AW_B + 14, "We declare that this Invoice shows the actual price of the goods", size=7.8)
    text(X0 + 5, AW_B + 25, "described and that all particulars are true and correct.", size=7.8)

    nm = COMPANY["name"]
    nw = c.stringWidth(nm, B, 8)
    text(X1 - 5, AW_B + 14, nm, B, 8, "r", color=NAVY)
    text(X1 - 5 - nw - 4, AW_B + 14, "For,", R, 8, "r")
    text(X1 - 5, BOT - 14, "Authorised Signatory", size=8, align="r")

    text(X0 + 5, BOT - 14, f"Germany office: {COMPANY['germany_office']}  |  {COMPANY['website']}", I, 7, color=NAVY)
    c.setFont(I, 7)
    c.drawRightString(X1, Y(BOT) - 11, "Page 1 of 1")

    c.showPage()
    c.save()
    return buf.getvalue() if buf else None


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------
if __name__ == "__main__":
    if len(sys.argv) != 3:
        print("Usage: python invoice_generator.py data.json output.pdf")
        sys.exit(1)
    with open(sys.argv[1], encoding="utf-8") as f:
        generate_invoice(json.load(f), sys.argv[2])
    print("Saved ->", sys.argv[2])
