window.SvoiRtc = (() => {
  class VoiceManager {
    constructor(opts) {
      this.sendWs = opts.sendWs;
      this.onStateChange = opts.onStateChange;
      this.onToast = opts.onToast;
      this.audioSinkEl = opts.audioSinkEl;

      this.myPeerId = null;
      this.channelId = null;
      this.iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];

      this.muted = false;
      this.deafened = false;
      this.cameraOn = false;
      this.screenOn = false;

      this.micDeviceId = localStorage.getItem('svoicord_mic_id') || '';
      this.outputDeviceId = localStorage.getItem('svoicord_out_id') || '';

      this.localMicStream = null;
      this.localCameraStream = null;
      this.localScreenStream = null;

      this.peers = new Map(); // peerId -> { pc, state, audioEl, remoteStreams, camStream, screenStream, volume, makingOffer, ignoreOffer, polite, vadTimer }
      this.audioCtx = null;
      this.localVadTimer = null;
      this.localSpeaking = false;
      this.lastSpeakingSent = 0;
    }

    setMyPeerId(id) {
      this.myPeerId = id;
    }

    setIceServers(servers) {
      if (Array.isArray(servers) && servers.length > 0) {
        this.iceServers = servers;
      }
    }

    isMediaSupported() {
      return Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
    }

    async join(channelId) {
      if (this.channelId === channelId) return;
      if (this.channelId) {
        this.leave(false);
      }

      this.channelId = channelId;

      if (!this.isMediaSupported()) {
        this.onToast(
          'Микрофон недоступен на незащищённом HTTP. Откройте сайт через localhost или HTTPS (например, tailscale serve). Подключение в режиме слушателя.',
          'error'
        );
      } else {
        await this.acquireMic();
      }

      this.sendWs({
        type: 'voice_join',
        channelId,
        muted: this.muted,
        deafened: this.deafened,
        cameraOn: false,
        screenOn: false,
      });
      this.onStateChange();
    }

    async acquireMic() {
      if (this.localMicStream) {
        this.localMicStream.getTracks().forEach((t) => t.stop());
        this.localMicStream = null;
      }
      if (!this.isMediaSupported()) return;

      try {
        const audioConstraint = this.micDeviceId
          ? { deviceId: { exact: this.micDeviceId }, echoCancellation: true, noiseSuppression: true }
          : { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
        this.localMicStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraint });
        this.applyMuteState();
        this.startLocalVad();
      } catch (err) {
        console.warn('Mic access denied/unavailable:', err);
        this.muted = true;
        this.onToast('Микрофон не найден или доступ запрещён — вы подключены как слушатель.', 'error');
      }
    }

    startLocalVad() {
      if (this.localVadTimer) clearInterval(this.localVadTimer);
      if (!this.localMicStream) return;
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;

      if (!this.audioCtx) this.audioCtx = new AudioCtx();
      if (this.audioCtx.state === 'suspended') {
        this.audioCtx.resume().catch(() => {});
      }

      const source = this.audioCtx.createMediaStreamSource(this.localMicStream);
      const analyser = this.audioCtx.createAnalyser();
      analyser.fftSize = 512;
      source.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);

      this.localVadTimer = setInterval(() => {
        if (!this.channelId || this.muted || this.deafened) {
          if (this.localSpeaking) {
            this.localSpeaking = false;
            this.sendWs({ type: 'voice_update', speaking: false });
            this.onStateChange();
          }
          return;
        }
        analyser.getByteFrequencyData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) sum += data[i];
        const avg = sum / data.length;
        const speaking = avg > 14;
        const now = Date.now();
        if (speaking !== this.localSpeaking || (speaking && now - this.lastSpeakingSent > 1200)) {
          this.localSpeaking = speaking;
          this.lastSpeakingSent = now;
          this.sendWs({ type: 'voice_update', speaking });
          this.onStateChange();
        }
      }, 120);
    }

    applyMuteState() {
      const effectiveMuted = this.muted || this.deafened;
      if (this.localMicStream) {
        for (const track of this.localMicStream.getAudioTracks()) {
          track.enabled = !effectiveMuted;
        }
      }
      for (const p of this.peers.values()) {
        if (p.audioEl) {
          p.audioEl.muted = this.deafened;
        }
      }
    }

    toggleMute() {
      if (this.deafened && this.muted) {
        this.deafened = false;
      }
      this.muted = !this.muted;
      this.applyMuteState();
      if (this.channelId) {
        this.sendWs({ type: 'voice_update', muted: this.muted, deafened: this.deafened });
      }
      window.SvoiSounds.playMute(this.muted);
      this.onStateChange();
    }

    toggleDeafen() {
      this.deafened = !this.deafened;
      if (this.deafened) this.muted = true;
      else this.muted = false;
      this.applyMuteState();
      if (this.channelId) {
        this.sendWs({ type: 'voice_update', muted: this.muted, deafened: this.deafened });
      }
      window.SvoiSounds.playMute(this.deafened);
      this.onStateChange();
    }

    async toggleCamera() {
      if (!this.channelId) return;
      if (this.cameraOn) {
        this.stopCamera();
        return;
      }
      if (!this.isMediaSupported()) {
        this.onToast('Камера доступна только по HTTPS или на localhost.', 'error');
        return;
      }
      try {
        this.localCameraStream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
        });
        const track = this.localCameraStream.getVideoTracks()[0];
        track.onended = () => {
          if (this.cameraOn) this.stopCamera();
        };
        this.cameraOn = true;
        for (const peer of this.peers.values()) {
          peer.camSender = peer.pc.addTrack(track, this.localCameraStream);
        }
        this.sendWs({ type: 'voice_update', cameraOn: true });
        this.onStateChange();
      } catch (err) {
        this.onToast('Не удалось включить камеру: ' + (err.message || 'нет доступа'), 'error');
      }
    }

    stopCamera() {
      if (this.localCameraStream) {
        for (const peer of this.peers.values()) {
          if (peer.camSender) {
            try {
              peer.pc.removeTrack(peer.camSender);
            } catch {}
            peer.camSender = null;
          }
        }
        this.localCameraStream.getTracks().forEach((t) => t.stop());
        this.localCameraStream = null;
      }
      this.cameraOn = false;
      if (this.channelId) {
        this.sendWs({ type: 'voice_update', cameraOn: false });
      }
      this.onStateChange();
    }

    async toggleScreen() {
      if (!this.channelId) return;
      if (this.screenOn) {
        this.stopScreen();
        return;
      }
      if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
        this.onToast('Демонстрация экрана доступна только по HTTPS или на localhost.', 'error');
        return;
      }
      try {
        this.localScreenStream = await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: 30 } },
          audio: true,
        });
        const vTrack = this.localScreenStream.getVideoTracks()[0];
        const aTrack = this.localScreenStream.getAudioTracks()[0] || null;
        vTrack.onended = () => {
          if (this.screenOn) this.stopScreen();
        };
        this.screenOn = true;
        for (const peer of this.peers.values()) {
          peer.screenVideoSender = peer.pc.addTrack(vTrack, this.localScreenStream);
          if (aTrack) {
            peer.screenAudioSender = peer.pc.addTrack(aTrack, this.localScreenStream);
          }
        }
        this.sendWs({ type: 'voice_update', screenOn: true });
        this.onStateChange();
      } catch (err) {
        if (err && err.name !== 'AbortError' && err.name !== 'NotAllowedError') {
          this.onToast('Ошибка захвата экрана: ' + err.message, 'error');
        }
      }
    }

    stopScreen() {
      if (this.localScreenStream) {
        for (const peer of this.peers.values()) {
          if (peer.screenVideoSender) {
            try {
              peer.pc.removeTrack(peer.screenVideoSender);
            } catch {}
            peer.screenVideoSender = null;
          }
          if (peer.screenAudioSender) {
            try {
              peer.pc.removeTrack(peer.screenAudioSender);
            } catch {}
            peer.screenAudioSender = null;
          }
        }
        this.localScreenStream.getTracks().forEach((t) => t.stop());
        this.localScreenStream = null;
      }
      this.screenOn = false;
      if (this.channelId) {
        this.sendWs({ type: 'voice_update', screenOn: false });
      }
      this.onStateChange();
    }

    leave(notifyServer = true) {
      if (this.localVadTimer) {
        clearInterval(this.localVadTimer);
        this.localVadTimer = null;
      }
      this.localSpeaking = false;
      this.stopCamera();
      this.stopScreen();
      if (this.localMicStream) {
        this.localMicStream.getTracks().forEach((t) => t.stop());
        this.localMicStream = null;
      }

      for (const peerId of Array.from(this.peers.keys())) {
        this.removePeer(peerId);
      }

      const hadChannel = Boolean(this.channelId);
      this.channelId = null;

      if (notifyServer && hadChannel) {
        this.sendWs({ type: 'voice_leave' });
      }
      this.onStateChange();
    }

    onVoiceJoined(msg) {
      if (msg.channelId !== this.channelId) return;
      window.SvoiSounds.playJoin();
      for (const peerInfo of msg.peers || []) {
        this.ensurePeer(peerInfo);
      }
      this.onStateChange();
    }

    onPeerJoined(msg) {
      if (msg.channelId !== this.channelId || !msg.peer) return;
      if (msg.peer.peerId === this.myPeerId) return;
      window.SvoiSounds.playJoin();
      this.ensurePeer(msg.peer);
      this.onStateChange();
    }

    onPeerLeft(msg) {
      if (msg.channelId !== this.channelId) return;
      this.removePeer(msg.peerId);
      window.SvoiSounds.playLeave();
      this.onStateChange();
    }

    ensurePeer(peerInfo) {
      const peerId = peerInfo.peerId;
      if (this.peers.has(peerId)) {
        this.peers.get(peerId).state = peerInfo;
        return this.peers.get(peerId);
      }

      const pc = new RTCPeerConnection({ iceServers: this.iceServers });
      const audioEl = document.createElement('audio');
      audioEl.autoplay = true;
      audioEl.playsInline = true;
      audioEl.muted = this.deafened;
      const savedVol = Number(localStorage.getItem(`svoicord_vol_${peerInfo.userId}`) || '1');
      audioEl.volume = Number.isFinite(savedVol) ? Math.min(1, Math.max(0, savedVol)) : 1;
      if (this.outputDeviceId && typeof audioEl.setSinkId === 'function') {
        audioEl.setSinkId(this.outputDeviceId).catch(() => {});
      }
      this.audioSinkEl.appendChild(audioEl);

      const entry = {
        peerId,
        state: peerInfo,
        pc,
        audioEl,
        audioStream: new MediaStream(),
        videoStreams: new Map(), // streamId -> MediaStream
        volume: audioEl.volume,
        polite: String(this.myPeerId || '') < String(peerId),
        makingOffer: false,
        ignoreOffer: false,
        camSender: null,
        screenVideoSender: null,
        screenAudioSender: null,
      };
      this.peers.set(peerId, entry);

      // Attach local tracks if active
      if (this.localMicStream) {
        for (const t of this.localMicStream.getAudioTracks()) {
          pc.addTrack(t, this.localMicStream);
        }
      }
      if (this.localCameraStream) {
        for (const t of this.localCameraStream.getVideoTracks()) {
          entry.camSender = pc.addTrack(t, this.localCameraStream);
        }
      }
      if (this.localScreenStream) {
        for (const t of this.localScreenStream.getVideoTracks()) {
          entry.screenVideoSender = pc.addTrack(t, this.localScreenStream);
        }
        for (const t of this.localScreenStream.getAudioTracks()) {
          entry.screenAudioSender = pc.addTrack(t, this.localScreenStream);
        }
      }

      pc.onicecandidate = ({ candidate }) => {
        if (candidate) {
          this.sendWs({ type: 'rtc_ice', targetPeerId: peerId, candidate });
        }
      };

      pc.onnegotiationneeded = async () => {
        try {
          entry.makingOffer = true;
          await pc.setLocalDescription();
          this.sendWs({
            type: 'rtc_offer',
            targetPeerId: peerId,
            sdp: pc.localDescription,
          });
        } catch (err) {
          console.error('Negotiation error:', err);
        } finally {
          entry.makingOffer = false;
        }
      };

      pc.ontrack = ({ track, streams }) => {
        if (track.kind === 'audio') {
          entry.audioStream.addTrack(track);
          entry.audioEl.srcObject = entry.audioStream;
          entry.audioEl.play().catch(() => {});
          track.onended = () => {
            entry.audioStream.removeTrack(track);
          };
        } else if (track.kind === 'video') {
          const stream = streams[0] || new MediaStream([track]);
          entry.videoStreams.set(stream.id, stream);
          const cleanup = () => {
            entry.videoStreams.delete(stream.id);
            this.onStateChange();
          };
          track.onended = cleanup;
          track.onmute = () => {
            // Delay slight check in case mute is permanent track removal
            setTimeout(() => {
              if (track.readyState === 'ended') cleanup();
            }, 300);
          };
          this.onStateChange();
        }
      };

      pc.oniceconnectionstatechange = () => {
        if (pc.iceConnectionState === 'failed') {
          pc.restartIce();
        }
      };

      return entry;
    }

    async handleSignal(msg) {
      if (msg.channelId !== this.channelId) return;
      let entry = this.peers.get(msg.fromPeerId);
      if (!entry) {
        entry = this.ensurePeer({
          peerId: msg.fromPeerId,
          userId: msg.fromUserId,
          displayName: 'Участник',
          avatarColor: '#5865f2',
        });
      }
      const pc = entry.pc;

      try {
        if (msg.type === 'rtc_offer' || msg.type === 'rtc_answer') {
          const description = msg.sdp;
          const offerCollision =
            description.type === 'offer' &&
            (entry.makingOffer || pc.signalingState !== 'stable');
          entry.ignoreOffer = !entry.polite && offerCollision;
          if (entry.ignoreOffer) return;

          await pc.setRemoteDescription(description);
          if (description.type === 'offer') {
            await pc.setLocalDescription();
            this.sendWs({
              type: 'rtc_answer',
              targetPeerId: entry.peerId,
              sdp: pc.localDescription,
            });
          }
        } else if (msg.type === 'rtc_ice') {
          try {
            await pc.addIceCandidate(msg.candidate);
          } catch (err) {
            if (!entry.ignoreOffer) throw err;
          }
        }
      } catch (err) {
        console.error('RTC signal error:', err);
      }
    }

    removePeer(peerId) {
      const entry = this.peers.get(peerId);
      if (!entry) return;
      try {
        entry.pc.close();
      } catch {}
      if (entry.audioEl && entry.audioEl.parentNode) {
        entry.audioEl.srcObject = null;
        entry.audioEl.parentNode.removeChild(entry.audioEl);
      }
      this.peers.delete(peerId);
    }

    setPeerVolume(peerId, volume) {
      const entry = this.peers.get(peerId);
      if (!entry) return;
      const v = Math.min(1, Math.max(0, Number(volume)));
      entry.volume = v;
      if (entry.audioEl) entry.audioEl.volume = v;
      if (entry.state && entry.state.userId) {
        localStorage.setItem(`svoicord_vol_${entry.state.userId}`, String(v));
      }
    }

    async setMicDevice(deviceId) {
      this.micDeviceId = deviceId || '';
      localStorage.setItem('svoicord_mic_id', this.micDeviceId);
      if (this.channelId) {
        await this.acquireMic();
        if (this.localMicStream) {
          const newTrack = this.localMicStream.getAudioTracks()[0];
          for (const entry of this.peers.values()) {
            const sender = entry.pc.getSenders().find((s) => s.track && s.track.kind === 'audio');
            if (sender && newTrack) {
              await sender.replaceTrack(newTrack);
            }
          }
        }
      }
    }

    async setOutputDevice(deviceId) {
      this.outputDeviceId = deviceId || '';
      localStorage.setItem('svoicord_out_id', this.outputDeviceId);
      for (const entry of this.peers.values()) {
        if (entry.audioEl && typeof entry.audioEl.setSinkId === 'function') {
          await entry.audioEl.setSinkId(this.outputDeviceId).catch(() => {});
        }
      }
    }
  }

  return { VoiceManager };
})();
