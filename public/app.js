const CRED_STORAGE_KEY = 'dual_duplex_credentials_v1';

const el = {
  statusDot: document.getElementById('statusDot'),
  providerSelect: document.getElementById('providerSelect'),
  modelSelect: document.getElementById('modelSelect'),
  voiceSelect: document.getElementById('voiceSelect'),
  settingsBtn: document.getElementById('settingsBtn'),
  voiceOrb: document.getElementById('voiceOrb'),
  stateLabel: document.getElementById('stateLabel'),
  providerMeta: document.getElementById('providerMeta'),
  callBtn: document.getElementById('callBtn'),
  muteBtn: document.getElementById('muteBtn'),
  interruptBtn: document.getElementById('interruptBtn'),
  noticeBar: document.getElementById('noticeBar'),
  transcriptList: document.getElementById('transcriptList'),
  clearBtn: document.getElementById('clearBtn'),
  textForm: document.getElementById('textForm'),
  textInput: document.getElementById('textInput'),
  sendTextBtn: document.getElementById('sendTextBtn'),
  settingsModal: document.getElementById('settingsModal'),
  closeSettingsBtn: document.getElementById('closeSettingsBtn'),
  saveSettingsBtn: document.getElementById('saveSettingsBtn'),
  credentialFields: document.getElementById('credentialFields'),
  systemPromptInput: document.getElementById('systemPromptInput'),
  remoteAudio: document.getElementById('remoteAudio'),
};

const state = {
  providers: [],
  selectedProviderId: 'mock',
  defaultSystemPrompt: '',
  credentialsByProvider: loadSavedCredentials(),
  inCall: false,
  starting: false,
  muted: false,
  agentState: 'idle',
  // WebRTC handles
  pc: null,
  dc: null,
  peerId: null,
  mediaStream: null,
  // Audio level visualization
  meterCtx: null,
  localAnalyser: null,
  remoteAnalyser: null,
  meterRaf: 0,
  // Streaming transcript bubble tracking (separated by role)
  assistantBubble: null,
  userBubble: null,
};

function loadSavedCredentials() {
  try {
    return JSON.parse(sessionStorage.getItem(CRED_STORAGE_KEY) || '{}');
  } catch {
    return {};
  }
}

function saveCredentials() {
  try {
    sessionStorage.setItem(CRED_STORAGE_KEY, JSON.stringify(state.credentialsByProvider));
  } catch {
    // ignore storage errors
  }
}

function getSelectedProvider() {
  return state.providers.find((p) => p.id === state.selectedProviderId) || state.providers[0];
}

function showNotice(message, type = 'error') {
  el.noticeBar.textContent = message;
  el.noticeBar.className = `notice-bar ${type === 'info' ? 'info' : ''}`;
  el.noticeBar.hidden = !message;
}

function setAgentState(nextState) {
  state.agentState = nextState;
  el.voiceOrb.dataset.state = nextState;

  const labels = {
    idle: '待机中 · 点击下方开始 WebRTC 全双工对话',
    connecting: '正在建立 WebRTC 连接并初始化模型...',
    listening: '聆听中 (WebRTC Opus) · 你可以直接说话',
    thinking: '思考中...',
    speaking: '回复中 (WebRTC Opus) · 随时说话即可打断',
  };
  el.stateLabel.textContent = labels[nextState] || nextState;
}

function updateOrbScale(rms) {
  const boost = Math.min(0.28, rms * 2.2);
  const core = el.voiceOrb.querySelector('.orb-core');
  const ring = el.voiceOrb.querySelector('.orb-ring');
  if (core) core.style.transform = `scale(${1 + boost})`;
  if (ring) ring.style.transform = `scale(${1 + boost * 1.4})`;
}

function appendSystemMessage(text) {
  clearEmptyHint();
  const div = document.createElement('div');
  div.className = 'msg system';
  div.textContent = text;
  el.transcriptList.appendChild(div);
  el.transcriptList.scrollTop = el.transcriptList.scrollHeight;
}

