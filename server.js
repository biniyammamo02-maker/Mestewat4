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

function normalizeLocalEthPhone(raw) {
  let c = String(raw || '').trim().replace(/[\s\-()]/g, '');
  if (c.startsWith('+251')) c = '0' + c.slice(4);
  else if (c.startsWith('251') && c.length === 12) c = '0' + c.slice(3);
  else if ((c.startsWith('9') || c.startsWith('7')) && c.length === 9) c = '0' + c;
  return c;
}

app.post('/api/link-phone', (req, res) => {
  const { userId, phone } = req.body;
  const cleanId = String(userId || '').trim();
  const cleanPhone = normalizeLocalEthPhone(phone);
  if (cleanId && /^0[79]\d{8}$/.test(cleanPhone)) {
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
  const p = normalizeLocalEthPhone(decodeURIComponent(req.params.phone || ''));
  const targetId = phoneToIdMap.get(p) || (billingDb?.phones ? billingDb.phones[p] : null);
  if (targetId) {
    return res.json({ hasApp: true, targetId });
  }
  res.json({ hasApp: false });
});

// ================= 📅 BINI CALL MONTHLY PACKAGES (5-DAY FREE + 30 / 60 / 100 ETB) =================
const DB_FILE = path.join(__dirname, 'bini_minutes_db.json');
let billingDb = { users: {}, payments: [], phones: {} };
try {
  if (fs.existsSync(DB_FILE)) {
    billingDb = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  }
} catch (e) {}

function saveBillingDb() {
  try { fs.writeFileSync(DB_FILE, JSON.stringify(billingDb, null, 2)); } catch (e) {}
}

const claimedFreeIps = new Set();

function getUserSubscription(userId, clientIp = '') {
  const id = String(userId || '').trim();
  if (!billingDb.users[id]) {
    const cleanIp = String(clientIp || '').split(',')[0].trim();
    const canGetFree = cleanIp && !claimedFreeIps.has(cleanIp);
    if (canGetFree) claimedFreeIps.add(cleanIp);

    // አዲስ ስልክ ሲገባ 1 ጊዜ ብቻ የ 5 ቀን ነፃ ሙከራ (Voice + Video) ይሰጣል
    const trialDays = canGetFree ? 5 : 0;
    billingDb.users[id] = {
      userId: id,
      planName: canGetFree ? '5-Day Free Trial' : 'Expired',
      allowVideo: canGetFree,
      unlimited: false,
      minutesLeft: canGetFree ? 800 : 0,
      expiresAt: Date.now() + (trialDays * 24 * 60 * 60 * 1000),
      totalPaidEtb: 0
    };
    saveBillingDb();
  }

  const acc = billingDb.users[id];
  const msLeft = Math.max(0, (acc.expiresAt || 0) - Date.now());
  const daysLeft = Math.ceil(msLeft / (24 * 60 * 60 * 1000));
  const hasMinutes = acc.unlimited || (Number(acc.minutesLeft || 0) > 0);
  const active = (msLeft > 0) && hasMinutes;

  return {
    userId: id,
    active,
    daysLeft,
    planName: acc.planName || 'Free',
    allowVideo: !!acc.allowVideo,
    unlimited: !!acc.unlimited,
    minutesLeft: acc.unlimited ? 999999 : Number(acc.minutesLeft || 0)
  };
}

app.get('/api/subscription/:userId', (req, res) => {
  const clientIp = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '';
  const sub = getUserSubscription(req.params.userId, clientIp);
  res.json({ success: true, ...sub });
});

app.post('/api/topup-request', (req, res) => {
  const { userId, amountEtb, method, senderPhone, screenshot } = req.body;
  const cleanId = String(userId || '').trim();
  const amt = Number(amountEtb || 0);
  const cleanSender = String(senderPhone || '').trim();
  const cleanShot = String(screenshot || '').trim();

  if (!cleanId || ![30, 60, 100].includes(amt)) {
    return res.json({ success: false, message: '⚠️ እባክዎ ከ 30 ብር፣ 60 ብር ወይም 100 ብር ፓኬጅ አንዱን ይምረጡ!' });
  }
  if (cleanSender.length < 4 && cleanShot.length < 50) {
    return res.json({ success: false, message: '⚠️ እባክዎ የክፍያ ደረሰኝ (Screenshot) ያያይዙ ወይም Transaction ID ያስገቡ!' });
  }

  let planLabel = '30 ብር (Voice Only • 800 ደቂቃ)';
  if (amt === 60) planLabel = '60 ብር (Voice + Video • 800 ደቂቃ)';
  if (amt === 100) planLabel = '100 ብር (Unlimited Voice + Video)';

  const reqItem = {
    id: 'PAY-' + Date.now(),
    userId: cleanId,
    amountEtb: amt,
    planLabel,
    days: 30,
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
    message: `✅ የ ${planLabel} ክፍያ ደረሰኝዎ ተልኳል! አድሚኑ ሲያጸድቀው ለ 30 ቀናት ይከፈትልዎታል።`,
    paymentId: reqItem.id
  });
});

