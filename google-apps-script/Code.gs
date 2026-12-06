/**
 * 재고 자동화 모바일 앱 <-> 회사 PC 연동용 Google Apps Script
 *
 * [설치 방법]
 * 1. 새 구글 스프레드시트를 만들고 상단 메뉴 [확장 프로그램] -> [Apps Script] 열기
 * 2. 기존 코드를 모두 지우고 이 파일 전체를 붙여넣기 후 저장 (Ctrl+S)
 * 3. 상단 함수 선택에서 `setupTokens` 선택 -> [실행] 클릭 (최초 1회: 보안 토큰 자동 생성 & 시트 초기화)
 *    - 실행 로그에 표시된 APP_TOKEN (휴대폰 앱 입력용)과 PC_TOKEN (PC 프로그램 입력용)을 복사해 보관하세요.
 *    - (원하는 토큰으로 직접 바꾸려면 좌측 톱니바퀴 [프로젝트 설정] -> [스크립트 속성]에서 수정 가능)
 * 4. 우측 상단 [배포] -> [새 배포] -> 유형: [웹 앱]
 *    - 다음 사용자 권한으로 실행: 나(본인 계정)
 *    - 액세스 권한이 있는 사용자: 모든 사용자
 *    - [배포] 클릭 후 생성된 웹 앱 URL (https://script.google.com/macros/s/.../exec) 복사
 * 5. 앱 [서버 연결] 탭과 PC 프로그램 [설정]에 해당 URL과 각 토큰 입력!
 */

const CONFLICT_MESSAGE = '동일한 제품으로 추정되는 제품이 있으나, 재고번호가 다름. 확인요망';
const SHEET_REQUESTS = '모바일요청';
const SHEET_CATALOG = '재고스냅샷';

const REQ_HEADERS = [
  '요청ID', '접수일시', '상태', '처리메시지',
  '재고번호', '품명', '수량', '완제품위치', '비고', '갱신일시'
];

const CAT_HEADERS = [
  '엑셀행', 'Full재고번호', '정규화번호', '끝9자리',
  '품명', '수량', '완제품위치', '반제품위치', '비고', '확인날짜'
];

/**
 * 최초 1회 실행 함수: 시트 탭 생성 및 32자리 랜덤 보안 토큰 자동 발급
 */
function setupTokens() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  ensureSheet_(ss, SHEET_REQUESTS, REQ_HEADERS);
  ensureSheet_(ss, SHEET_CATALOG, CAT_HEADERS);

  const props = PropertiesService.getScriptProperties();
  let appToken = props.getProperty('APP_TOKEN');
  let pcToken = props.getProperty('PC_TOKEN');
  if (!appToken) {
    appToken = randomToken_(32);
    props.setProperty('APP_TOKEN', appToken);
  }
  if (!pcToken) {
    pcToken = randomToken_(32);
    props.setProperty('PC_TOKEN', pcToken);
  }
  Logger.log('=== 초기 설정 완료 ===');
  Logger.log('휴대폰 앱 연결 코드 (APP_TOKEN): ' + appToken);
  Logger.log('회사 PC 인증 키 (PC_TOKEN): ' + pcToken);
  Logger.log('※ 보안을 위해 외부에 공유하지 마세요. 프로젝트 설정 > 스크립트 속성에서 언제든 확인/변경할 수 있습니다.');
}

function randomToken_(len) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < len; i++) {
    out += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return out;
}

