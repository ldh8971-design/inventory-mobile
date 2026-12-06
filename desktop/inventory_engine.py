"""Core inventory automation engine (Google Forms / Google Sheets completely removed).

Business rules:
1. Search & update by full inventory number, last 9 characters, or 13-char QR label.
2. Exact Full match (ignoring hyphens/case) -> update existing item.
3. Full number differs, but last 9 characters match an existing item ->
   BLOCK update/insert and report exact warning:
   "동일한 제품으로 추정되는 제품이 있으나, 재고번호가 다름. 확인요망"
4. Unregistered inventory number (neither Full nor last 9 matches) ->
   Treat as 초도품 (new item). Requires Full inventory number + exact name + location + absolute quantity.
5. Every change/failure is recorded in SQLite and exported to a standalone Excel history workbook
   (재고정리내역.xlsx) with Full number, name, quantity change, location change, note change, and date.
"""
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
import json
import logging
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import tempfile
import uuid

from openpyxl import Workbook, load_workbook
from openpyxl.styles import Font, PatternFill
from openpyxl.utils.datetime import from_excel, to_excel

from shared_file_lock import workbook_locks

CONFLICT_MESSAGE = '동일한 제품으로 추정되는 제품이 있으나, 재고번호가 다름. 확인요망'
FIELDS = ('number', 'name', 'quantity', 'location', 'note')
DESKTOP_DIR = Path(__file__).resolve().parent


class InventoryError(ValueError):
    def __init__(self, message, code='invalid', candidates=None):
        super().__init__(message)
        self.code = code
        self.candidates = candidates or []


def text(value):
    return '' if value is None else str(value).strip()


def compact_number(value):
    return re.sub(r'[^A-Z0-9]', '', text(value).upper())


def format_full_number(raw_or_compact):
    """Normalize any 13-char stock number (with or without hyphens) as XXXX-XXXXXXXXX (14 chars)."""
    cleaned = text(raw_or_compact).upper()
    compact = compact_number(cleaned)
    if len(compact) == 13:
        return f'{compact[:4]}-{compact[4:]}'
    return cleaned


def extract_qr_inventory_number(raw_value):
    """Extract only the 13-char stock number from multi-field or fixed-width warehouse QR payloads."""
    raw = text(raw_value).upper()
    if not raw:
        return None
    m = re.match(r'^([A-Z0-9]{13})\d{7}[A-Z]{2}', raw)
    if m:
        return format_full_number(m.group(1))
    m = re.search(r'(?:^|[^A-Z0-9])(\d{4})-([A-Z0-9]{9})(?=$|[^A-Z0-9])', raw)
    if m:
        return f'{m.group(1)}-{m.group(2)}'
    m = re.search(r'(?:^|[^A-Z0-9])(\d{4})-([A-Z0-9]{2})-([A-Z0-9]{3})-([A-Z0-9]{4})(?=$|[^A-Z0-9])', raw)
    if m:
        return f'{m.group(1)}-{m.group(2)}{m.group(3)}{m.group(4)}'
    m = re.search(r'(?:^|[\s,;/|:=()\[\]])(\d{4}[A-Z0-9]{9})(?=$|[\s,;/|:=()\[\]])', raw)
    if m:
        return format_full_number(m.group(1))
    m = re.match(r'^(\d{4}[A-Z0-9]{9})(?=\s|[A-Z]{2,}|$)', raw)
    if m:
        return format_full_number(m.group(1))
    return None


def parse_search_query(value):
    """Parse search query requiring at least 4 alphanumeric characters (or QR label)."""
    raw = text(value).upper()
    if not raw:
        raise InventoryError('검색할 재고번호를 입력하세요.')
    if re.search(r'\s', raw) or re.match(r'^([A-Z0-9]{13})\d{7}[A-Z]{2}', raw):
        qr_code = extract_qr_inventory_number(raw)
        if qr_code:
            return {'raw': qr_code, 'compact': compact_number(qr_code)}
    compact = compact_number(raw)
    if len(compact) < 4:
        raise InventoryError('재고번호는 4자리 이상 입력하세요.')
    return {'raw': raw, 'compact': compact}


