"""Files 替身：按 id 找媒体目录里的文件。"""
from types import SimpleNamespace

from open_webui import _store


class Files:
    @staticmethod
    async def get_file_by_id(file_id):
        rec = _store.find_media(file_id)
        if not rec:
            raise FileNotFoundError(f"媒体文件不存在：{file_id}")
        return SimpleNamespace(id=rec["id"], path=rec["path"], filename=rec["name"],
                               meta={"name": rec["name"], "content_type": rec["content_type"], "size": rec["size"]})
