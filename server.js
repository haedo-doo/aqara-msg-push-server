const express = require('express');
const app = express();
app.use(express.json());

// openId별 메시지 저장소
const messageStore = {};

// Aqara Push 수신
app.post('/api/push', (req, res) => {
  const message = req.body;
  const openId = message?.openId;

  if (!openId) {
    console.log('검증 요청 수신');
    return res.json({ code: 0 });
  }

  console.log(`[${openId.slice(0, 8)}...] 메시지 수신`);

  if (!messageStore[openId]) messageStore[openId] = [];
  messageStore[openId].unshift({ ...message, receivedAt: Date.now() });
  if (messageStore[openId].length > 100) {
    messageStore[openId] = messageStore[openId].slice(0, 100);
  }

  res.json({ code: 0 });
});

// openId별 메시지 조회
app.get('/api/messages', (req, res) => {
  const { openId } = req.query;
  if (!openId) return res.status(400).json({ code: -1, message: 'openId 파라미터 필요' });
  res.json({ code: 0, messages: messageStore[openId] || [] });
});

// openId별 메시지 삭제
app.delete('/api/messages', (req, res) => {
  const { openId } = req.query;
  if (!openId) return res.status(400).json({ code: -1, message: 'openId 파라미터 필요' });
  messageStore[openId] = [];
  res.json({ code: 0, message: '삭제 완료' });
});

// Render는 PORT 환경변수를 자동으로 주입
const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`Push 서버 시작: port ${PORT}`);
});