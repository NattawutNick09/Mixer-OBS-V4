// ============================================
//  OBS Audio Mixer
//  Uses obs-websocket-js v5
// ============================================

const obs = new OBSWebSocket();

let isConnected   = false;
let channels      = [];   // { inputName, inputKind, volumeDb, muted, monitoring }
let vuIntervalId  = null;
let busSyncIntervalId = null;
let isBusSyncing  = false;
const pendingVolumeUpdates = new Map();
const volumeUpdateTimers = new Map();
const draggingChannels = new Set();
const recentlyDragged = new Map();
const VOLUME_UPDATE_INTERVAL_MS = 33;

// =============================================
//  AUDIO MONITOR BUS STATE
// =============================================
const AUDIO_MONITOR_KIND = 'audio_monitor';
const BUS_MAIN = 'MAIN';
const BUS_MUTE_NOT_LINKED   = 0; // MUTE_NEVER ("Not linked")
const BUS_MUTE_MAIN_PROGRAM = 4; // MUTE_NOT_PROGRAM ("Linked to in the main program")

let activeBus = BUS_MAIN;
let customBuses = JSON.parse(localStorage.getItem('customBuses') || '[]'); // ['Bus A', ...]
let busDevicePrefs = JSON.parse(localStorage.getItem('busDevicePrefs') || '{}'); // { busName: { device, deviceName } }
let knownAudioDevices = [{ device: 'default', deviceName: 'Default' }];
let restartMacros = JSON.parse(localStorage.getItem('restartMacros') || '[]'); // [{ id, name, sources }]
let editingMacroId = null;

// =============================================
//  VU METER CONFIG
//  Segments mapped from 0dB (top) to -60dB (bottom)
// =============================================
const VU_SEGMENTS = 24;   // number of LED-style segments per column
// seg-0 = bottom (quietest), seg-23 = top (loudest)
// top  3 segs = red   (0dB ~ -3dB)
// next 4 segs = yellow(-3 ~ -18dB)
// rest 17 segs = green (-18 ~ -60dB)
const SEG_DB_MAX   =   0;
const SEG_DB_MIN   = -60;

// Convert linear volume (0-1 OBS mul) → dB
function mulToDb(mul) {
    if (mul <= 0) return -Infinity;
    return 20 * Math.log10(mul);
}

// Convert dB → 0-100 fader position using OBS Studio's OBS_FADER_LOG curve
function dbToFader(db) {
    return dbToAudioMonitorVol(db);
}

// Convert 0-100 fader position → dB using OBS Studio's OBS_FADER_LOG curve
function faderToDb(pos) {
    return audioMonitorVolToDb(pos);
}

// Convert dB → multiplier
function dbToMul(db) {
    if (!isFinite(db) || db <= -100) return 0;
    return Math.pow(10, db / 20);
}

// =============================================
//  OBS AUDIO MONITOR LOG VOLUME CONVERSION
//  Matches exeldro/obs-audio-monitor (LOG_OFFSET_DB=6, LOG_RANGE_DB=96)
// =============================================
const AM_LOG_OFFSET_DB  = 6.0;
const AM_LOG_RANGE_DB   = 96.0;
const AM_LOG_OFFSET_VAL = -Math.log10(AM_LOG_OFFSET_DB);
const AM_LOG_RANGE_VAL  = -Math.log10(AM_LOG_RANGE_DB + AM_LOG_OFFSET_DB);

function audioMonitorVolToDb(volPct) {
    const def = (Number(volPct) || 0) / 100;
    if (def >= 1) return 0;
    if (def <= 0) return -Infinity;
    return -(AM_LOG_RANGE_DB + AM_LOG_OFFSET_DB) *
        Math.pow((AM_LOG_RANGE_DB + AM_LOG_OFFSET_DB) / AM_LOG_OFFSET_DB, -def) +
        AM_LOG_OFFSET_DB;
}

function dbToAudioMonitorVol(db) {
    if (!isFinite(db) || db <= -AM_LOG_RANGE_DB) return 0;
    if (db >= 0) return 100;
    const def = (-Math.log10(-db + AM_LOG_OFFSET_DB) - AM_LOG_RANGE_VAL) /
        (AM_LOG_OFFSET_VAL - AM_LOG_RANGE_VAL);
    return Math.max(0, Math.min(100, def * 100));
}

function audioMonitorVolToMul(volPct) {
    return dbToMul(audioMonitorVolToDb(volPct));
}

// Monitor type constants (OBS WebSocket v5)
const MONITOR_NONE       = 'OBS_MONITORING_TYPE_NONE';
const MONITOR_ONLY       = 'OBS_MONITORING_TYPE_MONITOR_ONLY';
const MONITOR_AND_OUTPUT = 'OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT';

function isMonitorEnabled(monitorType) {
    return monitorType === MONITOR_ONLY || monitorType === MONITOR_AND_OUTPUT;
}

// ============================================
//  OBS WS5 Event Subscription Flags
// ============================================
// Must explicitly request InputVolumeMeters (0x10000) on connect
const OBS_EVENT_SUBS =
    (1 << 0)  |  // General
    (1 << 1)  |  // Config
    (1 << 2)  |  // Scenes
    (1 << 3)  |  // Inputs
    (1 << 4)  |  // Transitions
    (1 << 5)  |  // Filters
    (1 << 6)  |  // Outputs
    (1 << 7)  |  // SceneItems
    (1 << 8)  |  // MediaInputs
    (1 << 16);   // InputVolumeMeters ← key flag for VU meters

// ============================================
//  CONNECTION
// ============================================

async function toggleConnect() {
    if (isConnected) {
        await disconnectOBS();
    } else {
        await connectOBS();
    }
}

async function connectOBS() {
    const host = document.getElementById('ws-host').value.trim() || '127.0.0.1';
    const port = document.getElementById('ws-port').value.trim() || '4455';
    const pass = document.getElementById('ws-pass').value.trim();
    const url  = `ws://${host}:${port}`;

    setStatus('connecting');

    try {
        await obs.connect(url, pass || undefined, {
            eventSubscriptions: OBS_EVENT_SUBS
        });
        console.log('[OBS Mixer] Connected! eventSubscriptions =', OBS_EVENT_SUBS, '(0x' + OBS_EVENT_SUBS.toString(16) + ')');
        setStatus('connected');
        await loadInputs();
        startVuPolling();
        startBusSyncPolling();
    } catch (e) {
        console.error('OBS Connect Error:', e);
        setStatus('disconnected');

        // Provide detailed error message
        let msg = `เชื่อมต่อไม่สำเร็จ\n\n`;
        const errMsg = (e.message || String(e)).toLowerCase();

        if (errMsg.includes('insecure') || errMsg.includes('mixed') || errMsg.includes('blocked')) {
            msg += `🔒 Browser บล็อก WebSocket (ws://) เนื่องจากความปลอดภัย\n\n`;
            msg += `วิธีแก้: เปิดหน้าเว็บผ่าน HTTP ปกติ (http://${host}:5501 หรือ :8080)`;
        } else if (errMsg.includes('timeout') || errMsg.includes('timed out')) {
            msg += `⏱️ หมดเวลา — ตรวจสอบว่า:\n`;
            msg += `• OBS เปิดอยู่บนเครื่อง ${host}\n`;
            msg += `• WebSocket Server เปิดอยู่ (Tools → WebSocket Settings)\n`;
            msg += `• Port ตรงกัน (${port})\n`;
            msg += `• มือถือกับ PC อยู่ WiFi เดียวกัน`;
        } else if (errMsg.includes('refused') || errMsg.includes('failed')) {
            msg += `❌ เชื่อมต่อถูกปฏิเสธ — ตรวจสอบว่า:\n`;
            msg += `• OBS เปิดอยู่\n`;
            msg += `• Tools → WebSocket Settings → Enable ✅\n`;
            msg += `• Port = ${port}\n`;
            msg += `• IP ${host} ถูกต้อง`;
        } else {
            msg += `Error: ${e.message || e}\n\n`;
            msg += `ตรวจสอบ:\n`;
            msg += `• OBS เปิดอยู่ + WebSocket Enable\n`;
            msg += `• IP: ${host}, Port: ${port}\n`;
            msg += `• มือถือกับ PC อยู่ WiFi เดียวกัน`;
        }

        alert(msg);
    }
}

