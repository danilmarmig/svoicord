const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WebSocket } = require('ws');
const { createApp } = require('../server');

async function jsonReq(baseUrl, pathname, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body && !(body instanceof FormData)) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body && !(body instanceof FormData) ? JSON.stringify(body) : body,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, headers: res.headers, data };
}

function connectWs(wsUrl, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const inbox = [];
    const waiters = [];

    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      const idx = waiters.findIndex((w) => w.predicate(msg));
      if (idx !== -1) {
        const w = waiters.splice(idx, 1)[0];
        clearTimeout(w.timer);
        w.resolve(msg);
      } else {
        inbox.push(msg);
      }
    });

    ws.waitFor = (predicate, timeoutMs = 4000) => {
      const existingIdx = inbox.findIndex(predicate);
      if (existingIdx !== -1) {
        return Promise.resolve(inbox.splice(existingIdx, 1)[0]);
      }
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const pos = waiters.findIndex((w) => w.resolve === res);
          if (pos !== -1) waiters.splice(pos, 1);
          rej(new Error('WS timeout waiting for message'));
        }, timeoutMs);
        waiters.push({ predicate, resolve: res, timer });
      });
    };

    ws.on('open', async () => {
      ws.send(JSON.stringify({ type: 'auth', token }));
      try {
        const authOk = await ws.waitFor((m) => m.type === 'auth_ok');
        resolve({ ws, authOk });
      } catch (err) {
        reject(err);
      }
    });
    ws.on('error', reject);
  });
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'svoicord-test-'));
  const instance = createApp({ dataDir: tmpDir, port: 0 });
  const { port } = await instance.start(0);
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  let ws1;
  let ws2;

  try {
    // 1. HTML & server info
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const htmlText = await htmlRes.text();
    assert.match(htmlText, /SvoiCord/);

    const info1 = await jsonReq(baseUrl, '/api/server-info');
    assert.equal(info1.status, 200);
    assert.equal(info1.data.hasUsers, false);

    // 2. Register first user -> admin + default guild
    const reg1 = await jsonReq(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { username: 'admin_user', displayName: 'Админ', password: 'secret' },
    });
    assert.equal(reg1.status, 201);
    assert.equal(reg1.data.user.role, 'admin');
    const token1 = reg1.data.token;

    // Enable invite_required
    const me1 = await jsonReq(baseUrl, '/api/auth/me', { token: token1 });
    assert.ok(me1.data.adminSettings.inviteCode);
    const serverInvite = me1.data.adminSettings.inviteCode;

    const admPatch = await jsonReq(baseUrl, '/api/admin/settings', {
      method: 'PATCH',
      token: token1,
      body: { inviteRequired: true, serverName: 'Тест Сервер' },
    });
    assert.equal(admPatch.status, 200);
    assert.equal(admPatch.data.adminSettings.inviteRequired, true);

    // Registration without invite code fails
    const regFail = await jsonReq(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { username: 'friend1', displayName: 'Друг', password: 'secret' },
    });
    assert.equal(regFail.status, 403);

    // Registration with valid invite code succeeds
    const reg2 = await jsonReq(baseUrl, '/api/auth/register', {
      method: 'POST',
      body: {
        username: 'friend1',
        displayName: 'Друг',
        password: 'secret',
        inviteCode: serverInvite,
      },
    });
    assert.equal(reg2.status, 201);
    assert.equal(reg2.data.user.role, 'member');
    const token2 = reg2.data.token;

    // 3. Guilds & channels
    const guildsRes = await jsonReq(baseUrl, '/api/guilds', { token: token1 });
    assert.equal(guildsRes.status, 200);
    assert.equal(guildsRes.data.guilds.length, 1);
    const guild = guildsRes.data.guilds[0];
    const textChannel = guild.channels.find((c) => c.type === 'text');
    const voiceChannel = guild.channels.find((c) => c.type === 'voice');
    assert.ok(textChannel && voiceChannel);

    // 4. WebSocket connection & presence
    const c1 = await connectWs(wsUrl, token1);
    ws1 = c1.ws;
    const c2 = await connectWs(wsUrl, token2);
    ws2 = c2.ws;

    assert.ok(c2.authOk.onlineUserIds.includes(reg1.data.user.id));
    assert.ok(c2.authOk.onlineUserIds.includes(reg2.data.user.id));

    // 5. Text messages: create, edit, reaction, delete
    const msgPost = await jsonReq(baseUrl, `/api/channels/${textChannel.id}/messages`, {
      method: 'POST',
      token: token1,
      body: { content: 'Привет друзьям!' },
    });
    assert.equal(msgPost.status, 201);
    const msgId = msgPost.data.message.id;

    const wsCreate = await ws2.waitFor(
      (m) => m.type === 'message_create' && m.message.id === msgId
    );
    assert.equal(wsCreate.message.content, 'Привет друзьям!');

    const hist = await jsonReq(baseUrl, `/api/channels/${textChannel.id}/messages`, {
      token: token2,
    });
    assert.ok(hist.data.messages.some((m) => m.id === msgId));

    const editRes = await jsonReq(baseUrl, `/api/messages/${msgId}`, {
      method: 'PATCH',
      token: token1,
      body: { content: 'Привет, ребята!' },
    });
    assert.equal(editRes.status, 200);
    const wsEdit = await ws2.waitFor(
      (m) => m.type === 'message_update' && m.message.id === msgId
    );
    assert.equal(wsEdit.message.content, 'Привет, ребята!');

    const reactRes = await jsonReq(baseUrl, `/api/messages/${msgId}/reactions`, {
      method: 'POST',
      token: token2,
      body: { emoji: '🔥' },
    });
    assert.equal(reactRes.status, 200);
    assert.equal(reactRes.data.reactions[0].count, 1);

    const delRes = await jsonReq(baseUrl, `/api/messages/${msgId}`, {
      method: 'DELETE',
      token: token1,
    });
    assert.equal(delRes.status, 200);

    // 6. File upload & security headers
    const fd = new FormData();
    fd.append('file', new Blob(['hello svoicord'], { type: 'text/plain' }), 'note.txt');
    const upRes = await jsonReq(baseUrl, '/api/upload', {
      method: 'POST',
      token: token1,
      body: fd,
    });
    assert.equal(upRes.status, 201);
    assert.ok(upRes.data.url.startsWith('/uploads/'));

    const dlRes = await fetch(`${baseUrl}${upRes.data.url}`);
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.match(dlRes.headers.get('content-disposition') || '', /attachment/);

    // 7. Voice room join + WebRTC signaling relay + leave
    ws1.send(JSON.stringify({ type: 'voice_join', channelId: voiceChannel.id }));
    const joined1 = await ws1.waitFor((m) => m.type === 'voice_joined');
    assert.equal(joined1.channelId, voiceChannel.id);

    ws2.send(JSON.stringify({ type: 'voice_join', channelId: voiceChannel.id }));
    const joined2 = await ws2.waitFor((m) => m.type === 'voice_joined');
    assert.equal(joined2.peers.length, 1);
    const peer1Id = c1.authOk.peerId;
    const peer2Id = c2.authOk.peerId;

    const peerJoined = await ws1.waitFor((m) => m.type === 'voice_peer_joined');
    assert.equal(peerJoined.peer.peerId, peer2Id);

    ws2.send(
      JSON.stringify({
        type: 'rtc_offer',
        targetPeerId: peer1Id,
        sdp: { type: 'offer', sdp: 'fake-sdp' },
      })
    );
    const relayedOffer = await ws1.waitFor((m) => m.type === 'rtc_offer');
    assert.equal(relayedOffer.fromPeerId, peer2Id);
    assert.equal(relayedOffer.sdp.sdp, 'fake-sdp');

    ws1.send(
      JSON.stringify({
        type: 'rtc_answer',
        targetPeerId: peer2Id,
        sdp: { type: 'answer', sdp: 'fake-answer' },
      })
    );
    const relayedAnswer = await ws2.waitFor((m) => m.type === 'rtc_answer');
    assert.equal(relayedAnswer.fromPeerId, peer1Id);

    ws1.send(JSON.stringify({ type: 'voice_leave' }));
    const peerLeft = await ws2.waitFor((m) => m.type === 'voice_peer_left');
    assert.equal(peerLeft.peerId, peer1Id);

    console.log('ALL SMOKE TESTS PASSED');
  } finally {
    if (ws1) ws1.close();
    if (ws2) ws2.close();
    await instance.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('SMOKE TEST FAILED:', err);
  process.exit(1);
});
