// Shared Microphone Device Switcher, Persistent Preference & Low-ZCR Electrical Hum DSP Detector.
// Reused by V5 Composer Voice Dictation (`voice-dictation.js`) and M3-B Meeting Recorder (`v5-meetings/*`).

export const PREFERRED_MIC_STORAGE_KEY = 'ar.voice.preferredMicDeviceId'
export const HUM_SUSPECTED_TOAST =
  '当前麦克风疑似仅收到电流/底噪、无人声波动，请点击切换麦克风重试'

const SVG_NS = 'http://www.w3.org/2000/svg'
const preferredMicListeners = new Set()
const meetingMicListeners = new Set()
let meetingMicSwitcher = null
let meetingMicState = { active: false, deviceId: '', deviceLabel: '', humSuspected: false, zcrPerSec: 0 }

export function formatHumSuspectedToast(deviceLabel = '') {
  const clean = String(deviceLabel || '').trim()
  return clean ? `当前麦克风「${clean}」疑似仅收到电流/底噪、无人声波动，请点击切换麦克风重试` : HUM_SUSPECTED_TOAST
}

export function createMicIconSvg(doc) {
  const svg = doc.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.45'); svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round'); svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('class', 'v5-voice-mic-ico')
  const capsule = doc.createElementNS(SVG_NS, 'rect')
  capsule.setAttribute('x', '5.6'); capsule.setAttribute('y', '2.1')
  capsule.setAttribute('width', '4.8'); capsule.setAttribute('height', '7.2'); capsule.setAttribute('rx', '2.4')
  const arc = doc.createElementNS(SVG_NS, 'path')
  arc.setAttribute('d', 'M3.6 7.6a4.4 4.4 0 0 0 8.8 0')
  const stem = doc.createElementNS(SVG_NS, 'path')
  stem.setAttribute('d', 'M8 12v2.1M5.8 14.1h4.4')
  svg.append(capsule, arc, stem)
  return svg
}

function resolveStorage(win = null) {
  try { return (win && win.localStorage) || globalThis.localStorage || null } catch { return null }
}

export function getPreferredMicDeviceId(win = null) {
  const storage = resolveStorage(win)
  if (!storage || typeof storage.getItem !== 'function') return ''
  try {
    const raw = String(storage.getItem(PREFERRED_MIC_STORAGE_KEY) || '').trim()
    return raw === 'default' ? '' : raw
  } catch { return '' }
}

export function setPreferredMicDeviceId(deviceId, win = null) {
  const clean = String(deviceId || '').trim()
  const normalized = clean === 'default' ? '' : clean
  const storage = resolveStorage(win)
  if (storage) {
    try {
      if (normalized && typeof storage.setItem === 'function') storage.setItem(PREFERRED_MIC_STORAGE_KEY, normalized)
      else if (!normalized && typeof storage.removeItem === 'function') storage.removeItem(PREFERRED_MIC_STORAGE_KEY)
    } catch { /* ignore storage quota/privacy mode errors */ }
  }
  for (const fn of preferredMicListeners) { try { fn(normalized) } catch { /* ignore */ } }
  return normalized
}

export function subscribePreferredMicChange(fn) {
  if (typeof fn !== 'function') return () => {}
  preferredMicListeners.add(fn)
  return () => preferredMicListeners.delete(fn)
}

