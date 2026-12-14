const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { v4: uuidv4 } = require('uuid');
let Chess;
(async () => {
  const mod = await import('chess.js');
  Chess = mod.Chess;
})();
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

// ============ STORAGE ============
const users = new Map();   // username -> { password }
const rooms = new Map();   // roomId  -> room object

// ============ UNO DECK ============
const COLORS = ['red', 'yellow', 'green', 'blue'];

let cardIdCounter = 0;
function nextCardId() { return 'c' + (++cardIdCounter); }

function buildUnoDeck() {
  const deck = [];
  for (const color of COLORS) {
    deck.push({ id: nextCardId(), color, value: '0' });
    for (let n = 1; n <= 9; n++) {
      deck.push({ id: nextCardId(), color, value: String(n) });
      deck.push({ id: nextCardId(), color, value: String(n) });
    }
    for (const action of ['skip', 'reverse', 'draw2']) {
      deck.push({ id: nextCardId(), color, value: action });
      deck.push({ id: nextCardId(), color, value: action });
    }
  }
  for (let i = 0; i < 4; i++) {
    deck.push({ id: nextCardId(), color: 'black', value: 'wild' });
    deck.push({ id: nextCardId(), color: 'black', value: 'wild4' });
  }
  return shuffle(deck);
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ============ AUTH ============
app.post('/api/register', (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'Thiếu thông tin' });
  if (users.has(username)) return res.status(400).json({ error: 'Tên đã tồn tại' });
  users.set(username, { password });
  res.json({ ok: true });
});

app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  const u = users.get(username);
  if (!u || u.password !== password) return res.status(401).json({ error: 'Sai thông tin' });
  res.json({ ok: true });
});

// ============ ROOM MODEL ============
function createRoom(hostUsername, hostSocketId) {
  const roomId = uuidv4().slice(0, 6).toUpperCase();
  const room = {
    id: roomId,
    players: [{
      username: hostUsername,
      socketId: hostSocketId,
      color: 'white',
      connected: true
    }],
    state: null
  };
  rooms.set(roomId, room);
  return room;
}

function initGameState(players) {
  const deck = buildUnoDeck();
  const hands = {};
  for (const p of players) {
    hands[p.username] = deck.splice(0, 7);
  }
  // Lá đầu tiên không được là wild để đơn giản
  let firstCard;
  do {
    firstCard = deck.pop();
  } while (firstCard.color === 'black');

  const chess = new Chess();

  return {
    turn: players[0].username,
    players: players.map(p => ({ username: p.username, color: p.color })),
    hands,
    deck,
    discard: [firstCard],
    chess: {
      fen: chess.fen(),
      history: [],
      moveCount: 0,        // số nước đã đi trong lượt này
      movesAllowed: 1,     // số nước được phép
      skipNextChess: false,// cờ bị bỏ lượt sau
      reversed: false,     // cờ đã đảo màu
      gameOver: null       // { result: 'white'|'black'|'draw', reason }
    },
    phase: 'uno',          // 'uno' | 'chess' | 'end'
    playedCardThisTurn: null,
    pendingDraw: 0,
    pendingColor: null
  };
}

// ============ GAME LOGIC (server authoritative) ============
function getChess(state) {
  return new Chess(state.chess.fen);
}

function playCard(room, username, cardId) {
  const s = room.state;
  if (s.turn !== username) return { error: 'Không phải lượt bạn' };
  if (s.phase !== 'uno') return { error: 'Đang trong giai đoạn cờ' };

  const hand = s.hands[username];
  const idx = hand.findIndex(c => c.id === cardId);
  if (idx === -1) return { error: 'Không có lá bài này' };

  const card = hand[idx];
  const top = s.discard[s.discard.length - 1];

  // Luật chơi: cùng màu, cùng value, hoặc wild
  const canPlay = card.color === 'black' || card.color === top.color || card.value === top.value;
  if (!canPlay) return { error: 'Không hợp lệ (phải cùng màu hoặc cùng số)' };

  // Xoá khỏi tay, đưa lên discard
  hand.splice(idx, 1);
  s.discard.push(card);
  s.playedCardThisTurn = card;

  // Áp dụng hiệu ứng
  applyUnoEffect(s, card);

  return { ok: true, card };
}

