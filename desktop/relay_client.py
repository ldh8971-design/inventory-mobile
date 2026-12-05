"""HTTPS outbound client connecting the company LAN PC to the Cloud Relay server.

Uses only Python standard library so zero extra packages are required on company PCs.
"""
import json
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


class RelayError(RuntimeError):
    pass


def _call(relay_url, pc_token, path, payload=None, timeout=20):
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
    return _call(relay_url, pc_token, '/pc/health', timeout=15)


def upload_snapshot(relay_url, pc_token, items):
    return _call(relay_url, pc_token, '/pc/snapshot', {'items': items}, timeout=30)


def fetch_pending(relay_url, pc_token):
    res = _call(relay_url, pc_token, '/pc/pending', timeout=20)
    return res.get('requests', [])


def report_result(relay_url, pc_token, request_id, status, message):
    return _call(
        relay_url,
        pc_token,
        '/pc/result',
        {'id': request_id, 'status': status, 'message': message},
        timeout=20,
    )