async function disconnectOBS() {
    stopVuPolling();
    stopBusSyncPolling();
    clearPendingVolumeUpdates();
    try { await obs.disconnect(); } catch (_) {}
    setStatus('disconnected');
    resetUI();
}

obs.on('ConnectionClosed', () => {
    stopVuPolling();
    stopBusSyncPolling();
    clearPendingVolumeUpdates();
    setStatus('disconnected');
    resetUI();
});

// ============================================
//  OBS EVENT LISTENERS (realtime sync)
// ============================================

// Volume changed from OBS side
obs.on('InputVolumeChanged', (data) => {
    const ch = channels.find(c => c.inputName === data.inputName);
    if (!ch) return;
    ch.volumeDb = data.inputVolumeDb;
    ch.volumeMul = typeof data.inputVolumeMul === 'number'
        ? data.inputVolumeMul
        : dbToMul(data.inputVolumeDb);
    if (activeBus !== BUS_MAIN) return;
    if (draggingChannels.has(ch.inputName)) return;
    const lastDrag = recentlyDragged.get(ch.inputName) || 0;
    if (Date.now() - lastDrag < 200) return;
    updateFaderUI(ch);
});

// Mute toggled from OBS side
obs.on('InputMuteStateChanged', (data) => {
    const ch = channels.find(c => c.inputName === data.inputName);
    if (!ch) return;
    ch.muted = data.inputMuted;
    if (activeBus === BUS_MAIN) {
        updateMuteUI(ch);
        if (ch.muted && !isMonitorEnabled(ch.monitoring)) {
            const idx = channels.indexOf(ch);
            ch.vuL = -Infinity;
            ch.vuR = -Infinity;
            if (idx !== -1) drawVu(idx, -Infinity, -Infinity);
        }
    }
});

// Audio monitor type changed from OBS side
obs.on('InputAudioMonitorTypeChanged', (data) => {
    const ch = channels.find(c => c.inputName === data.inputName);
    if (!ch) return;
    ch.monitoring = data.monitorType || MONITOR_NONE;
    if (activeBus === BUS_MAIN) {
        updateMonitorUI(ch);
        if (ch.muted && !isMonitorEnabled(ch.monitoring)) {
            const idx = channels.indexOf(ch);
            ch.vuL = -Infinity;
            ch.vuR = -Infinity;
            if (idx !== -1) drawVu(idx, -Infinity, -Infinity);
        }
    }
});

// Audio Monitor plugin filter sync (Bus A, Bus B, ...)
obs.on('SourceFilterEnableStateChanged', (data) => {
    const ch = channels.find(c => c.inputName === data.sourceName);
    if (!ch || !ch.monitorFilters[data.filterName]) return;
    ch.monitorFilters[data.filterName].enabled = data.filterEnabled;
    if (activeBus === data.filterName) updateMuteUI(ch);
});

obs.on('SourceFilterSettingsChanged', (data) => {
    const ch = channels.find(c => c.inputName === data.sourceName);
    if (!ch || !ch.monitorFilters[data.filterName]) return;
    applyBusFilterState(ch, data.filterName, undefined, data.filterSettings || {});
});

obs.on('SourceFilterCreated', async (data) => {
    if (data.filterKind === AUDIO_MONITOR_KIND) {
        await loadInputs();
    }
});

obs.on('SourceFilterRemoved', async (data) => {
    const ch = channels.find(c => c.inputName === data.sourceName);
    if (ch && ch.monitorFilters[data.filterName]) {
        delete ch.monitorFilters[data.filterName];
        renderBusBar();
        renderMixer();
    }
});

// New input added while connected
obs.on('InputCreated', async () => { await loadInputs(); });
obs.on('InputRemoved', async () => { await loadInputs(); });
obs.on('InputNameChanged', async () => { await loadInputs(); });

// ============================================
//  STATUS UI
// ============================================

function setStatus(state) {
    const topbar = document.getElementById('topbar');
    const label  = document.getElementById('status-label');
    const btn    = document.getElementById('btn-connect');
    const pill   = document.getElementById('conn-host-pill');

    topbar?.classList.toggle('is-connected', state === 'connected');

    if (state === 'connected') {
        isConnected = true;
        label.textContent = 'Connected';
        btn.textContent   = 'Disconnect';
        btn.classList.add('connected');
        if (pill) {
            const host = document.getElementById('ws-host')?.value.trim() || '127.0.0.1';
            const port = document.getElementById('ws-port')?.value.trim() || '4455';
            pill.textContent = `${host}:${port}`;
            pill.classList.remove('hidden');
        }
    } else if (state === 'connecting') {
        isConnected = false;
        label.textContent = 'Connecting...';
        btn.textContent   = 'Cancel';
        btn.classList.remove('connected');
        pill?.classList.add('hidden');
    } else {
        isConnected = false;
        label.textContent = 'Disconnected';
        btn.textContent   = 'Connect';
        btn.classList.remove('connected');
        pill?.classList.add('hidden');
    }
}

function toggleConnectionControlsVisibility() {
    const controls = document.getElementById('connection-controls');
    const button = document.getElementById('btn-connection-visibility');
    if (!controls || !button) return;

    const isHidden = controls.classList.toggle('hidden');
    button.textContent = isHidden ? 'Show' : 'Hide';
    button.setAttribute('aria-pressed', String(isHidden));
}

function resetUI() {
    channels = [];
    activeBus = BUS_MAIN;
    document.getElementById('mixer-board').innerHTML = '';
    document.getElementById('bus-tools')?.classList.add('hidden');
    document.getElementById('hidden-badge')?.remove();
    closeHiddenModal();
    closeMacroModal();
    showState('empty');
}

function showState(state) {
    document.getElementById('empty-state').classList.toggle('hidden', state !== 'empty');
    document.getElementById('mixer-board').classList.toggle('hidden', state !== 'mixer');
    document.getElementById('bus-bar').classList.toggle('hidden', state !== 'mixer');
    document.getElementById('macro-bar').classList.toggle('hidden', state !== 'mixer');
}

// ============================================
//  LOAD INPUTS
// ============================================

async function loadSystemAudioOutputDevices(inputs) {
    knownAudioDevices = [{ device: 'default', deviceName: 'Default' }];

    const outputKinds = new Set([
        'wasapi_output_capture',
        'coreaudio_output_capture',
        'pulse_output_capture'
    ]);
    const candidates = inputs
        .filter(inp => outputKinds.has(inp.inputKind))
        .map(inp => inp.inputName);

    // Also include global Desktop Audio inputs if present
    try {
        const special = await obs.call('GetSpecialInputs');
        [special.desktop1, special.desktop2].forEach(name => {
            if (name && !candidates.includes(name)) candidates.push(name);
        });
    } catch (_) {}

    for (const inputName of candidates) {
        try {
            const res = await obs.call('GetInputPropertiesListPropertyItems', {
                inputName,
                propertyName: 'device_id'
            });
            const items = res.propertyItems || [];
            if (items.length > 0) {
                items.forEach(item => {
                    if (item.itemValue) {
                        registerAudioDevice(item.itemValue, item.itemName);
                    }
                });
                return;
            }
        } catch (_) {}
    }
}

