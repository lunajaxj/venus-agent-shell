"""
Open WebUI 内部模块的替身（shim）。

原来的工具源码（owui_tools/*.py）在函数内部 `from open_webui.xxx import ...`，
这里提供同名模块，把"存到 Open WebUI 文件库并显示在聊天里"改成
"存到本地媒体目录并随 MCP 结果返回"，工具代码本身一行不改。
"""