export async function listAudioInputDevices(mediaDevices = null) {
  const md = mediaDevices || globalThis.navigator?.mediaDevices || null
  if (!md || typeof md.enumerateDevices !== 'function') return []
  let rawList = []
  try { rawList = await md.enumerateDevices() } catch { return [] }
  if (!Array.isArray(rawList)) return []
  const inputs = rawList.filter((d) => d && d.kind === 'audioinput')
  if (inputs.length === 0) return []

  const defaultGroupId = String(inputs.find((d) => d.deviceId === 'default')?.groupId || '').trim()
  const hardwareDevices = inputs.filter((d) => d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications')
  const hasRealHardwareMatch = Boolean(defaultGroupId) && hardwareDevices.some((d) => d.groupId === defaultGroupId)

  const seen = new Set()
  const result = []
  let unnamedIdx = 0
  for (const item of inputs) {
    const id = String(item.deviceId || '').trim()
    if ((!id || id === 'communications') && hardwareDevices.length > 0) continue
    if (id === 'default' && hasRealHardwareMatch) continue
    const dedupKey = id || `anon-${unnamedIdx}`
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    unnamedIdx += 1
    const label = String(item.label || '').trim() || (id === 'default' ? '系统默认麦克风' : `麦克风 ${unnamedIdx}`)
    const groupId = String(item.groupId || '').trim()
    result.push({ deviceId: id, label, groupId, isDefault: id === 'default' || (Boolean(defaultGroupId) && groupId === defaultGroupId) })
  }
  return result
}

export function resolveActiveTrackDeviceInfo(stream, knownDevices = []) {
  const track = stream && typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks()[0] || null : null
  if (!track) return { deviceId: '', deviceLabel: '' }
  let deviceId = ''
  try { deviceId = String(track.getSettings?.()?.deviceId || '').trim() } catch { deviceId = '' }
  let deviceLabel = String(track.label || '').trim()
  if (!deviceLabel && deviceId && Array.isArray(knownDevices)) {
    const match = knownDevices.find((d) => d && d.deviceId === deviceId)
    if (match?.label) deviceLabel = String(match.label).trim()
  }
  return { deviceId, deviceLabel }
}

export function buildVoiceAudioConstraints(deviceId = '') {
  const cleanId = String(deviceId || '').trim()
  const base = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: { ideal: 1 } }
  return cleanId && cleanId !== 'default' ? { ...base, deviceId: { exact: cleanId } } : base
}

/**
 * Separates unplugged/wrong-mic low-frequency electrical mains hum (steady or exponentially
 * decaying 50/60/90/120 Hz hum with low ZCR and zero syllabic modulation) from modulated speech.
 */
