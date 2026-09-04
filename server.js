// Aqara Push 수신 서버 (Render 배포 · Turso 백엔드)
// 2026-09-04 · in-memory messageStore 제거, apply-admin-desk / aqara-v2 와 공용 Turso DB (aqara_push_events 테이블) 사용
//
// 데이터 흐름:
//   Aqara (中國 IP) → 이 서버 (Render, GFW-friendly) → Turso aqara_push_events
//   Frontend (Vercel) → /api/messages (Vercel) → Turso 조회 → 화면 표시
//
// 스키마 소유: apply-admin-desk drizzle migration 0006_mysterious_the_hand
// 필수 환경변수 (Render Dashboard 에서 설정):
//   TURSO_DATABASE_URL — libsql://... turso.io
//   TURSO_AUTH_TOKEN   — Turso 인증 토큰

const express = require('express');
const crypto = require('crypto');
const { createClient } = require('@libsql/client');

const app = express();
app.use(express.json());

// ============================================================
// CORS 및 캐시 방지 (기존 유지)
// ============================================================
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, token, time, nonce, appkey, sign');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  if (req.method === 'OPTIONS') return res.status(200).end();
  next();
});

// ============================================================
// Turso 클라이언트 (apply-admin-desk / aqara-v2 와 공용 DB)
// aqara_push_events 테이블 사용 · 스키마는 apply-admin-desk drizzle migration 0006
// ============================================================
const MAX_PER_OPENID = 100;

let _turso = null;
function getClient() {
  if (_turso) return _turso;
  const url = process.env.TURSO_DATABASE_URL;
  const authToken = process.env.TURSO_AUTH_TOKEN;
  if (!url) throw new Error('[pushStore] TURSO_DATABASE_URL 환경변수가 필요합니다.');
  if (!authToken) throw new Error('[pushStore] TURSO_AUTH_TOKEN 환경변수가 필요합니다.');
  _turso = createClient({ url, authToken });
  return _turso;
}

/**
 * openId 별로 최근 MAX_PER_OPENID (100) 건만 유지하며 저장.
 */
async function saveMessage(openId, message) {
  const client = getClient();
  const id = crypto.randomUUID();
  await client.execute({
    sql:
      'INSERT INTO aqara_push_events (id, open_id, message_json, received_at) ' +
      "VALUES (?, ?, ?, strftime('%s','now'))",
    args: [id, String(openId), JSON.stringify(message)],
  });
  // 100 건 초과 시 오래된 것부터 삭제
  await client.execute({
    sql:
      'DELETE FROM aqara_push_events WHERE open_id = ? AND id NOT IN (' +
      '  SELECT id FROM aqara_push_events WHERE open_id = ? ' +
      '  ORDER BY received_at DESC LIMIT ?' +
      ')',
    args: [String(openId), String(openId), MAX_PER_OPENID],
  });
}

async function getMessages(openId, limit = MAX_PER_OPENID) {
  const client = getClient();
  const r = await client.execute({
    sql:
      'SELECT id, message_json, received_at FROM aqara_push_events ' +
      'WHERE open_id = ? ORDER BY received_at DESC LIMIT ?',
    args: [String(openId), Math.min(limit, MAX_PER_OPENID)],
  });
  return r.rows.map((row) => ({
    id: String(row.id),
    receivedAt: Number(row.received_at) * 1000, // 초 → 밀리초 (프론트 호환)
    ...safeParse(row.message_json),
  }));
}

async function deleteMessages(openId) {
  const client = getClient();
  const r = await client.execute({
    sql: 'DELETE FROM aqara_push_events WHERE open_id = ?',
    args: [String(openId)],
  });
  return { deleted: r.rowsAffected || 0 };
}

function safeParse(json) {
  try {
    return JSON.parse(json);
  } catch {
    return { _raw: json };
  }
}

// ============================================================
// Aqara Push 수신
// ============================================================
app.post('/api/push', async (req, res) => {
  const message = req.body;
  const openId = message?.openId;

  // openId 없는 요청 (Aqara 검증 ping / 빈 body 등) → 성공 응답만
  if (!openId) {
    console.log('검증/빈 요청 수신');
    return res.json({ code: 0 });
  }

  try {
    await saveMessage(openId, message);
    console.log(`[${openId.slice(0, 8)}...] 메시지 수신 (Turso 저장)`);
  } catch (err) {
    // 저장 실패해도 Aqara 재시도 폭풍 방지를 위해 200 응답
    console.error(`[${openId.slice(0, 8)}...] Turso 저장 실패:`, err?.message);
  }

  res.json({ code: 0 });
});

// GET 도 Aqara 검증 호환 (일부 시나리오에서 GET 이 옴)
app.get('/api/push', (req, res) => {
  res.json({ code: 0 });
});

// ============================================================
// 메시지 조회/삭제 (Turso 기반)
// 프론트엔드는 Vercel `/api/messages` 를 사용하지만,
// 디버깅/직접 조회를 위해 이 서버에도 동일 엔드포인트 유지.
// ============================================================
app.get('/api/messages', async (req, res) => {
  const { openId } = req.query;
  if (!openId) return res.status(400).json({ code: -1, message: 'openId 파라미터 필요' });
  try {
    const messages = await getMessages(String(openId));
    res.json({ code: 0, messages });
  } catch (err) {
    console.error('[messages GET] 실패:', err?.message);
    res.status(500).json({ code: -1, message: err?.message });
  }
});

app.delete('/api/messages', async (req, res) => {
  const { openId } = req.query;
  if (!openId) return res.status(400).json({ code: -1, message: 'openId 파라미터 필요' });
  try {
    const { deleted } = await deleteMessages(String(openId));
    res.json({ code: 0, message: `삭제 완료 (${deleted}건)` });
  } catch (err) {
    console.error('[messages DELETE] 실패:', err?.message);
    res.status(500).json({ code: -1, message: err?.message });
  }
});

// ============================================================
// Health check (Render 자체 체크 및 sleep 방지용 endpoint)
// ============================================================
app.get('/health', (req, res) => {
  res.json({ ok: true, ts: Date.now() });
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`Push 서버 시작: port ${PORT} (Turso backed)`);
});
