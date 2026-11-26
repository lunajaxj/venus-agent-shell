"""Users 替身：没有多用户，固定返回一个管理员。"""
from types import SimpleNamespace


class Users:
    @staticmethod
    async def get_user_by_id(user_id):
        return SimpleNamespace(id=str(user_id or "luna"), name="Luna 用户", role="admin", email="luna@local")