def search_inventory(rows, raw_query):
    """Search all matching rows where query (4+ chars) appears in the inventory number."""
    parsed = parse_search_query(raw_query)
    q_comp = parsed['compact']
    q_raw = parsed['raw']
    matches = []
    for r in rows:
        r_comp = r.get('compact') or compact_number(r.get('number'))
        r_num = text(r.get('number')).upper()
        if q_comp in r_comp or q_raw in r_num:
            matches.append({
                'number': r['number'],
                'name': text(r.get('name')),
                'quantity': json_value(r.get('quantity')),
                'location': text(r.get('location')),
                'semi_location': text(r.get('semi_location')),
                'note': text(r.get('note')),
                'date': format_excel_date(r.get('date')),
            })
    return {
        'status': 'ok',
        'query': parsed['raw'],
        'count': len(matches),
        'items': matches,
    }


def parse_inventory_number(value):
    """Parse manual input or QR label into structured full/suffix representation (edit requires 9+ chars)."""
    raw = text(value).upper()
    if not raw:
        raise InventoryError('재고번호를 입력하세요.')
    if re.search(r'\s', raw) or re.match(r'^([A-Z0-9]{13})\d{7}[A-Z]{2}', raw):
        qr_code = extract_qr_inventory_number(raw)
        if qr_code:
            comp = compact_number(qr_code)
            return {
                'display': qr_code,
                'compact': comp,
                'suffix9': comp[-9:],
                'is_full': True,
            }
    if not re.fullmatch(r'(?:[A-Z0-9]{9}|[A-Z0-9]{13}|[A-Z0-9]+(?:-[A-Z0-9]+)+)', raw):
        raise InventoryError('재고 수정 시 재고번호 13자리(하이픈 포함 14자리) 또는 마지막 9자리를 모두 입력하세요.')
    compact = raw.replace('-', '')
    if len(compact) < 9:
        raise InventoryError('재고 수정 시 재고번호 마지막 9자리를 모두 입력하세요.')
    is_full = len(compact) > 9
    return {
        'display': format_full_number(raw) if len(compact) == 13 else (format_full_number(raw) if is_full else compact),
        'compact': compact,
        'suffix9': compact[-9:],
        'is_full': is_full,
    }


def json_value(value):
    if isinstance(value, Decimal):
        return float(value) if value % 1 else int(value)
    if isinstance(value, datetime):
        return to_excel(value)
    if isinstance(value, date):
        return to_excel(datetime.combine(value, datetime.min.time()))
    return value


def format_excel_date(value):
    if value in (None, ''):
        return ''
    if isinstance(value, (datetime, date)):
        return value.strftime('%Y-%m-%d')
    if isinstance(value, (int, float)):
        try:
            dt = from_excel(value)
            return dt.strftime('%Y-%m-%d')
        except Exception:
            return str(value)
    return text(value)


def read_workbook_rows(workbook_path):
    """Read all populated inventory rows from 재고현황 sheet."""
    path = Path(workbook_path)
    wb = load_workbook(path, data_only=False)
    try:
        ws = wb['재고현황']
        result = []
        for r in sorted(r for (r, c), cell in ws._cells.items() if r >= 3 and c == 3 and cell.value is not None):
            num_str = text(ws.cell(r, 3).value)
            if not num_str:
                continue
            comp = compact_number(num_str)
            result.append({
                'row': r,
                'number': num_str,
                'compact': comp,
                'suffix9': comp[-9:] if len(comp) >= 9 else comp,
                'name': ws.cell(r, 4).value,
                'quantity': ws.cell(r, 18).value,
                'location': ws.cell(r, 19).value,
                'note': ws.cell(r, 20).value,
                'semi_location': ws.cell(r, 21).value,
                'date': json_value(ws.cell(r, 23).value),
                'has_formula': any(ws.cell(r, c).data_type == 'f' for c in (3, 4, 18, 19, 20, 21, 23)),
            })
        return result
    finally:
        wb.close()