async function loadInputs() {
    try {
        const { inputs } = await obs.call('GetInputList');
        await loadSystemAudioOutputDevices(inputs);

        // Get volume + mute + audio_monitor filters for each input
        const loaded = await Promise.all(
            inputs.map(async (inp) => {
                try {
                    const [volRes, muteRes, monRes, filterRes, mediaRes] = await Promise.all([
                        obs.call('GetInputVolume',   { inputName: inp.inputName }),
                        obs.call('GetInputMute',     { inputName: inp.inputName }),
                        obs.call('GetInputAudioMonitorType', { inputName: inp.inputName })
                            .catch(() => ({ monitorType: MONITOR_NONE })),
                        obs.call('GetSourceFilterList', { sourceName: inp.inputName })
                            .catch(() => ({ filters: [] })),
                        obs.call('GetMediaInputStatus', { inputName: inp.inputName })
                            .catch(() => null)
                    ]);

                    const monitorFilters = {};
                    (filterRes.filters || []).forEach(flt => {
                        if (flt.filterKind !== AUDIO_MONITOR_KIND) return;
                        const s = flt.filterSettings || {};
                        const device = s.device || 'default';
                        const deviceName = s.deviceName || (device === 'default' ? 'Default' : device);
                        registerAudioDevice(device, deviceName);
                        if (!busDevicePrefs[flt.filterName] && device) {
                            busDevicePrefs[flt.filterName] = { device, deviceName };
                        }
                        monitorFilters[flt.filterName] = {
                            enabled: Boolean(flt.filterEnabled),
                            volume: typeof s.volume === 'number' ? s.volume : 100,
                            muteMode: typeof s.mute === 'number' ? s.mute : BUS_MUTE_NOT_LINKED,
                            device,
                            deviceName,
                            linked: Boolean(s.linked)
                        };
                    });

                    return {
                        inputName:      inp.inputName,
                        inputKind:      inp.inputKind,
                        isMedia:        Boolean(mediaRes),
                        volumeDb:       volRes.inputVolumeDb,
                        volumeMul:      volRes.inputVolumeMul,
                        muted:          muteRes.inputMuted,
                        monitoring:     monRes.monitorType || MONITOR_NONE,
                        monitorFilters,
                        vuL:            -Infinity,
                        vuR:            -Infinity,
                    };
                } catch {
                    return null;
                }
            })
        );

        channels = loaded.filter(Boolean);

        if (channels.length === 0) {
            showState('empty');
            return;
        }

        renderBusBar();
        renderMixer();
        renderMacroBar();
        showState('mixer');

    } catch (e) {
        console.error('Load inputs error:', e);
    }
}

// ============================================
//  HIDDEN CHANNELS (persisted in localStorage)
// ============================================

let hiddenChannels = new Set(
    JSON.parse(localStorage.getItem('hiddenChannels') || '[]')
);

function saveHiddenChannels() {
    localStorage.setItem('hiddenChannels', JSON.stringify([...hiddenChannels]));
}

function toggleHideChannel(inputName, idx) {
    const strip = document.getElementById(`ch-${idx}`);
    if (hiddenChannels.has(inputName)) {
        hiddenChannels.delete(inputName);
        strip?.classList.remove('ch-hidden');
    } else {
        hiddenChannels.add(inputName);
        strip?.classList.add('ch-hidden');
    }
    saveHiddenChannels();
    updateHiddenBadge();
}

function getActiveHiddenNames() {
    const present = new Set(channels.map(c => c.inputName));
    return [...hiddenChannels].filter(name => present.has(name));
}

function unhideChannel(inputName) {
    hiddenChannels.delete(inputName);
    saveHiddenChannels();
    const idx = channels.findIndex(c => c.inputName === inputName);
    if (idx !== -1) {
        document.getElementById(`ch-${idx}`)?.classList.remove('ch-hidden');
    }
    updateHiddenBadge();
    if (getActiveHiddenNames().length === 0) {
        closeHiddenModal();
    } else {
        renderHiddenModalList();
    }
}

function showAllChannels() {
    hiddenChannels.clear();
    saveHiddenChannels();
    document.querySelectorAll('.channel.ch-hidden').forEach(el => el.classList.remove('ch-hidden'));
    updateHiddenBadge();
    closeHiddenModal();
}

function openHiddenModal() {
    const modal = document.getElementById('hidden-modal');
    if (!modal) return;
    renderHiddenModalList();
    modal.classList.remove('hidden');
}

function closeHiddenModal() {
    document.getElementById('hidden-modal')?.classList.add('hidden');
}

function renderHiddenModalList() {
    const listEl = document.getElementById('hidden-list');
    if (!listEl) return;
    listEl.innerHTML = '';

    getActiveHiddenNames().forEach(name => {
        const row = document.createElement('div');
        row.className = 'hidden-list-item';

        const label = document.createElement('span');
        label.className = 'hidden-list-name';
        label.textContent = name;
        label.title = name;

        const btn = document.createElement('button');
        btn.className = 'btn-unhide-one';
        btn.textContent = 'แสดง';
        btn.onclick = () => unhideChannel(name);

        row.appendChild(label);
        row.appendChild(btn);
        listEl.appendChild(row);
    });
}

function updateHiddenBadge() {
    let badge = document.getElementById('hidden-badge');
    const count = getActiveHiddenNames().length;

    if (count === 0) {
        if (badge) badge.remove();
        closeHiddenModal();
        return;
    }

    if (!badge) {
        badge = document.createElement('button');
        badge.id = 'hidden-badge';
        badge.className = 'hidden-badge';
        badge.onclick = openHiddenModal;
        document.getElementById('hidden-badge-slot')?.append(badge);
    }
    badge.innerHTML = `<span class="hb-count">${count}</span> ซ่อนอยู่`;
}

// ============================================
//  MACRO RESTART CONTROLS
// ============================================

function saveRestartMacros() {
    localStorage.setItem('restartMacros', JSON.stringify(restartMacros));
}

function isSourceRestartable(ch) {
    return Boolean(ch && (ch.isMedia || ch.inputKind === 'browser_source'));
}

function formatInputKindShort(ch) {
    if (ch.inputKind === 'ffmpeg_source') return 'Media';
    if (ch.inputKind === 'vlc_source') return 'VLC';
    if (ch.inputKind === 'browser_source') return 'Browser';
    if (ch.isMedia) return 'Media';
    return 'ไม่ใช่ Media';
}

function renderMacroBar() {
    const listEl = document.getElementById('macro-list');
    if (!listEl) return;
    listEl.innerHTML = '';

    if (restartMacros.length === 0) {
        return;
    }

    restartMacros.forEach(macro => {
        const item = document.createElement('div');
        item.className = 'macro-item';

        const triggerBtn = document.createElement('button');
        triggerBtn.className = 'macro-trigger-btn';
        triggerBtn.id = `macro-btn-${macro.id}`;
        triggerBtn.title = `Restart: ${macro.sources.join(', ')}`;
        triggerBtn.onclick = () => triggerRestartMacro(macro.id);

        const countBadge = macro.sources.length > 1
            ? `<span class="macro-count">${macro.sources.length}</span>`
            : '';
        triggerBtn.innerHTML = `<span>↻</span><span>${escHtml(macro.name)}</span>${countBadge}`;

        const editBtn = document.createElement('button');
        editBtn.className = 'macro-edit-btn';
        editBtn.title = 'แก้ไขซอสเสียงใน Macro นี้';
        editBtn.textContent = '✎';
        editBtn.onclick = () => openMacroModal(macro.id);

        item.appendChild(triggerBtn);
        item.appendChild(editBtn);
        listEl.appendChild(item);
    });
}

function openMacroModal(macroId = null) {
    const modal = document.getElementById('macro-modal');
    const titleEl = document.getElementById('macro-modal-title');
    const nameInput = document.getElementById('macro-name-input');
    const delBtn = document.getElementById('btn-macro-delete');
    if (!modal || !titleEl || !nameInput || !delBtn) return;

    editingMacroId = macroId;
    const existing = macroId ? restartMacros.find(m => m.id === macroId) : null;

    titleEl.textContent = existing ? 'แก้ไขปุ่ม Macro Restart' : 'สร้างปุ่ม Macro Restart';
    nameInput.value = existing ? existing.name : '';
    delBtn.classList.toggle('hidden', !existing);

    renderMacroSourceList(existing ? existing.sources : []);
    modal.classList.remove('hidden');
}

function closeMacroModal() {
    editingMacroId = null;
    document.getElementById('macro-modal')?.classList.add('hidden');
}