function ensureSheet_(ss, name, headers) {
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
  } else if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function jsonOut_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function safeEqual_(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function extractQrCode13_(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (!s) return null;
  let m = s.match(/^([A-Z0-9]{13})\d{7}[A-Z]{2}/);
  if (m) return m[1].slice(0, 4) + '-' + m[1].slice(4);
  m = s.match(/(?:^|[^A-Z0-9])(\d{4})-([A-Z0-9]{9})(?=$|[^A-Z0-9])/);
  if (m) return m[1] + '-' + m[2];
  m = s.match(/(?:^|[^A-Z0-9])(\d{4})-([A-Z0-9]{2})-([A-Z0-9]{3})-([A-Z0-9]{4})(?=$|[^A-Z0-9])/);
  if (m) return m[1] + '-' + m[2] + m[3] + m[4];
  m = s.match(/(?:^|[\s,;/|:=()[\]])(\d{4}[A-Z0-9]{9})(?=$|[\s,;/|:=()[\]])/);
  if (m) return m[1].slice(0, 4) + '-' + m[1].slice(4);
  m = s.match(/^(\d{4}[A-Z0-9]{9})(?=\s|[A-Z]{2,}|$)/);
  if (m) return m[1].slice(0, 4) + '-' + m[1].slice(4);
  return null;
}

function parseInventoryNumber_(value) {
  const raw = String(value || '').trim().toUpperCase();
  if (!raw) throw new Error('재고번호를 입력하세요.');

  if (/\s/.test(raw) || /^([A-Z0-9]{13})\d{7}[A-Z]{2}/.test(raw)) {
    const qrCode = extractQrCode13_(raw);
    if (qrCode) {
      const code13 = qrCode.replace(/-/g, '');
      return {
        display: qrCode,
        compact: code13,
        suffix9: code13.slice(-9),
        is_full: true,
      };
    }
  }
  if (!/^(?:[A-Z0-9]{9}|[A-Z0-9]{13}|[A-Z0-9]+(?:-[A-Z0-9]+)+)$/.test(raw)) {
    throw new Error('재고번호 13자리(하이픈 포함 14자리) 또는 마지막 9자리를 입력하세요.');
  }
  const compact = raw.replace(/-/g, '');
  if (compact.length < 9) throw new Error('재고번호 마지막 9자리를 모두 입력하세요.');
  const isFull = compact.length > 9;
  const display = compact.length === 13
    ? (compact.slice(0, 4) + '-' + compact.slice(4))
    : raw;
  return {
    display: display,
    compact: compact,
    suffix9: compact.slice(-9),
    is_full: isFull,
  };
}

function doGet() {
  return jsonOut_({ mode: 'google-apps-script', ok: true });
}

/**
 * 모든 앱/PC 요청을 POST (Content-Type: text/plain)로 수신하여
 * 브라우저 CORS 프리플라이트 오류 없이 안전하게 토큰 검증 & 처리합니다.
 */
function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) ? e.postData.contents : '{}');
    const action = String(body.action || '');
    const token = String(body.token || '').trim();

    const props = PropertiesService.getScriptProperties();
    const appToken = props.getProperty('APP_TOKEN') || '';
    const pcToken = props.getProperty('PC_TOKEN') || '';

    if (!appToken || !pcToken) {
      return jsonOut_({ error: 'Apps Script에서 setupTokens()를 먼저 1회 실행해 토큰을 초기화하세요.' });
    }

    const isPcAction = action.indexOf('pc_') === 0;
    if (isPcAction) {
      if (!safeEqual_(token, pcToken)) {
        return jsonOut_({ error: 'PC 인증 키가 올바르지 않습니다.' });
      }
    } else {
      if (!safeEqual_(token, appToken)) {
        return jsonOut_({ error: '앱 연결 코드가 올바르지 않습니다.' });
      }
    }

    if (action === 'verify') {
      return jsonOut_({ mode: 'google-apps-script', ok: true });
    }
    if (action === 'pc_health') {
      return jsonOut_({ mode: 'google-apps-script', ok: true });
    }

    // 동시 쓰기 충돌 방지 락 획득 (최대 15초 대기)
    lock.waitLock(15000);
    const ss = SpreadsheetApp.getActiveSpreadsheet();

    if (action === 'search') {
      return jsonOut_(handleItemSearch_(ss, body.query));
    }
    if (action === 'item') {
      return jsonOut_(handleItemLookup_(ss, body.number));
    }
    if (action === 'submit') {
      return jsonOut_(handleSubmitChange_(ss, body.change));
    }
    if (action === 'check') {
      return jsonOut_(handleCheckChange_(ss, body.id));
    }
    if (action === 'pc_snapshot') {
      return jsonOut_(handlePcSnapshot_(ss, body.items || []));
    }
    if (action === 'pc_pending') {
      return jsonOut_(handlePcPending_(ss));
    }
    if (action === 'pc_result') {
      return jsonOut_(handlePcResult_(ss, body.id, body.status, body.message));
    }

    return jsonOut_({ error: '지원하지 않는 요청입니다: ' + action });
  } catch (err) {
    return jsonOut_({ error: err && err.message ? err.message : String(err) });
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function handleItemSearch_(ss, rawQuery) {
  const raw = String(rawQuery || '').trim().toUpperCase();
  if (!raw) throw new Error('검색할 재고번호를 입력하세요.');
  let qRaw = raw;
  let qCompact = raw.replace(/[^A-Z0-9]/g, '');
  if (/\s/.test(raw) || /^([A-Z0-9]{13})\d{7}[A-Z]{2}/.test(raw)) {
    const qrCode = extractQrCode13_(raw);
    if (qrCode) {
      qRaw = qrCode;
      qCompact = qrCode.replace(/-/g, '');
    }
  }
  if (qCompact.length < 4) {
    throw new Error('재고번호는 4자리 이상 입력하세요.');
  }

  const sh = ensureSheet_(ss, SHEET_CATALOG, CAT_HEADERS);
  const lastRow = sh.getLastRow();
  const items = [];
  if (lastRow >= 2) {
    const values = sh.getRange(2, 1, lastRow - 1, CAT_HEADERS.length).getValues();
    for (let i = 0; i < values.length; i++) {
      const r = values[i];
      const num = String(r[1] || '').trim();
      const comp = String(r[2] || '').trim().toUpperCase() || num.toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (comp.indexOf(qCompact) !== -1 || num.toUpperCase().indexOf(qRaw) !== -1) {
        items.push({
          number: num,
          name: String(r[4] || '').trim(),
          quantity: r[5] === '' ? null : r[5],
          location: String(r[6] || '').trim(),
          semi_location: String(r[7] || '').trim(),
          note: String(r[8] || '').trim(),
          date: String(r[9] || '').trim(),
        });
      }
    }
  }
  return { status: 'ok', query: qRaw, count: items.length, items: items };
}

function handleItemLookup_(ss, rawNumber) {
  const parsed = parseInventoryNumber_(rawNumber);
  const sh = ensureSheet_(ss, SHEET_CATALOG, CAT_HEADERS);
  const lastRow = sh.getLastRow();
  const suffixMatches = [];

  if (lastRow >= 2) {
    const values = sh.getRange(2, 1, lastRow - 1, CAT_HEADERS.length).getValues();
    for (let i = 0; i < values.length; i++) {
      const r = values[i];
      if (String(r[3] || '').trim().toUpperCase() === parsed.suffix9) {
        suffixMatches.push({
          row: Number(r[0] || 0),
          number: String(r[1] || '').trim(),
          compact: String(r[2] || '').trim().toUpperCase(),
          name: String(r[4] || '').trim(),
          quantity: r[5] === '' ? null : r[5],
          location: String(r[6] || '').trim(),
          semi_location: String(r[7] || '').trim(),
          note: String(r[8] || '').trim(),
          date: String(r[9] || '').trim(),
        });
      }
    }
  }

  if (parsed.is_full) {
    const exact = suffixMatches.filter(function (r) { return r.compact === parsed.compact; });
    if (exact.length === 1) {
      const it = exact[0];
      return {
        status: 'found',
        item: {
          number: it.number,
          name: it.name,
          quantity: it.quantity,
          location: it.location,
          semi_location: it.semi_location,
          note: it.note,
          date: it.date,
        },
      };
    }
    if (exact.length > 1) {
      return {
        status: 'ambiguous',
        message: '재고번호 ' + parsed.display + '가 엑셀에 ' + exact.length + '건 중복 등록되어 있습니다.',
        candidates: exact.map(function (r) { return { row: r.row, number: r.number, name: r.name }; }),
      };
    }
    if (suffixMatches.length > 0) {
      return {
        status: 'conflict',
        message: CONFLICT_MESSAGE,
        candidates: suffixMatches.map(function (r) { return { row: r.row, number: r.number, name: r.name }; }),
      };
    }
    return {
      status: 'new_item',
      parsed: parsed,
      message: '미등록 재고번호(초도품)입니다. Full 재고번호, 정확한 품명, 위치, 수량을 모두 입력하세요.',
    };
  }

  if (suffixMatches.length === 1) {
    const it = suffixMatches[0];
    return {
      status: 'found',
      item: {
        number: it.number,
        name: it.name,
        quantity: it.quantity,
        location: it.location,
        semi_location: it.semi_location,
        note: it.note,
        date: it.date,
      },
    };
  }
  if (suffixMatches.length > 1) {
    return {
      status: 'ambiguous',
      message: '끝 9자리 ' + parsed.suffix9 + '와 일치하는 항목이 ' + suffixMatches.length + '건 있습니다. 전체(Full) 재고번호를 입력하세요.',
      candidates: suffixMatches.map(function (r) { return { row: r.row, number: r.number, name: r.name }; }),
    };
  }
  return {
    status: 'new_item',
    parsed: parsed,
    message: '미등록 재고번호입니다. 초도품은 전체(Full) 재고번호와 품명, 위치, 수량을 모두 입력해야 등록됩니다.',
  };
}

function handleSubmitChange_(ss, change) {
  if (!change || !change.id) throw new Error('요청 ID가 없습니다.');
  const id = String(change.id).trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    throw new Error('올바르지 않은 요청 ID입니다.');
  }

  const sh = ensureSheet_(ss, SHEET_REQUESTS, REQ_HEADERS);
  const lastRow = sh.getLastRow();
  if (lastRow >= 2) {
    const existing = sh.getRange(2, 1, lastRow - 1, 4).getValues();
    for (let i = 0; i < existing.length; i++) {
      if (String(existing[i][0]).trim() === id) {
        return {
          status: String(existing[i][2] || 'accepted'),
          message: String(existing[i][3] || ''),
        };
      }
    }
  }

  const now = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss');
  // 문자열 강제 저장(앞자리 0 또는 +기호가 수식으로 변질되는 것 방지)
  sh.appendRow([
    id,
    now,
    'accepted',
    'PC 처리 대기 중',
    "'" + String(change.number || '').trim(),
    "'" + String(change.name || '').trim(),
    "'" + String(change.quantity || '').trim(),
    "'" + String(change.location || '').trim(),
    "'" + String(change.note || '').trim(),
    now,
  ]);
  return { status: 'accepted', message: 'PC 처리 대기 중' };
}