function handleTranscript({ role, text, isFinal }) {
  clearEmptyHint();
  if (role === 'assistant') {
    if (!isFinal) {
      if (!state.assistantBubble) {
        const div = document.createElement('div');
        div.className = 'msg assistant';
        el.transcriptList.appendChild(div);
        state.assistantBubble = div;
      }
      state.assistantBubble.textContent += text;
    } else {
      if (state.assistantBubble) {
        state.assistantBubble.textContent = text;
        state.assistantBubble = null;
      } else {
        const div = document.createElement('div');
        div.className = 'msg assistant';
        div.textContent = text;
        el.transcriptList.appendChild(div);
      }
    }
  } else {
    if (!isFinal) {
      if (!state.userBubble) {
        const div = document.createElement('div');
        div.className = 'msg user';
        el.transcriptList.appendChild(div);
        state.userBubble = div;
      }
      state.userBubble.textContent += text;
    } else {
      if (state.userBubble) {
        state.userBubble.textContent = text;
        state.userBubble = null;
      } else {
        const div = document.createElement('div');
        div.className = 'msg user';
        div.textContent = text;
        el.transcriptList.appendChild(div);
      }
    }
  }
  el.transcriptList.scrollTop = el.transcriptList.scrollHeight;
}

function clearEmptyHint() {
  const hint = el.transcriptList.querySelector('.empty-hint');
  if (hint) hint.remove();
}

function renderProviderSelectors() {
  el.providerSelect.innerHTML = '';
  for (const p of state.providers) {
    const opt = document.createElement('option');
    opt.value = p.id;
    const badge = p.id === 'mock' ? '免 Key' : p.envConfigured ? '已配 .env' : '需填 Key';
    opt.textContent = `${p.displayName} [${badge}]`;
    el.providerSelect.appendChild(opt);
  }
  el.providerSelect.value = state.selectedProviderId;
  renderModelAndVoiceSelectors();
}

function renderModelAndVoiceSelectors() {
  const provider = getSelectedProvider();
  if (!provider) return;

  el.modelSelect.innerHTML = '';
  const models = provider.availableModels.includes(provider.defaultModel)
    ? provider.availableModels
    : [provider.defaultModel, ...provider.availableModels];
  for (const m of models) {
    const opt = document.createElement('option');
    opt.value = m;
    opt.textContent = m || '(自动发现)';
    el.modelSelect.appendChild(opt);
  }
  el.modelSelect.value = provider.defaultModel;

  el.voiceSelect.innerHTML = '';
  const voices = provider.availableVoices.includes(provider.defaultVoice)
    ? provider.availableVoices
    : [provider.defaultVoice, ...provider.availableVoices];
  for (const v of voices) {
    const opt = document.createElement('option');
    opt.value = v;
    opt.textContent = v;
    el.voiceSelect.appendChild(opt);
  }
  el.voiceSelect.value = provider.defaultVoice;

  el.providerMeta.textContent = `${provider.description} · WebRTC 48kHz Opus 接入`;
  renderCredentialInputs();
}

function renderCredentialInputs() {
  const provider = getSelectedProvider();
  el.credentialFields.innerHTML = '';
  if (!provider || provider.credentialFields.length === 0) {
    const p = document.createElement('p');
    p.className = 'modal-tip';
    p.textContent = '当前适配器无需任何 API Key，可直接开始通话。';
    el.credentialFields.appendChild(p);
    return;
  }

  const saved = state.credentialsByProvider[provider.id] || {};
  for (const field of provider.credentialFields) {
    const label = document.createElement('label');
    label.className = 'field';
    const span = document.createElement('span');
    span.textContent = field.label;
    const input = document.createElement('input');
    input.type = field.secret ? 'password' : 'text';
    input.dataset.credKey = field.key;
    input.placeholder = field.placeholder || '';
    input.value = saved[field.key] || '';
    label.append(span, input);
    el.credentialFields.appendChild(label);
  }
}

