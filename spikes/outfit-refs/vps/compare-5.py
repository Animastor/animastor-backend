"""Test 5: 2c, 4 and 5 side by side. python3 -I compare-5.py <unpacked results> <faces.json of measure-5> <out dir>"""
import json,sys,os
from PIL import Image,ImageDraw,ImageFont
src,fj,out=sys.argv[1:4]; F=json.load(open(fj)); ft=ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",18)
I=lambda r:Image.open(f"{src}/images/{r}.png").convert("RGB")
def sheet(rows,name):
    W=max(sum(i.width+8 for _,i in r) for r in rows);H=sum(max(i.height for _,i in r)+30 for r in rows)
    c=Image.new("RGB",(W,H),"white");d=ImageDraw.Draw(c);y=0
    for r in rows:
        x=0
        for l,i in r: d.text((x+2,y+4),l,fill="black",font=ft);c.paste(i,(x,y+28));x+=i.width+8
        y+=max(i.height for _,i in r)+30
    c.save(f"{out}/{name}",quality=92)
def fit(i,h): return i.resize((round(i.width*h/i.height),h),Image.LANCZOS)
def face(r,j,s=560,m=1.2):
    x,y,w,h=F[r][j]["box"];q=max(w,h)*m/2
    return I(r).crop([int(v) for v in(x+w/2-q,y+h/2-q,x+w/2+q,y+h/2+q)]).resize((s,s),Image.LANCZOS)
for f,vs in(("CU",("2c","4")),("MS",("2c","4")),("FL",("2c","4","5")),("DL",("2c","4","5"))):
    ids=[[f"{f}-v{v}-{n}" for v in vs] for n in(1,2)]
    sheet([[(r,fit(I(r),900)) for r in row] for row in ids],f"cmp-{f}.jpg")
    for j in range(2 if f=="DL" else 1):
        sheet([[(f"{r}  {'YS'[j]}",face(r,j)) for r in row] for row in ids],f"face-{f}{'-S' if j else ''}.jpg")
