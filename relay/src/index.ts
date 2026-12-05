/**
 * Cloudflare Workers + D1 HTTPS Relay
 * Connects LTE/5G Mobile App <-> Company LAN PC without opening firewall ports.
 */

export interface Env {
  DB: D1Database;
  APP_TOKEN: string;
  PC_TOKEN: string;
}

const CONFLICT_MESSAGE = '동일한 제품으로 추정되는 제품이 있으나, 재고번호가 다름. 확인요망';

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS,
    },
  });
}

function timingSafeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function isAuthorized(request: Request, expectedToken: string): boolean {
  const auth = request.headers.get('Authorization') ?? '';
  if (!expectedToken) return false;
  return timingSafeEqual(auth, `Bearer ${expectedToken}`);
}

function parseInventoryNumber(value: string) {
  const raw = (value ?? '').trim().toUpperCase();
  if (!raw) throw new Error('재고번호를 입력하세요.');
  const label = raw.match(/^([A-Z0-9]{13})\d{7}[A-Z]{2}/);
  if (label) {
    const code13 = label[1];
    return {
      display: `${code13.slice(0, 4)}-${code13.slice(4)}`,
      compact: code13,
      suffix9: code13.slice(-9),
      is_full: true,
    };
  }
  if (!/^(?:[A-Z0-9]{9}|[A-Z0-9]{13}|[A-Z0-9]+(?:-[A-Z0-9]+)+)$/.test(raw)) {
    throw new Error('재고번호 끝 9자리 또는 하이픈이 포함된 전체(Full) 재고번호를 입력하세요.');
  }
  const compact = raw.replaceAll('-', '');
  if (compact.length < 9) throw new Error('재고번호가 너무 짧습니다.');
  const isFull = compact.length > 9;
  const display = isFull && !raw.includes('-') && compact.length === 13
    ? `${compact.slice(0, 4)}-${compact.slice(4)}`
    : raw;
  return { display, compact, suffix9: compact.slice(-9), is_full: isFull };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'GET' && path === '/health') {
      return jsonResponse({ mode: 'cloud-relay', ok: true });
    }

    // ---------------- PC LAN Outbound Endpoints ----------------
    if (path.startsWith('/pc/')) {
      if (!isAuthorized(request, env.PC_TOKEN)) {
        return jsonResponse({ error: 'PC 인증 키가 올바르지 않습니다.' }, 401);
      }

      if (request.method === 'GET' && path === '/pc/health') {
        return jsonResponse({ ok: true, mode: 'cloud-relay' });
      }

      if (request.method === 'POST' && path === '/pc/snapshot') {
        const body = await request.json<{ items?: Array<Record<string, unknown>> }>();
        const items = Array.isArray(body.items) ? body.items : [];
        const stmts: D1PreparedStatement[] = [env.DB.prepare('DELETE FROM catalog_items')];
        const insertSql = 'INSERT INTO catalog_items (row_num, number, compact, suffix9, name, quantity, location, note) VALUES (?,?,?,?,?,?,?,?)';
        for (const it of items) {
          stmts.push(
            env.DB.prepare(insertSql).bind(
              Number(it.row ?? 0),
              String(it.number ?? ''),
              String(it.compact ?? ''),
              String(it.suffix9 ?? ''),
              String(it.name ?? ''),
              it.quantity === null || it.quantity === undefined ? null : String(it.quantity),
              String(it.location ?? ''),
              String(it.note ?? ''),
            ),
          );
        }
        await env.DB.batch(stmts);
        return jsonResponse({ ok: true, count: items.length });
      }

      if (request.method === 'GET' && path === '/pc/pending') {
        const rows = await env.DB
          .prepare("SELECT payload FROM change_requests WHERE status = 'accepted' ORDER BY created_at ASC LIMIT 50")
          .all<{ payload: string }>();
        return jsonResponse({
          requests: rows.results.map(r => JSON.parse(r.payload)),
        });
      }

      if (request.method === 'POST' && path === '/pc/result') {
        const body = await request.json<{ id: string; status: string; message?: string }>();
        if (!['accepted', 'done', 'failed'].includes(body.status)) {
          return jsonResponse({ error: '올바르지 않은 상태값입니다.' }, 400);
        }
        await env.DB
          .prepare('UPDATE change_requests SET status = ?, message = ?, updated_at = ? WHERE id = ?')
          .bind(body.status, body.message ?? '', new Date().toISOString(), body.id)
          .run();
        return jsonResponse({ ok: true });
      }

      return jsonResponse({ error: '주소를 찾을 수 없습니다.' }, 404);
    }

    // ---------------- Mobile App LTE/5G Endpoints ----------------
    if (!isAuthorized(request, env.APP_TOKEN)) {
      return jsonResponse({ error: '연결 코드가 올바르지 않습니다.' }, 401);
    }

    if (request.method === 'GET' && path === '/verify') {
      return jsonResponse({ mode: 'cloud-relay' });
    }

    if (request.method === 'GET' && path === '/item') {
      try {
        const rawNumber = url.searchParams.get('number') ?? '';
        const parsed = parseInventoryNumber(rawNumber);
        const suffixRows = (await env.DB
          .prepare('SELECT row_num, number, compact, suffix9, name, quantity, location, note FROM catalog_items WHERE suffix9 = ?')
          .bind(parsed.suffix9)
          .all<{ row_num: number; number: string; compact: string; suffix9: string; name: string; quantity: string | null; location: string; note: string }>()).results;

        if (parsed.is_full) {
          const exact = suffixRows.filter(r => r.compact === parsed.compact);
          if (exact.length === 1) {
            const it = exact[0];
            return jsonResponse({
              status: 'found',
              item: { number: it.number, name: it.name, quantity: it.quantity, location: it.location, note: it.note },
            });
          }
          if (exact.length > 1) {
            return jsonResponse({
              status: 'ambiguous',
              message: `재고번호 ${parsed.display}가 엑셀에 ${exact.length}건 중복 등록되어 있습니다.`,
              candidates: exact.map(r => ({ row: r.row_num, number: r.number, name: r.name })),
            });
          }
          if (suffixRows.length > 0) {
            return jsonResponse({
              status: 'conflict',
              message: CONFLICT_MESSAGE,
              candidates: suffixRows.map(r => ({ row: r.row_num, number: r.number, name: r.name })),
            });
          }
          return jsonResponse({
            status: 'new_item',
            parsed,
            message: '미등록 재고번호(초도품)입니다. Full 재고번호, 정확한 품명, 위치, 수량을 모두 입력하세요.',
          });
        }

        if (suffixRows.length === 1) {
          const it = suffixRows[0];
          return jsonResponse({
            status: 'found',
            item: { number: it.number, name: it.name, quantity: it.quantity, location: it.location, note: it.note },
          });
        }
        if (suffixRows.length > 1) {
          return jsonResponse({
            status: 'ambiguous',
            message: `끝 9자리 ${parsed.suffix9}와 일치하는 항목이 ${suffixRows.length}건 있습니다. 전체(Full) 재고번호를 입력하세요.`,
            candidates: suffixRows.map(r => ({ row: r.row_num, number: r.number, name: r.name })),
          });
        }
        return jsonResponse({
          status: 'new_item',
          parsed,
          message: '미등록 재고번호입니다. 초도품은 전체(Full) 재고번호와 품명, 위치, 수량을 모두 입력해야 등록됩니다.',
        });
      } catch (err) {
        return jsonResponse({ error: err instanceof Error ? err.message : '재고번호를 확인하세요.' }, 400);
      }
    }

    if (request.method === 'POST' && path === '/changes') {
      const body = await request.json<Record<string, unknown>>();
      const id = String(body.id ?? '').trim();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
        return jsonResponse({ error: '요청 ID가 올바르지 않습니다.' }, 400);
      }
      const existing = await env.DB
        .prepare('SELECT status, message FROM change_requests WHERE id = ?')
        .bind(id)
        .first<{ status: string; message: string }>();
      if (existing) {
        return jsonResponse({ status: existing.status, message: existing.message });
      }
      const now = new Date().toISOString();
      await env.DB
        .prepare('INSERT INTO change_requests (id, created_at, status, message, payload, updated_at) VALUES (?,?,?,?,?,?)')
        .bind(id, now, 'accepted', 'PC 처리 대기 중', JSON.stringify(body), now)
        .run();
      return jsonResponse({ status: 'accepted', message: 'PC 처리 대기 중' });
    }

    if (request.method === 'GET' && path.startsWith('/changes/')) {
      const id = decodeURIComponent(path.slice('/changes/'.length));
      const existing = await env.DB
        .prepare('SELECT status, message FROM change_requests WHERE id = ?')
        .bind(id)
        .first<{ status: string; message: string }>();
      if (!existing) return jsonResponse({ error: '요청을 찾을 수 없습니다.' }, 404);
      return jsonResponse({ status: existing.status, message: existing.message });
    }

    return jsonResponse({ error: '주소를 찾을 수 없습니다.' }, 404);
  },
};