function applyUnoEffect(s, card) {
  switch (card.value) {
    case 'skip':
      s.chess.skipNextChess = true;
      break;
    case 'draw2':
      s.chess.movesAllowed = 2;
      break;
    case 'reverse':
      s.chess.reversed = !s.chess.reversed;
      break;
    case 'wild4':
      s.chess.movesAllowed = 4;
      break;
    // 'wild' và số bình thường: không có hiệu ứng đặc biệt
  }
}

function drawCard(room, username) {
  const s = room.state;
  if (s.turn !== username) return { error: 'Không phải lượt bạn' };
  if (s.phase !== 'uno') return { error: 'Đang trong giai đoạn cờ' };
  if (!s.deck.length) {
    // Xào lại discard (giữ lá trên cùng)
    const top = s.discard.pop();
    s.deck = shuffle(s.discard);
    s.discard = [top];
    if (!s.deck.length) return { error: 'Hết bài' };
  }
  const card = s.deck.pop();
  s.hands[username].push(card);
  return { ok: true, card };
}

function passToChessPhase(room, username) {
  const s = room.state;
  if (s.turn !== username) return { error: 'Không phải lượt bạn' };
  if (s.phase !== 'uno') return { error: 'Sai giai đoạn' };

  // Nếu trước đó có lá skip cho đối thủ -> xoá & đánh dấu
  // (đã set skipNextChess trong applyUnoEffect)
  s.phase = 'chess';
  s.chess.moveCount = 0;
  return { ok: true };
}

function makeChessMove(room, username, from, to, promotion = 'q') {
  const s = room.state;
  if (s.turn !== username) return { error: 'Không phải lượt bạn' };
  if (s.phase !== 'chess') return { error: 'Sai giai đoạn' };
  if (s.chess.gameOver) return { error: 'Ván đã kết thúc' };
  if (s.chess.moveCount >= s.chess.movesAllowed) return { error: 'Hết nước cờ lượt này' };

  const chess = getChess(s);

  // Đổi màu nếu cờ đã bị đảo: người chơi 'white' thành 'black' và ngược lại
  const playerSide = s.players.find(p => p.username === username).color;
  const effectiveSide = s.chess.reversed
    ? (playerSide === 'white' ? 'black' : 'white')
    : playerSide;

  // Kiểm tra có phải lượt của phe này không
  if (chess.turn() !== effectiveSide) {
    return { error: 'Không phải lượt cờ của bạn' };
  }

  let move;
  try {
    move = chess.move({ from, to, promotion });
  } catch (e) {
    return { error: 'Nước đi không hợp lệ: ' + e.message };
  }
  if (!move) return { error: 'Nước đi không hợp lệ' };

  // Cập nhật state
  s.chess.fen = chess.fen();
  s.chess.history.push(move.san);
  s.chess.moveCount++;

  // Checkmate / stalemate / draw
  if (chess.isCheckmate()) {
    s.chess.gameOver = {
      result: chess.turn() === 'w' ? 'black' : 'white',
      reason: 'Chiếu bí (Checkmate)'
    };
    s.phase = 'end';
  } else if (chess.isStalemate()) {
    s.chess.gameOver = { result: 'draw', reason: 'Hết nước đi (Stalemate)' };
    s.phase = 'end';
  } else if (chess.isDraw()) {
    let reason = 'Hoà';
    if (chess.isInsufficientMaterial()) reason = 'Không đủ quân';
    else if (chess.isThreefoldRepetition()) reason = 'Lặp lại 3 lần';
    else if (chess.isDrawByFiftyMoves()) reason = '50 nước không tiến triển';
    s.chess.gameOver = { result: 'draw', reason };
    s.phase = 'end';
  }

  // Nếu đi đủ số nước -> kết thúc lượt cờ
  if (!s.chess.gameOver && s.chess.moveCount >= s.chess.movesAllowed) {
    endTurn(s);
  }

  return { ok: true, move };
}

function endChessTurn(room, username) {
  const s = room.state;
  if (s.turn !== username) return { error: 'Không phải lượt bạn' };
  if (s.phase !== 'chess') return { error: 'Sai giai đoạn' };
  if (s.chess.gameOver) return { error: 'Ván đã kết thúc' };

  endTurn(s);
  return { ok: true };
}

