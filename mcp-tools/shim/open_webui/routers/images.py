"""upload_image 替身：把生成/截图的图片存进媒体目录，并登记到对应聊天消息。"""
from types import SimpleNamespace

from open_webui import _store


def _notify(rec):
    """让本次调用的事件收集器知道产生了新文件（server 端读取后随结果返回）。"""
    try:
        from luna_tools.context import current_collector

        c = current_collector.get()
        if c is not None:
            c.produced(rec)
    except Exception:
        pass


async def upload_image(request, image_data, content_type, metadata, user, db=None):
    if image_data is None or content_type is None:
        raise ValueError("没有拿到图片数据")
    rec = _store.save_media(image_data, content_type)
    md = metadata or {}
    _store.add_message_file(md.get("chat_id"), md.get("message_id"), rec)
    _notify(rec)
    item = SimpleNamespace(id=rec["id"], filename=rec["name"], path=rec["path"], meta={"name": rec["name"], "content_type": content_type})
    return item, {"id": rec["id"], "url": _store.media_url(rec["name"]), "name": rec["name"], "content_type": content_type}