export function analyzeSpeechVsHumSignal(
  samplesOrChunks,
  sampleRate = 16_000,
  { minRms = 0.00075, minDurationSec = 0.8, minActiveFrames = 5, maxHumZcrPerSec = 380, maxHumP90ZcrPerSec = 480 } = {},
) {
  const sr = Number(sampleRate) > 0 ? Number(sampleRate) : 16_000
  const chunks = Array.isArray(samplesOrChunks)
    ? samplesOrChunks.filter((c) => c && typeof c.length === 'number' && c.length > 0)
    : samplesOrChunks && typeof samplesOrChunks.length === 'number' && samplesOrChunks.length > 0
      ? [samplesOrChunks] : []
  let totalSamples = 0
  for (const c of chunks) totalSamples += c.length
  const empty = { humSuspected: false, reason: null, zcrPerSec: 0, p90ZcrPerSec: 0, activeFrameCount: 0, activeRatio: 0, syllableRebounds: 0, durationSec: totalSamples / sr }
  if (totalSamples === 0) return empty

  let samples = chunks[0]
  if (chunks.length > 1) {
    samples = new Float32Array(totalSamples)
    let offset = 0
    for (const c of chunks) { samples.set(c, offset); offset += c.length }
  }

  const durationSec = totalSamples / sr
  const frameLen = Math.max(160, Math.round(sr * 0.1))
  const frameRmsList = []
  const activeZcrList = []

  for (let start = 0; start < totalSamples; start += frameLen) {
    const end = Math.min(totalSamples, start + frameLen)
    const len = end - start
    if (len < Math.min(80, frameLen * 0.5)) break
    let sum = 0
    for (let i = start; i < end; i += 1) sum += samples[i]
    const dc = sum / len
    let sumSq = 0
    for (let i = start; i < end; i += 1) { const v = samples[i] - dc; sumSq += v * v }
    const acRms = Math.sqrt(sumSq / len)
    frameRmsList.push(acRms)
    if (acRms >= minRms) {
      const eps = acRms * 0.005
      let lastSign = 0
      let crossings = 0
      for (let i = start; i < end; i += 1) {
        const v = samples[i] - dc
        if (v > eps) { if (lastSign < 0) crossings += 1; lastSign = 1 }
        else if (v < -eps) { if (lastSign > 0) crossings += 1; lastSign = -1 }
      }
      activeZcrList.push((crossings / len) * sr)
    }
  }

  const totalFrames = frameRmsList.length
  const activeFrameCount = activeZcrList.length
  if (activeFrameCount === 0) return empty

  const sortedZcr = [...activeZcrList].sort((a, b) => a - b)
  const zcrPerSec = Math.round(activeZcrList.reduce((acc, v) => acc + v, 0) / activeFrameCount)
  const p90ZcrPerSec = Math.round(sortedZcr[Math.min(sortedZcr.length - 1, Math.floor(sortedZcr.length * 0.9))])

  // Count upward syllabic envelope rebounds after any initial 200ms capacitor-pop transient.
  const startFrame = totalFrames >= 10 ? 2 : 0
  let syllableRebounds = 0
  let localMin = frameRmsList[startFrame] ?? 0
  for (let i = startFrame + 1; i < totalFrames; i += 1) {
    const cur = frameRmsList[i]
    const prev = frameRmsList[i - 1]
    if (cur < localMin) localMin = cur
    else if (cur >= minRms && (cur > prev * 1.28 || (localMin > 0 && cur > localMin * 1.45 && cur > prev * 1.12))) {
      syllableRebounds += 1
      localMin = cur
    }
  }

  const humSuspected = Boolean(durationSec >= minDurationSec && activeFrameCount >= minActiveFrames && zcrPerSec >= 25 && zcrPerSec <= maxHumZcrPerSec && p90ZcrPerSec <= maxHumP90ZcrPerSec && syllableRebounds <= Math.floor(durationSec / 6))
  return { humSuspected, reason: humSuspected ? 'low_zcr_hum' : null, zcrPerSec, p90ZcrPerSec, activeFrameCount, activeRatio: totalFrames > 0 ? activeFrameCount / totalFrames : 0, syllableRebounds, durationSec }
}

export function getMeetingMicState() { return { ...meetingMicState } }

export function publishMeetingMicState(patch = {}) {
  meetingMicState = { ...meetingMicState, ...patch }
  const snap = getMeetingMicState()
  for (const fn of meetingMicListeners) { try { fn(snap) } catch { /* ignore */ } }
  return snap
}

export function subscribeMeetingMicState(fn) {
  if (typeof fn !== 'function') return () => {}
  meetingMicListeners.add(fn)
  return () => meetingMicListeners.delete(fn)
}

export function registerMeetingMicSwitcher(fn) {
  meetingMicSwitcher = typeof fn === 'function' ? fn : null
  return () => { if (meetingMicSwitcher === fn) meetingMicSwitcher = null }
}

export async function requestMeetingMicSwitch(deviceId) {
  return typeof meetingMicSwitcher === 'function' ? Boolean(await meetingMicSwitcher(deviceId)) : false
}

