const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const path = require('path');

const D = require('./db');
const { userStmts, capStmts, intentStmts, permStmts, oppStmts, msgStmts, connStmts, logStmts, addLog } = D;
const { scanForUser } = require('./matcher');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Health check for Render
app.get('/api/health', (req, res) => res.json({ ok: true, ts: Date.now() }));

const JWT_SECRET = 'reality-layer-demo-secret-2026';
const wsClients = new Map(); // userId -> Set<ws>

// ===== Auth middleware =====
function auth(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return res.status(401).json({ error: 'No token' });
  try {
    const decoded = jwt.verify(header.slice(7), JWT_SECRET);
    req.userId = decoded.id;
    req.username = decoded.username;
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
}

// ===== WebSocket =====
wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://localhost');
  const token = url.searchParams.get('token');
  if (!token) { ws.close(); return; }
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const uid = decoded.id;
    if (!wsClients.has(uid)) wsClients.set(uid, new Set());
    wsClients.get(uid).add(ws);
    ws.on('close', () => {
      const set = wsClients.get(uid);
      if (set) { set.delete(ws); if (set.size === 0) wsClients.delete(uid); }
    });
  } catch { ws.close(); }
});

function notifyUser(userId, data) {
  const set = wsClients.get(userId);
  if (set) set.forEach(ws => { try { ws.send(JSON.stringify(data)); } catch {} });
}

// ===== Auth routes =====
app.post('/api/register', (req, res) => {
  const { username, password, name } = req.body;
  if (!username || !password || !name) return res.status(400).json({ error: 'Missing fields' });
  if (userStmts.getByUsername.get(username)) return res.status(409).json({ error: 'Username taken' });
  const hash = bcrypt.hashSync(password, 8);
  const colors = ['#4FC3F7','#FF8A65','#81C784','#BA68C8','#FFD54F','#4DD0E1','#F06292'];
  const info = userStmts.create.run(username, hash, name, colors[Math.floor(Math.random()*colors.length)]);
  const uid = info.lastInsertRowid;
  permStmts.ensure.run(uid);
  // Default: badminton player looking for buddy
  capStmts.setAll(uid, [{ tag: '羽毛球', level: '中级' }]);
  intentStmts.setAll(uid, [{ tag: '羽毛球', level: '中级', preferred_time: '工作日晚上' }]);
  addLog(uid, 'system', '账号创建成功', 'info', 'Welcome');
  const token = jwt.sign({ id: uid, username }, JWT_SECRET);
  res.json({ token, user: userStmts.getById.get(uid) });
});

app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  const user = userStmts.getByUsername.get(username);
  if (!user || !bcrypt.compareSync(password, user.password)) return res.status(401).json({ error: 'Invalid credentials' });
  const token = jwt.sign({ id: user.id, username: user.username }, JWT_SECRET);
  res.json({ token, user: userStmts.getById.get(user.id) });
});

// ===== Profile =====
app.get('/api/profile', auth, (req, res) => {
  const user = userStmts.getById.get(req.userId);
  const caps = capStmts.getByUser.all(req.userId);
  const intents = intentStmts.getByUser.all(req.userId);
  const perms = permStmts.get.get(req.userId) || { discoverable:1, nearby_match:1, show_distance:1, show_level:1 };
  res.json({ user, capabilities: caps, intents, permissions: perms });
});

app.put('/api/profile', auth, (req, res) => {
  const { capabilities, intents } = req.body;
  if (capabilities) capStmts.setAll(req.userId, capabilities);
  if (intents) intentStmts.setAll(req.userId, intents);
  addLog(req.userId, 'profile', '更新了个人资料', 'info', 'Profile Updated');
  res.json({ ok: true });
});

app.put('/api/permissions', auth, (req, res) => {
  const p = { user_id: req.userId, discoverable: req.body.discoverable?1:0, nearby_match: req.body.nearby_match?1:0,
    show_distance: req.body.show_distance?1:0, show_level: req.body.show_level?1:0 };
  permStmts.upsert.run(p);
  addLog(req.userId, 'privacy', `权限已更新（被发现: ${p.discoverable?'开':'关'}）`, 'info', 'Privacy');
  res.json({ ok: true, permissions: p });
});

// ===== Location =====
app.post('/api/location', auth, (req, res) => {
  const { lat, lng } = req.body;
  if (lat == null || lng == null) return res.status(400).json({ error: 'Missing coords' });
  userStmts.updateLocation.run(lat, lng, req.userId);
  res.json({ ok: true });
});

app.put('/api/status', auth, (req, res) => {
  userStmts.updateStatus.run(req.body.status || 'available', req.userId);
  res.json({ ok: true });
});

app.put('/api/range', auth, (req, res) => {
  userStmts.updateRange.run(req.body.range || 3000, req.userId);
  res.json({ ok: true });
});

// ===== Scan =====
app.post('/api/scan', auth, (req, res) => {
  const result = scanForUser(req.userId);
  // Notify matched users
  if (result.opportunities) {
    result.opportunities.forEach(opp => {
      notifyUser(opp.user_b_id, { type: 'discovered', opportunity_id: opp.id, from: opp.user_a_name });
    });
  }
  res.json(result);
});

