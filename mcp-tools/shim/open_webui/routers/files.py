"""upload_file_handler 替身：视频等文件存进媒体目录。"""
from types import SimpleNamespace

from open_webui import _store
from open_webui.routers.images import _notify


async def upload_file_handler(request, file, metadata=None, process=False, user=None, **kw):
    data = file.file.read() if hasattr(file, "file") else bytes(file)
    headers = getattr(file, "headers", None) or {}
    ct = getattr(file, "content_type", None) or headers.get("content-type") or "application/octet-stream"
    rec = _store.save_media(data, ct, getattr(file, "filename", "") or "")
    md = metadata or {}
    _store.add_message_file(md.get("chat_id"), md.get("message_id"), rec)
    _notify(rec)
    return SimpleNamespace(id=rec["id"], filename=rec["name"], path=rec["path"],
                           meta={"name": getattr(file, "filename", "") or rec["name"], "content_type": ct, "size": rec["size"]})