def lookup_inventory(rows, raw_number):
    """
    Resolve an inventory number against workbook rows.
    Returns one of:
      - {'status': 'found', 'item': row, 'parsed': parsed}
      - {'status': 'conflict', 'message': CONFLICT_MESSAGE, 'candidates': [...], 'parsed': parsed}
      - {'status': 'ambiguous', 'message': ..., 'candidates': [...], 'parsed': parsed}
      - {'status': 'new_item', 'message': ..., 'parsed': parsed}
    """
    parsed = parse_inventory_number(raw_number)
    suffix_matches = [r for r in rows if r.get('suffix9') == parsed['suffix9']]

    if parsed['is_full']:
        exact_matches = [r for r in rows if r.get('compact') == parsed['compact']]
        if len(exact_matches) == 1:
            return {'status': 'found', 'item': exact_matches[0], 'parsed': parsed}
        if len(exact_matches) > 1:
            row_nums = ', '.join(str(r['row']) for r in exact_matches)
            return {
                'status': 'ambiguous',
                'message': f"재고번호 {parsed['display']}가 엑셀에 {len(exact_matches)}건 중복 등록되어 있습니다(행: {row_nums}). 수동 확인이 필요합니다.",
                'candidates': [{'row': r['row'], 'number': r['number'], 'name': text(r.get('name'))} for r in exact_matches],
                'parsed': parsed,
            }
        # Exact Full number NOT found. Check if last 9 characters match an existing item!
        if suffix_matches:
            return {
                'status': 'conflict',
                'message': CONFLICT_MESSAGE,
                'candidates': [{'row': r['row'], 'number': r['number'], 'name': text(r.get('name'))} for r in suffix_matches],
                'parsed': parsed,
            }
        return {
            'status': 'new_item',
            'message': '미등록 재고번호(초도품)입니다. Full 재고번호, 정확한 품명, 위치, 수량을 모두 입력하세요.',
            'parsed': parsed,
        }

    # Only last 9 characters supplied
    if len(suffix_matches) == 1:
        return {'status': 'found', 'item': suffix_matches[0], 'parsed': parsed}
    if len(suffix_matches) > 1:
        row_nums = ', '.join(str(r['row']) for r in suffix_matches)
        return {
            'status': 'ambiguous',
            'message': f"끝 9자리 {parsed['suffix9']}와 일치하는 항목이 {len(suffix_matches)}건 있습니다(행: {row_nums}). 전체(Full) 재고번호를 입력하세요.",
            'candidates': [{'row': r['row'], 'number': r['number'], 'name': text(r.get('name'))} for r in suffix_matches],
            'parsed': parsed,
        }
    return {
        'status': 'new_item',
        'message': '미등록 재고번호입니다. 초도품은 전체(Full) 재고번호와 품명, 위치, 수량을 모두 입력해야 등록됩니다.',
        'parsed': parsed,
    }


def quantity_change(old_value, entry, is_new=False):
    entry = text(entry)
    if is_new:
        if not entry:
            raise InventoryError('신규 등록 시 수량을 반드시 입력하세요.')
        if not re.fullmatch(r'\d+(?:\.\d+)?', entry):
            raise InventoryError('수량은 +, - 없이 숫자만 입력하세요 (예: 10).')
        amount = Decimal(entry)
        return amount, amount
    if not entry:
        return old_value, None
    if not re.fullmatch(r'\d+(?:\.\d+)?', entry):
        raise InventoryError('수량은 +, - 없이 숫자만 입력하세요 (예: 10).')
    try:
        current = Decimal(str(old_value)) if old_value is not None and old_value != '' else Decimal(0)
        amount = Decimal(entry)
    except InvalidOperation as exc:
        raise InventoryError('기존 수량이 숫자가 아니므로 자동 변경할 수 없습니다.') from exc
    if not current.is_finite():
        raise InventoryError('기존 수량이 유효한 숫자가 아닙니다.')
    return amount, amount - current


def plan_update(row, answers):
    if not any(text(answers.get(k)) for k in ('name', 'quantity', 'location', 'note')):
        raise InventoryError('수정할 품명, 수량, 위치 또는 비고 중 하나 이상을 입력하세요.')
    result = dict(row)
    for key in ('name', 'location', 'note'):
        value = text(answers.get(key))
        if value:
            result[key] = value
    qty, delta = quantity_change(row.get('quantity'), answers.get('quantity'), is_new=False)
    result['quantity'] = qty
    return result, delta


