"""Cross-process workbook file lock for safe concurrent Excel saves on Windows."""
from contextlib import contextmanager
import msvcrt
from pathlib import Path
import time


@contextmanager
def workbook_locks(paths, timeout=30.0):
    lock_paths = sorted({Path(p).resolve() for p in paths}, key=lambda p: str(p).lower())
    opened = []
    try:
        for path in lock_paths:
            lock_file = path.parent / ('.' + path.name + '.save-lock')
            handle = lock_file.open('a+b')
            deadline = time.monotonic() + timeout
            while True:
                handle.seek(0)
                try:
                    msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                    opened.append(handle)
                    break
                except OSError:
                    if time.monotonic() >= deadline:
                        handle.close()
                        raise RuntimeError(f'다른 작업이 엑셀을 저장 중입니다. 잠시 후 다시 시도하세요: {path.name}')
                    time.sleep(0.15)
        yield
    finally:
        for handle in reversed(opened):
            try:
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            except OSError:
                pass
            handle.close()