app.get('/api/admin/payments', (req, res) => {
  res.json({ success: true, payments: billingDb.payments.slice(0, 50) });
});
app.get('/api/admin/payments', (req, res) => {
  res.json({ success: true, payments: billingDb.payments.slice(0, 50) });
});

app.get('/api/admin/users', (req, res) => {
  const phonesById = {};
  if (billingDb.phones) {
    for (const [ph, uid] of Object.entries(billingDb.phones)) {
      phonesById[uid] = ph;
    }
  }
  for (const [ph, uid] of phoneToIdMap.entries()) {
    phonesById[uid] = ph;
  }

  const now = Date.now();
  const list = Object.values(billingDb.users || {}).map(u => {
    const msLeft = Math.max(0, (u.expiresAt || 0) - now);
    const daysLeft = Math.ceil(msLeft / (24 * 60 * 60 * 1000));
    const hasMinutes = u.unlimited || (Number(u.minutesLeft || 0) > 0);
    const isPaid = Number(u.totalPaidEtb || 0) > 0;
    const isActive = (msLeft > 0) && hasMinutes;
    return {
      userId: u.userId,
      phone: phonesById[u.userId] || '-',
      planName: u.planName || 'Free',
      isPaid,
      isActive,
      daysLeft,
      minutesLeft: u.unlimited ? 'Unlimited' : Math.round(Number(u.minutesLeft || 0)),
      totalPaidEtb: Number(u.totalPaidEtb || 0)
    };
  });

  // የከፈሉ እና ንቁ የሆኑትን ከላይ ያስቀምጣል
  list.sort((a, b) => (b.isPaid - a.isPaid) || (b.daysLeft - a.daysLeft));
  res.json({ success: true, users: list });
});

app.post('/api/admin/toggle-user', (req, res) => {
  const { userId, action, amountEtb } = req.body;
  const cleanId = String(userId || '').trim();
  if (!cleanId) return res.json({ success: false });

  getUserSubscription(cleanId);
  const acc = billingDb.users[cleanId];

  if (action === 'block') {
    acc.expiresAt = 0;
    acc.minutesLeft = 0;
    acc.unlimited = false;
    acc.planName = 'Blocked by Admin';
  } else if (action === 'activate') {
    const amt = Number(amountEtb || 100);
    acc.expiresAt = Date.now() + (30 * 24 * 60 * 60 * 1000);
    acc.totalPaidEtb = (acc.totalPaidEtb || 0) + amt;
    if (amt === 30) { acc.planName = 'Voice Only (30 ETB)'; acc.allowVideo = false; acc.unlimited = false; acc.minutesLeft = 800; }
    else if (amt === 60) { acc.planName = 'Voice + Video (60 ETB)'; acc.allowVideo = true; acc.unlimited = false; acc.minutesLeft = 800; }
    else { acc.planName = 'Unlimited All (100 ETB)'; acc.allowVideo = true; acc.unlimited = true; acc.minutesLeft = 999999; }
  }

  saveBillingDb();
  const updatedSub = getUserSubscription(cleanId);
  io.to(cleanId).emit('subscription-updated', updatedSub);
  res.json({ success: true });
});

app.post('/api/admin/approve-payment', (req, res) => {
  const { paymentId } = req.body;
  const pay = billingDb.payments.find(p => p.id === paymentId);
  if (!pay || pay.status === 'Approved') {
    return res.json({ success: false, message: 'አልተገኘም ወይም ቀድሞ ጸድቋል' });
  }

  pay.status = 'Approved';
  getUserSubscription(pay.userId);
  const acc = billingDb.users[pay.userId];
  const baseTime = Math.max(Date.now(), acc.expiresAt || 0);

  acc.expiresAt = baseTime + (30 * 24 * 60 * 60 * 1000);
  acc.totalPaidEtb = (acc.totalPaidEtb || 0) + pay.amountEtb;

  if (pay.amountEtb === 30) {
    acc.planName = 'Voice Only (30 ETB)';
    acc.allowVideo = false;
    acc.unlimited = false;
    acc.minutesLeft = 800;
  } else if (pay.amountEtb === 60) {
    acc.planName = 'Voice + Video (60 ETB)';
    acc.allowVideo = true;
    acc.unlimited = false;
    acc.minutesLeft = 800;
  } else if (pay.amountEtb === 100) {
    acc.planName = 'Unlimited All (100 ETB)';
    acc.allowVideo = true;
    acc.unlimited = true;
    acc.minutesLeft = 999999;
  }

  saveBillingDb();
  const updatedSub = getUserSubscription(pay.userId);
  io.to(pay.userId).emit('subscription-updated', updatedSub);
  res.json({ success: true, ...updatedSub });
});

