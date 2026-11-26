"""
重置 Venus 账号的密码（忘了密码时用）。在 Spark A 上运行：
  docker exec -it -w /srv/luna -e PYTHONPATH=/srv/luna:/srv/luna/shim luna-mcp python3 deploy/reset_password.py admin
新密码在终端里输入两遍（不显示、不进日志、不经聊天），至少 6 位。已登录的设备（电脑版 Venus 等）保持登录。
"""
import getpass
import sys

from luna_tools import accounts

name = (sys.argv[1] if len(sys.argv) > 1 else "admin").strip().lower()
d = accounts._load()
if name not in d["users"]:
    sys.exit("No such account: %s (accounts: %s)" % (name, ", ".join(d["users"])))
print("Reset the Venus password for account: %s" % name)
p1 = getpass.getpass("New password (at least 6 characters, not shown): ")
p2 = getpass.getpass("Type it again: ")
if p1 != p2:
    sys.exit("NOT CHANGED: the two passwords are different.")
if len(p1) < 6:
    sys.exit("NOT CHANGED: too short (at least 6 characters).")
d = accounts._load()
d["users"][name]["password"] = accounts._hash(p1)
d["users"][name]["enabled"] = True
accounts._save(d)
print("DONE: password changed. Log in as '%s' with the new password." % name)
