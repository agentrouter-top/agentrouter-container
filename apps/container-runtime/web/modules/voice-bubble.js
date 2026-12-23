// Inline WeChat-style audio bubble & single-active <audio> playback manager.

import { buildFileDownloadUrl } from './api.js'

let activePlayer = null

export function stopActiveVoicePlayback() {
  if (!activePlayer) return
  try {
    activePlayer.audio.pause()
    activePlayer.audio.currentTime = 0
  } catch {
    // ignore
  }
  activePlayer.button.classList.remove('is-playing')
  activePlayer.button.setAttribute('aria-pressed', 'false')
  activePlayer = null
}

export function isVoiceAttachment(att) {
  if (!att) return false
  if (att.kind === 'voice') return true
  if (typeof att.mimeType === 'string' && att.mimeType.toLowerCase().startsWith('audio/')) return true
  return false
}

export function formatVoiceDurationSec(durationMs) {
  const sec = Math.round(Number(durationMs || 0) / 1000)
  if (!Number.isFinite(sec) || sec <= 0) return null
  return Math.min(60, Math.max(1, sec))
}

export function computeVoiceBubbleWidthPx(durationMs) {
  const sec = formatVoiceDurationSec(durationMs) ?? 3
  return Math.round(Math.min(240, Math.max(110, 104 + sec * 5.2)))
}

export function renderVoiceBubble({ projectId, attachment, role = 'customer' }) {
  const sec = formatVoiceDurationSec(attachment.durationMs)
  const widthPx = computeVoiceBubbleWidthPx(attachment.durationMs)

  const wrap = document.createElement('div')
  wrap.className = `voice-bubble-wrap role-${role}`

  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = `voice-bubble role-${role}`
  btn.style.width = `${widthPx}px`
  btn.setAttribute('aria-pressed', 'false')
  btn.setAttribute('aria-label', sec ? `播放语音消息，时长 ${sec} 秒` : '播放语音消息')

  const wave = document.createElement('span')
  wave.className = 'voice-wave'
  wave.setAttribute('aria-hidden', 'true')
  for (let i = 0; i < 3; i += 1) {
    const bar = document.createElement('span')
    bar.className = `voice-wave-bar bar-${i + 1}`
    wave.appendChild(bar)
  }

  const durSpan = document.createElement('span')
  durSpan.className = 'voice-duration'
  durSpan.textContent = sec ? `${sec}"` : '语音'

  if (role === 'customer') {
    btn.append(durSpan, wave)
  } else {
    btn.append(wave, durSpan)
  }

  const errNote = document.createElement('div')
  errNote.className = 'voice-play-error hidden'

  const srcUrl = buildFileDownloadUrl(projectId, attachment.fileId, { inline: true })

  btn.addEventListener('click', async () => {
    errNote.classList.add('hidden')
    if (activePlayer && activePlayer.button === btn) {
      stopActiveVoicePlayback()
      return
    }

    stopActiveVoicePlayback()

    const audio = new Audio()
    audio.setAttribute('playsinline', '')
    audio.preload = 'metadata'
    audio.src = srcUrl

    activePlayer = { audio, button: btn }
    btn.classList.add('is-playing')
    btn.setAttribute('aria-pressed', 'true')

    const onLoadedMeta = () => {
      if (!sec && Number.isFinite(audio.duration) && audio.duration > 0) {
        const s = Math.min(60, Math.max(1, Math.round(audio.duration)))
        durSpan.textContent = `${s}"`
        btn.style.width = `${computeVoiceBubbleWidthPx(s * 1000)}px`
      }
    }

    const onEnded = () => {
      if (activePlayer?.button === btn) {
        stopActiveVoicePlayback()
      }
    }

    const onError = () => {
      if (activePlayer?.button === btn) {
        stopActiveVoicePlayback()
      }
      errNote.textContent = '音频暂无法播放'
      errNote.classList.remove('hidden')
    }

    audio.addEventListener('loadedmetadata', onLoadedMeta, { once: true })
    audio.addEventListener('ended', onEnded, { once: true })
    audio.addEventListener('error', onError, { once: true })

    try {
      await audio.play()
    } catch {
      onError()
    }
  })

  wrap.append(btn, errNote)
  return wrap
}