def plan_new_item(parsed, answers, next_row):
    if not parsed['is_full'] or len(parsed['compact']) != 13:
        raise InventoryError('재고번호 13자리와 품명을 정확히 입력해주세요.')
    name = text(answers.get('name'))
    location = text(answers.get('location'))
    qty_raw = text(answers.get('quantity'))
    note = text(answers.get('note'))
    if not name:
        raise InventoryError('재고번호 13자리와 품명을 정확히 입력해주세요.')
    missing = []
    if not location:
        missing.append('위치')
    if not qty_raw:
        missing.append('수량')
    if missing:
        raise InventoryError(f"신규 등록에는 재고번호 13자리와 품명, {', '.join(missing)}을(를) 모두 입력해야 합니다.")
    qty, delta = quantity_change(0, qty_raw, is_new=True)
    new_row = {
        'row': next_row,
        'number': parsed['display'],
        'compact': parsed['compact'],
        'suffix9': parsed['suffix9'],
        'name': name,
        'quantity': qty,
        'location': location,
        'note': note,
        'semi_location': '',
        'date': to_excel(datetime.combine(date.today(), datetime.min.time())),
        'has_formula': False,
    }
    return new_row, delta


def _same_values(left, right):
    for key in ('number', 'name', 'quantity', 'location', 'note', 'date'):
        a, b = (json_value(item.get(key)) for item in (left, right))
        if key in ('quantity', 'date') and a not in ('', None) and b not in ('', None):
            try:
                if Decimal(str(a)) == Decimal(str(b)):
                    continue
            except InvalidOperation:
                pass
        if text(a) != text(b):
            return False
    return True


def _validate_request(request):
    if not isinstance(request, dict):
        raise ValueError('요청 형식이 올바르지 않습니다.')
    try:
        request_id = str(uuid.UUID(str(request['id'])))
    except (KeyError, ValueError, TypeError, AttributeError) as exc:
        raise ValueError('요청 ID가 올바르지 않습니다.') from exc
    answers = {}
    for key in FIELDS:
        value = request.get(key, '')
        if not isinstance(value, str) or len(value) > 2000:
            raise ValueError(f'{key} 입력값을 확인하세요.')
        answers[key] = value.strip()
    return request_id, answers


def _run_excel_ps1(workbook_path, backup_dir, payload_request):
    ps1 = DESKTOP_DIR / 'excel_update.ps1'
    if not ps1.is_file():
        raise RuntimeError(f'Excel 저장 스크립트를 찾을 수 없습니다: {ps1}')
    backup_dir = Path(backup_dir)
    backup_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(workbook_path, backup_dir / (datetime.now().strftime('%Y%m%d_%H%M%S_%f') + '.xlsx'))
    with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8-sig', suffix='.json', delete=False) as f:
        json.dump(payload_request, f, ensure_ascii=False)
        req_file = f.name
    try:
        try:
            proc = subprocess.run(
                ['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', str(ps1), '-RequestFile', req_file],
                capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=90,
            )
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError('엑셀 저장 시간이 초과되었습니다. 엑셀 파일 상태를 확인한 뒤 다시 실행하세요.') from exc
        if proc.returncode:
            raise RuntimeError('엑셀 저장 실패: ' + (proc.stderr or proc.stdout)[-1500:])
    finally:
        if os.path.exists(req_file):
            os.unlink(req_file)