function renderMacroSourceList(selectedSources = []) {
    const listEl = document.getElementById('macro-source-list');
    if (!listEl) return;
    listEl.innerHTML = '';

    const selectedSet = new Set(selectedSources);
    const sorted = [...channels].sort((a, b) => {
        const ra = isSourceRestartable(a) ? 0 : 1;
        const rb = isSourceRestartable(b) ? 0 : 1;
        if (ra !== rb) return ra - rb;
        return a.inputName.localeCompare(b.inputName);
    });

    if (sorted.length === 0) {
        listEl.innerHTML = '<div class="macro-empty-hint">ไม่พบซอสเสียงใน OBS</div>';
        return;
    }

    sorted.forEach(ch => {
        const supported = isSourceRestartable(ch);
        const row = document.createElement('label');
        row.className = `macro-source-row ${supported ? '' : 'disabled'}`;

        const left = document.createElement('span');
        left.className = 'macro-source-left';

        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.value = ch.inputName;
        cb.disabled = !supported;
        cb.checked = supported && selectedSet.has(ch.inputName);

        const nameSpan = document.createElement('span');
        nameSpan.className = 'macro-source-name';
        nameSpan.textContent = ch.inputName;
        nameSpan.title = ch.inputName;

        left.appendChild(cb);
        left.appendChild(nameSpan);

        const tags = document.createElement('span');
        tags.className = 'macro-source-tags';

        if (hiddenChannels.has(ch.inputName)) {
            const hid = document.createElement('span');
            hid.className = 'macro-hidden-tag';
            hid.textContent = '(ซ่อน)';
            tags.appendChild(hid);
        }

        const kind = document.createElement('span');
        kind.className = `macro-kind-badge ${supported ? '' : 'unsupported'}`;
        kind.textContent = formatInputKindShort(ch);
        tags.appendChild(kind);

        row.appendChild(left);
        row.appendChild(tags);
        listEl.appendChild(row);
    });
}

function saveMacroFromModal() {
    const listEl = document.getElementById('macro-source-list');
    const nameInput = document.getElementById('macro-name-input');
    if (!listEl || !nameInput) return;

    const checked = [...listEl.querySelectorAll('input[type="checkbox"]:checked')]
        .map(el => el.value);

    if (checked.length === 0) {
        alert('กรุณาเลือกซอสเสียงอย่างน้อย 1 ช่อง');
        return;
    }

    let name = nameInput.value.trim();
    if (!name) {
        name = checked.length === 1
            ? `Restart ${shortName(checked[0])}`
            : `Restart เพลง (${checked.length})`;
    }

    if (editingMacroId) {
        const idx = restartMacros.findIndex(m => m.id === editingMacroId);
        if (idx !== -1) {
            restartMacros[idx] = { ...restartMacros[idx], name, sources: checked };
        }
    } else {
        restartMacros.push({
            id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            name,
            sources: checked
        });
    }

    saveRestartMacros();
    closeMacroModal();
    renderMacroBar();
}

function deleteMacroFromModal() {
    if (!editingMacroId) return;
    restartMacros = restartMacros.filter(m => m.id !== editingMacroId);
    saveRestartMacros();
    closeMacroModal();
    renderMacroBar();
}

async function restartSingleSource(inputName) {
    const ch = channels.find(c => c.inputName === inputName);
    if (!ch) throw new Error(`ไม่พบซอส "${inputName}" ใน OBS`);

    if (ch.inputKind === 'browser_source') {
        await obs.call('PressInputPropertiesButton', {
            inputName,
            propertyName: 'refreshnocache'
        });
        return;
    }

    await obs.call('TriggerMediaInputAction', {
        inputName,
        mediaAction: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART'
    });
}

async function triggerRestartMacro(macroId) {
    if (!isConnected) return;
    const macro = restartMacros.find(m => m.id === macroId);
    if (!macro || macro.sources.length === 0) return;

    const btn = document.getElementById(`macro-btn-${macroId}`);
    const defaultHtml = btn ? btn.innerHTML : '';

    if (btn) {
        btn.classList.remove('done', 'error');
        btn.classList.add('running');
        btn.innerHTML = `<span>↻</span><span>กำลังรี...</span>`;
    }

    const errors = [];
    await Promise.all(macro.sources.map(async (sourceName) => {
        try {
            await restartSingleSource(sourceName);
        } catch (e) {
            console.error(`Restart source "${sourceName}" error:`, e);
            errors.push(`${sourceName}: ${e.message || e}`);
        }
    }));

    if (btn) {
        btn.classList.remove('running');
        if (errors.length === 0) {
            btn.classList.add('done');
            btn.innerHTML = `<span>✓</span><span>${escHtml(macro.name)}</span>`;
        } else {
            btn.classList.add('error');
            btn.innerHTML = `<span>!</span><span>ไม่สำเร็จ (${errors.length})</span>`;
        }
        setTimeout(() => {
            const currentBtn = document.getElementById(`macro-btn-${macroId}`);
            if (!currentBtn) return;
            currentBtn.classList.remove('done', 'error');
            currentBtn.innerHTML = defaultHtml;
        }, 1200);
    }

    if (errors.length > 0) {
        alert(`Restart ไม่สำเร็จ:\n${errors.join('\n')}`);
    }
}

// ============================================
//  AUDIO MONITOR BUSES
// ============================================

function registerAudioDevice(device, deviceName) {
    if (!device) return;
    const label = deviceName || (device === 'default' ? 'Default' : device);
    const existing = knownAudioDevices.find(d => d.device === device);
    if (existing) {
        if (deviceName && existing.deviceName === device) existing.deviceName = label;
        return;
    }
    knownAudioDevices.push({ device, deviceName: label });
}

function getAllBuses() {
    const names = new Set(customBuses);
    channels.forEach(ch => {
        Object.keys(ch.monitorFilters || {}).forEach(name => names.add(name));
    });
    return [BUS_MAIN, ...names];
}

function saveCustomBuses() {
    localStorage.setItem('customBuses', JSON.stringify(customBuses));
    localStorage.setItem('busDevicePrefs', JSON.stringify(busDevicePrefs));
}

function selectBus(busName) {
    activeBus = busName;
    Object.keys(peakHoldState).forEach(k => {
        clearTimeout(peakHoldState[k]?.timer);
        delete peakHoldState[k];
    });
    renderBusBar();
    renderMixer();
    if (busName !== BUS_MAIN) syncActiveBusFilters();
}

function applyBusFilterState(ch, busName, filterEnabled, filterSettings) {
    const f = ch.monitorFilters[busName];
    if (!f) return;

    const s = filterSettings || {};
    // OBS omits settings whose values match plugin defaults (volume=100, mute=0, linked=false, device='default')
    const nextVolume   = typeof s.volume === 'number' ? s.volume : 100;
    const nextMuteMode = typeof s.mute === 'number' ? s.mute : BUS_MUTE_NOT_LINKED;
    const nextLinked   = Boolean(s.linked);
    const nextDevice   = s.device || 'default';
    const nextDevName  = s.deviceName || (nextDevice === 'default' ? 'Default' : nextDevice);

    registerAudioDevice(nextDevice, nextDevName);
    f.device = nextDevice;
    f.deviceName = nextDevName;
    f.linked = nextLinked;

    const isDraggingThis = draggingChannels.has(ch.inputName)
        || pendingVolumeUpdates.has(`${busName}::${ch.inputName}`)
        || (Date.now() - (recentlyDragged.get(ch.inputName) || 0) < 250);

    const enabledChanged  = typeof filterEnabled === 'boolean' && f.enabled !== filterEnabled;
    const volumeChanged   = Math.abs(f.volume - nextVolume) > 0.05;
    const muteModeChanged = f.muteMode !== nextMuteMode;

    if (enabledChanged) f.enabled = filterEnabled;
    if (muteModeChanged) f.muteMode = nextMuteMode;
    if (!isDraggingThis && volumeChanged) f.volume = nextVolume;

    if (activeBus !== busName) return;
    if (enabledChanged) updateMuteUI(ch);
    if (muteModeChanged) updateBusMuteLinkUI(ch);
    if (!isDraggingThis && volumeChanged) updateFaderUI(ch);
}

