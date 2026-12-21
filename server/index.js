// 鋼鐵前線 — 雙人連機伺服器
// 功能：房間大廳（建立/加入/準備/模式/地圖/開始）+ 遊戲即時事件轉發
// 部署：Render Web Service（Runtime: Node，Root Directory: server，
//       Build Command: npm install，Start Command: npm start）
const http = require('http');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;

const httpServer = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, service: 'steel-frontline-server', rooms: rooms.size }));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
});

const io = new Server(httpServer, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
});

// code -> { code, mode: 'pvp'|'coop', map, state: 'lobby'|'playing', hostId, players: Map<socketId, player> }
// 目前只有「訓練場」一張地圖；之後新增地圖時，把 id 加進 MAP_IDS 白名單即可。
const MAP_IDS = ['training'];
function cleanMap(map) {
  return MAP_IDS.includes(map) ? map : 'training';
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
    players: [...room.players.values()].map((p) => ({
      id: p.id,
      name: p.name,
      ready: p.ready,
      isHost: p.id === room.hostId,
    })),
  };
}

function broadcastRoom(room) {
  io.to(room.code).emit('roomState', roomSnapshot(room));
}

function leaveRoom(socket) {
  const code = socket.data.roomCode;
  if (!code) return;
  const room = rooms.get(code);
  socket.data.roomCode = null;
  socket.leave(code);
  if (!room) return;
  const wasHost = room.hostId === socket.id;
  room.players.delete(socket.id);
  if (room.players.size === 0) {
    rooms.delete(code);
    return;
  }
  if (wasHost) {
    room.hostId = [...room.players.keys()][0];
  }
  room.state = 'lobby';
  for (const p of room.players.values()) p.ready = false;
  io.to(code).emit('playerLeft', { id: socket.id });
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
    room.players.set(socket.id, { id: socket.id, name: cleanName(payload.name), ready: false });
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
    if (room.players.size >= 2 && !room.players.has(socket.id)) return fail('房間已滿（最多 2 人）');
    if (room.state === 'playing') return fail('這一局已經開始了');
    leaveRoom(socket);
    room.players.set(socket.id, { id: socket.id, name: cleanName(payload.name), ready: false });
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
    if (room.players.size < 2) return fail('需要 2 位玩家');
    if (![...room.players.values()].every((p) => p.ready)) return fail('雙方都要先準備');
    room.state = 'playing';
    if (typeof ack === 'function') ack({ ok: true });
    io.to(room.code).emit('gameStart', { mode: room.mode, map: room.map, room: roomSnapshot(room) });
    broadcastRoom(room);
  });

  // 遊戲即時事件：轉發給房間內另一位玩家
  // payload 內容由遊戲端定義（位置/朝向/射擊/命中/血量/比分/怪物狀態等）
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
  console.log(`steel-frontline-server listening on port ${PORT}`);
});