def apply_excel_change(workbook_path, backup_dir, data):
    path = Path(workbook_path)
    with workbook_locks([path]):
        kind = data.get('kind', 'update')
        new = data['new']
        if kind == 'create':
            changes = [
                {'column': 3, 'kind': 'text', 'value': new['number']},
                {'column': 4, 'kind': 'text', 'value': new['name']},
                {'column': 18, 'kind': 'number', 'value': json_value(new['quantity'])},
                {'column': 19, 'kind': 'text', 'value': new['location']},
                {'column': 20, 'kind': 'text', 'value': new.get('note') or ''},
                {'column': 23, 'kind': 'date', 'value': json_value(new['date'])},
                {'column': 24, 'kind': 'text', 'value': 'O'},
            ]
            req = {'mode': 'insert', 'path': str(path), 'row': new['row'], 'number': new['number'], 'checks': [], 'changes': changes}
            _run_excel_ps1(path, backup_dir, req)
            return

        old = data['old']
        checks = []
        changes = []
        for key, column in [('name', 4), ('quantity', 18), ('location', 19), ('note', 20), ('date', 23)]:
            cell_kind = 'date' if key == 'date' else 'number' if key == 'quantity' else 'text'
            checks.append({'column': column, 'kind': cell_kind, 'value': json_value(old.get(key))})
            if json_value(old.get(key)) != json_value(new.get(key)):
                changes.append({'column': column, 'kind': cell_kind, 'value': json_value(new.get(key))})
        req = {'mode': 'update', 'path': str(path), 'row': old['row'], 'number': old['number'], 'checks': checks, 'changes': changes}
        _run_excel_ps1(path, backup_dir, req)


def export_history_workbook(db, output_path):
    """Export complete update & failure history to a standalone Excel file (재고정리내역.xlsx)."""
    path = Path(output_path)
    wb = Workbook()

    ws_ok = wb.active
    ws_ok.title = '최신화 내역'
    ws_ok.append([
        '구분', '처리 시작일시', '요청 ID', 'Full 재고번호',
        '변경 전 품명', '변경 후 품명',
        '변경 전 수량', '변경 후 수량', '수량 변동',
        '변경 전 위치', '변경 후 위치', '위치 변동',
        '변경 전 비고', '변경 후 비고', '비고 변동',
        '확인날짜', '반영 완료일시',
    ])

    ws_fail = wb.create_sheet('최신화 실패')
    ws_fail.append([
        '확인일시', '요청 ID', '입력 재고번호', '입력 품명',
        '입력 수량', '입력 위치', '입력 비고',
        '실패 / 확인요망 사유', '기존 유사 재고번호',
    ])

    header_fill = PatternFill('solid', fgColor='E6EDF0')
    for ws in (ws_ok, ws_fail):
        ws.freeze_panes = 'A2'
        for cell in ws[1]:
            cell.font = Font(bold=True)
            cell.fill = header_fill

    for job_id, status, payload in db.execute('SELECT id, status, payload FROM jobs ORDER BY rowid'):
        data = json.loads(payload)
        if status == 'done':
            kind = data.get('kind', 'update')
            kind_label = '초도품 등록' if kind == 'create' else '기존 수정'
            old = data.get('old') or {}
            new = data.get('new') or {}
            delta = data.get('delta')
            signed = '' if delta is None else f'{delta:+g}'
            old_loc, new_loc = text(old.get('location')), text(new.get('location'))
            loc_status = '신규 등록' if kind == 'create' else ('변경' if old_loc != new_loc else '변경 없음')
            old_note, new_note = text(old.get('note')), text(new.get('note'))
            note_status = '신규 등록' if kind == 'create' else ('변경' if old_note != new_note else '변경 없음')
            ws_ok.append([
                kind_label,
                text(data.get('when')).replace('T', ' '),
                job_id,
                new.get('number') or old.get('number') or '',
                '' if kind == 'create' else text(old.get('name')),
                text(new.get('name')),
                '' if kind == 'create' else old.get('quantity'),
                new.get('quantity'),
                signed,
                '' if kind == 'create' else old_loc,
                new_loc,
                loc_status,
                '' if kind == 'create' else old_note,
                new_note,
                note_status,
                format_excel_date(new.get('date')),
                text(data.get('completed_at')).replace('T', ' '),
            ])
        elif status == 'failed' or (status == 'pending' and data.get('error')):
            ans = data.get('answers') or {}
            cands = data.get('candidates') or []
            cand_str = ', '.join(f"{c.get('number', '')}({c.get('name', '')})" for c in cands)
            ws_fail.append([
                text(data.get('when')).replace('T', ' '),
                job_id,
                ans.get('number', ''),
                ans.get('name', ''),
                ans.get('quantity', ''),
                ans.get('location', ''),
                ans.get('note', ''),
                data.get('error', ''),
                cand_str,
            ])

    for ws in (ws_ok, ws_fail):
        ws.auto_filter.ref = ws.dimensions
        for col in ws.columns:
            ws.column_dimensions[col[0].column_letter].width = 18
    ws_ok.column_dimensions['C'].width = 24
    ws_ok.column_dimensions['D'].width = 20
    ws_ok.column_dimensions['E'].width = 24
    ws_ok.column_dimensions['F'].width = 24
    ws_ok.column_dimensions['N'].width = 24
    ws_fail.column_dimensions['H'].width = 58
    ws_fail.column_dimensions['I'].width = 30

    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.stem + '.tmp' + path.suffix)
    wb.save(tmp)
    try:
        os.replace(tmp, path)
        return None
    except PermissionError:
        return f'{path.name}을(를) 저장할 수 없습니다. Excel에서 파일을 닫으면 다음 처리 때 자동 갱신됩니다.'