function startBusSyncPolling() {
    if (busSyncIntervalId) return;
    busSyncIntervalId = setInterval(syncActiveBusFilters, 180);
}

function stopBusSyncPolling() {
    if (busSyncIntervalId) {
        clearInterval(busSyncIntervalId);
        busSyncIntervalId = null;
    }
    isBusSyncing = false;
}

async function syncActiveBusFilters() {
    if (!isConnected || activeBus === BUS_MAIN || isBusSyncing) return;
    const busName = activeBus;
    const targets = channels.filter(ch => ch.monitorFilters[busName]);
    if (targets.length === 0) return;

    isBusSyncing = true;
    try {
        await Promise.all(targets.map(async (ch) => {
            if (!isConnected || activeBus !== busName) return;
            try {
                const res = await obs.call('GetSourceFilter', {
                    sourceName: ch.inputName,
                    filterName: busName
                });
                if (!isConnected || activeBus !== busName || !ch.monitorFilters[busName]) return;
                applyBusFilterState(ch, busName, res.filterEnabled, res.filterSettings);
            } catch (_) {}
        }));
    } finally {
        isBusSyncing = false;
    }
}

function renderBusBar() {
    const tabsEl  = document.getElementById('bus-tabs');
    const toolsEl = document.getElementById('bus-tools');
    const devSel  = document.getElementById('bus-device-select');
    if (!tabsEl || !toolsEl || !devSel) return;

    const buses = getAllBuses();
    if (!buses.includes(activeBus)) activeBus = BUS_MAIN;

    tabsEl.innerHTML = '';
    buses.forEach(bus => {
        const btn = document.createElement('button');
        btn.className = `bus-tab ${bus === BUS_MAIN ? 'bus-tab-main' : ''} ${bus === activeBus ? 'active' : ''}`;
        btn.textContent = bus === BUS_MAIN ? 'MAIN (Live)' : bus;
        btn.onclick = () => selectBus(bus);
        tabsEl.appendChild(btn);
    });

    const addBtn = document.createElement('button');
    addBtn.className = 'bus-add-btn';
    addBtn.textContent = 'เพิ่ม';
    addBtn.onclick = openBusModal;
    tabsEl.appendChild(addBtn);

    if (activeBus === BUS_MAIN) {
        toolsEl.classList.add('hidden');
        return;
    }

    toolsEl.classList.remove('hidden');
    populateDeviceSelect(devSel, busDevicePrefs[activeBus]?.device || 'default');
}

function populateDeviceSelect(selectEl, selectedDevice) {
    selectEl.innerHTML = '';
    knownAudioDevices.forEach(d => {
        const opt = document.createElement('option');
        opt.value = d.device;
        opt.textContent = d.deviceName;
        if (d.device === selectedDevice) opt.selected = true;
        selectEl.appendChild(opt);
    });
}

async function onBusDeviceChange(deviceId) {
    if (!isConnected || activeBus === BUS_MAIN) return;
    const found = knownAudioDevices.find(d => d.device === deviceId) || { device: deviceId, deviceName: deviceId };
    busDevicePrefs[activeBus] = { device: found.device, deviceName: found.deviceName };
    saveCustomBuses();

    const targets = channels.filter(ch => ch.monitorFilters[activeBus]);
    await Promise.all(targets.map(async (ch) => {
        try {
            await obs.call('SetSourceFilterSettings', {
                sourceName: ch.inputName,
                filterName: activeBus,
                filterSettings: {
                    device: found.device,
                    deviceName: found.deviceName
                },
                overlay: true
            });
            ch.monitorFilters[activeBus].device = found.device;
            ch.monitorFilters[activeBus].deviceName = found.deviceName;
        } catch (e) {
            console.error('Update bus device error:', e);
        }
    }));
}

function openBusModal() {
    const modal = document.getElementById('bus-modal');
    const nameInput = document.getElementById('new-bus-name');
    const devSel = document.getElementById('new-bus-device');
    if (!modal || !nameInput || !devSel) return;

    nameInput.value = '';
    populateDeviceSelect(devSel, 'default');
    modal.classList.remove('hidden');
    setTimeout(() => nameInput.focus(), 50);
}

function closeBusModal() {
    document.getElementById('bus-modal')?.classList.add('hidden');
}

function confirmCreateBus() {
    const name = (document.getElementById('new-bus-name')?.value || '').trim();
    const deviceId = document.getElementById('new-bus-device')?.value || 'default';
    if (!name || name.toUpperCase() === BUS_MAIN) return;

    if (!customBuses.includes(name)) customBuses.push(name);
    const dev = knownAudioDevices.find(d => d.device === deviceId) || { device: 'default', deviceName: 'Default' };
    busDevicePrefs[name] = { device: dev.device, deviceName: dev.deviceName };
    saveCustomBuses();

    closeBusModal();
    selectBus(name);
}

async function createBusOnChannel(idx, busName = activeBus) {
    if (!isConnected || busName === BUS_MAIN) return;
    const ch = channels[idx];
    if (!ch || ch.monitorFilters[busName]) return;

    const pref = busDevicePrefs[busName] || { device: 'default', deviceName: 'Default' };
    const filterSettings = {
        volume: 100,
        linked: false,
        mute: BUS_MUTE_NOT_LINKED,
        device: pref.device,
        deviceName: pref.deviceName
    };

    try {
        await obs.call('CreateSourceFilter', {
            sourceName: ch.inputName,
            filterName: busName,
            filterKind: AUDIO_MONITOR_KIND,
            filterSettings
        });
        ch.monitorFilters[busName] = {
            enabled: true,
            volume: 100,
            muteMode: BUS_MUTE_NOT_LINKED,
            device: pref.device,
            deviceName: pref.deviceName,
            linked: false
        };
        renderMixer();
    } catch (e) {
        console.error('CreateSourceFilter error:', e);
        alert(`สร้าง Audio Monitor Filter ไม่สำเร็จ: ${e.message || e}\nตรวจสอบว่าติดตั้งปลั๊กอิน obs-audio-monitor ใน OBS แล้ว`);
    }
}

async function createBusOnAllChannels() {
    if (!isConnected || activeBus === BUS_MAIN) return;
    for (let i = 0; i < channels.length; i++) {
        if (!hiddenChannels.has(channels[i].inputName) && !channels[i].monitorFilters[activeBus]) {
            await createBusOnChannel(i, activeBus);
        }
    }
}

async function removeChannelFromBus(idx, busName = activeBus) {
    if (!isConnected || busName === BUS_MAIN) return;
    const ch = channels[idx];
    if (!ch || !ch.monitorFilters[busName]) return;

    try {
        await obs.call('RemoveSourceFilter', {
            sourceName: ch.inputName,
            filterName: busName
        });
        delete ch.monitorFilters[busName];
        renderBusBar();
        renderMixer();
    } catch (e) {
        console.error('RemoveSourceFilter error:', e);
        alert(`ลบเสียงออกจาก Bus ไม่สำเร็จ: ${e.message || e}`);
    }
}

async function deleteCurrentBus() {
    if (!isConnected || activeBus === BUS_MAIN) return;
    const busToDelete = activeBus;
    const affected = channels.filter(ch => ch.monitorFilters[busToDelete]);

    const confirmMsg = affected.length > 0
        ? `ต้องการลบ Bus "${busToDelete}" และ Filter ออกจาก ${affected.length} ช่องใน OBS ใช่หรือไม่?`
        : `ต้องการลบ Bus "${busToDelete}" ใช่หรือไม่?`;
    if (!confirm(confirmMsg)) return;

    await Promise.all(affected.map(async (ch) => {
        try {
            await obs.call('RemoveSourceFilter', {
                sourceName: ch.inputName,
                filterName: busToDelete
            });
            delete ch.monitorFilters[busToDelete];
        } catch (e) {
            console.error(`RemoveSourceFilter (${ch.inputName}) error:`, e);
        }
    }));

    customBuses = customBuses.filter(b => b !== busToDelete);
    delete busDevicePrefs[busToDelete];
    saveCustomBuses();

    selectBus(BUS_MAIN);
}