const activeCallTimers = new Map();
function stopCallBillingTimer(callerId) {
  const clean = String(callerId || '').trim();
  if (activeCallTimers.has(clean)) {
    clearInterval(activeCallTimers.get(clean));
    activeCallTimers.delete(clean);
  }
}
app.post('/api/admin/approve-payment', (req, res) => {
  const { paymentId } = req.body;
  const pay = billingDb.payments.find(p => p.id === paymentId);
  if (!pay || pay.status === 'Approved') {
    return res.json({ success: false, message: 'አልተገኘም ወይም ቀድሞ ጸድቋል' });
  }

  pay.status = 'Approved';
  getUserSubscription(pay.userId);
  const acc = billingDb.users[pay.userId];
  const baseTime = Math.max(Date.now(), acc.expiresAt || 0);

  acc.expiresAt = baseTime + (30 * 24 * 60 * 60 * 1000);
  acc.totalPaidEtb = (acc.totalPaidEtb || 0) + pay.amountEtb;

  if (pay.amountEtb === 30) {
    acc.planName = 'Voice Only (30 ETB)';
    acc.allowVideo = false;
    acc.unlimited = false;
    acc.minutesLeft = 800;
  } else if (pay.amountEtb === 60) {
    acc.planName = 'Voice + Video (60 ETB)';
    acc.allowVideo = true;
    acc.unlimited = false;
    acc.minutesLeft = 800;
  } else if (pay.amountEtb === 100) {
    acc.planName = 'Unlimited All (100 ETB)';
    acc.allowVideo = true;
    acc.unlimited = true;
    acc.minutesLeft = 999999;
  }

    saveBillingDb();
  const updatedSub = getUserSubscription(pay.userId);
  io.to(pay.userId).emit('subscription-updated', updatedSub);
  res.json({ success: true, ...updatedSub });
});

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

    const clientIp = socket.handshake.headers['x-forwarded-for'] || socket.handshake.address || '';
    const sub = getUserSubscription(cleanId, clientIp);
    socket.emit('subscription-updated', sub);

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

    const sub = getUserSubscription(cleanFrom);
    if (!sub.active) {
      socket.emit('subscription-expired', {
        message: '⚠️ የወርሃዊ ፓኬጅዎ (ወይም የ 800 ደቂቃ ገደብዎ) አልቋል! ለመቀጠል አዲስ ፓኬጅ ይሙሉ።'
      });
      return;
    }
    if (isVideo && !sub.allowVideo) {
      socket.emit('subscription-expired', {
        message: '⚠️ የ 30 ብር ፓኬጅ ለድምፅ ጥሪ ብቻ ነው! የቪዲዮ ጥሪ ለመጠቀም የ 60 ብር ወይም 100 ብር ፓኬጅ ይሙሉ።'
      });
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

    stopCallBillingTimer(callerId);
    const sub = getUserSubscription(callerId);
    // 100 ብር (Unlimited) ከሆነ ምንም ደቂቃ አይቀንስም!
    if (sub.unlimited) return;

    // 30 ብር / 60 ብር (800 ደቂቃ ገደብ) ከሆነ በየ 6 ሰከንዱ 0.1 ደቂቃ ይቀንሳል
    const timer = setInterval(() => {
      const acc = billingDb.users[callerId];
      if (!acc || acc.unlimited) {
        stopCallBillingTimer(callerId);
        return;
      }
      acc.minutesLeft = Math.max(0, parseFloat(((acc.minutesLeft || 0) - 0.1).toFixed(2)));
      saveBillingDb();
      const curSub = getUserSubscription(callerId);
      io.to(callerId).emit('subscription-updated', curSub);

      if (acc.minutesLeft <= 0) {
        stopCallBillingTimer(callerId);
        io.to(callerId).emit('call-ended');
        io.to(receiverId).emit('call-ended');
        io.to(callerId).emit('subscription-expired', {
          message: '⚠️ የ 800 ደቂቃ ገደብዎ ስላለቀ ጥሪው ተቋርጧል! ያለገደብ ለመጠቀም የ 100 ብር ፓኬጅ ይሙሉ።'
        });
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
