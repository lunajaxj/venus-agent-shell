"""手机版附件抽文字的自测（在容器里跑：docker exec luna-mcp python tests/test_extract.py）"""
import io
import zipfile

from openpyxl import Workbook

from luna_tools.mobile import extract_text


def office_zip(files: dict[str, str]) -> bytes:
    b = io.BytesIO()
    with zipfile.ZipFile(b, "w") as z:
        for n, t in files.items():
            z.writestr(n, t)
    return b.getvalue()


W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
docx = office_zip({"word/document.xml": f'<w:document {W}><w:body><w:p><w:r><w:t>第一段</w:t></w:r><w:r><w:t xml:space="preserve"> 继续 &amp; 结束</w:t></w:r></w:p><w:p><w:r><w:t>第二段</w:t></w:r></w:p></w:body></w:document>'})
A = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
pptx = office_zip({f"ppt/slides/slide{i}.xml": f"<p:sld {A}><a:p><a:r><a:t>幻灯片{i}</a:t></a:r></a:p></p:sld>" for i in (1, 2, 10)})
wb = Workbook()
ws = wb.active
ws.title = "利润"
ws.append(["月份", "收入"])
ws.append(["7月", 12345.6])
xb = io.BytesIO()
wb.save(xb)

cases = {
    "a.docx": docx, "b.pptx": pptx, "c.xlsx": xb.getvalue(),
    "d.txt": "中文 GBK 文本".encode("gbk"), "e.csv": "名字,值\n甲,1\n".encode("utf-8"),
}
for name, data in cases.items():
    print(f"== {name}\n{extract_text(name, '', data)}")
for bad in ("x.doc", "y.bin"):
    try:
        extract_text(bad, "", b"\x00\x01\x02" * 100)
        print("!! 应该报错", bad)
    except ValueError as e:
        print(f"== {bad} 正确报错：{e}")