async function onBusMuteLinkChange(idx, value) {
    if (!isConnected || activeBus === BUS_MAIN) return;
    const ch = channels[idx];
    const flt = ch?.monitorFilters[activeBus];
    if (!ch || !flt) return;

    const muteMode = Number(value);
    try {
        await obs.call('SetSourceFilterSettings', {
            sourceName: ch.inputName,
            filterName: activeBus,
            filterSettings: { mute: muteMode },
            overlay: true
        });
        flt.muteMode = muteMode;
        updateBusMuteLinkUI(ch);
    } catch (e) {
        console.error('SetSourceFilterSettings (mute) error:', e);
        updateBusMuteLinkUI(ch);
    }
}

function updateBusMuteLinkUI(ch) {
    const idx = channels.indexOf(ch);
    if (idx === -1) return;
    const sel = document.getElementById(`ch-${idx}-mutelink`);
    const flt = ch.monitorFilters[activeBus];
    if (!sel || !flt) return;

    const mode = typeof flt.muteMode === 'number' ? flt.muteMode : BUS_MUTE_NOT_LINKED;
    const otherOpt = sel.querySelector('option[data-other="1"]');
    if (mode !== BUS_MUTE_NOT_LINKED && mode !== BUS_MUTE_MAIN_PROGRAM) {
        if (!otherOpt) {
            const opt = document.createElement('option');
            opt.dataset.other = '1';
            opt.value = String(mode);
            opt.textContent = `Other (${mode})`;
            sel.appendChild(opt);
        } else {
            otherOpt.value = String(mode);
        }
    } else if (otherOpt) {
        otherOpt.remove();
    }

    sel.value = String(mode);
    sel.classList.toggle('linked-program', mode === BUS_MUTE_MAIN_PROGRAM);
}

// ============================================
//  RENDER MIXER
// ============================================

function renderMixer() {
    const board = document.getElementById('mixer-board');
    board.innerHTML = '';

    channels.forEach((ch, idx) => {
        const strip = buildChannelStrip(ch, idx);
        board.appendChild(strip);
        const hitEl = document.getElementById(`ch-${idx}-hit`);
        if (hitEl) attachFaderEvents(hitEl, ch, idx);
    });

    // Apply saved hidden state
    channels.forEach((ch, idx) => {
        if (hiddenChannels.has(ch.inputName)) {
            document.getElementById(`ch-${idx}`)?.classList.add('ch-hidden');
        }
    });
    updateHiddenBadge();
}

function buildChannelStrip(ch, idx) {
    const id        = `ch-${idx}`;
    const isMain    = activeBus === BUS_MAIN;
    const busFilter = isMain ? null : ch.monitorFilters[activeBus];

    const strip = document.createElement('div');
    strip.className = 'channel';
    strip.id = id;
    strip.setAttribute('data-name', ch.inputName);

    // If on a custom Audio Monitor Bus and this source doesn't have the filter yet
    if (!isMain && !busFilter) {
        strip.innerHTML = `
            <div class="channel-header">
                <div class="channel-name-row">
                    <div class="channel-name" title="${escHtml(ch.inputName)}">${escHtml(shortName(ch.inputName))}</div>
                    <button class="btn-hide-ch" onclick="toggleHideChannel('${escHtml(ch.inputName)}', ${idx})" title="ซ่อน channel นี้">✕</button>
                </div>
                <div class="channel-vol-label" id="${id}-vol">--</div>
            </div>
            <div class="bus-unassigned">
                <div class="bus-unassigned-text">ยังไม่ได้ส่งเข้า<br>${escHtml(activeBus)}</div>
                <button class="btn-bus-add-ch" onclick="createBusOnChannel(${idx})">+ เปิดใช้ Bus</button>
            </div>
        `;
        return strip;
    }

    const activeDb = isMain
        ? ch.volumeDb
        : audioMonitorVolToDb(busFilter.volume);
    const volDisplay = isFinite(activeDb) ? `${activeDb.toFixed(1)} dB` : '-inf dB';
    const faderVal   = isFinite(activeDb) ? dbToFader(activeDb) : 0;
    const isMuted     = isMain ? ch.muted : !busFilter.enabled;
    const isMonitor   = isMonitorEnabled(ch.monitoring);
    const scaleHtml   = `<span>0</span><span>-6</span><span>-12</span><span>-18</span><span>-24</span><span>-30</span><span>-36</span><span>-42</span><span>-48</span><span>-54</span><span>-60</span>`;

    strip.innerHTML = `
        <!-- HEADER -->
        <div class="channel-header">
            <div class="channel-name-row">
                <div class="channel-name" title="${escHtml(ch.inputName)}">${escHtml(shortName(ch.inputName))}</div>
                <button class="btn-hide-ch" onclick="toggleHideChannel('${escHtml(ch.inputName)}', ${idx})" title="ซ่อน channel นี้">✕</button>
            </div>
            <div class="channel-vol-label" id="${id}-vol">${volDisplay}</div>
        </div>

        <!-- FADER + VU in one track -->
        <div class="fader-vu-area">

            <!-- Generous touch area + single track column -->
            <div class="fader-hit" id="${id}-hit" data-idx="${idx}">
                <div class="track-col" id="${id}-track">
                    <!-- Dark overlay (covers unlit portion from top) -->
                    <div class="vu-dark" id="${id}-vu-dark"></div>
                    <!-- Peak hold line -->
                    <div class="vu-peak" id="${id}-vu-peak"></div>
                    <!-- Unity tick -->
                    <div class="unity-tick" id="${id}-unity"></div>
                    <!-- Custom pointer-driven fader thumb -->
                    <div class="fader-thumb" id="${id}-thumb" style="bottom: ${faderVal}%;"></div>
                </div>
            </div>

            <!-- Scale on the right -->
            <div class="db-scale">${scaleHtml}</div>
        </div>

        <!-- FOOTER -->
        <div class="channel-footer">
            <div class="btn-row">
                <button class="btn-mute ${isMuted ? 'muted' : ''}" id="${id}-mute"
                    onclick="toggleMute('${escHtml(ch.inputName)}', ${idx})"
                    aria-pressed="${isMuted}"
                    title="${isMain ? 'เปิด/ปิดเสียง Live' : 'เปิด/ปิดเสียงเข้า Bus นี้'}">${isMain ? 'Live' : 'Mute'}</button>
            </div>
            ${isMain ? `
            <div class="btn-row">
                <button class="btn-monitor ${isMonitor ? '' : 'muted'}" id="${id}-mon"
                    onclick="toggleMonitor('${escHtml(ch.inputName)}', ${idx})"
                    aria-pressed="${isMonitor}"
                    title="${isMonitor ? 'ปิด Monitor เสียง' : 'เปิด Monitor เสียง'}">Monitor</button>
            </div>` : `
            <div class="btn-row">
                <select class="bus-mute-link-select ${busFilter.muteMode === BUS_MUTE_MAIN_PROGRAM ? 'linked-program' : ''}"
                    id="${id}-mutelink"
                    onchange="onBusMuteLinkChange(${idx}, this.value)"
                    title="Mute link: Not linked / Linked to in the main program">
                    <option value="${BUS_MUTE_NOT_LINKED}" ${busFilter.muteMode === BUS_MUTE_NOT_LINKED ? 'selected' : ''}>Not linked</option>
                    <option value="${BUS_MUTE_MAIN_PROGRAM}" ${busFilter.muteMode === BUS_MUTE_MAIN_PROGRAM ? 'selected' : ''}>Linked to in the main program</option>
                    ${busFilter.muteMode !== BUS_MUTE_NOT_LINKED && busFilter.muteMode !== BUS_MUTE_MAIN_PROGRAM
                        ? `<option value="${busFilter.muteMode}" data-other="1" selected>Other (${busFilter.muteMode})</option>`
                        : ''}
                </select>
            </div>
            <div class="btn-row">
                <button class="btn-bus-remove-ch" onclick="removeChannelFromBus(${idx})"
                    title="ลบเสียงนี้ออกจาก ${escHtml(activeBus)}">✕ นำออก</button>
            </div>`}
        </div>
    `;

    return strip;
}

