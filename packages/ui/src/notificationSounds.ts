import { presentDevice, sinkSupported, voiceSettings } from './voiceSettings'

export type NotificationTone = 'message' | 'direct'

type Note = { frequency: number; at: number; duration: number; peak: number }

const TONES: Record<NotificationTone, readonly Note[]> = {
  // Crisp, gentle two-note chime for channel @mentions / messages.
  message: [
    { frequency: 587.33, at: 0, duration: 0.14, peak: 0.16 },
    { frequency: 880, at: 0.09, duration: 0.22, peak: 0.18 },
  ],
  // Slightly warmer three-step rise for direct messages and private groups.
  direct: [
    { frequency: 523.25, at: 0, duration: 0.14, peak: 0.16 },
    { frequency: 659.25, at: 0.08, duration: 0.14, peak: 0.16 },
    { frequency: 783.99, at: 0.16, duration: 0.24, peak: 0.18 },
  ],
}

const RING_PULSE: readonly Note[] = [
  { frequency: 587.33, at: 0, duration: 0.18, peak: 0.2 },
  { frequency: 783.99, at: 0.14, duration: 0.22, peak: 0.2 },
  { frequency: 587.33, at: 0.44, duration: 0.18, peak: 0.18 },
  { frequency: 783.99, at: 0.58, duration: 0.28, peak: 0.18 },
]

function scheduleNotes(
  context: AudioContext,
  destination: AudioNode,
  notes: readonly Note[],
  offset = 0.03,
) {
  const start = context.currentTime + offset
  for (const { frequency, at, duration, peak } of notes) {
    const osc = context.createOscillator()
    const env = context.createGain()
    osc.type = 'sine'
    osc.frequency.value = frequency
    env.gain.setValueAtTime(0.0001, start + at)
    env.gain.linearRampToValueAtTime(peak, start + at + 0.012)
    env.gain.exponentialRampToValueAtTime(0.0001, start + at + duration)
    osc.connect(env).connect(destination)
    osc.start(start + at)
    osc.stop(start + at + duration + 0.02)
  }
}

/** Plays a short synthesized notification tone routed through the chosen Voice output device and
 *  volume. Uses a detached `<audio>` element so voice call tests never count it as remote audio,
 *  and cleans up silently if autoplay is blocked. */
export function playNotificationTone(kind: NotificationTone): { stop: () => void } {
  const volume = voiceSettings().output.volume
  if (volume <= 0 || typeof AudioContext === 'undefined') return { stop: () => {} }

  let stopped = false
  let timer = 0
  let context: AudioContext | null = null
  let sound: HTMLAudioElement | null = null

  function stop() {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    if (sound) {
      sound.pause()
      sound.srcObject = null
      sound = null
    }
    if (context && context.state !== 'closed') void context.close().catch(() => {})
    context = null
  }

  async function run() {
    const audioContext = new AudioContext()
    context = audioContext
    const destination = audioContext.createMediaStreamDestination()
    const element = new Audio()
    sound = element
    element.srcObject = destination.stream
    element.volume = voiceSettings().output.volume
    const output = await presentDevice('output')
    if (stopped) return stop()
    if (output && sinkSupported()) await element.setSinkId(output).catch(() => {})
    if (stopped) return stop()
    await audioContext.resume()
    await element.play()
    if (stopped) return stop()
    scheduleNotes(audioContext, destination, TONES[kind])
    timer = window.setTimeout(stop, 650)
  }

  void run().catch(stop)
  return { stop }
}

/** Loops a gentle ringtone while an incoming private call is ringing. */
export function startRingtone(): { stop: () => void } {
  const volume = voiceSettings().output.volume
  if (volume <= 0 || typeof AudioContext === 'undefined') return { stop: () => {} }

  let stopped = false
  let interval = 0
  let context: AudioContext | null = null
  let sound: HTMLAudioElement | null = null

  function stop() {
    if (stopped) return
    stopped = true
    clearInterval(interval)
    if (sound) {
      sound.pause()
      sound.srcObject = null
      sound = null
    }
    if (context && context.state !== 'closed') void context.close().catch(() => {})
    context = null
  }

  async function run() {
    const audioContext = new AudioContext()
    context = audioContext
    const destination = audioContext.createMediaStreamDestination()
    const element = new Audio()
    sound = element
    element.srcObject = destination.stream
    element.volume = voiceSettings().output.volume
    const output = await presentDevice('output')
    if (stopped) return stop()
    if (output && sinkSupported()) await element.setSinkId(output).catch(() => {})
    if (stopped) return stop()
    await audioContext.resume()
    await element.play()
    if (stopped) return stop()
    const pulse = () => {
      if (stopped || !context || context.state === 'closed') return
      const nextVolume = voiceSettings().output.volume
      if (sound) sound.volume = nextVolume
      if (nextVolume > 0) scheduleNotes(context, destination, RING_PULSE)
    }
    pulse()
    interval = window.setInterval(pulse, 2800)
  }

  void run().catch(stop)
  return { stop }
}
