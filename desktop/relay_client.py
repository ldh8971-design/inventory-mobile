"""HTTPS outbound client connecting the company LAN PC to Google Apps Script or Cloud Relay.

Uses only Python standard library so zero extra packages are required on company PCs.
"""
import json
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


class RelayError(RuntimeError):
    pass


def is_apps_script(relay_url):
    return 'script.google.com/macros/' in relay_url.strip().lower()


def _call_apps_script(relay_url, pc_token, action, extra=None, timeout=30):
    base = relay_url.strip()
    body = {'action': action, 'token': pc_token.strip()}
    if extra:
        body.update(extra)
    data = json.dumps(body, ensure_ascii=False, default=str).encode('utf-8')
    headers = {
        'Content-Type': 'text/plain; charset=utf-8',
        'Accept': 'application/json',
        'User-Agent': 'InventoryPC/1.0',
    }
    req = Request(base, data=data, headers=headers, method='POST')
    try:
        with urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode('utf-8', errors='replace')
            try:
                parsed = json.loads(raw) if raw else {}
            except ValueError as exc:
                raise RelayError('Google Apps Script 응답이 JSON이 아닙니다. 웹 앱 배포 권한(모든 사용자)을 확인하세요.') from exc
            if isinstance(parsed, dict) and parsed.get('error'):
                raise RelayError(str(parsed['error']))
            return parsed
    except HTTPError as exc:
        body_txt = exc.read().decode('utf-8', errors='replace')
        raise RelayError(f'Apps Script 오류 ({exc.code}): {body_txt[:300]}') from exc
    except URLError as exc:
        raise RelayError(f'Google Apps Script에 연결할 수 없습니다: {exc.reason}') from exc
    except TimeoutError as exc:
        raise RelayError('Google Apps Script 응답 시간이 초과되었습니다.') from exc


def _call_rest(relay_url, pc_token, path, payload=None, timeout=20):
    base = relay_url.strip().rstrip('/')
    if not (base.startswith('https://') or base.startswith('http://127.0.0.1') or base.startswith('http://localhost')):
        raise RelayError('원격 중계 서버는 https:// 주소만 사용할 수 있습니다.')
    headers = {
        'Authorization': f'Bearer {pc_token.strip()}',
        'Accept': 'application/json',
        'User-Agent': 'InventoryPC/1.0',
    }
    data = None
    method = 'GET'
    if payload is not None:
        method = 'POST'
        headers['Content-Type'] = 'application/json; charset=utf-8'
        data = json.dumps(payload, ensure_ascii=False, default=str).encode('utf-8')
    req = Request(base + path, data=data, headers=headers, method=method)
    try:
        with urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode('utf-8')
            return json.loads(raw) if raw else {}
    except HTTPError as exc:
        body = ''
        try:
            body = exc.read().decode('utf-8', errors='replace')
            parsed = json.loads(body)
            msg = parsed.get('error') or body
        except Exception:
            msg = body or str(exc)
        raise RelayError(f'중계 서버 오류 ({exc.code}): {msg}') from exc
    except URLError as exc:
        raise RelayError(f'중계 서버에 연결할 수 없습니다: {exc.reason}') from exc
    except TimeoutError as exc:
        raise RelayError('중계 서버 응답 시간이 초과되었습니다.') from exc


def verify_relay(relay_url, pc_token):
    if is_apps_script(relay_url):
        return _call_apps_script(relay_url, pc_token, 'pc_health', timeout=20)
    return _call_rest(relay_url, pc_token, '/pc/health', timeout=15)


def upload_snapshot(relay_url, pc_token, items):
    if is_apps_script(relay_url):
        return _call_apps_script(relay_url, pc_token, 'pc_snapshot', {'items': items}, timeout=45)
    return _call_rest(relay_url, pc_token, '/pc/snapshot', {'items': items}, timeout=30)


def fetch_pending(relay_url, pc_token):
    if is_apps_script(relay_url):
        res = _call_apps_script(relay_url, pc_token, 'pc_pending', timeout=25)
    else:
        res = _call_rest(relay_url, pc_token, '/pc/pending', timeout=20)
    return res.get('requests', [])


def report_result(relay_url, pc_token, request_id, status, message):
    if is_apps_script(relay_url):
        return _call_apps_script(
            relay_url, pc_token, 'pc_result',
            {'id': request_id, 'status': status, 'message': message},
            timeout=25,
        )
    return _call_rest(
        relay_url,
        pc_token,
        '/pc/result',
        {'id': request_id, 'status': status, 'message': message},
        timeout=20,
    )