function shortName(name) {
    return name.length > 10 ? name.substring(0, 9) + '…' : name;
}

// ============================================
//  FADER CONTROL (Pointer-event vertical drag)
// ============================================

function attachFaderEvents(hitEl, ch, idx) {
    let activePointerId = null;
    let grabOffsetY = 0;

    const getTrackRect = () => {
        const track = document.getElementById(`ch-${idx}-track`);
        return track ? track.getBoundingClientRect() : hitEl.getBoundingClientRect();
    };

    const calcPosFromClientY = (clientY, rect) => {
        const y = clientY - grabOffsetY;
        const ratio = (rect.bottom - y) / Math.max(1, rect.height);
        return Math.max(0, Math.min(100, ratio * 100));
    };

    const applyPos = (pos, isFinal = false) => {
        const busName = activeBus;
        const thumb = document.getElementById(`ch-${idx}-thumb`);
        const volEl = document.getElementById(`ch-${idx}-vol`);
        if (thumb) thumb.style.bottom = `${pos}%`;

        const db = faderToDb(pos);
        if (volEl) volEl.textContent = isFinite(db) ? `${db.toFixed(1)} dB` : '-inf dB';

        let valueToSend;
        if (busName === BUS_MAIN) {
            ch.volumeDb = db;
            ch.volumeMul = dbToMul(db);
            valueToSend = db;
        } else {
            const amVol = dbToAudioMonitorVol(db);
            if (ch.monitorFilters[busName]) ch.monitorFilters[busName].volume = amVol;
            valueToSend = amVol;
        }

        if (!isConnected) return;
        if (isFinal) {
            flushVolumeUpdate(ch.inputName, valueToSend, busName);
        } else {
            queueVolumeUpdate(ch.inputName, valueToSend, busName);
        }
    };

    hitEl.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();

        activePointerId = e.pointerId;
        draggingChannels.add(ch.inputName);
        hitEl.classList.add('dragging');

        try { hitEl.setPointerCapture(e.pointerId); } catch (_) {}

        const rect = getTrackRect();
        const thumb = document.getElementById(`ch-${idx}-thumb`);
        if (thumb && e.target.closest('.fader-thumb')) {
            const thumbRect = thumb.getBoundingClientRect();
            const thumbCenterY = thumbRect.top + thumbRect.height / 2;
            grabOffsetY = e.clientY - thumbCenterY;
        } else {
            grabOffsetY = 0;
            applyPos(calcPosFromClientY(e.clientY, rect), false);
        }
    });

    hitEl.addEventListener('pointermove', (e) => {
        if (activePointerId !== e.pointerId) return;
        e.preventDefault();
        const rect = getTrackRect();
        applyPos(calcPosFromClientY(e.clientY, rect), false);
    });

    const endDrag = (e) => {
        if (activePointerId !== e.pointerId) return;
        const rect = getTrackRect();
        applyPos(calcPosFromClientY(e.clientY, rect), true);

        activePointerId = null;
        draggingChannels.delete(ch.inputName);
        recentlyDragged.set(ch.inputName, Date.now());
        hitEl.classList.remove('dragging');
        try {
            if (hitEl.hasPointerCapture(e.pointerId)) {
                hitEl.releasePointerCapture(e.pointerId);
            }
        } catch (_) {}
    };

    hitEl.addEventListener('pointerup', endDrag);
    hitEl.addEventListener('pointercancel', endDrag);
    hitEl.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });
}

function queueVolumeUpdate(inputName, value, busName = BUS_MAIN, delay = VOLUME_UPDATE_INTERVAL_MS) {
    const key = `${busName}::${inputName}`;
    pendingVolumeUpdates.set(key, { inputName, value, busName });
    if (volumeUpdateTimers.has(key)) return;

    volumeUpdateTimers.set(key, setTimeout(async () => {
        volumeUpdateTimers.delete(key);
        const latest = pendingVolumeUpdates.get(key);
        pendingVolumeUpdates.delete(key);
        if (!latest || !isConnected) return;

        try {
            if (latest.busName === BUS_MAIN) {
                await obs.call('SetInputVolume', {
                    inputName: latest.inputName,
                    inputVolumeMul: Math.max(0, dbToMul(latest.value))
                });
            } else {
                await obs.call('SetSourceFilterSettings', {
                    sourceName: latest.inputName,
                    filterName: latest.busName,
                    filterSettings: { volume: latest.value, linked: false },
                    overlay: true
                });
            }
        } catch (e) {
            console.error('Volume update error:', e);
        }

        if (pendingVolumeUpdates.has(key)) {
            const next = pendingVolumeUpdates.get(key);
            queueVolumeUpdate(next.inputName, next.value, next.busName);
        }
    }, delay));
}

function flushVolumeUpdate(inputName, value, busName = BUS_MAIN) {
    if (!isConnected) return;
    const key = `${busName}::${inputName}`;
    const timer = volumeUpdateTimers.get(key);
    if (timer) {
        clearTimeout(timer);
        volumeUpdateTimers.delete(key);
    }
    pendingVolumeUpdates.set(key, { inputName, value, busName });
    queueVolumeUpdate(inputName, value, busName, 0);
}

function clearPendingVolumeUpdates() {
    volumeUpdateTimers.forEach(timer => clearTimeout(timer));
    volumeUpdateTimers.clear();
    pendingVolumeUpdates.clear();
    draggingChannels.clear();
    recentlyDragged.clear();
}

// ============================================
//  MUTE CONTROL
// ============================================

async function toggleMute(inputName, idx) {
    if (!isConnected) return;
    const ch = channels[idx];
    if (!ch) return;

    if (activeBus === BUS_MAIN) {
        const newMuted = !ch.muted;
        try {
            await obs.call('SetInputMute', { inputName, inputMuted: newMuted });
            ch.muted = newMuted;
            updateMuteUI(ch);
            if (newMuted && !isMonitorEnabled(ch.monitoring)) {
                ch.vuL = -Infinity;
                ch.vuR = -Infinity;
                drawVu(idx, -Infinity, -Infinity);
            }
        } catch (e) {
            console.error('SetInputMute error:', e);
        }
        return;
    }

    const flt = ch.monitorFilters[activeBus];
    if (!flt) return;
    const newEnabled = !flt.enabled;
    try {
        await obs.call('SetSourceFilterEnabled', {
            sourceName: inputName,
            filterName: activeBus,
            filterEnabled: newEnabled
        });
        flt.enabled = newEnabled;
        updateMuteUI(ch);
        if (!newEnabled) {
            ch.vuL = -Infinity;
            ch.vuR = -Infinity;
            drawVu(idx, -Infinity, -Infinity);
        }
    } catch (e) {
        console.error('SetSourceFilterEnabled error:', e);
    }
}

function updateMuteUI(ch) {
    const idx = channels.indexOf(ch);
    if (idx === -1) return;
    const id = `ch-${idx}`;

    const btn = document.getElementById(`${id}-mute`);
    if (!btn) return;

    const isMuted = activeBus === BUS_MAIN
        ? ch.muted
        : !(ch.monitorFilters[activeBus]?.enabled);

    btn.classList.toggle('muted', isMuted);
    btn.setAttribute('aria-pressed', String(isMuted));
    btn.textContent = activeBus === BUS_MAIN ? 'Live' : 'Mute';
}

function updateFaderUI(ch) {
    const idx = channels.indexOf(ch);
    if (idx === -1) return;
    const id = `ch-${idx}`;

    const thumb  = document.getElementById(`${id}-thumb`);
    const volLbl = document.getElementById(`${id}-vol`);
    if (!thumb || !volLbl) return;

    if (activeBus === BUS_MAIN) {
        thumb.style.bottom = `${dbToFader(ch.volumeDb)}%`;
        volLbl.textContent = isFinite(ch.volumeDb) ? `${ch.volumeDb.toFixed(1)} dB` : '-inf dB';
    } else {
        const flt = ch.monitorFilters[activeBus];
        if (!flt) return;
        const db = audioMonitorVolToDb(flt.volume);
        thumb.style.bottom = `${dbToFader(db)}%`;
        volLbl.textContent = isFinite(db) ? `${db.toFixed(1)} dB` : '-inf dB';
    }
}

