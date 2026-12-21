const express = require('express');
const http = require('http');
const https = require('https');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');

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
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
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
const phoneToIdMap = new Map(); // ለምሳሌ: "+251911223344" -> "4821"

app.post('/api/link-phone', (req, res) => {
  const { userId, phone } = req.body;
  const cleanId = String(userId || '').trim();
  const cleanPhone = String(phone || '').trim();
  if (cleanId && cleanPhone.startsWith('+251')) {
    phoneToIdMap.set(cleanPhone, cleanId);
    if (typeof billingDb === 'object' && billingDb) {
      billingDb.phones = billingDb.phones || {};
      billingDb.phones[cleanPhone] = cleanId;
      if (typeof saveBillingDb === 'function') saveBillingDb();
    }
    return res.json({ success: true, userId: cleanId, phone: cleanPhone });
  }
  res.json({ success: false });
});

app.get('/api/lookup-phone/:phone', (req, res) => {
  const p = decodeURIComponent(req.params.phone || '').trim();
  const targetId = phoneToIdMap.get(p) || (billingDb?.phones ? billingDb.phones[p] : null);
  if (targetId && (activeSockets.has(targetId) || fcmTokens.has(targetId))) {
    return res.json({ hasApp: true, targetId });
  }
  res.json({ hasApp: false });
});

// ================= 💳 BINI CALL BILLING & MINUTE COUNTER =================
const DB_FILE = path.join(__dirname, 'bini_minutes_db.json');
let billingDb = { users: {}, payments: [] };
try {
  if (fs.existsSync(DB_FILE)) {
    billingDb = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  }
} catch (e) {}

function saveBillingDb() {
  try { fs.writeFileSync(DB_FILE, JSON.stringify(billingDb, null, 2)); } catch (e) {}
}

const claimedFreeIps = new Set();

function getUserAccount(userId, clientIp = '') {
  const id = String(userId || '').trim();
  if (!billingDb.users[id]) {
    const cleanIp = String(clientIp || '').split(',')[0].trim();
    const canGetFree = cleanIp && !claimedFreeIps.has(cleanIp);
    if (canGetFree) claimedFreeIps.add(cleanIp);

    // በአንድ ስልክ 1 ጊዜ ብቻ 0.5 ደቂቃ (30 ሰከንድ) ነፃ ሙከራ ይሰጣል፤ ድጋሚ ከመጣ 0.0 ይሆናል
    billingDb.users[id] = {
      userId: id,
      minutes: canGetFree ? 0.5 : 0.0,
      totalPaidEtb: 0
    };
    saveBillingDb();
  }
  return billingDb.users[id];
}

app.get('/api/minutes/:userId', (req, res) => {
  const clientIp = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '';
  const acc = getUserAccount(req.params.userId, clientIp);
  res.json({ success: true, userId: acc.userId, minutes: acc.minutes });
});

function calculateMinutesFromPackages(amountEtb) {
  const amt = Number(amountEtb || 0);
  if (amt === 10) return 30;
  if (amt === 20) return 80;
  if (amt === 40) return 200;
  if (amt === 50) return 300;
  if (amt === 100) return 500;
  if (amt === 150) return 800;
  if (amt > 150) return parseFloat(((amt / 150) * 800).toFixed(1));
  if (amt > 100) return parseFloat(((amt / 100) * 500).toFixed(1));
  if (amt > 50) return parseFloat(((amt / 50) * 300).toFixed(1));
  if (amt > 40) return parseFloat(((amt / 40) * 200).toFixed(1));
  if (amt > 20) return parseFloat(((amt / 20) * 80).toFixed(1));
  return parseFloat(((amt / 10) * 30).toFixed(1));
}

app.post('/api/topup-request', (req, res) => {
  const { userId, amountEtb, method, senderPhone, screenshot } = req.body;
  const cleanId = String(userId || '').trim();
  const amt = Number(amountEtb || 0);
  const cleanSender = String(senderPhone || '').trim();
  const cleanShot = String(screenshot || '').trim();

  if (!cleanId || amt < 10) {
    return res.json({ success: false, message: '⚠️ ዝቅተኛው ክፍያ 10 ብር ነው!' });
  }
  if (cleanSender.length < 4 && cleanShot.length < 50) {
    return res.json({ success: false, message: '⚠️ እባክዎ የክፍያ ደረሰኝ (Screenshot) ያያይዙ ወይም Transaction ID ያስገቡ!' });
  }

  const minutesToCredit = calculateMinutesFromPackages(amt);
  const reqItem = {
    id: 'PAY-' + Date.now(),
    userId: cleanId,
    amountEtb: amt,
    minutes: minutesToCredit,
    method: method || 'Telebirr',
    senderPhone: cleanSender || '-',
    screenshot: cleanShot,
    status: 'Pending',
    date: new Date().toLocaleString()
  };

  billingDb.payments.unshift(reqItem);
  saveBillingDb();
  res.json({
    success: true,
    message: `✅ የ ${amt} ብር (${minutesToCredit} ደቂቃ) የክፍያ ደረሰኝዎ ተልኳል! አድሚኑ ሲያጸድቀው ደቂቃዎ ይገባል።`,
    paymentId: reqItem.id
  });
});

