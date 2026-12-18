(() => {
  const EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🔥', '🎉', '👀', '✅', '🚀', '💯', '🎮'];
  const QUICK_REACTIONS = ['👍', '😂', '🔥', '❤️'];

  const el = (id) => document.getElementById(id);

  const state = {
    serverInfo: { serverName: 'SvoiCord', inviteRequired: false, hasUsers: false },
    user: null,
    adminSettings: null,
    guilds: [],
    currentGuildId: null,
    currentChannelId: null,
    membersByGuild: new Map(),
    messagesByChannel: new Map(),
    hasMoreByChannel: new Map(),
    unreadChannels: new Set(),
    onlineUserIds: new Set(),
    voiceRooms: {}, // channelId -> [peer]
    typingUsers: new Map(), // channelId -> Map<userId, { displayName, timer }>
    replyTo: null,
    pendingAttachments: [],
    stageExpanded: true,
    expandedCardKey: null,
    editingMessageId: null,
    ws: null,
    wsRetryMs: 1000,
    wsReconnectTimer: null,
    lastTypingSent: 0,
    micTestStream: null,
    micTestTimer: null,
  };

  function showToast(text, type = 'info') {
    const box = document.createElement('div');
    box.className = `toast ${type}`;
    box.textContent = text;
    el('toast-container').appendChild(box);
    setTimeout(() => {
      box.remove();
    }, 4200);
  }

  const rtc = new window.SvoiRtc.VoiceManager({
    sendWs: (payload) => sendWs(payload),
    onStateChange: () => {
      renderChannels();
      renderVoicePanel();
      renderVoiceStage();
      renderUserBar();
    },
    onToast: showToast,
    audioSinkEl: el('rtc-audio-sink'),
  });

  function sendWs(payload) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(payload));
    }
  }

  // --- Helpers ---

  function getCurrentGuild() {
    return state.guilds.find((g) => g.id === state.currentGuildId) || null;
  }

  function getCurrentChannel() {
    const g = getCurrentGuild();
    if (!g) return null;
    return g.channels.find((c) => c.id === state.currentChannelId) || null;
  }

  function getChannelById(id) {
    for (const g of state.guilds) {
      const ch = g.channels.find((c) => c.id === id);
      if (ch) return ch;
    }
    return null;
  }

  function formatTime(ts) {
    const d = new Date(ts);
    const now = new Date();
    const hm = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    if (d.toDateString() === now.toDateString()) return `Сегодня, ${hm}`;
    return d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' }) + `, ${hm}`;
  }

  function formatBytes(bytes) {
    if (!bytes) return '';
    if (bytes < 1024) return `${bytes} Б`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
  }

  function setAvatarEl(node, user, sizeClass = '') {
    node.className = `avatar-circle ${sizeClass}`.trim();
    node.style.backgroundColor = user.avatarColor || '#5865f2';
    if (user.avatarUrl) {
      node.style.backgroundImage = `url("${user.avatarUrl}")`;
      node.textContent = '';
    } else {
      node.style.backgroundImage = '';
      node.textContent = (user.displayName || user.username || '?').slice(0, 1).toUpperCase();
    }
  }

  // --- Auth Flow ---

  async function init() {
    try {
      state.serverInfo = await window.SvoiApi.getServerInfo();
      el('auth-server-name').textContent = state.serverInfo.serverName || 'SvoiCord';
      updateAuthHints();
    } catch {
      // ignore
    }

    buildEmojiPicker();
    bindEvents();

    const token = window.SvoiApi.getToken();
    if (token) {
      try {
        await bootstrapApp();
        return;
      } catch {
        window.SvoiApi.setToken('');
      }
    }
    showAuthScreen();
  }

  function updateAuthHints() {
    const { inviteRequired, hasUsers } = state.serverInfo;
    el('reg-first-user-hint').classList.toggle('hidden', hasUsers);
    el('reg-invite-wrap').classList.toggle('hidden', !hasUsers || !inviteRequired);
    el('reg-invite-hint').textContent = inviteRequired ? '(обязательно)' : '';
  }

  function showAuthScreen() {
    el('auth-screen').classList.remove('hidden');
    el('app-shell').classList.add('hidden');
  }

  async function bootstrapApp() {
    const meData = await window.SvoiApi.getMe();
    state.user = meData.user;
    state.adminSettings = meData.adminSettings || null;

    try {
      const rtcCfg = await window.SvoiApi.getRtcConfig();
      rtc.setIceServers(rtcCfg.iceServers);
    } catch {}

    await loadGuilds();

    el('auth-screen').classList.add('hidden');
    el('app-shell').classList.remove('hidden');
    el('btn-admin-settings').classList.toggle('hidden', state.user.role !== 'admin');

    renderUserBar();
    connectWebSocket();
  }

  async function loadGuilds(preferGuildId = null) {
    const data = await window.SvoiApi.getGuilds();
    state.guilds = data.guilds || [];
    state.voiceRooms = data.voiceRooms || {};
    state.onlineUserIds = new Set(data.onlineUserIds || []);

    if (state.guilds.length > 0) {
      const targetGuild =
        state.guilds.find((g) => g.id === (preferGuildId || state.currentGuildId)) ||
        state.guilds[0];
      await selectGuild(targetGuild.id);
    } else {
      renderGuilds();
      renderChannels();
    }
  }

  async function selectGuild(guildId) {
    state.currentGuildId = guildId;
    const guild = getCurrentGuild();
    if (!guild) return;

    renderGuilds();
    el('current-guild-name').textContent = guild.name;

    const canManage =
      state.user.role === 'admin' || guild.memberRole === 'owner' || guild.ownerId === state.user.id;
    el('btn-add-text-channel').classList.toggle('hidden', !canManage);
    el('btn-add-voice-channel').classList.toggle('hidden', !canManage);

    const membersRes = await window.SvoiApi.getGuildMembers(guildId);
    state.membersByGuild.set(guildId, membersRes.members || []);
    renderMembers();

    const firstText = guild.channels.find((c) => c.type === 'text');
    const existingChan = guild.channels.find(
      (c) => c.id === state.currentChannelId && c.type === 'text'
    );
    if (existingChan) {
      await selectTextChannel(existingChan.id);
    } else if (firstText) {
      await selectTextChannel(firstText.id);
    } else {
      state.currentChannelId = null;
      renderChannels();
      renderMessages();
    }
  }

  async function selectTextChannel(channelId) {
    state.currentChannelId = channelId;
    state.unreadChannels.delete(channelId);
    state.replyTo = null;
    state.editingMessageId = null;
    renderComposerExtras();
    renderChannels();

    const ch = getCurrentChannel();
    el('current-channel-name').textContent = ch ? ch.name : 'нет канала';
    el('current-channel-topic').textContent = (ch && ch.topic) || '';
    el('message-input').placeholder = ch
      ? `Написать в #${ch.name} (можно вставить скрин Ctrl+V)...`
      : 'Нет доступного канала';

    if (ch) {
      if (!state.messagesByChannel.has(channelId)) {
        await fetchMessages(channelId);
      } else {
        renderMessages(true);
      }
    } else {
      renderMessages();
    }
    closeMobileSidebars();
  }

  async function fetchMessages(channelId, before = null) {
    const res = await window.SvoiApi.getMessages(channelId, before);
    const fetched = res.messages || [];
    state.hasMoreByChannel.set(channelId, fetched.length >= 50);

    if (before) {
      const existing = state.messagesByChannel.get(channelId) || [];
      state.messagesByChannel.set(channelId, [...fetched, ...existing]);
      renderMessages(false);
    } else {
      state.messagesByChannel.set(channelId, fetched);
      renderMessages(true);
    }
  }

  // --- WebSocket ---

  function connectWebSocket() {
    if (state.wsReconnectTimer) {
      clearTimeout(state.wsReconnectTimer);
      state.wsReconnectTimer = null;
    }
    if (state.ws) {
      try {
        state.ws.close();
      } catch {}
    }

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws`);
    state.ws = ws;

    ws.onopen = () => {
      state.wsRetryMs = 1000;
      ws.send(JSON.stringify({ type: 'auth', token: window.SvoiApi.getToken() }));
    };

    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      handleWsMessage(msg);
    };

    ws.onclose = () => {
      if (!state.user) return;
      if (rtc.channelId) {
        rtc.leave(false);
      }
      const delay = state.wsRetryMs;
      state.wsRetryMs = Math.min(state.wsRetryMs * 1.8, 12000);
      state.wsReconnectTimer = setTimeout(() => {
        if (state.user) connectWebSocket();
      }, delay);
    };
  }

  function handleWsMessage(msg) {
    switch (msg.type) {
      case 'auth_ok':
        rtc.setMyPeerId(msg.peerId);
        state.onlineUserIds = new Set(msg.onlineUserIds || []);
        state.voiceRooms = msg.voiceRooms || {};
        renderMembers();
        renderChannels();
        break;

      case 'presence_update':
        if (msg.online) state.onlineUserIds.add(msg.userId);
        else state.onlineUserIds.delete(msg.userId);
        renderMembers();
        break;

      case 'member_joined':
        if (state.currentGuildId && (!msg.guildId || msg.guildId === state.currentGuildId)) {
          window.SvoiApi.getGuildMembers(state.currentGuildId).then((r) => {
            state.membersByGuild.set(state.currentGuildId, r.members || []);
            renderMembers();
          });
        }
        break;

      case 'user_updated': {
        const updated = msg.user;
        if (!updated) break;
        if (state.user && updated.id === state.user.id) {
          state.user = updated;
          renderUserBar();
        }
        for (const [gid, list] of state.membersByGuild.entries()) {
          const idx = list.findIndex((m) => m.id === updated.id);
          if (idx !== -1) {
            list[idx] = { ...list[idx], ...updated };
            if (gid === state.currentGuildId) renderMembers();
          }
        }
        break;
      }

      case 'server_info_updated':
        if (msg.serverInfo) {
          state.serverInfo = msg.serverInfo;
        }
        break;

      case 'channel_created': {
        const g = state.guilds.find((x) => x.id === msg.guildId);
        if (g && msg.channel && !g.channels.some((c) => c.id === msg.channel.id)) {
          g.channels.push(msg.channel);
          if (g.id === state.currentGuildId) renderChannels();
        }
        break;
      }

      case 'channel_deleted': {
        const g = state.guilds.find((x) => x.id === msg.guildId);
        if (g) {
          g.channels = g.channels.filter((c) => c.id !== msg.channelId);
          if (rtc.channelId === msg.channelId) {
            rtc.leave(false);
          }
          if (state.currentChannelId === msg.channelId) {
            const next = g.channels.find((c) => c.type === 'text');
            if (next) selectTextChannel(next.id);
            else {
              state.currentChannelId = null;
              renderChannels();
              renderMessages();
            }
          } else if (g.id === state.currentGuildId) {
            renderChannels();
          }
        }
        break;
      }

      case 'message_create': {
        const m = msg.message;
        if (!m) break;
        if (state.messagesByChannel.has(msg.channelId)) {
          const list = state.messagesByChannel.get(msg.channelId);
          if (!list.some((x) => x.id === m.id)) list.push(m);
        }
        // Clear typing for author
        clearTypingUser(msg.channelId, m.userId);
        if (msg.channelId === state.currentChannelId) {
          renderMessages(true);
        } else {
          state.unreadChannels.add(msg.channelId);
          renderChannels();
        }
        if (state.user && m.userId !== state.user.id && document.hidden) {
          window.SvoiSounds.playMessage();
        } else if (state.user && m.userId !== state.user.id && msg.channelId === state.currentChannelId) {
          window.SvoiSounds.playMessage();
        }
        break;
      }

      case 'message_update': {
        const list = state.messagesByChannel.get(msg.channelId);
        if (list && msg.message) {
          const idx = list.findIndex((x) => x.id === msg.message.id);
          if (idx !== -1) list[idx] = msg.message;
          if (msg.channelId === state.currentChannelId) renderMessages(false);
        }
        break;
      }

      case 'message_delete': {
        const list = state.messagesByChannel.get(msg.channelId);
        if (list) {
          state.messagesByChannel.set(
            msg.channelId,
            list.filter((x) => x.id !== msg.messageId)
          );
          if (msg.channelId === state.currentChannelId) renderMessages(false);
        }
        break;
      }

      case 'reaction_update': {
        const list = state.messagesByChannel.get(msg.channelId);
        if (list) {
          const target = list.find((x) => x.id === msg.messageId);
          if (target) target.reactions = msg.reactions || [];
          if (msg.channelId === state.currentChannelId) renderMessages(false);
        }
        break;
      }

      case 'typing':
        addTypingUser(msg.channelId, msg.userId, msg.displayName);
        break;

      case 'voice_state_sync':
        state.voiceRooms = msg.voiceRooms || {};
        // Sync peer metadata in rtc manager
        if (rtc.channelId && state.voiceRooms[rtc.channelId]) {
          for (const p of state.voiceRooms[rtc.channelId]) {
            const entry = rtc.peers.get(p.peerId);
            if (entry) entry.state = p;
          }
        }
        renderChannels();
        renderVoiceStage();
        break;

      case 'voice_speaking': {
        const room = state.voiceRooms[msg.channelId];
        if (room) {
          const p = room.find((x) => x.peerId === msg.peerId);
          if (p) p.speaking = msg.speaking;
        }
        const entry = rtc.peers.get(msg.peerId);
        if (entry && entry.state) entry.state.speaking = msg.speaking;

        const rosterRow = document.querySelector(`[data-voice-peer="${msg.peerId}"]`);
        if (rosterRow) rosterRow.classList.toggle('speaking', Boolean(msg.speaking));
        const stageCard = document.querySelector(`[data-stage-peer="${msg.peerId}"]`);
        if (stageCard) stageCard.classList.toggle('speaking', Boolean(msg.speaking));
        break;
      }

      case 'voice_joined':
        rtc.onVoiceJoined(msg);
        break;

      case 'voice_peer_joined':
        rtc.onPeerJoined(msg);
        break;

      case 'voice_peer_left':
        rtc.onPeerLeft(msg);
        break;

      case 'rtc_offer':
      case 'rtc_answer':
      case 'rtc_ice':
        rtc.handleSignal(msg);
        break;
    }
  }

  function addTypingUser(channelId, userId, displayName) {
    if (!state.typingUsers.has(channelId)) {
      state.typingUsers.set(channelId, new Map());
    }
    const map = state.typingUsers.get(channelId);
    const existing = map.get(userId);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      map.delete(userId);
      if (channelId === state.currentChannelId) renderTyping();
    }, 3500);
    map.set(userId, { displayName, timer });
    if (channelId === state.currentChannelId) renderTyping();
  }

  function clearTypingUser(channelId, userId) {
    const map = state.typingUsers.get(channelId);
    if (!map) return;
    const item = map.get(userId);
    if (item) {
      clearTimeout(item.timer);
      map.delete(userId);
      if (channelId === state.currentChannelId) renderTyping();
    }
  }

  function renderTyping() {
    const map = state.typingUsers.get(state.currentChannelId);
    if (!map || map.size === 0) {
      el('typing-indicator').textContent = '';
      return;
    }
    const names = Array.from(map.values()).map((x) => x.displayName);
    el('typing-indicator').textContent =
      names.length === 1
        ? `${names[0]} печатает...`
        : `${names.slice(0, 3).join(', ')} печатают...`;
  }

  // --- Rendering ---

  function renderGuilds() {
    const list = el('guild-list');
    list.innerHTML = '';
    for (const g of state.guilds) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `guild-pill ${g.id === state.currentGuildId ? 'active' : ''}`;
      btn.title = g.name;
      btn.textContent = g.iconText || g.name.slice(0, 2).toUpperCase();
      btn.onclick = () => selectGuild(g.id);
      list.appendChild(btn);
    }
  }

  function renderChannels() {
    const guild = getCurrentGuild();
    const textWrap = el('text-channels-list');
    const voiceWrap = el('voice-channels-list');
    textWrap.innerHTML = '';
    voiceWrap.innerHTML = '';
    if (!guild) return;

    const canManage =
      state.user.role === 'admin' || guild.memberRole === 'owner' || guild.ownerId === state.user.id;

    for (const ch of guild.channels) {
      if (ch.type === 'text') {
        const row = document.createElement('div');
        const active = ch.id === state.currentChannelId;
        row.className = `channel-row ${active ? 'active' : ''}`;
        row.onclick = () => selectTextChannel(ch.id);

        const icon = document.createElement('span');
        icon.className = 'channel-icon';
        icon.textContent = '#';

        const name = document.createElement('span');
        name.className = 'channel-name';
        name.textContent = ch.name;

        row.append(icon, name);

        if (state.unreadChannels.has(ch.id) && !active) {
          const dot = document.createElement('span');
          dot.className = 'channel-unread-dot';
          row.appendChild(dot);
        }

        if (canManage && guild.channels.filter((c) => c.type === 'text').length > 1) {
          const del = document.createElement('button');
          del.type = 'button';
          del.className = 'channel-del-btn';
          del.title = 'Удалить канал';
          del.textContent = '✕';
          del.onclick = (e) => {
            e.stopPropagation();
            deleteChannel(ch.id);
          };
          row.appendChild(del);
        }
        textWrap.appendChild(row);
      } else {
        const row = document.createElement('div');
        const connectedHere = rtc.channelId === ch.id;
        row.className = `channel-row ${connectedHere ? 'voice-active active' : ''}`;
        row.onclick = () => {
          state.stageExpanded = true;
          rtc.join(ch.id);
        };

        const icon = document.createElement('span');
        icon.className = 'channel-icon';
        icon.textContent = '🔊';

        const name = document.createElement('span');
        name.className = 'channel-name';
        name.textContent = ch.name;

        row.append(icon, name);
        if (canManage) {
          const del = document.createElement('button');
          del.type = 'button';
          del.className = 'channel-del-btn';
          del.title = 'Удалить канал';
          del.textContent = '✕';
          del.onclick = (e) => {
            e.stopPropagation();
            deleteChannel(ch.id);
          };
          row.appendChild(del);
        }
        voiceWrap.appendChild(row);

        const peers = state.voiceRooms[ch.id] || [];
        if (peers.length > 0) {
          const roster = document.createElement('div');
          roster.className = 'voice-roster';
          for (const p of peers) {
            const pRow = document.createElement('div');
            const isSelf = p.peerId === rtc.myPeerId;
            const isSpeaking = isSelf ? rtc.localSpeaking : p.speaking;
            pRow.className = `voice-roster-user ${isSpeaking ? 'speaking' : ''}`;
            pRow.dataset.voicePeer = p.peerId;

            const av = document.createElement('div');
            setAvatarEl(av, p, 'xs');

            const pName = document.createElement('span');
            pName.className = 'voice-roster-name';
            pName.textContent = p.displayName || p.username;

            const badges = document.createElement('span');
            badges.className = 'voice-badges';
            if (p.screenOn) {
              const live = document.createElement('span');
              live.className = 'badge-live';
              live.textContent = 'LIVE';
              badges.appendChild(live);
            }
            if (p.cameraOn) badges.append('📷');
            if (p.deafened) badges.append('🔇');
            else if (p.muted) badges.append('🎤✕');

            pRow.append(av, pName, badges);
            roster.appendChild(pRow);
          }
          voiceWrap.appendChild(roster);
        }
      }
    }
  }

  function renderUserBar() {
    if (!state.user) return;
    const av = el('self-avatar');
    av.style.backgroundColor = state.user.avatarColor || '#5865f2';
    if (state.user.avatarUrl) {
      av.style.backgroundImage = `url("${state.user.avatarUrl}")`;
      el('self-avatar-letter').textContent = '';
    } else {
      av.style.backgroundImage = '';
      el('self-avatar-letter').textContent = (state.user.displayName || '?')
        .slice(0, 1)
        .toUpperCase();
    }
    el('self-status-dot').className = `status-dot ${state.user.status || 'online'}`;
    el('self-display-name').textContent = state.user.displayName;
    el('self-username').textContent = `@${state.user.username}`;

    el('btn-toggle-mute').classList.toggle('active-danger', rtc.muted || rtc.deafened);
    el('btn-toggle-deafen').classList.toggle('active-danger', rtc.deafened);
  }

  function renderVoicePanel() {
    const connected = Boolean(rtc.channelId);
    el('voice-panel').classList.toggle('hidden', !connected);
    el('btn-toggle-voice-stage').classList.toggle('hidden', !connected);
    if (!connected) return;

    const ch = getChannelById(rtc.channelId);
    el('voice-panel-channel').textContent = ch ? ch.name : 'Голосовой канал';
    el('btn-voice-camera').classList.toggle('active', rtc.cameraOn);
    el('btn-voice-screen').classList.toggle('active', rtc.screenOn);
  }

  function renderVoiceStage() {
    const stage = el('voice-stage');
    if (!rtc.channelId || !state.stageExpanded) {
      stage.classList.add('hidden');
      return;
    }
    stage.classList.remove('hidden');

    const ch = getChannelById(rtc.channelId);
    el('voice-stage-channel-name').textContent = ch ? ch.name : 'Голосовая связь';

    const btnMute = el('stage-btn-mute');
    btnMute.textContent = rtc.muted ? 'Микр. выкл' : 'Микрофон';
    btnMute.className = `stage-btn ${rtc.muted ? 'muted' : ''}`;

    const btnDeaf = el('stage-btn-deafen');
    btnDeaf.textContent = rtc.deafened ? 'Звук выкл' : 'Звук';
    btnDeaf.className = `stage-btn ${rtc.deafened ? 'muted' : ''}`;

    const btnCam = el('stage-btn-camera');
    btnCam.className = `stage-btn ${rtc.cameraOn ? 'active' : ''}`;

    const btnScreen = el('stage-btn-screen');
    btnScreen.className = `stage-btn ${rtc.screenOn ? 'active' : ''}`;

    const grid = el('voice-stage-grid');
    grid.innerHTML = '';

    // Self card (plus separate local screen card if sharing screen)
    grid.appendChild(
      createVoiceCard({
        key: 'self',
        peerId: rtc.myPeerId,
        user: state.user,
        speaking: rtc.localSpeaking,
        muted: rtc.muted,
        deafened: rtc.deafened,
        stream: rtc.localCameraStream,
        isSelf: true,
        labelSuffix: ' (Вы)',
      })
    );

    if (rtc.localScreenStream) {
      grid.appendChild(
        createVoiceCard({
          key: 'self-screen',
          peerId: rtc.myPeerId,
          user: state.user,
          speaking: false,
          stream: rtc.localScreenStream,
          isSelf: true,
          labelSuffix: ' — Ваш экран',
        })
      );
    }

    // Remote peers
    const roomPeers = state.voiceRooms[rtc.channelId] || [];
    for (const peerState of roomPeers) {
      if (peerState.peerId === rtc.myPeerId) continue;
      const entry = rtc.peers.get(peerState.peerId);
      const streams = entry ? Array.from(entry.videoStreams.values()) : [];

      if (streams.length === 0) {
        grid.appendChild(
          createVoiceCard({
            key: `peer-${peerState.peerId}`,
            peerId: peerState.peerId,
            user: peerState,
            speaking: peerState.speaking,
            muted: peerState.muted,
            deafened: peerState.deafened,
            stream: null,
            isSelf: false,
            entry,
          })
        );
      } else {
        streams.forEach((stream, idx) => {
          grid.appendChild(
            createVoiceCard({
              key: `peer-${peerState.peerId}-${stream.id}`,
              peerId: peerState.peerId,
              user: peerState,
              speaking: peerState.speaking,
              muted: peerState.muted,
              deafened: peerState.deafened,
              stream,
              isSelf: false,
              entry: idx === 0 ? entry : null,
              labelSuffix: idx > 0 ? ' — Экран' : '',
            })
          );
        });
      }
    }
  }

  function createVoiceCard({
    key,
    peerId,
    user,
    speaking,
    muted,
    deafened,
    stream,
    isSelf,
    entry,
    labelSuffix = '',
  }) {
    const card = document.createElement('div');
    const expanded = state.expandedCardKey === key;
    card.className = `voice-card ${speaking ? 'speaking' : ''} ${stream ? 'has-video' : ''} ${
      expanded ? 'expanded' : ''
    }`;
    card.dataset.stagePeer = peerId || '';

    if (stream) {
      const video = document.createElement('video');
      video.autoplay = true;
      video.playsInline = true;
      video.muted = true; // Audio comes through dedicated <audio> element
      video.srcObject = stream;
      video.title = 'Нажмите, чтобы развернуть / свернуть';
      video.onclick = () => {
        state.expandedCardKey = state.expandedCardKey === key ? null : key;
        renderVoiceStage();
      };
      card.appendChild(video);
    } else {
      const av = document.createElement('div');
      setAvatarEl(av, user, 'large');
      card.appendChild(av);
    }

    const label = document.createElement('div');
    label.className = 'voice-card-label';
    const muteMark = deafened ? ' 🔇' : muted ? ' 🎤✕' : '';
    label.textContent = `${user.displayName || user.username || 'Участник'}${labelSuffix}${muteMark}`;
    card.appendChild(label);

    if (!isSelf && entry) {
      const volWrap = document.createElement('div');
      volWrap.className = 'voice-card-volume';
      const icon = document.createElement('span');
      icon.textContent = '🔈';
      const slider = document.createElement('input');
      slider.type = 'range';
      slider.min = '0';
      slider.max = '100';
      slider.value = String(Math.round((entry.volume ?? 1) * 100));
      slider.oninput = () => {
        rtc.setPeerVolume(peerId, Number(slider.value) / 100);
      };
      volWrap.append(icon, slider);
      if (stream) {
        volWrap.style.position = 'absolute';
        volWrap.style.right = '8px';
        volWrap.style.bottom = '8px';
        volWrap.style.width = '110px';
        volWrap.style.background = 'rgba(0,0,0,0.65)';
        volWrap.style.padding = '3px 6px';
        volWrap.style.borderRadius = '6px';
      }
      card.appendChild(volWrap);
    }

    return card;
  }

  function renderMembers() {
    const container = el('members-list');
    container.innerHTML = '';
    const members = state.membersByGuild.get(state.currentGuildId) || [];
    const online = [];
    const offline = [];

    for (const m of members) {
      if (state.onlineUserIds.has(m.id)) online.push(m);
      else offline.push(m);
    }

    const renderGroup = (title, list, isOffline) => {
      if (list.length === 0) return;
      const h = document.createElement('div');
      h.className = 'members-group-title';
      h.textContent = `${title} — ${list.length}`;
      container.appendChild(h);

      for (const m of list) {
        const row = document.createElement('div');
        row.className = `member-row ${isOffline ? 'offline' : ''}`;

        const av = document.createElement('div');
        setAvatarEl(av, m, 'small');
        const dot = document.createElement('span');
        dot.className = `status-dot ${isOffline ? 'offline' : m.status || 'online'}`;
        av.appendChild(dot);

        const info = document.createElement('div');
        info.className = 'member-info';
        const name = document.createElement('div');
        name.className = 'member-name';
        name.textContent = m.displayName;
        if (m.role === 'admin') {
          const crown = document.createElement('span');
          crown.title = 'Администратор';
          crown.textContent = '👑';
          name.appendChild(crown);
        }
        info.appendChild(name);

        row.append(av, info);
        container.appendChild(row);
      }
    };

    renderGroup('В сети', online, false);
    renderGroup('Не в сети', offline, true);
  }

  function renderMessages(scrollToBottom = false) {
    const listEl = el('messages-list');
    const container = el('messages-container');
    listEl.innerHTML = '';

    const chId = state.currentChannelId;
    if (!chId) return;

    const hasMore = Boolean(state.hasMoreByChannel.get(chId));
    el('load-more-wrap').classList.toggle('hidden', !hasMore);

    const messages = state.messagesByChannel.get(chId) || [];
    let prevAuthorId = null;
    let prevTime = 0;

    for (const m of messages) {
      const grouped =
        !m.replyPreview && prevAuthorId === m.userId && m.createdAt - prevTime < 5 * 60 * 1000;
      prevAuthorId = m.userId;
      prevTime = m.createdAt;

      const item = document.createElement('div');
      item.className = `message-item ${grouped ? '' : 'grouped-start'}`;
      item.dataset.messageId = m.id;

      // Hover actions
      const actions = document.createElement('div');
      actions.className = 'message-actions';
      for (const em of QUICK_REACTIONS) {
        const rb = document.createElement('button');
        rb.type = 'button';
        rb.className = 'msg-action-btn';
        rb.textContent = em;
        rb.onclick = () => toggleReaction(m.id, em);
        actions.appendChild(rb);
      }
      const replyBtn = document.createElement('button');
      replyBtn.type = 'button';
      replyBtn.className = 'msg-action-btn';
      replyBtn.title = 'Ответить';
      replyBtn.textContent = '↩';
      replyBtn.onclick = () => startReply(m);
      actions.appendChild(replyBtn);

      if (m.userId === state.user.id) {
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'msg-action-btn';
        editBtn.title = 'Редактировать';
        editBtn.textContent = '✎';
        editBtn.onclick = () => {
          state.editingMessageId = m.id;
          renderMessages(false);
        };
        actions.appendChild(editBtn);
      }
      if (m.userId === state.user.id || state.user.role === 'admin') {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'msg-action-btn danger';
        delBtn.title = 'Удалить';
        delBtn.textContent = '🗑';
        delBtn.onclick = () => deleteMessage(m.id);
        actions.appendChild(delBtn);
      }
      item.appendChild(actions);

      if (m.replyPreview) {
        const rp = document.createElement('div');
        rp.className = 'message-reply-preview';
        const strong = document.createElement('strong');
        strong.textContent = m.replyPreview.authorName;
        const snippet = document.createElement('span');
        snippet.textContent = m.replyPreview.content.slice(0, 80);
        rp.append(strong, snippet);
        rp.onclick = () => {
          const target = document.querySelector(`[data-message-id="${m.replyPreview.id}"]`);
          if (target) target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        };
        item.appendChild(rp);
      }

      if (!grouped) {
        const av = document.createElement('div');
        setAvatarEl(av, m.author, 'message-avatar');
        item.appendChild(av);

        const header = document.createElement('div');
        header.className = 'message-header';
        const author = document.createElement('span');
        author.className = 'message-author';
        author.style.color = m.author.avatarColor || '#f2f3f5';
        author.textContent = m.author.displayName;
        header.appendChild(author);

        if (m.author.role === 'admin') {
          const badge = document.createElement('span');
          badge.className = 'role-badge';
          badge.textContent = 'Админ';
          header.appendChild(badge);
        }

        const time = document.createElement('span');
        time.className = 'message-time';
        time.textContent = formatTime(m.createdAt);
        header.appendChild(time);
        item.appendChild(header);
      }

      if (state.editingMessageId === m.id) {
        const editBox = document.createElement('div');
        editBox.className = 'message-edit-box';
        const input = document.createElement('input');
        input.type = 'text';
        input.value = m.content;
        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'btn btn-primary btn-sm';
        saveBtn.textContent = 'Сохранить';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'btn btn-secondary btn-sm';
        cancelBtn.textContent = 'Отмена';

        const submitEdit = async () => {
          const val = input.value.trim();
          if (!val) return;
          try {
            await window.SvoiApi.editMessage(m.id, val);
            state.editingMessageId = null;
          } catch (err) {
            showToast(err.message, 'error');
          }
        };
        saveBtn.onclick = submitEdit;
        cancelBtn.onclick = () => {
          state.editingMessageId = null;
          renderMessages(false);
        };
        input.onkeydown = (e) => {
          if (e.key === 'Enter') submitEdit();
          if (e.key === 'Escape') {
            state.editingMessageId = null;
            renderMessages(false);
          }
        };
        editBox.append(input, saveBtn, cancelBtn);
        item.appendChild(editBox);
      } else if (m.content) {
        const body = document.createElement('div');
        body.className = 'message-body';
        body.innerHTML = window.SvoiMarkdown.render(m.content);
        if (m.editedAt) {
          const ed = document.createElement('span');
          ed.className = 'message-edited';
          ed.textContent = '(изменено)';
          body.appendChild(ed);
        }
        item.appendChild(body);
      }

      if (m.attachments && m.attachments.length > 0) {
        const attWrap = document.createElement('div');
        attWrap.className = 'message-attachments';
        for (const att of m.attachments) {
          if (att.isImage) {
            const img = document.createElement('img');
            img.className = 'attachment-img';
            img.src = att.url;
            img.alt = att.name;
            img.loading = 'lazy';
            img.onclick = () => openLightbox(att.url, att.name);
            attWrap.appendChild(img);
          } else {
            const link = document.createElement('a');
            link.className = 'attachment-file';
            link.href = att.url;
            link.download = att.name;
            link.innerHTML = `<span>📎</span><span>${window.SvoiMarkdown.escapeHtml(
              att.name
            )}</span><span class="attachment-size">${formatBytes(att.size)}</span>`;
            attWrap.appendChild(link);
          }
        }
        item.appendChild(attWrap);
      }

      if (m.reactions && m.reactions.length > 0) {
        const rxWrap = document.createElement('div');
        rxWrap.className = 'message-reactions';
        for (const r of m.reactions) {
          const pill = document.createElement('button');
          pill.type = 'button';
          const mine = r.userIds.includes(state.user.id);
          pill.className = `reaction-pill ${mine ? 'mine' : ''}`;
          pill.textContent = `${r.emoji} ${r.count}`;
          pill.onclick = () => toggleReaction(m.id, r.emoji);
          rxWrap.appendChild(pill);
        }
        item.appendChild(rxWrap);
      }

      listEl.appendChild(item);
    }

    if (scrollToBottom) {
      container.scrollTop = container.scrollHeight;
    }
  }

  function renderComposerExtras() {
    const hasReply = Boolean(state.replyTo);
    const hasAtts = state.pendingAttachments.length > 0;
    el('composer-extras').classList.toggle('hidden', !hasReply && !hasAtts);

    el('reply-banner').classList.toggle('hidden', !hasReply);
    if (hasReply) {
      el('reply-target-name').textContent = state.replyTo.author.displayName;
      el('reply-target-text').textContent =
        (state.replyTo.content || '[вложение]').slice(0, 60);
    }

    const attEl = el('pending-attachments');
    attEl.classList.toggle('hidden', !hasAtts);
    attEl.innerHTML = '';
    state.pendingAttachments.forEach((att, idx) => {
      const chip = document.createElement('div');
      chip.className = 'pending-chip';
      const label = document.createElement('span');
      label.textContent = `${att.isImage ? '🖼️' : '📎'} ${att.name}`;
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'icon-btn-xs';
      rm.textContent = '✕';
      rm.onclick = () => {
        state.pendingAttachments.splice(idx, 1);
        renderComposerExtras();
      };
      chip.append(label, rm);
      attEl.appendChild(chip);
    });
  }

  // --- Actions ---

  function startReply(m) {
    state.replyTo = m;
    renderComposerExtras();
    el('message-input').focus();
  }

  async function toggleReaction(messageId, emoji) {
    try {
      await window.SvoiApi.toggleReaction(messageId, emoji);
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  async function deleteMessage(messageId) {
    try {
      await window.SvoiApi.deleteMessage(messageId);
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  async function deleteChannel(channelId) {
    if (!confirm('Удалить этот канал и всю его переписку?')) return;
    try {
      await window.SvoiApi.deleteChannel(channelId);
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  async function handleSendMessage() {
    if (!state.currentChannelId) return;
    const input = el('message-input');
    const content = input.value.trim();
    const attachments = state.pendingAttachments.slice();
    if (!content && attachments.length === 0) return;

    input.value = '';
    input.style.height = 'auto';
    const replyToId = state.replyTo ? state.replyTo.id : null;
    state.replyTo = null;
    state.pendingAttachments = [];
    renderComposerExtras();

    try {
      await window.SvoiApi.sendMessage(state.currentChannelId, {
        content,
        replyToId,
        attachments,
      });
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  async function uploadFiles(files) {
    for (const file of Array.from(files || [])) {
      try {
        const uploaded = await window.SvoiApi.uploadFile(file);
        state.pendingAttachments.push(uploaded);
        renderComposerExtras();
      } catch (err) {
        showToast(err.message, 'error');
      }
    }
  }

  function buildEmojiPicker() {
    const pop = el('emoji-popover');
    pop.innerHTML = '';
    for (const em of EMOJIS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'emoji-btn';
      b.textContent = em;
      b.onclick = () => {
        const inp = el('message-input');
        inp.value += em;
        inp.focus();
        pop.classList.add('hidden');
      };
      pop.appendChild(b);
    }
  }

  // --- Modals ---

  function openModal(modalId) {
    el('modal-backdrop').classList.remove('hidden');
    document.querySelectorAll('#modal-backdrop > .modal, #modal-backdrop > .lightbox').forEach((m) => {
      m.classList.toggle('hidden', m.id !== modalId);
    });
  }

  function closeModals() {
    el('modal-backdrop').classList.add('hidden');
    stopMicTest();
  }

  function openLightbox(url, name) {
    el('lightbox-img').src = url;
    el('lightbox-download').href = url;
    el('lightbox-download').download = name || 'image';
    openModal('modal-lightbox');
  }

  async function openSettingsModal() {
    if (!state.user) return;
    el('settings-display-name').value = state.user.displayName;
    el('settings-status').value = state.user.status || 'online';
    el('settings-avatar-color').value = state.user.avatarColor || '#5865f2';
    setAvatarEl(el('settings-avatar-preview'), state.user, 'large');
    el('chk-ui-sounds').checked = window.SvoiSounds.isEnabled();
    await populateAudioDevices();
    openModal('modal-settings');
  }

  async function populateAudioDevices() {
    const micSel = el('select-mic-device');
    const outSel = el('select-output-device');
    micSel.innerHTML = '<option value="">По умолчанию</option>';
    outSel.innerHTML = '<option value="">По умолчанию</option>';
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      for (const d of devices) {
        const opt = document.createElement('option');
        opt.value = d.deviceId;
        opt.textContent = d.label || `${d.kind} (${d.deviceId.slice(0, 6)})`;
        if (d.kind === 'audioinput') {
          if (d.deviceId === rtc.micDeviceId) opt.selected = true;
          micSel.appendChild(opt);
        } else if (d.kind === 'audiooutput') {
          if (d.deviceId === rtc.outputDeviceId) opt.selected = true;
          outSel.appendChild(opt);
        }
      }
    } catch {}
  }

  async function toggleMicTest() {
    if (state.micTestStream) {
      stopMicTest();
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showToast('Доступ к микрофону возможен только по HTTPS или localhost.', 'error');
      return;
    }
    try {
      state.micTestStream = await navigator.mediaDevices.getUserMedia({
        audio: rtc.micDeviceId ? { deviceId: { exact: rtc.micDeviceId } } : true,
      });
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx();
      const src = ctx.createMediaStreamSource(state.micTestStream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);
      el('btn-test-mic').textContent = 'Остановить проверку';
      state.micTestTimer = setInterval(() => {
        analyser.getByteFrequencyData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) sum += data[i];
        const pct = Math.min(100, Math.round((sum / data.length) * 2.2));
        el('mic-test-bar').style.width = `${pct}%`;
      }, 60);
    } catch (err) {
      showToast('Не удалось открыть микрофон: ' + err.message, 'error');
    }
  }

  function stopMicTest() {
    if (state.micTestTimer) {
      clearInterval(state.micTestTimer);
      state.micTestTimer = null;
    }
    if (state.micTestStream) {
      state.micTestStream.getTracks().forEach((t) => t.stop());
      state.micTestStream = null;
    }
    el('mic-test-bar').style.width = '0%';
    el('btn-test-mic').textContent = 'Проверить микрофон';
  }

  function closeMobileSidebars() {
    const shell = el('app-shell');
    shell.classList.remove('mobile-nav-open', 'mobile-members-open');
    el('mobile-backdrop').classList.add('hidden');
  }

  // --- Event Binding ---

  function bindEvents() {
    // Auth tabs
    el('tab-login').onclick = () => {
      el('tab-login').classList.add('active');
      el('tab-register').classList.remove('active');
      el('login-form').classList.remove('hidden');
      el('register-form').classList.add('hidden');
    };
    el('tab-register').onclick = () => {
      el('tab-register').classList.add('active');
      el('tab-login').classList.remove('active');
      el('register-form').classList.remove('hidden');
      el('login-form').classList.add('hidden');
    };

    el('login-form').onsubmit = async (e) => {
      e.preventDefault();
      el('login-error').classList.add('hidden');
      try {
        const res = await window.SvoiApi.login({
          username: el('login-username').value.trim(),
          password: el('login-password').value,
        });
        window.SvoiApi.setToken(res.token);
        await bootstrapApp();
      } catch (err) {
        el('login-error').textContent = err.message;
        el('login-error').classList.remove('hidden');
      }
    };

    el('register-form').onsubmit = async (e) => {
      e.preventDefault();
      el('reg-error').classList.add('hidden');
      try {
        const res = await window.SvoiApi.register({
          username: el('reg-username').value.trim(),
          displayName: el('reg-displayname').value.trim(),
          password: el('reg-password').value,
          inviteCode: el('reg-invite').value.trim(),
        });
        window.SvoiApi.setToken(res.token);
        await bootstrapApp();
      } catch (err) {
        el('reg-error').textContent = err.message;
        el('reg-error').classList.remove('hidden');
      }
    };

    // Modals close
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.onclick = closeModals;
    });
    el('modal-backdrop').onclick = (e) => {
      if (e.target === el('modal-backdrop')) closeModals();
    };

    // Guild modal
    el('btn-open-guild-modal').onclick = () => openModal('modal-guild');
    el('form-create-guild').onsubmit = async (e) => {
      e.preventDefault();
      try {
        const res = await window.SvoiApi.createGuild(el('input-guild-name').value.trim());
        el('input-guild-name').value = '';
        closeModals();
        await loadGuilds(res.guild.id);
      } catch (err) {
        showToast(err.message, 'error');
      }
    };
    el('form-join-guild').onsubmit = async (e) => {
      e.preventDefault();
      try {
        const res = await window.SvoiApi.joinGuild(el('input-guild-invite').value.trim());
        el('input-guild-invite').value = '';
        closeModals();
        await loadGuilds(res.guild.id);
      } catch (err) {
        showToast(err.message, 'error');
      }
    };

    // Copy invite
    el('btn-copy-guild-invite').onclick = async () => {
      const g = getCurrentGuild();
      if (!g) return;
      try {
        await navigator.clipboard.writeText(g.inviteCode);
        showToast(`Код приглашения скопирован: ${g.inviteCode}`, 'success');
      } catch {
        showToast(`Код приглашения: ${g.inviteCode}`, 'info');
      }
    };

    // Channel modal
    el('btn-add-text-channel').onclick = () => {
      el('input-channel-type').value = 'text';
      openModal('modal-channel');
    };
    el('btn-add-voice-channel').onclick = () => {
      el('input-channel-type').value = 'voice';
      openModal('modal-channel');
    };
    el('form-create-channel').onsubmit = async (e) => {
      e.preventDefault();
      if (!state.currentGuildId) return;
      try {
        await window.SvoiApi.createChannel(state.currentGuildId, {
          type: el('input-channel-type').value,
          name: el('input-channel-name').value.trim(),
          topic: el('input-channel-topic').value.trim(),
        });
        el('input-channel-name').value = '';
        el('input-channel-topic').value = '';
        closeModals();
      } catch (err) {
        showToast(err.message, 'error');
      }
    };

    // Settings modal
    el('btn-open-settings').onclick = openSettingsModal;
    el('self-profile-trigger').onclick = openSettingsModal;

    el('btn-upload-avatar').onclick = () => el('avatar-file-input').click();
    el('avatar-file-input').onchange = async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const up = await window.SvoiApi.uploadFile(file);
        const res = await window.SvoiApi.updateMe({ avatarUrl: up.url });
        state.user = res.user;
        setAvatarEl(el('settings-avatar-preview'), state.user, 'large');
        renderUserBar();
        showToast('Аватар обновлён', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    };
    el('btn-clear-avatar').onclick = async () => {
      const res = await window.SvoiApi.updateMe({ avatarUrl: null });
      state.user = res.user;
      setAvatarEl(el('settings-avatar-preview'), state.user, 'large');
      renderUserBar();
    };
    el('btn-save-profile').onclick = async () => {
      try {
        const res = await window.SvoiApi.updateMe({
          displayName: el('settings-display-name').value.trim(),
          status: el('settings-status').value,
          avatarColor: el('settings-avatar-color').value,
        });
        state.user = res.user;
        renderUserBar();
        showToast('Профиль сохранён', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    };

    el('select-mic-device').onchange = (e) => rtc.setMicDevice(e.target.value);
    el('select-output-device').onchange = (e) => rtc.setOutputDevice(e.target.value);
    el('btn-test-mic').onclick = toggleMicTest;
    el('chk-ui-sounds').onchange = (e) => window.SvoiSounds.setEnabled(e.target.checked);

    el('btn-logout').onclick = async () => {
      rtc.leave(true);
      try {
        await window.SvoiApi.logout();
      } catch {}
      window.SvoiApi.setToken('');
      state.user = null;
      if (state.ws) state.ws.close();
      closeModals();
      showAuthScreen();
    };

    // Admin modal
    el('btn-admin-settings').onclick = () => {
      if (!state.adminSettings) return;
      el('admin-server-name').value = state.adminSettings.serverName;
      el('admin-invite-required').checked = state.adminSettings.inviteRequired;
      el('admin-invite-code').value = state.adminSettings.inviteCode;
      openModal('modal-admin');
    };
    el('btn-copy-server-invite').onclick = async () => {
      const code = el('admin-invite-code').value;
      try {
        await navigator.clipboard.writeText(code);
        showToast('Код скопирован: ' + code, 'success');
      } catch {}
    };
    el('btn-regen-server-invite').onclick = async () => {
      try {
        const res = await window.SvoiApi.updateAdminSettings({ regenerateInvite: true });
        state.adminSettings = res.adminSettings;
        el('admin-invite-code').value = res.adminSettings.inviteCode;
        showToast('Код обновлён', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    };
    el('btn-save-admin').onclick = async () => {
      try {
        const res = await window.SvoiApi.updateAdminSettings({
          serverName: el('admin-server-name').value.trim(),
          inviteRequired: el('admin-invite-required').checked,
        });
        state.adminSettings = res.adminSettings;
        showToast('Настройки сервера сохранены', 'success');
        closeModals();
      } catch (err) {
        showToast(err.message, 'error');
      }
    };

    // Voice buttons
    el('btn-toggle-mute').onclick = () => rtc.toggleMute();
    el('btn-toggle-deafen').onclick = () => rtc.toggleDeafen();
    el('btn-voice-disconnect').onclick = () => rtc.leave(true);
    el('btn-voice-camera').onclick = () => rtc.toggleCamera();
    el('btn-voice-screen').onclick = () => rtc.toggleScreen();

    el('stage-btn-mute').onclick = () => rtc.toggleMute();
    el('stage-btn-deafen').onclick = () => rtc.toggleDeafen();
    el('stage-btn-camera').onclick = () => rtc.toggleCamera();
    el('stage-btn-screen').onclick = () => rtc.toggleScreen();
    el('stage-btn-leave').onclick = () => rtc.leave(true);
    el('stage-btn-collapse').onclick = () => {
      state.stageExpanded = false;
      renderVoiceStage();
    };
    el('btn-toggle-voice-stage').onclick = () => {
      state.stageExpanded = !state.stageExpanded;
      renderVoiceStage();
    };

    // Chat composer
    el('btn-send-message').onclick = handleSendMessage;
    el('btn-cancel-reply').onclick = () => {
      state.replyTo = null;
      renderComposerExtras();
    };

    const msgInput = el('message-input');
    msgInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        handleSendMessage();
      }
    });
    msgInput.addEventListener('input', () => {
      msgInput.style.height = 'auto';
      msgInput.style.height = Math.min(msgInput.scrollHeight, 140) + 'px';
      const now = Date.now();
      if (state.currentChannelId && now - state.lastTypingSent > 2000) {
        state.lastTypingSent = now;
        sendWs({ type: 'typing', channelId: state.currentChannelId });
      }
    });
    msgInput.addEventListener('paste', (e) => {
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      const files = [];
      for (const item of items) {
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length > 0) {
        e.preventDefault();
        uploadFiles(files);
      }
    });

    el('btn-attach-file').onclick = () => el('file-input').click();
    el('file-input').onchange = (e) => {
      uploadFiles(e.target.files);
      e.target.value = '';
    };

    // Drag and drop
    const dropzone = el('chat-dropzone');
    let dragCounter = 0;
    dropzone.addEventListener('dragenter', (e) => {
      e.preventDefault();
      dragCounter++;
      el('drop-overlay').classList.remove('hidden');
    });
    dropzone.addEventListener('dragleave', () => {
      dragCounter = Math.max(0, dragCounter - 1);
      if (dragCounter === 0) el('drop-overlay').classList.add('hidden');
    });
    dropzone.addEventListener('dragover', (e) => e.preventDefault());
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dragCounter = 0;
      el('drop-overlay').classList.add('hidden');
      if (e.dataTransfer && e.dataTransfer.files.length > 0) {
        uploadFiles(e.dataTransfer.files);
      }
    });

    // Emoji popover
    el('btn-emoji-picker').onclick = (e) => {
      e.stopPropagation();
      el('emoji-popover').classList.toggle('hidden');
    };
    document.addEventListener('click', (e) => {
      if (!el('emoji-popover').contains(e.target) && e.target !== el('btn-emoji-picker')) {
        el('emoji-popover').classList.add('hidden');
      }
    });

    // Load older messages
    el('btn-load-more').onclick = async () => {
      const chId = state.currentChannelId;
      const list = state.messagesByChannel.get(chId) || [];
      if (list.length > 0) {
        await fetchMessages(chId, list[0].createdAt);
      }
    };

    // Members toggle & mobile nav
    el('btn-toggle-members').onclick = () => {
      if (window.innerWidth <= 960) {
        el('app-shell').classList.toggle('mobile-members-open');
        el('mobile-backdrop').classList.toggle(
          'hidden',
          !el('app-shell').classList.contains('mobile-members-open')
        );
      } else {
        el('app-shell').classList.toggle('members-collapsed');
      }
    };
    el('btn-mobile-menu').onclick = () => {
      el('app-shell').classList.add('mobile-nav-open');
      el('mobile-backdrop').classList.remove('hidden');
    };
    el('mobile-backdrop').onclick = closeMobileSidebars;

    // Hotkeys
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeModals();
        if (state.replyTo) {
          state.replyTo = null;
          renderComposerExtras();
        }
      }
      if (e.ctrlKey && e.shiftKey && (e.key === 'M' || e.key === 'm')) {
        e.preventDefault();
        if (state.user) rtc.toggleMute();
      }
    });
  }

  init();
})();