def _safe_export(db, history_path):
    try:
        return export_history_workbook(db, history_path)
    except Exception:
        logging.exception('재고정리내역 엑셀 출력 중 오류 발생')
        return '재고정리내역 엑셀을 출력하지 못했습니다.'


def ensure_jobs_table(db):
    db.execute('CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL, payload TEXT NOT NULL)')
    db.commit()


def process_mobile_request(db, workbook_path, backup_dir, history_path, request, excel_writer=None):
    """
    Process a single mobile inventory request idempotently against workbook_path.
    Returns (status, data) where status in ('done', 'failed', 'pending').
    """
    writer = excel_writer or apply_excel_change
    request_id, answers = _validate_request(request)
    job_id = 'app:' + request_id
    ensure_jobs_table(db)

    existing = db.execute('SELECT status, payload FROM jobs WHERE id=?', (job_id,)).fetchone()
    if existing:
        status, payload = existing
        data = json.loads(payload)
        if data.get('answers') != answers:
            raise ValueError('이미 접수한 요청 ID의 내용이 달라 처리를 중단했습니다.')
        if status in ('done', 'failed'):
            return status, data
    else:
        when = datetime.now().isoformat(timespec='seconds')
        try:
            rows = read_workbook_rows(workbook_path)
            found = lookup_inventory(rows, answers['number'])
            if found['status'] in ('conflict', 'ambiguous'):
                raise InventoryError(found['message'], code=found['status'], candidates=found.get('candidates'))
            if found['status'] == 'found':
                old = found['item']
                if old['has_formula']:
                    raise InventoryError('대상 행의 재고 항목에 수식이 있어 자동 변경을 보류합니다.')
                new, delta = plan_update(old, answers)
                old_clean = {k: json_value(v) for k, v in old.items()}
                new_clean = {k: json_value(v) for k, v in new.items()}
                new_clean['date'] = to_excel(datetime.combine(date.today(), datetime.min.time()))
                data = {
                    'kind': 'update',
                    'when': when,
                    'answers': answers,
                    'old': old_clean,
                    'new': new_clean,
                    'delta': json_value(delta),
                }
                status = 'pending'
            else:
                # 초도품 신규 등록
                next_row = max((r['row'] for r in rows), default=2) + 1
                new, delta = plan_new_item(found['parsed'], answers, next_row)
                new_clean = {k: json_value(v) for k, v in new.items()}
                data = {
                    'kind': 'create',
                    'when': when,
                    'answers': answers,
                    'old': {},
                    'new': new_clean,
                    'delta': json_value(delta),
                }
                status = 'pending'
        except InventoryError as exc:
            data = {
                'kind': 'error',
                'code': exc.code,
                'when': when,
                'answers': answers,
                'error': str(exc),
                'candidates': exc.candidates,
            }
            status = 'failed'

        db.execute('INSERT INTO jobs VALUES (?,?,?)', (job_id, status, json.dumps(data, ensure_ascii=False)))
        db.commit()
        if status == 'failed':
            _safe_export(db, history_path)
            return status, data

    # Apply or safely resume pending Excel write
    try:
        rows = read_workbook_rows(workbook_path)
        kind = data.get('kind', 'update')
        new = data['new']

        if kind == 'create':
            # Re-check whether row was already inserted before a crash, or if another conflict appeared
            existing_at_row = next((r for r in rows if r['row'] == new['row']), None)
            if existing_at_row is None:
                # Verify no conflict appeared since planning
                check = lookup_inventory(rows, new['number'])
                if check['status'] == 'conflict':
                    data['error'] = CONFLICT_MESSAGE
                    data['code'] = 'conflict'
                    data['candidates'] = check.get('candidates', [])
                    db.execute('UPDATE jobs SET status=?, payload=? WHERE id=?', ('failed', json.dumps(data, ensure_ascii=False), job_id))
                    db.commit()
                    _safe_export(db, history_path)
                    return 'failed', data
                if check['status'] == 'found' and _same_values(check['item'], new):
                    pass  # Already inserted on a different row
                else:
                    writer(workbook_path, backup_dir, data)
            elif not _same_values(existing_at_row, new):
                raise RuntimeError('초도품 추가 대상 행에 다른 데이터가 입력되어 수동 확인이 필요합니다.')
        else:
            old = data['old']
            current = next((r for r in rows if r['row'] == old['row']), None)
            if current is None:
                raise RuntimeError('대상 엑셀 행이 사라졌습니다.')
            if _same_values(current, old):
                writer(workbook_path, backup_dir, data)
            elif not _same_values(current, new):
                raise RuntimeError('엑셀 내용이 이전 값이나 처리 후 값과 달라 수동 확인이 필요합니다.')

        data['completed_at'] = datetime.now().isoformat(timespec='seconds')
        data.pop('error', None)
        db.execute('UPDATE jobs SET status=?, payload=? WHERE id=?', ('done', json.dumps(data, ensure_ascii=False), job_id))
        db.commit()
        _safe_export(db, history_path)
        return 'done', data
    except Exception as exc:
        data['error'] = str(exc)
        db.execute('UPDATE jobs SET status=?, payload=? WHERE id=?', ('pending', json.dumps(data, ensure_ascii=False), job_id))
        db.commit()
        _safe_export(db, history_path)
        return 'pending', data


