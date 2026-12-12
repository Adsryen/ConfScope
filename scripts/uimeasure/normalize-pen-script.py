#!/usr/bin/env python3
"""把代理生成的 pen 执行脚本里 pen 不认的属性修掉（离线桩能过、真机报错的那些）。

注意：下面这些属性 pen 都支持，而且都是「排版正确」的必要条件，不要删：
- textGrowth：长文本在固定宽度内换行的开关，删了会横向溢出（看起来像内容重叠）
- textAlign / textAlignVertical：文本在自身框内的水平/垂直对齐，删了文字就贴在左上角
"""
import re, sys, pathlib

RULES = [
    (r"strokeWidth:\{[^}]*\}", "strokeWidth:1"),
    (r"cornerRadius:\[[^\]]*\]", "cornerRadius:6"),
    ('justifyContent:"space_between"', 'justifyContent:"space-between"'),
    (r',?\s*lineHeight:[\d.]+', ""),
]

def fix(text):
    for pat, rep in RULES:
        text = re.sub(pat, rep, text)
    return text

for path in sys.argv[1:]:
    q = pathlib.Path(path)
    q.write_text(fix(q.read_text(encoding="utf-8")), encoding="utf-8")
    print("normalized", q.name)
