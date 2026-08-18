// ===== Reality Layer Matcher — Badminton Buddy Focus =====
// Match model: Identity × Capability × Intent × Context × Permission × Match
const { db, userStmts, capStmts, intentStmts, permStmts, oppStmts, logStmts, addLog } = require('./db');

// Haversine distance in meters
function haversine(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat/2)**2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng/2)**2;
  return Math.round(2 * R * Math.asin(Math.sqrt(a)));
}

// Level compatibility — badminton skill levels
const LEVEL_ORDER = { '初级': 1, '中级': 2, '中级-高级': 2.5, '高级': 3, '教练': 4, '不限': 0 };
function levelCompat(a, b) {
  if (!a || !b) return 0.7; // unknown — neutral
  if (a === b) return 1.0;
  if (a === '不限' || b === '不限') return 0.9;
  const da = LEVEL_ORDER[a] || 2, db = LEVEL_ORDER[b] || 2;
  const diff = Math.abs(da - db);
  if (diff === 0) return 1.0;
  if (diff <= 1) return 0.8;
  return 0.5;
}

// Time window overlap (simplified — check if preferred times share a slot)
function timeOverlap(t1, t2) {
  if (!t1 || !t2) return 0.6;
  if (t1 === '均可' || t2 === '均可') return 0.9;
  if (t1 === t2) return 1.0;
  // check shared keywords
  const kw1 = t1.split(/[，,、\s]+/);
  const kw2 = t2.split(/[，,、\s]+/);
  const shared = kw1.some(k => kw2.includes(k));
  return shared ? 0.85 : 0.5;
}

// ===== Main scan: find matches for a user =====
function scanForUser(userId) {
  const user = userStmts.getById.get(userId);
  if (!user || user.lat == null) return { new_count: 0, opportunities: [] };

  const myPerms = permStmts.get.get(userId);
  if (!myPerms || !myPerms.discoverable) return { new_count: 0, opportunities: [], reason: 'not_discoverable' };

  const myCaps = capStmts.getByUser.all(userId);
  const myIntents = intentStmts.getByUser.all(userId);
  const others = userStmts.allLocated.all(userId);

  let newCount = 0;
  const newOpps = [];

  for (const other of others) {
    // Permission check — both must be discoverable
    const otherPerms = permStmts.get.get(other.id);
    if (!otherPerms || !otherPerms.discoverable) continue;

    // Distance
    const distance = haversine(user.lat, user.lng, other.lat, other.lng);
    if (distance > user.scan_range) continue;

    // Skip if opportunity already pending between us
    if (oppStmts.existsPair.get(userId, other.id)) continue;

    const otherCaps = capStmts.getByUser.all(other.id);
    const otherIntents = intentStmts.getByUser.all(other.id);

    // ===== Match analysis =====
    // 1. Shared intent (both looking for badminton buddy) — PRIMARY for this demo
    const sharedIntents = [];
    for (const mi of myIntents) {
      for (const oi of otherIntents) {
        if (tagsMatch(mi.tag, oi.tag)) {
          sharedIntents.push({
            tag: mi.tag,
            myLevel: mi.level,
            theirLevel: oi.level,
            myTime: mi.preferred_time,
            theirTime: oi.preferred_time,
            levelScore: levelCompat(mi.level, oi.level),
            timeScore: timeOverlap(mi.preferred_time, oi.preferred_time),
          });
        }
      }
    }

    // 2. Capability serves intent (I can teach, they want to learn)
    const iServeThem = [];
    for (const mc of myCaps) {
      for (const oi of otherIntents) {
        if (tagsMatch(mc.tag, oi.tag)) {
          iServeThem.push({ tag: mc.tag, myLevel: mc.level, theirNeed: oi.level });
        }
      }
    }

    const theyServeMe = [];
    for (const oc of otherCaps) {
      for (const mi of myIntents) {
        if (tagsMatch(oc.tag, mi.tag)) {
          theyServeMe.push({ tag: oc.tag, theirLevel: oc.level, myNeed: mi.level });
        }
      }
    }

    // Determine type
    let matchType, matchedTags, score, title, description, aiNote;

    if (sharedIntents.length > 0) {
      matchType = 'shared_intent';
      const si = sharedIntents[0];
      matchedTags = si.tag;
      // Score: level compat 40% + time overlap 30% + distance 30%
      const distScore = Math.max(0, 1 - distance / user.scan_range);
      score = Math.round((si.levelScore * 0.4 + si.timeScore * 0.3 + distScore * 0.3) * 100);

      const levelStr = myPerms.show_level ? `水平接近（${si.myLevel || '?'} ↔ ${si.theirLevel || '?'}）` : '';
      const timeStr = si.timeScore > 0.7 ? '空闲时间匹配' : '空闲时间部分重叠';
      title = `附近有球友：${other.name}`;
      description = `${other.name} 也在找${si.tag}搭子，距离 ${distance} 米。${levelStr}，${timeStr}。`;
      aiNote = `Reality Layer 发现你和 ${other.name} 都在寻找${si.tag}伙伴。水平兼容度 ${(si.levelScore*100|0)}%，时间匹配度 ${(si.timeScore*100|0)}%，距离 ${distance}m。双方均已公开"允许被发现"。`;
    } else if (iServeThem.length > 0 && theyServeMe.length > 0) {
      matchType = 'mutual';
      matchedTags = iServeThem[0].tag;
      score = 70;
      title = `与 ${other.name} 双向匹配`;
      description = `你们的能力和需求互相匹配。`;
      aiNote = `双向能力-需求匹配。`;
    } else if (theyServeMe.length > 0) {
      matchType = 'service';
      const ts = theyServeMe[0];
      matchedTags = ts.tag;
      score = 55;
      title = `${other.name} 可以为你提供：${ts.tag}`;
      description = `${other.name} 的${ts.tag}能力（${ts.theirLevel || '专业'}）匹配你的需求。距离 ${distance} 米。`;
      aiNote = `${other.name} 具备你需要的${ts.tag}能力。`;
    } else {
      continue; // no meaningful match
    }

    // Create opportunity
    const info = oppStmts.create.run(
      userId, other.id, matchType, score, JSON.stringify(matchedTags),
      title, description, aiNote, distance
    );
    newCount++;

    const opp = oppStmts.getById.get(info.lastInsertRowid);
    opp.other_name = other.name;
    opp.other_color = other.avatar_color;
    newOpps.push(opp);

    addLog(userId, 'match', `发现机会：${title}`, 'new', 'New Match');
    // Also log for the other user (passive discovery)
    addLog(other.id, 'match', `被 ${user.name} 的扫描发现`, 'potential', 'Discovered');
  }

  return { new_count: newCount, opportunities: newOpps };
}

function tagsMatch(a, b) {
  const na = (a || '').replace(/[🏸🏸\s]/g, '').toLowerCase();
  const nb = (b || '').replace(/[🏸🏸\s]/g, '').toLowerCase();
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.includes(nb) || nb.includes(na)) return true;
  return false;
}

module.exports = { scanForUser, haversine, levelCompat, timeOverlap };