// ===== Opportunities =====
app.get('/api/opportunities', auth, (req, res) => {
  const mine = oppStmts.getByUser.all(req.userId);
  const incoming = oppStmts.getByUserB.all(req.userId);
  res.json({ mine, incoming });
});

app.get('/api/opportunities/:id', auth, (req, res) => {
  const opp = oppStmts.getById.get(req.params.id);
  if (!opp) return res.status(404).json({ error: 'Not found' });
  if (opp.user_a_id !== req.userId && opp.user_b_id !== req.userId) return res.status(403).json({ error: 'Forbidden' });
  const messages = msgStmts.getByOpp.all(opp.id);
  res.json({ opportunity: opp, messages });
});

// ===== Actions: message / accept / dismiss =====
app.post('/api/opportunities/:id/action', auth, (req, res) => {
  const { action, content } = req.body;
  const opp = oppStmts.getById.get(req.params.id);
  if (!opp) return res.status(404).json({ error: 'Not found' });

  const isA = opp.user_a_id === req.userId;
  const isB = opp.user_b_id === req.userId;
  if (!isA && !isB) return res.status(403).json({ error: 'Forbidden' });

  if (action === 'dismiss') {
    oppStmts.updateStatus.run('dismissed', opp.id);
    addLog(req.userId, 'action', `忽略了: ${opp.title}`, 'missed', 'Missed');
    return res.json({ ok: true, status: 'dismissed' });
  }

  if (action === 'message' && content) {
    msgStmts.create.run(opp.id, req.userId, content);
    const target = isA ? opp.user_b_id : opp.user_a_id;
    const senderName = userStmts.getById.get(req.userId).name;
    notifyUser(target, { type: 'new_message', opportunity_id: opp.id, from: senderName, content });
    addLog(req.userId, 'action', `发送消息给 ${opp.user_a_name===senderName?opp.user_b_name:opp.user_a_name}`, 'actioned', 'Message Sent');
    addLog(target, 'action', `收到 ${senderName} 的消息`, 'potential', 'New Message');
    if (opp.status === 'pending') oppStmts.updateStatus.run('messaged', opp.id);
    return res.json({ ok: true, status: 'messaged' });
  }

  if (action === 'accept') {
    // Create bidirectional connection if not exists
    if (!connStmts.existsPair.get(opp.user_a_id, opp.user_b_id, opp.user_b_id, opp.user_a_id)) {
      connStmts.create.run(opp.user_a_id, opp.user_b_id, opp.id);
    }
    oppStmts.updateStatus.run('connected', opp.id);
    addLog(opp.user_a_id, 'action', `连接已建立: ${opp.title}`, 'connected', 'Connected');
    addLog(opp.user_b_id, 'action', `连接已建立: ${opp.title}`, 'connected', 'Connected');
    notifyUser(opp.user_a_id, { type: 'connection', opportunity_id: opp.id });
    notifyUser(opp.user_b_id, { type: 'connection', opportunity_id: opp.id });
    return res.json({ ok: true, status: 'connected' });
  }

  res.status(400).json({ error: 'Unknown action' });
});

// ===== Connections =====
app.get('/api/connections', auth, (req, res) => {
  res.json(connStmts.getByUser.all(req.userId, req.userId, req.userId));
});

// ===== Reality Log =====
app.get('/api/log', auth, (req, res) => {
  res.json(logStmts.getByUser.all(req.userId));
});

// ===== Nearby users (for map visualization) =====
app.get('/api/nearby', auth, (req, res) => {
  const user = userStmts.getById.get(req.userId);
  if (!user || user.lat == null) return res.json({ users: [] });
  const others = userStmts.allLocated.all(req.userId);
  const { haversine } = require('./matcher');
  const nearby = others
    .map(o => ({ ...o, distance: haversine(user.lat, user.lng, o.lat, o.lng) }))
    .filter(o => o.distance <= user.scan_range)
    .sort((a, b) => a.distance - b.distance);
  res.json({ users: nearby, myRange: user.scan_range });
});

// ===== Start =====
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`\n  Reality Layer — Badminton Buddy Demo`);
  console.log(`  Running at: http://localhost:${PORT}`);
  console.log(`  Test accounts: demo/demo123, zhang/zhang123, wang/wang123\n`);
});

// Auto-scan every 15 seconds for all located, discoverable users
setInterval(() => {
  const users = D.db.prepare(`SELECT id FROM users WHERE lat IS NOT NULL`).all();
  users.forEach(u => {
    const perms = permStmts.get.get(u.id);
    if (perms && perms.discoverable) {
      const result = scanForUser(u.id);
      if (result.new_count > 0) {
        result.opportunities.forEach(opp => {
          notifyUser(opp.user_b_id, { type: 'discovered', opportunity_id: opp.id, from: opp.user_a_name });
        });
      }
    }
  });
}, 15000);
