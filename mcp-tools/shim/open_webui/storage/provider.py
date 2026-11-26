"""Storage 替身：文件就在本地磁盘，直接返回路径。"""


class Storage:
    @staticmethod
    def get_file(path):
        return path