app.get('/api/admin/payments', (req, res) => {
  res.json({ success: true, payments: billingDb.payments.slice(0, 50) });
});

app.post('/api/admin/approve-payment', (req, res) => {
  const { paymentId, userId, customMinutes } = req.body;
  if (paymentId) {
    const pay = billingDb.payments.find(p => p.id === paymentId);
    if (!pay || pay.status === 'Approved') return res.json({ success: false, message: 'አልተገኘም ወይም ቀድሞ ጸድቋል' });
    pay.status = 'Approved';
    const acc = getUserAccount(pay.userId);
    acc.minutes = parseFloat((acc.minutes + pay.minutes).toFixed(2));
    acc.totalPaidEtb += pay.amountEtb;
    saveBillingDb();
    io.to(pay.userId).emit('minutes-updated', { minutes: acc.minutes, added: pay.minutes });
    return res.json({ success: true, minutes: acc.minutes });
  }
  if (userId && customMinutes) {
    const acc = getUserAccount(userId);
    acc.minutes = parseFloat((acc.minutes + Number(customMinutes)).toFixed(2));
    saveBillingDb();
    io.to(String(userId).trim()).emit('minutes-updated', { minutes: acc.minutes, added: Number(customMinutes) });
    return res.json({ success: true, minutes: acc.minutes });
  }
  res.json({ success: false });
});

const activeCallTimers = new Map();
function stopCallBillingTimer(callerId) {
  const clean = String(callerId || '').trim();
  if (activeCallTimers.has(clean)) {
    clearInterval(activeCallTimers.get(clean));
    activeCallTimers.delete(clean);
  }
}

// =========================================================================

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

    const acc = getUserAccount(cleanId);
    socket.emit('minutes-updated', { minutes: acc.minutes });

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

    const callerAcc = getUserAccount(cleanFrom);
    if (callerAcc.minutes <= 0) {
      socket.emit('insufficient-minutes', { message: '⚠️ ቀሪ ደቂቃ የሎትም! እባክዎ መጀመሪያ ፓኬጅ ይሙሉ።' });
      return;
    }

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
    const callerId = String(to).trim();
    const receiverId = String(from).trim();
    pendingCalls.delete(receiverId);
    io.to(callerId).emit('call-accepted', { from: receiverId, isVideo });

    // ጥሪው ሲነሳ በየ 6 ሰከንዱ 0.1 ደቂቃ (ቪዲዮ ከሆነ 0.2 ደቂቃ) ይቀንሳል
    stopCallBillingTimer(callerId);
    const ratePerTick = isVideo ? 0.2 : 0.1;

    const timer = setInterval(() => {
      const acc = getUserAccount(callerId);
      if (acc.minutes <= 0) {
        stopCallBillingTimer(callerId);
        io.to(callerId).emit('call-ended');
        io.to(receiverId).emit('call-ended');
        io.to(callerId).emit('insufficient-minutes', { message: '⚠️ ደቂቃዎ ስላለቀ ጥሪው ተቋርጧል!' });
        return;
      }

      acc.minutes = Math.max(0, parseFloat((acc.minutes - ratePerTick).toFixed(2)));
      saveBillingDb();
      io.to(callerId).emit('minutes-updated', { minutes: acc.minutes });

      if (acc.minutes <= 0) {
        stopCallBillingTimer(callerId);
        io.to(callerId).emit('call-ended');
        io.to(receiverId).emit('call-ended');
        io.to(callerId).emit('insufficient-minutes', { message: '⚠️ ደቂቃዎ ስላለቀ ጥሪው ተቋርጧል!' });
      }
    }, 6000);

    activeCallTimers.set(callerId, timer);
  });

  socket.on('webrtc-offer', ({ to, from, offer, isVideo, isGuard }) => io.to(String(to).trim()).emit('webrtc-offer', { from, offer, isVideo, isGuard }));
  socket.on('webrtc-answer', ({ to, answer, isGuard }) => io.to(String(to).trim()).emit('webrtc-answer', { answer, isGuard }));
  socket.on('ice-candidate', ({ to, candidate, isGuard }) => io.to(String(to).trim()).emit('ice-candidate', { candidate, isGuard }));

  socket.on('end-call', ({ to }) => {
    const cleanTo = String(to).trim();
    pendingCalls.delete(cleanTo);
    stopCallBillingTimer(cleanTo);
    if (socket.userId) {
      pendingCalls.delete(socket.userId);
      stopCallBillingTimer(socket.userId);
    }
    io.to(cleanTo).emit('call-ended');
  });

  socket.on('disconnect', () => {
    if (socket.userId && activeSockets.get(socket.userId) === socket.id) {
      stopCallBillingTimer(socket.userId);
      activeSockets.delete(socket.userId);
      broadcastContacts();
    }
  });
});

setInterval(() => {
  https.get('https://mestewat4.onrender.com', () => {}).on('error', () => {});
}, 300000);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Bini Call v36 Server running on port ${PORT}`));