function buildCurrentSessionConfig() {
  const provider = getSelectedProvider();
  return {
    model: el.modelSelect.value,
    voice: el.voiceSelect.value,
    systemPrompt: el.systemPromptInput.value.trim() || state.defaultSystemPrompt,
    credentials: state.credentialsByProvider[provider.id] || {},
  };
}

// --- Audio Level Meter (drives orb animation without touching WebRTC audio path) ---

function startAudioMeter(localStream) {
  stopAudioMeter();
  try {
    state.meterCtx = new AudioContext();
    const localSrc = state.meterCtx.createMediaStreamSource(localStream);
    state.localAnalyser = state.meterCtx.createAnalyser();
    state.localAnalyser.fftSize = 256;
    localSrc.connect(state.localAnalyser);

    const data = new Uint8Array(state.localAnalyser.fftSize);
    const loop = () => {
      if (!state.inCall) return;
      const activeAnalyser =
        state.agentState === 'speaking' && state.remoteAnalyser
          ? state.remoteAnalyser
          : state.localAnalyser;
      if (activeAnalyser) {
        activeAnalyser.getByteTimeDomainData(data);
        let sumSq = 0;
        for (let i = 0; i < data.length; i++) {
          const v = (data[i] - 128) / 128;
          sumSq += v * v;
        }
        updateOrbScale(Math.sqrt(sumSq / data.length));
      }
      state.meterRaf = requestAnimationFrame(loop);
    };
    state.meterRaf = requestAnimationFrame(loop);
  } catch {
    // visualizer is optional
  }
}

function attachRemoteMeter(remoteStream) {
  if (!state.meterCtx) return;
  try {
    const remoteSrc = state.meterCtx.createMediaStreamSource(remoteStream);
    state.remoteAnalyser = state.meterCtx.createAnalyser();
    state.remoteAnalyser.fftSize = 256;
    remoteSrc.connect(state.remoteAnalyser);
  } catch {
    // optional
  }
}

function stopAudioMeter() {
  if (state.meterRaf) {
    cancelAnimationFrame(state.meterRaf);
    state.meterRaf = 0;
  }
  state.localAnalyser = null;
  state.remoteAnalyser = null;
  if (state.meterCtx) {
    void state.meterCtx.close().catch(() => {});
    state.meterCtx = null;
  }
  updateOrbScale(0);
}

// --- Native WebRTC PeerConnection + DataChannel ---

function waitForIceGathering(pc, timeoutMs = 600) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    let settleTimer = null;
    const finish = () => {
      clearTimeout(maxTimer);
      if (settleTimer) clearTimeout(settleTimer);
      pc.removeEventListener('icegatheringstatechange', onChange);
      pc.removeEventListener('icecandidate', onCandidate);
      resolve();
    };
    const maxTimer = setTimeout(finish, timeoutMs);
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const onCandidate = (evt) => {
      if (!evt.candidate) {
        finish();
      } else if (!settleTimer) {
        // Once we have a local host candidate, wait briefly for any sibling candidate then proceed
        settleTimer = setTimeout(finish, 80);
      }
    };
    pc.addEventListener('icegatheringstatechange', onChange);
    pc.addEventListener('icecandidate', onCandidate);
  });
}

function sendControl(payload) {
  if (state.dc && state.dc.readyState === 'open') {
    state.dc.send(JSON.stringify(payload));
  }
}

function handleServerControlMessage(msg) {
  switch (msg.type) {
    case 'session.ready':
      showNotice('', 'info');
      appendSystemMessage(`WebRTC 已连接：${msg.capabilities.displayName} (${msg.model})`);
      break;
    case 'session.stopped':
      if (state.inCall) {
        void stopCall();
        if (msg.reason) {
          showNotice(`上游会话已结束：${msg.reason}`, 'info');
        }
      } else {
        setAgentState('idle');
      }
      break;
    case 'agent.state':
      if (msg.state === 'listening') {
        state.assistantBubble = null;
      }
      setAgentState(msg.state);
      break;
    case 'agent.interrupted':
      state.assistantBubble = null;
      break;
    case 'transcript':
      handleTranscript(msg);
      break;
    case 'error':
      showNotice(msg.message || '模型连接发生错误', 'error');
      break;
    default:
      break;
  }
}

