"""PC 재고 자동화 관리 대시보드 (구글 폼/구글 시트 완전 제거 · 모바일 앱 직결/중계 연동).

- 회사 PC(LAN)에서 실행하며, 휴대폰(모바일 데이터 LTE/5G)의 요청을 원격 HTTPS 중계 서버에서
  아웃바운드 폴링으로 수신해 로컬 엑셀 재고관리대장을 직접 수정/초도품 등록합니다.
- 모든 처리 내역 및 충돌/실패 내역은 SQLite + 별도 엑셀(재고정리내역.xlsx)로 자동 저장됩니다.
- Full 재고번호 불일치 / 끝 9자리 충돌 시 엑셀을 수정하지 않고 경고를 강조 표시합니다:
  "동일한 제품으로 추정되는 제품이 있으나, 재고번호가 다름. 확인요망"
"""
from datetime import datetime
import json
import msvcrt
import os
from pathlib import Path
import queue
import secrets
import socket
import sqlite3
import threading
import time
import tkinter as tk
from tkinter import filedialog, messagebox, ttk

import demo_server
import inventory_engine as engine
import relay_client

DESKTOP_DIR = Path(__file__).resolve().parent
APP_DIR = DESKTOP_DIR.parent
DEMO_DIR = APP_DIR / 'demo'
CONFIG_PATH = DESKTOP_DIR / 'pc_config.json'

NAVY, TEAL, BG, TEXT, MUTED = '#172d3c', '#087e79', '#eef3f6', '#182d3c', '#657988'
WHITE, ORANGE, GREEN, RED = '#ffffff', '#d97706', '#15803d', '#b91c1c'


def default_config():
    return {
        'mode': 'local',  # 'relay' (원격 HTTPS 중계: LTE/5G <-> LAN PC) or 'local' (로컬 테스트 서버)
        'workbook_path': str(DEMO_DIR / '시연용_가상재고대장.xlsx'),
        'history_path': str(DEMO_DIR / '재고정리내역.xlsx'),
        'db_path': str(DEMO_DIR / '시연_처리기록.sqlite3'),
        'relay_url': '',
        'pc_token': '',
        'app_code': str(secrets.randbelow(90_000_000) + 10_000_000),
        'local_port': 8765,
        'poll_seconds': 60,
    }


def load_config():
    cfg = default_config()
    if CONFIG_PATH.is_file():
        try:
            saved = json.loads(CONFIG_PATH.read_text(encoding='utf-8'))
            if isinstance(saved, dict):
                cfg.update(saved)
        except Exception:
            pass
    return cfg


def save_config(cfg):
    CONFIG_PATH.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding='utf-8')


def local_ip():
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(('8.8.8.8', 80))
            return s.getsockname()[0]
    except OSError:
        return '127.0.0.1'


