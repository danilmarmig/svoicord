window.SvoiSounds = (() => {
  let ctx = null;
  let enabled = localStorage.getItem('svoicord_sounds') !== '0';

  function getCtx() {
    if (!ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) ctx = new AudioCtx();
    }
    if (ctx && ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    return ctx;
  }

  function tone(freq, duration, type = 'sine', gainVal = 0.08, delay = 0) {
    if (!enabled) return;
    const c = getCtx();
    if (!c) return;
    const now = c.currentTime + delay;
    const osc = c.createOscillator();
    const gain = c.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(gainVal, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(gain);
    gain.connect(c.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  return {
    isEnabled: () => enabled,
    setEnabled: (val) => {
      enabled = Boolean(val);
      localStorage.setItem('svoicord_sounds', enabled ? '1' : '0');
    },
    playJoin: () => {
      tone(523.25, 0.12, 'triangle', 0.08, 0);
      tone(659.25, 0.16, 'triangle', 0.08, 0.09);
    },
    playLeave: () => {
      tone(523.25, 0.12, 'triangle', 0.07, 0);
      tone(392.0, 0.18, 'triangle', 0.07, 0.09);
    },
    playMute: (muted) => {
      tone(muted ? 320 : 480, 0.07, 'sine', 0.06, 0);
    },
    playMessage: () => {
      tone(740, 0.08, 'sine', 0.04, 0);
    },
  };
})();
