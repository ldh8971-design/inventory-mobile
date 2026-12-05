"""Local/LAN test server & local cloud-relay simulator for end-to-end verification.

Supports:
- Direct mode (mobile app -> this server -> Excel via inventory_engine)
- Relay-simulation mode (mobile app -> this server queue <-> pc_app.py polling /pc/pending)
"""
import argparse
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import secrets
import socket
import sqlite3
import threading
from urllib.parse import parse_qs, urlparse
import uuid

import inventory_engine as engine

APP = Path(__file__).resolve().parents[1]
DEMO = APP / 'demo'
DEFAULT_SOURCE = DEMO / '시연용_가상재고대장.xlsx'
DEFAULT_DB = DEMO / '시연_처리기록.sqlite3'


class ExclusiveHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = False

    def server_bind(self):
        if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def make_handler(config):
    lock = config['lock']

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def send_json(self, status, payload):
            data = json.dumps(payload, ensure_ascii=False, default=str).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', 'application/json; charset=utf-8')
            self.send_header('Content-Length', str(len(data)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Access-Control-Allow-Origin', '*')
            self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
            self.send_header('Access-Control-Allow-Headers', 'Authorization, Content-Type')
            self.end_headers()
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def do_OPTIONS(self):
            self.send_response(204)
            self.send_header('Access-Control-Allow-Origin', '*')
            self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
            self.send_header('Access-Control-Allow-Headers', 'Authorization, Content-Type')
            self.end_headers()

        def _check_token(self, expected_token, error_msg):
            actual = self.headers.get('Authorization', '')
            if not hmac.compare_digest(actual, 'Bearer ' + expected_token):
                self.send_json(401, {'error': error_msg})
                return False
            return True

        def _read_json(self, max_len=2_000_000):
            length = int(self.headers.get('Content-Length', '0'))
            if not 0 < length <= max_len:
                raise ValueError('요청 크기를 확인하세요.')
            return json.loads(self.rfile.read(length).decode('utf-8'))

        def do_GET(self):
            parsed = urlparse(self.path)
            if parsed.path == '/health':
                self.send_json(200, {'mode': config['mode']})
                return

            # PC Relay simulation endpoints
            if parsed.path.startswith('/pc/'):
                if not self._check_token(config['pc_token'], 'PC 인증 코드가 올바르지 않습니다.'):
                    return
                with lock:
                    if parsed.path == '/pc/health':
                        self.send_json(200, {'ok': True, 'mode': config['mode']})
                    elif parsed.path == '/pc/pending':
                        pending = [
                            req for req in config['relay_queue'].values()
                            if req['status'] == 'accepted'
                        ]
                        self.send_json(200, {'requests': [r['payload'] for r in pending]})
                    else:
                        self.send_json(404, {'error': '주소를 찾을 수 없습니다.'})
                return

            if not self._check_token(config['app_token'], '연결 코드가 올바르지 않습니다.'):
                return
            try:
                with lock:
                    if parsed.path == '/verify':
                        self.send_json(200, {'mode': config['mode']})
                    elif parsed.path == '/search':
                        query = parse_qs(parsed.query).get('query', [''])[0]
                        rows = (
                            config['relay_snapshot']
                            if config['relay_mode']
                            else engine.read_workbook_rows(config['workbook'])
                        )
                        self.send_json(200, engine.search_inventory(rows, query))
                    elif parsed.path == '/item':
                        number = parse_qs(parsed.query).get('number', [''])[0]
                        rows = (
                            config['relay_snapshot']
                            if config['relay_mode']
                            else engine.read_workbook_rows(config['workbook'])
                        )
                        result = engine.lookup_inventory(rows, number)
                        if result['status'] == 'found':
                            item = result['item']
                            self.send_json(200, {
                                'status': 'found',
                                'item': {
                                    'number': item['number'],
                                    'name': engine.text(item.get('name')),
                                    'quantity': engine.json_value(item.get('quantity')),
                                    'location': engine.text(item.get('location')),
                                    'semi_location': engine.text(item.get('semi_location')),
                                    'note': engine.text(item.get('note')),
                                    'date': engine.format_excel_date(item.get('date')),
                                },
                            })
                        elif result['status'] in ('conflict', 'ambiguous'):
                            self.send_json(200, {
                                'status': result['status'],
                                'message': result['message'],
                                'candidates': result.get('candidates', []),
                            })
                        else:
                            self.send_json(200, {
                                'status': 'new_item',
                                'parsed': result['parsed'],
                                'message': result['message'],
                            })
                    elif parsed.path.startswith('/changes/'):
                        request_id = str(uuid.UUID(parsed.path.rsplit('/', 1)[-1]))
                        if config['relay_mode']:
                            entry = config['relay_queue'].get(request_id)
                            if not entry:
                                self.send_json(404, {'error': '요청을 찾을 수 없습니다.'})
                                return
                            self.send_json(200, {'status': entry['status'], 'message': entry['message']})
                        else:
                            with sqlite3.connect(config['db_path']) as db:
                                engine.ensure_jobs_table(db)
                                found = db.execute('SELECT status, payload FROM jobs WHERE id=?', ('app:' + request_id,)).fetchone()
                                if not found:
                                    self.send_json(404, {'error': '요청을 찾을 수 없습니다.'})
                                    return
                                status, raw = found
                                data = json.loads(raw)
                                if status == 'pending':
                                    status, data = engine.process_mobile_request(
                                        db, config['workbook'], config['backup_dir'], config['history_path'],
                                        {'id': request_id, **data['answers']},
                                        excel_writer=config.get('excel_writer'),
                                    )
                                self.send_json(200, engine.format_receipt(status, data))
                    else:
                        self.send_json(404, {'error': '주소를 찾을 수 없습니다.'})
            except engine.InventoryError as exc:
                self.send_json(400, {'error': str(exc)})
            except (ValueError, TypeError):
                self.send_json(400, {'error': '요청을 확인하세요.'})
            except Exception as exc:
                self.send_json(503, {'error': str(exc)})

        def do_POST(self):
            parsed = urlparse(self.path)

            if parsed.path.startswith('/pc/'):
                if not self._check_token(config['pc_token'], 'PC 인증 코드가 올바르지 않습니다.'):
                    return
                try:
                    body = self._read_json(max_len=10_000_000)
                    with lock:
                        if parsed.path == '/pc/snapshot':
                            config['relay_snapshot'] = body.get('items', [])
                            self.send_json(200, {'ok': True, 'count': len(config['relay_snapshot'])})
                        elif parsed.path == '/pc/result':
                            rid = str(uuid.UUID(str(body['id'])))
                            entry = config['relay_queue'].get(rid)
                            if entry:
                                entry['status'] = body['status']
                                entry['message'] = body.get('message', '')
                            self.send_json(200, {'ok': True})
                        else:
                            self.send_json(404, {'error': '주소를 찾을 수 없습니다.'})
                except Exception as exc:
                    self.send_json(400, {'error': str(exc)})
                return

            if parsed.path != '/changes':
                self.send_json(404, {'error': '주소를 찾을 수 없습니다.'})
                return
            if not self._check_token(config['app_token'], '연결 코드가 올바르지 않습니다.'):
                return
            try:
                req = self._read_json(max_len=16384)
                rid = str(uuid.UUID(str(req['id'])))
                with lock:
                    if config['relay_mode']:
                        if rid not in config['relay_queue']:
                            config['relay_queue'][rid] = {
                                'status': 'accepted',
                                'message': 'PC 처리 대기 중',
                                'payload': req,
                            }
                        entry = config['relay_queue'][rid]
                        self.send_json(200, {'status': entry['status'], 'message': entry['message']})
                        return

                    with sqlite3.connect(config['db_path']) as db:
                        status, data = engine.process_mobile_request(
                            db, config['workbook'], config['backup_dir'], config['history_path'],
                            req, excel_writer=config.get('excel_writer'),
                        )
                    if config.get('on_processed'):
                        config['on_processed'](status, data)
                self.send_json(200, engine.format_receipt(status, data))
            except (ValueError, TypeError, engine.InventoryError) as exc:
                self.send_json(400, {'error': str(exc)})
            except Exception as exc:
                self.send_json(503, {'error': str(exc)})

    return Handler


def start_server(host='127.0.0.1', port=8765, workbook=DEFAULT_SOURCE, db_path=DEFAULT_DB,
                 app_token=None, pc_token=None, relay_mode=False, on_processed=None, excel_writer=None):
    wb_path = Path(workbook)
    config = {
        'mode': 'cloud-relay' if relay_mode else 'local-direct',
        'relay_mode': relay_mode,
        'workbook': wb_path,
        'backup_dir': wb_path.parent / '백업',
        'history_path': wb_path.parent / '재고정리내역.xlsx',
        'db_path': Path(db_path),
        'app_token': app_token or str(secrets.randbelow(90_000_000) + 10_000_000),
        'pc_token': pc_token or secrets.token_hex(12),
        'lock': threading.Lock(),
        'relay_snapshot': [],
        'relay_queue': {},
        'on_processed': on_processed,
        'excel_writer': excel_writer,
    }
    if not relay_mode:
        with sqlite3.connect(config['db_path']) as db:
            engine.ensure_jobs_table(db)
    server = ExclusiveHTTPServer((host, port), make_handler(config))
    return server, config


def main():
    parser = argparse.ArgumentParser(description='재고관리 테스트/중계 서버')
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=8765)
    parser.add_argument('--workbook', default=str(DEFAULT_SOURCE))
    parser.add_argument('--relay-sim', action='store_true', help='클라우드 중계 시뮬레이션 모드')
    args = parser.parse_args()
    server, cfg = start_server(host=args.host, port=args.port, workbook=args.workbook, relay_mode=args.relay_sim)
    print(f"서버 실행 중 ({cfg['mode']})", flush=True)
    print(f"주소: http://{args.host}:{args.port}", flush=True)
    print(f"앱 연결 코드: {cfg['app_token']}", flush=True)
    if args.relay_sim:
        print(f"PC 인증 키: {cfg['pc_token']}", flush=True)
    else:
        print(f"대상 엑셀: {cfg['workbook']}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == '__main__':
    main()