class InventoryPCDashboard(tk.Tk):
    def __init__(self):
        super().__init__()
        self.cfg = load_config()
        self.title('재고 자동화 관리 (모바일 앱 연동)')
        self.geometry('1460x860')
        self.minsize(1100, 680)
        self.configure(bg=BG)

        self.events = queue.Queue()
        self.running = False
        self.busy = False
        self.closing = False
        self.lock_file = None
        self.local_server = None
        self.local_thread = None
        self.last_poll = 0.0
        self.last_poll_wall = 0.0
        self.last_tick_wall = time.time()
        self.wake_sync_at = None
        self.wake_retries_left = 0
        self.last_snapshot_sig = None
        self.filter_mode = 'all'
        self.jobs = {}

        self.status_var = tk.StringVar(value='대기 중 (시작 버튼을 눌러 수신을 시작하세요)')
        self.conn_var = tk.StringVar(value=self._mode_label())
        self.wb_var = tk.StringVar(value=Path(self.cfg['workbook_path']).name)
        self.checked_var = tk.StringVar(value='확인 전')
        self.counts_var = tk.StringVar(value='수정 0  |  초도품 0  |  확인요망/실패 0')
        self.detail_var = tk.StringVar(value='좌측 목록에서 처리 내역을 선택하면 상세 변동 내역이 표시됩니다.')

        self._build_ui()
        self.refresh_history()
        self.protocol('WM_DELETE_WINDOW', self.on_close)
        self.after(250, self._drain_events)

    def _mode_label(self):
        if self.cfg.get('mode') == 'relay':
            url = self.cfg.get('relay_url') or '(주소 미설정)'
            sec = int(self.cfg.get('poll_seconds', 60))
            kind = '구글 Apps Script' if relay_client.is_apps_script(url) else '원격 HTTPS 중계'
            return f'{kind} ({sec}초 주기)\n{url}'
        return f"로컬 테스트 서버 (포트 {self.cfg.get('local_port', 8765)})\n연결 코드: {self.cfg.get('app_code')}"

    def _label(self, parent, text='', **kw):
        kw.setdefault('font', ('맑은 고딕', 10))
        return tk.Label(parent, text=text, **kw)

    def _button(self, parent, text, cmd, primary=False):
        return tk.Button(
            parent, text=text, command=cmd, relief='flat', bd=0,
            bg=TEAL if primary else '#e7eef1', fg=WHITE if primary else TEXT,
            activebackground='#096f6b', activeforeground=WHITE,
            font=('맑은 고딕', 10, 'bold'), padx=14, pady=8, cursor='hand2',
        )

    def _build_ui(self):
        sidebar = tk.Frame(self, bg=NAVY, width=220)
        sidebar.pack(side='left', fill='y')
        sidebar.pack_propagate(False)
        self._label(sidebar, '재고 자동화 관리', bg=NAVY, fg=WHITE, font=('맑은 고딕', 13, 'bold')).pack(anchor='w', padx=16, pady=(28, 6))
        self._label(sidebar, '모바일 앱 직결 · 엑셀 자동반영', bg=NAVY, fg='#9ec2cf', font=('맑은 고딕', 9)).pack(anchor='w', padx=16, pady=(0, 26))

        nav_items = [
            ('전체 내역', lambda: self.set_filter('all')),
            ('기존 품목 수정', lambda: self.set_filter('update')),
            ('초도품 신규 등록', lambda: self.set_filter('create')),
            ('확인요망 / 실패', lambda: self.set_filter('failed')),
            ('재고정리내역 열기', self.open_history_excel),
            ('대상 엑셀 열기', self.open_source_excel),
            ('연결 · 엑셀 설정', self.open_settings),
        ]
        for label, fn in nav_items:
            tk.Button(
                sidebar, text=label, command=fn, anchor='w', bg=NAVY, fg=WHITE,
                relief='flat', activebackground=TEAL, activeforeground=WHITE,
                font=('맑은 고딕', 10, 'bold' if '설정' in label else 'normal'),
                padx=20, pady=11, cursor='hand2',
            ).pack(fill='x', padx=8, pady=1)

        self._label(
            sidebar,
            '구글 폼/시트 없이 휴대폰 앱 요청을 바로 로컬 엑셀에 반영합니다.\n\n창을 닫으면 수신이 중지됩니다.',
            bg=NAVY, fg='#b8cbd3', wraplength=188, justify='left', font=('맑은 고딕', 9),
        ).pack(side='bottom', padx=16, pady=22)

        main = tk.Frame(self, bg=BG)
        main.pack(side='left', fill='both', expand=True, padx=18, pady=18)

        header = tk.Frame(main, bg=WHITE, padx=20, pady=15)
        header.pack(fill='x')
        self._label(header, textvariable=self.status_var, bg=WHITE, fg=TEXT, font=('맑은 고딕', 16, 'bold')).pack(side='left')
        self._button(header, '설정', self.open_settings).pack(side='right', padx=(8, 0))
        self._button(header, '지금 동기화', self.sync_now).pack(side='right', padx=(8, 0))
        self.toggle_btn = self._button(header, '수신 시작', self.toggle_running, primary=True)
        self.toggle_btn.pack(side='right')

        cards = tk.Frame(main, bg=BG)
        cards.pack(fill='x', pady=12)
        for title, var in [
            ('연결 방식', self.conn_var),
            ('대상 재고대장 엑셀', self.wb_var),
            ('마지막 확인', self.checked_var),
            ('처리 현황', self.counts_var),
        ]:
            card = tk.Frame(cards, bg=WHITE, padx=16, pady=12)
            card.pack(side='left', fill='both', expand=True, padx=(0, 10))
            self._label(card, title, bg=WHITE, fg=MUTED, font=('맑은 고딕', 9, 'bold')).pack(anchor='w')
            self._label(card, textvariable=var, bg=WHITE, fg=TEXT, font=('맑은 고딕', 11, 'bold'), wraplength=250, justify='left').pack(anchor='w', pady=(8, 0))

        body = tk.Frame(main, bg=BG)
        body.pack(fill='both', expand=True)

        left = tk.Frame(body, bg=WHITE, padx=14, pady=14)
        left.pack(side='left', fill='both', expand=True, padx=(0, 12))
        titlebar = tk.Frame(left, bg=WHITE)
        titlebar.pack(fill='x', pady=(0, 10))
        self.table_title = self._label(titlebar, '최근 처리 내역 (전체)', bg=WHITE, fg=TEXT, font=('맑은 고딕', 14, 'bold'))
        self.table_title.pack(side='left')
        self._button(titlebar, '새로고침', self.refresh_history).pack(side='right')

        style = ttk.Style(self)
        style.theme_use('clam')
        style.configure('Treeview', background=WHITE, foreground=TEXT, rowheight=34, fieldbackground=WHITE, font=('맑은 고딕', 10), borderwidth=0)
        style.configure('Treeview.Heading', background='#e6edf0', foreground=TEXT, font=('맑은 고딕', 10, 'bold'), relief='flat')
        style.map('Treeview', background=[('selected', '#cae8e6')], foreground=[('selected', TEXT)])

        cols = ('time', 'kind', 'number', 'name', 'delta', 'status')
        self.table = ttk.Treeview(left, columns=cols, show='headings', selectmode='browse')
        for col, text, w in [
            ('time', '처리 일시', 145),
            ('kind', '구분', 95),
            ('number', 'Full 재고번호', 160),
            ('name', '품명', 190),
            ('delta', '수량 변동', 95),
            ('status', '상태', 95),
        ]:
            self.table.heading(col, text=text)
            self.table.column(col, width=w, minwidth=65, stretch=True, anchor='center' if col in ('kind', 'delta', 'status') else 'w')

        self.table.tag_configure('done', foreground=GREEN)
        self.table.tag_configure('create', foreground='#0f766e')
        self.table.tag_configure('conflict', foreground=RED)
        self.table.tag_configure('failed', foreground=ORANGE)

        scroll = ttk.Scrollbar(left, orient='vertical', command=self.table.yview)
        self.table.configure(yscrollcommand=scroll.set)
        scroll.pack(side='right', fill='y')
        self.table.pack(fill='both', expand=True)
        self.table.bind('<<TreeviewSelect>>', self.on_select_job)

        right = tk.Frame(body, bg=WHITE, width=340, padx=18, pady=18)
        right.pack(side='right', fill='y')
        right.pack_propagate(False)
        self._label(right, '상세 정보', bg=WHITE, fg=TEXT, font=('맑은 고딕', 14, 'bold')).pack(anchor='w')
        self.detail_label = self._label(right, textvariable=self.detail_var, bg=WHITE, fg=TEXT, wraplength=300, justify='left', anchor='nw', font=('맑은 고딕', 10))
        self.detail_label.pack(fill='both', expand=True, pady=16)
        self._button(right, '재고정리내역 엑셀 열기', self.open_history_excel, primary=True).pack(fill='x')

    def set_filter(self, mode):
        self.filter_mode = mode
        titles = {
            'all': '최근 처리 내역 (전체)',
            'update': '기존 품목 수정 내역',
            'create': '초도품 신규 등록 내역',
            'failed': '확인요망 · 실패 항목',
        }
        self.table_title.configure(text=titles[mode])
        self.refresh_history()

    def refresh_history(self):
        db_path = Path(self.cfg['db_path'])
        rows = []
        if db_path.is_file():
            try:
                with sqlite3.connect(f'file:{db_path.as_posix()}?mode=ro', uri=True, timeout=2) as db:
                    rows = db.execute('SELECT id, status, payload FROM jobs ORDER BY rowid DESC').fetchall()
            except sqlite3.Error as exc:
                self.detail_var.set('처리 기록을 읽을 수 없습니다.\n' + str(exc))
                return

        self.jobs = {}
        self.table.delete(*self.table.get_children())
        c_upd = c_new = c_fail = 0
        for job_id, status, payload in rows:
            try:
                data = json.loads(payload)
            except (ValueError, TypeError):
                continue
            kind = data.get('kind', 'update')
            is_conflict = (data.get('code') == 'conflict') or (engine.CONFLICT_MESSAGE in str(data.get('error', '')))
            if status == 'done':
                if kind == 'create':
                    c_new += 1
                    kind_txt, tag, st_txt = '초도품 등록', 'create', '등록 완료'
                else:
                    c_upd += 1
                    kind_txt, tag, st_txt = '기존 수정', 'done', '반영 완료'
            elif status == 'failed' or data.get('error'):
                c_fail += 1
                kind_txt = '재고번호 충돌' if is_conflict else '확인 필요'
                tag = 'conflict' if is_conflict else 'failed'
                st_txt = '확인요망' if is_conflict else '실패'
            else:
                kind_txt, tag, st_txt = '대기 중', 'failed', '처리 중'

            if self.filter_mode == 'update' and not (status == 'done' and kind != 'create'):
                continue
            if self.filter_mode == 'create' and not (status == 'done' and kind == 'create'):
                continue
            if self.filter_mode == 'failed' and status == 'done':
                continue

            old, new, ans = data.get('old') or {}, data.get('new') or {}, data.get('answers') or {}
            num = new.get('number') or old.get('number') or ans.get('number', '')
            name = new.get('name') or old.get('name') or ans.get('name', '')
            delta = data.get('delta')
            delta_txt = f'{delta:+g}' if isinstance(delta, (int, float)) else '—'
            iid = self.table.insert(
                '', 'end',
                values=(engine.text(data.get('when')).replace('T', ' '), kind_txt, num, name, delta_txt, st_txt),
                tags=(tag,),
            )
            self.jobs[iid] = (job_id, status, data)

        self.counts_var.set(f'수정 {c_upd}  |  초도품 {c_new}  |  확인요망/실패 {c_fail}')

    def on_select_job(self, _event=None):
        sel = self.table.selection()
        if not sel or sel[0] not in self.jobs:
            return
        job_id, status, data = self.jobs[sel[0]]
        old, new, ans = data.get('old') or {}, data.get('new') or {}, data.get('answers') or {}
        kind = data.get('kind', 'update')
        lines = [
            f"요청 ID: {job_id}",
            f"접수 일시: {engine.text(data.get('when')).replace('T', ' ')}",
            f"Full 재고번호: {new.get('number') or old.get('number') or ans.get('number', '')}",
        ]
        if status == 'done':
            self.detail_label.configure(fg=TEXT)
            if kind == 'create':
                lines += [
                    '구분: 초도품 신규 등록',
                    f"품명: {new.get('name') or '—'}",
                    f"등록 수량: {new.get('quantity')}",
                    f"완제품 위치: {new.get('location') or '—'}",
                    f"비고: {new.get('note') or '—'}",
                    f"확인날짜: {engine.format_excel_date(new.get('date'))}",
                    f"반영 완료: {engine.text(data.get('completed_at')).replace('T', ' ')}",
                ]
            else:
                lines += [
                    '구분: 기존 품목 수정',
                    f"품명: {old.get('name') or '—'} → {new.get('name') or '—'}",
                    f"수량: {old.get('quantity')} → {new.get('quantity')}",
                    f"완제품 위치: {old.get('location') or '—'} → {new.get('location') or '—'}",
                    f"비고: {old.get('note') or '—'} → {new.get('note') or '—'}",
                    f"확인날짜: {engine.format_excel_date(new.get('date'))}",
                    f"반영 완료: {engine.text(data.get('completed_at')).replace('T', ' ')}",
                ]
        else:
            is_conflict = (data.get('code') == 'conflict') or (engine.CONFLICT_MESSAGE in str(data.get('error', '')))
            self.detail_label.configure(fg=RED if is_conflict else ORANGE)
            lines += [
                '',
                '⚠ 확인요망 / 실패 사유:',
                data.get('error', '처리 대기 중입니다.'),
            ]
            cands = data.get('candidates') or []
            if cands:
                lines.append('')
                lines.append('엑셀에 이미 등록된 유사 재고번호:')
                for c in cands:
                    lines.append(f"  - {c.get('number')} ({c.get('name')}) [행 {c.get('row')}]")
        self.detail_var.set('\n'.join(lines))

    def _acquire_lock(self):
        if self.lock_file is not None:
            return True
        lock = (DESKTOP_DIR / '실행중.lock').open('a+b')
        lock.seek(0)
        try:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            lock.close()
            messagebox.showerror('실행 중', '이미 다른 재고 자동화 PC 프로그램이 실행 중입니다.', parent=self)
            return False
        self.lock_file = lock
        return True

    def _release_lock(self):
        if self.lock_file is not None:
            try:
                self.lock_file.seek(0)
                msvcrt.locking(self.lock_file.fileno(), msvcrt.LK_UNLCK, 1)
            except OSError:
                pass
            self.lock_file.close()
            self.lock_file = None

    def toggle_running(self):
        if self.running:
            self._stop_all()
            return
        if not Path(self.cfg['workbook_path']).is_file():
            messagebox.showerror('엑셀 파일 없음', f"대상 엑셀 파일을 찾을 수 없습니다:\n{self.cfg['workbook_path']}", parent=self)
            return
        if not self._acquire_lock():
            return

        if self.cfg.get('mode') == 'relay':
            if not self.cfg.get('relay_url') or not self.cfg.get('pc_token'):
                self._release_lock()
                messagebox.showwarning('중계 설정 필요', '원격 중계 모드에서는 HTTPS 중계 서버 주소와 PC 인증 키를 먼저 설정하세요.', parent=self)
                self.open_settings()
                return
            self.running = True
            self.toggle_btn.configure(text='수신 중지')
            self.status_var.set('원격 중계(LTE/5G) 수신 실행 중')
            self.sync_now()
        else:
            try:
                port = int(self.cfg.get('local_port', 8765))
                server, srv_cfg = demo_server.start_server(
                    host='0.0.0.0',
                    port=port,
                    workbook=self.cfg['workbook_path'],
                    db_path=self.cfg['db_path'],
                    app_token=self.cfg['app_code'],
                    on_processed=lambda st, dt: self.events.put(('local_job', (st, dt))),
                )
                self.local_server = server
                self.local_thread = threading.Thread(target=server.serve_forever, daemon=True)
                self.local_thread.start()
                self.running = True
                self.toggle_btn.configure(text='수신 중지')
                ip = local_ip()
                self.conn_var.set(f"로컬 테스트 서버 실행 중\nhttp://{ip}:{port}  (코드: {srv_cfg['app_token']})")
                self.status_var.set('로컬 테스트 서버 수신 중')
            except Exception as exc:
                self._release_lock()
                messagebox.showerror('서버 시작 실패', str(exc), parent=self)

    def _stop_all(self):
        self.running = False
        if self.local_server is not None:
            try:
                self.local_server.shutdown()
                self.local_server.server_close()
            except Exception:
                pass
            self.local_server = None
        self.toggle_btn.configure(text='수신 시작')
        self.status_var.set('수신 일시정지')
        self.conn_var.set(self._mode_label())
        if not self.busy:
            self._release_lock()

    def sync_now(self):
        if self.cfg.get('mode') != 'relay':
            self.refresh_history()
            return
        if self.busy or self.closing:
            return
        self.busy = True
        self.status_var.set('원격 중계 서버 동기화 중…')

        def worker():
            try:
                wb_path = Path(self.cfg['workbook_path'])
                backup_dir = wb_path.parent / '백업'
                history_path = Path(self.cfg['history_path'])
                db_path = Path(self.cfg['db_path'])
                relay_url = self.cfg['relay_url']
                pc_token = self.cfg['pc_token']

                # 1. Pull pending mobile requests and process against Excel
                pending = relay_client.fetch_pending(relay_url, pc_token)
                processed = 0
                with sqlite3.connect(db_path) as db:
                    engine.ensure_jobs_table(db)
                    for req in pending:
                        status, data = engine.process_mobile_request(db, wb_path, backup_dir, history_path, req)
                        rcpt = engine.format_receipt(status, data)
                        relay_client.report_result(relay_url, pc_token, req['id'], rcpt['status'], rcpt['message'])
                        processed += 1

                # 2. Upload latest workbook snapshot if workbook changed or first sync
                st = wb_path.stat()
                sig = (st.st_mtime_ns, st.st_size)
                if sig != self.last_snapshot_sig or processed > 0:
                    snapshot = engine.build_catalog_snapshot(wb_path)
                    relay_client.upload_snapshot(relay_url, pc_token, snapshot)
                    self.last_snapshot_sig = sig

                self.events.put(('sync_ok', f'동기화 완료 (처리 {processed}건)'))
            except Exception as exc:
                self.events.put(('sync_err', str(exc)))

        threading.Thread(target=worker, daemon=True).start()

    def _drain_events(self):
        now_wall = time.time()
        now_mono = time.monotonic()
        wall_gap = now_wall - self.last_tick_wall
        self.last_tick_wall = now_wall

        # Detect Windows Sleep/Hibernate wake-up (wall clock jumped >= 15s between 250ms ticks)
        if self.running and self.cfg.get('mode') == 'relay' and wall_gap >= 15.0:
            self.wake_sync_at = now_mono + 3.0
            self.wake_retries_left = 3
            self.status_var.set('절전 복귀 감지 · 3초 후 자동 반영')

        try:
            while True:
                kind, val = self.events.get_nowait()
                if kind == 'local_job':
                    self.checked_var.set(datetime.now().strftime('%Y-%m-%d %H:%M:%S'))
                    self.refresh_history()
                elif kind == 'sync_ok':
                    self.busy = False
                    self.last_poll = time.monotonic()
                    self.last_poll_wall = time.time()
                    self.wake_sync_at = None
                    self.wake_retries_left = 0
                    self.checked_var.set(datetime.now().strftime('%Y-%m-%d %H:%M:%S'))
                    self.status_var.set('원격 중계(LTE/5G) 수신 실행 중' if self.running else '동기화 완료')
                    self.refresh_history()
                elif kind == 'sync_err':
                    self.busy = False
                    self.last_poll = time.monotonic()
                    self.last_poll_wall = time.time()
                    if self.running and self.wake_retries_left > 0:
                        self.wake_retries_left -= 1
                        self.wake_sync_at = time.monotonic() + 8.0
                        self.status_var.set('절전 복귀 네트워크 확인 중 (8초 후 재시도)')
                    else:
                        self.wake_sync_at = None
                        self.status_var.set('중계 연결 확인 필요')
                    self.detail_var.set('원격 중계 동기화 오류:\n\n' + val)
                    self.detail_label.configure(fg=RED)
                if self.closing and not self.busy:
                    self._release_lock()
                    self.destroy()
                    return
        except queue.Empty:
            pass

        if self.running and self.cfg.get('mode') == 'relay' and not self.busy:
            interval = max(3, int(self.cfg.get('poll_seconds', 60)))
            if self.wake_sync_at is not None:
                if now_mono >= self.wake_sync_at:
                    self.wake_sync_at = None
                    self.sync_now()
            elif (now_mono - self.last_poll >= interval) or (now_wall - self.last_poll_wall >= interval):
                self.sync_now()
        self.after(250, self._drain_events)

    def open_history_excel(self):
        p = Path(self.cfg['history_path'])
        if not p.is_file():
            with sqlite3.connect(self.cfg['db_path']) as db:
                engine.ensure_jobs_table(db)
                engine.export_history_workbook(db, p)
        try:
            os.startfile(p)
        except OSError as exc:
            messagebox.showerror('열기 실패', str(exc), parent=self)

    def open_source_excel(self):
        p = Path(self.cfg['workbook_path'])
        if not p.is_file():
            messagebox.showerror('파일 없음', str(p), parent=self)
            return
        try:
            os.startfile(p)
        except OSError as exc:
            messagebox.showerror('열기 실패', str(exc), parent=self)

    def open_settings(self):
        win = tk.Toplevel(self)
        win.title('연결 및 엑셀 파일 설정')
        win.geometry('600x500')
        win.configure(bg=WHITE)
        win.grab_set()

        mode_var = tk.StringVar(value=self.cfg.get('mode', 'local'))
        wb_var = tk.StringVar(value=self.cfg['workbook_path'])
        hist_var = tk.StringVar(value=self.cfg['history_path'])
        url_var = tk.StringVar(value=self.cfg.get('relay_url', ''))
        token_var = tk.StringVar(value=self.cfg.get('pc_token', ''))
        code_var = tk.StringVar(value=self.cfg.get('app_code', ''))
        poll_var = tk.StringVar(value=str(self.cfg.get('poll_seconds', 60)))

        pad = {'padx': 18, 'pady': 6}
        self._label(win, '연결 모드', bg=WHITE, fg=TEXT, font=('맑은 고딕', 10, 'bold')).pack(anchor='w', padx=18, pady=(14, 4))
        row_m = tk.Frame(win, bg=WHITE)
        row_m.pack(fill='x', padx=18)
        tk.Radiobutton(row_m, text='구글 Apps Script / 원격 HTTPS 중계 (회사 LAN PC ↔ 휴대폰 LTE/5G)', variable=mode_var, value='relay', bg=WHITE).pack(anchor='w')
        tk.Radiobutton(row_m, text='로컬 테스트 서버 (같은 네트워크 / 로컬 검증용)', variable=mode_var, value='local', bg=WHITE).pack(anchor='w')

        def file_row(title, var):
            self._label(win, title, bg=WHITE, fg=TEXT, font=('맑은 고딕', 10, 'bold')).pack(anchor='w', padx=18, pady=(10, 2))
            f = tk.Frame(win, bg=WHITE)
            f.pack(fill='x', padx=18)
            tk.Entry(f, textvariable=var, font=('맑은 고딕', 9)).pack(side='left', fill='x', expand=True)
            def pick():
                chosen = filedialog.askopenfilename(parent=win, filetypes=[('Excel', '*.xlsx')])
                if chosen:
                    var.set(chosen)
            tk.Button(f, text='찾기', command=pick, bg='#e7eef1', relief='flat', padx=10).pack(side='right', padx=(6, 0))

        file_row('대상 재고관리대장 엑셀 (.xlsx)', wb_var)
        file_row('최신화 내역 저장 엑셀 (재고정리내역.xlsx)', hist_var)

        self._label(win, '구글 Apps Script 웹 앱 URL (https://script.google.com/macros/s/.../exec)', bg=WHITE, fg=TEXT, font=('맑은 고딕', 10, 'bold')).pack(anchor='w', padx=18, pady=(10, 2))
        tk.Entry(win, textvariable=url_var, font=('맑은 고딕', 9)).pack(fill='x', **pad)

        self._label(win, 'PC 인증 키 (PC_TOKEN)  /  로컬 8자리 코드  /  자동 확인 주기(초)', bg=WHITE, fg=TEXT, font=('맑은 고딕', 10, 'bold')).pack(anchor='w', padx=18, pady=(6, 2))
        f_tok = tk.Frame(win, bg=WHITE)
        f_tok.pack(fill='x', padx=18)
        tk.Entry(f_tok, textvariable=token_var, show='*', font=('맑은 고딕', 9)).pack(side='left', fill='x', expand=True, padx=(0, 6))
        tk.Entry(f_tok, textvariable=code_var, width=12, font=('맑은 고딕', 9)).pack(side='left', padx=(0, 6))
        tk.Entry(f_tok, textvariable=poll_var, width=8, font=('맑은 고딕', 9)).pack(side='right')
        self._label(win, '※ 자동 확인 주기 추천: 60초(1분) 또는 300초(5분) — 구글 무료 한도 24시간 여유 운영', bg=WHITE, fg=MUTED, font=('맑은 고딕', 8.5)).pack(anchor='w', padx=18, pady=(2, 0))

        def on_save():
            if self.running:
                self._stop_all()
            try:
                poll_sec = max(10, int(poll_var.get().strip()))
            except ValueError:
                messagebox.showerror('입력 오류', '자동 확인 주기는 10 이상의 숫자로 입력하세요 (예: 60 또는 300).', parent=win)
                return
            self.cfg['mode'] = mode_var.get()
            self.cfg['workbook_path'] = wb_var.get().strip()
            self.cfg['history_path'] = hist_var.get().strip()
            self.cfg['db_path'] = str(Path(self.cfg['workbook_path']).parent / '처리기록.sqlite3')
            self.cfg['relay_url'] = url_var.get().strip().rstrip('/')
            self.cfg['pc_token'] = token_var.get().strip()
            self.cfg['poll_seconds'] = poll_sec
            if code_var.get().strip():
                self.cfg['app_code'] = code_var.get().strip()
            save_config(self.cfg)
            self.wb_var.set(Path(self.cfg['workbook_path']).name)
            self.conn_var.set(self._mode_label())
            self.last_snapshot_sig = None
            self.refresh_history()
            win.destroy()

        self._button(win, '설정 저장', on_save, primary=True).pack(pady=16)

    def on_close(self):
        self.closing = True
        self._stop_all()
        if not self.busy:
            self._release_lock()
            self.destroy()


if __name__ == '__main__':
    InventoryPCDashboard().mainloop()
