const express = require('express');
const http = require('http');
const https = require('https');
const { Server } = require('socket.io');
const path = require('path');

let admin = null;
try { admin = require('firebase-admin'); } catch (e) {}

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" },
  maxHttpBufferSize: 1e7,
  pingInterval: 10000,
  pingTimeout: 5000
});

app.use(express.json({ limit: '10mb' }));
app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  next();
});

app.use(express.static(__dirname));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/ping', (req, res) => res.send('pong'));

app.post('/translate', (req, res) => {
  const { text, target } = req.body;
  if (!text) return res.json({ translated: '' });
  const url = `https://googleapis.com{encodeURIComponent(target || 'am')}&dt=t&q=${encodeURIComponent(text)}`;
  https.get(url, (r) => {
    let data = '';
    r.on('data', chunk => data += chunk);
    r.on('end', () => {
      try {
        const parsed = JSON.parse(data);
        const translated = parsed[0].map(item => item[0]).join('');
        res.json({ translated });
      } catch (e) {
        res.json({ translated: text });
      }
    });
  }).on('error', () => res.json({ translated: text }));
});

let firebaseReady = false;
if (admin && process.env.FIREBASE_KEY) {
  try {
    admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_KEY)) });
    firebaseReady = true;
  } catch (err) {}
}

const activeSockets = new Map();
const fcmTokens = new Map();
const allRegisteredIds = new Set();
const pendingCalls = new Map();
const pendingGuards = new Map();

function generateUnique4DigitId() {
  let id, tries = 0;
  do {
    id = String(Math.floor(1000 + Math.random() * 9000));
    tries++;
  } while (allRegisteredIds.has(id) && tries < 5000);
  allRegisteredIds.add(id);
  return id;
}

function broadcastContacts() {
  const allUsers = new Set([...activeSockets.keys(), ...fcmTokens.keys()]);
  io.emit('online-list', Array.from(allUsers));
}

app.get('/get-new-id', (req, res) => res.json({ id: generateUnique4DigitId() }));

app.post('/register-fcm', (req, res) => {
  const { userId, token } = req.body;
  if (userId && token) {
    const cleanId = String(userId).trim();
    allRegisteredIds.add(cleanId);
    fcmTokens.set(cleanId, token);
    broadcastContacts();
  }
  res.status(201).json({ ok: true });
});

async function sendNativeWakeup(cleanTo, dataPayload) {
  const fcmToken = fcmTokens.get(cleanTo);
  if (firebaseReady && admin && fcmToken) {
    try {
      await admin.messaging().send({
        token: fcmToken,
        android: { priority: 'high', ttl: 30000, directBootOk: true },
        data: dataPayload
      });
    } catch (e) {
      fcmTokens.delete(cleanTo);
      broadcastContacts();
    }
  }
}

