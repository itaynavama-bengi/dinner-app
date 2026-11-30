# -*- coding: utf-8 -*-
"""
מצייר את האייקון של האפליקציה: שולחן עגול לבן, ו-12 חברים (עיגולים צבעוניים) מסביבו,
על רקע סגול סלק. במרכז השולחן – "מנה" בצהוב כורכום עם עלה ירוק.

הרצה:  python tools/make_icons.py   (מתוך התיקייה dinner-app)
יוצר את כל הגדלים שהטלפון והמחשב צריכים בתיקייה icons.
"""
import math
from pathlib import Path
from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / "icons"
BIG = 1024  # מציירים בגדול ומקטינים – כך הקצוות יוצאים חלקים

BEET, BEET_2 = (142, 44, 107), (184, 64, 140)
TURMERIC, HERB, PINK = (242, 183, 5), (47, 168, 107), (240, 163, 211)
WHITE = (255, 253, 251)


def draw_icon(scale_content=1.0, rounded=True):
    img = Image.new("RGBA", (BIG, BIG), (0, 0, 0, 0))

    # רקע: מעבר צבע אלכסוני מסגול כהה לסגול בהיר
    grad = Image.new("RGBA", (BIG, BIG))
    gp = grad.load()
    for y in range(BIG):
        for x in range(BIG):
            t = (x + y) / (2 * BIG)
            gp[x, y] = tuple(int(BEET[i] + (BEET_2[i] - BEET[i]) * t) for i in range(3)) + (255,)
    mask = Image.new("L", (BIG, BIG), 0)
    md = ImageDraw.Draw(mask)
    if rounded:
        md.rounded_rectangle([0, 0, BIG - 1, BIG - 1], radius=int(BIG * 0.22), fill=255)
    else:
        md.rectangle([0, 0, BIG, BIG], fill=255)
    img.paste(grad, (0, 0), mask)

    d = ImageDraw.Draw(img)
    c = BIG / 2
    s = scale_content

    def circle(cx, cy, r, fill):
        d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=fill)

    # 12 חברים מסביב לשולחן, בשלושה צבעים מתחלפים
    seat_r, ring = BIG * 0.05 * s, BIG * 0.34 * s
    colors = [TURMERIC, HERB, PINK]
    for i in range(12):
        a = math.radians(i * 30 - 90)
        circle(c + ring * math.cos(a), c + ring * math.sin(a), seat_r, colors[i % 3])

    # השולחן העגול
    circle(c, c, BIG * 0.24 * s, WHITE)
    # הצלחת במרכז: עיגול כורכום עם שוליים בהירים
    circle(c, c, BIG * 0.105 * s, TURMERIC)
    circle(c, c, BIG * 0.075 * s, (250, 214, 92))
    # מזלג משמאל לצלחת
    fx, top, bot = c - BIG * 0.155 * s, c - BIG * 0.12 * s, c + BIG * 0.13 * s
    hw = BIG * 0.012 * s
    d.rounded_rectangle([fx - hw, c - BIG * 0.03 * s, fx + hw, bot], radius=hw, fill=BEET)
    d.rounded_rectangle([fx - BIG * 0.032 * s, c - BIG * 0.06 * s, fx + BIG * 0.032 * s, c - BIG * 0.02 * s], radius=hw, fill=BEET)
    for k in (-1, 0, 1):
        tx = fx + k * BIG * 0.024 * s
        d.rounded_rectangle([tx - BIG * 0.007 * s, top, tx + BIG * 0.007 * s, c - BIG * 0.04 * s], radius=BIG * 0.007 * s, fill=BEET)
    # סכין מימין לצלחת
    kx = c + BIG * 0.155 * s
    d.rounded_rectangle([kx - hw, c - BIG * 0.01 * s, kx + hw, bot], radius=hw, fill=BEET)
    d.pieslice([kx - BIG * 0.03 * s, top, kx + BIG * 0.03 * s, c + BIG * 0.03 * s], 180, 270, fill=BEET)
    d.rectangle([kx - BIG * 0.0 * s, top + BIG * 0.0 * s, kx + hw, c], fill=BEET)
    return img


def save(img, size, name):
    img.resize((size, size), Image.LANCZOS).save(OUT / name)


OUT.mkdir(exist_ok=True)
normal = draw_icon(1.0, rounded=True)
# גרסת "maskable": הטלפון חותך אותה לעיגול/ריבוע בעצמו, אז הרקע מלא והתוכן קצת קטן יותר
maskable = draw_icon(0.82, rounded=False)
# לאייפון: רקע מלא (אייפון מעגל פינות לבד)
apple = draw_icon(0.92, rounded=False)

save(normal, 192, "icon-192.png")
save(normal, 512, "icon-512.png")
save(maskable, 192, "icon-maskable-192.png")
save(maskable, 512, "icon-maskable-512.png")
save(apple, 180, "apple-touch-icon.png")
print("האייקונים נוצרו בתיקייה:", OUT)
