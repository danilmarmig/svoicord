const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

function randomInviteCode(length = 8) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

function makeIconText(name) {
  const clean = String(name || 'СБ').trim();
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    return (words[0][0] + words[1][0]).toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase() || 'СБ';
}

function createDatabase(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'cord.db');
  const db = new DatabaseSync(dbPath);

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      avatar_color TEXT NOT NULL,
      avatar_url TEXT,
      status TEXT NOT NULL DEFAULT 'online',
      role TEXT NOT NULL DEFAULT 'member',
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS guilds (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      icon_text TEXT NOT NULL,
      invite_code TEXT UNIQUE NOT NULL,
      owner_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS guild_members (
      guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL DEFAULT 'member',
      joined_at INTEGER NOT NULL,
      PRIMARY KEY (guild_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS channels (
      id TEXT PRIMARY KEY,
      guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('text', 'voice')),
      topic TEXT NOT NULL DEFAULT '',
      position INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      content TEXT NOT NULL DEFAULT '',
      reply_to_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
      attachments_json TEXT NOT NULL DEFAULT '[]',
      edited_at INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reactions (
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      emoji TEXT NOT NULL,
      PRIMARY KEY (message_id, user_id, emoji)
    );

    CREATE INDEX IF NOT EXISTS idx_messages_channel_created
      ON messages(channel_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_channels_guild_pos
      ON channels(guild_id, type, position);
    CREATE INDEX IF NOT EXISTS idx_sessions_user
      ON sessions(user_id);
  `);

  const insertSettingIfMissing = db.prepare(
    'INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)'
  );
  insertSettingIfMissing.run('server_name', 'Своя База');
  insertSettingIfMissing.run('invite_required', '0');
  insertSettingIfMissing.run('invite_code', randomInviteCode(8));

  // Prepared statements
  const stmtGetSetting = db.prepare('SELECT value FROM settings WHERE key = ?');
  const stmtSetSetting = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  const stmtCountUsers = db.prepare('SELECT COUNT(*) AS cnt FROM users');
  const stmtGetUserById = db.prepare(
    'SELECT id, username, display_name, avatar_color, avatar_url, status, role, created_at FROM users WHERE id = ?'
  );
  const stmtGetUserAuthByUsername = db.prepare(
    'SELECT id, username, display_name, password_hash, avatar_color, avatar_url, status, role, created_at FROM users WHERE lower(username) = lower(?)'
  );
  const stmtInsertUser = db.prepare(`
    INSERT INTO users (id, username, display_name, password_hash, avatar_color, avatar_url, status, role, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtUpdateUser = db.prepare(`
    UPDATE users
    SET display_name = ?, status = ?, avatar_color = ?, avatar_url = ?
    WHERE id = ?
  `);

  const stmtInsertSession = db.prepare(
    'INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)'
  );
  const stmtGetSessionUser = db.prepare(`
    SELECT u.id, u.username, u.display_name, u.avatar_color, u.avatar_url, u.status, u.role, u.created_at
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token = ?
  `);
  const stmtDeleteSession = db.prepare('DELETE FROM sessions WHERE token = ?');

  const stmtCountGuilds = db.prepare('SELECT COUNT(*) AS cnt FROM guilds');
  const stmtInsertGuild = db.prepare(`
    INSERT INTO guilds (id, name, icon_text, invite_code, owner_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const stmtGetGuildById = db.prepare('SELECT * FROM guilds WHERE id = ?');
  const stmtGetGuildByInvite = db.prepare('SELECT * FROM guilds WHERE upper(invite_code) = upper(?)');
  const stmtGetFirstGuild = db.prepare('SELECT * FROM guilds ORDER BY created_at ASC LIMIT 1');
  const stmtGetUserGuilds = db.prepare(`
    SELECT g.*, gm.role AS member_role
    FROM guilds g
    JOIN guild_members gm ON gm.guild_id = g.id
    WHERE gm.user_id = ?
    ORDER BY g.created_at ASC
  `);

  const stmtInsertGuildMember = db.prepare(`
    INSERT OR IGNORE INTO guild_members (guild_id, user_id, role, joined_at)
    VALUES (?, ?, ?, ?)
  `);
  const stmtGetGuildMember = db.prepare(
    'SELECT * FROM guild_members WHERE guild_id = ? AND user_id = ?'
  );
  const stmtGetGuildMembers = db.prepare(`
    SELECT u.id, u.username, u.display_name, u.avatar_color, u.avatar_url, u.status, u.role, gm.role AS guild_role, gm.joined_at
    FROM guild_members gm
    JOIN users u ON u.id = gm.user_id
    WHERE gm.guild_id = ?
    ORDER BY CASE WHEN u.role = 'admin' THEN 0 ELSE 1 END, lower(u.display_name) ASC
  `);
  const stmtGetGuildMemberIds = db.prepare(
    'SELECT user_id FROM guild_members WHERE guild_id = ?'
  );

  const stmtInsertChannel = db.prepare(`
    INSERT INTO channels (id, guild_id, name, type, topic, position, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtGetChannelsByGuild = db.prepare(
    'SELECT * FROM channels WHERE guild_id = ? ORDER BY type ASC, position ASC, created_at ASC'
  );
  const stmtGetChannelById = db.prepare('SELECT * FROM channels WHERE id = ?');
  const stmtGetMaxChannelPos = db.prepare(
    'SELECT COALESCE(MAX(position), -1) AS max_pos FROM channels WHERE guild_id = ? AND type = ?'
  );
  const stmtDeleteChannel = db.prepare('DELETE FROM channels WHERE id = ?');

  const stmtInsertMessage = db.prepare(`
    INSERT INTO messages (id, channel_id, user_id, content, reply_to_id, attachments_json, edited_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
  `);
  const stmtGetMessageRaw = db.prepare('SELECT * FROM messages WHERE id = ?');
  const stmtUpdateMessage = db.prepare(
    'UPDATE messages SET content = ?, edited_at = ? WHERE id = ?'
  );
  const stmtDeleteMessage = db.prepare('DELETE FROM messages WHERE id = ?');
  const stmtGetMessagesByChannel = db.prepare(`
    SELECT m.*,
           u.username AS author_username,
           u.display_name AS author_display_name,
           u.avatar_color AS author_avatar_color,
           u.avatar_url AS author_avatar_url,
           u.role AS author_role,
           rm.content AS reply_content,
           ru.display_name AS reply_author_name
    FROM messages m
    JOIN users u ON u.id = m.user_id
    LEFT JOIN messages rm ON rm.id = m.reply_to_id
    LEFT JOIN users ru ON ru.id = rm.user_id
    WHERE m.channel_id = ?
    ORDER BY m.created_at DESC
    LIMIT ?
  `);
  const stmtGetMessagesBefore = db.prepare(`
    SELECT m.*,
           u.username AS author_username,
           u.display_name AS author_display_name,
           u.avatar_color AS author_avatar_color,
           u.avatar_url AS author_avatar_url,
           u.role AS author_role,
           rm.content AS reply_content,
           ru.display_name AS reply_author_name
    FROM messages m
    JOIN users u ON u.id = m.user_id
    LEFT JOIN messages rm ON rm.id = m.reply_to_id
    LEFT JOIN users ru ON ru.id = rm.user_id
    WHERE m.channel_id = ? AND m.created_at < ?
    ORDER BY m.created_at DESC
    LIMIT ?
  `);
  const stmtGetMessageWithAuthor = db.prepare(`
    SELECT m.*,
           u.username AS author_username,
           u.display_name AS author_display_name,
           u.avatar_color AS author_avatar_color,
           u.avatar_url AS author_avatar_url,
           u.role AS author_role,
           rm.content AS reply_content,
           ru.display_name AS reply_author_name
    FROM messages m
    JOIN users u ON u.id = m.user_id
    LEFT JOIN messages rm ON rm.id = m.reply_to_id
    LEFT JOIN users ru ON ru.id = rm.user_id
    WHERE m.id = ?
  `);

  const stmtGetReaction = db.prepare(
    'SELECT 1 FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?'
  );
  const stmtInsertReaction = db.prepare(
    'INSERT INTO reactions (message_id, user_id, emoji) VALUES (?, ?, ?)'
  );
  const stmtDeleteReaction = db.prepare(
    'DELETE FROM reactions WHERE message_id = ? AND user_id = ? AND emoji = ?'
  );
  const stmtGetReactionsForMessage = db.prepare(
    'SELECT emoji, user_id FROM reactions WHERE message_id = ?'
  );

  function getSetting(key) {
    const row = stmtGetSetting.get(key);
    return row ? row.value : null;
  }

  function setSetting(key, value) {
    stmtSetSetting.run(key, String(value));
  }

  function getPublicServerInfo() {
    return {
      serverName: getSetting('server_name') || 'Своя База',
      inviteRequired: getSetting('invite_required') === '1',
      hasUsers: Number(stmtCountUsers.get().cnt) > 0,
    };
  }

  function getAdminSettings() {
    return {
      serverName: getSetting('server_name') || 'Своя База',
      inviteRequired: getSetting('invite_required') === '1',
      inviteCode: getSetting('invite_code') || '',
    };
  }

  function formatUser(row) {
    if (!row) return null;
    return {
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      avatarColor: row.avatar_color,
      avatarUrl: row.avatar_url || null,
      status: row.status || 'online',
      role: row.role || 'member',
      createdAt: Number(row.created_at),
    };
  }

  function createDefaultGuild(ownerId) {
    const now = Date.now();
    const guildId = crypto.randomUUID();
    const serverName = getSetting('server_name') || 'Главная база';
    const inviteCode = randomInviteCode(8);
    stmtInsertGuild.run(guildId, serverName, makeIconText(serverName), inviteCode, ownerId, now);
    stmtInsertGuildMember.run(guildId, ownerId, 'owner', now);

    const defaults = [
      { name: 'общий', type: 'text', topic: 'Главный чат для общения', pos: 0 },
      { name: 'мемы', type: 'text', topic: 'Картинки, клипы и смешные ссылки', pos: 1 },
      { name: 'игры', type: 'text', topic: 'Во что катаем сегодня?', pos: 2 },
      { name: 'Голосовая 1', type: 'voice', topic: '', pos: 0 },
      { name: 'Игровая', type: 'voice', topic: '', pos: 1 },
      { name: 'АФК', type: 'voice', topic: '', pos: 2 },
    ];
    for (const ch of defaults) {
      stmtInsertChannel.run(crypto.randomUUID(), guildId, ch.name, ch.type, ch.topic, ch.pos, now);
    }

    // Welcome message in #общий
    const general = stmtGetChannelsByGuild.all(guildId).find((c) => c.name === 'общий');
    if (general) {
      stmtInsertMessage.run(
        crypto.randomUUID(),
        general.id,
        ownerId,
        'Добро пожаловать в **Свой Discord**! Отправьте друзьям код приглашения или ссылку на сервер, чтобы общаться в чате и голосовых каналах.',
        null,
        '[]',
        now
      );
    }
    return stmtGetGuildById.get(guildId);
  }

  function createUser({ username, displayName, passwordHash, avatarColor }) {
    const now = Date.now();
    const userCount = Number(stmtCountUsers.get().cnt);
    const role = userCount === 0 ? 'admin' : 'member';
    const id = crypto.randomUUID();

    db.exec('BEGIN');
    try {
      stmtInsertUser.run(
        id,
        username,
        displayName,
        passwordHash,
        avatarColor,
        null,
        'online',
        role,
        now
      );

      const guildCount = Number(stmtCountGuilds.get().cnt);
      if (guildCount === 0) {
        createDefaultGuild(id);
      } else {
        const firstGuild = stmtGetFirstGuild.get();
        if (firstGuild) {
          stmtInsertGuildMember.run(firstGuild.id, id, role === 'admin' ? 'owner' : 'member', now);
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    return formatUser(stmtGetUserById.get(id));
  }

  function createSession(userId) {
    const token = crypto.randomBytes(32).toString('hex');
    stmtInsertSession.run(token, userId, Date.now());
    return token;
  }

  function getUserBySession(token) {
    if (!token) return null;
    return formatUser(stmtGetSessionUser.get(token));
  }

  function deleteSession(token) {
    stmtDeleteSession.run(token);
  }

  function updateUserProfile(userId, { displayName, status, avatarColor, avatarUrl }) {
    const existing = stmtGetUserById.get(userId);
    if (!existing) return null;
    const nextDisplay = displayName !== undefined ? displayName : existing.display_name;
    const nextStatus = status !== undefined ? status : existing.status;
    const nextColor = avatarColor !== undefined ? avatarColor : existing.avatar_color;
    const nextAvatar = avatarUrl !== undefined ? avatarUrl : existing.avatar_url;
    stmtUpdateUser.run(nextDisplay, nextStatus, nextColor, nextAvatar, userId);
    return formatUser(stmtGetUserById.get(userId));
  }

  function createGuild({ name, ownerId }) {
    const now = Date.now();
    const id = crypto.randomUUID();
    const inviteCode = randomInviteCode(8);
    db.exec('BEGIN');
    try {
      stmtInsertGuild.run(id, name, makeIconText(name), inviteCode, ownerId, now);
      stmtInsertGuildMember.run(id, ownerId, 'owner', now);
      stmtInsertChannel.run(crypto.randomUUID(), id, 'общий', 'text', 'Текстовый чат', 0, now);
      stmtInsertChannel.run(crypto.randomUUID(), id, 'Голосовая', 'voice', '', 0, now);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return formatGuild(stmtGetGuildById.get(id), 'owner');
  }

  function formatGuild(g, memberRole = 'member') {
    if (!g) return null;
    const channels = stmtGetChannelsByGuild.all(g.id).map((c) => ({
      id: c.id,
      guildId: c.guild_id,
      name: c.name,
      type: c.type,
      topic: c.topic || '',
      position: Number(c.position),
      createdAt: Number(c.created_at),
    }));
    return {
      id: g.id,
      name: g.name,
      iconText: g.icon_text,
      inviteCode: g.invite_code,
      ownerId: g.owner_id,
      memberRole,
      createdAt: Number(g.created_at),
      channels,
    };
  }

  function getUserGuilds(userId) {
    return stmtGetUserGuilds.all(userId).map((g) => formatGuild(g, g.member_role));
  }

  function joinGuildByInvite(inviteCode, userId) {
    const guild = stmtGetGuildByInvite.get(inviteCode);
    if (!guild) return null;
    stmtInsertGuildMember.run(guild.id, userId, 'member', Date.now());
    const member = stmtGetGuildMember.get(guild.id, userId);
    return formatGuild(guild, member ? member.role : 'member');
  }

  function isGuildMember(guildId, userId) {
    return Boolean(stmtGetGuildMember.get(guildId, userId));
  }

  function getGuildMember(guildId, userId) {
    return stmtGetGuildMember.get(guildId, userId) || null;
  }

  function getGuildMembers(guildId) {
    return stmtGetGuildMembers.all(guildId).map((m) => ({
      id: m.id,
      username: m.username,
      displayName: m.display_name,
      avatarColor: m.avatar_color,
      avatarUrl: m.avatar_url || null,
      status: m.status || 'online',
      role: m.role || 'member',
      guildRole: m.guild_role || 'member',
      joinedAt: Number(m.joined_at),
    }));
  }

  function getGuildMemberIds(guildId) {
    return stmtGetGuildMemberIds.all(guildId).map((r) => r.user_id);
  }

  function createChannel({ guildId, name, type, topic = '' }) {
    const maxPos = Number(stmtGetMaxChannelPos.get(guildId, type).max_pos);
    const id = crypto.randomUUID();
    const now = Date.now();
    stmtInsertChannel.run(id, guildId, name, type, topic, maxPos + 1, now);
    const c = stmtGetChannelById.get(id);
    return {
      id: c.id,
      guildId: c.guild_id,
      name: c.name,
      type: c.type,
      topic: c.topic || '',
      position: Number(c.position),
      createdAt: Number(c.created_at),
    };
  }

  function getChannelById(channelId) {
    const c = stmtGetChannelById.get(channelId);
    if (!c) return null;
    return {
      id: c.id,
      guildId: c.guild_id,
      name: c.name,
      type: c.type,
      topic: c.topic || '',
      position: Number(c.position),
      createdAt: Number(c.created_at),
    };
  }

  function deleteChannel(channelId) {
    stmtDeleteChannel.run(channelId);
  }

  function getReactionsGrouped(messageId) {
    const rows = stmtGetReactionsForMessage.all(messageId);
    const map = new Map();
    for (const r of rows) {
      if (!map.has(r.emoji)) map.set(r.emoji, []);
      map.get(r.emoji).push(r.user_id);
    }
    return Array.from(map.entries()).map(([emoji, userIds]) => ({
      emoji,
      userIds,
      count: userIds.length,
    }));
  }

  function formatMessage(row) {
    if (!row) return null;
    let attachments = [];
    try {
      attachments = JSON.parse(row.attachments_json || '[]');
    } catch {
      attachments = [];
    }
    return {
      id: row.id,
      channelId: row.channel_id,
      userId: row.user_id,
      content: row.content || '',
      replyToId: row.reply_to_id || null,
      replyPreview: row.reply_to_id
        ? {
            id: row.reply_to_id,
            authorName: row.reply_author_name || 'Пользователь',
            content: row.reply_content || '[вложение]',
          }
        : null,
      attachments,
      editedAt: row.edited_at ? Number(row.edited_at) : null,
      createdAt: Number(row.created_at),
      author: {
        id: row.user_id,
        username: row.author_username,
        displayName: row.author_display_name,
        avatarColor: row.author_avatar_color,
        avatarUrl: row.author_avatar_url || null,
        role: row.author_role,
      },
      reactions: getReactionsGrouped(row.id),
    };
  }

  function createMessage({ channelId, userId, content, replyToId = null, attachments = [] }) {
    const id = crypto.randomUUID();
    const now = Date.now();
    stmtInsertMessage.run(
      id,
      channelId,
      userId,
      content || '',
      replyToId || null,
      JSON.stringify(attachments || []),
      now
    );
    return formatMessage(stmtGetMessageWithAuthor.get(id));
  }

  function getChannelMessages(channelId, { limit = 50, before = null } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
    const rows = before
      ? stmtGetMessagesBefore.all(channelId, Number(before), safeLimit)
      : stmtGetMessagesByChannel.all(channelId, safeLimit);
    return rows.reverse().map(formatMessage);
  }

  function getMessageRaw(messageId) {
    return stmtGetMessageRaw.get(messageId) || null;
  }

  function updateMessageContent(messageId, content) {
    stmtUpdateMessage.run(content, Date.now(), messageId);
    return formatMessage(stmtGetMessageWithAuthor.get(messageId));
  }

  function deleteMessage(messageId) {
    stmtDeleteMessage.run(messageId);
  }

  function toggleReaction(messageId, userId, emoji) {
    const exists = stmtGetReaction.get(messageId, userId, emoji);
    if (exists) {
      stmtDeleteReaction.run(messageId, userId, emoji);
    } else {
      stmtInsertReaction.run(messageId, userId, emoji);
    }
    return getReactionsGrouped(messageId);
  }

  return {
    db,
    randomInviteCode,
    getSetting,
    setSetting,
    getPublicServerInfo,
    getAdminSettings,
    countUsers: () => Number(stmtCountUsers.get().cnt),
    getUserById: (id) => formatUser(stmtGetUserById.get(id)),
    getUserAuthByUsername: (username) => stmtGetUserAuthByUsername.get(username) || null,
    createUser,
    createSession,
    getUserBySession,
    deleteSession,
    updateUserProfile,
    createGuild,
    getGuildById: (id) => formatGuild(stmtGetGuildById.get(id)),
    getUserGuilds,
    joinGuildByInvite,
    isGuildMember,
    getGuildMember,
    getGuildMembers,
    getGuildMemberIds,
    createChannel,
    getChannelById,
    deleteChannel,
    createMessage,
    getChannelMessages,
    getMessageRaw,
    updateMessageContent,
    deleteMessage,
    toggleReaction,
    close: () => db.close(),
  };
}

module.exports = { createDatabase, randomInviteCode };