def format_receipt(status, data):
    """Format concise human-readable receipt returned to the mobile app."""
    if status == 'done':
        new = data.get('new') or {}
        if data.get('kind') == 'create':
            return {
                'status': 'done',
                'message': f"초도품 등록 완료: {new.get('number')} · {new.get('name')} ({new.get('quantity')}개, {new.get('location')})",
            }
        old = data.get('old') or {}
        parts = []
        if json_value(old.get('quantity')) != json_value(new.get('quantity')):
            parts.append(f"수량 {old.get('quantity')} → {new.get('quantity')}")
        if text(old.get('location')) != text(new.get('location')):
            parts.append(f"위치 {text(old.get('location')) or '없음'} → {text(new.get('location'))}")
        if text(old.get('name')) != text(new.get('name')):
            parts.append(f"품명 {text(new.get('name'))}")
        if text(old.get('note')) != text(new.get('note')):
            parts.append('비고 변경')
        summary = ', '.join(parts) if parts else '최신화 완료'
        return {'status': 'done', 'message': f'엑셀 반영 완료: {summary}'}
    if status == 'failed':
        return {'status': 'failed', 'message': data.get('error', '입력 내용을 확인하세요.')}
    return {'status': 'accepted', 'message': data.get('error', 'PC 처리 대기 중')}


def build_catalog_snapshot(workbook_path):
    """Build lightweight JSON snapshot of all inventory rows for cloud relay / Apps Script search."""
    rows = read_workbook_rows(workbook_path)
    return [
        {
            'row': r['row'],
            'number': r['number'],
            'compact': r['compact'],
            'suffix9': r['suffix9'],
            'name': text(r.get('name')),
            'quantity': json_value(r.get('quantity')),
            'location': text(r.get('location')),
            'semi_location': text(r.get('semi_location')),
            'note': text(r.get('note')),
            'date': format_excel_date(r.get('date')),
        }
        for r in rows
    ]
