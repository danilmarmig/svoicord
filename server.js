const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const { WebSocketServer } = require('ws');
const { createDatabase, randomInviteCode } = require('./db');

const AVATAR_COLORS = [
  '#5865f2',
  '#23a55a',
  '#f0b232',
  '#eb459e',
  '#00a8fc',
  '#f23f43',
  '#8b5cf6',
  '#10b981',
];

const SAFE_INLINE_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.mp4',
  '.webm',
  '.mp3',
  '.ogg',
  '.wav',
]);

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

function sanitizeExt(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : '';
}

function getIceServers() {
  const iceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ];
  if (process.env.TURN_URL) {
    const turn = { urls: process.env.TURN_URL };
    if (process.env.TURN_USERNAME) turn.username = process.env.TURN_USERNAME;
    if (process.env.TURN_CREDENTIAL) turn.credential = process.env.TURN_CREDENTIAL;
    iceServers.push(turn);
  }
  return iceServers;
}

function createApp({
  dataDir = process.env.DATA_DIR || path.join(__dirname, 'data'),
  port = Number(process.env.PORT) || 3000,
} = {}) {
  const uploadsDir = path.join(dataDir, 'uploads');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(uploadsDir, { recursive: true });

  const db = createDatabase(dataDir);
  const app = express();
  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  app.use(express.json({ limit: '2mb' }));

  // Serve uploaded files safely (prevent stored XSS via SVG/HTML/JS)
  app.use(
    '/uploads',
    (req, res, next) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      const ext = path.extname(req.path || '').toLowerCase();
      if (!SAFE_INLINE_EXTS.has(ext)) {
        res.setHeader('Content-Disposition', 'attachment');
      }
      next();
    },
    express.static(uploadsDir, {
      fallthrough: true,
      maxAge: '7d',
    })
  );

  // Serve static frontend
  app.use(express.static(path.join(__dirname, 'public')));

  const storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadsDir),
    filename: (_req, file, cb) => {
      const ext = sanitizeExt(file.originalname);
      cb(null, `${crypto.randomUUID()}${ext}`);
    },
  });

  const upload = multer({
    storage,
    limits: { fileSize: 25 * 1024 * 1024 },
  });

  // Runtime state for WebSockets, presence, and voice channels
  const userSockets = new Map(); // userId -> Set<ws>
  const peerSockets = new Map(); // peerId -> ws
  const voiceRooms = new Map(); // channelId -> Map<peerId, peerState>
  const peerVoiceChannel = new Map(); // peerId -> channelId

  function getOnlineUserIds() {
    const ids = [];
    for (const [uid, set] of userSockets.entries()) {
      if (set.size > 0) ids.push(uid);
    }
    return ids;
  }

  function serializeVoiceRooms() {
    const out = {};
    for (const [channelId, peersMap] of voiceRooms.entries()) {
      if (peersMap.size > 0) {
        out[channelId] = Array.from(peersMap.values());
      }
    }
    return out;
  }

  function sendJson(ws, payload) {
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify(payload));
    }
  }

  function broadcastToUsers(userIds, payload, excludePeerId = null) {
    const msg = JSON.stringify(payload);
    for (const uid of userIds) {
      const sockets = userSockets.get(uid);
      if (!sockets) continue;
      for (const client of sockets) {
        if (client.readyState === 1 && client.peerId !== excludePeerId) {
          client.send(msg);
        }
      }
    }
  }

  function broadcastToAll(payload, excludePeerId = null) {
    const msg = JSON.stringify(payload);
    for (const client of wss.clients) {
      if (client.readyState === 1 && client.userId && client.peerId !== excludePeerId) {
        client.send(msg);
      }
    }
  }

  function broadcastGuild(guildId, payload, excludePeerId = null) {
    const memberIds = db.getGuildMemberIds(guildId);
    broadcastToUsers(memberIds, payload, excludePeerId);
  }

  function removePeerFromVoice(peerId) {
    const channelId = peerVoiceChannel.get(peerId);
    if (!channelId) return null;
    peerVoiceChannel.delete(peerId);

    const room = voiceRooms.get(channelId);
    if (room) {
      room.delete(peerId);
      for (const otherPeer of room.values()) {
        const targetWs = peerSockets.get(otherPeer.peerId);
        sendJson(targetWs, {
          type: 'voice_peer_left',
          channelId,
          peerId,
        });
      }
      if (room.size === 0) {
        voiceRooms.delete(channelId);
      }
    }

    const ch = db.getChannelById(channelId);
    if (ch) {
      broadcastGuild(ch.guildId, {
        type: 'voice_state_sync',
        voiceRooms: serializeVoiceRooms(),
      });
    } else {
      broadcastToAll({
        type: 'voice_state_sync',
        voiceRooms: serializeVoiceRooms(),
      });
    }
    return channelId;
  }

  // Auth middleware
  function requireAuth(req, res, next) {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const user = db.getUserBySession(token);
    if (!user) {
      return res.status(401).json({ error: 'Требуется авторизация' });
    }
    req.user = user;
    req.token = token;
    next();
  }

  function requireAdmin(req, res, next) {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Только администратор может выполнить это действие' });
    }
    next();
  }

  // --- Public & Auth Routes ---

  app.get('/api/server-info', (_req, res) => {
    res.json(db.getPublicServerInfo());
  });

  app.get('/api/rtc-config', requireAuth, (_req, res) => {
    res.json({ iceServers: getIceServers() });
  });

  app.post('/api/auth/register', async (req, res) => {
    try {
      const username = String(req.body.username || '').trim();
      const displayName = String(req.body.displayName || username).trim();
      const password = String(req.body.password || '');
      const inviteCode = String(req.body.inviteCode || '').trim();

      if (!/^[a-zA-Z0-9_.-]{2,24}$/.test(username)) {
        return res.status(400).json({
          error: 'Логин должен быть 2–24 символа (латиница, цифры, _ . -)',
        });
      }
      if (password.length < 4 || password.length > 100) {
        return res.status(400).json({ error: 'Пароль должен быть от 4 символов' });
      }
      if (!displayName || displayName.length > 32) {
        return res.status(400).json({ error: 'Имя должно быть от 1 до 32 символов' });
      }

      const existingCount = db.countUsers();
      const inviteRequired = db.getSetting('invite_required') === '1';
      if (existingCount > 0 && inviteRequired) {
        const expected = db.getSetting('invite_code') || '';
        if (!inviteCode || inviteCode.toUpperCase() !== expected.toUpperCase()) {
          return res.status(403).json({ error: 'Неверный код приглашения' });
        }
      }

      if (db.getUserAuthByUsername(username)) {
        return res.status(409).json({ error: 'Такой логин уже занят' });
      }

      const passwordHash = await bcrypt.hash(password, 10);
      const avatarColor = AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)];
      const user = db.createUser({ username, displayName, passwordHash, avatarColor });
      const token = db.createSession(user.id);

      broadcastToAll({
        type: 'member_joined',
        user,
      });

      res.status(201).json({ token, user });
    } catch (err) {
      console.error('Register error:', err);
      res.status(500).json({ error: 'Ошибка регистрации' });
    }
  });

  app.post('/api/auth/login', async (req, res) => {
    try {
      const username = String(req.body.username || '').trim();
      const password = String(req.body.password || '');
      const row = db.getUserAuthByUsername(username);
      if (!row) {
        return res.status(401).json({ error: 'Неверный логин или пароль' });
      }
      const ok = await bcrypt.compare(password, row.password_hash);
      if (!ok) {
        return res.status(401).json({ error: 'Неверный логин или пароль' });
      }
      const token = db.createSession(row.id);
      const user = db.getUserById(row.id);
      res.json({ token, user });
    } catch (err) {
      console.error('Login error:', err);
      res.status(500).json({ error: 'Ошибка входа' });
    }
  });

  app.post('/api/auth/logout', requireAuth, (req, res) => {
    db.deleteSession(req.token);
    res.json({ ok: true });
  });

  app.get('/api/auth/me', requireAuth, (req, res) => {
    const payload = { user: req.user };
    if (req.user.role === 'admin') {
      payload.adminSettings = db.getAdminSettings();
    }
    res.json(payload);
  });

  app.patch('/api/auth/me', requireAuth, (req, res) => {
    const updates = {};
    if (req.body.displayName !== undefined) {
      const dn = String(req.body.displayName).trim();
      if (!dn || dn.length > 32) {
        return res.status(400).json({ error: 'Имя должно быть от 1 до 32 символов' });
      }
      updates.displayName = dn;
    }
    if (req.body.status !== undefined) {
      const st = String(req.body.status);
      if (!['online', 'idle', 'dnd'].includes(st)) {
        return res.status(400).json({ error: 'Недопустимый статус' });
      }
      updates.status = st;
    }
    if (req.body.avatarColor !== undefined) {
      const col = String(req.body.avatarColor).trim();
      if (!/^#[0-9a-fA-F]{6}$/.test(col)) {
        return res.status(400).json({ error: 'Некорректный цвет' });
      }
      updates.avatarColor = col;
    }
    if (req.body.avatarUrl !== undefined) {
      const url = req.body.avatarUrl ? String(req.body.avatarUrl).trim() : null;
      if (url && !url.startsWith('/uploads/')) {
        return res.status(400).json({ error: 'Некорректный URL аватара' });
      }
      updates.avatarUrl = url;
    }

    const updated = db.updateUserProfile(req.user.id, updates);
    broadcastToAll({ type: 'user_updated', user: updated });
    res.json({ user: updated });
  });

  app.patch('/api/admin/settings', requireAuth, requireAdmin, (req, res) => {
    if (req.body.serverName !== undefined) {
      const name = String(req.body.serverName).trim();
      if (!name || name.length > 40) {
        return res.status(400).json({ error: 'Название сервера от 1 до 40 символов' });
      }
      db.setSetting('server_name', name);
    }
    if (req.body.inviteRequired !== undefined) {
      db.setSetting('invite_required', req.body.inviteRequired ? '1' : '0');
    }
    if (req.body.regenerateInvite) {
      db.setSetting('invite_code', randomInviteCode(8));
    }
    const adminSettings = db.getAdminSettings();
    broadcastToAll({
      type: 'server_info_updated',
      serverInfo: db.getPublicServerInfo(),
    });
    res.json({ adminSettings });
  });

  // --- Guilds & Channels ---

  app.get('/api/guilds', requireAuth, (req, res) => {
    const guilds = db.getUserGuilds(req.user.id);
    res.json({
      guilds,
      voiceRooms: serializeVoiceRooms(),
      onlineUserIds: getOnlineUserIds(),
    });
  });

  app.post('/api/guilds', requireAuth, (req, res) => {
    const name = String(req.body.name || '').trim();
    if (!name || name.length > 40) {
      return res.status(400).json({ error: 'Название сервера от 1 до 40 символов' });
    }
    const guild = db.createGuild({ name, ownerId: req.user.id });
    res.status(201).json({ guild });
  });

  app.post('/api/guilds/join', requireAuth, (req, res) => {
    const inviteCode = String(req.body.inviteCode || '').trim();
    if (!inviteCode) {
      return res.status(400).json({ error: 'Укажите код приглашения' });
    }
    const guild = db.joinGuildByInvite(inviteCode, req.user.id);
    if (!guild) {
      return res.status(404).json({ error: 'Сервер с таким кодом не найден' });
    }
    broadcastGuild(guild.id, { type: 'member_joined', guildId: guild.id, user: req.user });
    res.json({ guild });
  });

  app.get('/api/guilds/:guildId/members', requireAuth, (req, res) => {
    const { guildId } = req.params;
    if (!db.isGuildMember(guildId, req.user.id)) {
      return res.status(403).json({ error: 'Нет доступа к этому серверу' });
    }
    const onlineSet = new Set(getOnlineUserIds());
    const members = db.getGuildMembers(guildId).map((m) => ({
      ...m,
      online: onlineSet.has(m.id),
    }));
    res.json({ members });
  });

  app.post('/api/guilds/:guildId/channels', requireAuth, (req, res) => {
    const { guildId } = req.params;
    const member = db.getGuildMember(guildId, req.user.id);
    if (!member) {
      return res.status(403).json({ error: 'Нет доступа к серверу' });
    }
    if (req.user.role !== 'admin' && member.role !== 'owner') {
      return res.status(403).json({ error: 'Создавать каналы может администратор или владелец' });
    }

    const rawName = String(req.body.name || '').trim();
    const type = req.body.type === 'voice' ? 'voice' : 'text';
    const topic = String(req.body.topic || '').trim().slice(0, 120);
    const name =
      type === 'text'
        ? rawName.toLowerCase().replace(/\s+/g, '-').slice(0, 32)
        : rawName.slice(0, 32);

    if (!name) {
      return res.status(400).json({ error: 'Укажите название канала' });
    }

    const channel = db.createChannel({ guildId, name, type, topic });
    broadcastGuild(guildId, { type: 'channel_created', guildId, channel });
    res.status(201).json({ channel });
  });

  app.delete('/api/channels/:channelId', requireAuth, (req, res) => {
    const channel = db.getChannelById(req.params.channelId);
    if (!channel) {
      return res.status(404).json({ error: 'Канал не найден' });
    }
    const member = db.getGuildMember(channel.guildId, req.user.id);
    if (!member || (req.user.role !== 'admin' && member.role !== 'owner')) {
      return res.status(403).json({ error: 'Нет прав на удаление канала' });
    }

    // Kick peers out if voice channel deleted
    const room = voiceRooms.get(channel.id);
    if (room) {
      for (const peerId of Array.from(room.keys())) {
        removePeerFromVoice(peerId);
      }
    }

    db.deleteChannel(channel.id);
    broadcastGuild(channel.guildId, {
      type: 'channel_deleted',
      guildId: channel.guildId,
      channelId: channel.id,
    });
    res.json({ ok: true });
  });

  // --- Messages & Uploads ---

  app.get('/api/channels/:channelId/messages', requireAuth, (req, res) => {
    const channel = db.getChannelById(req.params.channelId);
    if (!channel) {
      return res.status(404).json({ error: 'Канал не найден' });
    }
    if (!db.isGuildMember(channel.guildId, req.user.id)) {
      return res.status(403).json({ error: 'Нет доступа к каналу' });
    }
    const limit = Number(req.query.limit) || 50;
    const before = req.query.before ? Number(req.query.before) : null;
    const messages = db.getChannelMessages(channel.id, { limit, before });
    res.json({ messages });
  });

  app.post('/api/channels/:channelId/messages', requireAuth, (req, res) => {
    const channel = db.getChannelById(req.params.channelId);
    if (!channel) {
      return res.status(404).json({ error: 'Канал не найден' });
    }
    if (!db.isGuildMember(channel.guildId, req.user.id)) {
      return res.status(403).json({ error: 'Нет доступа к каналу' });
    }

    const content = String(req.body.content || '').trim();
    const replyToId = req.body.replyToId ? String(req.body.replyToId) : null;
    const attachments = Array.isArray(req.body.attachments) ? req.body.attachments.slice(0, 8) : [];

    if (!content && attachments.length === 0) {
      return res.status(400).json({ error: 'Сообщение не может быть пустым' });
    }
    if (content.length > 4000) {
      return res.status(400).json({ error: 'Максимум 4000 символов' });
    }

    const safeAttachments = attachments
      .filter((a) => a && typeof a.url === 'string' && a.url.startsWith('/uploads/'))
      .map((a) => ({
        url: a.url,
        name: String(a.name || 'file').slice(0, 120),
        size: Number(a.size) || 0,
        mimeType: String(a.mimeType || 'application/octet-stream').slice(0, 80),
        isImage: Boolean(a.isImage),
      }));

    if (replyToId) {
      const target = db.getMessageRaw(replyToId);
      if (!target || target.channel_id !== channel.id) {
        return res.status(400).json({ error: 'Сообщение для ответа не найдено' });
      }
    }

    const message = db.createMessage({
      channelId: channel.id,
      userId: req.user.id,
      content,
      replyToId,
      attachments: safeAttachments,
    });

    broadcastGuild(channel.guildId, {
      type: 'message_create',
      guildId: channel.guildId,
      channelId: channel.id,
      message,
    });

    res.status(201).json({ message });
  });

  app.patch('/api/messages/:messageId', requireAuth, (req, res) => {
    const raw = db.getMessageRaw(req.params.messageId);
    if (!raw) {
      return res.status(404).json({ error: 'Сообщение не найдено' });
    }
    if (raw.user_id !== req.user.id) {
      return res.status(403).json({ error: 'Можно редактировать только свои сообщения' });
    }
    const content = String(req.body.content || '').trim();
    if (!content || content.length > 4000) {
      return res.status(400).json({ error: 'Некорректный текст сообщения' });
    }
    const channel = db.getChannelById(raw.channel_id);
    const updated = db.updateMessageContent(raw.id, content);
    if (channel) {
      broadcastGuild(channel.guildId, {
        type: 'message_update',
        channelId: channel.id,
        message: updated,
      });
    }
    res.json({ message: updated });
  });

  app.delete('/api/messages/:messageId', requireAuth, (req, res) => {
    const raw = db.getMessageRaw(req.params.messageId);
    if (!raw) {
      return res.status(404).json({ error: 'Сообщение не найдено' });
    }
    if (raw.user_id !== req.user.id && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Нет прав на удаление сообщения' });
    }
    const channel = db.getChannelById(raw.channel_id);
    db.deleteMessage(raw.id);
    if (channel) {
      broadcastGuild(channel.guildId, {
        type: 'message_delete',
        channelId: channel.id,
        messageId: raw.id,
      });
    }
    res.json({ ok: true });
  });

  app.post('/api/messages/:messageId/reactions', requireAuth, (req, res) => {
    const raw = db.getMessageRaw(req.params.messageId);
    if (!raw) {
      return res.status(404).json({ error: 'Сообщение не найдено' });
    }
    const channel = db.getChannelById(raw.channel_id);
    if (!channel || !db.isGuildMember(channel.guildId, req.user.id)) {
      return res.status(403).json({ error: 'Нет доступа' });
    }
    const emoji = String(req.body.emoji || '').trim();
    if (!emoji || emoji.length > 16) {
      return res.status(400).json({ error: 'Некорректный эмодзи' });
    }
    const reactions = db.toggleReaction(raw.id, req.user.id, emoji);
    broadcastGuild(channel.guildId, {
      type: 'reaction_update',
      channelId: channel.id,
      messageId: raw.id,
      reactions,
    });
    res.json({ reactions });
  });

  app.post('/api/upload', requireAuth, (req, res) => {
    upload.single('file')(req, res, (err) => {
      if (err) {
        return res.status(400).json({ error: err.message || 'Ошибка загрузки файла' });
      }
      if (!req.file) {
        return res.status(400).json({ error: 'Файл не передан' });
      }
      const ext = sanitizeExt(req.file.filename);
      const isImage = IMAGE_EXTS.has(ext);
      let originalName = req.file.originalname || 'file';
      try {
        // Fix latin1-decoded UTF-8 filenames in multer if needed
        const decoded = Buffer.from(originalName, 'latin1').toString('utf8');
        if (!decoded.includes('\uFFFD')) {
          originalName = decoded;
        }
      } catch {
        // keep original
      }
      res.status(201).json({
        url: `/uploads/${req.file.filename}`,
        name: originalName,
        size: req.file.size,
        mimeType: req.file.mimetype || 'application/octet-stream',
        isImage,
      });
    });
  });

  // Fallback to SPA index.html for unknown non-API routes
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/uploads/')) {
      return next();
    }
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  });

  // --- WebSocket Signaling & Presence ---

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.peerId = crypto.randomUUID();
    ws.userId = null;

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;

      if (msg.type === 'auth') {
        const user = db.getUserBySession(String(msg.token || ''));
        if (!user) {
          sendJson(ws, { type: 'auth_error', error: 'Сессия недействительна' });
          ws.close(4001, 'Unauthorized');
          return;
        }
        ws.userId = user.id;
        peerSockets.set(ws.peerId, ws);
        if (!userSockets.has(user.id)) userSockets.set(user.id, new Set());
        const wasOffline = userSockets.get(user.id).size === 0;
        userSockets.get(user.id).add(ws);

        sendJson(ws, {
          type: 'auth_ok',
          peerId: ws.peerId,
          user,
          onlineUserIds: getOnlineUserIds(),
          voiceRooms: serializeVoiceRooms(),
        });

        if (wasOffline) {
          broadcastToAll(
            {
              type: 'presence_update',
              userId: user.id,
              online: true,
            },
            ws.peerId
          );
        }
        return;
      }

      if (!ws.userId) return;

      if (msg.type === 'typing') {
        const channel = db.getChannelById(String(msg.channelId || ''));
        if (!channel || !db.isGuildMember(channel.guildId, ws.userId)) return;
        const user = db.getUserById(ws.userId);
        broadcastGuild(
          channel.guildId,
          {
            type: 'typing',
            channelId: channel.id,
            userId: ws.userId,
            displayName: user ? user.displayName : 'Кто-то',
          },
          ws.peerId
        );
        return;
      }

      if (msg.type === 'voice_join') {
        const channel = db.getChannelById(String(msg.channelId || ''));
        if (!channel || channel.type !== 'voice') return;
        if (!db.isGuildMember(channel.guildId, ws.userId)) return;

        // Leave previous voice room if any
        removePeerFromVoice(ws.peerId);

        const user = db.getUserById(ws.userId);
        if (!user) return;

        if (!voiceRooms.has(channel.id)) {
          voiceRooms.set(channel.id, new Map());
        }
        const room = voiceRooms.get(channel.id);
        const existingPeers = Array.from(room.values());

        const peerState = {
          peerId: ws.peerId,
          userId: user.id,
          username: user.username,
          displayName: user.displayName,
          avatarColor: user.avatarColor,
          avatarUrl: user.avatarUrl,
          muted: Boolean(msg.muted),
          deafened: Boolean(msg.deafened),
          cameraOn: Boolean(msg.cameraOn),
          screenOn: Boolean(msg.screenOn),
          speaking: false,
        };

        room.set(ws.peerId, peerState);
        peerVoiceChannel.set(ws.peerId, channel.id);

        // Confirm to joiner with current peer list
        sendJson(ws, {
          type: 'voice_joined',
          channelId: channel.id,
          guildId: channel.guildId,
          peers: existingPeers,
          selfPeer: peerState,
        });

        // Notify existing peers in that voice channel
        for (const other of existingPeers) {
          const otherWs = peerSockets.get(other.peerId);
          sendJson(otherWs, {
            type: 'voice_peer_joined',
            channelId: channel.id,
            peer: peerState,
          });
        }

        // Sync voice roster to whole guild
        broadcastGuild(channel.guildId, {
          type: 'voice_state_sync',
          voiceRooms: serializeVoiceRooms(),
        });
        return;
      }

      if (msg.type === 'voice_leave') {
        removePeerFromVoice(ws.peerId);
        return;
      }

      if (msg.type === 'voice_update') {
        const channelId = peerVoiceChannel.get(ws.peerId);
        if (!channelId) return;
        const room = voiceRooms.get(channelId);
        if (!room) return;
        const peer = room.get(ws.peerId);
        if (!peer) return;

        let onlySpeakingChanged = true;
        for (const key of ['muted', 'deafened', 'cameraOn', 'screenOn']) {
          if (msg[key] !== undefined && Boolean(msg[key]) !== peer[key]) {
            peer[key] = Boolean(msg[key]);
            onlySpeakingChanged = false;
          }
        }
        if (msg.speaking !== undefined) {
          peer.speaking = Boolean(msg.speaking) && !peer.muted;
        }

        const channel = db.getChannelById(channelId);
        if (!channel) return;

        if (onlySpeakingChanged && msg.speaking !== undefined) {
          broadcastGuild(channel.guildId, {
            type: 'voice_speaking',
            channelId,
            peerId: ws.peerId,
            userId: ws.userId,
            speaking: peer.speaking,
          });
        } else {
          broadcastGuild(channel.guildId, {
            type: 'voice_state_sync',
            voiceRooms: serializeVoiceRooms(),
          });
        }
        return;
      }

      if (msg.type === 'rtc_offer' || msg.type === 'rtc_answer' || msg.type === 'rtc_ice') {
        const targetPeerId = String(msg.targetPeerId || '');
        if (!targetPeerId) return;
        const myChan = peerVoiceChannel.get(ws.peerId);
        const targetChan = peerVoiceChannel.get(targetPeerId);
        if (!myChan || myChan !== targetChan) return;

        const targetWs = peerSockets.get(targetPeerId);
        if (!targetWs) return;

        sendJson(targetWs, {
          type: msg.type,
          fromPeerId: ws.peerId,
          fromUserId: ws.userId,
          channelId: myChan,
          sdp: msg.sdp,
          candidate: msg.candidate,
          mediaTag: msg.mediaTag,
        });
      }
    });

    ws.on('close', () => {
      peerSockets.delete(ws.peerId);
      removePeerFromVoice(ws.peerId);
      if (ws.userId && userSockets.has(ws.userId)) {
        const set = userSockets.get(ws.userId);
        set.delete(ws);
        if (set.size === 0) {
          userSockets.delete(ws.userId);
          broadcastToAll({
            type: 'presence_update',
            userId: ws.userId,
            online: false,
          });
        }
      }
    });
  });

  const heartbeatInterval = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000);
  heartbeatInterval.unref();

  function start(listenPort = port) {
    return new Promise((resolve) => {
      server.listen(listenPort, '0.0.0.0', () => {
        const addr = server.address();
        resolve({
          port: typeof addr === 'object' && addr ? addr.port : listenPort,
        });
      });
    });
  }

  function close() {
    clearInterval(heartbeatInterval);
    return new Promise((resolve) => {
      for (const client of wss.clients) {
        client.terminate();
      }
      wss.close(() => {
        server.close(() => {
          db.close();
          resolve();
        });
      });
    });
  }

  return { app, server, wss, db, start, close };
}

if (require.main === module) {
  const instance = createApp();
  instance.start().then(({ port }) => {
    console.log(`\n  SvoiCord запущен!`);
    console.log(`  Откройте в браузере: http://localhost:${port}`);
    console.log(`  Для доступа друзей по Tailscale / локальной сети используйте IP этого ПК и порт ${port}.\n`);
  });
}

module.exports = { createApp };
