# -*- coding: utf-8 -*-
"""
יוצר את האייקון של האפליקציה מתוך התמונה "אוכל שעושה שמח" (גרסה 2: עם האורחים והסירים)
(icons/photo-source.jpg): חותך ריבוע סביב הכוסות המשיקות ולוח הבשר.

הרצה:  python tools/make_icons.py   (מתוך התיקייה dinner-app)
יוצר את כל הגדלים שהטלפון והמחשב צריכים בתיקייה icons.
"""
from pathlib import Path
from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parent.parent / "icons"
photo = Image.open(OUT / "photo-source.jpg").convert("RGB")

# האזור שנחתך מהתמונה (שמאל, למעלה, ימין, למטה) – מעל הכיתוב שבתחתית
CROP = (398, 40, 998, 640)
# לגרסת "maskable" חותכים קצת יותר רחב, כי הטלפון מקצץ את השוליים בעצמו
CROP_WIDE = (368, 10, 1008, 650)


def square(box, size):
    return photo.crop(box).resize((size, size), Image.LANCZOS)


def rounded(img):
    # פינות מעוגלות לאייקון הרגיל
    mask = Image.new("L", img.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, img.size[0] - 1, img.size[1] - 1], radius=int(img.size[0] * 0.22), fill=255)
    out = Image.new("RGBA", img.size, (0, 0, 0, 0))
    out.paste(img, (0, 0), mask)
    return out


for size in (192, 512):
    rounded(square(CROP, size)).save(OUT / f"icon-{size}.png")
    square(CROP_WIDE, size).save(OUT / f"icon-maskable-{size}.png")
# לאייפון: ריבוע מלא (אייפון מעגל פינות לבד)
square(CROP, 180).save(OUT / "apple-touch-icon.png")
print("האייקונים נוצרו בתיקייה:", OUT)