function endTurn(s) {
  // Chuyển lượt người chơi (2 người: đơn giản là đổi)
  const names = s.players.map(p => p.username);
  const idx = names.indexOf(s.turn);
  s.turn = names[(idx + 1) % names.length];

  // Reset phase
  s.phase = 'uno';
  s.playedCardThisTurn = null;
  s.chess.movesAllowed = 1;
  s.chess.moveCount = 0;

  // Xử lý skipNextChess: đặt cờ cho người vừa chuyển sang lượt mới
  // (tức là người chơi mới bị cấm đánh cờ trong lượt của họ)
  // -> Hiện tại người chơi MỚI là s.turn. Chúng ta đã set skipNextChess
  //    ở lượt của người vừa đánh skip. Vì vậy lượt này, họ chỉ được chơi UNO
  //    mà không được đánh cờ.
  if (s.chess.skipNextChess) {
    // Đánh dấu người chơi hiện tại không được làm gì ở phase chess
    // -> tự động pass qua phase chess khi họ nhấn pass
    // Ta lưu một flag riêng:
    s.chess.skipThisChessPhase = true;
    s.chess.skipNextChess = false;
  } else {
    s.chess.skipThisChessPhase = false;
  }
}

// ============ SOCKET ============
io.on('connection', (socket) => {
  console.log('🔌 Connected:', socket.id);

  socket.on('createRoom', ({ username }) => {
    const room = createRoom(username, socket.id);
    socket.join(room.id);
    socket.emit('roomCreated', { roomId: room.id });
    console.log(`🏠 ${username} tạo phòng ${room.id}`);
  });

  socket.on('joinRoom', ({ username, roomId }) => {
    const room = rooms.get(roomId);
    if (!room) return socket.emit('error', 'Phòng không tồn tại');
    if (room.players.length >= 2) return socket.emit('error', 'Phòng đầy');
    if (room.players.some(p => p.username === username))
      return socket.emit('error', 'Bạn đã ở trong phòng');

    room.players.push({
      username,
      socketId: socket.id,
      color: 'black',
      connected: true
    });
    socket.join(roomId);

    // Bắt đầu game
    room.state = initGameState(room.players);
    io.to(roomId).emit('gameStart', {
      state: room.state,
      roomId,
      you: username
    });
    console.log(`🎮 Game bắt đầu phòng ${roomId}`);
  });

  // ----- UNO ACTIONS -----
  socket.on('playCard', ({ roomId, username, cardId }) => {
    const room = rooms.get(roomId);
    if (!room || !room.state) return;
    const r = playCard(room, username, cardId);
    if (r.error) return socket.emit('error', r.error);
    io.to(roomId).emit('stateUpdate', { state: room.state, event: 'playCard' });
  });

  socket.on('drawCard', ({ roomId, username }) => {
    const room = rooms.get(roomId);
    if (!room || !room.state) return;
    const r = drawCard(room, username);
    if (r.error) return socket.emit('error', r.error);
    io.to(roomId).emit('stateUpdate', { state: room.state, event: 'drawCard' });
  });

  socket.on('passToChessPhase', ({ roomId, username }) => {
    const room = rooms.get(roomId);
    if (!room || !room.state) return;
    const r = passToChessPhase(room, username);
    if (r.error) return socket.emit('error', r.error);
    io.to(roomId).emit('stateUpdate', { state: room.state, event: 'passPhase' });
  });

  // ----- CHESS ACTIONS -----
  socket.on('chessMove', ({ roomId, username, from, to, promotion }) => {
    const room = rooms.get(roomId);
    if (!room || !room.state) return;
    const r = makeChessMove(room, username, from, to, promotion || 'q');
    if (r.error) return socket.emit('error', r.error);
    io.to(roomId).emit('stateUpdate', { state: room.state, event: 'chessMove', move: r.move });
  });

  socket.on('endChessTurn', ({ roomId, username }) => {
    const room = rooms.get(roomId);
    if (!room || !room.state) return;
    const r = endChessTurn(room, username);
    if (r.error) return socket.emit('error', r.error);
    io.to(roomId).emit('stateUpdate', { state: room.state, event: 'endChessTurn' });
  });

  // ----- DISCONNECT -----
  socket.on('disconnect', () => {
    for (const [roomId, room] of rooms.entries()) {
      const p = room.players.find(x => x.socketId === socket.id);
      if (p) {
        p.connected = false;
        io.to(roomId).emit('playerLeft', { username: p.username });
        // Xoá phòng nếu cả 2 mất kết nối
        if (room.players.every(x => !x.connected)) {
          rooms.delete(roomId);
          console.log(`🗑️ Xoá phòng ${roomId}`);
        }
      }
    }
  });
});

// ============ START ============
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`🚀 Server chạy tại http://localhost:${PORT}`);
});
