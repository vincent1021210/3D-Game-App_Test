// 鋼鐵前線 — 多人連機伺服器（最多 10 人，5v5 分隊）
// 功能：房間大廳（建立/加入/準備/模式/分隊/地圖/開始）+ 遊戲即時事件轉發
// 流程：先建立房間 → 房主選對打/合作 → 每位玩家用下拉選單分隊
//       （對打 A隊 vs B隊，人數可不對等；合作分 A/B 小隊、全體打怪物）
//       → 選地圖 → 全員準備後房主開始。
// 部署：Render Web Service（Runtime: Node，Root Directory: server，
//       Build Command: npm install，Start Command: npm start）
const http = require('http');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 10;

const httpServer = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, service: 'steel-frontline-server', rooms: rooms.size, maxPlayers: MAX_PLAYERS }));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
});

const io = new Server(httpServer, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
});

// code -> { code, mode: 'pvp'|'coop', map, state: 'lobby'|'playing', hostId,
//           players: Map<socketId, { id, name, ready, team: 'A'|'B' }> }
// 地圖白名單：「訓練場」與大型森林地圖「森林」；之後新增地圖時，把 id 加進 MAP_IDS 即可。
const MAP_IDS = ['training', 'forest'];
function cleanMap(map) {
  return MAP_IDS.includes(map) ? map : 'training';
}
function cleanTeam(team) {
  return team === 'B' ? 'B' : 'A';
}
const rooms = new Map();
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function makeCode() {
  let code;
  do {
    code = Array.from({ length: 6 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function cleanName(name) {
  const n = String(name || '').trim().slice(0, 16);
  return n || '玩家';
}

function roomSnapshot(room) {
  return {
    code: room.code,
    mode: room.mode,
    map: room.map,
    state: room.state,
    hostId: room.hostId,
    maxPlayers: MAX_PLAYERS,
    players: [...room.players.values()].map((p) => ({
      id: p.id,
      name: p.name,
      ready: p.ready,
      team: cleanTeam(p.team),
      isHost: p.id === room.hostId,
    })),
  };
}

function broadcastRoom(room) {
  io.to(room.code).emit('roomState', roomSnapshot(room));
}

// 新玩家預設分隊：對打時自動補到人少的那隊（之後可用下拉改），
// 合作時先放 A 小隊。房主（第一位）固定 A 隊。
function defaultTeam(room) {
  if (room.mode !== 'pvp' || room.players.size === 0) return 'A';
  let a = 0;
  let b = 0;
  for (const p of room.players.values()) {
    if (cleanTeam(p.team) === 'B') b += 1;
    else a += 1;
  }
  return b < a ? 'B' : 'A';
}

function leaveRoom(socket) {
  const code = socket.data.roomCode;
  if (!code) return;
  const room = rooms.get(code);
  socket.data.roomCode = null;
  socket.leave(code);
  if (!room) return;
  const wasHost = room.hostId === socket.id;
  const left = room.players.get(socket.id);
  room.players.delete(socket.id);
  if (room.players.size === 0) {
    rooms.delete(code);
    return;
  }
  if (wasHost) {
    room.hostId = [...room.players.keys()][0];
  }
  // 遊戲進行中有人離開：不打斷整局，只通知其他人移除該玩家；
  // 還在大廳時才重置準備狀態。
  if (room.state !== 'playing') {
    room.state = 'lobby';
    for (const p of room.players.values()) p.ready = false;
  }
  io.to(code).emit('playerLeft', { id: socket.id, name: left ? left.name : '' });
  broadcastRoom(room);
}

io.on('connection', (socket) => {
  socket.on('createRoom', (payload = {}, ack) => {
    leaveRoom(socket);
    const code = makeCode();
    const room = {
      code,
      mode: payload.mode === 'coop' ? 'coop' : 'pvp',
      map: cleanMap(payload.map),
      state: 'lobby',
      hostId: socket.id,
      players: new Map(),
    };
    room.players.set(socket.id, {
      id: socket.id, name: cleanName(payload.name), ready: false, team: 'A',
    });
    rooms.set(code, room);
    socket.data.roomCode = code;
    socket.join(code);
    const snap = roomSnapshot(room);
    if (typeof ack === 'function') ack({ ok: true, you: socket.id, room: snap });
    broadcastRoom(room);
  });

  socket.on('joinRoom', (payload = {}, ack) => {
    const code = String(payload.code || '').trim().toUpperCase();
    const room = rooms.get(code);
    const fail = (error) => { if (typeof ack === 'function') ack({ ok: false, error }); };
    if (!room) return fail('找不到這個房間代碼');
    if (room.players.size >= MAX_PLAYERS && !room.players.has(socket.id)) {
      return fail(`房間已滿（最多 ${MAX_PLAYERS} 人）`);
    }
    if (room.state === 'playing') return fail('這一局已經開始了');
    leaveRoom(socket);
    room.players.set(socket.id, {
      id: socket.id, name: cleanName(payload.name), ready: false, team: defaultTeam(room),
    });
    socket.data.roomCode = code;
    socket.join(code);
    if (typeof ack === 'function') ack({ ok: true, you: socket.id, room: roomSnapshot(room) });
    broadcastRoom(room);
  });

  socket.on('setName', (payload = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    const p = room.players.get(socket.id);
    if (p) p.name = cleanName(payload.name);
    broadcastRoom(room);
  });

  socket.on('setMode', (payload = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id || room.state !== 'lobby') return;
    room.mode = payload.mode === 'coop' ? 'coop' : 'pvp';
    for (const p of room.players.values()) p.ready = false;
    broadcastRoom(room);
  });

  socket.on('setMap', (payload = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.hostId !== socket.id || room.state !== 'lobby') return;
    const map = cleanMap(payload.map);
    if (map === room.map) return;
    room.map = map;
    for (const p of room.players.values()) p.ready = false;
    broadcastRoom(room);
  });

  // 分隊：玩家可改自己的隊伍，房主可改任何人的隊伍；
  // 改隊後重置該玩家的準備狀態，避免分好隊又被偷改。
  socket.on('setTeam', (payload = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room || room.state !== 'lobby') return;
    const targetId = payload.playerId || socket.id;
    if (targetId !== socket.id && room.hostId !== socket.id) return;
    const p = room.players.get(targetId);
    if (!p) return;
    const team = cleanTeam(payload.team);
    if (p.team === team) return;
    p.team = team;
    p.ready = false;
    broadcastRoom(room);
  });

  socket.on('setReady', (payload = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    const p = room.players.get(socket.id);
    if (p) p.ready = !!payload.ready;
    broadcastRoom(room);
  });

  socket.on('startGame', (payload = {}, ack) => {
    const room = rooms.get(socket.data.roomCode);
    const fail = (error) => { if (typeof ack === 'function') ack({ ok: false, error }); };
    if (!room) return fail('不在房間裡');
    if (room.hostId !== socket.id) return fail('只有房主可以開始');
    if (room.players.size < 2) return fail('至少需要 2 位玩家才能開始');
    if (![...room.players.values()].every((p) => p.ready)) return fail('全員都要先準備');
    if (room.mode === 'pvp') {
      const teams = new Set([...room.players.values()].map((p) => cleanTeam(p.team)));
      if (!teams.has('A') || !teams.has('B')) {
        return fail('對打模式兩隊都要至少 1 人，請先用下拉選單分隊');
      }
    }
    room.state = 'playing';
    if (typeof ack === 'function') ack({ ok: true });
    io.to(room.code).emit('gameStart', { mode: room.mode, map: room.map, room: roomSnapshot(room) });
    broadcastRoom(room);
  });

  // 遊戲即時事件：轉發給房間內所有其他玩家
  // payload 內容由遊戲端定義（位置/朝向/射擊/命中/血量/比分/怪物狀態等），
  // 伺服器只附上發送者 id（from），不解讀內容。
  socket.on('gameEvent', (payload = {}) => {
    const code = socket.data.roomCode;
    if (!code) return;
    socket.to(code).emit('gameEvent', { ...payload, from: socket.id });
  });

  socket.on('returnToLobby', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    room.state = 'lobby';
    for (const p of room.players.values()) p.ready = false;
    io.to(room.code).emit('backToLobby', {});
    broadcastRoom(room);
  });

  socket.on('leaveRoom', () => leaveRoom(socket));
  socket.on('disconnect', () => leaveRoom(socket));
});

httpServer.listen(PORT, () => {
  console.log(`steel-frontline-server listening on port ${PORT} (max ${MAX_PLAYERS} players/room)`);
});