// ============================================
//  MONITOR (Headphone) CONTROL
// ============================================

async function toggleMonitor(inputName, idx) {
    if (!isConnected) return;
    const ch = channels[idx];
    if (!ch) return;

    const currentlyOn = isMonitorEnabled(ch.monitoring);
    const newType = currentlyOn ? MONITOR_NONE : MONITOR_AND_OUTPUT;

    try {
        await obs.call('SetInputAudioMonitorType', {
            inputName,
            monitorType: newType
        });
        ch.monitoring = newType;
        updateMonitorUI(ch);
        if (ch.muted && !isMonitorEnabled(newType)) {
            ch.vuL = -Infinity;
            ch.vuR = -Infinity;
            drawVu(idx, -Infinity, -Infinity);
        }
    } catch (e) {
        console.error('SetInputAudioMonitorType error:', e);
    }
}

function updateMonitorUI(ch) {
    const idx = channels.indexOf(ch);
    if (idx === -1) return;
    const btn = document.getElementById(`ch-${idx}-mon`);
    if (!btn) return;

    const enabled = isMonitorEnabled(ch.monitoring);
    btn.classList.toggle('muted', !enabled);
    btn.setAttribute('aria-pressed', String(enabled));
    btn.title = enabled
        ? (ch.monitoring === MONITOR_ONLY ? 'Monitor Only (กดเพื่อปิด)' : 'ปิด Monitor เสียง')
        : 'เปิด Monitor เสียง';
    btn.textContent = 'Monitor';
}

// ============================================
//  VU METER — polling for decay
// ============================================

function stopVuPolling() {
    if (vuIntervalId) {
        clearInterval(vuIntervalId);
        vuIntervalId = null;
    }
}

// OBS pushes InputVolumeMeters automatically;
// keep the interval to decay VU bars when no audio is playing.
function startVuPolling() {
    if (vuIntervalId) return;
    vuIntervalId = setInterval(() => {
        // Decay all channels gradually when silent
        channels.forEach((ch, idx) => {
            if (ch.vuL > SEG_DB_MIN) {
                ch.vuL = Math.max(SEG_DB_MIN, ch.vuL - 3);
                ch.vuR = Math.max(SEG_DB_MIN, ch.vuR - 3);
                drawVu(idx, ch.vuL, ch.vuR);
            }
        });
    }, 80);
}

// ============================================
//  VU METER — receive from OBS event
// ============================================

obs.on('InputVolumeMeters', (data) => {
    if (!data || !data.inputs) return;

    data.inputs.forEach(inputData => {
        const ch  = channels.find(c => c.inputName === inputData.inputName);
        if (!ch) return;
        const idx = channels.indexOf(ch);

        /*
         * OBS WS5 InputVolumeMeters format:
         *   inputLevelsMul: [ [magnitude, peak, inputPeak], ... ]  per channel
         *   [0] = magnitude (black line in OBS),
         *   [1] = peak (post-main-fader colored bar in OBS),
         *   [2] = inputPeak (pre-main-fader peak)
         */
        const rawL = inputData.inputLevelsMul?.[0];
        const rawR = inputData.inputLevelsMul?.[1];

        const mainPeakL = Array.isArray(rawL) ? (rawL[1] ?? rawL[0] ?? 0) : (rawL ?? 0);
        const mainPeakR = Array.isArray(rawR) ? (rawR[1] ?? rawR[0] ?? 0) : (rawR ?? mainPeakL);
        const prePeakL  = Array.isArray(rawL) ? (rawL[2] ?? mainPeakL) : mainPeakL;
        const prePeakR  = Array.isArray(rawR) ? (rawR[2] ?? mainPeakR) : mainPeakR;

        let mulL = mainPeakL;
        let mulR = mainPeakR;

        if (activeBus === BUS_MAIN) {
            // If Live is muted but Monitor is still ON, show Monitor audio level from pre-fader peak * fader gain
            if (ch.muted) {
                if (isMonitorEnabled(ch.monitoring)) {
                    const gain = typeof ch.volumeMul === 'number' ? ch.volumeMul : dbToMul(ch.volumeDb);
                    mulL = prePeakL * gain;
                    mulR = prePeakR * gain;
                } else {
                    mulL = 0;
                    mulR = 0;
                }
            }
        } else {
            const flt = ch.monitorFilters[activeBus];
            if (!flt || !flt.enabled) {
                mulL = 0;
                mulR = 0;
            } else {
                const gain = audioMonitorVolToMul(flt.volume);
                const baseL = flt.linked ? mainPeakL : prePeakL;
                const baseR = flt.linked ? mainPeakR : prePeakR;
                mulL = baseL * gain;
                mulR = baseR * gain;
            }
        }

        const dbL = mulToDb(mulL);
        const dbR = mulToDb(mulR);

        ch.vuL = dbL;
        ch.vuR = dbR;

        drawVu(idx, dbL, dbR);
    });
});

function drawVu(idx, dbL, dbR) {
    // Use average of L+R for the single combined fill bar
    const dbAvg = (isFinite(dbL) && isFinite(dbR))
        ? Math.max(dbL, dbR)   // show the louder channel
        : (isFinite(dbL) ? dbL : dbR);

    drawVuFill(idx, dbAvg);
}

// Peak hold state per channel index
const peakHoldState = {};  // idx → { pct: 0, timer: null }

function drawVuFill(idx, db) {
    // The track itself contains the green/yellow/red scale.  Reveal that scale
    // by shrinking the black overlay from the bottom as the level rises.
    const darkEl = document.getElementById(`ch-${idx}-vu-dark`);
    const peakEl = document.getElementById(`ch-${idx}-vu-peak`);
    if (!darkEl) return;

    // Map dB → 0-100% height smoothly (matching OBS dB scale -60..0 dB)
    const ratio = Math.max(0, Math.min(1, (db - SEG_DB_MIN) / (SEG_DB_MAX - SEG_DB_MIN)));
    const pct = ratio * 100;

    darkEl.style.height = `${100 - pct}%`;

    // Peak hold
    if (!peakHoldState[idx]) peakHoldState[idx] = { pct: 0, timer: null };
    const ph = peakHoldState[idx];

    if (pct > ph.pct) {
        ph.pct = pct;
        clearTimeout(ph.timer);
        ph.timer = setTimeout(() => {
            ph.pct = 0;
            if (peakEl) { peakEl.style.bottom = '0%'; peakEl.style.opacity = '0'; }
        }, 1500);
    }

    if (peakEl && ph.pct > 0) {
        peakEl.style.bottom  = `${ph.pct}%`;
        peakEl.style.opacity = '0.85';
    }
}

// ============================================
//  UTILS
// ============================================

function escHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// ============================================
//  AUTO-DETECT HOST IP
// ============================================
// When page is loaded via LAN (not localhost/127.0.0.1),
// pre-fill the host field with the server's IP
// (which is the same as the PC running OBS).

function autoDetectHost() {
    const hostname = window.location.hostname;
    const hostInput = document.getElementById('ws-host');
    if (!hostInput) return;

    // If we're loaded from a LAN IP, use that as the OBS host
    if (hostname && hostname !== 'localhost' && hostname !== '127.0.0.1' && hostname !== '0.0.0.0') {
        hostInput.value = hostname;
        console.log('[OBS Mixer] Auto-detected OBS host:', hostname);
    }
}

// Allow Enter key to connect
document.addEventListener('DOMContentLoaded', () => {
    ['ws-host','ws-port','ws-pass'].forEach(id => {
        document.getElementById(id)?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') toggleConnect();
        });
    });

    // Auto-fill host from page URL
    autoDetectHost();
});