async function startCall() {
  if (state.inCall || state.starting) return;
  state.starting = true;
  el.callBtn.disabled = true;
  showNotice('');
  setAgentState('connecting');

  let mediaStream = null;
  let pc = null;
  let createdPeerId = null;

  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    pc = new RTCPeerConnection();
    for (const track of mediaStream.getAudioTracks()) {
      pc.addTrack(track, mediaStream);
    }

    const dc = pc.createDataChannel('control', { ordered: true });
    dc.onmessage = (event) => {
      if (state.dc !== dc) return;
      try {
        handleServerControlMessage(JSON.parse(event.data));
      } catch {
        // ignore malformed json
      }
    };
    dc.onopen = () => {
      if (state.dc !== dc) return;
      sendControl({
        type: 'session.start',
        provider: state.selectedProviderId,
        config: buildCurrentSessionConfig(),
      });
    };
    dc.onclose = () => {
      if (state.dc !== dc) return;
      if (state.inCall) {
        void stopCall();
        showNotice('WebRTC 控制通道已断开', 'error');
      }
    };

    pc.ontrack = (event) => {
      if (state.pc !== pc) return;
      const remoteStream = event.streams[0] || new MediaStream([event.track]);
      el.remoteAudio.srcObject = remoteStream;
      void el.remoteAudio.play().catch(() => {});
      attachRemoteMeter(remoteStream);
    };

    pc.onconnectionstatechange = () => {
      if (state.pc !== pc) return;
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        if (state.inCall) {
          void stopCall();
          showNotice('WebRTC 连接已断开', 'error');
        }
      }
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc);

    const res = await fetch('/api/webrtc/offer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sdp: pc.localDescription.sdp,
        type: 'offer',
      }),
    });

    const answer = await res.json();
    if (!res.ok || !answer.sdp) {
      throw new Error(answer.error || `WebRTC 信令失败 (HTTP ${res.status})`);
    }

    createdPeerId = answer.peerId;
    state.mediaStream = mediaStream;
    state.pc = pc;
    state.dc = dc;
    state.peerId = answer.peerId;
    state.inCall = true;
    state.muted = false;

    await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
    startAudioMeter(mediaStream);
  } catch (err) {
    if (createdPeerId) {
      void fetch(`/api/webrtc/peer/${encodeURIComponent(createdPeerId)}`, {
        method: 'DELETE',
      }).catch(() => {});
    }
    if (pc) pc.close();
    if (mediaStream) {
      for (const t of mediaStream.getTracks()) t.stop();
    }
    state.pc = null;
    state.dc = null;
    state.peerId = null;
    state.mediaStream = null;
    state.inCall = false;
    setAgentState('idle');
    showNotice(`无法启动 WebRTC 通话：${err.message || err}`);
  } finally {
    state.starting = false;
    el.callBtn.disabled = false;
    updateCallControlsUI();
  }
}

async function stopCall() {
  const peerId = state.peerId;
  const pc = state.pc;
  const dc = state.dc;
  const mediaStream = state.mediaStream;

  state.inCall = false;
  state.muted = false;
  state.peerId = null;
  state.pc = null;
  state.dc = null;
  state.mediaStream = null;
  state.assistantBubble = null;
  state.userBubble = null;

  stopAudioMeter();

  if (dc && dc.readyState === 'open') {
    try {
      dc.send(JSON.stringify({ type: 'session.stop' }));
    } catch {
      // ignore
    }
  }
  if (pc) {
    try {
      pc.close();
    } catch {
      // ignore
    }
  }
  if (mediaStream) {
    for (const track of mediaStream.getTracks()) {
      track.stop();
    }
  }
  el.remoteAudio.srcObject = null;

  if (peerId) {
    void fetch(`/api/webrtc/peer/${encodeURIComponent(peerId)}`, { method: 'DELETE' }).catch(
      () => {},
    );
  }

  setAgentState('idle');
  updateCallControlsUI();
}