function handleCheckChange_(ss, rawId) {
  const id = String(rawId || '').trim();
  const sh = ensureSheet_(ss, SHEET_REQUESTS, REQ_HEADERS);
  const lastRow = sh.getLastRow();
  if (lastRow >= 2) {
    const rows = sh.getRange(2, 1, lastRow - 1, 4).getValues();
    for (let i = rows.length - 1; i >= 0; i--) {
      if (String(rows[i][0]).trim() === id) {
        return {
          status: String(rows[i][2] || 'accepted'),
          message: String(rows[i][3] || ''),
        };
      }
    }
  }
  return { error: '요청을 찾을 수 없습니다.' };
}

function handlePcSnapshot_(ss, items) {
  const sh = ensureSheet_(ss, SHEET_CATALOG, CAT_HEADERS);
  sh.clearContents();
  const out = [CAT_HEADERS];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    out.push([
      Number(it.row || 0),
      "'" + String(it.number || ''),
      "'" + String(it.compact || ''),
      "'" + String(it.suffix9 || ''),
      "'" + String(it.name || ''),
      it.quantity === null || it.quantity === undefined ? '' : it.quantity,
      "'" + String(it.location || ''),
      "'" + String(it.semi_location || ''),
      "'" + String(it.note || ''),
      "'" + String(it.date || ''),
    ]);
  }
  sh.getRange(1, 1, out.length, CAT_HEADERS.length).setValues(out);
  sh.setFrozenRows(1);
  return { ok: true, count: items.length };
}

