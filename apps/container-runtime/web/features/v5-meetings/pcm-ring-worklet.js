// Static ES module AudioWorkletProcessor for zero-gap continuous mono PCM capture.
// Loaded via static URL `/features/v5-meetings/pcm-ring-worklet.js` (zero Blob URLs for strict CSP).
// Buffers mono Float32 samples into 2048-sample transferrable chunks to minimize main-thread postMessage churn.

const RING_FRAME_SIZE = 2048

class XuZhangPcmRingProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this._buffer = new Float32Array(RING_FRAME_SIZE)
    this._offset = 0
    this._paused = false
    this._stopped = false

    this.port.onmessage = (event) => {
      const msg = event?.data
      if (!msg || typeof msg !== 'object') return
      if (msg.type === 'pause') {
        this._flush()
        this._paused = true
        this.port.postMessage({ type: 'flushed', reason: 'pause' })
      } else if (msg.type === 'resume') {
        this._paused = false
      } else if (msg.type === 'flush') {
        this._flush()
        this.port.postMessage({ type: 'flushed', reason: 'flush' })
      } else if (msg.type === 'stop') {
        this._flush()
        this._stopped = true
        this.port.postMessage({ type: 'flushed', reason: 'stop' })
      }
    }
  }

  _flush() {
    if (this._offset <= 0) return
    const slice = this._buffer.slice(0, this._offset)
    this._offset = 0
    this.port.postMessage({ type: 'pcm', samples: slice }, [slice.buffer])
  }

  process(inputs) {
    if (this._stopped) return false
    if (this._paused) return true

    const input = inputs?.[0]
    const channel = input?.[0]
    if (!channel || channel.length === 0) return true

    let readPos = 0
    while (readPos < channel.length) {
      const space = RING_FRAME_SIZE - this._offset
      const take = Math.min(space, channel.length - readPos)
      this._buffer.set(channel.subarray(readPos, readPos + take), this._offset)
      this._offset += take
      readPos += take

      if (this._offset >= RING_FRAME_SIZE) {
        const ready = this._buffer
        this._buffer = new Float32Array(RING_FRAME_SIZE)
        this._offset = 0
        this.port.postMessage({ type: 'pcm', samples: ready }, [ready.buffer])
      }
    }
    return true
  }
}

registerProcessor('xuzhang-pcm-ring-processor', XuZhangPcmRingProcessor)
