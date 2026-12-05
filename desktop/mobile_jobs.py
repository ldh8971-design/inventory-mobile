"""Compatibility wrapper forwarding to the self-contained inventory_engine."""
from pathlib import Path
import sqlite3

import inventory_engine as engine

APP_DIR = Path(__file__).resolve().parents[1]
DEMO_DIR = APP_DIR / 'demo'
DEFAULT_WORKBOOK = DEMO_DIR / '시연용_가상재고대장.xlsx'
DEFAULT_BACKUP_DIR = DEMO_DIR / '백업'
DEFAULT_HISTORY_PATH = DEMO_DIR / '재고정리내역.xlsx'


def process_request(
    db: sqlite3.Connection,
    request: dict,
    workbook_path=None,
    backup_dir=None,
    history_path=None,
    excel_writer=None,
):
    wb = Path(workbook_path) if workbook_path else DEFAULT_WORKBOOK
    bdir = Path(backup_dir) if backup_dir else (wb.parent / '백업')
    hpath = Path(history_path) if history_path else (wb.parent / '재고정리내역.xlsx')
    return engine.process_mobile_request(db, wb, bdir, hpath, request, excel_writer=excel_writer)