function hotSwitchCurrentAdapter() {
  if (!state.inCall) return;
  state.assistantBubble = null;
  state.userBubble = null;
  const provider = getSelectedProvider();
  showNotice(`正在热切换至 ${provider.displayName}...`, 'info');
  sendControl({
    type: 'session.switch',
    provider: state.selectedProviderId,
    config: buildCurrentSessionConfig(),
  });
}

function updateCallControlsUI() {
  el.statusDot.classList.toggle('active', state.inCall);
  el.callBtn.textContent = state.inCall ? '挂断通话' : '开始全双工通话';
  el.callBtn.className = `btn ${state.inCall ? 'btn-danger' : 'btn-primary'}`;
  el.muteBtn.disabled = !state.inCall;
  el.muteBtn.textContent = state.muted ? '取消静音' : '静音麦克风';
  el.interruptBtn.disabled = !state.inCall;
  el.textInput.disabled = !state.inCall;
  el.sendTextBtn.disabled = !state.inCall;
}

// --- Event Listeners ---

el.callBtn.addEventListener('click', () => {
  if (state.inCall) {
    void stopCall();
  } else {
    void startCall();
  }
});

el.muteBtn.addEventListener('click', () => {
  state.muted = !state.muted;
  if (state.mediaStream) {
    for (const track of state.mediaStream.getAudioTracks()) {
      track.enabled = !state.muted;
    }
  }
  updateCallControlsUI();
});

el.interruptBtn.addEventListener('click', () => {
  sendControl({ type: 'input.interrupt' });
});

el.providerSelect.addEventListener('change', () => {
  state.selectedProviderId = el.providerSelect.value;
  renderModelAndVoiceSelectors();
  hotSwitchCurrentAdapter();
});

el.modelSelect.addEventListener('change', () => {
  hotSwitchCurrentAdapter();
});

el.voiceSelect.addEventListener('change', () => {
  hotSwitchCurrentAdapter();
});

el.clearBtn.addEventListener('click', () => {
  el.transcriptList.innerHTML = '';
  state.assistantBubble = null;
  state.userBubble = null;
});

el.textForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = el.textInput.value.trim();
  if (!text || !state.inCall) return;
  sendControl({ type: 'input.text', text });
  el.textInput.value = '';
});

el.settingsBtn.addEventListener('click', () => {
  renderCredentialInputs();
  el.settingsModal.hidden = false;
});

el.closeSettingsBtn.addEventListener('click', () => {
  el.settingsModal.hidden = true;
});

el.saveSettingsBtn.addEventListener('click', () => {
  const provider = getSelectedProvider();
  if (provider) {
    const inputs = el.credentialFields.querySelectorAll('input[data-cred-key]');
    const creds = {};
    inputs.forEach((input) => {
      const val = input.value.trim();
      if (val) creds[input.dataset.credKey] = val;
    });
    state.credentialsByProvider[provider.id] = creds;
    saveCredentials();
  }
  el.settingsModal.hidden = true;
  if (state.inCall) {
    hotSwitchCurrentAdapter();
  }
});

// --- Bootstrap ---

async function init() {
  el.callBtn.disabled = true;
  try {
    const res = await fetch('/api/providers');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    state.providers = data.providers;
    state.selectedProviderId = data.defaultProvider || 'mock';
    state.defaultSystemPrompt = data.defaultSystemPrompt || '';
    el.systemPromptInput.value = state.defaultSystemPrompt;
    renderProviderSelectors();
    el.callBtn.disabled = false;
    updateCallControlsUI();
  } catch (err) {
    showNotice(`初始化模型列表失败：${err.message || err}`);
  }
}

void init();
