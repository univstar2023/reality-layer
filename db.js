const Database = require('better-sqlite3');
const path = require('path');
const bcrypt = require('bcryptjs');

const db = new Database(path.join(__dirname, 'reality.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// ===== Schema =====
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    name TEXT NOT NULL,
    avatar_color TEXT DEFAULT '#4FC3F7',
    lat REAL,
    lng REAL,
    location_updated INTEGER,
    scan_range INTEGER DEFAULT 3000,
    status TEXT DEFAULT 'available',
    created_at INTEGER DEFAULT (strftime('%s','now'))
  );

  CREATE TABLE IF NOT EXISTS capabilities (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    tag TEXT NOT NULL,
    level TEXT,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS intents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    tag TEXT NOT NULL,
    level TEXT,
    preferred_time TEXT,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS permissions (
    user_id INTEGER PRIMARY KEY,
    discoverable INTEGER DEFAULT 1,
    nearby_match INTEGER DEFAULT 1,
    show_distance INTEGER DEFAULT 1,
    show_level INTEGER DEFAULT 1,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS opportunities (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_a_id INTEGER NOT NULL,
    user_b_id INTEGER NOT NULL,
    match_type TEXT NOT NULL,
    match_score INTEGER DEFAULT 0,
    matched_tags TEXT,
    title TEXT,
    description TEXT,
    ai_note TEXT,
      distance_m INTEGER,
    status TEXT DEFAULT 'pending',
    created_at INTEGER DEFAULT (strftime('%s','now')),
    FOREIGN KEY (user_a_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (user_b_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    opportunity_id INTEGER NOT NULL,
    sender_id INTEGER NOT NULL,
    content TEXT NOT NULL,
    created_at INTEGER DEFAULT (strftime('%s','now')),
    FOREIGN KEY (opportunity_id) REFERENCES opportunities(id) ON DELETE CASCADE,
    FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS connections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_a_id INTEGER NOT NULL,
    user_b_id INTEGER NOT NULL,
    opportunity_id INTEGER,
    created_at INTEGER DEFAULT (strftime('%s','now')),
    FOREIGN KEY (user_a_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (user_b_id) REFERENCES users(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS reality_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    category TEXT,
    description TEXT,
    status TEXT,
    label TEXT,
    created_at INTEGER DEFAULT (strftime('%s','now')),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
`);

// ===== Prepared statements =====
const userStmts = {
  create: db.prepare(`INSERT INTO users (username, password, name, avatar_color) VALUES (?, ?, ?, ?)`),
  getByUsername: db.prepare(`SELECT * FROM users WHERE username = ?`),
  getById: db.prepare(`SELECT id, username, name, avatar_color, lat, lng, scan_range, status, location_updated FROM users WHERE id = ?`),
  updateLocation: db.prepare(`UPDATE users SET lat=?, lng=?, location_updated=strftime('%s','now') WHERE id=?`),
  updateStatus: db.prepare(`UPDATE users SET status=? WHERE id=?`),
  updateRange: db.prepare(`UPDATE users SET scan_range=? WHERE id=?`),
  allLocated: db.prepare(`SELECT id, name, username, avatar_color, lat, lng, status, location_updated FROM users WHERE lat IS NOT NULL AND id != ?`),
};

const capStmts = {
  getByUser: db.prepare(`SELECT * FROM capabilities WHERE user_id = ?`),
  setAll: db.transaction((userId, caps) => {
    db.prepare(`DELETE FROM capabilities WHERE user_id = ?`).run(userId);
    caps.forEach(c => db.prepare(`INSERT INTO capabilities (user_id, tag, level) VALUES (?, ?, ?)`).run(userId, c.tag, c.level || null));
  }),
};

const intentStmts = {
  getByUser: db.prepare(`SELECT * FROM intents WHERE user_id = ?`),
  setAll: db.transaction((userId, intents) => {
    db.prepare(`DELETE FROM intents WHERE user_id = ?`).run(userId);
    intents.forEach(i => db.prepare(`INSERT INTO intents (user_id, tag, level, preferred_time) VALUES (?, ?, ?, ?)`).run(userId, i.tag, i.level || null, i.preferred_time || null));
  }),
};

const permStmts = {
  get: db.prepare(`SELECT * FROM permissions WHERE user_id = ?`),
  upsert: db.prepare(`INSERT INTO permissions (user_id, discoverable, nearby_match, show_distance, show_level)
    VALUES (@user_id, @discoverable, @nearby_match, @show_distance, @show_level)
    ON CONFLICT(user_id) DO UPDATE SET
      discoverable=@discoverable, nearby_match=@nearby_match, show_distance=@show_distance, show_level=@show_level`),
  ensure: db.prepare(`INSERT OR IGNORE INTO permissions (user_id) VALUES (?)`),
};

const oppStmts = {
  create: db.prepare(`INSERT INTO opportunities (user_a_id, user_b_id, match_type, match_score, matched_tags, title, description, ai_note, distance_m)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  getById: db.prepare(`SELECT o.*, ua.name as user_a_name, ub.name as user_b_name FROM opportunities o
    JOIN users ua ON ua.id=o.user_a_id JOIN users ub ON ub.id=o.user_b_id WHERE o.id = ?`),
  getByUser: db.prepare(`SELECT o.*, ub.name as other_name, ub.avatar_color as other_color FROM opportunities o
    JOIN users ub ON ub.id = o.user_b_id WHERE o.user_a_id = ? AND o.status = 'pending' ORDER BY o.created_at DESC`),
  getByUserB: db.prepare(`SELECT o.*, ua.name as other_name, ua.avatar_color as other_color FROM opportunities o
    JOIN users ua ON ua.id = o.user_a_id WHERE o.user_b_id = ? AND o.status IN ('pending','messaged') ORDER BY o.created_at DESC`),
  existsPair: db.prepare(`SELECT id FROM opportunities WHERE user_a_id=? AND user_b_id=? AND status='pending'`),
  updateStatus: db.prepare(`UPDATE opportunities SET status=? WHERE id=?`),
};

const msgStmts = {
  create: db.prepare(`INSERT INTO messages (opportunity_id, sender_id, content) VALUES (?, ?, ?)`),
  getByOpp: db.prepare(`SELECT m.*, u.name as sender_name, u.avatar_color as sender_color FROM messages m
    JOIN users u ON u.id = m.sender_id WHERE m.opportunity_id = ? ORDER BY m.created_at`),
};

const connStmts = {
  create: db.prepare(`INSERT INTO connections (user_a_id, user_b_id, opportunity_id) VALUES (?, ?, ?)`),
  existsPair: db.prepare(`SELECT id FROM connections WHERE (user_a_id=? AND user_b_id=?) OR (user_a_id=? AND user_b_id=?)`),
  getByUser: db.prepare(`SELECT c.*, u.name as other_name, u.avatar_color as other_color FROM connections c
    JOIN users u ON u.id = CASE WHEN c.user_a_id=? THEN c.user_b_id ELSE c.user_a_id END
    WHERE c.user_a_id=? OR c.user_b_id=? ORDER BY c.created_at DESC`),
};

const logStmts = {
  add: db.prepare(`INSERT INTO reality_log (user_id, category, description, status, label) VALUES (?, ?, ?, ?, ?)`),
  getByUser: db.prepare(`SELECT * FROM reality_log WHERE user_id = ? ORDER BY created_at DESC LIMIT 50`),
};

function addLog(userId, category, description, status, label) {
  logStmts.add.run(userId, category, description, status || 'info', label || '');
}

// ===== Seed data =====
function seed() {
  const count = db.prepare(`SELECT COUNT(*) as c FROM users`).get().c;
  if (count > 0) return;

  const seedUsers = [
    { username: 'demo', password: 'demo123', name: 'Danny', color: '#4FC3F7', lat: 30.8949, lng: 120.0870 },
    { username: 'zhang', password: 'zhang123', name: '小张', color: '#FF8A65', lat: 30.8960, lng: 120.0890 },
    { username: 'wang', password: 'wang123', name: '王哥', color: '#81C784', lat: 30.8935, lng: 120.0855 },
    { username: 'li', password: 'li123', name: '李姐', color: '#BA68C8', lat: 30.8980, lng: 120.0900 },
    { username: 'chen', password: 'chen123', name: '陈教练', color: '#FFD54F', lat: 30.8920, lng: 120.0830 },
    { username: 'zhao', password: 'zhao123', name: '赵同学', color: '#4DD0E1', lat: 30.9000, lng: 120.0920 },
  ];

  const seedData = [
    { caps: [{tag:'羽毛球', level:'中级'}], intents: [{tag:'羽毛球', level:'中级', preferred_time:'工作日晚上'}] },
    { caps: [{tag:'羽毛球', level:'中级'}], intents: [{tag:'羽毛球', level:'中级', preferred_time:'周末上午'}] },
    { caps: [{tag:'羽毛球', level:'高级'}], intents: [{tag:'羽毛球', level:'中级-高级', preferred_time:'工作日晚上'}] },
    { caps: [{tag:'羽毛球', level:'初级'}], intents: [{tag:'羽毛球', level:'初级', preferred_time:'周末下午'}] },
    { caps: [{tag:'羽毛球教学', level:'教练'}, {tag:'羽毛球', level:'高级'}], intents: [{tag:'羽毛球', level:'不限', preferred_time:'均可'}] },
    { caps: [{tag:'羽毛球', level:'初级'}], intents: [{tag:'羽毛球', level:'初级', preferred_time:'周末上午'}] },
  ];

  seedUsers.forEach((u, i) => {
    const hash = bcrypt.hashSync(u.password, 8);
    const info = userStmts.create.run(u.username, hash, u.name, u.color);
    const uid = info.lastInsertRowid;
    userStmts.updateLocation.run(u.lat, u.lng, uid);
    permStmts.ensure.run(uid);
    const sd = seedData[i];
    capStmts.setAll(uid, sd.caps);
    intentStmts.setAll(uid, sd.intents);
    addLog(uid, 'system', '账号已就绪，等待匹配', 'info', 'Ready');
  });

  console.log(`[DB] Seeded ${seedUsers.length} users`);
}

seed();

module.exports = { db, userStmts, capStmts, intentStmts, permStmts, oppStmts, msgStmts, connStmts, logStmts, addLog };
