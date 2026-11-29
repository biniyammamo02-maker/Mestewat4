const express = require('express');
const http = require('http');
const https = require('https');
const { Server } = require('socket.io');
const path = require('path');

let webpush = null;
try { webpush = require('web-push'); } catch (e) {}

let admin = null;
try { admin = require('firebase-admin'); } catch (e) {}

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" },
  pingInterval: 10000,
  pingTimeout: 5000
});

app.use(express.json());
app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  next();
});

app.use(express.static(__dirname));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/ping', (req, res) => res.send('pong'));

const greenPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
app.get('/icon-192.png', (req, res) => res.type('png').send(greenPng));
app.get('/icon-512.png', (req, res) => res.type('png').send(greenPng));

let firebaseReady = false;
if (admin && process.env.FIREBASE_KEY) {
  try {
    const serviceAccount = JSON.parse(process.env.FIREBASE_KEY);
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    firebaseReady = true;
  } catch (err) {}
}

let vapidKeys = { publicKey: '', privateKey: '' };
if (webpush) {
  try {
    vapidKeys = webpush.generateVAPIDKeys();
    webpush.setVapidDetails('mailto:bini@example.com', vapidKeys.publicKey, vapidKeys.privateKey);
  } catch (e) {}
}
app.get('/vapid-public-key', (req, res) => res.json({ publicKey: vapidKeys.publicKey }));

const activeSockets = new Map();
const pushSubscriptions = new Map();
const fcmTokens = new Map();
const allRegisteredIds = new Set();
const pendingCalls = new Map();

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
  const allUsers = new Set([...activeSockets.keys(), ...pushSubscriptions.keys(), ...fcmTokens.keys()]);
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

app.post('/subscribe', (req, res) => {
  const { userId, subscription } = req.body;
  if (userId && subscription) {
    const cleanId = String(userId).trim();
    allRegisteredIds.add(cleanId);
    pushSubscriptions.set(cleanId, subscription);
    broadcastContacts();
  }
  res.status(201).json({});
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
  });

  socket.on('chat-message', async ({ to, from, text }) => {
    const cleanTo = String(to).trim();
    io.to(cleanTo).emit('chat-message', { from, text });
    if (!activeSockets.has(cleanTo)) {
      await sendNativeWakeup(cleanTo, { type: 'chat', from: String(from), title: `💬 ID: ${from}`, body: String(text) });
    }
  });

  socket.on('call-request', async ({ to, from, isVideo }) => {
    const cleanTo = String(to).trim();
    const cleanFrom = String(from).trim();
    if (activeSockets.has(cleanTo) || fcmTokens.has(cleanTo) || pushSubscriptions.has(cleanTo)) {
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

  // 🛡️ Guard Mode: ወላጅ ከሩቅ ካሜራውን እንዲከፍት ሲያዝ
  socket.on('guard-wake-request', async ({ to, from }) => {
    const cleanTo = String(to).trim();
    const cleanFrom = String(from).trim();
    if (activeSockets.has(cleanTo) || fcmTokens.has(cleanTo)) {
      io.to(cleanTo).emit('guard-wake-command', { viewerId: cleanFrom });
      await sendNativeWakeup(cleanTo, { type: 'guard', from: cleanFrom, title: '🛡️ Bini Guard Active', body: 'የቤተሰብ ደህንነት እይታ ተጀምሯል' });
    } else {
      socket.emit('user-offline', { to: cleanTo });
    }
  });

  socket.on('guard-sleep-request', ({ to }) => io.to(String(to).trim()).emit('guard-sleep-command'));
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
  https.get('https://onrender.com', () => {}).on('error', () => {});
}, 300000);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Bini Call + Guard v23 running on port ${PORT}`));
