window.SvoiApi = (() => {
  const TOKEN_KEY = 'svoicord_token';

  function getToken() {
    return localStorage.getItem(TOKEN_KEY) || '';
  }

  function setToken(token) {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  }

  async function request(path, options = {}) {
    const headers = Object.assign({}, options.headers || {});
    const token = getToken();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    if (options.body && !(options.body instanceof FormData) && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }

    const res = await fetch(path, {
      ...options,
      headers,
      body:
        options.body && !(options.body instanceof FormData) && typeof options.body !== 'string'
          ? JSON.stringify(options.body)
          : options.body,
    });

    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }

    if (!res.ok) {
      const err = new Error((data && data.error) || `Ошибка запроса (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  return {
    getToken,
    setToken,
    getServerInfo: () => request('/api/server-info'),
    getRtcConfig: () => request('/api/rtc-config'),
    register: (body) => request('/api/auth/register', { method: 'POST', body }),
    login: (body) => request('/api/auth/login', { method: 'POST', body }),
    logout: () => request('/api/auth/logout', { method: 'POST' }),
    getMe: () => request('/api/auth/me'),
    updateMe: (body) => request('/api/auth/me', { method: 'PATCH', body }),
    updateAdminSettings: (body) => request('/api/admin/settings', { method: 'PATCH', body }),

    getGuilds: () => request('/api/guilds'),
    createGuild: (name) => request('/api/guilds', { method: 'POST', body: { name } }),
    joinGuild: (inviteCode) => request('/api/guilds/join', { method: 'POST', body: { inviteCode } }),
    getGuildMembers: (guildId) => request(`/api/guilds/${guildId}/members`),
    createChannel: (guildId, body) =>
      request(`/api/guilds/${guildId}/channels`, { method: 'POST', body }),
    deleteChannel: (channelId) => request(`/api/channels/${channelId}`, { method: 'DELETE' }),

    getMessages: (channelId, before = null) => {
      const qs = before ? `?limit=50&before=${encodeURIComponent(before)}` : '?limit=50';
      return request(`/api/channels/${channelId}/messages${qs}`);
    },
    sendMessage: (channelId, body) =>
      request(`/api/channels/${channelId}/messages`, { method: 'POST', body }),
    editMessage: (messageId, content) =>
      request(`/api/messages/${messageId}`, { method: 'PATCH', body: { content } }),
    deleteMessage: (messageId) => request(`/api/messages/${messageId}`, { method: 'DELETE' }),
    toggleReaction: (messageId, emoji) =>
      request(`/api/messages/${messageId}/reactions`, { method: 'POST', body: { emoji } }),

    uploadFile: (file) => {
      const fd = new FormData();
      fd.append('file', file);
      return request('/api/upload', { method: 'POST', body: fd });
    },
  };
})();