io.on('connection', (socket) => {
  socket.on('register', (rawId) => {
    const cleanId = String(rawId || '').trim();
    if (!cleanId) return;
    allRegisteredIds.add(cleanId);
    socket.userId = cleanId;
    socket.join(cleanId);
    activeSockets.set(cleanId, socket.id);
    broadcastContacts();

    if (pendingCalls.has(cleanId)) {
      const callInfo = pendingCalls.get(cleanId);
      if (Date.now() - callInfo.time < 35000) {
        socket.emit('incoming-call', { from: callInfo.from, isVideo: callInfo.isVideo });
      } else {
        pendingCalls.delete(cleanId);
      }
    }

    if (pendingGuards.has(cleanId)) {
      const gInfo = pendingGuards.get(cleanId);
      if (Date.now() - gInfo.time < 35000) {
        socket.emit('guard-wake-command', { viewerId: gInfo.viewerId });
      }
      pendingGuards.delete(cleanId);
    }
  });

  socket.on('join-group', (roomCode) => {
    const cleanRoom = 'group_' + String(roomCode || '').trim().toUpperCase();
    if (cleanRoom.length > 6) socket.join(cleanRoom);
  });

  socket.on('group-message', ({ roomCode, from, text, msgType, mediaData }) => {
    const cleanRoom = 'group_' + String(roomCode || '').trim().toUpperCase();
    socket.to(cleanRoom).emit('group-message', { roomCode: String(roomCode).trim().toUpperCase(), from, text, msgType: msgType || 'text', mediaData });
  });

  socket.on('chat-message', async ({ msgId, to, from, text, msgType, mediaData }) => {
    const cleanTo = String(to).trim();
    io.to(cleanTo).emit('chat-message', { msgId, from, text, msgType: msgType || 'text', mediaData });
    if (activeSockets.has(cleanTo)) {
      socket.emit('msg-status', { msgId, to: cleanTo, status: 'delivered' });
    } else {
      const preview = msgType === 'audio' ? '🎙️ የድምጽ መልዕክት' : msgType === 'image' ? '📸 ፎቶ ልኳል' : msgType === 'location' ? '📍 የGPS ቦታ ልኳል' : String(text);
      await sendNativeWakeup(cleanTo, { type: 'chat', from: String(from), title: `💬 ID: ${from}`, body: preview });
    }
  });

  socket.on('mark-read', ({ to, from }) => {
    io.to(String(to).trim()).emit('messages-read', { by: String(from).trim() });
  });

  socket.on('call-request', async ({ to, from, isVideo }) => {
    const cleanTo = String(to).trim();
    const cleanFrom = String(from).trim();
    if (activeSockets.has(cleanTo) || fcmTokens.has(cleanTo)) {
      pendingCalls.set(cleanTo, { from: cleanFrom, isVideo: !!isVideo, time: Date.now() });
      if (activeSockets.has(cleanTo)) {
        io.to(cleanTo).emit('incoming-call', { from: cleanFrom, isVideo });
        io.to(cleanFrom).emit('call-status-update', '🔔 እየጠራ ነው (Ringing)...');
      } else {
        io.to(cleanFrom).emit('call-status-update', '📲 ስልኩን በመቀስቀስ ላይ...');
      }
      const title = isVideo ? '📹 Bini Video Call' : '📞 Bini Voice Call';
      await sendNativeWakeup(cleanTo, { type: 'call', from: cleanFrom, isVideo: String(!!isVideo), title, body: `ID: ${cleanFrom} እየደወለልዎት ነው...` });
    } else {
      socket.emit('user-offline', { to: cleanTo });
    }
  });

  socket.on('guard-wake-request', async ({ to, from }) => {
    const cleanTo = String(to).trim();
    const cleanFrom = String(from).trim();
    if (activeSockets.has(cleanTo) || fcmTokens.has(cleanTo)) {
      pendingGuards.set(cleanTo, { viewerId: cleanFrom, time: Date.now() });
      io.to(cleanTo).emit('guard-wake-command', { viewerId: cleanFrom });
      await sendNativeWakeup(cleanTo, { type: 'guard', from: cleanFrom, title: '🛡️ Bini Guard Active', body: 'የቤተሰብ ደህንነት እይታ ተጀምሯል' });
    } else {
      socket.emit('user-offline', { to: cleanTo });
    }
  });

  socket.on('guard-gps-request', ({ to, from }) => io.to(String(to).trim()).emit('guard-gps-request', { from }));
  socket.on('guard-sleep-request', ({ to }) => {
    pendingGuards.delete(String(to).trim());
    io.to(String(to).trim()).emit('guard-sleep-command');
  });
  socket.on('guard-command', ({ to, command }) => io.to(String(to).trim()).emit('guard-command', command));

  socket.on('ringing-ack', ({ to }) => io.to(String(to).trim()).emit('call-status-update', '🔔 እየጠራ ነው (Ringing)...'));
  socket.on('call-accepted', ({ to, from, isVideo }) => {
    pendingCalls.delete(String(from).trim());
    io.to(String(to).trim()).emit('call-accepted', { from, isVideo });
  });
  socket.on('webrtc-offer', ({ to, from, offer, isVideo, isGuard }) => io.to(String(to).trim()).emit('webrtc-offer', { from, offer, isVideo, isGuard }));
  socket.on('webrtc-answer', ({ to, answer, isGuard }) => io.to(String(to).trim()).emit('webrtc-answer', { answer, isGuard }));
  socket.on('ice-candidate', ({ to, candidate, isGuard }) => io.to(String(to).trim()).emit('ice-candidate', { candidate, isGuard }));

  socket.on('end-call', ({ to }) => {
    const cleanTo = String(to).trim();
    pendingCalls.delete(cleanTo);
    if (socket.userId) pendingCalls.delete(socket.userId);
    io.to(cleanTo).emit('call-ended');
  });

  socket.on('disconnect', () => {
    if (socket.userId && activeSockets.get(socket.userId) === socket.id) {
      activeSockets.delete(socket.userId);
      broadcastContacts();
    }
  });
});

setInterval(() => {
  https.get('https://mestewat4.onrender.com', () => {}).on('error', () => {});
}, 300000);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Bini Call v35 Server running on port ${PORT}`));
