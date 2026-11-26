"""Chats 替身：读写 data/chats/<chat_id>.json，字段结构模仿 Open WebUI。"""
from types import SimpleNamespace

from open_webui import _store


class Chats:
    @staticmethod
    async def get_chat_by_id(chat_id):
        return SimpleNamespace(id=chat_id, chat=_store.load_chat(chat_id))

    @staticmethod
    async def get_message_by_id_and_message_id(chat_id, message_id):
        chat = _store.load_chat(chat_id)
        return ((chat.get("history") or {}).get("messages") or {}).get(message_id)

    @staticmethod
    async def upsert_message_to_chat_by_id_and_message_id(chat_id, message_id, message, touch=True):
        chat = _store.load_chat(chat_id)
        msgs = chat.setdefault("history", {}).setdefault("messages", {})
        cur = msgs.get(message_id) or {"id": message_id, "role": "assistant", "timestamp": 0, "files": []}
        cur.update(message or {})
        msgs[message_id] = cur
        _store.save_chat(chat_id, chat)
        return cur

    @staticmethod
    async def insert_chat_files(chat_id, message_id, file_ids, user_id=None, db=None):
        for fid in file_ids or []:
            rec = _store.find_media(fid)
            if rec:
                _store.add_message_file(chat_id, message_id, rec)