export function createVoiceMicSwitcherUi({ doc, win = null, createElFn, hostEl = null, onSelected = null } = {}) {
  let devices = []; let activeLabel = ''; let issueFlagged = false; let menuOpen = false

  const switchBtn = createElFn(doc, 'button', 'v5-voice-mic-switch hidden', '切换麦克风')
  switchBtn.id = 'v5-c3-voice-mic-btn'; switchBtn.type = 'button'; switchBtn.dataset.action = 'toggle-mic-menu'
  switchBtn.setAttribute('aria-label', '切换麦克风'); switchBtn.title = '切换麦克风'
  if (switchBtn.style) Object.assign(switchBtn.style, { fontSize: '11px', padding: '0 7px', height: '24px', borderRadius: '999px', border: '1px solid #DCDFE8', background: '#FFFFFF', color: '#4A429A', cursor: 'pointer', whiteSpace: 'nowrap' })

  const toastSwitchBtn = createElFn(doc, 'button', 'v5-voice-toast-switch hidden', '切换麦克风')
  toastSwitchBtn.type = 'button'; toastSwitchBtn.dataset.action = 'open-mic-menu'
  if (toastSwitchBtn.style) Object.assign(toastSwitchBtn.style, { fontSize: '11px', fontWeight: '600', color: '#4A429A', background: 'transparent', border: '0', padding: '0 6px', cursor: 'pointer', whiteSpace: 'nowrap' })

  const menuEl = createElFn(doc, 'div', 'v5-voice-mic-menu hidden')
  menuEl.id = 'v5-c3-voice-mic-menu'; menuEl.setAttribute('role', 'listbox'); menuEl.setAttribute('aria-label', '选择麦克风')
  if (menuEl.style) Object.assign(menuEl.style, { background: '#FFFFFF', border: '1px solid #E2E5EE', borderRadius: '10px', padding: '4px', boxShadow: '0 6px 20px rgba(24,23,37,0.08)', display: 'flex', flexDirection: 'column', gap: '2px', marginTop: '4px' })
  if (hostEl) hostEl.appendChild(menuEl)

  const syncVisibility = () => {
    const show = devices.length > 1 || issueFlagged
    switchBtn.classList.toggle('hidden', !show)
    switchBtn.title = activeLabel ? `当前麦克风：${activeLabel}（点击切换）` : '切换麦克风'
    menuEl.classList.toggle('hidden', !menuOpen)
  }

  const renderMenu = () => {
    menuEl.textContent = ''
    const prefId = getPreferredMicDeviceId(win)
    const list = devices.length > 0 ? devices : [{ deviceId: '', label: activeLabel || '系统默认麦克风', isDefault: true }]
    for (const dev of list) {
      const selected = prefId ? dev.deviceId === prefId : Boolean(dev.isDefault || list.length === 1)
      const opt = createElFn(doc, 'button', `v5-voice-mic-opt${selected ? ' is-active' : ''}`, `${selected ? '✓ ' : ''}${dev.label}`)
      opt.type = 'button'; opt.setAttribute('role', 'option'); opt.setAttribute('aria-selected', String(selected))
      opt.dataset.micDeviceId = dev.deviceId
      if (opt.style) Object.assign(opt.style, { textAlign: 'left', fontSize: '12px', padding: '5px 8px', borderRadius: '6px', border: '0', background: selected ? '#F3F2FA' : 'transparent', color: '#181725', cursor: 'pointer' })
      opt.addEventListener('click', () => {
        setPreferredMicDeviceId(dev.deviceId, win)
        activeLabel = dev.label; menuOpen = false; syncVisibility()
        onSelected?.(dev)
      })
      menuEl.appendChild(opt)
    }
  }

  const refreshDevices = async () => {
    const md = win?.navigator?.mediaDevices || globalThis.navigator?.mediaDevices || null
    devices = await listAudioInputDevices(md)
    if (menuOpen) renderMenu()
    syncVisibility()
    return devices
  }

  const openMenu = async () => { menuOpen = true; await refreshDevices(); renderMenu(); syncVisibility() }
  const closeMenu = () => { if (menuOpen) { menuOpen = false; syncVisibility() } }
  switchBtn.addEventListener('click', () => { if (menuOpen) closeMenu(); else void openMenu() })
  toastSwitchBtn.addEventListener('click', () => { void openMenu() })

  return {
    switchBtn, toastSwitchBtn, menuEl, refreshDevices, openMenu, closeMenu,
    getDevices: () => [...devices],
    getActiveLabel: () => activeLabel,
    setActiveLabel: (label) => { activeLabel = String(label || '').trim(); syncVisibility() },
    flagIssue: (flag) => { issueFlagged = Boolean(flag); toastSwitchBtn.classList.toggle('hidden', !issueFlagged); syncVisibility() },
    destroy: () => { closeMenu(); menuEl.remove?.() },
  }
}