function handlePcPending_(ss) {
  const sh = ensureSheet_(ss, SHEET_REQUESTS, REQ_HEADERS);
  const lastRow = sh.getLastRow();
  const requests = [];
  if (lastRow >= 2) {
    const rows = sh.getRange(2, 1, lastRow - 1, REQ_HEADERS.length).getValues();
    for (let i = 0; i < rows.length; i++) {
      if (String(rows[i][2]).trim() === 'accepted') {
        requests.push({
          id: String(rows[i][0]).trim(),
          number: String(rows[i][4] || '').trim(),
          name: String(rows[i][5] || '').trim(),
          quantity: String(rows[i][6] || '').trim(),
          location: String(rows[i][7] || '').trim(),
          note: String(rows[i][8] || '').trim(),
        });
      }
    }
  }
  return { requests: requests };
}

function handlePcResult_(ss, rawId, status, message) {
  const id = String(rawId || '').trim();
  if (['accepted', 'done', 'failed'].indexOf(status) === -1) {
    throw new Error('올바르지 않은 처리 상태입니다.');
  }
  const sh = ensureSheet_(ss, SHEET_REQUESTS, REQ_HEADERS);
  const lastRow = sh.getLastRow();
  const now = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss');
  if (lastRow >= 2) {
    const ids = sh.getRange(2, 1, lastRow - 1, 1).getValues();
    for (let i = 0; i < ids.length; i++) {
      if (String(ids[i][0]).trim() === id) {
        const rowIdx = i + 2;
        sh.getRange(rowIdx, 3, 1, 2).setValues([[status, String(message || '')]]);
        sh.getRange(rowIdx, 10).setValue(now);
        return { ok: true };
      }
    }
  }
  return { ok: false, error: '해당 요청 ID를 시트에서 찾을 수 없습니다.' };
}
