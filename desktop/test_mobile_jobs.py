"""Comprehensive tests for inventory_engine, conflict detection, 초도품 registration,
history Excel export, and full relay-mode end-to-end flow."""
import json
from pathlib import Path
import shutil
import sqlite3
import tempfile
import threading
import unittest
from urllib.request import Request, urlopen
import uuid

from openpyxl import Workbook, load_workbook

import demo_server
import inventory_engine as engine
import relay_client


class InventoryEngineTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.source = self.root / 'inventory.xlsx'
        self.backup_dir = self.root / '백업'
        self.history_path = self.root / '재고정리내역.xlsx'

        wb = Workbook()
        ws = wb.active
        ws.title = '재고현황'
        ws['Y1'] = '=COUNTA(C3:C3)'
        for col, val in ((3, '2540-37A124086'), (4, '기존품목'), (18, 10), (19, 'A1-1'), (20, '기존비고')):
            ws.cell(3, col).value = val
        wb.save(self.source)
        wb.close()

        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.calls = 0

    def fake_writer(self, wb_path, _backup_dir, data):
        self.calls += 1
        wb = load_workbook(wb_path)
        ws = wb['재고현황']
        new = data['new']
        if data.get('kind') == 'create':
            ws.cell(new['row'], 3).value = new['number']
        for col, key in ((4, 'name'), (18, 'quantity'), (19, 'location'), (20, 'note'), (23, 'date')):
            ws.cell(new['row'], col).value = new.get(key)
        wb.save(wb_path)
        wb.close()

    def read_qty(self, row=3):
        wb = load_workbook(self.source, read_only=True)
        val = wb['재고현황'][f'R{row}'].value
        wb.close()
        return val

    def req(self, number='2540-37A124086', name='', quantity='12', location='', note=''):
        return {
            'id': str(uuid.uuid4()),
            'number': number,
            'name': name,
            'quantity': quantity,
            'location': location,
            'note': note,
        }

    def test_update_applied_once_on_duplicate_delivery(self):
        r = self.req(quantity='12', location='B2-2', note='검수완료')
        st1, _ = engine.process_mobile_request(self.db, self.source, self.backup_dir, self.history_path, r, excel_writer=self.fake_writer)
        st2, _ = engine.process_mobile_request(self.db, self.source, self.backup_dir, self.history_path, r, excel_writer=self.fake_writer)
        self.assertEqual((st1, st2, self.read_qty(3), self.calls), ('done', 'done', 12, 1))

        # Signed +2 / -2 must be rejected
        st_sign, _ = engine.process_mobile_request(
            self.db, self.source, self.backup_dir, self.history_path,
            self.req(quantity='+2'), excel_writer=self.fake_writer,
        )
        self.assertEqual(st_sign, 'failed')

        # Verify standalone history Excel columns & contents
        hwb = load_workbook(self.history_path, read_only=True)
        rows = list(hwb['최신화 내역'].iter_rows(values_only=True))
        hwb.close()
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[1][0], '기존 수정')
        self.assertEqual(rows[1][3], '2540-37A124086')
        self.assertEqual(rows[1][6], 10)
        self.assertEqual(rows[1][7], 12)
        self.assertEqual(rows[1][8], '+2')
        self.assertEqual(rows[1][11], '변경')  # 위치 변동
        self.assertEqual(rows[1][14], '변경')  # 비고 변동

    def test_full_mismatch_with_same_last_9_triggers_exact_conflict_warning(self):
        # Existing in Excel: 2540-37A124086
        # Submitted Full:    9999-37A124086 (different prefix, same last 9!)
        r = self.req(number='9999-37A124086', name='다른번호품목', quantity='5', location='Z9-1')
        status, data = engine.process_mobile_request(
            self.db, self.source, self.backup_dir, self.history_path, r, excel_writer=self.fake_writer,
        )
        self.assertEqual(status, 'failed')
        self.assertEqual(data['error'], engine.CONFLICT_MESSAGE)
        self.assertEqual(data['error'], '동일한 제품으로 추정되는 제품이 있으나, 재고번호가 다름. 확인요망')
        self.assertEqual((self.read_qty(3), self.calls), (10, 0))

        # Also verify QR label with different prefix triggers identical conflict!
        r_qr = self.req(number='999937A1240860000001EA82', quantity='11')
        st_qr, dt_qr = engine.process_mobile_request(
            self.db, self.source, self.backup_dir, self.history_path, r_qr, excel_writer=self.fake_writer,
        )
        self.assertEqual(st_qr, 'failed')
        self.assertEqual(dt_qr['error'], engine.CONFLICT_MESSAGE)

        # Verify conflict recorded in 최신화 실패 sheet
        hwb = load_workbook(self.history_path, read_only=True)
        fails = list(hwb['최신화 실패'].iter_rows(values_only=True))
        hwb.close()
        self.assertEqual(len(fails), 3)
        self.assertEqual(fails[1][7], engine.CONFLICT_MESSAGE)
        self.assertIn('2540-37A124086', fails[1][8])

    def test_new_item_requires_full_number_name_location_and_unsigned_qty(self):
        # 1) 9-digit only -> rejected
        st, dt = engine.process_mobile_request(
            self.db, self.source, self.backup_dir, self.history_path,
            self.req(number='999888777', name='초도품', quantity='10', location='C1-1'),
            excel_writer=self.fake_writer,
        )
        self.assertEqual(st, 'failed')
        self.assertIn('13자리', dt['error'])

        # 2) Full number but missing location -> rejected
        st, dt = engine.process_mobile_request(
            self.db, self.source, self.backup_dir, self.history_path,
            self.req(number='5340-999888777', name='초도품', quantity='10', location=''),
            excel_writer=self.fake_writer,
        )
        self.assertEqual(st, 'failed')
        self.assertIn('위치', dt['error'])

        # 3) Full number with signed quantity +10 -> rejected
        st, dt = engine.process_mobile_request(
            self.db, self.source, self.backup_dir, self.history_path,
            self.req(number='5340-999888777', name='초도품', quantity='+10', location='C1-1'),
            excel_writer=self.fake_writer,
        )
        self.assertEqual(st, 'failed')

        # 4) Valid 초도품 registration -> succeeds and appends row 4!
        st, dt = engine.process_mobile_request(
            self.db, self.source, self.backup_dir, self.history_path,
            self.req(number='5340-999888777', name='신규 초도품 브래킷', quantity='15', location='C1-2', note='초도 입고'),
            excel_writer=self.fake_writer,
        )
        self.assertEqual(st, 'done')
        self.assertEqual(dt['kind'], 'create')
        self.assertEqual(self.read_qty(4), 15)
        hwb = load_workbook(self.history_path, read_only=True)
        ok_rows = list(hwb['최신화 내역'].iter_rows(values_only=True))
        hwb.close()
        self.assertEqual(ok_rows[-1][0], '초도품 등록')
        self.assertEqual(ok_rows[-1][3], '5340-999888777')
        self.assertEqual(ok_rows[-1][5], '신규 초도품 브래킷')
        self.assertEqual(ok_rows[-1][7], 15)
        self.assertEqual(ok_rows[-1][10], 'C1-2')

    def test_crash_after_save_recovers_without_double_apply(self):
        r = self.req(quantity='13')

        def crash_after_save(wb_path, backup_dir, data):
            self.fake_writer(wb_path, backup_dir, data)
            raise RuntimeError('simulated crash after save')

        st1, _ = engine.process_mobile_request(self.db, self.source, self.backup_dir, self.history_path, r, excel_writer=crash_after_save)
        self.assertEqual(st1, 'pending')
        st2, _ = engine.process_mobile_request(self.db, self.source, self.backup_dir, self.history_path, r, excel_writer=self.fake_writer)
        self.assertEqual((st2, self.read_qty(3), self.calls), ('done', 13, 1))

    def test_end_to_end_real_excel_com_and_relay_simulation(self):
        """Real Excel COM test on an isolated copy of demo/시연용_가상재고대장.xlsx + Relay HTTP flow."""
        demo_src = Path(__file__).resolve().parents[1] / 'demo' / '시연용_가상재고대장.xlsx'
        if not demo_src.is_file():
            self.skipTest('demo workbook not present')
        wb_copy = self.root / 'copy_test_inventory.xlsx'
        shutil.copy2(demo_src, wb_copy)
        db_file = self.root / 'e2e.sqlite3'
        hist_file = self.root / 'e2e_재고정리내역.xlsx'

        server, cfg = demo_server.start_server(
            host='127.0.0.1', port=0, workbook=wb_copy, db_path=db_file,
            app_token='12345678', pc_token='pc-secret-token', relay_mode=True,
        )
        port = server.server_address[1]
        base_url = f'http://127.0.0.1:{port}'
        th = threading.Thread(target=server.serve_forever, daemon=True)
        th.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        # 1) PC uploads snapshot to Relay
        snap = engine.build_catalog_snapshot(wb_copy)
        self.assertEqual(len(snap), 500)
        up = relay_client.upload_snapshot(base_url, 'pc-secret-token', snap)
        self.assertEqual(up['count'], 500)

        def app_req(path, body=None):
            data = None if body is None else json.dumps(body, ensure_ascii=False).encode('utf-8')
            req = Request(
                base_url + path,
                data=data,
                headers={'Authorization': 'Bearer 12345678', 'Content-Type': 'application/json'},
                method='GET' if body is None else 'POST',
            )
            with urlopen(req, timeout=20) as resp:
                return json.loads(resp.read().decode('utf-8'))

        # 2) App searches with 4+ chars (returns multiple matches) and by last 9 digits
        multi = app_req('/search?query=3020')
        self.assertEqual(multi['status'], 'ok')
        self.assertGreater(multi['count'], 1)
        self.assertEqual(len(multi['items']), multi['count'])

        found = app_req('/item?number=013945196')
        self.assertEqual(found['status'], 'found')
        self.assertEqual(found['item']['number'], '1005-013945196')
        orig_qty = found['item']['quantity']

        # 3) App searches conflicting Full number (prefix 9999 + same last 9) -> conflict warning!
        conf = app_req('/item?number=9999-013945196')
        self.assertEqual(conf['status'], 'conflict')
        self.assertEqual(conf['message'], engine.CONFLICT_MESSAGE)

        # 4) App submits 3 requests via Relay: existing update (numeric only), conflict, and 초도품 create
        r_upd = {'id': str(uuid.uuid4()), 'number': '1005-013945196', 'name': '', 'quantity': str(orig_qty + 1), 'location': '', 'note': 'E2E테스트'}
        r_conf = {'id': str(uuid.uuid4()), 'number': '9999-013945196', 'name': '충돌', 'quantity': '5', 'location': 'Z1', 'note': ''}
        r_new = {'id': str(uuid.uuid4()), 'number': '7777-123456789', 'name': '초도품 테스트밸브', 'quantity': '25', 'location': 'D1-2-3', 'note': '초도입고'}
        for r in (r_upd, r_conf, r_new):
            ack = app_req('/changes', r)
            self.assertEqual(ack['status'], 'accepted')

        # 5) PC polls Relay, applies directly to real Excel copy via excel_update.ps1, reports results!
        pending = relay_client.fetch_pending(base_url, 'pc-secret-token')
        self.assertEqual(len(pending), 3)
        db = sqlite3.connect(db_file)
        try:
            for r in pending:
                st, dt = engine.process_mobile_request(db, wb_copy, self.root / '백업', hist_file, r)
                rcpt = engine.format_receipt(st, dt)
                relay_client.report_result(base_url, 'pc-secret-token', r['id'], rcpt['status'], rcpt['message'])
        finally:
            db.close()

        # 6) App checks receipts via Relay
        self.assertEqual(app_req('/changes/' + r_upd['id'])['status'], 'done')
        c_res = app_req('/changes/' + r_conf['id'])
        self.assertEqual(c_res['status'], 'failed')
        self.assertEqual(c_res['message'], engine.CONFLICT_MESSAGE)
        self.assertEqual(app_req('/changes/' + r_new['id'])['status'], 'done')

        # 7) Verify actual Excel workbook was updated & row 503 added + Y1 formula expanded!
        wb_after = load_workbook(wb_copy, data_only=False)
        ws = wb_after['재고현황']
        self.assertEqual(ws['R3'].value, orig_qty + 1)
        self.assertEqual(ws['T3'].value, 'E2E테스트')
        self.assertEqual(ws['C503'].value, '7777-123456789')
        self.assertEqual(ws['D503'].value, '초도품 테스트밸브')
        self.assertEqual(ws['R503'].value, 25)
        self.assertEqual(ws['S503'].value, 'D1-2-3')
        self.assertEqual(ws['Y1'].value, '=COUNTA(C3:C503)')
        wb_after.close()

        # 8) Verify standalone history Excel file
        self.assertTrue(hist_file.is_file())
        hwb = load_workbook(hist_file, read_only=True)
        self.assertEqual(len(list(hwb['최신화 내역'].iter_rows(values_only=True))), 3)  # header + 2 done
        fails = list(hwb['최신화 실패'].iter_rows(values_only=True))
        self.assertEqual(len(fails), 2)  # header + 1 conflict
        self.assertEqual(fails[1][7], engine.CONFLICT_MESSAGE)
        hwb.close()


if __name__ == '__main__':
    unittest.main()
